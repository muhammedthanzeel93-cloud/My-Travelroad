/**
 * Audit Maintenance Worker Foundation, Config, Identity & Lifecycle Tests (TASK 02-B3-D1)
 *
 * Covers all 14 foundation verification scenarios in isolated test infrastructure:
 * 1.  Missing & malformed worker configuration (including secret scrubbing)
 * 2.  Invalid batch-size and timeout bounds
 * 3.  Forbidden database identity (app/auth/admin/migration_owner/NOLOGIN/mismatch)
 * 4.  Superuser rejection (URL validation & live role identity rolsuper=true)
 * 5.  Duplicate sequential worker startup rejection without disrupting running worker
 * 6.  Concurrent startup attempts rejection without corrupting primary startup
 * 7.  Startup connection / identity / privilege failure cleans up & preserves primary error
 * 8.  Shutdown after partial startup cancels startup & disconnects cleanly
 * 9.  Repeated & concurrent shutdown (close) is idempotent and disconnects strictly once
 * 10. Connection cleanup failure preserves original startup error & surfaces shutdown fault
 * 11. Logger failure isolation (throwing / revoked-Proxy logger falls back to scrubbed stderr)
 * 12. No fallback to unrelated database URLs (DATABASE_URL, AUTH, ADMIN, DIRECT_URL)
 * 13. Foundation-only mode cannot invoke maintenance ops & HTTP API bootstrap stays isolated
 * 14. Fail-closed verification when direct telemetry DELETE privilege is unexpectedly present
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  DEFAULT_AUDIT_WORKER_BATCH_SIZE,
  DEFAULT_AUDIT_WORKER_CONNECT_TIMEOUT_MS,
  DEFAULT_AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS,
  DEFAULT_AUDIT_WORKER_LOCK_TIMEOUT_MS,
  DEFAULT_AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_AUDIT_WORKER_STATEMENT_TIMEOUT_MS,
  AuditWorkerConfigurationError,
  AuditWorkerExecutionDisabledError,
  AuditWorkerLifecycleError,
  AuditWorkerPrivilegeError,
  isAuditWorkerRunning,
  isAuditWorkerShuttingDown,
  isAuditWorkerStarting,
  startAuditMaintenanceWorker,
  stopAuditMaintenanceWorker,
  validateAuditWorkerConfig,
  verifyAuditWorkerPrivileges,
} from "../../../src/workers/audit-maintenance";
import {
  connectAuditDatabase,
  disconnectAuditDatabase,
  hasActiveAuditClient,
  isAuditConnectionInFlight,
  isAuditDisconnectInFlight,
} from "../../../src/lib/db";
import { bootstrap } from "../../../src/server/index";

const TEST_SECRET = "AuditD1Secret_Placeholder99";

function buildValidWorkerEnv(
  overrides: Record<string, string | undefined> = {}
): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    AUDIT_WORKER_ENABLED: "true",
    DATABASE_NAME: "prod_travelroad",
    DATABASE_AUDIT_URL: `postgresql://audit_maintenance_login:${TEST_SECRET}@db.example.com:6543/prod_travelroad?pgbouncer=true&sslmode=verify-full&connection_limit=1&connect_timeout=5&pool_timeout=10`,
    ...overrides,
  };
}

function createDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockAuditClient(overrides: {
  $connect?: () => Promise<void>;
  $disconnect?: () => Promise<void>;
  $queryRaw?: () => Promise<unknown>;
} = {}): PrismaClient {
  return {
    $connect: overrides.$connect ?? vi.fn().mockResolvedValue(undefined),
    $disconnect: overrides.$disconnect ?? vi.fn().mockResolvedValue(undefined),
    $queryRaw:
      overrides.$queryRaw ??
      vi.fn().mockResolvedValue([
        {
          can_delete_telemetry: false,
          can_insert_audit_logs: false,
          can_update_retention_expiry: false,
        },
      ]),
  } as unknown as PrismaClient;
}

const VALID_AUDIT_IDENTITY = {
  currentUser: "audit_maintenance_login",
  sessionUser: "audit_maintenance_login",
  rolsuper: false,
};

const VALID_PRIVILEGE_SNAPSHOT = {
  canDeleteTelemetry: false,
  canInsertAuditLogs: false,
  canUpdateRetentionExpiry: false,
};

afterEach(async () => {
  vi.restoreAllMocks();
  await stopAuditMaintenanceWorker().catch(() => {});
  await disconnectAuditDatabase().catch(() => {});
});

describe("Audit Maintenance Worker Foundation & Configuration (TASK 02-B3-D1)", () => {
  it("1. validates config defaults and rejects missing or malformed configuration without leaking secrets", () => {
    const valid = validateAuditWorkerConfig(buildValidWorkerEnv());
    expect(valid.enabled).toBe(true);
    expect(valid.executionMode).toBe("disabled");
    expect(valid.foundationOnly).toBe(true);
    expect(valid.batchSize).toBe(DEFAULT_AUDIT_WORKER_BATCH_SIZE);
    expect(valid.connectTimeoutMs).toBe(DEFAULT_AUDIT_WORKER_CONNECT_TIMEOUT_MS);
    expect(valid.statementTimeoutMs).toBe(DEFAULT_AUDIT_WORKER_STATEMENT_TIMEOUT_MS);
    expect(valid.lockTimeoutMs).toBe(DEFAULT_AUDIT_WORKER_LOCK_TIMEOUT_MS);
    expect(valid.dbDisconnectTimeoutMs).toBe(DEFAULT_AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS);
    expect(valid.shutdownTimeoutMs).toBe(DEFAULT_AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS);

    // Disabled by default (missing or false AUDIT_WORKER_ENABLED) -> fail closed
    expect(() =>
      validateAuditWorkerConfig(
        buildValidWorkerEnv({ AUDIT_WORKER_ENABLED: undefined })
      )
    ).toThrow(/AUDIT_WORKER_ENABLED must be explicitly set to 'true'/);

    expect(() =>
      validateAuditWorkerConfig(
        buildValidWorkerEnv({ AUDIT_WORKER_ENABLED: "false" })
      )
    ).toThrow(/Audit maintenance worker is disabled/);

    // Malformed boolean or invalid instance ID or malformed DB URL
    expect(() =>
      validateAuditWorkerConfig(buildValidWorkerEnv({ AUDIT_WORKER_ENABLED: "yes" }))
    ).toThrow(/AUDIT_WORKER_ENABLED must be 'true' or 'false'/);

    expect(() =>
      validateAuditWorkerConfig(
        buildValidWorkerEnv({ AUDIT_WORKER_INSTANCE_ID: "bad worker id with spaces!" })
      )
    ).toThrow(/AUDIT_WORKER_INSTANCE_ID/);

    let thrownMessage = "";
    try {
      validateAuditWorkerConfig(
        buildValidWorkerEnv({
          DATABASE_AUDIT_URL: `not-a-postgres-url://${TEST_SECRET}@host/db`,
        })
      );
    } catch (err) {
      thrownMessage = err instanceof Error ? err.message : String(err);
      expect(err).toBeInstanceOf(AuditWorkerConfigurationError);
    }
    expect(thrownMessage).toMatch(/DATABASE_AUDIT_URL/);
    expect(thrownMessage).not.toContain(TEST_SECRET);

    // Non-disabled execution modes are rejected in D1
    for (const mode of ["anonymize", "purge", "dry_run", "erasure", "backfill", "active"]) {
      expect(() =>
        validateAuditWorkerConfig(
          buildValidWorkerEnv({ AUDIT_WORKER_EXECUTION_MODE: mode })
        )
      ).toThrow(/AUDIT_WORKER_EXECUTION_MODE/);
    }
  });

  it("2. enforces strict integer batch-size and timeout bounds", () => {
    const invalidSettings: Array<[string, string, RegExp]> = [
      ["AUDIT_WORKER_BATCH_SIZE", "0", /AUDIT_WORKER_BATCH_SIZE/],
      ["AUDIT_WORKER_BATCH_SIZE", "-5", /AUDIT_WORKER_BATCH_SIZE/],
      ["AUDIT_WORKER_BATCH_SIZE", "1.5", /AUDIT_WORKER_BATCH_SIZE/],
      ["AUDIT_WORKER_BATCH_SIZE", "1001", /AUDIT_WORKER_BATCH_SIZE/],
      ["AUDIT_WORKER_BATCH_SIZE", "abc", /AUDIT_WORKER_BATCH_SIZE/],
      ["AUDIT_WORKER_CONNECT_TIMEOUT_MS", "50", /AUDIT_WORKER_CONNECT_TIMEOUT_MS/],
      ["AUDIT_WORKER_CONNECT_TIMEOUT_MS", "30001", /AUDIT_WORKER_CONNECT_TIMEOUT_MS/],
      ["AUDIT_WORKER_STATEMENT_TIMEOUT_MS", "99", /AUDIT_WORKER_STATEMENT_TIMEOUT_MS/],
      ["AUDIT_WORKER_STATEMENT_TIMEOUT_MS", "30001", /AUDIT_WORKER_STATEMENT_TIMEOUT_MS/],
      ["AUDIT_WORKER_LOCK_TIMEOUT_MS", "49", /AUDIT_WORKER_LOCK_TIMEOUT_MS/],
      ["AUDIT_WORKER_LOCK_TIMEOUT_MS", "10001", /AUDIT_WORKER_LOCK_TIMEOUT_MS/],
      ["AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS", "99", /AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS/],
      ["AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS", "30001", /AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS/],
      ["AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS", "499", /AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS/],
      ["AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS", "60001", /AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS/],
      ["AUDIT_TELEMETRY_RETENTION_DAYS", "0", /AUDIT_TELEMETRY_RETENTION_DAYS/],
      ["AUDIT_TELEMETRY_RETENTION_DAYS", "366", /AUDIT_TELEMETRY_RETENTION_DAYS/],
    ];

    for (const [key, val, pattern] of invalidSettings) {
      expect(() =>
        validateAuditWorkerConfig(buildValidWorkerEnv({ [key]: val }))
      ).toThrow(pattern);
    }

    // Shutdown timeout cannot be shorter than DB disconnect timeout
    expect(() =>
      validateAuditWorkerConfig(
        buildValidWorkerEnv({
          AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS: "4000",
          AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS: "2000",
        })
      )
    ).toThrow(/AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS.*>= AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS|greater than or equal/);
  });

  it("3 & 4. rejects forbidden database identities and superuser connections both statically and server-side", async () => {
    const forbiddenRoles = [
      "app_user_login",
      "auth_service_login",
      "admin_service_login",
      "migration_owner",
      "audit_maintenance_role",
      "postgres",
      "rdsadmin",
      "unexpected_role",
    ];

    for (const badRole of forbiddenRoles) {
      await expect(
        startAuditMaintenanceWorker({
          env: buildValidWorkerEnv({
            DATABASE_AUDIT_URL: `postgresql://${badRole}:${TEST_SECRET}@db.example.com:6543/prod_travelroad?pgbouncer=true&sslmode=verify-full&connection_limit=1&connect_timeout=5&pool_timeout=10`,
          }),
        })
      ).rejects.toThrow(/audit_maintenance_login|superuser|migration_owner|NOLOGIN/i);
      expect(isAuditWorkerRunning()).toBe(false);
    }

    // Even if URL claims audit_maintenance_login, live server identity returning rolsuper=true rejects & disconnects
    const superuserMock = makeMockAuditClient();
    await expect(
      startAuditMaintenanceWorker({
        env: buildValidWorkerEnv(),
        connectOptions: {
          clientFactory: () => superuserMock,
          identityExecutor: async () => ({
            currentUser: "postgres",
            sessionUser: "postgres",
            rolsuper: true,
          }),
        },
      })
    ).rejects.toThrow(/superuser role/);
    expect(superuserMock.$disconnect).toHaveBeenCalledTimes(1);
    expect(isAuditWorkerRunning()).toBe(false);
    expect(hasActiveAuditClient()).toBe(false);
  });

  it("5 & 6. prevents sequential duplicate worker startup and concurrent startup races cleanly", async () => {
    const mockClient = makeMockAuditClient();
    const deferredConnect = createDeferred<{
      auditPrisma: PrismaClient;
      identity: typeof VALID_AUDIT_IDENTITY;
    }>();

    const firstStartPromise = startAuditMaintenanceWorker({
      env: buildValidWorkerEnv(),
      connectAuditFn: vi.fn(() => deferredConnect.promise),
      disconnectAuditFn: vi.fn().mockResolvedValue(undefined),
      privilegeVerifier: vi.fn().mockResolvedValue(VALID_PRIVILEGE_SNAPSHOT),
    });

    expect(isAuditWorkerStarting()).toBe(true);
    expect(isAuditWorkerRunning()).toBe(false);

    // Concurrent startup attempt fails immediately without touching in-flight attempt
    await expect(
      startAuditMaintenanceWorker({
        env: buildValidWorkerEnv(),
      })
    ).rejects.toThrow(/startup is already in progress/i);

    deferredConnect.resolve({
      auditPrisma: mockClient,
      identity: VALID_AUDIT_IDENTITY,
    });
    const worker = await firstStartPromise;
    expect(isAuditWorkerRunning()).toBe(true);
    expect(isAuditWorkerStarting()).toBe(false);

    // Sequential duplicate startup fails immediately without disturbing active worker
    await expect(
      startAuditMaintenanceWorker({
        env: buildValidWorkerEnv(),
      })
    ).rejects.toThrow(/already running/i);
    expect(isAuditWorkerRunning()).toBe(true);
    expect(mockClient.$disconnect).not.toHaveBeenCalled();

    const shutdownResult = await worker.close();
    expect(shutdownResult.ok).toBe(true);
    expect(isAuditWorkerRunning()).toBe(false);
  });

  it("7 & 10. cleans up on startup failure and preserves original primary error when disconnect cleanup also rejects", async () => {
    const logs: Array<{ level: string; msg: string; payload?: unknown }> = [];
    const logSink = {
      info: (payload: unknown, msg?: string) => {
        logs.push({ level: "info", msg: String(msg ?? payload), payload });
      },
      error: (payload: unknown, msg?: string) => {
        logs.push({ level: "error", msg: String(msg ?? payload), payload });
      },
      fatal: (payload: unknown, msg?: string) => {
        logs.push({ level: "fatal", msg: String(msg ?? payload), payload });
      },
    };

    const failingDisconnectMock = makeMockAuditClient({
      $disconnect: vi
        .fn()
        .mockRejectedValue(new Error(`Cleanup failure on postgresql://user:${TEST_SECRET}@host/db`)),
    });

    const primaryError = new Error(`Primary privilege probe failure using postgresql://u:${TEST_SECRET}@host/db`);
    let thrown: unknown;
    try {
      await startAuditMaintenanceWorker({
        env: buildValidWorkerEnv(),
        connectOptions: {
          clientFactory: () => failingDisconnectMock,
          identityExecutor: async () => VALID_AUDIT_IDENTITY,
        },
        privilegeVerifier: async () => {
          throw primaryError;
        },
        log: logSink,
      });
    } catch (err) {
      thrown = err;
    }

    // Primary error is preserved (with secrets scrubbed), NOT masked by cleanup rejection
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("Primary privilege probe failure");
    expect((thrown as Error).message).not.toContain("Cleanup failure");
    expect((thrown as Error).message).not.toContain(TEST_SECRET);
    expect(failingDisconnectMock.$disconnect).toHaveBeenCalledTimes(1);
    expect(isAuditWorkerRunning()).toBe(false);
    expect(hasActiveAuditClient()).toBe(false);
    expect(JSON.stringify(logs)).not.toContain(TEST_SECRET);
  });

  it("8. shuts down cleanly after partial startup triggered via stopAuditMaintenanceWorker or abortSignal", async () => {
    const deferredConnect = createDeferred<void>();
    const partialClient = {
      $connect: vi.fn(() => deferredConnect.promise),
      $disconnect: vi.fn().mockResolvedValue(undefined),
      $queryRaw: vi.fn(),
    } as unknown as PrismaClient;

    const startPromise = startAuditMaintenanceWorker({
      env: buildValidWorkerEnv(),
      connectAuditFn: (envArg, opts) =>
        connectAuditDatabase(envArg, {
          ...opts,
          clientFactory: () => partialClient,
          identityExecutor: async () => VALID_AUDIT_IDENTITY,
        }),
      disconnectAuditFn: disconnectAuditDatabase,
      privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
    });

    await Promise.resolve();
    expect(isAuditWorkerStarting()).toBe(true);

    const stopPromise = stopAuditMaintenanceWorker({ signal: "SIGTERM", timeoutMs: 2000 });
    expect(isAuditWorkerShuttingDown()).toBe(true);

    deferredConnect.resolve();

    await expect(startPromise).rejects.toThrow(/aborted/i);
    const stopResult = await stopPromise;
    expect(stopResult.abortedPartialStartup).toBe(true);
    expect(stopResult.ok).toBe(true);
    expect(partialClient.$disconnect).toHaveBeenCalledTimes(1);
    expect(isAuditWorkerRunning()).toBe(false);
    expect(isAuditWorkerStarting()).toBe(false);
    expect(hasActiveAuditClient()).toBe(false);
  });

  it("9 & 10b. makes repeated and concurrent close() calls idempotent and handles disconnect errors without unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      const mockClient = makeMockAuditClient();
      const worker = await startAuditMaintenanceWorker({
        env: buildValidWorkerEnv(),
        connectOptions: {
          clientFactory: () => mockClient,
          identityExecutor: async () => VALID_AUDIT_IDENTITY,
        },
        privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
      });

      const [r1, r2, r3] = await Promise.all([
        worker.close({ signal: "SIGINT" }),
        worker.close({ signal: "SIGTERM" }),
        stopAuditMaintenanceWorker(),
      ]);
      const r4 = await worker.close();

      expect(r1).toEqual(r2);
      expect(r1.ok).toBe(true);
      expect(r1.exitCode).toBe(0);
      expect(r3.ok).toBe(true);
      expect(r4).toEqual(r1);
      expect(mockClient.$disconnect).toHaveBeenCalledTimes(1);

      // Now test disconnect rejection during close()
      const failingCloseClient = makeMockAuditClient({
        $disconnect: vi
          .fn()
          .mockRejectedValue(new Error(`Close socket error postgresql://u:${TEST_SECRET}@host/db`)),
      });
      const worker2 = await startAuditMaintenanceWorker({
        env: buildValidWorkerEnv(),
        connectOptions: {
          clientFactory: () => failingCloseClient,
          identityExecutor: async () => VALID_AUDIT_IDENTITY,
        },
        privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
      });

      const closeErrResult = await worker2.close();
      expect(closeErrResult.ok).toBe(false);
      expect(closeErrResult.exitCode).toBe(1);
      expect(closeErrResult.databaseClosed).toBe(false);
      expect(closeErrResult.errors).toHaveLength(1);
      expect(closeErrResult.errors[0].message).not.toContain(TEST_SECRET);

      // Signal handling: SIGTERM triggers graceful single-shot disconnect, detaches listeners, and exits 0
      const baselineSigtermCount = process.listenerCount("SIGTERM");
      const signalClient = makeMockAuditClient();
      const exitDone = createDeferred<number>();
      const exitFn = vi.fn((code: number) => exitDone.resolve(code));
      await startAuditMaintenanceWorker({
        env: buildValidWorkerEnv(),
        connectOptions: {
          clientFactory: () => signalClient,
          identityExecutor: async () => VALID_AUDIT_IDENTITY,
        },
        privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
        registerSignalHandlers: true,
        exitFn,
      });
      expect(process.listenerCount("SIGTERM")).toBe(baselineSigtermCount + 1);
      process.emit("SIGTERM", "SIGTERM");
      // Second SIGINT during signal shutdown does not trigger duplicate disconnect
      process.emit("SIGINT", "SIGINT");
      const signalExitCode = await exitDone.promise;
      expect(signalExitCode).toBe(0);
      expect(signalClient.$disconnect).toHaveBeenCalledTimes(1);
      expect(process.listenerCount("SIGTERM")).toBe(baselineSigtermCount);
      expect(isAuditWorkerRunning()).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("11. isolates throwing and revoked-Proxy logger failures to secret-scrubbed stderr without breaking startup or shutdown", async () => {
    const stderrWrites: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk: string | Uint8Array) => {
        stderrWrites.push(String(chunk));
        return true;
      });

    const revocable = Proxy.revocable(
      {
        info: () => {
          throw new Error(`Logger info failure postgresql://u:${TEST_SECRET}@host/db`);
        },
        error: () => {
          throw new Error(`Logger error failure postgresql://u:${TEST_SECRET}@host/db`);
        },
        fatal: () => {
          throw new Error(`Logger fatal failure postgresql://u:${TEST_SECRET}@host/db`);
        },
      },
      {}
    );
    revocable.revoke();

    const mockClient = makeMockAuditClient();
    const worker = await startAuditMaintenanceWorker({
      env: buildValidWorkerEnv(),
      connectOptions: {
        clientFactory: () => mockClient,
        identityExecutor: async () => VALID_AUDIT_IDENTITY,
      },
      privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
      log: revocable.proxy as unknown as {
        info: () => void;
        error: () => void;
        fatal: () => void;
      },
    });

    expect(worker.getStatus().running).toBe(true);
    const closeResult = await worker.close();
    expect(closeResult.ok).toBe(true);
    expect(stderrWrites.length).toBeGreaterThan(0);
    expect(stderrWrites.join("\n")).toContain("audit_worker_logger_failure");
    expect(stderrWrites.join("\n")).not.toContain(TEST_SECRET);
    stderrSpy.mockRestore();
  });

  it("12. never falls back to DATABASE_URL, DATABASE_AUTH_URL, DATABASE_ADMIN_URL, or DIRECT_URL when DATABASE_AUDIT_URL is missing", async () => {
    await expect(
      startAuditMaintenanceWorker({
        env: {
          NODE_ENV: "production",
          AUDIT_WORKER_ENABLED: "true",
          DATABASE_NAME: "prod_travelroad",
          DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@db.example.com:6543/prod_travelroad?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@db.example.com:6543/prod_travelroad?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
          DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@db.example.com:6543/prod_travelroad?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
          DIRECT_URL: `postgresql://migration_owner:${TEST_SECRET}@db.example.com:5432/prod_travelroad?sslmode=verify-full`,
          DATABASE_AUDIT_URL: undefined,
        },
      })
    ).rejects.toThrow(/DATABASE_AUDIT_URL is required/);
    expect(isAuditWorkerRunning()).toBe(false);
  });

  it("13. enforces foundation-only execution safety (all maintenance ops fail closed) and verifies HTTP API server isolation", async () => {
    const queryRawSpy = vi.fn();
    const executeRawSpy = vi.fn();
    const mockClient = {
      $connect: vi.fn().mockResolvedValue(undefined),
      $disconnect: vi.fn().mockResolvedValue(undefined),
      $queryRaw: queryRawSpy,
      $executeRaw: executeRawSpy,
    } as unknown as PrismaClient;

    const worker = await startAuditMaintenanceWorker({
      env: buildValidWorkerEnv(),
      connectOptions: {
        clientFactory: () => mockClient,
        identityExecutor: async () => VALID_AUDIT_IDENTITY,
      },
      privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
    });

    expect(worker.getStatus()).toMatchObject({
      running: true,
      starting: false,
      shuttingDown: false,
      executionMode: "disabled",
      foundationOnly: true,
      batchesProcessed: 0,
      rowsAnonymized: 0,
      rowsPurged: 0,
    });

    await expect(worker.runDryRun()).rejects.toThrow(AuditWorkerExecutionDisabledError);
    await expect(worker.runAnonymizationBatch()).rejects.toThrow(AuditWorkerExecutionDisabledError);
    await expect(worker.runPurgeBatch()).rejects.toThrow(AuditWorkerExecutionDisabledError);
    await expect(worker.runErasureBatch()).rejects.toThrow(AuditWorkerExecutionDisabledError);
    await expect(worker.runMaintenanceCycle()).rejects.toThrow(AuditWorkerExecutionDisabledError);
    expect(queryRawSpy).not.toHaveBeenCalled();
    expect(executeRawSpy).not.toHaveBeenCalled();

    await worker.close();

    // Confirm HTTP API bootstrap() does NOT start audit worker or require connectAuditDatabase
    const apiMockConnect = vi.fn().mockResolvedValue({
      appPrisma: makeMockAuditClient(),
      authPrisma: makeMockAuditClient(),
      adminPrisma: makeMockAuditClient(),
      identities: {
        app: { currentUser: "app_user_login", sessionUser: "app_user_login", rolsuper: false },
        auth: { currentUser: "auth_service_login", sessionUser: "auth_service_login", rolsuper: false },
        admin: { currentUser: "admin_service_login", sessionUser: "admin_service_login", rolsuper: false },
      },
    });
    const bootedServer = await bootstrap({
      env: {
        NODE_ENV: "test",
        PORT: "4000",
        JWT_SECRET: "api_isolation_jwt_secret_at_least_32_characters_long",
        CORS_ALLOWED_ORIGINS: "http://localhost:3000",
        DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/dev_db`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@127.0.0.1:5432/dev_db`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@127.0.0.1:5432/dev_db`,
        DIRECT_URL: `postgresql://migration_owner:${TEST_SECRET}@127.0.0.1:5432/dev_db`,
        AUDIT_WORKER_ENABLED: "true",
        DATABASE_AUDIT_URL: `postgresql://audit_maintenance_login:${TEST_SECRET}@127.0.0.1:5432/dev_db`,
      },
      connectDatabaseFn: apiMockConnect,
      port: 0,
      registerSignalHandlers: false,
      exitOnFailure: false,
    });
    expect(isAuditWorkerRunning()).toBe(false);
    expect(hasActiveAuditClient()).toBe(false);
    await bootedServer.close();
  });

  it("14. fails closed if PostgreSQL unexpectedly grants direct telemetry DELETE or ledger INSERT privileges", async () => {
    const dummyClient = makeMockAuditClient();

    await expect(
      verifyAuditWorkerPrivileges(dummyClient, 1000, async () => ({
        canDeleteTelemetry: true,
        canInsertAuditLogs: false,
        canUpdateRetentionExpiry: false,
      }))
    ).rejects.toThrow(AuditWorkerPrivilegeError);

    await expect(
      startAuditMaintenanceWorker({
        env: buildValidWorkerEnv(),
        connectOptions: {
          clientFactory: () => dummyClient,
          identityExecutor: async () => VALID_AUDIT_IDENTITY,
        },
        privilegeVerifier: async () => ({
          canDeleteTelemetry: true,
          canInsertAuditLogs: false,
          canUpdateRetentionExpiry: false,
        }),
      })
    ).rejects.toThrow(/must NOT hold direct DELETE privilege/);

    expect(dummyClient.$disconnect).toHaveBeenCalledTimes(1);
    expect(isAuditWorkerRunning()).toBe(false);
    expect(hasActiveAuditClient()).toBe(false);
  });

  it("15. Test A — cancels underlying connection on timeout and disconnects late $connect() / identity resolution without activating client (TASK 02-B3-D1-R1)", async () => {
    vi.useFakeTimers();
    try {
      // Subcase A1: $connect() remains pending past connectTimeoutMs AND dbDisconnectTimeoutMs, then resolves late
      const deferredConnect = createDeferred<void>();
      const lateClient = makeMockAuditClient({
        $connect: vi.fn(() => deferredConnect.promise),
      });

      const startPromise = startAuditMaintenanceWorker({
        env: buildValidWorkerEnv({
          AUDIT_WORKER_CONNECT_TIMEOUT_MS: "100",
          AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS: "120",
        }),
        connectOptions: {
          clientFactory: () => lateClient,
          identityExecutor: async () => VALID_AUDIT_IDENTITY,
        },
        privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
      });
      const timeoutAssertion = expect(startPromise).rejects.toThrow(
        /AUDIT WORKER STARTUP TIMED OUT after 100ms/
      );

      // Expire connectTimeoutMs (100ms) -> initiates disconnectAuditDatabase() cancellation synchronously
      await vi.advanceTimersByTimeAsync(100);
      expect(isAuditWorkerShuttingDown()).toBe(true);
      expect(isAuditConnectionInFlight()).toBe(true);

      // Expire dbDisconnectTimeoutMs (120ms) while $connect() is still pending -> startup rejects with timeout error
      await vi.advanceTimersByTimeAsync(120);
      await timeoutAssertion;
      expect(isAuditWorkerRunning()).toBe(false);
      expect(isAuditWorkerStarting()).toBe(false);
      expect(hasActiveAuditClient()).toBe(false);
      expect(lateClient.$disconnect).not.toHaveBeenCalled();

      // Resolve the underlying $connect() afterward -> late connection is immediately disconnected once and never activates
      deferredConnect.resolve();
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(lateClient.$disconnect).toHaveBeenCalledTimes(1);
      expect(hasActiveAuditClient()).toBe(false);
      expect(isAuditWorkerRunning()).toBe(false);
      expect(isAuditConnectionInFlight()).toBe(false);
      expect(isAuditDisconnectInFlight()).toBe(false);

      // Repeated disconnect calls do not re-invoke $disconnect()
      await disconnectAuditDatabase(lateClient);
      expect(lateClient.$disconnect).toHaveBeenCalledTimes(1);

      // Subcase A2: $connect() succeeds, identity verification resolves late AFTER connectTimeoutMs
      const deferredIdentity = createDeferred<typeof VALID_AUDIT_IDENTITY>();
      const identityLateClient = makeMockAuditClient();

      const startIdentityPromise = startAuditMaintenanceWorker({
        env: buildValidWorkerEnv({
          AUDIT_WORKER_CONNECT_TIMEOUT_MS: "100",
          AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS: "500",
        }),
        connectOptions: {
          clientFactory: () => identityLateClient,
          identityExecutor: () => deferredIdentity.promise,
        },
        privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
      });
      const identityTimeoutAssertion = expect(startIdentityPromise).rejects.toThrow(
        /AUDIT WORKER STARTUP TIMED OUT after 100ms/
      );

      await vi.advanceTimersByTimeAsync(100);
      expect(identityLateClient.$connect).toHaveBeenCalledTimes(1);
      expect(isAuditWorkerShuttingDown()).toBe(true);

      // Resolve identity check afterward inside bounded cleanup window
      deferredIdentity.resolve(VALID_AUDIT_IDENTITY);
      await vi.runAllTimersAsync();
      await identityTimeoutAssertion;

      expect(identityLateClient.$disconnect).toHaveBeenCalledTimes(1);
      expect(hasActiveAuditClient()).toBe(false);
      expect(isAuditWorkerRunning()).toBe(false);
      expect(isAuditWorkerStarting()).toBe(false);
      expect(isAuditConnectionInFlight()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("16. Test B — rejects cleanly on timeout and suppresses late $connect() rejection with zero unhandledRejections (TASK 02-B3-D1-R1)", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    vi.useFakeTimers();

    try {
      const deferredConnect = createDeferred<void>();
      const rejectingClient = makeMockAuditClient({
        $connect: vi.fn(() => deferredConnect.promise),
      });

      const startPromise = startAuditMaintenanceWorker({
        env: buildValidWorkerEnv({
          AUDIT_WORKER_CONNECT_TIMEOUT_MS: "100",
          AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS: "120",
        }),
        connectOptions: {
          clientFactory: () => rejectingClient,
          identityExecutor: async () => VALID_AUDIT_IDENTITY,
        },
        privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
      });
      const timeoutAssertion = expect(startPromise).rejects.toThrow(
        /AUDIT WORKER STARTUP TIMED OUT after 100ms/
      );

      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(120);
      await timeoutAssertion;
      expect(hasActiveAuditClient()).toBe(false);

      // Reject the underlying $connect() afterward with embedded secret URL
      deferredConnect.reject(
        new Error(`Late ECONNRESET on postgresql://audit_maintenance_login:${TEST_SECRET}@db.example.com/prod`)
      );
      await vi.runAllTimersAsync();
      await Promise.resolve();

      expect(unhandled).toEqual([]);
      expect(hasActiveAuditClient()).toBe(false);
      expect(isAuditWorkerRunning()).toBe(false);
      expect(isAuditWorkerStarting()).toBe(false);
      expect(isAuditConnectionInFlight()).toBe(false);
      expect(isAuditDisconnectInFlight()).toBe(false);
    } finally {
      vi.useRealTimers();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("17. Test C — coalesces concurrent timeout and cancellation teardown to a single $disconnect() and clears lifecycle state (TASK 02-B3-D1-R1)", async () => {
    vi.useFakeTimers();
    try {
      const deferredConnect = createDeferred<void>();
      const raceClient = makeMockAuditClient({
        $connect: vi.fn(() => deferredConnect.promise),
      });
      const disconnectSpy = vi.fn(disconnectAuditDatabase);

      const startPromise = startAuditMaintenanceWorker({
        env: buildValidWorkerEnv({
          AUDIT_WORKER_CONNECT_TIMEOUT_MS: "100",
          AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS: "500",
        }),
        connectOptions: {
          clientFactory: () => raceClient,
          identityExecutor: async () => VALID_AUDIT_IDENTITY,
        },
        disconnectAuditFn: disconnectSpy,
        privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
      });
      const timeoutAssertion = expect(startPromise).rejects.toThrow(
        /AUDIT WORKER STARTUP TIMED OUT after 100ms/
      );

      // Trigger connection timeout AND concurrent stopAuditMaintenanceWorker() cancellation on same boundary
      await vi.advanceTimersByTimeAsync(100);
      const cancelPromise = stopAuditMaintenanceWorker({
        signal: "SIGTERM",
        timeoutMs: 500,
      });
      const secondCancelPromise = stopAuditMaintenanceWorker({
        signal: "SIGINT",
        timeoutMs: 500,
      });

      // Shared disconnectFn invoked strictly once despite both timeout & concurrent cancellations
      expect(disconnectSpy).toHaveBeenCalledTimes(1);

      deferredConnect.resolve();
      await vi.runAllTimersAsync();
      await timeoutAssertion;

      const [stopRes1, stopRes2] = await Promise.all([cancelPromise, secondCancelPromise]);
      expect(stopRes1.ok).toBe(true);
      expect(stopRes1.abortedPartialStartup).toBe(true);
      expect(stopRes2).toEqual(stopRes1);
      expect(raceClient.$disconnect).toHaveBeenCalledTimes(1);
      expect(hasActiveAuditClient()).toBe(false);
      expect(isAuditWorkerRunning()).toBe(false);
      expect(isAuditWorkerStarting()).toBe(false);
      expect(isAuditConnectionInFlight()).toBe(false);
      expect(isAuditDisconnectInFlight()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("18. Test D — preserves original timeout error when cancellation cleanup fails and scrubs logged credentials (TASK 02-B3-D1-R1)", async () => {
    vi.useFakeTimers();
    try {
      const deferredConnect = createDeferred<void>();
      const failingCleanupClient = makeMockAuditClient({
        $connect: vi.fn(() => deferredConnect.promise),
        $disconnect: vi
          .fn()
          .mockRejectedValue(
            new Error(`Teardown EIO on postgresql://audit_maintenance_login:${TEST_SECRET}@db.example.com/prod`)
          ),
      });

      const loggedRecords: Array<{ level: string; msg: string; payload?: unknown }> = [];
      const capturedLog = {
        info: (payload: unknown, msg?: string) =>
          loggedRecords.push({ level: "info", msg: String(msg ?? payload), payload }),
        error: (payload: unknown, msg?: string) =>
          loggedRecords.push({ level: "error", msg: String(msg ?? payload), payload }),
        fatal: (payload: unknown, msg?: string) =>
          loggedRecords.push({ level: "fatal", msg: String(msg ?? payload), payload }),
      };

      const startPromise = startAuditMaintenanceWorker({
        env: buildValidWorkerEnv({
          AUDIT_WORKER_CONNECT_TIMEOUT_MS: "100",
          AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS: "500",
        }),
        connectOptions: {
          clientFactory: () => failingCleanupClient,
          identityExecutor: async () => VALID_AUDIT_IDENTITY,
        },
        privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
        log: capturedLog,
      });

      let caughtError: unknown;
      const caughtPromise = startPromise.catch((err) => {
        caughtError = err;
      });

      await vi.advanceTimersByTimeAsync(100);
      deferredConnect.resolve();
      await vi.runAllTimersAsync();
      await caughtPromise;

      expect(caughtError).toBeInstanceOf(AuditWorkerLifecycleError);
      expect((caughtError as Error).message).toMatch(/AUDIT WORKER STARTUP TIMED OUT after 100ms/);
      expect((caughtError as Error).message).not.toContain("Teardown EIO");
      expect((caughtError as Error).message).not.toContain(TEST_SECRET);

      expect(failingCleanupClient.$disconnect).toHaveBeenCalledTimes(1);
      expect(hasActiveAuditClient()).toBe(false);
      expect(isAuditWorkerRunning()).toBe(false);
      expect(isAuditWorkerStarting()).toBe(false);

      const serializedLogs = JSON.stringify(loggedRecords);
      expect(serializedLogs).toContain("worker.startup.cleanup_failed");
      expect(serializedLogs).not.toContain(TEST_SECRET);
    } finally {
      vi.useRealTimers();
    }
  });

  it("19. Test E — allows a fresh worker with a new PrismaClient to start and shut down normally after timeout cancellation settles (TASK 02-B3-D1-R1)", async () => {
    vi.useFakeTimers();
    try {
      const deferredConnect = createDeferred<void>();
      const timedOutClient = makeMockAuditClient({
        $connect: vi.fn(() => deferredConnect.promise),
      });

      const failedStart = startAuditMaintenanceWorker({
        env: buildValidWorkerEnv({
          AUDIT_WORKER_CONNECT_TIMEOUT_MS: "100",
          AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS: "500",
        }),
        connectOptions: {
          clientFactory: () => timedOutClient,
          identityExecutor: async () => VALID_AUDIT_IDENTITY,
        },
        privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
      });
      const timeoutAssertion = expect(failedStart).rejects.toThrow(
        /AUDIT WORKER STARTUP TIMED OUT after 100ms/
      );

      await vi.advanceTimersByTimeAsync(100);
      deferredConnect.resolve();
      await vi.runAllTimersAsync();
      await timeoutAssertion;

      expect(timedOutClient.$disconnect).toHaveBeenCalledTimes(1);
      expect(hasActiveAuditClient()).toBe(false);
      expect(isAuditWorkerRunning()).toBe(false);
      expect(isAuditWorkerStarting()).toBe(false);

      // Fresh client recovers cleanly in a subsequent worker startup & shutdown cycle
      const freshClient = makeMockAuditClient();
      const recoveredWorker = await startAuditMaintenanceWorker({
        env: buildValidWorkerEnv(),
        connectOptions: {
          clientFactory: () => freshClient,
          identityExecutor: async () => VALID_AUDIT_IDENTITY,
        },
        privilegeVerifier: async () => VALID_PRIVILEGE_SNAPSHOT,
      });

      expect(isAuditWorkerRunning()).toBe(true);
      expect(hasActiveAuditClient()).toBe(true);
      expect(freshClient.$connect).toHaveBeenCalledTimes(1);
      expect(recoveredWorker.getStatus().foundationOnly).toBe(true);

      const closeRes = await recoveredWorker.close({ signal: "SIGTERM" });
      expect(closeRes.ok).toBe(true);
      expect(closeRes.exitCode).toBe(0);
      expect(freshClient.$disconnect).toHaveBeenCalledTimes(1);
      expect(isAuditWorkerRunning()).toBe(false);
      expect(hasActiveAuditClient()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
