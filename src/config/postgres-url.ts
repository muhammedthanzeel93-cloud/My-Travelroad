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
const VALID_PG_POOL_MODES = new Set(["transaction", "session", "statement"]);
const VALID_BOOLEAN_STRINGS = new Set(["true", "false"]);

const SENSITIVE_PG_QUERY_PARAMS = new Set([
  "connection_limit",
  "connect_timeout",
  "pool_timeout",
  "socket_timeout",
  "statement_cache_size",
  "pgbouncer",
  "pool_mode",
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
export const MAX_DIRECT_CONNECTION_LIMIT = 5;

export const DEFAULT_ROLE_CONNECTION_LIMITS = {
  DATABASE_URL: 10,
  DATABASE_AUTH_URL: 5,
  DATABASE_ADMIN_URL: 5,
} as const;

export const MAX_ROLE_CONNECTION_LIMITS: Record<PostgresConnectionField, number> = {
  DATABASE_URL: MAX_APP_CONNECTION_LIMIT,
  DATABASE_AUTH_URL: MAX_AUTH_CONNECTION_LIMIT,
  DATABASE_ADMIN_URL: MAX_ADMIN_CONNECTION_LIMIT,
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

export const CANONICAL_CONNECTION_IDENTITIES = {
  DATABASE_URL: "app_user_login",
  DATABASE_AUTH_URL: "auth_service_login",
  DATABASE_ADMIN_URL: "admin_service_login",
  DIRECT_URL: "migration_owner",
} as const;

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
  | "DB_MAX_POOL_CONNECTIONS";

export interface ProductionPostgresIssue {
  field: PostgresEnvField;
  message: string;
}

export interface ProductionPostgresInputs {
  databaseUrl?: string;
  authUrl?: string;
  adminUrl?: string;
  directUrl?: string;
  expectedDatabaseName?: string;
  usernamePrefix?: string;
  poolerTenantId?: string;
  maxCombinedConnections?: number | string;
}

export interface PooledEndpointIndicators {
  hasPoolerPort: boolean;
  hasPoolerHostname: boolean;
  hasTransactionPoolMode: boolean;
  hasAnyPoolerEndpointHint: boolean;
  hasPgBouncerFlag: boolean;
  pgbouncerValue?: "true" | "false";
  poolModeValue?: "transaction" | "session" | "statement";
  isPooled: boolean;
}

export interface ParsedPoolParameters {
  connectionLimit?: number;
  connectTimeout?: number;
  poolTimeout?: number;
  socketTimeout?: number;
  statementCacheSize?: number;
  pgbouncerValue?: "true" | "false";
  poolModeValue?: "transaction" | "session" | "statement";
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

export function inspectPooledEndpointIndicators(url: URL): PooledEndpointIndicators {
  const pgbouncerValues = getAllCaseInsensitiveParamValues(url, "pgbouncer").map((v) =>
    v.trim().toLowerCase()
  );
  const poolModeValues = getAllCaseInsensitiveParamValues(url, "pool_mode").map((v) =>
    v.trim().toLowerCase()
  );

  const hasPgBouncerFlag = pgbouncerValues.includes("true");
  const hasTransactionPoolMode =
    poolModeValues.includes("transaction") || poolModeValues.includes("statement");
  const hasPoolerPort = url.port === "6543";
  const hasPoolerHostname = isPoolerHostnamePattern(url.hostname);
  const hasAnyPoolerEndpointHint =
    hasPoolerPort || hasPoolerHostname || hasTransactionPoolMode;

  const firstPgBouncer = pgbouncerValues[0];
  const pgbouncerValue =
    firstPgBouncer === "true" || firstPgBouncer === "false" ? firstPgBouncer : undefined;
  const firstPoolMode = poolModeValues[0];
  const poolModeValue = VALID_PG_POOL_MODES.has(firstPoolMode)
    ? (firstPoolMode as "transaction" | "session" | "statement")
    : undefined;

  return {
    hasPoolerPort,
    hasPoolerHostname,
    hasTransactionPoolMode,
    hasAnyPoolerEndpointHint,
    hasPgBouncerFlag,
    pgbouncerValue,
    poolModeValue,
    isPooled: hasPgBouncerFlag || hasAnyPoolerEndpointHint,
  };
}

export function isPooledPostgresUrl(url: URL): boolean {
  return inspectPooledEndpointIndicators(url).isPooled;
}

export function parseMaxPoolConnectionsBudget(raw?: number | string): {
  value: number;
  issue?: ProductionPostgresIssue;
} {
  if (raw === undefined) {
    return { value: DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS };
  }

  let parsed: number;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") {
      return { value: DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS };
    }
    if (!/^\d+$/.test(trimmed)) {
      return {
        value: DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS,
        issue: {
          field: "DB_MAX_POOL_CONNECTIONS",
          message: `DB_MAX_POOL_CONNECTIONS must be an integer between ${MIN_COMBINED_RUNTIME_CONNECTIONS} and ${HARD_MAX_COMBINED_RUNTIME_CONNECTIONS}.`,
        },
      };
    }
    parsed = Number.parseInt(trimmed, 10);
  } else if (typeof raw === "number") {
    parsed = raw;
  } else {
    return {
      value: DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS,
      issue: {
        field: "DB_MAX_POOL_CONNECTIONS",
        message: `DB_MAX_POOL_CONNECTIONS must be an integer between ${MIN_COMBINED_RUNTIME_CONNECTIONS} and ${HARD_MAX_COMBINED_RUNTIME_CONNECTIONS}.`,
      },
    };
  }

  if (
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_COMBINED_RUNTIME_CONNECTIONS ||
    parsed > HARD_MAX_COMBINED_RUNTIME_CONNECTIONS
  ) {
    return {
      value: DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS,
      issue: {
        field: "DB_MAX_POOL_CONNECTIONS",
        message: `DB_MAX_POOL_CONNECTIONS must be an integer between ${MIN_COMBINED_RUNTIME_CONNECTIONS} and ${HARD_MAX_COMBINED_RUNTIME_CONNECTIONS}.`,
      },
    };
  }

  return { value: parsed };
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
}

/**
 * Validates Prisma PostgreSQL connection pool limits, timeouts, duplicate sensitive query keys,
 * and PgBouncer / direct pool-mode consistency for a single parsed URL without ever exposing
 * credentials, hosts, or raw connection URLs.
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

  url.searchParams.forEach((rawVal, rawKey) => {
    const normalizedKey = rawKey.trim().toLowerCase();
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

  let poolModeValue: "transaction" | "session" | "statement" | undefined;
  let hasValidPoolModeParam = true;
  const poolModeVals = valuesByParam.get("pool_mode");
  if (!duplicatedKeys.has("pool_mode") && poolModeVals && poolModeVals.length === 1) {
    const rawPoolMode = poolModeVals[0];
    const normPoolMode = rawPoolMode.trim().toLowerCase();
    if (normPoolMode !== "") {
      if (rawPoolMode !== rawPoolMode.trim() || !VALID_PG_POOL_MODES.has(normPoolMode)) {
        hasValidPoolModeParam = false;
        issues.push({
          field,
          message: `${field} query parameter 'pool_mode' must be 'transaction', 'session', or 'statement'.`,
        });
      } else {
        poolModeValue = normPoolMode as "transaction" | "session" | "statement";
      }
    }
  }

  const sslVals = valuesByParam.get("sslmode");
  const sslModeValue =
    !duplicatedKeys.has("sslmode") && sslVals && sslVals.length === 1
      ? sslVals[0].trim().toLowerCase() || undefined
      : undefined;

  const indicators = inspectPooledEndpointIndicators(url);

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
      indicators.isPooled ||
      pgbouncerValue === "true" ||
      poolModeValue !== undefined ||
      indicators.hasPoolerPort ||
      indicators.hasPoolerHostname
    ) {
      issues.push({
        field: "DIRECT_URL",
        message:
          "DIRECT_URL must bypass PgBouncer and transaction poolers (direct non-pooled migration connection required).",
      });
    }
  } else {
    if (pgbouncerValue === "true" && poolModeValue === "session") {
      issues.push({
        field,
        message: `${field} contains contradictory pool settings: 'pgbouncer=true' cannot be combined with 'pool_mode=session'.`,
      });
    } else if (
      poolModeValue === "session" &&
      (indicators.hasPoolerPort || indicators.hasPoolerHostname)
    ) {
      issues.push({
        field,
        message: `${field} cannot set 'pool_mode=session' on a detected pooled PostgreSQL endpoint; use transaction pooling with 'pgbouncer=true' or target an unpooled endpoint.`,
      });
    }

    if (
      pgbouncerValue === "false" &&
      (indicators.hasAnyPoolerEndpointHint || indicators.hasPoolerPort || indicators.hasPoolerHostname)
    ) {
      issues.push({
        field,
        message: `${field} sets 'pgbouncer=false' on a detected pooled PostgreSQL endpoint; PgBouncer transaction compatibility requires 'pgbouncer=true'.`,
      });
    } else if (
      indicators.hasAnyPoolerEndpointHint &&
      pgbouncerValue !== "true" &&
      hasValidPgBouncerParam &&
      !duplicatedKeys.has("pgbouncer") &&
      hasValidPoolModeParam
    ) {
      issues.push({
        field,
        message: `${field} targets a detected pooled PostgreSQL endpoint and must specify 'pgbouncer=true' to disable incompatible prepared statements.`,
      });
    }

    if (
      (pgbouncerValue === "true" || indicators.isPooled) &&
      statementCacheSize !== undefined &&
      statementCacheSize > 0
    ) {
      issues.push({
        field,
        message: `${field} cannot combine 'statement_cache_size' > 0 with PgBouncer or transaction pooling; omit it or set 'statement_cache_size=0'.`,
      });
    }
  }

  return {
    parsed: {
      connectionLimit,
      connectTimeout,
      poolTimeout,
      socketTimeout,
      statementCacheSize,
      pgbouncerValue,
      poolModeValue,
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
  const isPooled = isPooledPostgresUrl(url);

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
    },
    issues,
  };
}

/**
 * Resolves the effective per-role PostgreSQL connection pool policy and combined replica budget.
 * Uses explicit query parameters when specified and documented defaults otherwise.
 */
export function resolveRuntimePoolPolicy(
  inputs: Pick<
    ProductionPostgresInputs,
    "databaseUrl" | "authUrl" | "adminUrl" | "maxCombinedConnections"
  >
): ResolvedRuntimePoolPolicy {
  const { value: maxCombinedConnections } = parseMaxPoolConnectionsBudget(
    inputs.maxCombinedConnections
  );

  const resolveRole = (
    field: "DATABASE_URL" | "DATABASE_AUTH_URL" | "DATABASE_ADMIN_URL",
    raw?: string
  ): ResolvedRolePoolPolicy => {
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
      isPooled: parsed.indicators.isPooled,
    };
  };

  const app = resolveRole("DATABASE_URL", inputs.databaseUrl);
  const auth = resolveRole("DATABASE_AUTH_URL", inputs.authUrl);
  const admin = resolveRole("DATABASE_ADMIN_URL", inputs.adminUrl);

  return {
    app,
    auth,
    admin,
    totalConnections: app.connectionLimit + auth.connectionLimit + admin.connectionLimit,
    maxCombinedConnections,
  };
}

/**
 * Materializes documented connection_limit and timeout defaults onto an ALREADY VALIDATED
 * non-production datasource URL when omitted. Never mutates invalid URLs or alters URLs
 * whose pool and timeout parameters are already explicitly configured.
 */
export function resolveRuntimeDatasourceUrl(
  validatedUrl: string,
  field: "DATABASE_URL" | "DATABASE_AUTH_URL" | "DATABASE_ADMIN_URL",
  policy: ResolvedRolePoolPolicy,
  applyDefaultsWhenOmitted: boolean
): string {
  const trimmed = validatedUrl.trim();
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

  const url = parseUrlSafely(trimmed);
  if (!url) {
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
 * Validates pool sizing, timeout bounds, duplicate parameters, and PgBouncer / unpooled DIRECT_URL
 * rules across all provided PostgreSQL environment variables (usable in all environments).
 */
export function validatePostgresPoolPolicyForEnv(
  inputs: Pick<
    ProductionPostgresInputs,
    "databaseUrl" | "authUrl" | "adminUrl" | "directUrl" | "maxCombinedConnections"
  > & { nodeEnv?: string }
): ProductionPostgresIssue[] {
  const issues: ProductionPostgresIssue[] = [];
  const requireExplicitPoolAndTimeouts = inputs.nodeEnv === "production";

  const { value: maxCombinedConnections, issue: budgetIssue } =
    parseMaxPoolConnectionsBudget(inputs.maxCombinedConnections);
  if (budgetIssue) {
    issues.push(budgetIssue);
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

  return issues;
}

/**
 * Validates runtime application PostgreSQL URLs (and DIRECT_URL when strict production mode is enabled)
 * for existence, exact canonical identity mapping, distinct role identities, shared target database,
 * TLS, bounded pool/timeout parameters, PgBouncer transaction compatibility, and unpooled migrations
 * without exposing credentials or hosts.
 */
export function validateRuntimeStartupPostgresEnvironment(
  inputs: ProductionPostgresInputs,
  options: RuntimeStartupPostgresOptions = {}
): ProductionPostgresIssue[] {
  const requireStrictProd = options.requireStrictProductionSecurity ?? true;
  const issues: ProductionPostgresIssue[] = [];
  const expectedDb = inputs.expectedDatabaseName?.trim() || undefined;
  const rawPrefix = inputs.usernamePrefix?.trim() || undefined;
  const rawTenantId = inputs.poolerTenantId?.trim() || undefined;

  const { value: maxCombinedConnections, issue: budgetIssue } =
    parseMaxPoolConnectionsBudget(inputs.maxCombinedConnections);
  if (budgetIssue) {
    issues.push(budgetIssue);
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

  const directRaw = inputs.directUrl?.trim();
  const definitions: Array<{
    field: PostgresConnectionField;
    label: string;
    raw?: string;
    isRuntime: boolean;
  }> = [
    { field: "DATABASE_URL", label: "public application", raw: inputs.databaseUrl?.trim(), isRuntime: true },
    { field: "DATABASE_AUTH_URL", label: "authentication", raw: inputs.authUrl?.trim(), isRuntime: true },
    { field: "DATABASE_ADMIN_URL", label: "administrative", raw: inputs.adminUrl?.trim(), isRuntime: true },
    ...(requireStrictProd || directRaw
      ? [{ field: "DIRECT_URL" as const, label: "migration", raw: directRaw, isRuntime: false }]
      : []),
  ];

  const entries: ParsedRoleUrlEntry[] = definitions.map((def) => {
    const parsed = def.raw && isValidPostgresUrl(def.raw) ? parseUrlSafely(def.raw) : null;
    const poolValidation = parsed
      ? validatePostgresUrlPoolAndPgBouncerParams(def.field, parsed, {
          requireExplicitPoolAndTimeouts: requireStrictProd && def.isRuntime,
          maxCombinedConnections,
        })
      : undefined;
    return {
      ...def,
      parsed,
      poolValidation,
      username: parsed ? extractNormalizedUsername(parsed) : "",
      databaseName: parsed ? extractDatabaseName(parsed) : null,
    };
  });

  for (const entry of entries) {
    if (!entry.raw) {
      const msg =
        entry.field === "DIRECT_URL"
          ? "DIRECT_URL is required in production for unpooled database migrations."
          : `${entry.field} is required for ${entry.label} role isolation.`;
      issues.push({ field: entry.field, message: msg });
      continue;
    }

    if (!entry.parsed || !entry.poolValidation) {
      issues.push({
        field: entry.field,
        message: `${entry.field} must be a valid postgresql:// or postgres:// URL.`,
      });
      continue;
    }

    issues.push(...entry.poolValidation.issues);

    const isLocalHost = isLocalHostname(entry.parsed.hostname);
    if (requireStrictProd && isLocalHost) {
      issues.push({
        field: entry.field,
        message: `${entry.field} in production cannot target local loopback hostnames.`,
      });
      continue;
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
      (!rawPrefix || validPrefix) &&
      (!rawTenantId || validTenantId)
    ) {
      const mismatch = classifyIdentityMismatch(
        entry.field,
        entry.isRuntime,
        entry.username,
        entry.parsed,
        CANONICAL_CONNECTION_IDENTITIES[entry.field],
        validPrefix,
        validTenantId
      );
      if (mismatch) {
        issues.push({
          field: entry.field,
          message: mismatch,
        });
      }
    }

    if (!entry.databaseName) {
      issues.push({
        field: entry.field,
        message: `${entry.field} must specify an explicit target PostgreSQL database name.`,
      });
    } else if (expectedDb && entry.databaseName !== expectedDb) {
      issues.push({
        field: entry.field,
        message: `${entry.field} does not target the expected PostgreSQL database specified by DATABASE_NAME.`,
      });
    }
  }

  const publicEntry = entries.find((e) => e.field === "DATABASE_URL")!;
  const authEntry = entries.find((e) => e.field === "DATABASE_AUTH_URL")!;
  const adminEntry = entries.find((e) => e.field === "DATABASE_ADMIN_URL")!;
  const directEntry = entries.find((e) => e.field === "DIRECT_URL");

  const runtimeEntries = [publicEntry, authEntry, adminEntry];
  if (
    runtimeEntries.every(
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
    if (combinedSum > maxCombinedConnections) {
      issues.push({
        field: "DATABASE_URL",
        message: `Combined PostgreSQL runtime pool connection_limit allocation (${combinedSum}) exceeds the approved per-instance budget (${maxCombinedConnections}).`,
      });
    }
  }

  const runtimePairs: Array<[ParsedRoleUrlEntry, ParsedRoleUrlEntry]> = [
    [authEntry, publicEntry],
    [adminEntry, publicEntry],
    [adminEntry, authEntry],
  ];
  for (const [entryA, entryB] of runtimePairs) {
    if (!entryA.raw || !entryB.raw) continue;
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

  for (const runtimeEntry of runtimeEntries) {
    if (directEntry?.raw && runtimeEntry.raw) {
      if (
        directEntry.raw === runtimeEntry.raw ||
        (directEntry.username &&
          runtimeEntry.username &&
          directEntry.username.toLowerCase() === runtimeEntry.username.toLowerCase())
      ) {
        issues.push({
          field: "DIRECT_URL",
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
