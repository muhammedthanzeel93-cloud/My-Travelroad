/**
 * My Travelroad — Multi-Role PostgreSQL & Redis Integration Test Harness
 *
 * Establishes dedicated, least-privilege Prisma test clients for:
 *   - app_user_login      (TEST_APP_DATABASE_URL)   -> testAppPrisma
 *   - auth_service_login  (TEST_AUTH_DATABASE_URL)  -> testAuthPrisma
 *   - admin_service_login (TEST_ADMIN_DATABASE_URL) -> testAdminPrisma
 *
 * Separates the privileged bootstrap client (TEST_DATABASE_URL -> bootstrap)
 * strictly for fixture creation, authoritative assertions, and cleanup.
 */

import net from "node:net";
import { PrismaClient } from "@prisma/client";
import Redis from "ioredis";
import type { Express } from "express";
import { createApp, type AppOptions } from "../../src/server/app";
import { PRISMA_LOG_CONFIG } from "../../src/lib/db";
import { sanitizeUrlSecrets } from "../../src/config/logger";
import { extractNormalizedUsername } from "../../src/config/postgres-url";
import {
  assertTestDatabaseSafety,
  parseDatabaseConfig,
  type DatabaseConfig,
} from "./db-safety.helper";

export const CANONICAL_TEST_ROLE_IDENTITIES = {
  app: "app_user_login",
  auth: "auth_service_login",
  admin: "admin_service_login",
} as const;

export const AUDIT_TEST_ROLE_IDENTITY = "audit_maintenance_login" as const;

export type RuntimeRoleKey = keyof typeof CANONICAL_TEST_ROLE_IDENTITIES | "audit";
export type TrackedRoleKey = RuntimeRoleKey | "bootstrap";

const SUPERUSER_USERNAMES = new Set([
  "postgres",
  "supabase_admin",
  "rdsadmin",
  "cloudsqlsuperuser",
  "azure_pg_admin",
]);

const NOLOGIN_GROUP_USERNAMES = new Set([
  "app_user",
  "auth_service_role",
  "admin_service_role",
  "audit_maintenance_role",
]);

export interface MultiRoleUrlEntry {
  key: TrackedRoleKey;
  envVar: string;
  url: string;
  username: string;
  config: DatabaseConfig;
}

export interface MultiRoleTestConfig {
  bootstrap: MultiRoleUrlEntry;
  app: MultiRoleUrlEntry;
  auth: MultiRoleUrlEntry;
  admin: MultiRoleUrlEntry;
}

export interface MultiRoleTestClients {
  bootstrap: PrismaClient;
  app: PrismaClient;
  auth: PrismaClient;
  admin: PrismaClient;
  config: MultiRoleTestConfig;
}

export interface PostgresIdentityRecord {
  currentUser: string;
  sessionUser: string;
  rolsuper: boolean;
}

export type RoleIdentityExecutor = (
  client: PrismaClient,
  roleKey: RuntimeRoleKey
) => Promise<PostgresIdentityRecord>;

export interface RoleQueryCall {
  role: TrackedRoleKey;
  operation: string;
}

export interface TrackedRoleClients {
  bootstrap: PrismaClient;
  app: PrismaClient;
  auth: PrismaClient;
  admin: PrismaClient;
  config: MultiRoleTestConfig;
  getCalls: (role?: TrackedRoleKey) => RoleQueryCall[];
  clear: () => void;
}

export type TestEnvMap = Record<string, string | undefined>;

const ROLE_URL_SPECS: Array<{
  key: RuntimeRoleKey;
  envVar: string;
  expectedUsername: string;
}> = [
  { key: "app", envVar: "TEST_APP_DATABASE_URL", expectedUsername: CANONICAL_TEST_ROLE_IDENTITIES.app },
  { key: "auth", envVar: "TEST_AUTH_DATABASE_URL", expectedUsername: CANONICAL_TEST_ROLE_IDENTITIES.auth },
  { key: "admin", envVar: "TEST_ADMIN_DATABASE_URL", expectedUsername: CANONICAL_TEST_ROLE_IDENTITIES.admin },
];

/**
 * Checks raw URL presence, safety constraints, host/database parity, and exact PostgreSQL
 * username requirements across bootstrap and all three runtime role URLs.
 */
