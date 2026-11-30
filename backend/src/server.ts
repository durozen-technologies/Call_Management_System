/**
 * HTTP server entry point (M0 Step 3).
 *
 * 1. Validates the environment first. If it is invalid, prints the problems (variable
 *    names and rules only, never values) and exits with code 1.
 * 2. Only then loads the logger and the Express app, and starts listening on PORT.
 * 3. Shuts down gracefully on SIGTERM / SIGINT (src/lifecycle/graceful-shutdown.ts):
 *    - the HTTP server stops accepting connections and lets active requests finish;
 *    - only then are the database pools closed;
 *    - a second signal forces an immediate exit with code 1;
 *    - a cleanup failure sets exit code 1;
 *    - the 10-second force-stop timer is the last resort.
 * 4. Exits with a nonzero code if the server cannot listen (for example EADDRINUSE) or
 *    startup fails, even if a logger worker thread is still running.
 *
 * No database pool, Redis, RustFS or S3 connection is created here. Request handlers create
 * the database pools lazily; this file only closes them during shutdown.
 */
import * as dns from 'node:dns';
import { createServer } from 'node:http';
import { constants as osConstants } from 'node:os';
import { getSystemErrorMap } from 'node:util';
import { EnvironmentValidationError, getEnvironment } from './config/environment.js';
import type { Environment } from './config/environment.js';
import { createShutdownController } from './lifecycle/graceful-shutdown.js';

/** How long open requests may take to finish before the process is forced to exit. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

/**
 * After a fatal startup error, how long the logger gets to write its last message before
 * the process is forced to exit. The timer is unref'd: if nothing else keeps the process
 * alive it exits earlier on its own, with the exit code already set to 1.
 */
const FATAL_EXIT_GRACE_MS = 1_000;

const SAFE_NAME = /^[A-Za-z0-9_]{1,64}$/;

/*
 * Error codes that may be logged or printed. Anything else is omitted, because a `code`
 * property can carry arbitrary data from a library. Only genuine codes are accepted:
 * - system error names known to this Node.js runtime;
 * - a fixed list of Node.js internal ERR_* codes this server can produce;
 * - PostgreSQL SQLSTATE codes whose two-character class is defined by PostgreSQL 18.
 */

/** Genuine system error names of this Node.js runtime: errno table, libuv errors and DNS codes. */
const SYSTEM_ERROR_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(osConstants.errno),
  ...[...getSystemErrorMap().values()].map(([name]) => name),
  // Widened to unknown[] first: @types/node types the DNS code constants as string literals,
  // so narrowing the raw union directly to `string` does not type-check.
  ...(Object.values(dns) as unknown[]).filter(
    (value): value is string =>
      typeof value === 'string' && /^E[A-Z_]+$/.test(value),
  ),
]);

/** Node.js internal error codes that this server's startup, listen, response and logging paths can produce. */
const NODE_ERROR_CODES: ReadonlySet<string> = new Set([
  'ERR_MODULE_NOT_FOUND',
  'ERR_UNSUPPORTED_DIR_IMPORT',
  'ERR_UNKNOWN_FILE_EXTENSION',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_SERVER_ALREADY_LISTEN',
  'ERR_SERVER_NOT_RUNNING',
  'ERR_SOCKET_BAD_PORT',
  'ERR_HTTP_HEADERS_SENT',
  'ERR_HTTP_INVALID_HEADER_VALUE',
  'ERR_HTTP_INVALID_STATUS_CODE',
  'ERR_INVALID_CHAR',
  'ERR_STREAM_WRITE_AFTER_END',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_ARG_VALUE',
  'ERR_OUT_OF_RANGE',
  'ERR_UNHANDLED_ERROR',
  'ERR_WORKER_INIT_FAILED',
]);

/** SQLSTATE classes defined by PostgreSQL 18. */
const POSTGRES_SQLSTATE_CLASSES: ReadonlySet<string> = new Set([
  '00', '01', '02', '03', '08', '09', '0A', '0B', '0F', '0L', '0P', '0Z', '10',
  '20', '21', '22', '23', '24', '25', '26', '27', '28', '2B', '2D', '2F',
  '34', '38', '39', '3B', '3D', '3F', '40', '42', '44', '53', '54', '55', '57', '58',
  'F0', 'HV', 'P0', 'XX',
]);

