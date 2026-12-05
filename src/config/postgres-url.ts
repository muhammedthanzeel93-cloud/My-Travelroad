/**
 * My Travelroad — Shared PostgreSQL URL & Exact Identity Validation Helpers
 * Side-effect-free validation shared by environment parsing (env.ts)
 * and database lifecycle initialization (lib/db.ts).
 *
 * Security Invariants:
 * - Never interpolates passwords, full connection strings, usernames, or hosts into errors.
 * - Enforces exact production connection-to-identity mapping:
 *     DATABASE_URL       -> app_user_login
 *     DATABASE_AUTH_URL  -> auth_service_login
 *     DATABASE_ADMIN_URL -> admin_service_login
 *     DATABASE_AUDIT_URL -> audit_maintenance_login
 *     DIRECT_URL         -> migration_owner
 * - Enforces bounded Prisma connection_limit, timeout bounds (connect_timeout, pool_timeout,
 *   socket_timeout, statement_cache_size), combined replica connection budget, duplicate
 *   parameter rejection, and fail-closed PgBouncer / unpooled DIRECT_URL consistency.
 * - Supports explicit, regex-validated provider overrides only when configured:
 *     DB_USERNAME_PREFIX (e.g. "proj123_")
 *     DB_POOLER_TENANT_ID (e.g. Supavisor project ref appended ONLY on pooled runtime URLs)
 * - Rejects NOLOGIN group names, migration_owner at runtime, superusers, runtime roles on DIRECT_URL,
 *   arbitrary custom usernames, mismatched database names, missing TLS, and pooled DIRECT_URLs.
 */

const LOCAL_DB_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const STRICT_PG_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);
export const VALID_PGBOUNCER_MODES = ["transaction", "session", "statement"] as const;
export type PgBouncerServerMode = (typeof VALID_PGBOUNCER_MODES)[number];
const VALID_PGBOUNCER_MODE_SET = new Set<string>(VALID_PGBOUNCER_MODES);
const VALID_BOOLEAN_STRINGS = new Set(["true", "false"]);

/**
 * Explicit allowlist of PostgreSQL datasource query parameters supported by Prisma Client 5.22.0
 * and libpq/TLS configuration. Unsupported PgBouncer server-side directives such as `pool_mode`
 * are rejected from datasource URLs so they are never forwarded to `createPrismaClient()`.
 */
export const SUPPORTED_PRISMA_POSTGRES_QUERY_PARAMS = new Set([
  "schema",
  "connection_limit",
  "connect_timeout",
  "pool_timeout",
  "socket_timeout",
  "statement_cache_size",
  "pgbouncer",
  "sslmode",
  "sslcert",
  "sslkey",
  "sslrootcert",
  "sslidentity",
  "sslpassword",
  "sslaccept",
  "channel_binding",
  "application_name",
]);

const SENSITIVE_PG_QUERY_PARAMS = new Set([
  "connection_limit",
  "connect_timeout",
  "pool_timeout",
  "socket_timeout",
  "statement_cache_size",
  "pgbouncer",
  "sslmode",
  "schema",
]);

export const DB_USERNAME_PREFIX_REGEX = /^[a-z][a-z0-9_]{0,30}_$/;
export const DB_POOLER_TENANT_ID_REGEX = /^[a-z0-9]{4,32}$/;

/**
 * Documented Prisma 5.22.0 + PostgreSQL connection pool bounds and combined per-replica budget.
 * Because each API instance opens 3 independent PrismaClient pools (app, auth, admin),
 * omitting connection_limit would otherwise allocate 3 * (num_physical_cpus * 2 + 1) slots.
 */
export const MIN_POSTGRES_CONNECTION_LIMIT = 1;
export const MAX_APP_CONNECTION_LIMIT = 15;
export const MAX_AUTH_CONNECTION_LIMIT = 10;
export const MAX_ADMIN_CONNECTION_LIMIT = 10;
export const DEFAULT_AUDIT_CONNECTION_LIMIT = 1;
export const MIN_AUDIT_CONNECTION_LIMIT = 0;
export const MAX_AUDIT_CONNECTION_LIMIT = 2;
export const MAX_DIRECT_CONNECTION_LIMIT = 5;

export const DEFAULT_ROLE_CONNECTION_LIMITS = {
  DATABASE_URL: 10,
  DATABASE_AUTH_URL: 5,
  DATABASE_ADMIN_URL: 5,
  DATABASE_AUDIT_URL: DEFAULT_AUDIT_CONNECTION_LIMIT,
} as const;

export const CANONICAL_CONNECTION_IDENTITIES = {
  DATABASE_URL: "app_user_login",
  DATABASE_AUTH_URL: "auth_service_login",
  DATABASE_ADMIN_URL: "admin_service_login",
  DATABASE_AUDIT_URL: "audit_maintenance_login",
  DIRECT_URL: "migration_owner",
} as const;

export const MAX_ROLE_CONNECTION_LIMITS: Record<PostgresConnectionField, number> = {
  DATABASE_URL: MAX_APP_CONNECTION_LIMIT,
  DATABASE_AUTH_URL: MAX_AUTH_CONNECTION_LIMIT,
  DATABASE_ADMIN_URL: MAX_ADMIN_CONNECTION_LIMIT,
  DATABASE_AUDIT_URL: MAX_AUDIT_CONNECTION_LIMIT,
  DIRECT_URL: MAX_DIRECT_CONNECTION_LIMIT,
};

export const MIN_COMBINED_RUNTIME_CONNECTIONS = 3;
export const DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS = 20;
export const HARD_MAX_COMBINED_RUNTIME_CONNECTIONS = 30;

export const MIN_PG_CONNECT_TIMEOUT_SEC = 1;
export const MAX_PG_CONNECT_TIMEOUT_SEC = 30;
export const DEFAULT_PG_CONNECT_TIMEOUT_SEC = 5;

export const MIN_PG_POOL_TIMEOUT_SEC = 1;
export const MAX_PG_POOL_TIMEOUT_SEC = 30;
export const DEFAULT_PG_POOL_TIMEOUT_SEC = 10;

export const MIN_PG_SOCKET_TIMEOUT_SEC = 1;
export const MAX_PG_SOCKET_TIMEOUT_SEC = 60;

export const MIN_PG_STATEMENT_CACHE_SIZE = 0;
export const MAX_PG_STATEMENT_CACHE_SIZE = 1000;

const NOLOGIN_GROUP_ROLES = new Set([
  "app_user",
  "auth_service_role",
  "admin_service_role",
  "audit_maintenance_role",
]);

const SUPERUSER_ROLES = new Set([
  "postgres",
  "supabase_admin",
  "rdsadmin",
  "cloudsqlsuperuser",
  "azure_pg_admin",
]);

const RUNTIME_LOGIN_ROLES = new Set([
  "app_user_login",
  "auth_service_login",
  "admin_service_login",
  "audit_maintenance_login",
]);

export type PostgresConnectionField = keyof typeof CANONICAL_CONNECTION_IDENTITIES;

export type PostgresEnvField =
  | PostgresConnectionField
  | "DATABASE_NAME"
  | "DB_USERNAME_PREFIX"
  | "DB_POOLER_TENANT_ID"
  | "DB_MAX_POOL_CONNECTIONS"
  | "DB_PGBOUNCER_MODE"
  | "DB_DEPLOYMENT_MAX_CONNECTIONS"
  | "DB_MAX_REPLICAS";

export interface ProductionPostgresIssue {
  field: PostgresEnvField;
  message: string;
}

export interface ProductionPostgresInputs {
  databaseUrl?: string;
  authUrl?: string;
  adminUrl?: string;
  auditUrl?: string;
  directUrl?: string;
  expectedDatabaseName?: string;
  usernamePrefix?: string;
  poolerTenantId?: string;
  maxCombinedConnections?: number | string;
  pgbouncerMode?: string;
  auditWorkerEnabled?: boolean;
  deploymentMaxConnections?: number | string;
  maxReplicas?: number | string;
  migrationConnections?: number | string;
  operationalReserveConnections?: number | string;
}

export interface PooledEndpointIndicators {
  /** URL uses port 6543, a managed-provider convention often used for transaction poolers (heuristic only, not remote verification). */
  hasTransactionPoolerPortHeuristic: boolean;
  /** URL hostname matches common pooler DNS patterns (-pooler., .pooler., pooler., pgbouncer., .pgbouncer.) (heuristic only, not server mode). */
  hasPoolerHostnameHeuristic: boolean;
  /** URL sets Prisma Client's client-side `pgbouncer=true` compatibility flag (disables Quaint prepared-statement caching; not proof of remote server pool_mode). */
  hasPrismaPgBouncerCompatibilityFlag: boolean;
  /** Explicit singular boolean string value of the `pgbouncer` query parameter when present and valid. */
  prismaPgBouncerFlagValue?: "true" | "false";
  /** True iff URL matches an endpoint pooler heuristic (pooler hostname pattern or port 6543 convention). Excludes `hasPrismaPgBouncerCompatibilityFlag`. */
  isDetectedPoolerEndpoint: boolean;
  /** Operator-declared server mode from `DB_PGBOUNCER_MODE` (metadata declaration only; never remotely verified). */
  declaredPgBouncerServerMode?: PgBouncerServerMode;
  /** True iff operator explicitly declared `DB_PGBOUNCER_MODE="transaction"`. */
  isTransactionPoolingDeclared: boolean;
  /** True iff operator explicitly declared `DB_PGBOUNCER_MODE="statement"`. */
  isStatementPoolingDeclared: boolean;
  /** True iff operator explicitly declared `DB_PGBOUNCER_MODE="session"`. */
  isSessionPoolingDeclared: boolean;
  /** Always false: local URL parsing and environment configuration never connect to or remotely verify external PgBouncer settings. */
  isRemoteServerModeVerified: false;
  /** True when transaction/statement pooling is operator-declared OR the port 6543 convention heuristic applies, requiring Prisma's `pgbouncer=true` flag. */
  requiresPrismaPgBouncerCompatibility: boolean;
  /** Alias of `isDetectedPoolerEndpoint` for actual endpoint detection (e.g., `DB_POOLER_TENANT_ID` eligibility). Does not reflect Prisma client compatibility flags. */
  isPooled: boolean;
}