export function resolveMultiRoleTestConfig(
  sourceEnv: TestEnvMap = process.env
): MultiRoleTestConfig {
  const bootstrapUrl = sourceEnv.TEST_DATABASE_URL?.trim();
  if (!bootstrapUrl) {
    throw new Error(
      "TEST DATABASE SAFETY ERROR: TEST_DATABASE_URL is required for privileged fixture setup and cleanup. Falling back to DATABASE_URL is forbidden."
    );
  }

  const safetyContext = {
    allowDestructiveDbTests: sourceEnv.ALLOW_DESTRUCTIVE_DB_TESTS,
    nodeEnv: sourceEnv.NODE_ENV,
    testAllowedDbHosts: sourceEnv.TEST_ALLOWED_DB_HOSTS,
  };

  const bootstrapConfig = parseDatabaseConfig(bootstrapUrl);
  assertTestDatabaseSafety(bootstrapConfig.database, bootstrapConfig.host, {
    ...safetyContext,
    testDatabaseUrl: bootstrapUrl,
  });

  const bootstrapParsed = new URL(bootstrapUrl);
  const bootstrapUsername = extractNormalizedUsername(bootstrapParsed);
  if (!bootstrapUsername) {
    throw new Error(
      "TEST DATABASE SAFETY ERROR: TEST_DATABASE_URL must include an explicit database username."
    );
  }

  const runtimeEntries: Record<
    keyof typeof CANONICAL_TEST_ROLE_IDENTITIES,
    MultiRoleUrlEntry
  > = {} as Record<keyof typeof CANONICAL_TEST_ROLE_IDENTITIES, MultiRoleUrlEntry>;

  for (const spec of ROLE_URL_SPECS) {
    const rawUrl = sourceEnv[spec.envVar]?.trim();
    if (!rawUrl) {
      throw new Error(
        `MULTI-ROLE TEST CONFIG ERROR: ${spec.envVar} is required for ${spec.expectedUsername}. Silent fallback to DATABASE_URL or TEST_DATABASE_URL is strictly forbidden.`
      );
    }

    const parsedConfig = parseDatabaseConfig(rawUrl);
    assertTestDatabaseSafety(parsedConfig.database, parsedConfig.host, {
      ...safetyContext,
      testDatabaseUrl: rawUrl,
    });

    const parsed = new URL(rawUrl);
    const username = extractNormalizedUsername(parsed);
    const lowerUsername = username.toLowerCase();

    if (!username) {
      throw new Error(
        `MULTI-ROLE TEST CONFIG ERROR: ${spec.envVar} must specify an explicit PostgreSQL login username (${spec.expectedUsername}).`
      );
    }

    if (SUPERUSER_USERNAMES.has(lowerUsername)) {
      throw new Error(
        `MULTI-ROLE TEST CONFIG ERROR: ${spec.envVar} must not use a PostgreSQL superuser role; expected '${spec.expectedUsername}'.`
      );
    }

    if (lowerUsername === "migration_owner") {
      throw new Error(
        `MULTI-ROLE TEST CONFIG ERROR: ${spec.envVar} must not use 'migration_owner' for runtime integration traffic; expected '${spec.expectedUsername}'.`
      );
    }

    if (NOLOGIN_GROUP_USERNAMES.has(lowerUsername)) {
      throw new Error(
        `MULTI-ROLE TEST CONFIG ERROR: ${spec.envVar} must not authenticate as a NOLOGIN group role; expected '${spec.expectedUsername}'.`
      );
    }

    if (username !== spec.expectedUsername) {
      throw new Error(
        `MULTI-ROLE TEST CONFIG ERROR: ${spec.envVar} expected PostgreSQL username '${spec.expectedUsername}', received mismatched identity '${username}'.`
      );
    }

    if (
      parsedConfig.database !== bootstrapConfig.database ||
      parsedConfig.host.toLowerCase() !== bootstrapConfig.host.toLowerCase() ||
      parsedConfig.port !== bootstrapConfig.port
    ) {
      throw new Error(
        `MULTI-ROLE TEST CONFIG ERROR: ${spec.envVar} must target the same isolated test database/host/port as TEST_DATABASE_URL.`
      );
    }

    runtimeEntries[spec.key as keyof typeof CANONICAL_TEST_ROLE_IDENTITIES] = {
      key: spec.key,
      envVar: spec.envVar,
      url: rawUrl,
      username,
      config: parsedConfig,
    };
  }

  return {
    bootstrap: {
      key: "bootstrap",
      envVar: "TEST_DATABASE_URL",
      url: bootstrapUrl,
      username: bootstrapUsername,
      config: bootstrapConfig,
    },
    ...runtimeEntries,
  };
}