const isPostgresSqlstate = (code: string): boolean =>
  /^[0-9A-Z]{5}$/.test(code) &&
  POSTGRES_SQLSTATE_CLASSES.has(code.slice(0, 2));

const isLoggableErrorCode = (code: string): boolean =>
  code.length <= 64 &&
  (
    SYSTEM_ERROR_CODES.has(code) ||
    NODE_ERROR_CODES.has(code) ||
    isPostgresSqlstate(code)
  );

/** Sets a nonzero exit code and guarantees the process ends shortly afterwards. */
const exitWithFailure = (): void => {
  process.exitCode = 1;
  setTimeout(() => process.exit(1), FATAL_EXIT_GRACE_MS).unref();
};

/**
 * The only error information written by this file (to the logger or the console): the
 * error type and, when present, its code (for example EADDRINUSE). Never the message,
 * stack trace, file paths, SQL, credentials or environment values.
 */
interface SafeErrorSummary {
  type: string;
  code?: string;
}

const safeErrorSummary = (error: unknown): SafeErrorSummary => {
  const type = error instanceof Error && SAFE_NAME.test(error.name) ? error.name : typeof error;
  const code =
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    isLoggableErrorCode(error.code)
      ? error.code
      : undefined;
  return code === undefined ? { type } : { type, code };
};

const describeSafely = (error: unknown): string => {
  const { type, code } = safeErrorSummary(error);
  return code === undefined ? `type: ${type}` : `type: ${type}, code: ${code}`;
};

async function main(): Promise<void> {
  let env: Environment;
  try {
    env = getEnvironment();
  } catch (error: unknown) {
    // The logger is not available yet. EnvironmentValidationError messages contain
    // variable names and rules only, never values.
    console.error(
      error instanceof EnvironmentValidationError
        ? error.message
        : 'Startup failed: the environment configuration could not be read.',
    );
    process.exitCode = 1;
    return;
  }

  // Loaded only after the environment is known to be valid.
  // Errors in this file are only ever logged as safeErrorSummary (type and code).
  const { logger } = await import('./common/logger.js');
  const { app } = await import('./app.js');
  // Importing the connection module creates no pool and opens no connection.
  const { closeDatabasePools } = await import('./database/connection.js');
  const { closeRedisClient } = await import('./config/redis.js');

  const server = createServer(app);

  const shutdownController = createShutdownController({
    closeHttpServer: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error === undefined) {
            resolve();
          } else {
            reject(error);
          }
        });
      }),
    closeIdleConnections: () => {
      server.closeIdleConnections();
    },
    closeDatabasePools,
    closePlatformRedis: closeRedisClient,
    setExitCode: (code) => {
      process.exitCode = code;
    },
    forceExit: (code) => {
      process.exit(code);
    },
    startForceTimer: (onTimeout, milliseconds) => {
      const timer = setTimeout(onTimeout, milliseconds);
      timer.unref();
      return () => {
        clearTimeout(timer);
      };
    },
    describeError: safeErrorSummary,
    logger,
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
  });

  // A listen failure (for example EADDRINUSE) or a server-level failure: there is nothing
  // to drain gracefully, so log once and end the process with a nonzero code.
  server.on('error', (error) => {
    if (!shutdownController.claimFailure()) {
      return;
    }
    logger.fatal(
      { error: safeErrorSummary(error), port: env.port },
      'The API server could not start or stopped unexpectedly',
    );
    exitWithFailure();
  });

  server.listen(env.port, '0.0.0.0', () => {
    logger.info({ port: env.port, environment: env.nodeEnv }, 'API server started');
  });

  // process.on, not once: a second signal must reach the controller, which then forces the exit.
  process.on('SIGTERM', () => {
    shutdownController.handleSignal('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdownController.handleSignal('SIGINT');
  });
  process.on('unhandledRejection', (reason: unknown) => {
    logger.fatal({ error: safeErrorSummary(reason) }, 'Unhandled promise rejection');
    void shutdownController.shutdown('unhandledRejection', 1);
  });
  process.on('uncaughtException', (error) => {
    logger.fatal({ error: safeErrorSummary(error) }, 'Uncaught exception');
    void shutdownController.shutdown('uncaughtException', 1);
  });
}

main().catch((error: unknown) => {
  console.error(`Startup failed: the API server could not be started:`, error instanceof Error ? error.message : describeSafely(error));
  exitWithFailure();
});
