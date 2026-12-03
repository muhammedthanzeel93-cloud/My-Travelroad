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
 * - Supports explicit, regex-validated provider overrides only when configured:
 *     DB_USERNAME_PREFIX (e.g. "proj123_")
 *     DB_POOLER_TENANT_ID (e.g. Supavisor project ref appended ONLY on pooled runtime URLs)
 * - Rejects NOLOGIN group names, migration_owner at runtime, superusers, runtime roles on DIRECT_URL,
 *   arbitrary custom usernames, mismatched database names, missing TLS, and pooled DIRECT_URLs.
 */

const LOCAL_DB_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const STRICT_PG_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);

export const DB_USERNAME_PREFIX_REGEX = /^[a-z][a-z0-9_]{0,30}_$/;
export const DB_POOLER_TENANT_ID_REGEX = /^[a-z0-9]{4,32}$/;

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
  | "DB_POOLER_TENANT_ID";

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

export function isPooledPostgresUrl(url: URL): boolean {
  if (url.searchParams.get("pgbouncer")?.toLowerCase() === "true") {
    return true;
  }
  const poolMode = url.searchParams.get("pool_mode")?.toLowerCase();
  if (poolMode === "transaction" || poolMode === "statement") {
    return true;
  }
  if (url.port === "6543") {
    return true;
  }
  const host = url.hostname.toLowerCase();
  return (
    host.includes("-pooler.") ||
    host.includes(".pooler.") ||
    host.startsWith("pooler.") ||
    host.startsWith("pgbouncer.") ||
    host.includes(".pgbouncer.")
  );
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
  username: string;
  databaseName: string | null;
  isRuntime: boolean;
}

export interface RuntimeStartupPostgresOptions {
  /**
   * Enforces full hosted-production security constraints (non-loopback hosts,
   * mandatory TLS on all hosts, and unpooled DIRECT_URL = migration_owner).
   * When false, all three separated runtime role identities remain mandatory,
   * while loopback development/CI hosts and omitted DIRECT_URL are permitted.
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
 * Validates runtime application PostgreSQL URLs (and DIRECT_URL when strict production mode is enabled)
 * for existence, exact canonical identity mapping, distinct role identities, shared target database,
 * TLS, and unpooled migrations without exposing credentials or hosts.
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

  const definitions: Array<{
    field: PostgresConnectionField;
    label: string;
    raw?: string;
    isRuntime: boolean;
  }> = [
    { field: "DATABASE_URL", label: "public application", raw: inputs.databaseUrl?.trim(), isRuntime: true },
    { field: "DATABASE_AUTH_URL", label: "authentication", raw: inputs.authUrl?.trim(), isRuntime: true },
    { field: "DATABASE_ADMIN_URL", label: "administrative", raw: inputs.adminUrl?.trim(), isRuntime: true },
    ...(requireStrictProd
      ? [{ field: "DIRECT_URL" as const, label: "migration", raw: inputs.directUrl?.trim(), isRuntime: false }]
      : []),
  ];

  const entries: ParsedRoleUrlEntry[] = definitions.map((def) => {
    const parsed = def.raw && isValidPostgresUrl(def.raw) ? parseUrlSafely(def.raw) : null;
    return {
      ...def,
      parsed,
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

    if (!entry.parsed) {
      issues.push({
        field: entry.field,
        message: `${entry.field} must be a valid postgresql:// or postgres:// URL.`,
      });
      continue;
    }

    const isLocalHost = isLocalHostname(entry.parsed.hostname);
    if (requireStrictProd && isLocalHost) {
      issues.push({
        field: entry.field,
        message: `${entry.field} in production cannot target local loopback hostnames.`,
      });
      continue;
    }

    const sslMode = entry.parsed.searchParams.get("sslmode")?.toLowerCase();
    if (!isLocalHost && (!sslMode || !STRICT_PG_SSL_MODES.has(sslMode))) {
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

    if (entry.field === "DIRECT_URL" && isPooledPostgresUrl(entry.parsed)) {
      issues.push({
        field: "DIRECT_URL",
        message:
          "DIRECT_URL in production must bypass PgBouncer and transaction poolers (direct non-pooled migration connection required).",
      });
    }
  }

  const publicEntry = entries.find((e) => e.field === "DATABASE_URL")!;
  const authEntry = entries.find((e) => e.field === "DATABASE_AUTH_URL")!;
  const adminEntry = entries.find((e) => e.field === "DATABASE_ADMIN_URL")!;
  const directEntry = entries.find((e) => e.field === "DIRECT_URL");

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

  for (const runtimeEntry of [publicEntry, authEntry, adminEntry]) {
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
 * optional explicit provider prefix/tenant overrides, shared target database, TLS, and unpooled migrations.
 * Never exposes passwords, hosts, or raw URLs in returned error messages.
 */
export function validateProductionPostgresEnvironment(
  inputs: ProductionPostgresInputs
): ProductionPostgresIssue[] {
  return validateRuntimeStartupPostgresEnvironment(inputs, {
    requireStrictProductionSecurity: true,
  });
}