/**
 * Resolves and strictly validates TEST_AUDIT_DATABASE_URL against TEST_DATABASE_URL without
 * silently falling back to DATABASE_URL or runtime web pools.
 */
export function resolveAuditTestConfig(
  sourceEnv: TestEnvMap = process.env
): MultiRoleUrlEntry {
  const bootstrapUrl = sourceEnv.TEST_DATABASE_URL?.trim();
  if (!bootstrapUrl) {
    throw new Error(
      "TEST DATABASE SAFETY ERROR: TEST_DATABASE_URL is required before initializing TEST_AUDIT_DATABASE_URL."
    );
  }

  const safetyContext = {
    allowDestructiveDbTests: sourceEnv.ALLOW_DESTRUCTIVE_DB_TESTS,
    nodeEnv: sourceEnv.NODE_ENV,
    testAllowedDbHosts: sourceEnv.TEST_ALLOWED_DB_HOSTS,
  };

  const bootstrapConfig = parseDatabaseConfig(bootstrapUrl);
  assertTestDatabaseSafety(bootstrapConfig.database, bootstrapConfig.host, {
    ...safetyContext,
    testDatabaseUrl: bootstrapUrl,
  });

  const rawUrl = sourceEnv.TEST_AUDIT_DATABASE_URL?.trim();
  if (!rawUrl) {
    throw new Error(
      `MULTI-ROLE TEST CONFIG ERROR: TEST_AUDIT_DATABASE_URL is required for ${AUDIT_TEST_ROLE_IDENTITY}. Silent fallback to DATABASE_URL or TEST_DATABASE_URL is strictly forbidden.`
    );
  }

  const parsedConfig = parseDatabaseConfig(rawUrl);
  assertTestDatabaseSafety(parsedConfig.database, parsedConfig.host, {
    ...safetyContext,
    testDatabaseUrl: rawUrl,
  });

  const parsed = new URL(rawUrl);
  const username = extractNormalizedUsername(parsed);
  const lowerUsername = username.toLowerCase();

  if (!username) {
    throw new Error(
      `MULTI-ROLE TEST CONFIG ERROR: TEST_AUDIT_DATABASE_URL must specify an explicit PostgreSQL login username (${AUDIT_TEST_ROLE_IDENTITY}).`
    );
  }

  if (SUPERUSER_USERNAMES.has(lowerUsername)) {
    throw new Error(
      `MULTI-ROLE TEST CONFIG ERROR: TEST_AUDIT_DATABASE_URL must not use a PostgreSQL superuser role; expected '${AUDIT_TEST_ROLE_IDENTITY}'.`
    );
  }

  if (lowerUsername === "migration_owner") {
    throw new Error(
      `MULTI-ROLE TEST CONFIG ERROR: TEST_AUDIT_DATABASE_URL must not use 'migration_owner' for runtime integration traffic; expected '${AUDIT_TEST_ROLE_IDENTITY}'.`
    );
  }

  if (NOLOGIN_GROUP_USERNAMES.has(lowerUsername)) {
    throw new Error(
      `MULTI-ROLE TEST CONFIG ERROR: TEST_AUDIT_DATABASE_URL must not authenticate as a NOLOGIN group role; expected '${AUDIT_TEST_ROLE_IDENTITY}'.`
    );
  }

  if (username !== AUDIT_TEST_ROLE_IDENTITY) {
    throw new Error(
      `MULTI-ROLE TEST CONFIG ERROR: TEST_AUDIT_DATABASE_URL expected PostgreSQL username '${AUDIT_TEST_ROLE_IDENTITY}', received mismatched identity '${username}'.`
    );
  }

  if (
    parsedConfig.database !== bootstrapConfig.database ||
    parsedConfig.host.toLowerCase() !== bootstrapConfig.host.toLowerCase() ||
    parsedConfig.port !== bootstrapConfig.port
  ) {
    throw new Error(
      "MULTI-ROLE TEST CONFIG ERROR: TEST_AUDIT_DATABASE_URL must target the same isolated test database/host/port as TEST_DATABASE_URL."
    );
  }

  return {
    key: "audit",
    envVar: "TEST_AUDIT_DATABASE_URL",
    url: rawUrl,
    username,
    config: parsedConfig,
  };
}

