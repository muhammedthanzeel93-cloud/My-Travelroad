/**
 * My Travelroad — Shared PostgreSQL URL & Role-Pool Validation Helpers
 * Side-effect-free validation shared by environment parsing (env.ts)
 * and database lifecycle initialization (lib/db.ts).
 *
 * Security Invariants:
 * - Never interpolates passwords, full connection strings, or raw URLs into errors.
 * - Enforces distinct non-empty LOGIN identities across runtime pools and migration URL.
 * - Rejects superuser, migration, and NOLOGIN group names on runtime connection pools.
 * - Enforces shared intended database target, TLS, and non-pooled migration connection.
 */

const LOCAL_DB_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const STRICT_PG_SSL_MODES = new Set(["require", "verify-ca", "verify-full"]);

const DISALLOWED_RUNTIME_DB_ROLES = new Set([
  "postgres",
  "migration_owner",
  "supabase_admin",
  "rdsadmin",
  "cloudsqlsuperuser",
  "azure_pg_admin",
  "app_user",
  "auth_service_role",
  "admin_service_role",
  "audit_maintenance_role",
]);

export type PostgresEnvField =
  | "DATABASE_URL"
  | "DATABASE_AUTH_URL"
  | "DATABASE_ADMIN_URL"
  | "DIRECT_URL"
  | "DATABASE_NAME";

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

export function isDisallowedRuntimeDbUsername(username: string): boolean {
  const lower = username.trim().toLowerCase();
  if (!lower) return false;
  if (DISALLOWED_RUNTIME_DB_ROLES.has(lower)) {
    return true;
  }
  const dotIdx = lower.indexOf(".");
  if (dotIdx > 0) {
    const baseRole = lower.slice(0, dotIdx);
    return DISALLOWED_RUNTIME_DB_ROLES.has(baseRole);
  }
  return false;
}

export function isDirectTransactionPoolerUrl(url: URL): boolean {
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

interface ParsedRoleUrlEntry {
  field: Exclude<PostgresEnvField, "DATABASE_NAME">;
  label: string;
  raw?: string;
  parsed: URL | null;
  username: string;
  databaseName: string | null;
  isRuntime: boolean;
}

/**
 * Validates production PostgreSQL URLs for existence, distinct LOGIN identities,
 * migration identity isolation, shared intended target database, TLS, and direct non-pooled migrations.
 * Never exposes passwords, hosts, or raw URLs in returned error messages.
 */
export function validateProductionPostgresEnvironment(
  inputs: ProductionPostgresInputs
): ProductionPostgresIssue[] {
  const issues: ProductionPostgresIssue[] = [];
  const expectedDb = inputs.expectedDatabaseName?.trim() || undefined;

  const definitions: Array<{
    field: Exclude<PostgresEnvField, "DATABASE_NAME">;
    label: string;
    raw?: string;
    isRuntime: boolean;
  }> = [
    { field: "DATABASE_URL", label: "public application", raw: inputs.databaseUrl?.trim(), isRuntime: true },
    { field: "DATABASE_AUTH_URL", label: "authentication", raw: inputs.authUrl?.trim(), isRuntime: true },
    { field: "DATABASE_ADMIN_URL", label: "administrative", raw: inputs.adminUrl?.trim(), isRuntime: true },
    { field: "DIRECT_URL", label: "migration", raw: inputs.directUrl?.trim(), isRuntime: false },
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
          : `${entry.field} is required in production for ${entry.label} role isolation.`;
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

    if (isLocalHostname(entry.parsed.hostname)) {
      issues.push({
        field: entry.field,
        message: `${entry.field} in production cannot target local loopback hostnames.`,
      });
      continue;
    }

    const sslMode = entry.parsed.searchParams.get("sslmode")?.toLowerCase();
    if (!sslMode || !STRICT_PG_SSL_MODES.has(sslMode)) {
      issues.push({
        field: entry.field,
        message: `${entry.field} targeting a non-local PostgreSQL host in production must enforce TLS (sslmode=require, verify-ca, or verify-full).`,
      });
    }

    if (!entry.username) {
      issues.push({
        field: entry.field,
        message: `${entry.field} must specify an explicit database login identity in production.`,
      });
    } else if (entry.isRuntime && isDisallowedRuntimeDbUsername(entry.username)) {
      issues.push({
        field: entry.field,
        message: `${entry.field} must authenticate as a dedicated runtime LOGIN identity rather than migration_owner, a superuser role, or a NOLOGIN privilege group.`,
      });
    }

    if (!entry.databaseName) {
      issues.push({
        field: entry.field,
        message: `${entry.field} must specify an explicit target PostgreSQL database name in production.`,
      });
    } else if (expectedDb && entry.databaseName !== expectedDb) {
      issues.push({
        field: entry.field,
        message: `${entry.field} does not target the expected production PostgreSQL database specified by DATABASE_NAME.`,
      });
    }

    if (entry.field === "DIRECT_URL" && isDirectTransactionPoolerUrl(entry.parsed)) {
      issues.push({
        field: "DIRECT_URL",
        message:
          "DIRECT_URL in production must bypass PgBouncer and transaction poolers (direct non-pooled migration connection required).",
      });
    }
  }

  const [publicEntry, authEntry, adminEntry, directEntry] = entries;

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
        message: `${entryA.field} must be distinct from ${entryB.field} in production.`,
      });
    } else if (
      entryA.username &&
      entryB.username &&
      entryA.username.toLowerCase() === entryB.username.toLowerCase()
    ) {
      issues.push({
        field: entryA.field,
        message: `${entryA.field} and ${entryB.field} must authenticate as distinct database roles in production.`,
      });
    }
  }

  for (const runtimeEntry of [publicEntry, authEntry, adminEntry]) {
    if (!directEntry.raw || !runtimeEntry.raw) continue;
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

    if (
      publicEntry.databaseName &&
      runtimeEntry.field !== "DATABASE_URL" &&
      runtimeEntry.databaseName &&
      runtimeEntry.databaseName !== publicEntry.databaseName
    ) {
      issues.push({
        field: runtimeEntry.field,
        message: `${runtimeEntry.field} must target the same PostgreSQL database as DATABASE_URL in production.`,
      });
    }
  }

  if (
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
