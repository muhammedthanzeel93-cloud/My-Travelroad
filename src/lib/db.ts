import { PrismaClient, Prisma } from "@prisma/client";
import { logger, sanitizeErrorForLog, sanitizeUrlSecrets } from "../config/logger";
import {
  assertDeploymentPoolBudgetWithinLimit,
  calculateDeploymentPoolBudget,
  resolveAuditWorkerPoolPolicy,
  resolveExpectedRuntimeRoles,
  resolveRuntimeDatasourceUrl,
  resolveRuntimePoolPolicy,
  validateAuditWorkerPostgresEnvironment,
  validateProductionPostgresEnvironment,
  validateRuntimeStartupPostgresEnvironment,
  type DeploymentPoolBudgetSummary,
  type ExpectedRuntimeRolesResolution,
  type ResolvedAuditWorkerPoolPolicy,
  type ResolvedRuntimePoolPolicy,
} from "../config/postgres-url";
import {
  DatabaseConfigurationError,
  assertNotDefaultSingleton,
  assertValidPrismaClient,
  registerDefaultPublicPrismaSingleton,
  registerModulePrismaSingleton,
} from "./runtime-clients";
import {
  DEFAULT_READINESS_PROBE_TIMEOUT_MS,
  parseReadinessTimeoutMs,
  probePostgresReadiness,
  runWithBoundedTimeout,
} from "./readiness";
import { raceWithTimeout } from "./timeout";

export { DatabaseConfigurationError };

/**
 * Explicit Prisma Client log levels.
 * Restricts logging strictly to errors and warnings to prevent sensitive query parameters from leaking.
 */
export const PRISMA_LOG_CONFIG: Prisma.LogLevel[] = ["error", "warn"];

declare global {
  // eslint-disable-next-line no-var
  var prisma: PrismaClient | undefined;
  // eslint-disable-next-line no-var
  var authPrisma: PrismaClient | undefined;
  // eslint-disable-next-line no-var
  var adminPrisma: PrismaClient | undefined;
}

/**
 * Instantiates a PrismaClient bound to an optional role-specific datasource URL
 * while inheriting centralized PRISMA_LOG_CONFIG.
 */
export function createPrismaClient(datasourceUrl?: string): PrismaClient {
  return new PrismaClient({
    log: PRISMA_LOG_CONFIG,
    ...(datasourceUrl ? { datasources: { db: { url: datasourceUrl } } } : {}),
  });
}

/**
 * Resolves a role-specific PrismaClient ONLY when a dedicated URL distinct from DATABASE_URL
 * is explicitly configured. Never silently aliases back to the default `prisma` client.
 */
export function resolveDistinctRolePrismaClient(
  roleUrlRaw: string | undefined,
  baseUrlRaw: string | undefined,
  globalKey: "authPrisma" | "adminPrisma"
): PrismaClient | undefined {
  const trimmedRoleUrl = roleUrlRaw?.trim();
  const baseUrl = baseUrlRaw?.trim();
  if (!trimmedRoleUrl || trimmedRoleUrl === baseUrl) {
    return undefined;
  }

  const existing = globalThis[globalKey];
  if (existing) {
    return existing;
  }

  const client = createPrismaClient(trimmedRoleUrl);
  if (process.env.NODE_ENV !== "production") {
    globalThis[globalKey] = client;
  }
  return client;
}

export const prisma = globalThis.prisma ?? createPrismaClient();
registerDefaultPublicPrismaSingleton(prisma);

if (process.env.NODE_ENV !== "production") {
  globalThis.prisma = prisma;
}

export const authPrisma: PrismaClient | undefined = resolveDistinctRolePrismaClient(
  process.env.DATABASE_AUTH_URL,
  process.env.DATABASE_URL,
  "authPrisma"
);
registerModulePrismaSingleton(authPrisma);

export const adminPrisma: PrismaClient | undefined = resolveDistinctRolePrismaClient(
  process.env.DATABASE_ADMIN_URL,
  process.env.DATABASE_URL,
  "adminPrisma"
);
registerModulePrismaSingleton(adminPrisma);

export const db = prisma;

let activeRuntimeClients: ConnectedRuntimeClients | null = null;

/**
 * Returns whether connectDatabase() currently holds active runtime clients.
 */
export function hasActiveRuntimeClients(): boolean {
  return activeRuntimeClients !== null;
}

function getUniqueActiveClients(): PrismaClient[] {
  const targets: Array<PrismaClient | undefined> = activeRuntimeClients
    ? [
        activeRuntimeClients.appPrisma,
        activeRuntimeClients.authPrisma,
        activeRuntimeClients.adminPrisma,
      ]
    : [prisma, authPrisma, adminPrisma];
  return Array.from(new Set(targets.filter((c): c is PrismaClient => Boolean(c))));
}

async function disconnectSingleClient(
  client: PrismaClient,
  timeoutMs?: number
): Promise<void> {
  if (timeoutMs !== undefined) {
    await raceWithTimeout(
      () => client.$disconnect(),
      timeoutMs,
      () => new Error(`PostgreSQL client disconnect timed out after ${timeoutMs}ms`)
    );
    return;
  }
  await client.$disconnect();
}

async function disconnectUniqueClients(
  targets: PrismaClient[],
  timeoutMs?: number
): Promise<string[]> {
  const uniqueTargets = Array.from(new Set(targets));
  if (uniqueTargets.length === 0) {
    return [];
  }
  const results = await Promise.allSettled(
    uniqueTargets.map((client) => disconnectSingleClient(client, timeoutMs))
  );
  const errors: string[] = [];
  for (const result of results) {
    if (result.status === "rejected") {
      const raw =
        result.reason instanceof Error ? result.reason.message : String(result.reason);
      errors.push(sanitizeUrlSecrets(raw));
    }
  }
  return errors;
}

/**
 * Database Lifecycle Management Helpers
 */

export interface PostgresServerRoleIdentity {
  currentUser: string;
  sessionUser: string;
  rolsuper: boolean;
}