export interface ParsedPoolParameters {
  connectionLimit?: number;
  connectTimeout?: number;
  poolTimeout?: number;
  socketTimeout?: number;
  statementCacheSize?: number;
  prismaPgBouncerFlagValue?: "true" | "false";
  declaredPgBouncerServerMode?: PgBouncerServerMode;
  sslModeValue?: string;
  indicators: PooledEndpointIndicators;
}

export interface ResolvedRolePoolPolicy {
  connectionLimit: number;
  connectTimeout: number;
  poolTimeout: number;
  socketTimeout?: number;
  statementCacheSize?: number;
  connectionLimitSource: "explicit" | "default";
  connectTimeoutSource: "explicit" | "default";
  poolTimeoutSource: "explicit" | "default";
  isPooled: boolean;
  poolerIndicators?: PooledEndpointIndicators;
}

export interface ResolvedRuntimePoolPolicy {
  app: ResolvedRolePoolPolicy;
  auth: ResolvedRolePoolPolicy;
  admin: ResolvedRolePoolPolicy;
  totalConnections: number;
  maxCombinedConnections: number;
}

export function parseUrlSafely(raw: string): URL | null {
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

export function isValidPostgresUrl(raw: string): boolean {
  const url = parseUrlSafely(raw);
  if (!url) return false;
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    return false;
  }
  return Boolean(url.hostname && url.hostname.trim().length > 0);
}

export function extractNormalizedUsername(url: URL): string {
  if (!url.username) return "";
  try {
    return decodeURIComponent(url.username).trim();
  } catch {
    return url.username.trim();
  }
}

export function extractDatabaseName(url: URL): string | null {
  const rawPath = url.pathname.replace(/^\/+/, "");
  if (!rawPath || rawPath.includes("/")) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(rawPath).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    const trimmed = rawPath.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
}

function getAllCaseInsensitiveParamValues(url: URL, targetKey: string): string[] {
  const normalizedTarget = targetKey.toLowerCase();
  const values: string[] = [];
  url.searchParams.forEach((value, key) => {
    if (key.trim().toLowerCase() === normalizedTarget) {
      values.push(value);
    }
  });
  return values;
}

export function isPoolerHostnamePattern(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host.includes("-pooler.") ||
    host.includes(".pooler.") ||
    host.startsWith("pooler.") ||
    host.startsWith("pgbouncer.") ||
    host.includes(".pgbouncer.")
  );
}

export function getUnsupportedPrismaQueryParams(url: URL): string[] {
  const unsupported: string[] = [];
  url.searchParams.forEach((_value, key) => {
    const normalizedKey = key.trim().toLowerCase();
    if (!SUPPORTED_PRISMA_POSTGRES_QUERY_PARAMS.has(normalizedKey)) {
      unsupported.push(key);
    }
  });
  return unsupported;
}

/**
 * Classifies local URL endpoint heuristics, Prisma's client-side `pgbouncer=true`
 * compatibility flag, and operator-declared `DB_PGBOUNCER_MODE` metadata separately
 * without ever claiming remote server verification.
 *
 * Distinctions:
 * - Hostname patterns (`-pooler.`, `.pooler.`, `pooler.`, `pgbouncer.`, `.pgbouncer.`) are
 *   heuristics indicating a likely pooler endpoint, not its server `pool_mode`.
 * - Port `6543` is a managed-provider port convention heuristic, not verified server mode.
 * - `pgbouncer=true` is a Prisma Client / Quaint setting that disables client-side prepared
 *   statement caching; it is not proof of remote server configuration.
 * - `DB_PGBOUNCER_MODE` is an explicit operator declaration, not a remotely verified fact.
 */
export function inspectPooledEndpointIndicators(
  url: URL,
  pgbouncerMode?: PgBouncerServerMode
): PooledEndpointIndicators {
  const pgbouncerValues = getAllCaseInsensitiveParamValues(url, "pgbouncer").map((v) =>
    v.trim().toLowerCase()
  );

  const hasPrismaPgBouncerCompatibilityFlag = pgbouncerValues.includes("true");
  const hasTransactionPoolerPortHeuristic = url.port === "6543";
  const hasPoolerHostnameHeuristic = isPoolerHostnamePattern(url.hostname);
  const isDetectedPoolerEndpoint =
    hasTransactionPoolerPortHeuristic || hasPoolerHostnameHeuristic;

  const declaredPgBouncerServerMode = pgbouncerMode;
  const isTransactionPoolingDeclared = declaredPgBouncerServerMode === "transaction";
  const isStatementPoolingDeclared = declaredPgBouncerServerMode === "statement";
  const isSessionPoolingDeclared = declaredPgBouncerServerMode === "session";
  const requiresPrismaPgBouncerCompatibility =
    hasTransactionPoolerPortHeuristic ||
    isTransactionPoolingDeclared ||
    isStatementPoolingDeclared;

  const singlePgBouncer = pgbouncerValues.length === 1 ? pgbouncerValues[0] : undefined;
  const prismaPgBouncerFlagValue =
    singlePgBouncer === "true" || singlePgBouncer === "false" ? singlePgBouncer : undefined;

  return {
    hasTransactionPoolerPortHeuristic,
    hasPoolerHostnameHeuristic,
    hasPrismaPgBouncerCompatibilityFlag,
    prismaPgBouncerFlagValue,
    isDetectedPoolerEndpoint,
    declaredPgBouncerServerMode,
    isTransactionPoolingDeclared,
    isStatementPoolingDeclared,
    isSessionPoolingDeclared,
    isRemoteServerModeVerified: false,
    requiresPrismaPgBouncerCompatibility,
    isPooled: isDetectedPoolerEndpoint,
  };
}

export function isPooledPostgresUrl(
  url: URL,
  pgbouncerMode?: PgBouncerServerMode
): boolean {
  return inspectPooledEndpointIndicators(url, pgbouncerMode).isDetectedPoolerEndpoint;
}

/**
 * Returns true when a PostgreSQL URL carries any detected pooler endpoint indicator,
 * Prisma's client `pgbouncer=true` compatibility flag (including duplicates/case variants),
 * or unsupported `pool_mode` directives — all forbidden on direct migration/bootstrap URLs
 * (`DIRECT_URL`, `TEST_DATABASE_URL`, `TEST_MIGRATION_DATABASE_URL`).
 */
export function isDisallowedDirectMigrationUrl(
  url: URL,
  pgbouncerMode?: PgBouncerServerMode
): boolean {
  const indicators = inspectPooledEndpointIndicators(url, pgbouncerMode);
  if (indicators.isDetectedPoolerEndpoint || indicators.hasPrismaPgBouncerCompatibilityFlag) {
    return true;
  }
  const rawPoolModeValues = getAllCaseInsensitiveParamValues(url, "pool_mode").map((v) =>
    v.trim().toLowerCase()
  );
  return rawPoolModeValues.some((v) => VALID_PGBOUNCER_MODE_SET.has(v));
}

export function parsePgBouncerModeSetting(raw?: string): {
  value?: PgBouncerServerMode;
  issue?: ProductionPostgresIssue;
} {
  if (raw === undefined) {
    return { value: undefined };
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { value: undefined };
  }
  if (!VALID_PGBOUNCER_MODE_SET.has(trimmed)) {
    return {
      issue: {
        field: "DB_PGBOUNCER_MODE",
        message: "DB_PGBOUNCER_MODE must be 'transaction', 'session', or 'statement'.",
      },
    };
  }
  return { value: trimmed as PgBouncerServerMode };
}

export function parseOptionalBoundedIntegerSetting(
  raw: number | string | undefined,
  field: PostgresEnvField,
  min: number,
  max: number,
  defaultValue?: number
): { value: number | undefined; issue?: ProductionPostgresIssue } {
  const rangeMessage = `${field} must be an integer between ${min} and ${max}.`;
  if (raw === undefined) {
    return { value: defaultValue };
  }

  let parsed: number;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") {
      return { value: defaultValue };
    }
    if (!/^\d+$/.test(trimmed)) {
      return { value: defaultValue, issue: { field, message: rangeMessage } };
    }
    parsed = Number.parseInt(trimmed, 10);
  } else if (typeof raw === "number") {
    parsed = raw;
  } else {
    return { value: defaultValue, issue: { field, message: rangeMessage } };
  }

  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return { value: defaultValue, issue: { field, message: rangeMessage } };
  }

  return { value: parsed };
}

