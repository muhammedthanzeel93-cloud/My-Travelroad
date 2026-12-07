/**
 * Audit Maintenance Worker Run Ledger Unit Tests (TASK 02-B3-D2)
 *
 * Verifies in isolated unit infrastructure:
 * 1.  Run start + completion record creation via SECURITY DEFINER functions
 * 2.  Run start + failure record creation with safe classified error codes
 * 3.  Allowlisted event_type enforcement (rejects unknown/mixed-case/domain event types)
 * 4.  Strict closed-schema metadata validation without silent stripping or truncation
 * 5.  Invalid state transitions rejected (completed -> complete/fail, failed -> complete/fail, empty return)
 * 6.  Duplicate & concurrent terminal transitions rejected with strictly single SQL terminal call
 * 7.  Concurrent in-flight ledger operation + worker close() drains cleanly with single terminal row
 * 8.  Ledger start failure aborts before running workFn
 * 9.  Terminal failure logging error preserves original operational error & scrubs secrets
 * 10. Secret/credential/URL/token redaction in error classification and logs
 * 11. Arbitrary actor/role attribution rejected on inputs and metrics
 * 12. Default/module singleton Prisma client rejection (assertNotDefaultSingleton)
 * 13. Worker recordLedgerOperation permits only heartbeat in disabled mode and blocks anonymize/purge/erasure/cycle
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  AUDIT_MAINTENANCE_RUN_EVENT_TYPES,
  AuditWorkerExecutionDisabledError,
  AuditWorkerLedgerTransitionError,
  AuditWorkerLedgerValidationError,
  AuditWorkerLifecycleError,
  LEDGER_ONLY_PERMITTED_EVENT_TYPES,
  assertPermittedLedgerOnlyEventType,
  classifyAuditWorkerErrorCode,
  executeLedgerRecordedOperation,
  isAuditWorkerRunning,
  startAuditMaintenanceWorker,
  startTrackedAuditMaintenanceRun,
  stopAuditMaintenanceWorker,
  validateAuditMaintenanceEventType,
  validateAuditMaintenanceMetadata,
} from "../../../src/workers/audit-maintenance";
import { DatabaseConfigurationError, prisma as defaultSingletonPrisma } from "../../../src/lib/db";

const TEST_SECRET = "LedgerUnitSecret_999";

function createDeferred<T = void>() {
  let resolve!: (val: T | PromiseLike<T>) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

interface RecordedRawCall {
  sql: string;
  values: unknown[];
}

function makeMockLedgerClient(options: {
  startImpl?: (values: unknown[], sql: string) => unknown;
  completeImpl?: (values: unknown[], sql: string) => unknown;
  failImpl?: (values: unknown[], sql: string) => unknown;
  privilegeCheckRow?: Record<string, boolean>;
} = {}) {
  const calls: RecordedRawCall[] = [];
  const defaultRunId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
  const startedAt = new Date("2026-12-07T08:00:00.000Z");
  const completedAt = new Date("2026-12-07T08:00:01.250Z");

  const client = {
    $connect: vi.fn().mockResolvedValue(undefined),
    $disconnect: vi.fn().mockResolvedValue(undefined),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      calls.push({ sql, values });

      if (sql.includes("has_table_privilege")) {
        return [
          options.privilegeCheckRow ?? {
            can_delete_telemetry: false,
            can_insert_audit_logs: false,
            can_update_retention_expiry: false,
          },
        ];
      }

      if (sql.includes("start_audit_maintenance_run")) {
        if (options.startImpl) {
          return options.startImpl(values, sql);
        }
        return [
          {
            id: "11111111-1111-4111-8111-111111111101",
            run_id: (values[3] as string | null) ?? defaultRunId,
            event_type: values[0],
            execution_status: "started",
            worker_instance_id: values[1],
            started_at: startedAt,
            completed_at: null,
            operational_metadata: JSON.parse(String(values[2] ?? "{}")),
          },
        ];
      }

      if (sql.includes("complete_audit_maintenance_run")) {
        if (options.completeImpl) {
          return options.completeImpl(values, sql);
        }
        return [
          {
            id: "22222222-2222-4222-8222-222222222202",
            run_id: values[0],
            event_type: "audit.maintenance_heartbeat",
            execution_status: "completed",
            worker_instance_id: "worker-unit-1",
            started_at: startedAt,
            completed_at: completedAt,
            operational_metadata: JSON.parse(String(values[7] ?? "{}")),
          },
        ];
      }

      if (sql.includes("fail_audit_maintenance_run")) {
        if (options.failImpl) {
          return options.failImpl(values, sql);
        }
        return [
          {
            id: "33333333-3333-4333-8333-333333333303",
            run_id: values[0],
            event_type: "audit.maintenance_heartbeat",
            execution_status: "failed",
            worker_instance_id: "worker-unit-1",
            started_at: startedAt,
            completed_at: completedAt,
            error_code: values[1],
            operational_metadata: JSON.parse(String(values[8] ?? "{}")),
          },
        ];
      }

      throw new Error(`Unexpected $queryRaw SQL in mock: ${sql}`);
    }),
  } as unknown as PrismaClient;

  return { client, calls };
}

describe("Audit Maintenance Run Ledger (TASK 02-B3-D2)", () => {
  afterEach(async () => {
    await stopAuditMaintenanceWorker();
    vi.restoreAllMocks();
  });

  it("1. creates started and completed append-only records via SECURITY DEFINER procedures", async () => {
    const { client, calls } = makeMockLedgerClient();

    const outcome = await executeLedgerRecordedOperation(
      {
        client,
        eventType: "audit.maintenance_heartbeat",
        workerInstanceId: "worker-unit-1",
        startMetadata: { mode: "once", phase: "heartbeat" },
        completionMetadata: { durationMs: 42, exitCode: 0 },
      },
      async ({ runId }) => {
        expect(runId).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
        return "heartbeat-ok";
      }
    );

    expect(outcome.result).toBe("heartbeat-ok");
    expect(outcome.runId).toBe("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
    expect(outcome.terminalRecord.executionStatus).toBe("completed");
    expect(outcome.terminalRecord.completedAt).toBeInstanceOf(Date);
    expect(outcome.terminalRecord.operationalMetadata).toEqual({
      durationMs: 42,
      exitCode: 0,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].sql).toContain("public.start_audit_maintenance_run");
    expect(calls[0].values).toEqual([
      "audit.maintenance_heartbeat",
      "worker-unit-1",
      JSON.stringify({ mode: "once", phase: "heartbeat" }),
      null,
    ]);
    expect(calls[1].sql).toContain("public.complete_audit_maintenance_run");
    expect(calls[1].values).toEqual([
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
      0,
      0,
      0,
      0,
      0,
      null,
      JSON.stringify({ durationMs: 42, exitCode: 0 }),
    ]);
  });

  it("2. records failure lifecycle transitions with sanitized error codes and rethrows primary failure", async () => {
    const { client, calls } = makeMockLedgerClient();
    const dbErr = Object.assign(
      new Error(`Connection failed for postgresql://audit_maintenance_login:${TEST_SECRET}@db.example.com/prod`),
      { code: "57P01" }
    );

    await expect(
      executeLedgerRecordedOperation(
        {
          client,
          eventType: "audit.maintenance_heartbeat",
          workerInstanceId: "worker-unit-1",
          failureMetadata: { exitCode: 1, attemptCount: 2 },
        },
        async () => {
          throw dbErr;
        }
      )
    ).rejects.toBe(dbErr);

    expect(calls).toHaveLength(2);
    expect(calls[0].sql).toContain("public.start_audit_maintenance_run");
    expect(calls[1].sql).toContain("public.fail_audit_maintenance_run");
    expect(calls[1].values[1]).toBe("SQLSTATE_57P01");
    expect(calls[1].values[8]).toBe(JSON.stringify({ exitCode: 1, attemptCount: 2 }));
  });

  it("3. strictly enforces eventType allowlists and rejects malformed/domain event types", () => {
    for (const allowed of AUDIT_MAINTENANCE_RUN_EVENT_TYPES) {
      expect(validateAuditMaintenanceEventType(allowed)).toBe(allowed);
    }
    expect(LEDGER_ONLY_PERMITTED_EVENT_TYPES).toEqual(["audit.maintenance_heartbeat"]);
    expect(assertPermittedLedgerOnlyEventType("audit.maintenance_heartbeat")).toBe(
      "audit.maintenance_heartbeat"
    );

    const invalidTypes: unknown[] = [
      "",
      "  audit.maintenance_heartbeat",
      "audit.maintenance_heartbeat ",
      "AUDIT.MAINTENANCE_HEARTBEAT",
      "destination.publish",
      "user.login",
      "audit_log.delete",
      null,
      undefined,
      123,
    ];
    for (const invalid of invalidTypes) {
      expect(() => validateAuditMaintenanceEventType(invalid)).toThrow(
        AuditWorkerLedgerValidationError
      );
    }

    expect(() =>
      assertPermittedLedgerOnlyEventType("audit.telemetry_purge_batch")
    ).toThrow(AuditWorkerLedgerValidationError);
  });

  it("4. rejects invalid, oversized, nested, unknown, or PII/secret metadata without silent stripping", () => {
    expect(
      validateAuditMaintenanceMetadata({
        mode: "once",
        phase: "heartbeat",
        lockBackend: "pg_xact_only",
        sqlState: "57P01",
        batchLimit: 100,
        batchIndex: 0,
        durationMs: 15,
        exitCode: 0,
        attemptCount: 1,
        skippedLocked: false,
        dryRun: true,
        lockAcquired: false,
      })
    ).toEqual({
      mode: "once",
      phase: "heartbeat",
      lockBackend: "pg_xact_only",
      sqlState: "57P01",
      batchLimit: 100,
      batchIndex: 0,
      durationMs: 15,
      exitCode: 0,
      attemptCount: 1,
      skippedLocked: false,
      dryRun: true,
      lockAcquired: false,
    });

    const invalidInputs: unknown[] = [
      null,
      [],
      new Date(),
      { unknownKey: "value" },
      { mode: "unknown_mode" },
      { phase: "drop_tables" },
      { lockBackend: "memory" },
      { sqlState: "lowercase" },
      { sqlState: "123" },
      { batchLimit: 0 },
      { batchLimit: 10_001 },
      { batchIndex: -1 },
      { durationMs: 12.5 },
      { exitCode: 256 },
      { attemptCount: 101 },
      { dryRun: "true" },
      { mode: null },
      { nested: { inner: 1 } },
      // Sensitive pattern inside otherwise valid key type
      { sqlState: "a@b.c" },
    ];

    for (const bad of invalidInputs) {
      expect(() => validateAuditMaintenanceMetadata(bad)).toThrow(
        AuditWorkerLedgerValidationError
      );
    }

    // Confirm input object with extra keys is rejected rather than silently stripped
    const polluted = { mode: "once", unexpected: "should-not-strip" };
    expect(() => validateAuditMaintenanceMetadata(polluted)).toThrow(
      AuditWorkerLedgerValidationError
    );

    // Oversized > 8192 bytes check (mock JSON byte limit)
    const bigKey = "x".repeat(9000);
    expect(() => validateAuditMaintenanceMetadata({ [bigKey]: "v" })).toThrow(
      AuditWorkerLedgerValidationError
    );
  });

  it("5. rejects invalid sequential state transitions (completed->*, failed->*, empty DB rows)", async () => {
    const { client } = makeMockLedgerClient();
    const run = await startTrackedAuditMaintenanceRun(client, {
      eventType: "audit.maintenance_heartbeat",
      workerInstanceId: "worker-unit-1",
    });

    await run.complete({ rowsScanned: 1 });
    expect(run.getLifecycleState()).toBe("completed");
    await expect(run.complete()).rejects.toThrow(AuditWorkerLedgerTransitionError);
    await expect(run.fail("E_SECOND")).rejects.toThrow(AuditWorkerLedgerTransitionError);

    const run2 = await startTrackedAuditMaintenanceRun(client, {
      eventType: "audit.maintenance_heartbeat",
      workerInstanceId: "worker-unit-1",
    });
    await run2.fail("E_PRIMARY");
    expect(run2.getLifecycleState()).toBe("failed");
    await expect(run2.complete()).rejects.toThrow(AuditWorkerLedgerTransitionError);
    await expect(run2.fail("E_REOPEN")).rejects.toThrow(AuditWorkerLedgerTransitionError);

    const emptyClient = makeMockLedgerClient({ startImpl: () => [] }).client;
    await expect(
      startTrackedAuditMaintenanceRun(emptyClient, {
        eventType: "audit.maintenance_heartbeat",
        workerInstanceId: "worker-unit-1",
      })
    ).rejects.toThrow(AuditWorkerLedgerTransitionError);
  });

  it("6. prevents duplicate & concurrent completion or completion+failure races cleanly", async () => {
    const gate = createDeferred<void>();
    let completeCallCount = 0;
    let failCallCount = 0;

    const { client } = makeMockLedgerClient({
      completeImpl: async (values) => {
        completeCallCount += 1;
        await gate.promise;
        return [
          {
            id: "22222222-2222-4222-8222-222222222202",
            run_id: values[0],
            event_type: "audit.maintenance_heartbeat",
            execution_status: "completed",
            worker_instance_id: "worker-unit-1",
            started_at: new Date("2026-12-07T08:00:00.000Z"),
            completed_at: new Date("2026-12-07T08:00:01.000Z"),
            operational_metadata: {},
          },
        ];
      },
      failImpl: async () => {
        failCallCount += 1;
        return [];
      },
    });

    const run = await startTrackedAuditMaintenanceRun(client, {
      eventType: "audit.maintenance_heartbeat",
      workerInstanceId: "worker-unit-1",
    });

    const p1 = run.complete({ rowsScanned: 5 });
    const p2 = run.complete({ rowsScanned: 5 });
    const p3 = run.fail("E_RACE");

    gate.resolve();
    const results = await Promise.allSettled([p1, p2, p3]);

    expect(results[0].status).toBe("fulfilled");
    expect(results[1].status).toBe("rejected");
    expect(results[2].status).toBe("rejected");
    if (results[1].status === "rejected") {
      expect(results[1].reason).toBeInstanceOf(AuditWorkerLedgerTransitionError);
    }
    if (results[2].status === "rejected") {
      expect(results[2].reason).toBeInstanceOf(AuditWorkerLedgerTransitionError);
    }

    expect(completeCallCount).toBe(1);
    expect(failCallCount).toBe(0);
  });

  it("7. drains in-flight ledger operation before disconnecting audit client on worker close()", async () => {
    const { client, calls } = makeMockLedgerClient();
    const events: string[] = [];
    const opStarted = createDeferred<void>();
    const releaseOp = createDeferred<void>();

    const handle = await startAuditMaintenanceWorker({
      env: buildValidWorkerEnv(),
      registerSignalHandlers: false,
      exitOnFailure: false,
      connectAuditFn: vi.fn(async () => ({
        auditPrisma: client,
        databaseUrl: "postgresql://audit_maintenance_login:masked@db.example.com:6543/prod_travelroad",
        identity: {
          currentUser: "audit_maintenance_login",
          sessionUser: "audit_maintenance_login",
          rolsuper: false,
        },
        cleanup: vi.fn(async () => {}),
      })),
      disconnectAuditFn: vi.fn(async () => {
        events.push("disconnect");
      }),
    });

    expect(isAuditWorkerRunning()).toBe(true);

    const ledgerPromise = handle
      .recordLedgerOperation({
        operation: async () => {
          events.push("op_started");
          opStarted.resolve();
          await releaseOp.promise;
          events.push("op_failing");
          throw new Error("HEARTBEAT_TRANSIENT_FAILURE");
        },
      })
      .catch((err) => {
        events.push("op_caught");
        return err;
      });

    await opStarted.promise;
    const shutdownPromise = handle.close({ signal: "SIGTERM" });

    // While shutdown is draining, subsequent recordLedgerOperation calls must reject immediately
    await expect(handle.recordLedgerOperation()).rejects.toThrow(AuditWorkerLifecycleError);

    releaseOp.resolve();
    const [opErr, shutdown] = await Promise.all([ledgerPromise, shutdownPromise]);

    expect((opErr as Error).message).toBe("HEARTBEAT_TRANSIENT_FAILURE");
    expect(shutdown.ok).toBe(true);
    expect(shutdown.databaseClosed).toBe(true);
    expect(events).toEqual(["op_started", "op_failing", "op_caught", "disconnect"]);

    const startCalls = calls.filter((c) => c.sql.includes("start_audit_maintenance_run"));
    const failCalls = calls.filter((c) => c.sql.includes("fail_audit_maintenance_run"));
    const completeCalls = calls.filter((c) => c.sql.includes("complete_audit_maintenance_run"));
    expect(startCalls).toHaveLength(1);
    expect(failCalls).toHaveLength(1);
    expect(completeCalls).toHaveLength(0);
  });

  it("8. aborts safely without invoking workFn when start_audit_maintenance_run fails", async () => {
    const startError = new Error("DB_START_REJECTED");
    const { client } = makeMockLedgerClient({
      startImpl: () => {
        throw startError;
      },
    });

    const workFn = vi.fn(async () => "should-not-run");

    await expect(
      executeLedgerRecordedOperation(
        {
          client,
          eventType: "audit.maintenance_heartbeat",
          workerInstanceId: "worker-unit-1",
        },
        workFn
      )
    ).rejects.toBe(startError);

    expect(workFn).not.toHaveBeenCalled();
  });

  it("9. preserves primary operational error intact if fail_audit_maintenance_run fails and logs safely", async () => {
    const { client } = makeMockLedgerClient({
      failImpl: () => {
        throw new Error(`Ledger insert error for postgresql://audit:${TEST_SECRET}@host/db`);
      },
    });
    const stderrSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const throwingLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(() => {
        throw new Error("LOGGER_DOWN");
      }),
      fatal: vi.fn(),
    };

    const primaryErr = new Error("PRIMARY_OP_FAILURE");

    await expect(
      executeLedgerRecordedOperation(
        {
          client,
          eventType: "audit.maintenance_heartbeat",
          workerInstanceId: "worker-unit-1",
          log: throwingLogger,
        },
        async () => {
          throw primaryErr;
        }
      )
    ).rejects.toBe(primaryErr);

    const stderrText = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
    expect(stderrText).toContain("audit_worker_logger_failure");
    expect(stderrText).not.toContain(TEST_SECRET);
  });

  it("10. scrubs credentials/URLs/PII when classifying errors", () => {
    expect(classifyAuditWorkerErrorCode("CUSTOM_SAFE_CODE")).toBe("CUSTOM_SAFE_CODE");
    expect(
      classifyAuditWorkerErrorCode(
        `postgresql://user:${TEST_SECRET}@localhost/db`
      )
    ).toBe("AUDIT_WORKER_OPERATION_FAILED");

    expect(
      classifyAuditWorkerErrorCode(
        new Error(`Boom at postgresql://audit:${TEST_SECRET}@db.internal:5432/prod?token=abc`)
      )
    ).toBe("AUDIT_WORKER_OPERATION_FAILED");

    expect(classifyAuditWorkerErrorCode({ code: "42501" })).toBe("SQLSTATE_42501");
    expect(classifyAuditWorkerErrorCode({ meta: { code: "P2002" } })).toBe("PRISMA_P2002");
    expect(classifyAuditWorkerErrorCode(new AuditWorkerExecutionDisabledError("purge"))).toBe(
      "AUDIT_WORKER_EXECUTION_DISABLED"
    );
    expect(
      classifyAuditWorkerErrorCode(new AuditWorkerLifecycleError("Connect timed out after 5000ms"))
    ).toBe("AUDIT_WORKER_TIMEOUT");

    expect(classifyAuditWorkerErrorCode("E_TEST")).not.toContain(TEST_SECRET);
  });

  it("11. rejects arbitrary actor attribution or privileged role spoofing fields", async () => {
    const { client } = makeMockLedgerClient();

    await expect(
      startTrackedAuditMaintenanceRun(client, {
        eventType: "audit.maintenance_heartbeat",
        workerInstanceId: "worker-unit-1",
        actorAccountId: "00000000-0000-4000-8000-000000000001",
      } as unknown as Parameters<typeof startTrackedAuditMaintenanceRun>[1])
    ).rejects.toThrow(AuditWorkerLedgerValidationError);

    const run = await startTrackedAuditMaintenanceRun(client, {
      eventType: "audit.maintenance_heartbeat",
      workerInstanceId: "worker-unit-1",
    });

    await expect(
      run.complete({
        rowsScanned: 1,
        actorRole: "SUPER_ADMIN",
      } as unknown as Parameters<typeof run.complete>[0])
    ).rejects.toThrow(AuditWorkerLedgerValidationError);
  });

  it("12. rejects default public/module Prisma singleton clients", async () => {
    await expect(
      startTrackedAuditMaintenanceRun(defaultSingletonPrisma, {
        eventType: "audit.maintenance_heartbeat",
        workerInstanceId: "worker-unit-1",
      })
    ).rejects.toThrow(DatabaseConfigurationError);

    await expect(
      startTrackedAuditMaintenanceRun(null as unknown as PrismaClient, {
        eventType: "audit.maintenance_heartbeat",
        workerInstanceId: "worker-unit-1",
      })
    ).rejects.toThrow(DatabaseConfigurationError);
  });

  it("13. worker handle allows heartbeat ledger recording while blocking maintenance operations in disabled mode", async () => {
    const { client, calls } = makeMockLedgerClient();
    const handle = await startAuditMaintenanceWorker({
      env: buildValidWorkerEnv(),
      registerSignalHandlers: false,
      exitOnFailure: false,
      connectAuditFn: vi.fn(async () => ({
        auditPrisma: client,
        databaseUrl: "postgresql://audit_maintenance_login:masked@db.example.com:6543/prod_travelroad",
        identity: {
          currentUser: "audit_maintenance_login",
          sessionUser: "audit_maintenance_login",
          rolsuper: false,
        },
        cleanup: vi.fn(async () => {}),
      })),
      disconnectAuditFn: vi.fn(async () => {}),
    });

    const outcome = await handle.recordLedgerOperation({
      startMetadata: { mode: "once", phase: "heartbeat" },
      completionMetadata: { exitCode: 0 },
    });
    expect(outcome.terminalRecord.executionStatus).toBe("completed");

    await expect(
      handle.recordLedgerOperation({ eventType: "audit.telemetry_purge_batch" })
    ).rejects.toThrow(AuditWorkerExecutionDisabledError);
    await expect(
      handle.recordLedgerOperation({ eventType: "audit.telemetry_anonymize_batch" })
    ).rejects.toThrow(AuditWorkerExecutionDisabledError);
    await expect(
      handle.recordLedgerOperation({ eventType: "audit.telemetry_erasure_batch" })
    ).rejects.toThrow(AuditWorkerExecutionDisabledError);
    await expect(
      handle.recordLedgerOperation({ eventType: "audit.maintenance_cycle" })
    ).rejects.toThrow(AuditWorkerExecutionDisabledError);

    await expect(
      executeLedgerRecordedOperation({
        client,
        eventType: "audit.telemetry_anonymize_batch",
        workerInstanceId: "worker-unit-1",
        allowMaintenanceExecution: false,
      })
    ).rejects.toThrow(AuditWorkerLedgerValidationError);

    const status = handle.getStatus();
    expect(status.executionMode).toBe("disabled");
    expect(status.foundationOnly).toBe(true);
    expect(calls.filter((c) => c.sql.includes("start_audit_maintenance_run"))).toHaveLength(1);
  });
});