export type RuntimeRolePoolKey = "app" | "auth" | "admin" | "audit";

export interface ConnectedAuditClient {
  auditPrisma: PrismaClient;
  identity: PostgresServerRoleIdentity;
}

export interface ConnectAuditDatabaseOptions extends ConnectDatabaseOptions {
  existingRuntimeClients?: Partial<
    Pick<ConnectedRuntimeClients, "appPrisma" | "authPrisma" | "adminPrisma">
  >;
  existingRuntimeIdentities?: Partial<Record<"app" | "auth" | "admin", string>>;
}

type AuditClientDisconnectState =
  | { status: "pending"; promise: Promise<void> }
  | { status: "disconnected" }
  | { status: "failed"; error: Error };

interface InFlightAuditConnectAttempt {
  auditClient: PrismaClient | null;
  cancelled: boolean;
  teardownPromise: Promise<void> | null;
  cleanupError?: Error;
  settlementPromise: Promise<void>;
}

let activeAuditClient: ConnectedAuditClient | null = null;
let inFlightAuditConnect: InFlightAuditConnectAttempt | null = null;
let activeAuditDisconnectPromise: Promise<void> | null = null;
const auditClientDisconnectStates = new WeakMap<
  PrismaClient,
  AuditClientDisconnectState
>();

/**
 * Returns whether connectAuditDatabase() currently holds an active isolated audit client.
 */
export function hasActiveAuditClient(): boolean {
  return activeAuditClient !== null;
}

/**
 * Returns whether connectAuditDatabase() currently has a connection attempt in progress.
 */
export function isAuditConnectionInFlight(): boolean {
  return inFlightAuditConnect !== null;
}

/**
 * Returns whether an underlying active audit client teardown is still running.
 */
export function isAuditDisconnectInFlight(): boolean {
  return activeAuditDisconnectPromise !== null;
}

function reportAuditLifecycleError(
  event: string,
  message: string,
  err: unknown,
  extra?: Record<string, unknown>
): void {
  try {
    logger.error(
      {
        event,
        err: sanitizeErrorForLog(err),
        ...(extra ?? {}),
      },
      sanitizeUrlSecrets(message)
    );
  } catch {
    // Never allow logger faults to mask startup/connection errors or interrupt cleanup.
  }
}

function validateDisconnectTimeoutMs(timeoutMs: number | undefined): void {
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
  ) {
    throw new RangeError(
      `CONFIGURATION ERROR: Timeout duration must be a finite positive number, received ${String(timeoutMs)}.`
    );
  }
}

async function awaitWithOptionalTimeout<T>(
  operationPromise: Promise<T>,
  timeoutMs: number | undefined,
  createTimeoutError: (boundedMs: number) => Error
): Promise<T> {
  if (timeoutMs === undefined) {
    return operationPromise;
  }
  return raceWithTimeout(
    () => operationPromise,
    timeoutMs,
    () => createTimeoutError(timeoutMs)
  );
}

/**
 * Validates DATABASE_AUDIT_URL configuration fail-closed for Audit Maintenance Worker usage.
 * Rejects missing URLs, superusers, migration_owner, NOLOGIN roles, cross-pool logins,
 * missing TLS, excessive connection limits (> 2), and deployment pool-budget overflows.
 */
export function assertAuditWorkerPostgresConfigured(
  sourceEnv: Record<string, string | undefined> = process.env
): ExpectedRuntimeRolesResolution {
  const isProduction = sourceEnv.NODE_ENV === "production";
  const issues = validateAuditWorkerPostgresEnvironment(
    {
      auditUrl: sourceEnv.DATABASE_AUDIT_URL,
      databaseUrl: sourceEnv.DATABASE_URL,
      authUrl: sourceEnv.DATABASE_AUTH_URL,
      adminUrl: sourceEnv.DATABASE_ADMIN_URL,
      directUrl: sourceEnv.DIRECT_URL,
      expectedDatabaseName: sourceEnv.DATABASE_NAME,
      usernamePrefix: sourceEnv.DB_USERNAME_PREFIX,
      poolerTenantId: sourceEnv.DB_POOLER_TENANT_ID,
      maxCombinedConnections: sourceEnv.DB_MAX_POOL_CONNECTIONS,
      pgbouncerMode: sourceEnv.DB_PGBOUNCER_MODE,
      deploymentMaxConnections: sourceEnv.DB_DEPLOYMENT_MAX_CONNECTIONS,
      maxReplicas: sourceEnv.DB_MAX_REPLICAS,
    },
    { requireStrictProductionSecurity: isProduction }
  );

  if (issues.length > 0) {
    const label = isProduction
      ? "PRODUCTION AUDIT DATABASE CONFIGURATION ERROR"
      : "AUDIT DATABASE CONFIGURATION ERROR";
    throw new DatabaseConfigurationError(
      `${label}: ${issues.map((i) => i.message).join(" ")}`
    );
  }

  return resolveExpectedRuntimeRoles({
    usernamePrefix: sourceEnv.DB_USERNAME_PREFIX,
  });
}

export type RuntimeIdentityExecutor = (
  client: PrismaClient,
  roleKey: RuntimeRolePoolKey
) => Promise<PostgresServerRoleIdentity>;

export interface ConnectedRuntimeClients {
  appPrisma: PrismaClient;
  authPrisma: PrismaClient;
  adminPrisma: PrismaClient;
  identities: {
    app: PostgresServerRoleIdentity;
    auth: PostgresServerRoleIdentity;
    admin: PostgresServerRoleIdentity;
  };
}

export interface ConnectDatabaseOptions {
  identityExecutor?: RuntimeIdentityExecutor;
  clientFactory?: (datasourceUrl: string) => PrismaClient;
}

/**
 * Validates runtime role URL separation across all server environments before startup.
 * Requires distinct non-superuser canonical LOGIN roles (app_user_login, auth_service_login,
 * admin_service_login). When NODE_ENV === "production", also enforces remote hosts,
 * mandatory TLS, and unpooled DIRECT_URL = migration_owner.
 */
