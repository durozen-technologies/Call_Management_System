/**
 * Central environment configuration (M0 Step 2).
 *
 * - Every setting the backend needs is read from process.env and validated with Zod.
 * - Startup must fail if a required setting is missing or invalid.
 * - Validation errors name the variable and the rule only. Values are NEVER included,
 *   so secrets cannot leak into logs or error output.
 * - Secrets have no defaults. Placeholder values containing "CHANGE_ME" are rejected.
 * - This module only reads and validates settings. It opens no database, Redis or
 *   storage connection.
 * - Backend-only: nothing here is ever sent to the frontend.
 */
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Reusable field rules
// ---------------------------------------------------------------------------

/** Treat empty or whitespace-only values as "not set", so optional settings stay optional. */
const blankToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const PLACEHOLDER_PATTERN = /CHANGE_ME/i;

/** A required text value that must not still be an .env.example placeholder. */
const requiredText = (minLength = 1) =>
  z.preprocess(
    blankToUndefined,
    z
      .string('is required')
      .min(minLength, `must be at least ${minLength} characters`)
      .refine((value) => !PLACEHOLDER_PATTERN.test(value), 'still contains a CHANGE_ME placeholder'),
  );

/** An optional text value; if present it must not be a placeholder. */
const optionalText = () =>
  z.preprocess(
    blankToUndefined,
    z
      .string()
      .refine((value) => !PLACEHOLDER_PATTERN.test(value), 'still contains a CHANGE_ME placeholder')
      .optional(),
  );

/** "true" or "false" only. (z.coerce.boolean would treat the text "false" as true.) */
const booleanFlag = (defaultValue: boolean) =>
  z.preprocess(
    blankToUndefined,
    z
      .enum(['true', 'false'], 'must be "true" or "false"')
      .default(defaultValue ? 'true' : 'false')
      .transform((value) => value === 'true'),
  );

const portNumber = (defaultValue: number) =>
  z.preprocess(
    blankToUndefined,
    z.coerce
      .number('must be a number')
      .int('must be a whole number')
      .min(1, 'must be between 1 and 65535')
      .max(65535, 'must be between 1 and 65535')
      .default(defaultValue),
  );

/** Durations such as 15m, 12h or 7d, converted to seconds. */
const DURATION_PATTERN = /^(\d+)([smhd])$/;
const SECONDS_PER_UNIT = { s: 1, m: 60, h: 3600, d: 86400 } as const;

const duration = (defaultValue: string) =>
  z.preprocess(
    blankToUndefined,
    z
      .string()
      .default(defaultValue)
      .refine((value) => DURATION_PATTERN.test(value), 'must look like 30s, 15m, 12h or 7d')
      .transform((value) => {
        const match = DURATION_PATTERN.exec(value);
        const amount = Number(match?.[1] ?? 0);
        const unit = (match?.[2] ?? 's') as keyof typeof SECONDS_PER_UNIT;
        return { text: value, seconds: amount * SECONDS_PER_UNIT[unit] };
      })
      .refine(
        (value) => Number.isSafeInteger(value.seconds) && value.seconds > 0,
        'must be longer than 0 and not unreasonably large',
      ),
  );

