/**
 * My Travelroad — Environment Configuration & Validation
 * Validates process.env using Zod schemas with fail-fast startup semantics.
 */

import net from "node:net";
import { z } from "zod";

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

const LOCAL_DB_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const STRICT_PG_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);

function parseUrlSafely(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return LOCAL_DB_HOSTS.has(normalized);
}

function isValidPostgresUrl(raw: string): boolean {
  const url = parseUrlSafely(raw);
  if (!url) return false;
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    return false;
  }
  return Boolean(url.hostname && url.hostname.trim().length > 0);
}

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

function validateProductionPostgresUrl(
  urlStr: string,
  fieldName: string,
  ctx: z.RefinementCtx,
  options: { rejectPgBouncer?: boolean } = {}
): URL | null {
  const parsed = parseUrlSafely(urlStr);
  if (!parsed) return null;

  if (isLocalHostname(parsed.hostname)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [fieldName],
      message: `${fieldName} in production cannot target local loopback hostnames.`,
    });
    return parsed;
  }

  const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase();
  if (!sslMode || !STRICT_PG_SSL_MODES.has(sslMode)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [fieldName],
      message: `${fieldName} targeting a non-local PostgreSQL host in production must enforce TLS (sslmode=require, verify-ca, or verify-full).`,
    });
  }

  if (
    options.rejectPgBouncer &&
    parsed.searchParams.get("pgbouncer")?.toLowerCase() === "true"
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [fieldName],
      message: `${fieldName} in production must bypass PgBouncer (pgbouncer=true is prohibited on direct migration URLs).`,
    });
  }

  return parsed;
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
    DIRECT_URL: optionalNormalizedUrl(
      "DIRECT_URL",
      isValidPostgresUrl,
      "postgresql:// or postgres://"
    ),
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
      return;
    }

    if (!data.DIRECT_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["DIRECT_URL"],
        message: "DIRECT_URL is required in production for unpooled database migrations.",
      });
    }

    const roleEntries: Array<{ key: "DATABASE_AUTH_URL" | "DATABASE_ADMIN_URL"; label: string; raw?: string }> = [
      { key: "DATABASE_AUTH_URL", label: "authentication", raw: data.DATABASE_AUTH_URL },
      { key: "DATABASE_ADMIN_URL", label: "administrative", raw: data.DATABASE_ADMIN_URL },
    ];
    for (const entry of roleEntries) {
      if (!entry.raw) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [entry.key],
          message: `${entry.key} is required in production for ${entry.label} role isolation.`,
        });
      }
    }

    const publicPg = validateProductionPostgresUrl(data.DATABASE_URL, "DATABASE_URL", ctx);
    if (data.DIRECT_URL) {
      validateProductionPostgresUrl(data.DIRECT_URL, "DIRECT_URL", ctx, {
        rejectPgBouncer: true,
      });
    }
    const authPg = data.DATABASE_AUTH_URL
      ? validateProductionPostgresUrl(data.DATABASE_AUTH_URL, "DATABASE_AUTH_URL", ctx)
      : null;
    const adminPg = data.DATABASE_ADMIN_URL
      ? validateProductionPostgresUrl(data.DATABASE_ADMIN_URL, "DATABASE_ADMIN_URL", ctx)
      : null;

    const distinctPairs: Array<[string, string | undefined, URL | null, string, string | undefined, URL | null]> = [
      ["DATABASE_AUTH_URL", data.DATABASE_AUTH_URL, authPg, "DATABASE_URL", data.DATABASE_URL, publicPg],
      ["DATABASE_ADMIN_URL", data.DATABASE_ADMIN_URL, adminPg, "DATABASE_URL", data.DATABASE_URL, publicPg],
      ["DATABASE_ADMIN_URL", data.DATABASE_ADMIN_URL, adminPg, "DATABASE_AUTH_URL", data.DATABASE_AUTH_URL, authPg],
    ];
    for (const [keyA, rawA, parsedA, keyB, rawB, parsedB] of distinctPairs) {
      if (!rawA || !rawB) continue;
      if (rawA === rawB) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [keyA],
          message: `${keyA} must be distinct from ${keyB} in production.`,
        });
      } else if (parsedA?.username && parsedB?.username && parsedA.username === parsedB.username) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [keyA],
          message: `${keyA} must use a distinct database role from ${keyB} in production.`,
        });
      }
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
      "postgresql://postgres:postgres@localhost:5432/mytravelroad_test?schema=public";
  }
  if (isTest && !sourceEnv.JWT_SECRET) {
    sourceEnv.JWT_SECRET =
      "default_test_jwt_secret_at_least_32_characters_long!";
  }
  return validateEnv(sourceEnv);
}

export const env = getActiveEnv();