export function assertRuntimeRolePoolsConfigured(
  sourceEnv: Record<string, string | undefined> = process.env
): ExpectedRuntimeRolesResolution {
  const isProduction = sourceEnv.NODE_ENV === "production";
  const issues = validateRuntimeStartupPostgresEnvironment(
    {
      databaseUrl: sourceEnv.DATABASE_URL,
      authUrl: sourceEnv.DATABASE_AUTH_URL,
      adminUrl: sourceEnv.DATABASE_ADMIN_URL,
      directUrl: sourceEnv.DIRECT_URL,
      expectedDatabaseName: sourceEnv.DATABASE_NAME,
      usernamePrefix: sourceEnv.DB_USERNAME_PREFIX,
      poolerTenantId: sourceEnv.DB_POOLER_TENANT_ID,
      maxCombinedConnections: sourceEnv.DB_MAX_POOL_CONNECTIONS,
      pgbouncerMode: sourceEnv.DB_PGBOUNCER_MODE,
    },
    { requireStrictProductionSecurity: isProduction }
  );

  if (issues.length > 0) {
    const label = isProduction
      ? "PRODUCTION DATABASE CONFIGURATION ERROR"
      : "RUNTIME DATABASE CONFIGURATION ERROR";
    throw new DatabaseConfigurationError(
      `${label}: ${issues.map((i) => i.message).join(" ")}`
    );
  }

  return resolveExpectedRuntimeRoles({
    usernamePrefix: sourceEnv.DB_USERNAME_PREFIX,
  });
}

/**
 * Enforces fail-closed role pool separation when running in production.
 * Rejects single-URL fallbacks, superusers, migration_owner at runtime, and URL/role reuse.
 */
export function assertProductionRolePoolsConfigured(
  sourceEnv: Record<string, string | undefined> = process.env
): void {
  const isProduction = sourceEnv.NODE_ENV === "production";
  const issues = isProduction
    ? validateProductionPostgresEnvironment({
        databaseUrl: sourceEnv.DATABASE_URL,
        authUrl: sourceEnv.DATABASE_AUTH_URL,
        adminUrl: sourceEnv.DATABASE_ADMIN_URL,
        directUrl: sourceEnv.DIRECT_URL,
        expectedDatabaseName: sourceEnv.DATABASE_NAME,
        usernamePrefix: sourceEnv.DB_USERNAME_PREFIX,
        poolerTenantId: sourceEnv.DB_POOLER_TENANT_ID,
        maxCombinedConnections: sourceEnv.DB_MAX_POOL_CONNECTIONS,
        pgbouncerMode: sourceEnv.DB_PGBOUNCER_MODE,
      })
    : validateRuntimeStartupPostgresEnvironment(
        {
          databaseUrl: sourceEnv.DATABASE_URL,
          authUrl: sourceEnv.DATABASE_AUTH_URL,
          adminUrl: sourceEnv.DATABASE_ADMIN_URL,
          directUrl: sourceEnv.DIRECT_URL,
          expectedDatabaseName: sourceEnv.DATABASE_NAME,
          usernamePrefix: sourceEnv.DB_USERNAME_PREFIX,
          poolerTenantId: sourceEnv.DB_POOLER_TENANT_ID,
          maxCombinedConnections: sourceEnv.DB_MAX_POOL_CONNECTIONS,
          pgbouncerMode: sourceEnv.DB_PGBOUNCER_MODE,
        },
        { requireStrictProductionSecurity: false }
      );

  if (issues.length > 0) {
    const prefix = isProduction
      ? "PRODUCTION DATABASE CONFIGURATION ERROR"
      : "RUNTIME DATABASE CONFIGURATION ERROR";
    throw new DatabaseConfigurationError(
      `${prefix}: ${issues.map((i) => i.message).join(" ")}`
    );
  }
}

/**
 * Queries live PostgreSQL server catalog (`pg_roles`, `current_user`, `session_user`)
 * directly through a connected runtime client.
 */
export async function queryPostgresRoleIdentity(
  client: PrismaClient
): Promise<PostgresServerRoleIdentity> {
  const rows = await client.$queryRaw<
    Array<{
      current_user: string;
      session_user: string;
      rolsuper: boolean;
    }>
  >`
    SELECT
      current_user::text AS current_user,
      session_user::text AS session_user,
      rolsuper
    FROM pg_roles
    WHERE rolname = current_user
  `;

  if (!rows || rows.length !== 1) {
    throw new DatabaseConfigurationError(
      "DATABASE IDENTITY VERIFICATION FAILED: PostgreSQL server returned no role metadata for current_user."
    );
  }

  return {
    currentUser: rows[0].current_user,
    sessionUser: rows[0].session_user,
    rolsuper: rows[0].rolsuper,
  };
}

/**
 * Verifies a connected PrismaClient's actual server-side PostgreSQL identity,
 * ensuring it is non-superuser, non-migration_owner, and matches the expected runtime LOGIN role.
 */
export async function verifyConnectedRuntimeRoleIdentity(
  client: PrismaClient,
  roleKey: RuntimeRolePoolKey,
  expectedRole: string,
  prefix: string,
  executor: RuntimeIdentityExecutor = queryPostgresRoleIdentity
): Promise<PostgresServerRoleIdentity> {
  const identity = await executor(client, roleKey);

  if (identity.rolsuper) {
    throw new DatabaseConfigurationError(
      `DATABASE IDENTITY VERIFICATION FAILED: Runtime pool '${roleKey}' resolved to a PostgreSQL superuser role.`
    );
  }

  if (
    identity.currentUser === "migration_owner" ||
    identity.currentUser === `${prefix}migration_owner`
  ) {
    throw new DatabaseConfigurationError(
      `DATABASE IDENTITY VERIFICATION FAILED: Runtime pool '${roleKey}' must not execute as 'migration_owner'.`
    );
  }

  if (identity.currentUser !== identity.sessionUser) {
    throw new DatabaseConfigurationError(
      `DATABASE IDENTITY VERIFICATION FAILED: Runtime pool '${roleKey}' effective role does not match session identity.`
    );
  }

  if (identity.currentUser !== expectedRole) {
    throw new DatabaseConfigurationError(
      `DATABASE IDENTITY VERIFICATION FAILED: Runtime pool '${roleKey}' expected PostgreSQL identity '${expectedRole}', received '${identity.currentUser}'.`
    );
  }

  return identity;
}

