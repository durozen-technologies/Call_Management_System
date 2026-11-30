
import { IncomingMessage, ServerResponse } from 'node:http';
import { pino } from 'pino';
import type { Logger, LoggerOptions } from 'pino';
import { getEnvironment } from '../config/environment.js';

const REDACTED = '[REDACTED]';
const TOO_DEEP = '[REDACTED: nested too deeply]';
const CIRCULAR = '[Circular]';
const HTTP_REQUEST_OMITTED = '[HTTP request omitted]';
const HTTP_RESPONSE_OMITTED = '[HTTP response omitted]';
const MAX_FILTER_DEPTH = 8;

// ---------------------------------------------------------------------------
// Sensitive property names
// ---------------------------------------------------------------------------

/**
 * A property name is split into lower-case words, whatever its style:
 *   DB_APP_PASSWORD -> db, app, password      s3-secret-key -> s3, secret, key
 *   jwtSecret       -> jwt, secret            APIKey        -> api, key
 */
const keyWords = (key: string): string[] =>
  key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);

/** A name containing any of these words is sensitive (DB_APP_PASSWORD, refreshToken, set-cookie, ...). */
const SENSITIVE_WORDS: ReadonlySet<string> = new Set([
  'password',
  'passwords',
  'passwd',
  'pwd',
  'passphrase',
  'secret',
  'secrets',
  'token',
  'tokens',
  'cookie',
  'cookies',
  'authorization',
  'credential',
  'credentials',
  'dsn',
  // the same concepts written as one word
  'apikey',
  'accesskey',
  'secretkey',
  'privatekey',
  'connectionstring',
  'connstring',
  'databaseurl',
  'dburl',
]);

/**
 * Two adjacent words that together are sensitive. A generic word such as "key" or "url"
 * on its own is NOT sensitive, so storage_key, cacheKey or endpointUrl are kept.
 */
const SENSITIVE_WORD_PAIRS: ReadonlySet<string> = new Set([
  'api key',
  'access key',
  'private key',
  'secret key',
  'connection string',
  'conn string',
  'connection url',
  'connection uri',
  'database url',
  'database uri',
  'db url',
  'db uri',
  'postgres url',
  'postgresql url',
  'pg url',
  'redis url',
  'redis uri',
]);

/** Words that are sensitive only as the final word (userJwt yes, jwtExpiresIn no). */
const SENSITIVE_LAST_WORDS: ReadonlySet<string> = new Set(['jwt']);

/** True when a property name refers to a secret, in any naming style or with any prefix. */
export const isSensitiveKey = (key: string): boolean => {
  const words = keyWords(key);
  if (words.some((word) => SENSITIVE_WORDS.has(word))) {
    return true;
  }
  for (let index = 0; index + 1 < words.length; index += 1) {
    if (SENSITIVE_WORD_PAIRS.has(`${words[index]} ${words[index + 1]}`)) {
      return true;
    }
  }
  const lastWord = words.at(-1);
  return lastWord !== undefined && SENSITIVE_LAST_WORDS.has(lastWord);
};

/**
 * Layer 1 (backup only): Pino redaction of exact, well-known paths. Pino cannot match
 * name patterns, so the recursive filter below is the real protection.
 */
const REDACT_PATHS: string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
  ...[
    'password',
    'passwordHash',
    'password_hash',
    'token',
    'accessToken',
    'refreshToken',
    'secret',
    'jwtSecret',
    'apiKey',
    'authorization',
    'cookie',
    'credentials',
    'secretAccessKey',
    'connectionString',
    'databaseUrl',
    'JWT_SECRET',
    'DB_APP_PASSWORD',
    'DB_PLATFORM_PASSWORD',
    'S3_ACCESS_KEY',
    'S3_SECRET_KEY',
    'REDIS_PASSWORD',
    'PLATFORM_RATE_LIMIT_HMAC_SECRET',
  ].flatMap((key) => [key, `*.${key}`]),
];