export function parseMaxPoolConnectionsBudget(raw?: number | string): {
  value: number;
  issue?: ProductionPostgresIssue;
} {
  const { value, issue } = parseOptionalBoundedIntegerSetting(
    raw,
    "DB_MAX_POOL_CONNECTIONS",
    MIN_COMBINED_RUNTIME_CONNECTIONS,
    HARD_MAX_COMBINED_RUNTIME_CONNECTIONS,
    DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS
  );
  return {
    value: value ?? DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS,
    issue,
  };
}

interface BoundedIntegerParamSpec {
  paramName: string;
  min: number;
  max: number;
  unit?: string;
}

function parseBoundedIntegerQueryParam(
  field: PostgresConnectionField,
  valuesByParam: Map<string, string[]>,
  spec: BoundedIntegerParamSpec,
  issues: ProductionPostgresIssue[]
): number | undefined {
  const values = valuesByParam.get(spec.paramName);
  if (!values || values.length !== 1) {
    return undefined;
  }

  const raw = values[0];
  if (raw.trim() === "") {
    return undefined;
  }

  const unitSuffix = spec.unit ? ` ${spec.unit}` : "";
  if (raw !== raw.trim() || !/^\d+$/.test(raw)) {
    issues.push({
      field,
      message: `${field} query parameter '${spec.paramName}' must be an integer between ${spec.min} and ${spec.max}${unitSuffix} (rejecting non-integer, zero, negative, or malformed values).`,
    });
    return undefined;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < spec.min || parsed > spec.max) {
    issues.push({
      field,
      message: `${field} query parameter '${spec.paramName}' must be an integer between ${spec.min} and ${spec.max}${unitSuffix}.`,
    });
    return undefined;
  }

  return parsed;
}

export interface ValidatePoolAndPgBouncerOptions {
  requireExplicitPoolAndTimeouts: boolean;
  maxCombinedConnections: number;
  pgbouncerMode?: PgBouncerServerMode;
}

/**
 * Validates Prisma PostgreSQL connection pool limits, timeouts, supported Prisma URL query keys,
 * duplicate sensitive parameters, and PgBouncer / direct pool-mode consistency for a single parsed URL
 * without ever exposing credentials, hosts, or raw connection URLs.
 */
export function validatePostgresUrlPoolAndPgBouncerParams(
  field: PostgresConnectionField,
  url: URL,
  options: ValidatePoolAndPgBouncerOptions
): { parsed: ParsedPoolParameters; issues: ProductionPostgresIssue[] } {
  const issues: ProductionPostgresIssue[] = [];
  const isRuntime = field !== "DIRECT_URL";
  const valuesByParam = new Map<string, string[]>();
  const nonCanonicalKeys = new Set<string>();
  const unsupportedKeys = new Set<string>();
  let sawPoolModeParam = false;

  url.searchParams.forEach((rawVal, rawKey) => {
    const normalizedKey = rawKey.trim().toLowerCase();
    if (!SUPPORTED_PRISMA_POSTGRES_QUERY_PARAMS.has(normalizedKey)) {
      if (normalizedKey === "pool_mode") {
        if (!sawPoolModeParam) {
          sawPoolModeParam = true;
          issues.push({
            field,
            message: `${field} must not include unsupported Prisma query parameter 'pool_mode' in the datasource URL; configure PgBouncer server-mode metadata separately via DB_PGBOUNCER_MODE.`,
          });
        }
        return;
      }
      if (!unsupportedKeys.has(normalizedKey)) {
        unsupportedKeys.add(normalizedKey);
        const safeKeyLabel = /^[a-z0-9_]{1,40}$/.test(normalizedKey)
          ? `'${normalizedKey}'`
          : "(unrecognized parameter)";
        issues.push({
          field,
          message: `${field} contains unsupported Prisma PostgreSQL query parameter ${safeKeyLabel}.`,
        });
      }
      return;
    }

    if (!SENSITIVE_PG_QUERY_PARAMS.has(normalizedKey)) {
      return;
    }
    if (rawKey !== normalizedKey && !nonCanonicalKeys.has(normalizedKey)) {
      nonCanonicalKeys.add(normalizedKey);
      issues.push({
        field,
        message: `${field} query parameter '${normalizedKey}' must use lowercase canonical naming (mixed-case or padded keys are ignored by database drivers).`,
      });
    }
    const existing = valuesByParam.get(normalizedKey);
    if (existing) {
      existing.push(rawVal);
    } else {
      valuesByParam.set(normalizedKey, [rawVal]);
    }
  });

  const duplicatedKeys = new Set<string>();
  valuesByParam.forEach((values, paramName) => {
    if (values.length > 1) {
      duplicatedKeys.add(paramName);
      issues.push({
        field,
        message: `${field} contains duplicate '${paramName}' query parameters, which creates ambiguous connection or security behavior.`,
      });
    } else if (values[0].trim() === "") {
      issues.push({
        field,
        message: `${field} specifies an empty '${paramName}' query parameter; omit it or provide a valid value.`,
      });
    }
  });

  const roleMaxLimit = MAX_ROLE_CONNECTION_LIMITS[field];
  const connectionLimit = parseBoundedIntegerQueryParam(
    field,
    valuesByParam,
    {
      paramName: "connection_limit",
      min: MIN_POSTGRES_CONNECTION_LIMIT,
      max: roleMaxLimit,
    },
    issues
  );
  const connectTimeout = parseBoundedIntegerQueryParam(
    field,
    valuesByParam,
    {
      paramName: "connect_timeout",
      min: MIN_PG_CONNECT_TIMEOUT_SEC,
      max: MAX_PG_CONNECT_TIMEOUT_SEC,
      unit: "seconds",
    },
    issues
  );
  const poolTimeout = parseBoundedIntegerQueryParam(
    field,
    valuesByParam,
    {
      paramName: "pool_timeout",
      min: MIN_PG_POOL_TIMEOUT_SEC,
      max: MAX_PG_POOL_TIMEOUT_SEC,
      unit: "seconds",
    },
    issues
  );
  const socketTimeout = parseBoundedIntegerQueryParam(
    field,
    valuesByParam,
    {
      paramName: "socket_timeout",
      min: MIN_PG_SOCKET_TIMEOUT_SEC,
      max: MAX_PG_SOCKET_TIMEOUT_SEC,
      unit: "seconds",
    },
    issues
  );
  const statementCacheSize = parseBoundedIntegerQueryParam(
    field,
    valuesByParam,
    {
      paramName: "statement_cache_size",
      min: MIN_PG_STATEMENT_CACHE_SIZE,
      max: MAX_PG_STATEMENT_CACHE_SIZE,
    },
    issues
  );

  if (
    isRuntime &&
    field !== "DATABASE_AUDIT_URL" &&
    connectionLimit !== undefined &&
    connectionLimit > options.maxCombinedConnections
  ) {
    issues.push({
      field,
      message: `${field} 'connection_limit' (${connectionLimit}) exceeds the maximum combined application pool budget (${options.maxCombinedConnections}).`,
    });
  }

  let pgbouncerValue: "true" | "false" | undefined;
  let hasValidPgBouncerParam = true;
  const pgbouncerVals = valuesByParam.get("pgbouncer");
  if (!duplicatedKeys.has("pgbouncer") && pgbouncerVals && pgbouncerVals.length === 1) {
    const rawPgBouncer = pgbouncerVals[0];
    const normPgBouncer = rawPgBouncer.trim().toLowerCase();
    if (normPgBouncer !== "") {
      if (rawPgBouncer !== rawPgBouncer.trim() || !VALID_BOOLEAN_STRINGS.has(normPgBouncer)) {
        hasValidPgBouncerParam = false;
        issues.push({
          field,
          message: `${field} query parameter 'pgbouncer' must be 'true' or 'false'.`,
        });
      } else {
        pgbouncerValue = normPgBouncer as "true" | "false";
      }
    }
  }

  const sslVals = valuesByParam.get("sslmode");
  const sslModeValue =
    !duplicatedKeys.has("sslmode") && sslVals && sslVals.length === 1
      ? sslVals[0].trim().toLowerCase() || undefined
      : undefined;

  const indicators = inspectPooledEndpointIndicators(url, options.pgbouncerMode);

  if (options.requireExplicitPoolAndTimeouts && isRuntime) {
    if (!valuesByParam.has("connection_limit")) {
      issues.push({
        field,
        message: `${field} in production must explicitly specify 'connection_limit' (integer ${MIN_POSTGRES_CONNECTION_LIMIT}..${roleMaxLimit}).`,
      });
    }
    if (!valuesByParam.has("connect_timeout")) {
      issues.push({
        field,
        message: `${field} in production must explicitly specify 'connect_timeout' (integer ${MIN_PG_CONNECT_TIMEOUT_SEC}..${MAX_PG_CONNECT_TIMEOUT_SEC} seconds).`,
      });
    }
    if (!valuesByParam.has("pool_timeout")) {
      issues.push({
        field,
        message: `${field} in production must explicitly specify 'pool_timeout' (integer ${MIN_PG_POOL_TIMEOUT_SEC}..${MAX_PG_POOL_TIMEOUT_SEC} seconds).`,
      });
    }
  }

  if (!isRuntime) {
    if (
      indicators.isDetectedPoolerEndpoint ||
      indicators.hasPrismaPgBouncerCompatibilityFlag ||
      sawPoolModeParam ||
      pgbouncerValue === "true" ||
      indicators.hasTransactionPoolerPortHeuristic ||
      indicators.hasPoolerHostnameHeuristic
    ) {
      issues.push({
        field: "DIRECT_URL",
        message:
          "DIRECT_URL must bypass PgBouncer and connection poolers (direct non-pooled migration connection required).",
      });
    }
  } else {
    const declaredMode = indicators.declaredPgBouncerServerMode;

    if (indicators.isTransactionPoolingDeclared || indicators.isStatementPoolingDeclared) {
      if (pgbouncerValue === "false") {
        issues.push({
          field,
          message: `${field} sets 'pgbouncer=false', which conflicts with operator-declared DB_PGBOUNCER_MODE='${declaredMode}'; Prisma Client requires 'pgbouncer=true' to disable client-side prepared-statement caching under ${declaredMode} pooling.`,
        });
      } else if (
        pgbouncerValue !== "true" &&
        hasValidPgBouncerParam &&
        !duplicatedKeys.has("pgbouncer")
      ) {
        issues.push({
          field,
          message: `${field} must specify 'pgbouncer=true' when operator-declared DB_PGBOUNCER_MODE='${declaredMode}' is configured so Prisma Client disables incompatible prepared-statement caching.`,
        });
      }
    } else if (indicators.hasTransactionPoolerPortHeuristic) {
      if (pgbouncerValue === "false") {
        issues.push({
          field,
          message: `${field} sets 'pgbouncer=false' on port 6543, which matches the common transaction-pooling port convention heuristic; 'pgbouncer=true' is required on port 6543 because remote PgBouncer server mode cannot be verified locally.`,
        });
      } else if (
        pgbouncerValue !== "true" &&
        hasValidPgBouncerParam &&
        !duplicatedKeys.has("pgbouncer")
      ) {
        issues.push({
          field,
          message: `${field} targets port 6543 (common transaction-pooling port convention heuristic) and must specify 'pgbouncer=true' to disable client-side prepared-statement caching because remote PgBouncer server mode cannot be verified locally.`,
        });
      }
    }

    if (statementCacheSize !== undefined && statementCacheSize > 0) {
      if (pgbouncerValue === "true") {
        issues.push({
          field,
          message: `${field} sets conflicting Prisma parameters: 'pgbouncer=true' disables client-side prepared-statement caching while 'statement_cache_size' > 0 requests caching; omit 'statement_cache_size' or set 'statement_cache_size=0'.`,
        });
      } else if (
        indicators.isTransactionPoolingDeclared ||
        indicators.isStatementPoolingDeclared
      ) {
        issues.push({
          field,
          message: `${field} sets 'statement_cache_size' > 0 with operator-declared DB_PGBOUNCER_MODE='${declaredMode}'; omit 'statement_cache_size' or set 'statement_cache_size=0'.`,
        });
      }
    }
  }

  return {
    parsed: {
      connectionLimit,
      connectTimeout,
      poolTimeout,
      socketTimeout,
      statementCacheSize,
      prismaPgBouncerFlagValue: pgbouncerValue,
      declaredPgBouncerServerMode: indicators.declaredPgBouncerServerMode,
      sslModeValue,
      indicators,
    },
    issues,
  };
}