/**
 * Checks TCP reachability to the configured PostgreSQL endpoint without hanging on retries.
 */
export async function isPortReachable(
  port: number,
  host: string,
  timeoutMs = 1500
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(timeoutMs);
    socket
      .once("connect", () => {
        socket.destroy();
        resolve(true);
      })
      .once("error", () => {
        socket.destroy();
        resolve(false);
      })
      .once("timeout", () => {
        socket.destroy();
        resolve(false);
      })
      .connect(port, host);
  });
}

/**
 * Queries live PostgreSQL server catalog (`pg_roles`, `current_user`, `session_user`)
 * directly through a connected runtime client.
 */
export async function defaultRoleIdentityExecutor(
  client: PrismaClient
): Promise<PostgresIdentityRecord> {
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
    throw new Error(
      "POSTGRESQL IDENTITY PROOF FAILED: Server returned no role metadata for current_user."
    );
  }

  return {
    currentUser: rows[0].current_user,
    sessionUser: rows[0].session_user,
    rolsuper: rows[0].rolsuper,
  };
}

/**
 * Asserts on PostgreSQL itself that a runtime client is authenticated as its exact
 * non-superuser LOGIN identity (never relying solely on URL parsing).
 */
export async function verifyClientPostgresIdentity(
  client: PrismaClient,
  expectedRole: string,
  clientLabel: string,
  executor: RoleIdentityExecutor = defaultRoleIdentityExecutor,
  roleKey: RuntimeRoleKey = "app"
): Promise<PostgresIdentityRecord> {
  const identity = await executor(client, roleKey);

  if (identity.rolsuper) {
    throw new Error(
      `POSTGRESQL IDENTITY PROOF FAILED: Runtime client '${clientLabel}' resolved to a superuser role (rolsuper=true, current_user='${identity.currentUser}').`
    );
  }

  if (identity.currentUser !== expectedRole || identity.sessionUser !== expectedRole) {
    throw new Error(
      `POSTGRESQL IDENTITY PROOF FAILED: Runtime client '${clientLabel}' expected PG identity '${expectedRole}', got current_user='${identity.currentUser}', session_user='${identity.sessionUser}'.`
    );
  }

  return identity;
}

/**
 * Asserts the bootstrap fixture client is connected to the expected test database name.
 */
export async function verifyBootstrapClientDatabase(
  client: PrismaClient,
  expectedDatabase: string
): Promise<void> {
  const rows = await client.$queryRaw<Array<{ current_database: string }>>`
    SELECT current_database()::text AS current_database
  `;
  const effectiveDb = rows[0]?.current_database;
  if (effectiveDb !== expectedDatabase) {
    throw new Error(
      `SAFETY CHECK FAILED: Effective database identity '${effectiveDb}' does not match expected test database '${expectedDatabase}'.`
    );
  }
}

/**
 * Instantiates bootstrap + three dedicated least-privilege Prisma test clients,
 * verifies PostgreSQL reachability, connects all four clients, and fails closed if any
 * server-side identity check fails.
 */