// ---------------------------------------------------------------------------
// Text scrubbing (used for log text values, error messages and stack frames)
// ---------------------------------------------------------------------------

const TEXT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // user:password@ inside URLs and connection strings (postgres://, redis://, https://, ...)
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s:@/]+:[^\s@/]+@/gi, '$1[REDACTED]@'],
  // Authorization: Bearer <token>
  [/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]'],
  // JSON Web Tokens
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]'],
  // password=..., access_token: ..., api-key=..., secret="..." and similar
  [
    /((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|authorization|cookie)[A-Za-z_-]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&]+)/gi,
    '$1$2[REDACTED]',
  ],
];

const truncate = (text: string, maxLength: number): string =>
  text.length > maxLength ? `${text.slice(0, maxLength)}...[truncated]` : text;

/** Removes credential-looking fragments from free text. */
export const sanitizeText = (text: string): string =>
  TEXT_RULES.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), text);

// ---------------------------------------------------------------------------
// Safe error representation
// ---------------------------------------------------------------------------

/** The only shape in which errors are written to logs. */
export interface SafeErrorLog {
  type: string;
  message: string;
  code?: string;
  status?: number;
  severity?: string;
  schema?: string;
  table?: string;
  column?: string;
  constraint?: string;
  stack?: string[];
  cause?: SafeErrorLog;
}

const MAX_MESSAGE_LENGTH = 500;
const MAX_STACK_FRAMES = 10;
const MAX_FRAME_LENGTH = 300;
const MAX_CAUSE_DEPTH = 3;
const SAFE_NAME = /^[A-Za-z0-9_]{1,64}$/;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_IDENTIFIER = /^[A-Za-z0-9_.$]{1,128}$/;

const safeString = (value: unknown, pattern: RegExp): string | undefined =>
  typeof value === 'string' && pattern.test(value) ? value : undefined;

/**
 * Converts anything that was thrown into a safe, structured log entry.
 *
 * Kept: error type, a scrubbed and shortened message, simple codes (Node/PostgreSQL
 * error codes, HTTP status), PostgreSQL object names (schema/table/column/constraint),
 * scrubbed stack frames (without the message line) and a limited chain of causes.
 * Dropped on purpose: every other property, including PostgreSQL "detail", "hint",
 * "where", query text and parameters, which can contain row values or personal data.
 */