function stripPrefixAndTenant(
  username: string,
  validPrefix: string,
  validTenantId?: string
): string {
  let base = username;
  if (validTenantId && base.endsWith(`.${validTenantId}`)) {
    base = base.slice(0, -(validTenantId.length + 1));
  }
  if (validPrefix && base.startsWith(validPrefix)) {
    base = base.slice(validPrefix.length);
  }
  return base;
}

function stripAnyKnownSeparator(username: string, validPrefix: string): string {
  const dotIdx = username.indexOf(".");
  const withoutDot = dotIdx > 0 ? username.slice(0, dotIdx) : username;
  if (validPrefix && withoutDot.startsWith(validPrefix)) {
    return withoutDot.slice(validPrefix.length);
  }
  return withoutDot;
}

function classifyIdentityMismatch(
  field: PostgresConnectionField,
  isRuntime: boolean,
  username: string,
  url: URL,
  expectedCanonical: string,
  validPrefix: string,
  validTenantId?: string
): string | null {
  const expectedBase = `${validPrefix}${expectedCanonical}`;
  const isPooled = inspectPooledEndpointIndicators(url).isDetectedPoolerEndpoint;

  if (username === expectedBase) {
    return null;
  }

  if (isRuntime && validTenantId && isPooled && username === `${expectedBase}.${validTenantId}`) {
    return null;
  }

  const lower = username.toLowerCase();
  const strippedExact = stripPrefixAndTenant(lower, validPrefix, validTenantId);
  const strippedAnyDot = stripAnyKnownSeparator(lower, validPrefix);

  if (
    SUPERUSER_ROLES.has(lower) ||
    SUPERUSER_ROLES.has(strippedExact) ||
    SUPERUSER_ROLES.has(strippedAnyDot)
  ) {
    return `${field} must not authenticate as a PostgreSQL superuser role in production; use ${expectedBase}.`;
  }

  if (
    NOLOGIN_GROUP_ROLES.has(lower) ||
    NOLOGIN_GROUP_ROLES.has(strippedExact) ||
    NOLOGIN_GROUP_ROLES.has(strippedAnyDot)
  ) {
    return `${field} must not authenticate as a NOLOGIN capability group role; use the dedicated LOGIN identity ${expectedBase}.`;
  }

  if (
    isRuntime &&
    (lower === "migration_owner" ||
      strippedExact === "migration_owner" ||
      strippedAnyDot === "migration_owner")
  ) {
    return `${field} must not use migration_owner for runtime application traffic; use a dedicated runtime identity (${expectedBase}).`;
  }

  if (
    !isRuntime &&
    (RUNTIME_LOGIN_ROLES.has(lower) ||
      RUNTIME_LOGIN_ROLES.has(strippedExact) ||
      RUNTIME_LOGIN_ROLES.has(strippedAnyDot))
  ) {
    return `DIRECT_URL must not use a runtime application identity; use a separate migration identity (${expectedBase}).`;
  }

  if (isRuntime && validTenantId && username === `${expectedBase}.${validTenantId}` && !isPooled) {
    return `${field} appended DB_POOLER_TENANT_ID without a pooled PostgreSQL endpoint; expected ${expectedBase}.`;
  }

  if (
    isRuntime &&
    (strippedExact === expectedCanonical || strippedAnyDot === expectedCanonical)
  ) {
    return `${field} does not match the required production PostgreSQL login identity (${expectedBase}); pooled tenant dot-suffixes require matching DB_POOLER_TENANT_ID configuration.`;
  }

  if (
    isRuntime &&
    (RUNTIME_LOGIN_ROLES.has(strippedExact) || RUNTIME_LOGIN_ROLES.has(strippedAnyDot))
  ) {
    return `${field} must authenticate as ${expectedBase} rather than another pool's runtime role (distinct database roles required).`;
  }

  return `${field} does not match the required production PostgreSQL login identity (${expectedBase}).`;
}

interface ParsedRoleUrlEntry {
  field: PostgresConnectionField;
  label: string;
  raw?: string;
  parsed: URL | null;
  poolValidation?: {
    parsed: ParsedPoolParameters;
    issues: ProductionPostgresIssue[];
  };
  username: string;
  databaseName: string | null;
  isRuntime: boolean;
}

export interface RuntimeStartupPostgresOptions {
  /**
   * Enforces full hosted-production security constraints (non-loopback hosts,
   * mandatory TLS on all hosts, explicit connection_limit/timeouts, and unpooled DIRECT_URL = migration_owner).
   * When false, all three separated runtime role identities remain mandatory,
   * while loopback development/CI hosts, omitted DIRECT_URL, and omitted non-prod pool/timeout defaults are permitted.
   */
  requireStrictProductionSecurity?: boolean;
}

export interface ExpectedRuntimeRolesResolution {
  prefix: string;
  roles: {
    app: string;
    auth: string;
    admin: string;
    audit: string;
  };
  issues: ProductionPostgresIssue[];
}

/**
 * Resolves the expected server-side PostgreSQL LOGIN roles (`current_user` / `session_user`)
 * after applying any explicit DB_USERNAME_PREFIX modifier.
 */
