/**
 * My Travelroad — Environment Configuration & Validation
 * Validates process.env using Zod schemas with fail-fast startup semantics.
 */

import net from "node:net";
import { z } from "zod";
import {
  DEFAULT_READINESS_PROBE_TIMEOUT_MS,
  MAX_READINESS_PROBE_TIMEOUT_MS,
  MIN_READINESS_PROBE_TIMEOUT_MS,
} from "../lib/readiness";
import {
  DB_POOLER_TENANT_ID_REGEX,
  DB_USERNAME_PREFIX_REGEX,
  DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS,
  HARD_MAX_COMBINED_RUNTIME_CONNECTIONS,
  MIN_COMBINED_RUNTIME_CONNECTIONS,
  isLocalHostname,
  isValidPostgresUrl,
  parseMaxPoolConnectionsBudget,
  parseOptionalBoundedIntegerSetting,
  parsePgBouncerModeSetting,
  parseUrlSafely,
  validateAuditWorkerPostgresEnvironment,
  validatePostgresPoolPolicyForEnv,
  validateProductionPostgresEnvironment,
  type PgBouncerServerMode,
} from "./postgres-url";

const READINESS_TIMEOUT_RANGE_MESSAGE = `READINESS_PROBE_TIMEOUT_MS must be an integer between ${MIN_READINESS_PROBE_TIMEOUT_MS} and ${MAX_READINESS_PROBE_TIMEOUT_MS} milliseconds.`;
const MAX_POOL_CONNECTIONS_RANGE_MESSAGE = `DB_MAX_POOL_CONNECTIONS must be an integer between ${MIN_COMBINED_RUNTIME_CONNECTIONS} and ${HARD_MAX_COMBINED_RUNTIME_CONNECTIONS}.`;

export const MIN_AUDIT_TELEMETRY_RETENTION_DAYS = 1;
export const DEFAULT_AUDIT_TELEMETRY_RETENTION_DAYS = 90;
export const MAX_AUDIT_TELEMETRY_RETENTION_DAYS = 365;
const AUDIT_RETENTION_RANGE_MESSAGE = `AUDIT_TELEMETRY_RETENTION_DAYS must be a positive integer between ${MIN_AUDIT_TELEMETRY_RETENTION_DAYS} and ${MAX_AUDIT_TELEMETRY_RETENTION_DAYS} days.`;

/**
 * Parses and validates AUDIT_TELEMETRY_RETENTION_DAYS (default 90 days, bounds 1..365 days).
 */
export function parseAuditTelemetryRetentionDays(val?: unknown): {
  value: number;
  issue?: string;
} {
  if (val === undefined) {
    return { value: DEFAULT_AUDIT_TELEMETRY_RETENTION_DAYS };
  }

  let parsed: number;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") {
      return { value: DEFAULT_AUDIT_TELEMETRY_RETENTION_DAYS };
    }
    if (!/^\d+$/.test(trimmed)) {
      return {
        value: DEFAULT_AUDIT_TELEMETRY_RETENTION_DAYS,
        issue: AUDIT_RETENTION_RANGE_MESSAGE,
      };
    }
    parsed = Number.parseInt(trimmed, 10);
  } else if (typeof val === "number") {
    parsed = val;
  } else {
    return {
      value: DEFAULT_AUDIT_TELEMETRY_RETENTION_DAYS,
      issue: AUDIT_RETENTION_RANGE_MESSAGE,
    };
  }

  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_AUDIT_TELEMETRY_RETENTION_DAYS ||
    parsed > MAX_AUDIT_TELEMETRY_RETENTION_DAYS
  ) {
    return {
      value: DEFAULT_AUDIT_TELEMETRY_RETENTION_DAYS,
      issue: AUDIT_RETENTION_RANGE_MESSAGE,
    };
  }

  return { value: parsed };
}

const TRUST_PROXY_PREDEFINED_RANGES = new Set([
  "loopback",
  "linklocal",
  "uniquelocal",
]);

/**
 * Validates a single Express/proxy-addr trust proxy entry:
 * - Named ranges: loopback | linklocal | uniquelocal
 * - IPv4 or IPv6 address, with optional bounded CIDR prefix (1..32 / 1..128)
 */