export async function createMultiRoleTestClients(
  sourceEnv: TestEnvMap = process.env
): Promise<MultiRoleTestClients> {
  const config = resolveMultiRoleTestConfig(sourceEnv);

  const reachable = await isPortReachable(
    config.bootstrap.config.port,
    config.bootstrap.config.host,
    1500
  );
  if (!reachable) {
    throw new Error(
      `POSTGRESQL CONNECTION ERROR: Cannot reach PostgreSQL at ${config.bootstrap.config.host}:${config.bootstrap.config.port}.`
    );
  }

  const makeClient = (url: string) =>
    new PrismaClient({
      datasources: { db: { url } },
      log: PRISMA_LOG_CONFIG,
    });

  const clients: MultiRoleTestClients = {
    bootstrap: makeClient(config.bootstrap.url),
    app: makeClient(config.app.url),
    auth: makeClient(config.auth.url),
    admin: makeClient(config.admin.url),
    config,
  };

  try {
    await Promise.all([
      clients.bootstrap.$connect(),
      clients.app.$connect(),
      clients.auth.$connect(),
      clients.admin.$connect(),
    ]);

    await verifyBootstrapClientDatabase(clients.bootstrap, config.bootstrap.config.database);
    await verifyClientPostgresIdentity(
      clients.app,
      CANONICAL_TEST_ROLE_IDENTITIES.app,
      "testAppPrisma",
      defaultRoleIdentityExecutor,
      "app"
    );
    await verifyClientPostgresIdentity(
      clients.auth,
      CANONICAL_TEST_ROLE_IDENTITIES.auth,
      "testAuthPrisma",
      defaultRoleIdentityExecutor,
      "auth"
    );
    await verifyClientPostgresIdentity(
      clients.admin,
      CANONICAL_TEST_ROLE_IDENTITIES.admin,
      "testAdminPrisma",
      defaultRoleIdentityExecutor,
      "admin"
    );

    return clients;
  } catch (err) {
    await disconnectMultiRoleTestClients(clients);
    const safeMsg = sanitizeUrlSecrets(err instanceof Error ? err.message : String(err));
    throw new Error(`MULTI-ROLE PG TEST INITIALIZATION FAILED: ${safeMsg}`);
  }
}

export async function createAuditMaintenanceTestClient(
  sourceEnv: TestEnvMap = process.env
): Promise<{ audit: PrismaClient; config: MultiRoleUrlEntry }> {
  const entry = resolveAuditTestConfig(sourceEnv);
  const reachable = await isPortReachable(entry.config.port, entry.config.host, 1500);
  if (!reachable) {
    throw new Error(
      `POSTGRESQL CONNECTION ERROR: Cannot reach PostgreSQL at ${entry.config.host}:${entry.config.port}.`
    );
  }

  const audit = new PrismaClient({
    datasources: { db: { url: entry.url } },
    log: PRISMA_LOG_CONFIG,
  });

  try {
    await audit.$connect();
    await verifyClientPostgresIdentity(
      audit,
      AUDIT_TEST_ROLE_IDENTITY,
      "testAuditPrisma",
      defaultRoleIdentityExecutor,
      "audit"
    );
    return { audit, config: entry };
  } catch (err) {
    await audit.$disconnect().catch(() => {});
    const safeMsg = sanitizeUrlSecrets(err instanceof Error ? err.message : String(err));
    throw new Error(`AUDIT ROLE PG TEST INITIALIZATION FAILED: ${safeMsg}`);
  }
}

/**
 * Disconnects all four Prisma test clients safely without letting one failure skip the others.
 */
export async function disconnectMultiRoleTestClients(
  clients: Pick<MultiRoleTestClients, "bootstrap" | "app" | "auth" | "admin"> | undefined
): Promise<void> {
  if (!clients) return;
  const targets = [clients.bootstrap, clients.app, clients.auth, clients.admin].filter(Boolean);
  await Promise.allSettled(targets.map((c) => c.$disconnect()));
}

/**
 * Enforces that no application route client matches the bootstrap fixture client
 * or reuses another runtime role's dedicated client.
 */
export function assertNoBootstrapClientInAppOptions(
  clients: Pick<MultiRoleTestClients, "bootstrap" | "app" | "auth" | "admin">,
  appOptions: Pick<AppOptions, "prismaClient" | "authPrismaClient" | "adminPrismaClient">
): void {
  const { prismaClient, authPrismaClient, adminPrismaClient } = appOptions;

  if (!prismaClient || !authPrismaClient || !adminPrismaClient) {
    throw new Error(
      "MULTI-ROLE ISOLATION ERROR: createIsolatedTestApp requires explicit prismaClient, authPrismaClient, and adminPrismaClient."
    );
  }

  if (
    Object.is(prismaClient, clients.bootstrap) ||
    Object.is(authPrismaClient, clients.bootstrap) ||
    Object.is(adminPrismaClient, clients.bootstrap)
  ) {
    throw new Error(
      "MULTI-ROLE ISOLATION ERROR: Bootstrap fixture client (TEST_DATABASE_URL) must NEVER be injected into createApp()."
    );
  }

  if (
    Object.is(prismaClient, authPrismaClient) ||
    Object.is(prismaClient, adminPrismaClient) ||
    Object.is(authPrismaClient, adminPrismaClient)
  ) {
    throw new Error(
      "MULTI-ROLE ISOLATION ERROR: Each application role boundary must receive its own distinct runtime PrismaClient instance."
    );
  }
}