export function resolveExpectedRuntimeRoles(inputs: {
  usernamePrefix?: string;
}): ExpectedRuntimeRolesResolution {
  const issues: ProductionPostgresIssue[] = [];
  const rawPrefix = inputs.usernamePrefix?.trim() || undefined;
  let validPrefix = "";

  if (rawPrefix !== undefined) {
    if (!DB_USERNAME_PREFIX_REGEX.test(rawPrefix)) {
      issues.push({
        field: "DB_USERNAME_PREFIX",
        message:
          "DB_USERNAME_PREFIX must match ^[a-z][a-z0-9_]{0,30}_$ (lowercase identifier ending with '_').",
      });
    } else {
      validPrefix = rawPrefix;
    }
  }

  return {
    prefix: validPrefix,
    roles: {
      app: `${validPrefix}${CANONICAL_CONNECTION_IDENTITIES.DATABASE_URL}`,
      auth: `${validPrefix}${CANONICAL_CONNECTION_IDENTITIES.DATABASE_AUTH_URL}`,
      admin: `${validPrefix}${CANONICAL_CONNECTION_IDENTITIES.DATABASE_ADMIN_URL}`,
      audit: `${validPrefix}${CANONICAL_CONNECTION_IDENTITIES.DATABASE_AUDIT_URL}`,
    },
    issues,
  };
}

export interface DeploymentPoolBudgetInputs {
  perInstanceMaxConnections?: number | string;
  maxReplicas: number;
  migrationConnections: number;
  auditMaintenanceConnections?: number;
  operationalReserveConnections: number;
  databaseMaxConnections?: number;
  /** When true, throws an Error if totalMaxDatabaseConnections exceeds databaseMaxConnections. */
  enforceDatabaseLimit?: boolean;
}

export interface DeploymentPoolBudgetSummary {
  perInstanceMaxConnections: number;
  maxReplicas: number;
  maxAppConnections: number;
  migrationConnections: number;
  auditMaintenanceConnections: number;
  operationalReserveConnections: number;
  reservedNonAppConnections: number;
  totalMaxDatabaseConnections: number;
  databaseMaxConnections?: number;
  withinDatabaseLimit?: boolean;
}