export function isValidTrustProxyEntry(entry: string): boolean {
  if (!entry || typeof entry !== "string") {
    return false;
  }

  if (TRUST_PROXY_PREDEFINED_RANGES.has(entry)) {
    return true;
  }

  const slashIdx = entry.lastIndexOf("/");
  const ipPart = slashIdx === -1 ? entry : entry.slice(0, slashIdx);
  const ipKind = net.isIP(ipPart);
  if (ipKind === 0) {
    return false;
  }

  if (slashIdx === -1) {
    return true;
  }

  const rangePart = entry.slice(slashIdx + 1);
  if (!/^\d+$/.test(rangePart)) {
    return false;
  }

  const prefix = Number.parseInt(rangePart, 10);
  const maxPrefix = ipKind === 6 ? 128 : 32;
  return prefix >= 1 && prefix <= maxPrefix;
}

/**
 * Validates that an origin string complies strictly with RFC 6454 serialized origin rules:
 * - Scheme must strictly be http: or https:
 * - Must contain a valid hostname (IP or domain name)
 * - Optional port
 * - NO wildcards (*)
 * - NO user credentials (user:pass@)
 * - NO URL paths (e.g. /path)
 * - NO query strings (?query)
 * - NO fragments (#hash)
 */
export function isValidHttpOrigin(origin: string): boolean {
  if (!origin || typeof origin !== "string") {
    return false;
  }

  // Reject wildcards anywhere in origin
  if (origin.includes("*")) {
    return false;
  }

  // Reject credentials / userinfo
  if (origin.includes("@")) {
    return false;
  }

  // Reject query strings or fragments
  if (origin.includes("?") || origin.includes("#")) {
    return false;
  }

  try {
    const url = new URL(origin);

    // Protocol must strictly be http: or https:
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return false;
    }

    // Must have a valid non-empty hostname
    if (!url.hostname) {
      return false;
    }

    // Must not contain credentials
    if (url.username || url.password) {
      return false;
    }

    // Must not contain any path beyond empty or "/"
    if (url.pathname && url.pathname !== "/") {
      return false;
    }

    // Ensure raw origin strictly matches serialized origin (without trailing slash)
    const normalizedRaw = origin.endsWith("/") ? origin.slice(0, -1) : origin;
    if (normalizedRaw !== url.origin) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

export { isLocalHostname };

function isValidRedisUrl(raw: string): boolean {
  const url = parseUrlSafely(raw);
  if (!url) return false;
  if (url.protocol !== "redis:" && url.protocol !== "rediss:") {
    return false;
  }
  return Boolean(url.hostname && url.hostname.trim().length > 0);
}

function optionalNormalizedUrl(
  fieldName: string,
  validator: (val: string) => boolean,
  expectedFormat: string
) {
  return z
    .string()
    .optional()
    .transform((val, ctx) => {
      if (val === undefined) return undefined;
      const trimmed = val.trim();
      if (trimmed === "") return undefined;
      if (!validator(trimmed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${fieldName} must be a valid ${expectedFormat} URL`,
        });
        return undefined;
      }
      return trimmed;
    });
}

export const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    DATABASE_URL: z
      .string()
      .min(1, "DATABASE_URL must be provided")
      .transform((val, ctx) => {
        const trimmed = val.trim();
        if (!isValidPostgresUrl(trimmed)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "DATABASE_URL must be a valid postgresql:// or postgres:// URL",
          });
          return "";
        }
        return trimmed;
      }),
    DATABASE_AUTH_URL: optionalNormalizedUrl(
      "DATABASE_AUTH_URL",
      isValidPostgresUrl,
      "postgresql:// or postgres://"
    ),
    DATABASE_ADMIN_URL: optionalNormalizedUrl(
      "DATABASE_ADMIN_URL",
      isValidPostgresUrl,
      "postgresql:// or postgres://"
    ),
    DATABASE_AUDIT_URL: optionalNormalizedUrl(
      "DATABASE_AUDIT_URL",
      isValidPostgresUrl,
      "postgresql:// or postgres://"
    ),
    AUDIT_WORKER_ENABLED: z
      .union([z.boolean(), z.string()])
      .optional()
      .transform((val, ctx): boolean => {
        if (val === undefined) return false;
        if (typeof val === "boolean") return val;
        const normalized = val.trim().toLowerCase();
        if (normalized === "" || normalized === "false") return false;
        if (normalized === "true") return true;
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "AUDIT_WORKER_ENABLED must be 'true' or 'false'.",
        });
        return false;
      }),
    AUDIT_TELEMETRY_RETENTION_DAYS: z
      .unknown()
      .optional()
      .transform((val, ctx): number => {
        const parsed = parseAuditTelemetryRetentionDays(val);
        if (parsed.issue) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: parsed.issue,
          });
        }
        return parsed.value;
      }),
    DIRECT_URL: optionalNormalizedUrl(
      "DIRECT_URL",
      isValidPostgresUrl,
      "postgresql:// or postgres://"
    ),
    DB_DEPLOYMENT_MAX_CONNECTIONS: z
      .unknown()
      .optional()
      .transform((val, ctx): number | undefined => {
        if (val === undefined) return undefined;
        if (typeof val !== "string" && typeof val !== "number") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "DB_DEPLOYMENT_MAX_CONNECTIONS must be an integer between 1 and 100000.",
          });
          return undefined;
        }
        const parsed = parseOptionalBoundedIntegerSetting(
          val,
          "DB_DEPLOYMENT_MAX_CONNECTIONS",
          1,
          100_000
        );
        if (parsed.issue) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: parsed.issue.message,
          });
        }
        return parsed.value;
      }),
    DB_MAX_REPLICAS: z
      .unknown()
      .optional()
      .transform((val, ctx): number | undefined => {
        if (val === undefined) return undefined;
        if (typeof val !== "string" && typeof val !== "number") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "DB_MAX_REPLICAS must be an integer between 1 and 1000.",
          });
          return undefined;
        }
        const parsed = parseOptionalBoundedIntegerSetting(val, "DB_MAX_REPLICAS", 1, 1000);
        if (parsed.issue) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: parsed.issue.message,
          });
        }
        return parsed.value;
      }),
    DATABASE_NAME: z
      .string()
      .optional()
      .transform((val) => {
        if (val === undefined) return undefined;
        const trimmed = val.trim();
        return trimmed === "" ? undefined : trimmed;
      }),
    DB_USERNAME_PREFIX: z
      .string()
      .optional()
      .transform((val, ctx) => {
        if (val === undefined) return undefined;
        const trimmed = val.trim();
        if (trimmed === "") return undefined;
        if (!DB_USERNAME_PREFIX_REGEX.test(trimmed)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "DB_USERNAME_PREFIX must match ^[a-z][a-z0-9_]{0,30}_$ (lowercase identifier ending with '_').",
          });
          return undefined;
        }
        return trimmed;
      }),
    DB_POOLER_TENANT_ID: z
      .string()
      .optional()
      .transform((val, ctx) => {
        if (val === undefined) return undefined;
        const trimmed = val.trim();
        if (trimmed === "") return undefined;
        if (!DB_POOLER_TENANT_ID_REGEX.test(trimmed)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "DB_POOLER_TENANT_ID must match ^[a-z0-9]{4,32}$ (lowercase alphanumeric tenant identifier).",
          });
          return undefined;
        }
        return trimmed;
      }),
    DB_MAX_POOL_CONNECTIONS: z
      .unknown()
      .optional()
      .transform((val, ctx): number => {
        if (val === undefined) {
          return DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS;
        }
        if (typeof val !== "string" && typeof val !== "number") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: MAX_POOL_CONNECTIONS_RANGE_MESSAGE,
          });
          return DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS;
        }
        const parsed = parseMaxPoolConnectionsBudget(val);
        if (parsed.issue) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: parsed.issue.message,
          });
          return DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS;
        }
        return parsed.value;
      }),
    DB_PGBOUNCER_MODE: z
      .string()
      .optional()
      .transform((val, ctx): PgBouncerServerMode | undefined => {
        if (val === undefined) return undefined;
        const parsed = parsePgBouncerModeSetting(val);
        if (parsed.issue) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: parsed.issue.message,
          });
          return undefined;
        }
        return parsed.value;
      }),
    CORS_ALLOWED_ORIGINS: z
      .string()
      .default("http://localhost:3000")
      .transform((val, ctx) => {
        const rawEntries = val.split(",").map((origin) => origin.trim());

        if (
          rawEntries.length === 0 ||
          (rawEntries.length === 1 && rawEntries[0] === "")
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "CORS_ALLOWED_ORIGINS must contain at least one valid HTTP(S) origin.",
          });
          return [];
        }

        if (rawEntries.some((entry) => entry.length === 0)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "CORS_ALLOWED_ORIGINS contains an empty origin entry.",
          });
          return [];
        }

        const validatedOrigins: string[] = [];

        for (const origin of rawEntries) {
          if (!isValidHttpOrigin(origin)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message:
                "CORS_ALLOWED_ORIGINS contains an invalid HTTP(S) origin entry.",
            });
            return [];
          }
          validatedOrigins.push(
            origin.endsWith("/") ? origin.slice(0, -1) : origin
          );
        }

        return validatedOrigins;
      }),
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    JWT_SECRET: z
      .string()
      .min(32, "JWT_SECRET must be at least 32 characters long for 256-bit entropy"),
    JWT_ISSUER: z.string().default("https://mytravelroad.com"),
    JWT_AUDIENCE: z.string().default("https://mytravelroad.com"),
    REDIS_URL: optionalNormalizedUrl(
      "REDIS_URL",
      isValidRedisUrl,
      "redis:// or rediss://"
    ),
    REDIS_HOST: z.string().default("127.0.0.1"),
    REDIS_PORT: z.coerce.number().int().min(1).max(65535).default(6379),
    REDIS_PASSWORD: z.string().optional(),
    REDIS_KEY_PREFIX: z.string().default(""),
    REDIS_TLS_ENABLED: z
      .union([z.boolean(), z.enum(["true", "false"])])
      .transform((val) => val === true || val === "true")
      .default(false),
    REDIS_SENTINEL_HOSTS: z.string().optional(),
    REDIS_SENTINEL_MASTER: z.string().optional(),
    READINESS_PROBE_TIMEOUT_MS: z
      .unknown()
      .optional()
      .transform((val, ctx): number => {
        if (val === undefined) {
          return DEFAULT_READINESS_PROBE_TIMEOUT_MS;
        }
        let parsed: number;
        if (typeof val === "string") {
          const trimmed = val.trim();
          if (trimmed === "") {
            return DEFAULT_READINESS_PROBE_TIMEOUT_MS;
          }
          if (!/^\d+$/.test(trimmed)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: READINESS_TIMEOUT_RANGE_MESSAGE,
            });
            return DEFAULT_READINESS_PROBE_TIMEOUT_MS;
          }
          parsed = Number.parseInt(trimmed, 10);
        } else if (typeof val === "number") {
          parsed = val;
        } else {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: READINESS_TIMEOUT_RANGE_MESSAGE,
          });
          return DEFAULT_READINESS_PROBE_TIMEOUT_MS;
        }

        if (
          !Number.isSafeInteger(parsed) ||
          parsed < MIN_READINESS_PROBE_TIMEOUT_MS ||
          parsed > MAX_READINESS_PROBE_TIMEOUT_MS
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: READINESS_TIMEOUT_RANGE_MESSAGE,
          });
          return DEFAULT_READINESS_PROBE_TIMEOUT_MS;
        }
        return parsed;
      }),
    TRUST_PROXY: z
      .string()
      .optional()
      .transform((val, ctx) => {
        if (val === undefined) return undefined;
        const trimmed = val.trim();
        if (trimmed === "") return undefined;
        const lower = trimmed.toLowerCase();
        if (lower === "true") return true;
        if (lower === "false") return false;
        if (/^-?\d+$/.test(trimmed)) {
          const hops = Number.parseInt(trimmed, 10);
          if (hops < 0 || hops > 32) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "TRUST_PROXY integer hop count must be between 0 and 32.",
            });
            return undefined;
          }
          return hops;
        }
        const entries = trimmed.split(",").map((entry) => entry.trim());
        if (entries.some((entry) => !isValidTrustProxyEntry(entry))) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message:
              "TRUST_PROXY must be 'true', 'false', an integer hop count (0-32), or comma-separated valid IP/CIDR/subnet keywords (loopback, linklocal, uniquelocal).",
          });
          return undefined;
        }
        return entries.join(", ");
      }),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV !== "production") {
      const nonProdPoolIssues = validatePostgresPoolPolicyForEnv({
        databaseUrl: data.DATABASE_URL,
        authUrl: data.DATABASE_AUTH_URL,
        adminUrl: data.DATABASE_ADMIN_URL,
        auditUrl: data.DATABASE_AUDIT_URL,
        directUrl: data.DIRECT_URL,
        maxCombinedConnections: data.DB_MAX_POOL_CONNECTIONS,
        pgbouncerMode: data.DB_PGBOUNCER_MODE,
        auditWorkerEnabled: data.AUDIT_WORKER_ENABLED,
        deploymentMaxConnections: data.DB_DEPLOYMENT_MAX_CONNECTIONS,
        maxReplicas: data.DB_MAX_REPLICAS,
        nodeEnv: data.NODE_ENV,
      });
      for (const issue of nonProdPoolIssues) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [issue.field],
          message: issue.message,
        });
      }

      if (data.AUDIT_WORKER_ENABLED) {
        const workerIssues = validateAuditWorkerPostgresEnvironment(
          {
            auditUrl: data.DATABASE_AUDIT_URL,
            databaseUrl: data.DATABASE_URL,
            authUrl: data.DATABASE_AUTH_URL,
            adminUrl: data.DATABASE_ADMIN_URL,
            directUrl: data.DIRECT_URL,
            expectedDatabaseName: data.DATABASE_NAME,
            usernamePrefix: data.DB_USERNAME_PREFIX,
            poolerTenantId: data.DB_POOLER_TENANT_ID,
            maxCombinedConnections: data.DB_MAX_POOL_CONNECTIONS,
            pgbouncerMode: data.DB_PGBOUNCER_MODE,
            deploymentMaxConnections: data.DB_DEPLOYMENT_MAX_CONNECTIONS,
            maxReplicas: data.DB_MAX_REPLICAS,
          },
          { requireStrictProductionSecurity: false }
        );
        for (const issue of workerIssues) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [issue.field],
            message: issue.message,
          });
        }
      }
      return;
    }

    const pgIssues = validateProductionPostgresEnvironment({
      databaseUrl: data.DATABASE_URL,
      authUrl: data.DATABASE_AUTH_URL,
      adminUrl: data.DATABASE_ADMIN_URL,
      auditUrl: data.DATABASE_AUDIT_URL,
      auditWorkerEnabled: data.AUDIT_WORKER_ENABLED,
      directUrl: data.DIRECT_URL,
      expectedDatabaseName: data.DATABASE_NAME,
      usernamePrefix: data.DB_USERNAME_PREFIX,
      poolerTenantId: data.DB_POOLER_TENANT_ID,
      maxCombinedConnections: data.DB_MAX_POOL_CONNECTIONS,
      pgbouncerMode: data.DB_PGBOUNCER_MODE,
      deploymentMaxConnections: data.DB_DEPLOYMENT_MAX_CONNECTIONS,
      maxReplicas: data.DB_MAX_REPLICAS,
    });
    for (const issue of pgIssues) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [issue.field],
        message: issue.message,
      });
    }

    const hasSentinel = Boolean(data.REDIS_SENTINEL_HOSTS && data.REDIS_SENTINEL_MASTER);
    if (!data.REDIS_URL && !hasSentinel && isLocalHostname(data.REDIS_HOST)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["REDIS_URL"],
        message:
          "Production requires explicit Redis configuration (REDIS_URL, Sentinel, or non-local REDIS_HOST).",
      });
    }

    if (data.REDIS_URL) {
      const redisParsed = parseUrlSafely(data.REDIS_URL);
      if (
        redisParsed &&
        !isLocalHostname(redisParsed.hostname) &&
        redisParsed.protocol !== "rediss:" &&
        !data.REDIS_TLS_ENABLED
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["REDIS_URL"],
          message:
            "Production REDIS_URL targeting a non-local host must use TLS (rediss:// or REDIS_TLS_ENABLED=true).",
        });
      }
    } else if (!isLocalHostname(data.REDIS_HOST) && !data.REDIS_TLS_ENABLED) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["REDIS_TLS_ENABLED"],
        message: "Production Redis connections to non-local hosts require TLS enabled.",
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

/**
 * Validates arbitrary environment variables against the schema.
 * Throws a formatted Error if validation fails.
 */
export function validateEnv(
  rawEnv: Record<string, string | undefined> = process.env
): Env {
  const result = envSchema.safeParse(rawEnv);
  if (!result.success) {
    const issues = result.error.issues || (result.error as any).errors || [];
    const formattedIssues = issues
      .map((issue: any) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(
      `[Configuration Error] Invalid environment configuration:\n${formattedIssues}`
    );
  }
  return result.data;
}

/**
 * Singleton parsed environment configuration.
 * In test mode without DATABASE_URL set, a fallback is provided so tests can run offline.
 */
function getActiveEnv(): Env {
  const isTest = process.env.NODE_ENV === "test";
  const sourceEnv = { ...process.env };
  if (isTest && !sourceEnv.DATABASE_URL) {
    sourceEnv.DATABASE_URL =
      "postgresql://no_fallback:unused@127.0.0.1:59999/no_fallback_test";
  }
  if (isTest && !sourceEnv.JWT_SECRET) {
    sourceEnv.JWT_SECRET =
      "default_test_jwt_secret_at_least_32_characters_long!";
  }
  return validateEnv(sourceEnv);
}

export const env = getActiveEnv();