/**
 * Instantiates the real Express application strictly wired with the three least-privilege
 * runtime clients (app_user_login, auth_service_login, admin_service_login).
 */
export function createIsolatedTestApp(
  clients: Pick<MultiRoleTestClients, "bootstrap" | "app" | "auth" | "admin">,
  options: Omit<AppOptions, "prismaClient" | "authPrismaClient" | "adminPrismaClient"> & {
    prismaClient?: PrismaClient;
    authPrismaClient?: PrismaClient;
    adminPrismaClient?: PrismaClient;
  } = {}
): Express {
  const resolvedOptions: AppOptions = {
    ...options,
    prismaClient: options.prismaClient ?? clients.app,
    authPrismaClient: options.authPrismaClient ?? clients.auth,
    adminPrismaClient: options.adminPrismaClient ?? clients.admin,
  };

  assertNoBootstrapClientInAppOptions(clients, resolvedOptions);
  return createApp(resolvedOptions);
}

const PRISMA_TOP_LEVEL_QUERY_METHODS = new Set([
  "$queryRaw",
  "$queryRawUnsafe",
  "$executeRaw",
  "$executeRawUnsafe",
  "$transaction",
]);

function wrapPrismaDelegate<T extends object>(
  delegate: T,
  delegateName: string,
  role: TrackedRoleKey,
  record: (entry: RoleQueryCall) => void
): T {
  return new Proxy(delegate, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof prop === "string" && typeof value === "function") {
        return (...args: unknown[]) => {
          record({ role, operation: `${delegateName}.${prop}` });
          return value.apply(target, args);
        };
      }
      return value;
    },
  });
}

function wrapPrismaClientWithTracker(
  client: PrismaClient,
  role: TrackedRoleKey,
  record: (entry: RoleQueryCall) => void
): PrismaClient {
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && PRISMA_TOP_LEVEL_QUERY_METHODS.has(prop)) {
        const origFn = Reflect.get(target, prop, target);
        if (typeof origFn !== "function") return origFn;

        if (prop === "$transaction") {
          return (arg: unknown, options?: unknown) => {
            record({ role, operation: "$transaction" });
            if (typeof arg === "function") {
              return (origFn as (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) => unknown).call(
                target,
                (realTx: unknown) => {
                  const trackedTx = wrapPrismaClientWithTracker(
                    realTx as PrismaClient,
                    role,
                    record
                  );
                  return (arg as (tx: unknown) => Promise<unknown>)(trackedTx);
                },
                options
              );
            }
            return (origFn as (ops: unknown, opts?: unknown) => unknown).call(
              target,
              arg,
              options
            );
          };
        }

        return (...args: unknown[]) => {
          record({ role, operation: prop });
          return origFn.apply(target, args);
        };
      }

      const value = Reflect.get(target, prop, target);
      if (typeof value === "function") {
        return value.bind(target);
      }

      if (
        typeof prop === "string" &&
        !prop.startsWith("$") &&
        !prop.startsWith("_") &&
        typeof value === "object" &&
        value !== null
      ) {
        return wrapPrismaDelegate(value, prop, role, record);
      }

      return value;
    },
  });
}

/**
 * Wraps the bootstrap and three runtime clients in test-only Proxy observers that record
 * exact client dispatch without changing SQL behavior or exposing HTTP identity diagnostics.
 */
export function createTrackedRoleClients(clients: MultiRoleTestClients): TrackedRoleClients {
  const calls: RoleQueryCall[] = [];
  const record = (entry: RoleQueryCall) => {
    calls.push(entry);
  };

  return {
    bootstrap: wrapPrismaClientWithTracker(clients.bootstrap, "bootstrap", record),
    app: wrapPrismaClientWithTracker(clients.app, "app", record),
    auth: wrapPrismaClientWithTracker(clients.auth, "auth", record),
    admin: wrapPrismaClientWithTracker(clients.admin, "admin", record),
    config: clients.config,
    getCalls: (role?: TrackedRoleKey) =>
      role ? calls.filter((c) => c.role === role) : [...calls],
    clear: () => {
      calls.length = 0;
    },
  };
}