export function serializeError(error: unknown, causeDepth = 0): SafeErrorLog {
  if (!(error instanceof Error)) {
    return {
      type: error === null ? 'null' : typeof error,
      message:
        typeof error === 'string'
          ? truncate(sanitizeText(error), MAX_MESSAGE_LENGTH)
          : 'A non-Error value was thrown',
    };
  }

  const fields = error as unknown as Record<string, unknown>;
  const result: SafeErrorLog = {
    type: safeString(error.name, SAFE_NAME) ?? 'Error',
    message: truncate(sanitizeText(error.message), MAX_MESSAGE_LENGTH),
  };

  const code = safeString(fields['code'], SAFE_CODE);
  if (code !== undefined) {
    result.code = code;
  }
  const status = fields['statusCode'] ?? fields['status'];
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
    result.status = status;
  }
  const severity = safeString(fields['severity'], SAFE_CODE);
  if (severity !== undefined) {
    result.severity = severity;
  }
  for (const key of ['schema', 'table', 'column', 'constraint'] as const) {
    const identifier = safeString(fields[key], SAFE_IDENTIFIER);
    if (identifier !== undefined) {
      result[key] = identifier;
    }
  }

  if (typeof error.stack === 'string') {
    // Only "at ..." frames; the first stack line repeats the unscrubbed message.
    const frames = error.stack
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('at '))
      .slice(0, MAX_STACK_FRAMES)
      .map((line) => truncate(sanitizeText(line), MAX_FRAME_LENGTH));
    if (frames.length > 0) {
      result.stack = frames;
    }
  }

  if (error.cause !== undefined && causeDepth < MAX_CAUSE_DEPTH) {
    result.cause = serializeError(error.cause, causeDepth + 1);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Recursive log-object filter
// ---------------------------------------------------------------------------

/**
 * Returns a filtered copy of a nested log value. Rules, in this order:
 * - text is scrubbed with sanitizeText; other primitives are kept;
 * - ANY object deeper than MAX_FILTER_DEPTH is replaced entirely (no exceptions);
 * - every raw HTTP request (IncomingMessage) or response (ServerResponse) is replaced
 *   with a marker, whatever its property name or depth; raw HTTP objects never reach
 *   the log output. Already-serialized plain request/response objects are ordinary
 *   objects and are filtered like any other;
 * - Error objects are converted with serializeError;
 * - dates become text, binary data becomes a marker, circular references a marker;
 * - for every property whose name is sensitive (isSensitiveKey), the value is replaced.
 */
const filterSensitive = (value: unknown, depth: number, ancestors: WeakSet<object>): unknown => {
  if (typeof value === 'string') {
    return sanitizeText(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth > MAX_FILTER_DEPTH) {
    return TOO_DEEP;
  }
  if (value instanceof IncomingMessage) {
    return HTTP_REQUEST_OMITTED;
  }
  if (value instanceof ServerResponse) {
    return HTTP_RESPONSE_OMITTED;
  }
  if (value instanceof Error) {
    return serializeError(value);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return '[Binary data]';
  }
  if (ancestors.has(value)) {
    return CIRCULAR;
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item: unknown) => filterSensitive(item, depth + 1, ancestors));
    }
    // Plain objects and other class instances: copy own enumerable properties, filtered.
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = isSensitiveKey(key) ? REDACTED : filterSensitive(item, depth + 1, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
};

/**
 * Filters the top-level object of every log call. No value is passed through unfiltered:
 * each top-level property is either redacted (sensitive name) or filtered by
 * filterSensitive, which also replaces raw HTTP request/response objects, including
 * those under the keys "req" and "res".
 */
const filterLogObject = (object: Record<string, unknown>): Record<string, unknown> => {
  const ancestors = new WeakSet<object>([object]);
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(object)) {
    result[key] = isSensitiveKey(key) ? REDACTED : filterSensitive(value, 1, ancestors);
  }
  return result;
};

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

function createLogger(): Logger {
  const { nodeEnv } = getEnvironment();

  const options: LoggerOptions = {
    level: nodeEnv === 'production' ? 'info' : nodeEnv === 'test' ? 'silent' : 'debug',
    base: { service: 'ai-call-intelligence-api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: REDACTED },
    serializers: {
      // Replaces Pino's default error serializer, which would log raw messages and stacks.
      err: (value: unknown): unknown => (value instanceof Error ? serializeError(value) : value),
    },
    formatters: {
      // Every log call's object is filtered.
      log: (object: Record<string, unknown>): Record<string, unknown> => filterLogObject(object),
      // Child-logger bindings (logger.child({...})) and the base bindings are filtered too,
      // so nothing attached to a child logger bypasses the recursive filter. This is safe
      // whatever order Pino applies formatters and serializers in: a raw object or
      // sensitive key is caught before serialization, and a serialized value is filtered after.
      bindings: (bindings: Record<string, unknown>): Record<string, unknown> => filterLogObject(bindings),
    },
  };

  if (nodeEnv === 'development') {
    try {
      import.meta.resolve('pino-pretty');
      options.transport = {
        target: 'pino-pretty',
        options: { colorize: true, translateTime: 'SYS:standard', ignore: 'pid,hostname' },
      };
    } catch {
      // pino-pretty is not installed or available; fallback to standard JSON output.
    }
  }

  return pino(options);
}

export const logger: Logger = createLogger();