export {
  assertDeploymentPoolBudgetWithinLimit,
  calculateDeploymentPoolBudget,
  resolveAuditWorkerPoolPolicy,
  resolveRuntimePoolPolicy,
  type DeploymentPoolBudgetSummary,
  type ResolvedAuditWorkerPoolPolicy,
  type ResolvedRuntimePoolPolicy,
};

/**
 * Resolves all three separated runtime Prisma clients, validates their static URL mappings,
 * enforces pool sizing, timeouts, and PgBouncer rules, connects each pool, verifies live
 * non-superuser distinct PostgreSQL identities server-side, and cleans up fail-closed if any check fails.
 */
export async function connectDatabase(
  sourceEnv: Record<string, string | undefined> = process.env,
  options: ConnectDatabaseOptions = {}
): Promise<ConnectedRuntimeClients> {
  const isProduction = sourceEnv.NODE_ENV === "production";
  const { prefix, roles } = assertRuntimeRolePoolsConfigured(sourceEnv);
  const poolPolicy = resolveRuntimePoolPolicy({
    databaseUrl: sourceEnv.DATABASE_URL,
    authUrl: sourceEnv.DATABASE_AUTH_URL,
    adminUrl: sourceEnv.DATABASE_ADMIN_URL,
    maxCombinedConnections: sourceEnv.DB_MAX_POOL_CONNECTIONS,
    pgbouncerMode: sourceEnv.DB_PGBOUNCER_MODE,
  });
  const applyNonProdDefaults = !isProduction;
  const appUrl = resolveRuntimeDatasourceUrl(
    sourceEnv.DATABASE_URL!,
    "DATABASE_URL",
    poolPolicy.app,
    applyNonProdDefaults
  );
  const authUrl = resolveRuntimeDatasourceUrl(
    sourceEnv.DATABASE_AUTH_URL!,
    "DATABASE_AUTH_URL",
    poolPolicy.auth,
    applyNonProdDefaults
  );
  const adminUrl = resolveRuntimeDatasourceUrl(
    sourceEnv.DATABASE_ADMIN_URL!,
    "DATABASE_ADMIN_URL",
    poolPolicy.admin,
    applyNonProdDefaults
  );

  const makeClient = options.clientFactory ?? createPrismaClient;
  const executor = options.identityExecutor ?? queryPostgresRoleIdentity;

  const createdClients: PrismaClient[] = [];

  try {
    const appPrisma = makeClient(appUrl);
    createdClients.push(appPrisma);

    const authClient = makeClient(authUrl);
    createdClients.push(authClient);

    const adminClient = makeClient(adminUrl);
    createdClients.push(adminClient);

    if (
      Object.is(appPrisma, authClient) ||
      Object.is(appPrisma, adminClient) ||
      Object.is(authClient, adminClient)
    ) {
      throw new DatabaseConfigurationError(
        "RUNTIME DATABASE CONFIGURATION ERROR: Runtime Prisma clients must be distinct instances."
      );
    }

    await Promise.all([
      appPrisma.$connect(),
      authClient.$connect(),
      adminClient.$connect(),
    ]);

    const [appIdentity, authIdentity, adminIdentity] = await Promise.all([
      verifyConnectedRuntimeRoleIdentity(appPrisma, "app", roles.app, prefix, executor),
      verifyConnectedRuntimeRoleIdentity(authClient, "auth", roles.auth, prefix, executor),
      verifyConnectedRuntimeRoleIdentity(adminClient, "admin", roles.admin, prefix, executor),
    ]);

    const distinctServerIdentities = new Set([
      appIdentity.currentUser,
      authIdentity.currentUser,
      adminIdentity.currentUser,
    ]);
    if (distinctServerIdentities.size !== 3) {
      throw new DatabaseConfigurationError(
        "DATABASE IDENTITY VERIFICATION FAILED: Runtime pools resolved to duplicate PostgreSQL server identities."
      );
    }

    const connected: ConnectedRuntimeClients = {
      appPrisma,
      authPrisma: authClient,
      adminPrisma: adminClient,
      identities: {
        app: appIdentity,
        auth: authIdentity,
        admin: adminIdentity,
      },
    };
    activeRuntimeClients = connected;
    return connected;
  } catch (err) {
    activeRuntimeClients = null;
    await disconnectUniqueClients(createdClients);
    if (err instanceof DatabaseConfigurationError) {
      throw new DatabaseConfigurationError(sanitizeUrlSecrets(err.message));
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new DatabaseConfigurationError(
      `DATABASE STARTUP VERIFICATION FAILED: ${sanitizeUrlSecrets(rawMsg)}`
    );
  }
}

export interface DisconnectDatabaseOptions {
  timeoutMs?: number;
}

/**
 * Gracefully disconnects active role-separated Prisma Clients strictly once per instance
 * and resets the active runtime client registry, surfacing any disconnect errors cleanly.
 */
export async function disconnectDatabase(
  explicitClients?: Pick<ConnectedRuntimeClients, "appPrisma" | "authPrisma" | "adminPrisma">,
  options: DisconnectDatabaseOptions = {}
): Promise<void> {
  const targets = explicitClients
    ? [
        explicitClients.appPrisma,
        explicitClients.authPrisma,
        explicitClients.adminPrisma,
      ].filter((c): c is PrismaClient => Boolean(c))
    : getUniqueActiveClients();

  if (
    !explicitClients ||
    (activeRuntimeClients &&
      (Object.is(explicitClients, activeRuntimeClients) ||
        Object.is(explicitClients.appPrisma, activeRuntimeClients.appPrisma) ||
        Object.is(explicitClients.authPrisma, activeRuntimeClients.authPrisma) ||
        Object.is(explicitClients.adminPrisma, activeRuntimeClients.adminPrisma)))
  ) {
    activeRuntimeClients = null;
  }

  const disconnectErrors = await disconnectUniqueClients(targets, options.timeoutMs);
  if (disconnectErrors.length > 0) {
    throw new Error(
      `PostgreSQL disconnect failed (${disconnectErrors.length} error(s)): ${disconnectErrors.join("; ")}`
    );
  }
}

/**
 * Connects and verifies an isolated PrismaClient for the Audit Maintenance Worker
 * (`audit_maintenance_login`), enforcing distinct client identity from app/auth/admin singletons
 * and active runtime pools, preventing duplicate sequential/concurrent connections, verifying
 * server-side `current_user`, `session_user`, and `rolsuper`, and cleaning up deterministically
 * if connection, verification, or shutdown cancellation fails without leaving stale state.
 *
 * Lifecycle Shutdown Policy (TASK 02-B3-B-R3):
 * - Because Prisma `$connect()` and SQL identity queries do not accept synchronous socket-level
 *   abort signals, cancellation is cooperative at pre-connect, post-connect, and post-verify
 *   checkpoints followed by single-shot `$disconnect()` cleanup.
 * - `disconnectAuditDatabase(..., { timeoutMs })` bounds the caller's wait across the complete
 *   cancellation + cleanup lifecycle using one deadline. If that deadline expires while `$connect()`,
 *   identity verification, or `$disconnect()` is still pending, the caller rejects with an honest
 *   timeout error while `attempt.cancelled`, `inFlightAuditConnect`, and per-client disconnect state
 *   remain active so late resolution never publishes an active client, triggers cleanup strictly
 *   once, blocks premature reconnects, and suppresses late unhandled rejections.
 */
export async function connectAuditDatabase(
  sourceEnv: Record<string, string | undefined> = process.env,
  options: ConnectAuditDatabaseOptions = {}
): Promise<ConnectedAuditClient> {
  if (activeAuditClient !== null) {
    throw new DatabaseConfigurationError(
      "AUDIT DATABASE LIFECYCLE ERROR: An active audit database client is already connected. Disconnect it cleanly before reconnecting."
    );
  }
  if (inFlightAuditConnect !== null) {
    throw new DatabaseConfigurationError(
      "AUDIT DATABASE LIFECYCLE ERROR: An audit database connection attempt is already in progress."
    );
  }
  if (activeAuditDisconnectPromise !== null) {
    throw new DatabaseConfigurationError(
      "AUDIT DATABASE LIFECYCLE ERROR: An audit database disconnect operation is currently in progress."
    );
  }

  let resolveSettlement!: () => void;
  const settlementPromise = new Promise<void>((resolve) => {
    resolveSettlement = resolve;
  });
  const attempt: InFlightAuditConnectAttempt = {
    auditClient: null,
    cancelled: false,
    teardownPromise: null,
    settlementPromise,
  };
  inFlightAuditConnect = attempt;

  let auditClient: PrismaClient | null = null;
  let disconnectAuditOnError = false;
  try {
    const isProduction = sourceEnv.NODE_ENV === "production";
    const { prefix, roles } = assertAuditWorkerPostgresConfigured(sourceEnv);
    const auditPolicy = resolveAuditWorkerPoolPolicy({
      auditUrl: sourceEnv.DATABASE_AUDIT_URL,
      pgbouncerMode: sourceEnv.DB_PGBOUNCER_MODE,
    });
    const auditUrl = resolveRuntimeDatasourceUrl(
      sourceEnv.DATABASE_AUDIT_URL!,
      "DATABASE_AUDIT_URL",
      auditPolicy.audit,
      !isProduction
    );

    const makeClient = options.clientFactory ?? createPrismaClient;
    const executor = options.identityExecutor ?? queryPostgresRoleIdentity;

    auditClient = makeClient(auditUrl);

    assertNotDefaultSingleton(auditClient, "auditPrisma", "audit maintenance worker");

    const forbiddenSharedClients: Array<PrismaClient | undefined> = [
      prisma,
      authPrisma,
      adminPrisma,
      activeRuntimeClients?.appPrisma,
      activeRuntimeClients?.authPrisma,
      activeRuntimeClients?.adminPrisma,
      options.existingRuntimeClients?.appPrisma,
      options.existingRuntimeClients?.authPrisma,
      options.existingRuntimeClients?.adminPrisma,
    ];
    if (forbiddenSharedClients.some((other) => other && Object.is(auditClient, other))) {
      throw new DatabaseConfigurationError(
        "AUDIT DATABASE CONFIGURATION ERROR: Audit Prisma client must be distinct from app, auth, and admin clients."
      );
    }

    const clientDisconnectState = auditClientDisconnectStates.get(auditClient);
    if (clientDisconnectState?.status === "pending") {
      throw new DatabaseConfigurationError(
        "AUDIT DATABASE LIFECYCLE ERROR: Audit database client disconnect is currently in progress."
      );
    }
    if (clientDisconnectState?.status === "failed") {
      const sanitizedReason = sanitizeUrlSecrets(clientDisconnectState.error.message);
      throw new DatabaseConfigurationError(
        `AUDIT DATABASE LIFECYCLE ERROR: Cannot reuse an audit database client whose previous disconnect failed (${sanitizedReason}). Create a fresh client instance.`
      );
    }

    attempt.auditClient = auditClient;

    if (attempt.cancelled) {
      throw new DatabaseConfigurationError(
        "AUDIT DATABASE LIFECYCLE ERROR: Audit database connection was aborted by disconnectAuditDatabase()."
      );
    }

    if (clientDisconnectState?.status === "disconnected") {
      auditClientDisconnectStates.delete(auditClient);
    }

    disconnectAuditOnError = true;
    await auditClient.$connect();

    if (attempt.cancelled) {
      throw new DatabaseConfigurationError(
        "AUDIT DATABASE LIFECYCLE ERROR: Audit database connection was aborted by disconnectAuditDatabase()."
      );
    }

    const identity = await verifyConnectedRuntimeRoleIdentity(
      auditClient,
      "audit",
      roles.audit,
      prefix,
      executor
    );

    if (attempt.cancelled) {
      throw new DatabaseConfigurationError(
        "AUDIT DATABASE LIFECYCLE ERROR: Audit database connection was aborted by disconnectAuditDatabase()."
      );
    }

    const siblingIdentities = [
      activeRuntimeClients?.identities.app.currentUser,
      activeRuntimeClients?.identities.auth.currentUser,
      activeRuntimeClients?.identities.admin.currentUser,
      options.existingRuntimeIdentities?.app,
      options.existingRuntimeIdentities?.auth,
      options.existingRuntimeIdentities?.admin,
    ].filter((name): name is string => Boolean(name));

    if (siblingIdentities.includes(identity.currentUser)) {
      throw new DatabaseConfigurationError(
        "DATABASE IDENTITY VERIFICATION FAILED: Audit pool resolved to the same PostgreSQL identity as app, auth, or admin pools."
      );
    }

    const connected: ConnectedAuditClient = {
      auditPrisma: auditClient,
      identity,
    };
    activeAuditClient = connected;
    return connected;
  } catch (err) {
    if (auditClient && disconnectAuditOnError) {
      try {
        await getOrStartRawAuditDisconnect(auditClient);
      } catch (disconnectErr) {
        const sanitizedCleanupError =
          disconnectErr instanceof Error
            ? new Error(sanitizeUrlSecrets(disconnectErr.message))
            : new Error(sanitizeUrlSecrets(String(disconnectErr)));
        attempt.cleanupError = sanitizedCleanupError;
        reportAuditLifecycleError(
          "audit_connect_cleanup_failed",
          "Audit PostgreSQL client cleanup failed after aborted or failed connection startup",
          sanitizedCleanupError,
          { primaryError: sanitizeErrorForLog(err) }
        );
      }
    }
    if (err instanceof DatabaseConfigurationError) {
      throw new DatabaseConfigurationError(sanitizeUrlSecrets(err.message));
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new DatabaseConfigurationError(
      `AUDIT DATABASE STARTUP VERIFICATION FAILED: ${sanitizeUrlSecrets(rawMsg)}`
    );
  } finally {
    if (inFlightAuditConnect === attempt) {
      inFlightAuditConnect = null;
    }
    resolveSettlement();
  }
}

/**
 * Executes `$disconnect()` strictly once per `PrismaClient` instance and preserves per-client state
 * across caller-side timeouts.
 *
 * Terminal Settled-Failure Policy:
 * - While `$disconnect()` is running (`status: "pending"`), concurrent or post-timeout callers
 *   share the same underlying promise and never invoke `$disconnect()` again.
 * - Actual resolution transitions state to `"disconnected"`.
 * - Actual rejection transitions state to terminal `"failed"` carrying the sanitized error so
 *   future calls on the same client deterministically reject instead of retrying `$disconnect()`
 *   or marking the client disconnected, while global active-teardown state clears once settled
 *   so new connections with a fresh client are unblocked.
 */
function getOrStartRawAuditDisconnect(target: PrismaClient): Promise<void> {
  const existingState = auditClientDisconnectStates.get(target);
  if (existingState?.status === "pending") {
    return existingState.promise;
  }
  if (existingState?.status === "disconnected") {
    return Promise.resolve();
  }
  if (existingState?.status === "failed") {
    return Promise.reject(existingState.error);
  }

  const rawPromise = (async () => {
    const disconnectErrors = await disconnectUniqueClients([target]);
    if (disconnectErrors.length > 0) {
      throw new Error(
        `Audit PostgreSQL disconnect failed (${disconnectErrors.length} error(s)): ${disconnectErrors.join("; ")}`
      );
    }
  })().then(
    () => {
      auditClientDisconnectStates.set(target, { status: "disconnected" });
    },
    (err) => {
      const normalizedError =
        err instanceof Error
          ? new Error(sanitizeUrlSecrets(err.message))
          : new Error(sanitizeUrlSecrets(String(err)));
      auditClientDisconnectStates.set(target, {
        status: "failed",
        error: normalizedError,
      });
      reportAuditLifecycleError(
        "audit_client_disconnect_failed",
        "Audit PostgreSQL client disconnect failed",
        normalizedError
      );
      throw normalizedError;
    }
  );

  // Prevent unhandledRejection when an underlying disconnect rejects late after callers timed out.
  rawPromise.catch(() => {});

  auditClientDisconnectStates.set(target, {
    status: "pending",
    promise: rawPromise,
  });
  return rawPromise;
}

/**
 * Gracefully disconnects an active or explicit Audit Maintenance Worker PrismaClient strictly once,
 * preserving per-client tracking across caller timeouts, sharing one coalesced teardown promise
 * across overlapping default and explicit callers, and bounding shutdown waits across pending
 * `$connect()`, runtime identity verification, and `$disconnect()` cleanup via a single deadline.
 */
export async function disconnectAuditDatabase(
  explicitClient?: PrismaClient,
  options: DisconnectDatabaseOptions = {}
): Promise<void> {
  validateDisconnectTimeoutMs(options.timeoutMs);

  const matchesActiveClient =
    activeAuditClient !== null &&
    explicitClient !== undefined &&
    Object.is(explicitClient, activeAuditClient.auditPrisma);

  const matchesPendingAttemptClient =
    inFlightAuditConnect !== null &&
    explicitClient !== undefined &&
    inFlightAuditConnect.auditClient !== null &&
    Object.is(explicitClient, inFlightAuditConnect.auditClient);

  if (
    explicitClient === undefined ||
    matchesActiveClient ||
    matchesPendingAttemptClient
  ) {
    if (activeAuditClient !== null) {
      const target = activeAuditClient.auditPrisma;
      activeAuditClient = null;
      const rawTeardown = getOrStartRawAuditDisconnect(target);
      const clearActiveTeardown = () => {
        if (activeAuditDisconnectPromise === rawTeardown) {
          activeAuditDisconnectPromise = null;
        }
      };
      activeAuditDisconnectPromise = rawTeardown;
      rawTeardown.then(clearActiveTeardown, clearActiveTeardown);

      return awaitWithOptionalTimeout(
        rawTeardown,
        options.timeoutMs,
        (boundedMs) =>
          new Error(
            `Audit PostgreSQL client disconnect timed out after ${boundedMs}ms while waiting for underlying teardown to settle.`
          )
      );
    }

    if (activeAuditDisconnectPromise !== null) {
      const ongoingActiveTeardown = activeAuditDisconnectPromise;
      return awaitWithOptionalTimeout(
        ongoingActiveTeardown,
        options.timeoutMs,
        (boundedMs) =>
          new Error(
            `Audit PostgreSQL client disconnect timed out after ${boundedMs}ms while waiting for underlying teardown to settle.`
          )
      );
    }

    if (inFlightAuditConnect !== null) {
      const pendingAttempt = inFlightAuditConnect;
      pendingAttempt.cancelled = true;

      if (pendingAttempt.teardownPromise === null) {
        const cancelTeardownPromise = (async () => {
          await pendingAttempt.settlementPromise;
          if (pendingAttempt.cleanupError) {
            throw pendingAttempt.cleanupError;
          }
          if (activeAuditDisconnectPromise !== null) {
            await activeAuditDisconnectPromise;
          } else if (activeAuditClient !== null) {
            await disconnectAuditDatabase();
          }
        })();
        // Prevent late unhandledRejection if all shutdown callers time out before settlement.
        cancelTeardownPromise.catch(() => {});
        pendingAttempt.teardownPromise = cancelTeardownPromise;
      }

      const sharedCancelTeardown = pendingAttempt.teardownPromise;
      return awaitWithOptionalTimeout(
        sharedCancelTeardown,
        options.timeoutMs,
        (boundedMs) =>
          new Error(
            `Audit PostgreSQL shutdown timed out after ${boundedMs}ms while waiting for pending connection cancellation and cleanup to settle.`
          )
      );
    }

    if (explicitClient === undefined) {
      return;
    }
  }

  return awaitWithOptionalTimeout(
    getOrStartRawAuditDisconnect(explicitClient),
    options.timeoutMs,
    (boundedMs) =>
      new Error(
        `Audit PostgreSQL client disconnect timed out after ${boundedMs}ms while waiting for underlying teardown to settle.`
      )
  );
}

export interface DatabaseHealthCheckOptions {
  timeoutMs?: number;
}

function resolveExplicitHealthClients(
  clients:
    | PrismaClient[]
    | Pick<ConnectedRuntimeClients, "appPrisma" | "authPrisma" | "adminPrisma">
): PrismaClient[] {
  let rawClients: unknown[];
  if (Array.isArray(clients)) {
    if (clients.length === 0) {
      throw new DatabaseConfigurationError(
        "CONFIGURATION ERROR: checkDatabaseHealth requires a non-empty array of explicit PrismaClient instances."
      );
    }
    rawClients = clients;
  } else if (
    clients &&
    typeof clients === "object" &&
    ("appPrisma" in clients || "authPrisma" in clients || "adminPrisma" in clients)
  ) {
    rawClients = [clients.appPrisma, clients.authPrisma, clients.adminPrisma];
  } else {
    throw new DatabaseConfigurationError(
      "CONFIGURATION ERROR: checkDatabaseHealth requires explicit PrismaClient[] or ConnectedRuntimeClients."
    );
  }

  const validated = rawClients.map((client, index) => {
    const label = `clients[${index}]`;
    const checked = assertValidPrismaClient(
      client,
      label,
      "database health check"
    );
    assertNotDefaultSingleton(checked, label, "database health check");
    return checked;
  });

  if (new Set(validated).size !== validated.length) {
    throw new DatabaseConfigurationError(
      "CONFIGURATION ERROR: checkDatabaseHealth requires distinct PrismaClient instances."
    );
  }

  return validated;
}

/**
 * Executes a bounded lightweight readiness probe (SELECT 1) against explicit runtime Prisma clients.
 * Returns true strictly if every supplied client succeeds within the configured timeout.
 */
export async function checkDatabaseHealth(
  clients:
    | PrismaClient[]
    | Pick<ConnectedRuntimeClients, "appPrisma" | "authPrisma" | "adminPrisma">,
  options: DatabaseHealthCheckOptions = {}
): Promise<boolean> {
  const timeoutMs = parseReadinessTimeoutMs(
    options.timeoutMs ?? DEFAULT_READINESS_PROBE_TIMEOUT_MS,
    "timeoutMs"
  );
  const targets = resolveExplicitHealthClients(clients);
  const results = await Promise.all(
    targets.map((client, index) =>
      probePostgresReadiness(client, `db_pool_${index}`, timeoutMs)
    )
  );
  return results.every((outcome) => outcome.ok);
}

/**
 * Probes PostGIS extension availability on an explicit non-singleton PostgreSQL client
 * with bounded execution time.
 */
export async function checkPostgisHealth(
  client: PrismaClient,
  options: DatabaseHealthCheckOptions = {}
): Promise<{ available: boolean; version?: string }> {
  const timeoutMs = parseReadinessTimeoutMs(
    options.timeoutMs ?? DEFAULT_READINESS_PROBE_TIMEOUT_MS,
    "timeoutMs"
  );
  const validatedClient = assertValidPrismaClient(
    client,
    "client",
    "PostGIS health check"
  );
  assertNotDefaultSingleton(validatedClient, "client", "PostGIS health check");

  try {
    const rows = await runWithBoundedTimeout("postgis", timeoutMs, () =>
      validatedClient.$queryRaw<Array<{ version: string }>>`
        SELECT PostGIS_Version() AS version
      `
    );
    return {
      available: Boolean(rows[0]?.version),
      version: rows[0]?.version,
    };
  } catch {
    return { available: false };
  }
}

/**
 * Spatial Types & Coordinate Interfaces
 */

export interface Coordinates {
  longitude: number;
  latitude: number;
}

export interface BoundingBox {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

/**
 * Validates WGS 84 (EPSG:4326) coordinate bounds.
 * Longitude: [-180, 180]
 * Latitude: [-90, 90]
 * Explicitly rejects NaN, Infinity, -Infinity, and non-number types.
 */
export function validateCoordinates(lon: number, lat: number): boolean {
  if (typeof lon !== "number" || typeof lat !== "number") return false;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return false;
  return lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90;
}

/**
 * Validates BoundingBox boundaries.
 * All coordinates must be finite numbers within standard geographic limits:
 * - minLat and maxLat must be in [-90, 90], and minLat <= maxLat.
 * - minLon and maxLon must be in [-180, 180].
 * Note: If minLon > maxLon, the box crosses the antimeridian (-180Â° / 180Â°).
 */
export function validateBoundingBox(box: BoundingBox): boolean {
  if (!box || typeof box !== "object") return false;
  const { minLon, minLat, maxLon, maxLat } = box;

  if (
    typeof minLon !== "number" ||
    typeof minLat !== "number" ||
    typeof maxLon !== "number" ||
    typeof maxLat !== "number"
  ) {
    return false;
  }

  if (
    !Number.isFinite(minLon) ||
    !Number.isFinite(minLat) ||
    !Number.isFinite(maxLon) ||
    !Number.isFinite(maxLat)
  ) {
    return false;
  }

  if (minLat < -90 || maxLat > 90 || minLat > maxLat) {
    return false;
  }

  if (minLon < -180 || minLon > 180 || maxLon < -180 || maxLon > 180) {
    return false;
  }

  return true;
}

/**
 * Formats longitude and latitude into a PostGIS Well-Known Text (WKT) POINT representation.
 * Standard PostGIS axis order is POINT(longitude latitude).
 */
export function toPointWkt(lon: number, lat: number): string {
  if (!validateCoordinates(lon, lat)) {
    throw new Error(
      `Invalid WGS 84 coordinates: lon=${lon}, lat=${lat}. Longitude must be in [-180, 180], latitude in [-90, 90], and both must be finite numbers.`
    );
  }
  return `POINT(${lon} ${lat})`;
}

/**
 * Checks whether a bounding box crosses the International Date Line (antimeridian).
 * When minLon > maxLon, the bounding box crosses 180Â° / -180Â°.
 */
export function crossesAntimeridian(box: BoundingBox): boolean {
  if (!validateBoundingBox(box)) {
    throw new Error(
      `Invalid bounding box provided to crossesAntimeridian: [${box?.minLon}, ${box?.minLat}, ${box?.maxLon}, ${box?.maxLat}]`
    );
  }
  return box.minLon > box.maxLon;
}

/**
 * Generates bounding box envelope coordinates for spatial queries.
 * If box crosses the antimeridian (minLon > maxLon), it splits into two envelopes:
 * 1. [minLon, minLat, 180, maxLat] (Eastern hemisphere segment)
 * 2. [-180, minLat, maxLon, maxLat] (Western hemisphere segment)
 */
export function getBoundingBoxEnvelopes(box: BoundingBox): BoundingBox[] {
  if (!validateBoundingBox(box)) {
    throw new Error(
      `Invalid bounding box coordinates: minLon=${box?.minLon}, minLat=${box?.minLat}, maxLon=${box?.maxLon}, maxLat=${box?.maxLat}. Latitudes must be in [-90, 90] with minLat <= maxLat, and longitudes in [-180, 180].`
    );
  }

  if (crossesAntimeridian(box)) {
    return [
      { minLon: box.minLon, minLat: box.minLat, maxLon: 180, maxLat: box.maxLat },
      { minLon: -180, minLat: box.minLat, maxLon: box.maxLon, maxLat: box.maxLat },
    ];
  }

  return [box];
}

/**
 * Safe Parameterized Spatial Query Builders using Prisma.sql
 * Prevents SQL injection by using parameterized templates.
 */

/**
 * Generates a parameterized PostGIS ST_SetSRID(ST_MakePoint(lon, lat), 4326)::geography expression.
 */
export function createPointGeographySql(lon: number, lat: number): Prisma.Sql {
  if (!validateCoordinates(lon, lat)) {
    throw new Error(`Invalid WGS 84 coordinates: lon=${lon}, lat=${lat}`);
  }
  return Prisma.sql`ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326)::geography`;
}

/**
 * Generates a parameterized PostGIS spatial bounding box condition using ST_MakeEnvelope.
 * Handles single or antimeridian-split envelopes safely using Prisma.join and Prisma.sql.
 */
export function createBoundingBoxWhereClause(
  box: BoundingBox,
  columnExpression: Prisma.Sql = Prisma.sql`dl.public_coordinates`
): Prisma.Sql {
  const envelopes = getBoundingBoxEnvelopes(box);

  if (envelopes.length === 1) {
    const env = envelopes[0];
    return Prisma.sql`ST_Intersects(${columnExpression}, ST_MakeEnvelope(${env.minLon}, ${env.minLat}, ${env.maxLon}, ${env.maxLat}, 4326)::geography)`;
  }

  // Antimeridian crossing: OR condition across both envelopes
  const conditions = envelopes.map(
    (env) =>
      Prisma.sql`ST_Intersects(${columnExpression}, ST_MakeEnvelope(${env.minLon}, ${env.minLat}, ${env.maxLon}, ${env.maxLat}, 4326)::geography)`
  );

  return Prisma.sql`(${Prisma.join(conditions, " OR ")})`;
}