/**
 * Guarantees fixture cleanup executes in `finally` even when test logic fails.
 */
export async function runWithGuaranteedCleanup<T>(
  fn: () => Promise<T>,
  cleanupFn: () => Promise<void>
): Promise<T> {
  let primaryError: unknown = null;
  let hasPrimaryError = false;
  let result!: T;

  try {
    result = await fn();
  } catch (err) {
    hasPrimaryError = true;
    primaryError = err;
  }

  let cleanupError: unknown = null;
  let hasCleanupError = false;
  try {
    await cleanupFn();
  } catch (err) {
    hasCleanupError = true;
    cleanupError = err;
  }

  if (hasPrimaryError) {
    throw primaryError;
  }
  if (hasCleanupError) {
    throw cleanupError;
  }

  return result;
}

/**
 * Connects strictly to an isolated Redis test DB (1..15) after asserting USE_REAL_REDIS=true
 * and rejecting DB 0. Caller is responsible for surgical key cleanup (never FLUSHDB/FLUSHALL).
 */
export async function createIsolatedTestRedisClient(
  sourceEnv: TestEnvMap = process.env
): Promise<{ redis: Redis; db: number }> {
  if (sourceEnv.USE_REAL_REDIS !== "true") {
    throw new Error(
      "REDIS INTEGRATION SAFETY ERROR: Real Redis integration tests require explicit opt-in via USE_REAL_REDIS=true."
    );
  }

  const rawDb = (sourceEnv.TEST_REDIS_DB ?? "15").trim();
  if (!/^\d+$/.test(rawDb)) {
    throw new Error(
      "REDIS INTEGRATION SAFETY ERROR: TEST_REDIS_DB must be an integer between 1 and 15."
    );
  }

  const db = Number.parseInt(rawDb, 10);
  if (db < 1 || db > 15) {
    throw new Error(
      `REDIS INTEGRATION SAFETY ERROR: TEST_REDIS_DB (${db}) must be between 1 and 15; using Redis DB 0 is forbidden.`
    );
  }

  const reachable = await isPortReachable(6379, "127.0.0.1", 1500);
  if (!reachable) {
    throw new Error("Redis is unreachable at 127.0.0.1:6379");
  }

  const redis = new Redis({
    host: "127.0.0.1",
    port: 6379,
    db,
    lazyConnect: false,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  });

  try {
    const pong = await redis.ping();
    if (pong !== "PONG") {
      throw new Error(`Unexpected Redis PING response: ${pong}`);
    }
    return { redis, db };
  } catch (err) {
    await redis.quit().catch(() => redis.disconnect());
    throw err;
  }
}

/**
 * Surgically deletes test-created Redis session keys without calling FLUSHDB or FLUSHALL.
 */
export async function cleanupTestRedisData(
  redisClient: Redis,
  familyIds: Iterable<string>,
  accountIds: Iterable<string>
): Promise<void> {
  const pipeline = redisClient.pipeline();
  let operationCount = 0;

  for (const familyId of Array.from(familyIds)) {
    if (!familyId) continue;
    const keys = await redisClient.keys(`*{${familyId}}*`);
    for (const key of keys) {
      pipeline.del(key);
      operationCount += 1;
    }
  }

  for (const accountId of Array.from(accountIds)) {
    if (!accountId) continue;
    pipeline.del(`account_sessions:${accountId}`);
    operationCount += 1;
  }

  if (operationCount > 0) {
    await pipeline.exec();
  }
}

/**
 * Safely deletes test accounts that are not referenced by immutable audit_logs rows.
 */
export async function cleanupNonAuditedTestAccounts(
  bootstrapPrisma: PrismaClient,
  accountIds: Iterable<string>,
  emails: Iterable<string> = []
): Promise<void> {
  const ids = Array.from(accountIds).filter(Boolean);
  const emailList = Array.from(emails).filter(Boolean);
  if (ids.length === 0 && emailList.length === 0) return;

  await bootstrapPrisma.account.deleteMany({
    where: {
      AND: [
        { executedAuditLogs: { none: {} } },
        {
          OR: [
            ...(ids.length > 0 ? [{ id: { in: ids } }] : []),
            ...(emailList.length > 0 ? [{ email: { in: emailList } }] : []),
          ],
        },
      ],
    },
  });
}