/** An http(s) URL. With originOnly, it must be a bare origin such as http://localhost:3000. */
const httpUrl = (originOnly: boolean) =>
  z.string().refine((value) => {
    try {
      const url = new URL(value);
      const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
      return isHttp && (!originOnly || url.origin === value);
    } catch {
      return false;
    }
  }, originOnly ? 'must be an origin like http://localhost:3000 (no path, no trailing slash)' : 'must be an http(s) URL');

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const environmentSchema = z
  .object({
    // Application. NODE_ENV has NO default: it must be set explicitly, so a deployment can
    // never skip the production checks by forgetting it. Missing or blank fails validation.
    NODE_ENV: z.preprocess(
      blankToUndefined,
      z.enum(['development', 'test', 'production'], 'is required and must be development, test or production'),
    ),
    PORT: portNumber(4000),
    CORS_ORIGIN: z.preprocess(blankToUndefined, httpUrl(true)),

    // Authentication
    JWT_SECRET: requiredText(32),
    // Platform authentication is optional until the platform auth core is enabled.
    PLATFORM_JWT_SECRET: z.preprocess(
      blankToUndefined,
      z
        .string()
        .min(32, 'must be at least 32 characters')
        .refine((value) => !PLACEHOLDER_PATTERN.test(value), 'still contains a CHANGE_ME placeholder')
        .optional(),
    ),
    PLATFORM_RATE_LIMIT_HMAC_SECRET: z.preprocess(
      blankToUndefined,
      z
        .string()
        .min(32, 'must be at least 32 characters')
        .refine((value) => !PLACEHOLDER_PATTERN.test(value), 'still contains a CHANGE_ME placeholder')
        .optional(),
    ),
    JWT_ACCESS_EXPIRES_IN: duration('15m'),
    JWT_REFRESH_EXPIRES_IN: duration('7d'),

    // PostgreSQL (connection details only; no pool is created here)
    DB_HOST: z.preprocess(blankToUndefined, z.string().default('localhost')),
    DB_PORT: portNumber(5432),
    DB_NAME: requiredText(),
    DB_SSL: booleanFlag(false),

    // Tenant access rule: when "true", an organization that has NEVER had a subscription is blocked as well. Default "false", so organizations that
    // predate subscriptions keep working; an expired or cancelled subscription is blocked regardless of this flag.
    TENANT_REQUIRE_SUBSCRIPTION: booleanFlag(false),
    DB_POOL_MAX: z.preprocess(
      blankToUndefined,
      z.coerce.number('must be a number').int('must be a whole number').min(1).max(100).default(10),
    ),
    DB_APP_USER: requiredText(),
    DB_APP_PASSWORD: requiredText(),
    DB_PLATFORM_USER: optionalText(),
    DB_PLATFORM_PASSWORD: optionalText(),

    // Object storage: local RustFS now, AWS S3 later. The bucket must stay private.
    S3_ENDPOINT: z.preprocess(blankToUndefined, httpUrl(false).optional()),
    // Optional: the address a BROWSER can reach, used only to sign playback links. Needed when the API runs in Docker and reaches the
    // storage by its container name (S3_ENDPOINT) while the browser must use the published address. Unset = S3_ENDPOINT is used.
    S3_PUBLIC_ENDPOINT: z.preprocess(blankToUndefined, httpUrl(false).optional()),
    S3_REGION: z.preprocess(blankToUndefined, z.string().default('us-east-1')),
    S3_BUCKET: requiredText(3),
    S3_FORCE_PATH_STYLE: z.preprocess(blankToUndefined, z.enum(['true', 'false'], 'must be "true" or "false"').optional()),
    S3_ACCESS_KEY: optionalText(),
    S3_SECRET_KEY: optionalText(),

    // Redis (for BullMQ later; no connection is made here, and M0 startup does not need Redis)
    REDIS_HOST: z.preprocess(blankToUndefined, z.string().default('localhost')),
    REDIS_PORT: portNumber(6379),
    REDIS_PASSWORD: optionalText(),
  })
  .superRefine((values, ctx) => {
    const issue = (path: string, message: string): void => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };
    // Cross-field checks may run after a field above has already failed, so every value
    // is read defensively here and never assumed to have the validated type.
    const normalized = (value: unknown): string | undefined =>
      typeof value === 'string' ? value.trim().toLowerCase() : undefined;
    const secondsOf = (value: unknown): number | undefined =>
      typeof value === 'object' && value !== null && 'seconds' in value && typeof value.seconds === 'number'
        ? value.seconds
        : undefined;

    const appUser = normalized(values.DB_APP_USER);
    const platformUser = normalized(values.DB_PLATFORM_USER);

    // Application accounts must never be the PostgreSQL superuser.
    if (appUser === 'postgres') {
      issue('DB_APP_USER', 'must not be the postgres superuser');
    }
    if (platformUser === 'postgres') {
      issue('DB_PLATFORM_USER', 'must not be the postgres superuser');
    }

    // Platform credentials are optional, but only as a complete pair, and separate from the app account.
    if ((values.DB_PLATFORM_USER === undefined) !== (values.DB_PLATFORM_PASSWORD === undefined)) {
      issue('DB_PLATFORM_USER', 'DB_PLATFORM_USER and DB_PLATFORM_PASSWORD must be set together');
    }
    if (platformUser !== undefined && platformUser === appUser) {
      issue('DB_PLATFORM_USER', 'must be a different login role from DB_APP_USER');
    }
    if (
      typeof values.PLATFORM_JWT_SECRET === 'string' &&
      typeof values.JWT_SECRET === 'string' &&
      values.PLATFORM_JWT_SECRET === values.JWT_SECRET
    ) {
      issue('PLATFORM_JWT_SECRET', 'must be different from JWT_SECRET');
    }
    if (
      typeof values.PLATFORM_RATE_LIMIT_HMAC_SECRET === 'string' &&
      typeof values.JWT_SECRET === 'string' &&
      values.PLATFORM_RATE_LIMIT_HMAC_SECRET === values.JWT_SECRET
    ) {
      issue('PLATFORM_RATE_LIMIT_HMAC_SECRET', 'must be different from JWT_SECRET');
    }
    if (
      typeof values.PLATFORM_RATE_LIMIT_HMAC_SECRET === 'string' &&
      typeof values.PLATFORM_JWT_SECRET === 'string' &&
      values.PLATFORM_RATE_LIMIT_HMAC_SECRET === values.PLATFORM_JWT_SECRET
    ) {
      issue('PLATFORM_RATE_LIMIT_HMAC_SECRET', 'must be different from PLATFORM_JWT_SECRET');
    }
    if (values.NODE_ENV === 'production' && values.PLATFORM_RATE_LIMIT_HMAC_SECRET === undefined) {
      issue(
        'PLATFORM_RATE_LIMIT_HMAC_SECRET',
        'is required in production',
      );
    }

    // Storage keys: never an incomplete pair. A custom endpoint (RustFS) always needs both;
    // AWS S3 without an endpoint may omit both and use an IAM role.
    if ((values.S3_ACCESS_KEY === undefined) !== (values.S3_SECRET_KEY === undefined)) {
      issue('S3_ACCESS_KEY', 'S3_ACCESS_KEY and S3_SECRET_KEY must be set together');
    }
    if (values.S3_ENDPOINT !== undefined) {
      if (values.S3_ACCESS_KEY === undefined) {
        issue('S3_ACCESS_KEY', 'is required when S3_ENDPOINT is set');
      }
      if (values.S3_SECRET_KEY === undefined) {
        issue('S3_SECRET_KEY', 'is required when S3_ENDPOINT is set');
      }
    }

    const accessSeconds = secondsOf(values.JWT_ACCESS_EXPIRES_IN);
    const refreshSeconds = secondsOf(values.JWT_REFRESH_EXPIRES_IN);
    if (accessSeconds !== undefined && refreshSeconds !== undefined && refreshSeconds <= accessSeconds) {
      issue('JWT_REFRESH_EXPIRES_IN', 'must be longer than JWT_ACCESS_EXPIRES_IN');
    }

    if (
      values.NODE_ENV === 'production' &&
      typeof values.CORS_ORIGIN === 'string' &&
      !values.CORS_ORIGIN.startsWith('https://')
    ) {
      issue('CORS_ORIGIN', 'must use https in production');
    }

    // Database connections must use TLS in production, unless communicating with an internal Docker service.
    const isInternalDb = values.DB_HOST === 'staging-db' || values.DB_HOST === 'localhost' || values.DB_HOST === '127.0.0.1' || values.DB_HOST?.includes('internal');
    if (values.NODE_ENV === 'production' && values.DB_SSL === false && !isInternalDb) {
      issue('DB_SSL', 'must be true in production');
    }

    // A custom storage endpoint must be encrypted in production, unless communicating with an internal Docker service.
    const isInternalS3 = typeof values.S3_ENDPOINT === 'string' && (values.S3_ENDPOINT.includes('staging-rustfs') || values.S3_ENDPOINT.includes('localhost') || values.S3_ENDPOINT.includes('127.0.0.1'));
    if (
      values.NODE_ENV === 'production' &&
      typeof values.S3_ENDPOINT === 'string' &&
      !values.S3_ENDPOINT.startsWith('https://') &&
      !isInternalS3
    ) {
      issue('S3_ENDPOINT', 'must use https in production');
    }
    if (
      values.NODE_ENV === 'production' &&
      typeof values.S3_PUBLIC_ENDPOINT === 'string' &&
      !values.S3_PUBLIC_ENDPOINT.startsWith('https://')
    ) {
      issue('S3_PUBLIC_ENDPOINT', 'must use https in production');
    }
    if (values.S3_PUBLIC_ENDPOINT !== undefined && values.S3_ENDPOINT === undefined) {
      issue('S3_PUBLIC_ENDPOINT', 'is only meaningful together with S3_ENDPOINT');
    }
  })
  .transform((values) => ({
    nodeEnv: values.NODE_ENV,
    isProduction: values.NODE_ENV === 'production',
    port: values.PORT,
    corsOrigin: values.CORS_ORIGIN,
    auth: {
      jwtSecret: values.JWT_SECRET,
      platformJwtSecret: values.PLATFORM_JWT_SECRET,
      platformRateLimitHmacSecret: values.PLATFORM_RATE_LIMIT_HMAC_SECRET,
      accessTokenExpiresIn: values.JWT_ACCESS_EXPIRES_IN.text,
      accessTokenTtlSeconds: values.JWT_ACCESS_EXPIRES_IN.seconds,
      refreshTokenExpiresIn: values.JWT_REFRESH_EXPIRES_IN.text,
      refreshTokenTtlSeconds: values.JWT_REFRESH_EXPIRES_IN.seconds,
    },
    tenantAccess: { requireSubscription: values.TENANT_REQUIRE_SUBSCRIPTION },
    database: {
      host: values.DB_HOST,
      port: values.DB_PORT,
      name: values.DB_NAME,
      ssl: values.DB_SSL,
      poolMax: values.DB_POOL_MAX,
      app: { user: values.DB_APP_USER, password: values.DB_APP_PASSWORD },
      platform:
        values.DB_PLATFORM_USER !== undefined && values.DB_PLATFORM_PASSWORD !== undefined
          ? { user: values.DB_PLATFORM_USER, password: values.DB_PLATFORM_PASSWORD }
          : null,
    },
    storage: {
      endpoint: values.S3_ENDPOINT ?? null,
      publicEndpoint: values.S3_PUBLIC_ENDPOINT ?? null,
      region: values.S3_REGION,
      bucket: values.S3_BUCKET,
      // RustFS (custom endpoint) needs path-style URLs; AWS S3 does not.
      forcePathStyle:
        values.S3_FORCE_PATH_STYLE !== undefined ? values.S3_FORCE_PATH_STYLE === 'true' : values.S3_ENDPOINT !== undefined,
      credentials:
        values.S3_ACCESS_KEY !== undefined && values.S3_SECRET_KEY !== undefined
          ? { accessKeyId: values.S3_ACCESS_KEY, secretAccessKey: values.S3_SECRET_KEY }
          : null,
    },
    redis: {
      host: values.REDIS_HOST,
      port: values.REDIS_PORT,
      password: values.REDIS_PASSWORD ?? null,
    },
  }));

export type Environment = z.output<typeof environmentSchema>;

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

/** Thrown when settings are invalid. The message lists variable names and rules only. */
export class EnvironmentValidationError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid environment configuration:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'EnvironmentValidationError';
    this.problems = problems;
  }
}

/**
 * Validates a set of environment variables. Pure function: pass process.env in the
 * application, or a plain object in tests.
 */
export function loadEnvironment(source: NodeJS.ProcessEnv): Environment {
  const result = environmentSchema.safeParse(source);
  if (!result.success) {
    // Only the path (variable name) and the rule message are used; never the input value.
    const problems = result.error.issues.map((problem) => {
      const name = problem.path.map(String).join('.') || '(environment)';
      return `${name}: ${problem.message}`;
    });
    throw new EnvironmentValidationError(problems);
  }
  return result.data;
}

let cachedEnvironment: Environment | undefined;

/**
 * Returns the validated settings for this process, validating process.env on first use.
 * Call it once at startup so the process fails fast if anything is missing.
 */
export function getEnvironment(): Environment {
  cachedEnvironment ??= loadEnvironment(process.env);
  return cachedEnvironment;
}