function assertBoundedInt(value: number, label: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

/**
 * Calculates deployment-wide PostgreSQL connection consumption across all application replicas
 * plus migration_owner, audit_maintenance_login (default 1, max 2), and operational/monitoring reserves.
 * Note: DB_MAX_POOL_CONNECTIONS bounds a SINGLE application instance only; deployment-wide safety
 * depends on (maxReplicas * DB_MAX_POOL_CONNECTIONS + reserves) fitting PostgreSQL / PgBouncer capacity.
 */
export function calculateDeploymentPoolBudget(
  inputs: DeploymentPoolBudgetInputs
): DeploymentPoolBudgetSummary {
  const perInstanceBudget = parseMaxPoolConnectionsBudget(inputs.perInstanceMaxConnections);
  if (perInstanceBudget.issue) {
    throw new Error(perInstanceBudget.issue.message);
  }

  const maxReplicas = assertBoundedInt(inputs.maxReplicas, "maxReplicas", 1, 1000);
  const migrationConnections = assertBoundedInt(
    inputs.migrationConnections,
    "migrationConnections",
    0,
    50
  );
  const auditMaintenanceConnections = assertBoundedInt(
    inputs.auditMaintenanceConnections ?? DEFAULT_AUDIT_CONNECTION_LIMIT,
    "auditMaintenanceConnections",
    MIN_AUDIT_CONNECTION_LIMIT,
    MAX_AUDIT_CONNECTION_LIMIT
  );
  const operationalReserveConnections = assertBoundedInt(
    inputs.operationalReserveConnections,
    "operationalReserveConnections",
    0,
    500
  );

  const maxAppConnections = maxReplicas * perInstanceBudget.value;
  const reservedNonAppConnections =
    migrationConnections + auditMaintenanceConnections + operationalReserveConnections;
  const totalMaxDatabaseConnections = maxAppConnections + reservedNonAppConnections;

  let databaseMaxConnections: number | undefined;
  let withinDatabaseLimit: boolean | undefined;
  if (inputs.databaseMaxConnections !== undefined) {
    databaseMaxConnections = assertBoundedInt(
      inputs.databaseMaxConnections,
      "databaseMaxConnections",
      1,
      100_000
    );
    withinDatabaseLimit = totalMaxDatabaseConnections <= databaseMaxConnections;
    if (inputs.enforceDatabaseLimit && !withinDatabaseLimit) {
      throw new Error(
        `Deployment PostgreSQL connection budget (${totalMaxDatabaseConnections}) exceeds total databaseMaxConnections (${databaseMaxConnections}).`
      );
    }
  }

  return {
    perInstanceMaxConnections: perInstanceBudget.value,
    maxReplicas,
    maxAppConnections,
    migrationConnections,
    auditMaintenanceConnections,
    operationalReserveConnections,
    reservedNonAppConnections,
    totalMaxDatabaseConnections,
    databaseMaxConnections,
    withinDatabaseLimit,
  };
}

/**
 * Enforces that total deployment PostgreSQL connections (API replicas + migration + audit worker +
 * operational reserve) do not exceed total PostgreSQL capacity.
 */
export function assertDeploymentPoolBudgetWithinLimit(
  inputs: Omit<DeploymentPoolBudgetInputs, "enforceDatabaseLimit"> & {
    databaseMaxConnections: number;
  }
): DeploymentPoolBudgetSummary {
  return calculateDeploymentPoolBudget({
    ...inputs,
    enforceDatabaseLimit: true,
  });
}

function resolveSingleRolePoolPolicy(
  field: "DATABASE_URL" | "DATABASE_AUTH_URL" | "DATABASE_ADMIN_URL" | "DATABASE_AUDIT_URL",
  raw: string | undefined,
  maxCombinedConnections: number,
  pgbouncerMode?: PgBouncerServerMode
): ResolvedRolePoolPolicy {
  const defaultLimit = DEFAULT_ROLE_CONNECTION_LIMITS[field];
  const parsedUrl = raw && isValidPostgresUrl(raw.trim()) ? parseUrlSafely(raw.trim()) : null;
  if (!parsedUrl) {
    return {
      connectionLimit: defaultLimit,
      connectTimeout: DEFAULT_PG_CONNECT_TIMEOUT_SEC,
      poolTimeout: DEFAULT_PG_POOL_TIMEOUT_SEC,
      connectionLimitSource: "default",
      connectTimeoutSource: "default",
      poolTimeoutSource: "default",
      isPooled: false,
    };
  }

  const { parsed } = validatePostgresUrlPoolAndPgBouncerParams(field, parsedUrl, {
    requireExplicitPoolAndTimeouts: false,
    maxCombinedConnections,
    pgbouncerMode,
  });

  return {
    connectionLimit: parsed.connectionLimit ?? defaultLimit,
    connectTimeout: parsed.connectTimeout ?? DEFAULT_PG_CONNECT_TIMEOUT_SEC,
    poolTimeout: parsed.poolTimeout ?? DEFAULT_PG_POOL_TIMEOUT_SEC,
    socketTimeout: parsed.socketTimeout,
    statementCacheSize: parsed.statementCacheSize,
    connectionLimitSource: parsed.connectionLimit !== undefined ? "explicit" : "default",
    connectTimeoutSource: parsed.connectTimeout !== undefined ? "explicit" : "default",
    poolTimeoutSource: parsed.poolTimeout !== undefined ? "explicit" : "default",
    isPooled: parsed.indicators.isDetectedPoolerEndpoint,
    poolerIndicators: parsed.indicators,
  };
}

/**
 * Resolves the effective per-role PostgreSQL connection pool policy and combined per-instance budget.
 * Uses explicit query parameters when specified and documented defaults otherwise.
 */
export function resolveRuntimePoolPolicy(
  inputs: Pick<
    ProductionPostgresInputs,
    "databaseUrl" | "authUrl" | "adminUrl" | "maxCombinedConnections" | "pgbouncerMode"
  >
): ResolvedRuntimePoolPolicy {
  const { value: maxCombinedConnections } = parseMaxPoolConnectionsBudget(
    inputs.maxCombinedConnections
  );
  const { value: pgbouncerMode } = parsePgBouncerModeSetting(inputs.pgbouncerMode);

  const app = resolveSingleRolePoolPolicy(
    "DATABASE_URL",
    inputs.databaseUrl,
    maxCombinedConnections,
    pgbouncerMode
  );
  const auth = resolveSingleRolePoolPolicy(
    "DATABASE_AUTH_URL",
    inputs.authUrl,
    maxCombinedConnections,
    pgbouncerMode
  );
  const admin = resolveSingleRolePoolPolicy(
    "DATABASE_ADMIN_URL",
    inputs.adminUrl,
    maxCombinedConnections,
    pgbouncerMode
  );

  return {
    app,
    auth,
    admin,
    totalConnections: app.connectionLimit + auth.connectionLimit + admin.connectionLimit,
    maxCombinedConnections,
  };
}

export interface ResolvedAuditWorkerPoolPolicy {
  audit: ResolvedRolePoolPolicy;
  maxAuditConnections: number;
}

/**
 * Resolves the effective PostgreSQL connection pool policy for the isolated Audit Maintenance Worker
 * (`DATABASE_AUDIT_URL`), defaulting connection_limit to 1 and bounding to MAX_AUDIT_CONNECTION_LIMIT (2).
 */
export function resolveAuditWorkerPoolPolicy(
  inputs: Pick<ProductionPostgresInputs, "auditUrl" | "pgbouncerMode">
): ResolvedAuditWorkerPoolPolicy {
  const { value: pgbouncerMode } = parsePgBouncerModeSetting(inputs.pgbouncerMode);
  const audit = resolveSingleRolePoolPolicy(
    "DATABASE_AUDIT_URL",
    inputs.auditUrl,
    MAX_AUDIT_CONNECTION_LIMIT,
    pgbouncerMode
  );
  return {
    audit,
    maxAuditConnections: MAX_AUDIT_CONNECTION_LIMIT,
  };
}

/**
 * Materializes documented connection_limit and timeout defaults onto an ALREADY VALIDATED
 * non-production datasource URL when omitted. Verifies only Prisma-supported parameters are present
 * and never mutates invalid URLs or appends server-side metadata.
 */
export function resolveRuntimeDatasourceUrl(
  validatedUrl: string,
  field: "DATABASE_URL" | "DATABASE_AUTH_URL" | "DATABASE_ADMIN_URL" | "DATABASE_AUDIT_URL",
  policy: ResolvedRolePoolPolicy,
  applyDefaultsWhenOmitted: boolean
): string {
  const trimmed = validatedUrl.trim();
  const url = parseUrlSafely(trimmed);
  if (!url) {
    throw new Error(`${field} must be a valid PostgreSQL datasource URL.`);
  }

  const unsupported = getUnsupportedPrismaQueryParams(url);
  if (unsupported.length > 0) {
    throw new Error(
      `${field} contains unsupported Prisma query parameter(s) and cannot be forwarded to createPrismaClient().`
    );
  }

  if (!applyDefaultsWhenOmitted) {
    return trimmed;
  }
  if (
    policy.connectionLimitSource === "explicit" &&
    policy.connectTimeoutSource === "explicit" &&
    policy.poolTimeoutSource === "explicit"
  ) {
    return trimmed;
  }

  if (policy.connectionLimitSource === "default") {
    url.searchParams.set("connection_limit", String(policy.connectionLimit));
  }
  if (policy.connectTimeoutSource === "default") {
    url.searchParams.set("connect_timeout", String(policy.connectTimeout));
  }
  if (policy.poolTimeoutSource === "default") {
    url.searchParams.set("pool_timeout", String(policy.poolTimeout));
  }
  return url.toString();
}

/**
 * Validates pool sizing, timeout bounds, duplicate parameters, Prisma query allowlist, and
 * PgBouncer / unpooled DIRECT_URL / audit pool rules across all provided PostgreSQL env variables.
 */
export function validatePostgresPoolPolicyForEnv(
  inputs: Pick<
    ProductionPostgresInputs,
    | "databaseUrl"
    | "authUrl"
    | "adminUrl"
    | "auditUrl"
    | "directUrl"
    | "maxCombinedConnections"
    | "pgbouncerMode"
    | "auditWorkerEnabled"
    | "deploymentMaxConnections"
    | "maxReplicas"
  > & { nodeEnv?: string }
): ProductionPostgresIssue[] {
  const issues: ProductionPostgresIssue[] = [];
  const requireExplicitPoolAndTimeouts = inputs.nodeEnv === "production";

  const { value: maxCombinedConnections, issue: budgetIssue } =
    parseMaxPoolConnectionsBudget(inputs.maxCombinedConnections);
  if (budgetIssue) {
    issues.push(budgetIssue);
  }

  const { value: pgbouncerMode, issue: pgbouncerModeIssue } = parsePgBouncerModeSetting(
    inputs.pgbouncerMode
  );
  if (pgbouncerModeIssue) {
    issues.push(pgbouncerModeIssue);
  }

  const runtimeSpecs: Array<{
    field: "DATABASE_URL" | "DATABASE_AUTH_URL" | "DATABASE_ADMIN_URL";
    raw?: string;
  }> = [
    { field: "DATABASE_URL", raw: inputs.databaseUrl?.trim() },
    { field: "DATABASE_AUTH_URL", raw: inputs.authUrl?.trim() },
    { field: "DATABASE_ADMIN_URL", raw: inputs.adminUrl?.trim() },
  ];

  const resolvedRuntimeLimits: Array<{
    field: PostgresConnectionField;
    limit: number;
    hasExplicitOrValid: boolean;
  }> = [];

  for (const spec of runtimeSpecs) {
    if (!spec.raw) continue;
    const url = isValidPostgresUrl(spec.raw) ? parseUrlSafely(spec.raw) : null;
    if (!url) continue;

    const validation = validatePostgresUrlPoolAndPgBouncerParams(spec.field, url, {
      requireExplicitPoolAndTimeouts,
      maxCombinedConnections,
      pgbouncerMode,
    });
    issues.push(...validation.issues);

    const hasLimitIssue = validation.issues.some((i) =>
      i.message.includes("'connection_limit'")
    );
    resolvedRuntimeLimits.push({
      field: spec.field,
      limit: validation.parsed.connectionLimit ?? DEFAULT_ROLE_CONNECTION_LIMITS[spec.field],
      hasExplicitOrValid: !hasLimitIssue,
    });
  }

  let resolvedAuditConnections = inputs.auditWorkerEnabled ? DEFAULT_AUDIT_CONNECTION_LIMIT : 0;
  let auditLimitValid = true;
  const auditRaw = inputs.auditUrl?.trim();
  if (auditRaw) {
    const auditUrl = isValidPostgresUrl(auditRaw) ? parseUrlSafely(auditRaw) : null;
    if (auditUrl) {
      const auditValidation = validatePostgresUrlPoolAndPgBouncerParams(
        "DATABASE_AUDIT_URL",
        auditUrl,
        {
          requireExplicitPoolAndTimeouts,
          maxCombinedConnections: MAX_AUDIT_CONNECTION_LIMIT,
          pgbouncerMode,
        }
      );
      issues.push(...auditValidation.issues);
      auditLimitValid = !auditValidation.issues.some((i) =>
        i.message.includes("'connection_limit'")
      );
      resolvedAuditConnections =
        auditValidation.parsed.connectionLimit ?? DEFAULT_AUDIT_CONNECTION_LIMIT;
    }
  }

  if (inputs.directUrl?.trim()) {
    const directUrl = isValidPostgresUrl(inputs.directUrl.trim())
      ? parseUrlSafely(inputs.directUrl.trim())
      : null;
    if (directUrl) {
      const directValidation = validatePostgresUrlPoolAndPgBouncerParams(
        "DIRECT_URL",
        directUrl,
        {
          requireExplicitPoolAndTimeouts: false,
          maxCombinedConnections,
          pgbouncerMode,
        }
      );
      issues.push(...directValidation.issues);
    }
  }

  const allPresentValid =
    resolvedRuntimeLimits.length > 0 &&
    resolvedRuntimeLimits.every((entry) => entry.hasExplicitOrValid);
  if (allPresentValid) {
    const combinedSum = resolvedRuntimeLimits.reduce((sum, entry) => sum + entry.limit, 0);
    if (combinedSum > maxCombinedConnections) {
      issues.push({
        field: "DATABASE_URL",
        message: `Combined PostgreSQL runtime pool connection_limit allocation (${combinedSum}) exceeds the approved per-instance budget (${maxCombinedConnections}).`,
      });
    }
  }

  if (auditLimitValid) {
    validateDeploymentPoolBudgetInputs(
      inputs,
      resolvedAuditConnections,
      maxCombinedConnections,
      issues
    );
  }

  return issues;
}

interface RoleDefinitionSpec {
  field: PostgresConnectionField;
  label: string;
  raw?: string;
  isRuntime: boolean;
  missingMessage: string;
}

function validateSharedPostgresOptions(inputs: ProductionPostgresInputs) {
  const issues: ProductionPostgresIssue[] = [];
  const rawPrefix = inputs.usernamePrefix?.trim() || undefined;
  const rawTenantId = inputs.poolerTenantId?.trim() || undefined;

  const { value: maxCombinedConnections, issue: budgetIssue } =
    parseMaxPoolConnectionsBudget(inputs.maxCombinedConnections);
  if (budgetIssue) {
    issues.push(budgetIssue);
  }

  const { value: pgbouncerMode, issue: pgbouncerModeIssue } = parsePgBouncerModeSetting(
    inputs.pgbouncerMode
  );
  if (pgbouncerModeIssue) {
    issues.push(pgbouncerModeIssue);
  }

  const { prefix: validPrefix, issues: prefixIssues } = resolveExpectedRuntimeRoles({
    usernamePrefix: rawPrefix,
  });
  issues.push(...prefixIssues);

  let validTenantId: string | undefined;
  if (rawTenantId !== undefined) {
    if (!DB_POOLER_TENANT_ID_REGEX.test(rawTenantId)) {
      issues.push({
        field: "DB_POOLER_TENANT_ID",
        message:
          "DB_POOLER_TENANT_ID must match ^[a-z0-9]{4,32}$ (lowercase alphanumeric tenant identifier).",
      });
    } else {
      validTenantId = rawTenantId;
    }
  }

  return {
    issues,
    rawPrefix,
    rawTenantId,
    validPrefix,
    validTenantId,
    maxCombinedConnections,
    pgbouncerMode,
  };
}

function evaluateRoleUrlEntries(
  definitions: RoleDefinitionSpec[],
  config: {
    requireStrictProd: boolean;
    maxCombinedConnections: number;
    pgbouncerMode?: PgBouncerServerMode;
    expectedDb?: string;
    rawPrefix?: string;
    validPrefix: string;
    rawTenantId?: string;
    validTenantId?: string;
  },
  issues: ProductionPostgresIssue[]
): ParsedRoleUrlEntry[] {
  const entries: ParsedRoleUrlEntry[] = definitions.map((def) => {
    const parsed = def.raw && isValidPostgresUrl(def.raw) ? parseUrlSafely(def.raw) : null;
    const poolValidation = parsed
      ? validatePostgresUrlPoolAndPgBouncerParams(def.field, parsed, {
          requireExplicitPoolAndTimeouts: config.requireStrictProd && def.isRuntime,
          maxCombinedConnections:
            def.field === "DATABASE_AUDIT_URL"
              ? MAX_AUDIT_CONNECTION_LIMIT
              : config.maxCombinedConnections,
          pgbouncerMode: config.pgbouncerMode,
        })
      : undefined;
    return {
      field: def.field,
      label: def.label,
      raw: def.raw,
      parsed,
      poolValidation,
      username: parsed ? extractNormalizedUsername(parsed) : "",
      databaseName: parsed ? extractDatabaseName(parsed) : null,
      isRuntime: def.isRuntime,
    };
  });

  entries.forEach((entry, idx) => {
    const def = definitions[idx];
    if (!entry.raw) {
      issues.push({ field: entry.field, message: def.missingMessage });
      return;
    }

    if (!entry.parsed || !entry.poolValidation) {
      issues.push({
        field: entry.field,
        message: `${entry.field} must be a valid postgresql:// or postgres:// URL.`,
      });
      return;
    }

    issues.push(...entry.poolValidation.issues);

    const isLocalHost = isLocalHostname(entry.parsed.hostname);
    if (config.requireStrictProd && isLocalHost) {
      issues.push({
        field: entry.field,
        message: `${entry.field} in production cannot target local loopback hostnames.`,
      });
      return;
    }

    const sslMode = entry.poolValidation.parsed.sslModeValue;
    const hasDuplicateSsl = entry.poolValidation.issues.some((i) =>
      i.message.includes("duplicate 'sslmode'")
    );
    if (!isLocalHost && !hasDuplicateSsl && (!sslMode || !STRICT_PG_SSL_MODES.has(sslMode))) {
      issues.push({
        field: entry.field,
        message: `${entry.field} targeting a non-local PostgreSQL host must enforce TLS (sslmode=require, verify-ca, or verify-full).`,
      });
    }

    if (!entry.username) {
      issues.push({
        field: entry.field,
        message: `${entry.field} must specify an explicit database login identity.`,
      });
    } else if (
      (!config.rawPrefix || config.validPrefix) &&
      (!config.rawTenantId || config.validTenantId)
    ) {
      const mismatch = classifyIdentityMismatch(
        entry.field,
        entry.isRuntime,
        entry.username,
        entry.parsed,
        CANONICAL_CONNECTION_IDENTITIES[entry.field],
        config.validPrefix,
        config.validTenantId
      );
      if (mismatch) {
        issues.push({ field: entry.field, message: mismatch });
      }
    }

    if (!entry.databaseName) {
      issues.push({
        field: entry.field,
        message: `${entry.field} must specify an explicit target PostgreSQL database name.`,
      });
    } else if (config.expectedDb && entry.databaseName !== config.expectedDb) {
      issues.push({
        field: entry.field,
        message: `${entry.field} does not target the expected PostgreSQL database specified by DATABASE_NAME.`,
      });
    }
  });

  return entries;
}

function validateDeploymentPoolBudgetInputs(
  inputs: ProductionPostgresInputs,
  auditConnections: number,
  maxCombinedConnections: number,
  issues: ProductionPostgresIssue[]
): void {
  const deploymentLimit = parseOptionalBoundedIntegerSetting(
    inputs.deploymentMaxConnections,
    "DB_DEPLOYMENT_MAX_CONNECTIONS",
    1,
    100_000
  );
  if (deploymentLimit.issue) {
    issues.push(deploymentLimit.issue);
  }

  const maxReplicasParsed = parseOptionalBoundedIntegerSetting(
    inputs.maxReplicas,
    "DB_MAX_REPLICAS",
    1,
    1000,
    1
  );
  if (maxReplicasParsed.issue) {
    issues.push(maxReplicasParsed.issue);
  }

  if (deploymentLimit.value === undefined || deploymentLimit.issue || maxReplicasParsed.issue) {
    return;
  }

  const migrationConnections =
    typeof inputs.migrationConnections === "number"
      ? inputs.migrationConnections
      : typeof inputs.migrationConnections === "string" &&
          /^\d+$/.test(inputs.migrationConnections.trim())
        ? Number.parseInt(inputs.migrationConnections.trim(), 10)
        : 0;
  const operationalReserveConnections =
    typeof inputs.operationalReserveConnections === "number"
      ? inputs.operationalReserveConnections
      : typeof inputs.operationalReserveConnections === "string" &&
          /^\d+$/.test(inputs.operationalReserveConnections.trim())
        ? Number.parseInt(inputs.operationalReserveConnections.trim(), 10)
        : 0;

  try {
    const budget = calculateDeploymentPoolBudget({
      perInstanceMaxConnections: maxCombinedConnections,
      maxReplicas: maxReplicasParsed.value ?? 1,
      migrationConnections,
      auditMaintenanceConnections: auditConnections,
      operationalReserveConnections,
      databaseMaxConnections: deploymentLimit.value,
    });
    if (budget.withinDatabaseLimit === false) {
      issues.push({
        field: "DB_DEPLOYMENT_MAX_CONNECTIONS",
        message: `Total deployment PostgreSQL connection budget (${budget.totalMaxDatabaseConnections} = ${budget.maxAppConnections} API + ${budget.auditMaintenanceConnections} audit + ${budget.migrationConnections + budget.operationalReserveConnections} other reserves) exceeds DB_DEPLOYMENT_MAX_CONNECTIONS (${budget.databaseMaxConnections}).`,
      });
    }
  } catch (err) {
    issues.push({
      field: "DB_DEPLOYMENT_MAX_CONNECTIONS",
      message: err instanceof Error ? err.message : "Invalid deployment PostgreSQL connection budget.",
    });
  }
}

function assertDistinctPairwise(
  entryA: ParsedRoleUrlEntry | undefined,
  entryB: ParsedRoleUrlEntry | undefined,
  issues: ProductionPostgresIssue[]
): void {
  if (!entryA?.raw || !entryB?.raw) return;
  if (entryA.raw === entryB.raw) {
    issues.push({
      field: entryA.field,
      message: `${entryA.field} must be distinct from ${entryB.field}.`,
    });
  } else if (
    entryA.username &&
    entryB.username &&
    entryA.username.toLowerCase() === entryB.username.toLowerCase()
  ) {
    issues.push({
      field: entryA.field,
      message: `${entryA.field} and ${entryB.field} must authenticate as distinct database roles.`,
    });
  }
}

/**
 * Validates runtime application PostgreSQL URLs (plus optional DATABASE_AUDIT_URL, or mandatory
 * when auditWorkerEnabled is true, and DIRECT_URL when strict production mode is enabled)
 * without exposing credentials or hosts.
 */
export function validateRuntimeStartupPostgresEnvironment(
  inputs: ProductionPostgresInputs,
  options: RuntimeStartupPostgresOptions = {}
): ProductionPostgresIssue[] {
  const requireStrictProd = options.requireStrictProductionSecurity ?? true;
  const expectedDb = inputs.expectedDatabaseName?.trim() || undefined;
  const shared = validateSharedPostgresOptions(inputs);
  const issues = [...shared.issues];

  const auditRaw = inputs.auditUrl?.trim();
  const requireAuditUrl = Boolean(inputs.auditWorkerEnabled);
  const directRaw = inputs.directUrl?.trim();

  const definitions: RoleDefinitionSpec[] = [
    {
      field: "DATABASE_URL",
      label: "public application",
      raw: inputs.databaseUrl?.trim(),
      isRuntime: true,
      missingMessage: "DATABASE_URL is required for public application role isolation.",
    },
    {
      field: "DATABASE_AUTH_URL",
      label: "authentication",
      raw: inputs.authUrl?.trim(),
      isRuntime: true,
      missingMessage: "DATABASE_AUTH_URL is required for authentication role isolation.",
    },
    {
      field: "DATABASE_ADMIN_URL",
      label: "administrative",
      raw: inputs.adminUrl?.trim(),
      isRuntime: true,
      missingMessage: "DATABASE_ADMIN_URL is required for administrative role isolation.",
    },
    ...(requireAuditUrl || auditRaw
      ? [
          {
            field: "DATABASE_AUDIT_URL" as const,
            label: "audit maintenance",
            raw: auditRaw,
            isRuntime: true,
            missingMessage:
              "DATABASE_AUDIT_URL is required when audit worker mode is enabled (no fallback to DATABASE_URL or DIRECT_URL is permitted).",
          },
        ]
      : []),
    ...(requireStrictProd || directRaw
      ? [
          {
            field: "DIRECT_URL" as const,
            label: "migration",
            raw: directRaw,
            isRuntime: false,
            missingMessage: "DIRECT_URL is required in production for unpooled database migrations.",
          },
        ]
      : []),
  ];

  const entries = evaluateRoleUrlEntries(
    definitions,
    {
      requireStrictProd,
      maxCombinedConnections: shared.maxCombinedConnections,
      pgbouncerMode: shared.pgbouncerMode,
      expectedDb,
      rawPrefix: shared.rawPrefix,
      validPrefix: shared.validPrefix,
      rawTenantId: shared.rawTenantId,
      validTenantId: shared.validTenantId,
    },
    issues
  );

  const publicEntry = entries.find((e) => e.field === "DATABASE_URL")!;
  const authEntry = entries.find((e) => e.field === "DATABASE_AUTH_URL")!;
  const adminEntry = entries.find((e) => e.field === "DATABASE_ADMIN_URL")!;
  const auditEntry = entries.find((e) => e.field === "DATABASE_AUDIT_URL");
  const directEntry = entries.find((e) => e.field === "DIRECT_URL");

  const apiRuntimeEntries = [publicEntry, authEntry, adminEntry];
  if (
    apiRuntimeEntries.every(
      (e) =>
        Boolean(e.parsed && e.poolValidation) &&
        !e.poolValidation!.issues.some((i) => i.message.includes("'connection_limit'"))
    )
  ) {
    const appLimit =
      publicEntry.poolValidation!.parsed.connectionLimit ??
      DEFAULT_ROLE_CONNECTION_LIMITS.DATABASE_URL;
    const authLimit =
      authEntry.poolValidation!.parsed.connectionLimit ??
      DEFAULT_ROLE_CONNECTION_LIMITS.DATABASE_AUTH_URL;
    const adminLimit =
      adminEntry.poolValidation!.parsed.connectionLimit ??
      DEFAULT_ROLE_CONNECTION_LIMITS.DATABASE_ADMIN_URL;
    const combinedSum = appLimit + authLimit + adminLimit;
    if (combinedSum > shared.maxCombinedConnections) {
      issues.push({
        field: "DATABASE_URL",
        message: `Combined PostgreSQL runtime pool connection_limit allocation (${combinedSum}) exceeds the approved per-instance budget (${shared.maxCombinedConnections}).`,
      });
    }
  }

  const auditLimit =
    auditEntry?.poolValidation?.parsed.connectionLimit ??
    (requireAuditUrl || auditRaw ? DEFAULT_AUDIT_CONNECTION_LIMIT : 0);
  if (
    auditEntry === undefined ||
    !auditEntry.poolValidation?.issues.some((i) => i.message.includes("'connection_limit'"))
  ) {
    validateDeploymentPoolBudgetInputs(
      inputs,
      auditLimit,
      shared.maxCombinedConnections,
      issues
    );
  }

  assertDistinctPairwise(authEntry, publicEntry, issues);
  assertDistinctPairwise(adminEntry, publicEntry, issues);
  assertDistinctPairwise(adminEntry, authEntry, issues);
  assertDistinctPairwise(auditEntry, publicEntry, issues);
  assertDistinctPairwise(auditEntry, authEntry, issues);
  assertDistinctPairwise(auditEntry, adminEntry, issues);

  const allRuntimeEntries = auditEntry
    ? [...apiRuntimeEntries, auditEntry]
    : apiRuntimeEntries;
  for (const runtimeEntry of allRuntimeEntries) {
    if (directEntry?.raw && runtimeEntry.raw) {
      if (
        directEntry.raw === runtimeEntry.raw ||
        (directEntry.username &&
          runtimeEntry.username &&
          directEntry.username.toLowerCase() === runtimeEntry.username.toLowerCase())
      ) {
        issues.push({
          field: runtimeEntry.field === "DATABASE_AUDIT_URL" ? "DATABASE_AUDIT_URL" : "DIRECT_URL",
          message: `DIRECT_URL must use a separate migration identity and distinct database roles from ${runtimeEntry.field} in production.`,
        });
      }
    }

    if (
      publicEntry.databaseName &&
      runtimeEntry.field !== "DATABASE_URL" &&
      runtimeEntry.databaseName &&
      runtimeEntry.databaseName !== publicEntry.databaseName
    ) {
      issues.push({
        field: runtimeEntry.field,
        message: `${runtimeEntry.field} must target the same PostgreSQL database as DATABASE_URL.`,
      });
    }
  }

  if (
    directEntry &&
    publicEntry.databaseName &&
    directEntry.databaseName &&
    directEntry.databaseName !== publicEntry.databaseName
  ) {
    issues.push({
      field: "DIRECT_URL",
      message:
        "DIRECT_URL must target the same PostgreSQL database as DATABASE_URL in production.",
    });
  }

  return issues;
}

/**
 * Validates isolated Audit Maintenance Worker PostgreSQL configuration (`DATABASE_AUDIT_URL`),
 * requiring canonical `audit_maintenance_login`, TLS, bounded connection_limit (1..2),
 * PgBouncer compatibility, zero collision with web/admin/auth/direct URLs, and deployment pool budget limits.
 */
export function validateAuditWorkerPostgresEnvironment(
  inputs: Pick<
    ProductionPostgresInputs,
    | "auditUrl"
    | "databaseUrl"
    | "authUrl"
    | "adminUrl"
    | "directUrl"
    | "expectedDatabaseName"
    | "usernamePrefix"
    | "poolerTenantId"
    | "maxCombinedConnections"
    | "pgbouncerMode"
    | "deploymentMaxConnections"
    | "maxReplicas"
    | "migrationConnections"
    | "operationalReserveConnections"
  >,
  options: RuntimeStartupPostgresOptions = {}
): ProductionPostgresIssue[] {
  const requireStrictProd = options.requireStrictProductionSecurity ?? true;
  const expectedDb = inputs.expectedDatabaseName?.trim() || undefined;
  const shared = validateSharedPostgresOptions(inputs);
  const issues = [...shared.issues];

  const [auditEntry] = evaluateRoleUrlEntries(
    [
      {
        field: "DATABASE_AUDIT_URL",
        label: "audit maintenance",
        raw: inputs.auditUrl?.trim(),
        isRuntime: true,
        missingMessage:
          "DATABASE_AUDIT_URL is required when audit worker mode is enabled (no fallback to DATABASE_URL or DIRECT_URL is permitted).",
      },
    ],
    {
      requireStrictProd,
      maxCombinedConnections: MAX_AUDIT_CONNECTION_LIMIT,
      pgbouncerMode: shared.pgbouncerMode,
      expectedDb,
      rawPrefix: shared.rawPrefix,
      validPrefix: shared.validPrefix,
      rawTenantId: shared.rawTenantId,
      validTenantId: shared.validTenantId,
    },
    issues
  );

  const siblingDefs: Array<{ field: PostgresConnectionField; raw?: string }> = [
    { field: "DATABASE_URL", raw: inputs.databaseUrl?.trim() },
    { field: "DATABASE_AUTH_URL", raw: inputs.authUrl?.trim() },
    { field: "DATABASE_ADMIN_URL", raw: inputs.adminUrl?.trim() },
    { field: "DIRECT_URL", raw: inputs.directUrl?.trim() },
  ];

  for (const sibling of siblingDefs) {
    if (!sibling.raw || !auditEntry.raw) continue;
    const parsedSibling = isValidPostgresUrl(sibling.raw) ? parseUrlSafely(sibling.raw) : null;
    const siblingUsername = parsedSibling ? extractNormalizedUsername(parsedSibling) : "";
    const siblingDb = parsedSibling ? extractDatabaseName(parsedSibling) : null;

    if (
      auditEntry.raw === sibling.raw ||
      (auditEntry.username &&
        siblingUsername &&
        auditEntry.username.toLowerCase() === siblingUsername.toLowerCase())
    ) {
      issues.push({
        field: "DATABASE_AUDIT_URL",
        message: `DATABASE_AUDIT_URL must use a dedicated audit identity distinct from ${sibling.field}.`,
      });
    }

    if (
      sibling.field === "DATABASE_URL" &&
      siblingDb &&
      auditEntry.databaseName &&
      auditEntry.databaseName !== siblingDb
    ) {
      issues.push({
        field: "DATABASE_AUDIT_URL",
        message: "DATABASE_AUDIT_URL must target the same PostgreSQL database as DATABASE_URL.",
      });
    }
  }

  const auditLimit =
    auditEntry.poolValidation?.parsed.connectionLimit ?? DEFAULT_AUDIT_CONNECTION_LIMIT;
  if (!auditEntry.poolValidation?.issues.some((i) => i.message.includes("'connection_limit'"))) {
    validateDeploymentPoolBudgetInputs(
      inputs,
      auditLimit,
      shared.maxCombinedConnections,
      issues
    );
  }

  return issues;
}

/**
 * Validates production PostgreSQL URLs for existence, exact canonical identity mapping,
 * optional explicit provider prefix/tenant overrides, shared target database, TLS,
 * bounded pool limits & timeouts, PgBouncer transaction compatibility, and unpooled migrations.
 * Never exposes passwords, hosts, or raw URLs in returned error messages.
 */
export function validateProductionPostgresEnvironment(
  inputs: ProductionPostgresInputs
): ProductionPostgresIssue[] {
  return validateRuntimeStartupPostgresEnvironment(inputs, {
    requireStrictProductionSecurity: true,
  });
}
