/**
 * My Travelroad — Audit Maintenance Worker Lifecycle & Privilege Foundation (TASK 02-B3-D1)
 *
 * Establishes isolated startup, configuration validation, dedicated PostgreSQL
 * `audit_maintenance_login` identity & privilege verification, single-flight guard,
 * bounded SIGTERM/SIGINT graceful shutdown, fault-isolated observability, and
 * fail-closed foundation-only execution barriers.
 *
 * Does NOT run scheduled maintenance, dry-run sweeps, anonymization, backfill, or purge.
 */

import type { PrismaClient } from "@prisma/client";
import {
  extractSafeErrorMessage,
  sanitizeErrorForLog,
  sanitizeUrlSecrets,
} from "../../config/logger";
import {
  connectAuditDatabase,
  disconnectAuditDatabase,
  type ConnectAuditDatabaseOptions,
  type ConnectedAuditClient,
  type PostgresServerRoleIdentity,
} from "../../lib/db";
import { safeLifecycleLog, type LifecycleLogSink } from "../../lib/lifecycle-log";
import { raceWithTimeout } from "../../lib/timeout";
import {
  toSafeAuditWorkerConfigSummary,
  validateAuditWorkerConfig,
  type AuditWorkerConfigOverrides,
  type SafeAuditWorkerConfigSummary,
  type ValidatedAuditWorkerConfig,
} from "./worker.config";
import {
  assertPermittedLedgerOnlyEventType,
  executeLedgerRecordedOperation,
  type AuditMaintenanceMetadata,
  type AuditMaintenanceRunEventType,
  type AuditMaintenanceRunRecord,
  type ExecuteLedgerOperationOutcome,
} from "./run-ledger";

const WORKER_LOGGER_FALLBACK_EVENT = "audit_worker_logger_failure";

export interface AuditWorkerPrivilegeSnapshot {
  canDeleteTelemetry: boolean;
  canInsertAuditLogs: boolean;
  canUpdateRetentionExpiry: boolean;
}

export type AuditWorkerPrivilegeVerifier = (
  client: PrismaClient
) => Promise<AuditWorkerPrivilegeSnapshot>;

export type AuditWorkerOperationName =
  | "dryRun"
  | "anonymization"
  | "purge"
  | "erasure"
  | "maintenanceCycle";

export class AuditWorkerLifecycleError extends Error {
  constructor(message: string) {
    super(sanitizeUrlSecrets(message));
    this.name = "AuditWorkerLifecycleError";
  }
}

export class AuditWorkerPrivilegeError extends Error {
  constructor(message: string) {
    super(sanitizeUrlSecrets(message));
    this.name = "AuditWorkerPrivilegeError";
  }
}

export class AuditWorkerExecutionDisabledError extends Error {
  readonly operation: AuditWorkerOperationName;

  constructor(operation: AuditWorkerOperationName, message?: string) {
    super(
      sanitizeUrlSecrets(
        message ??
          `AUDIT WORKER EXECUTION DISABLED: Operation '${operation}' is disabled in TASK 02-B3-D1 foundation-only mode.`
      )
    );
    this.name = "AuditWorkerExecutionDisabledError";
    this.operation = operation;
  }
}

export interface AuditWorkerShutdownComponentError {
  component: "postgres";
  message: string;
}

export interface AuditWorkerShutdownResult {
  ok: boolean;
  exitCode: 0 | 1;
  signal?: string;
  abortedPartialStartup: boolean;
  databaseClosed: boolean;
  errors: AuditWorkerShutdownComponentError[];
}

export interface AuditWorkerRuntimeStatus {
  running: boolean;
  starting: boolean;
  shuttingDown: boolean;
  executionMode: "disabled";
  foundationOnly: true;
  batchesProcessed: 0;
  rowsAnonymized: 0;
  rowsPurged: 0;
  workerInstanceId: string;
}

export interface RecordLedgerOperationOptions {
  eventType?: AuditMaintenanceRunEventType;
  startMetadata?: AuditMaintenanceMetadata;
  completionMetadata?: AuditMaintenanceMetadata;
  failureMetadata?: AuditMaintenanceMetadata;
  operation?: (ctx: { runId: string; startedAt: Date }) => Promise<void> | void;
}

export interface AuditMaintenanceWorkerHandle {
  readonly configSummary: SafeAuditWorkerConfigSummary;
  readonly identity: PostgresServerRoleIdentity;
  readonly privileges: AuditWorkerPrivilegeSnapshot;
  getStatus: () => AuditWorkerRuntimeStatus;
  close: (options?: { timeoutMs?: number; signal?: string }) => Promise<AuditWorkerShutdownResult>;
  recordLedgerOperation: (
    options?: RecordLedgerOperationOptions
  ) => Promise<ExecuteLedgerOperationOutcome<void>>;
  runDryRun: () => Promise<never>;
  runAnonymizationBatch: () => Promise<never>;
  runPurgeBatch: () => Promise<never>;
  runErasureBatch: () => Promise<never>;
  runMaintenanceCycle: () => Promise<never>;
}

export interface AuditWorkerStartOptions {
  env?: Record<string, string | undefined>;
  configOverrides?: AuditWorkerConfigOverrides;
  connectAuditFn?: typeof connectAuditDatabase;
  disconnectAuditFn?: typeof disconnectAuditDatabase;
  connectOptions?: ConnectAuditDatabaseOptions;
  privilegeVerifier?: AuditWorkerPrivilegeVerifier;
  log?: LifecycleLogSink;
  registerSignalHandlers?: boolean;
  exitOnFailure?: boolean;
  exitFn?: (code: number) => void;
  abortSignal?: AbortSignal;
}

interface ActiveAuditWorkerState {
  config: ValidatedAuditWorkerConfig;
  connected: ConnectedAuditClient;
  privileges: AuditWorkerPrivilegeSnapshot;
  disconnectFn: typeof disconnectAuditDatabase;
  log?: LifecycleLogSink;
  shuttingDown: boolean;
  shutdownPromise: Promise<AuditWorkerShutdownResult> | null;
  activeLedgerOperations: Set<Promise<unknown>>;
  detachHandlers: () => void;
}

interface InFlightWorkerStartup {
  workerInstanceId: string;
  dbDisconnectTimeoutMs: number;
  shutdownTimeoutMs: number;
  cancelled: boolean;
  connected: ConnectedAuditClient | null;
  disconnectFn: typeof disconnectAuditDatabase;
  log?: LifecycleLogSink;
  settlementPromise: Promise<void>;
  resolveSettlement: () => void;
  disconnectPromise: Promise<void> | null;
  dispatchedClientDisconnect: boolean;
  disconnectedClients: WeakSet<PrismaClient>;
  teardownPromise: Promise<AuditWorkerShutdownResult> | null;
}

function runStartupDisconnectOnce(
  startup: InFlightWorkerStartup,
  timeoutMs: number
): Promise<void> {
  if (startup.disconnectPromise) {
    return startup.disconnectPromise;
  }

  const targetClient = startup.connected?.auditPrisma;
  if (targetClient !== undefined) {
    startup.dispatchedClientDisconnect = true;
    startup.disconnectedClients.add(targetClient);
  }

  const promise = Promise.resolve().then(() =>
    startup.disconnectFn(targetClient, { timeoutMs })
  );
  // Prevent unhandledRejection when shared cleanup is awaited across concurrent paths or times out.
  promise.catch(() => {});
  startup.disconnectPromise = promise;
  return promise;
}

let activeWorkerState: ActiveAuditWorkerState | null = null;
let inFlightWorkerStartup: InFlightWorkerStartup | null = null;

export function isAuditWorkerRunning(): boolean {
  return activeWorkerState !== null;
}

export function isAuditWorkerStarting(): boolean {
  return inFlightWorkerStartup !== null;
}

export function isAuditWorkerShuttingDown(): boolean {
  return Boolean(
    activeWorkerState?.shuttingDown || inFlightWorkerStartup?.cancelled
  );
}

/**
 * Queries live PostgreSQL privilege catalog as the connected `audit_maintenance_login`
 * identity to verify `DELETE` on `audit_log_telemetry`, `INSERT` on `audit_logs`,
 * and `UPDATE(retention_expires_at)` on `audit_log_telemetry` remain strictly denied.
 */
export async function queryAuditWorkerDatabasePrivileges(
  client: PrismaClient
): Promise<AuditWorkerPrivilegeSnapshot> {
  const rows = await client.$queryRaw<
    Array<{
      can_delete_telemetry: boolean;
      can_insert_audit_logs: boolean;
      can_update_retention_expiry: boolean;
    }>
  >`
    SELECT
      has_table_privilege(current_user, 'public.audit_log_telemetry', 'DELETE') AS can_delete_telemetry,
      has_table_privilege(current_user, 'public.audit_logs', 'INSERT') AS can_insert_audit_logs,
      has_column_privilege(current_user, 'public.audit_log_telemetry', 'retention_expires_at', 'UPDATE') AS can_update_retention_expiry
  `;

  if (!rows || rows.length !== 1) {
    throw new AuditWorkerPrivilegeError(
      "AUDIT WORKER PRIVILEGE VERIFICATION FAILED: PostgreSQL returned no privilege catalog row for current_user."
    );
  }

  return {
    canDeleteTelemetry: rows[0].can_delete_telemetry,
    canInsertAuditLogs: rows[0].can_insert_audit_logs,
    canUpdateRetentionExpiry: rows[0].can_update_retention_expiry,
  };
}

/**
 * Verifies the connected audit maintenance client obeys all DB security boundaries.
 * Fails closed if direct telemetry DELETE or forbidden audit ledger INSERT exists.
 */
export async function verifyAuditWorkerPrivileges(
  client: PrismaClient,
  statementTimeoutMs: number,
  verifier: AuditWorkerPrivilegeVerifier = queryAuditWorkerDatabasePrivileges
): Promise<AuditWorkerPrivilegeSnapshot> {
  const snapshot = await raceWithTimeout(
    () => verifier(client),
    statementTimeoutMs,
    () =>
      new AuditWorkerPrivilegeError(
        `AUDIT WORKER PRIVILEGE VERIFICATION TIMED OUT after ${statementTimeoutMs}ms.`
      )
  );

  if (snapshot.canDeleteTelemetry) {
    throw new AuditWorkerPrivilegeError(
      "AUDIT WORKER PRIVILEGE VERIFICATION FAILED: Audit database role must NOT hold direct DELETE privilege on public.audit_log_telemetry."
    );
  }
  if (snapshot.canInsertAuditLogs) {
    throw new AuditWorkerPrivilegeError(
      "AUDIT WORKER PRIVILEGE VERIFICATION FAILED: Audit database role must NOT hold direct INSERT privilege on public.audit_logs."
    );
  }
  if (snapshot.canUpdateRetentionExpiry) {
    throw new AuditWorkerPrivilegeError(
      "AUDIT WORKER PRIVILEGE VERIFICATION FAILED: Audit database role must NOT hold UPDATE privilege on public.audit_log_telemetry.retention_expires_at."
    );
  }

  return snapshot;
}

function logWorkerEvent(params: {
  log?: LifecycleLogSink;
  level: "info" | "error" | "fatal";
  phase: string;
  event: string;
  message: string;
  metadata?: () => Record<string, unknown>;
  primaryError?: unknown;
  componentError?: unknown;
}): void {
  safeLifecycleLog({
    log: params.log,
    level: params.level,
    phase: params.phase,
    fallbackEvent: WORKER_LOGGER_FALLBACK_EVENT,
    component: "postgres",
    message: params.message,
    primaryError: params.primaryError,
    componentError: params.componentError,
    metadata: () => ({
      event: params.event,
      phase: params.phase,
      ...(params.metadata ? params.metadata() : {}),
    }),
  });
}

function preserveSanitizedPrimaryError(err: unknown): Error {
  if (err instanceof Error) {
    const cleanMessage = sanitizeUrlSecrets(err.message);
    if (cleanMessage !== err.message) {
      try {
        err.message = cleanMessage;
      } catch {
        return new AuditWorkerLifecycleError(cleanMessage);
      }
    }
    return err;
  }
  return new AuditWorkerLifecycleError(sanitizeUrlSecrets(String(err)));
}

async function disconnectActiveState(
  state: ActiveAuditWorkerState,
  options: { timeoutMs?: number; signal?: string } = {}
): Promise<AuditWorkerShutdownResult> {
  if (state.shutdownPromise) {
    return state.shutdownPromise;
  }

  state.shuttingDown = true;
  state.detachHandlers();
  if (activeWorkerState === state) {
    activeWorkerState = null;
  }

  const boundedTimeoutMs = options.timeoutMs ?? state.config.dbDisconnectTimeoutMs;
  logWorkerEvent({
    log: state.log,
    level: "info",
    phase: "shutdown",
    event: "worker.shutdown.initiated",
    message: "Audit maintenance worker shutdown initiated",
    metadata: () => ({
      workerInstanceId: state.config.workerInstanceId,
      signal: options.signal,
      timeoutMs: boundedTimeoutMs,
    }),
  });

  const promise = (async (): Promise<AuditWorkerShutdownResult> => {
    const errors: AuditWorkerShutdownComponentError[] = [];
    let databaseClosed = false;

    if (state.activeLedgerOperations.size > 0) {
      const pendingOps = Array.from(state.activeLedgerOperations);
      await raceWithTimeout(
        () => Promise.allSettled(pendingOps),
        boundedTimeoutMs,
        () =>
          new AuditWorkerLifecycleError(
            `Timed out waiting ${boundedTimeoutMs}ms for active ledger run recording to settle before disconnect.`
          )
      ).catch((drainErr) => {
        logWorkerEvent({
          log: state.log,
          level: "error",
          phase: "shutdown",
          event: "worker.shutdown.ledger_drain_timeout",
          message: "Active ledger operation drain exceeded shutdown budget; proceeding with disconnect",
          componentError: drainErr,
          metadata: () => ({
            workerInstanceId: state.config.workerInstanceId,
            signal: options.signal,
            err: sanitizeErrorForLog(drainErr),
          }),
        });
      });
    }

    try {
      await state.disconnectFn(state.connected.auditPrisma, {
        timeoutMs: boundedTimeoutMs,
      });
      databaseClosed = true;
    } catch (disconnectErr) {
      const safeMsg = extractSafeErrorMessage(disconnectErr);
      errors.push({ component: "postgres", message: safeMsg });
      logWorkerEvent({
        log: state.log,
        level: "error",
        phase: "shutdown",
        event: "worker.shutdown.failed",
        message: "Failed to disconnect audit maintenance PostgreSQL client cleanly during shutdown",
        componentError: disconnectErr,
        metadata: () => ({
          workerInstanceId: state.config.workerInstanceId,
          signal: options.signal,
          err: sanitizeErrorForLog(disconnectErr),
        }),
      });
    }

    const ok = errors.length === 0;
    const exitCode: 0 | 1 = ok ? 0 : 1;

    if (ok) {
      logWorkerEvent({
        log: state.log,
        level: "info",
        phase: "shutdown",
        event: "worker.shutdown.completed",
        message: "Audit maintenance worker shutdown completed cleanly",
        metadata: () => ({
          workerInstanceId: state.config.workerInstanceId,
          signal: options.signal,
          databaseClosed,
          exitCode,
        }),
      });
    }

    return {
      ok,
      exitCode,
      signal: options.signal,
      abortedPartialStartup: false,
      databaseClosed,
      errors,
    };
  })();

  promise.catch(() => {});
  state.shutdownPromise = promise;
  return promise;
}

async function cancelInFlightStartup(
  startup: InFlightWorkerStartup,
  options: { timeoutMs?: number; signal?: string } = {}
): Promise<AuditWorkerShutdownResult> {
  startup.cancelled = true;

  if (startup.teardownPromise) {
    return startup.teardownPromise;
  }

  const boundedTimeoutMs = options.timeoutMs ?? startup.dbDisconnectTimeoutMs;
  logWorkerEvent({
    log: startup.log,
    level: "info",
    phase: "shutdown",
    event: "worker.shutdown.initiated",
    message: "Audit maintenance worker partial-startup shutdown initiated",
    metadata: () => ({
      workerInstanceId: startup.workerInstanceId,
      signal: options.signal,
      timeoutMs: boundedTimeoutMs,
    }),
  });

  const teardown = (async (): Promise<AuditWorkerShutdownResult> => {
    const errors: AuditWorkerShutdownComponentError[] = [];
    let databaseClosed = false;

    try {
      await runStartupDisconnectOnce(startup, boundedTimeoutMs);
      await raceWithTimeout(
        () => startup.settlementPromise,
        boundedTimeoutMs,
        () =>
          new AuditWorkerLifecycleError(
            `Audit worker startup cancellation timed out after ${boundedTimeoutMs}ms.`
          )
      );
      databaseClosed = true;
    } catch (err) {
      errors.push({
        component: "postgres",
        message: extractSafeErrorMessage(err),
      });
      await startup.settlementPromise.catch(() => {});
      logWorkerEvent({
        log: startup.log,
        level: "error",
        phase: "shutdown",
        event: "worker.shutdown.failed",
        message: "Audit worker partial-startup shutdown encountered cleanup failure",
        componentError: err,
        metadata: () => ({
          workerInstanceId: startup.workerInstanceId,
          signal: options.signal,
          err: sanitizeErrorForLog(err),
        }),
      });
    }

    const ok = errors.length === 0;
    const exitCode: 0 | 1 = ok ? 0 : 1;

    if (ok) {
      logWorkerEvent({
        log: startup.log,
        level: "info",
        phase: "shutdown",
        event: "worker.shutdown.completed",
        message: "Audit maintenance worker partial-startup shutdown completed cleanly",
        metadata: () => ({
          workerInstanceId: startup.workerInstanceId,
          signal: options.signal,
          databaseClosed,
          exitCode,
        }),
      });
    }

    return {
      ok,
      exitCode,
      signal: options.signal,
      abortedPartialStartup: true,
      databaseClosed,
      errors,
    };
  })();

  teardown.catch(() => {});
  startup.teardownPromise = teardown;
  return teardown;
}

/**
 * Stops either the active Audit Maintenance Worker or an in-flight partial startup
 * deterministically and idempotently.
 */
export async function stopAuditMaintenanceWorker(
  options: { timeoutMs?: number; signal?: string } = {}
): Promise<AuditWorkerShutdownResult> {
  if (activeWorkerState) {
    return disconnectActiveState(activeWorkerState, options);
  }
  if (inFlightWorkerStartup) {
    return cancelInFlightStartup(inFlightWorkerStartup, options);
  }
  return {
    ok: true,
    exitCode: 0,
    signal: options.signal,
    abortedPartialStartup: false,
    databaseClosed: true,
    errors: [],
  };
}

/**
 * Starts the standalone Audit Maintenance Worker strictly in foundation-only mode
 * (`executionMode = "disabled"`): validates configuration, connects and verifies
 * `audit_maintenance_login` identity and privilege denials, registers bounded signal
 * handlers (when enabled), and refuses all maintenance operation execution.
 */
export async function startAuditMaintenanceWorker(
  options: AuditWorkerStartOptions = {}
): Promise<AuditMaintenanceWorkerHandle> {
  if (activeWorkerState !== null) {
    throw new AuditWorkerLifecycleError(
      "AUDIT WORKER LIFECYCLE ERROR: Audit maintenance worker is already running."
    );
  }
  if (inFlightWorkerStartup !== null) {
    throw new AuditWorkerLifecycleError(
      "AUDIT WORKER LIFECYCLE ERROR: Audit maintenance worker startup is already in progress."
    );
  }

  const sourceEnv = options.env ?? process.env;
  const connectFn = options.connectAuditFn ?? connectAuditDatabase;
  const disconnectFn = options.disconnectAuditFn ?? disconnectAuditDatabase;
  const privilegeVerifier =
    options.privilegeVerifier ?? queryAuditWorkerDatabasePrivileges;
  const registerSignals = options.registerSignalHandlers ?? false;
  const exitOnFailure = options.exitOnFailure ?? false;
  const exitFn = options.exitFn ?? ((code: number) => process.exit(code));

  logWorkerEvent({
    log: options.log,
    level: "info",
    phase: "startup",
    event: "worker.startup.initiated",
    message: "Audit maintenance worker foundation startup initiated",
    metadata: () => ({ foundationOnly: true }),
  });

  // 1. Fail-closed strict worker configuration validation (never falls back to DATABASE_URL/DIRECT_URL)
  let config: ValidatedAuditWorkerConfig;
  try {
    config = validateAuditWorkerConfig(sourceEnv, options.configOverrides);
  } catch (err) {
    logWorkerEvent({
      log: options.log,
      level: "fatal",
      phase: "configValidation",
      event: "worker.config.failed",
      message: "Audit maintenance worker configuration validation failed",
      primaryError: err,
      metadata: () => ({ err: sanitizeErrorForLog(err) }),
    });
    const cleanErr = preserveSanitizedPrimaryError(err);
    if (exitOnFailure) {
      exitFn(1);
    }
    throw cleanErr;
  }

  const configSummary = toSafeAuditWorkerConfigSummary(config);
  logWorkerEvent({
    log: options.log,
    level: "info",
    phase: "configValidation",
    event: "worker.config.validated",
    message: "Audit maintenance worker configuration validated cleanly",
    metadata: () => ({ config: configSummary }),
  });

  let resolveSettlement!: () => void;
  const settlementPromise = new Promise<void>((resolve) => {
    resolveSettlement = resolve;
  });
  const startupState: InFlightWorkerStartup = {
    workerInstanceId: config.workerInstanceId,
    dbDisconnectTimeoutMs: config.dbDisconnectTimeoutMs,
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    cancelled: options.abortSignal?.aborted ?? false,
    connected: null,
    disconnectFn,
    log: options.log,
    settlementPromise,
    resolveSettlement,
    disconnectPromise: null,
    dispatchedClientDisconnect: false,
    disconnectedClients: new WeakSet<PrismaClient>(),
    teardownPromise: null,
  };
  inFlightWorkerStartup = startupState;

  let handlersDetached = false;
  let signalHandlingStarted = false;
  let fatalHandlingStarted = false;

  const onSignal = (signal: string) => {
    if (signalHandlingStarted) {
      return;
    }
    signalHandlingStarted = true;
    const forceTimer = setTimeout(() => {
      logWorkerEvent({
        log: options.log,
        level: "error",
        phase: "signalShutdown",
        event: "worker.shutdown.timeout",
        message: `Audit worker graceful shutdown exceeded ${config.shutdownTimeoutMs}ms; forcing exit`,
        metadata: () => ({
          workerInstanceId: config.workerInstanceId,
          signal,
        }),
      });
      exitFn(1);
    }, config.shutdownTimeoutMs);
    forceTimer.unref?.();

    void stopAuditMaintenanceWorker({
      signal,
      timeoutMs: config.dbDisconnectTimeoutMs,
    }).then((result) => {
      clearTimeout(forceTimer);
      exitFn(result.exitCode);
    });
  };

  const onFatalProcessError = (event: string, reason: unknown) => {
    logWorkerEvent({
      log: options.log,
      level: "fatal",
      phase: "fatalError",
      event: "worker.fatal",
      message: "Fatal process error detected in audit maintenance worker",
      primaryError: reason,
      metadata: () => ({
        workerInstanceId: config.workerInstanceId,
        processEvent: event,
        err: sanitizeErrorForLog(reason),
      }),
    });

    if (fatalHandlingStarted) {
      exitFn(1);
      return;
    }
    fatalHandlingStarted = true;

    const forceTimer = setTimeout(() => {
      exitFn(1);
    }, config.shutdownTimeoutMs);
    forceTimer.unref?.();

    void stopAuditMaintenanceWorker({
      signal: event,
      timeoutMs: config.dbDisconnectTimeoutMs,
    }).finally(() => {
      clearTimeout(forceTimer);
      exitFn(1);
    });
  };

  const sigtermListener = () => onSignal("SIGTERM");
  const sigintListener = () => onSignal("SIGINT");
  const uncaughtListener = (err: Error) =>
    onFatalProcessError("uncaughtException", err);
  const unhandledListener = (reason: unknown) =>
    onFatalProcessError("unhandledRejection", reason);
  const abortListener = () => {
    void stopAuditMaintenanceWorker({
      signal: "ABORT",
      timeoutMs: config.dbDisconnectTimeoutMs,
    });
  };

  function detachHandlers(): void {
    if (!handlersDetached) {
      handlersDetached = true;
      if (registerSignals) {
        process.off("SIGTERM", sigtermListener);
        process.off("SIGINT", sigintListener);
        process.off("uncaughtException", uncaughtListener);
        process.off("unhandledRejection", unhandledListener);
      }
      options.abortSignal?.removeEventListener("abort", abortListener);
    }
  }

  if (registerSignals) {
    process.on("SIGTERM", sigtermListener);
    process.on("SIGINT", sigintListener);
    process.on("uncaughtException", uncaughtListener);
    process.on("unhandledRejection", unhandledListener);
  }
  options.abortSignal?.addEventListener("abort", abortListener, { once: true });

  let connected: ConnectedAuditClient | null = null;
  let disconnectOnStartupError = false;
  let connectTimedOut = false;

  try {
    if (startupState.cancelled) {
      throw new AuditWorkerLifecycleError(
        "AUDIT WORKER LIFECYCLE ERROR: Worker startup aborted before connecting to audit database."
      );
    }

    // 2. Connect & verify audit_maintenance_login identity cleanly (bounded timeout)
    const rawConnectPromise = connectFn(sourceEnv, options.connectOptions);
    rawConnectPromise.then(
      (lateConnected) => {
        if (connectTimedOut || startupState.cancelled) {
          startupState.connected = startupState.connected ?? lateConnected;
          if (
            startupState.disconnectPromise !== null &&
            !startupState.dispatchedClientDisconnect &&
            !startupState.disconnectedClients.has(lateConnected.auditPrisma)
          ) {
            startupState.dispatchedClientDisconnect = true;
            startupState.disconnectedClients.add(lateConnected.auditPrisma);
            void disconnectFn(lateConnected.auditPrisma, {
              timeoutMs: config.dbDisconnectTimeoutMs,
            }).catch((lateCleanupErr) => {
              logWorkerEvent({
                log: options.log,
                level: "error",
                phase: "startupRollback",
                event: "worker.startup.late_cleanup_failed",
                message:
                  "Late audit database connection cleanup failed after startup timeout or cancellation",
                componentError: lateCleanupErr,
                metadata: () => ({
                  workerInstanceId: config.workerInstanceId,
                  cleanupErr: sanitizeErrorForLog(lateCleanupErr),
                }),
              });
            });
          }
        }
      },
      () => {
        // Handled by raceWithTimeout or neutralized cleanly after timeout/cancellation.
      }
    );

    connected = await raceWithTimeout(
      () => rawConnectPromise,
      config.connectTimeoutMs,
      () => {
        connectTimedOut = true;
        startupState.cancelled = true;
        return new AuditWorkerLifecycleError(
          `AUDIT WORKER STARTUP TIMED OUT after ${config.connectTimeoutMs}ms waiting for audit database connection.`
        );
      }
    );
    disconnectOnStartupError = true;
    startupState.connected = connected;

    if (startupState.cancelled) {
      throw new AuditWorkerLifecycleError(
        "AUDIT WORKER LIFECYCLE ERROR: Worker startup aborted during audit database connection."
      );
    }

    // 3. Verify database privilege boundary (DELETE on telemetry & INSERT on audit_logs denied)
    const privileges = await verifyAuditWorkerPrivileges(
      connected.auditPrisma,
      config.statementTimeoutMs,
      privilegeVerifier
    );

    if (startupState.cancelled) {
      throw new AuditWorkerLifecycleError(
        "AUDIT WORKER LIFECYCLE ERROR: Worker startup aborted after privilege verification."
      );
    }

    logWorkerEvent({
      log: options.log,
      level: "info",
      phase: "identityVerification",
      event: "worker.identity.verified",
      message: "Audit maintenance database identity and privilege boundaries verified",
      metadata: () => ({
        workerInstanceId: config.workerInstanceId,
        currentUser: connected!.identity.currentUser,
        sessionUser: connected!.identity.sessionUser,
        rolsuper: connected!.identity.rolsuper,
        directTelemetryDeleteAllowed: privileges.canDeleteTelemetry,
        directAuditLogsInsertAllowed: privileges.canInsertAuditLogs,
        retentionExpiryUpdateAllowed: privileges.canUpdateRetentionExpiry,
      }),
    });

    const activeState: ActiveAuditWorkerState = {
      config,
      connected,
      privileges,
      disconnectFn,
      log: options.log,
      shuttingDown: false,
      shutdownPromise: null,
      activeLedgerOperations: new Set<Promise<unknown>>(),
      detachHandlers,
    };
    activeWorkerState = activeState;

    const blockOperation = async (operation: AuditWorkerOperationName): Promise<never> => {
      const blockedErr = new AuditWorkerExecutionDisabledError(operation);
      logWorkerEvent({
        log: options.log,
        level: "error",
        phase: "executionGate",
        event: "worker.execution.blocked",
        message: "Blocked attempt to invoke disabled maintenance operation in foundation-only mode",
        primaryError: blockedErr,
        metadata: () => ({
          workerInstanceId: config.workerInstanceId,
          operation,
          executionMode: config.executionMode,
          foundationOnly: true,
        }),
      });
      throw blockedErr;
    };

    const recordLedgerOperation = async (
      ledgerOpts: RecordLedgerOperationOptions = {}
    ): Promise<ExecuteLedgerOperationOutcome<void>> => {
      const targetEventType = ledgerOpts.eventType ?? "audit.maintenance_heartbeat";
      if (
        typeof targetEventType === "string" &&
        targetEventType !== "audit.maintenance_heartbeat" &&
        [
          "audit.telemetry_anonymize_batch",
          "audit.telemetry_purge_batch",
          "audit.telemetry_erasure_batch",
          "audit.maintenance_cycle",
        ].includes(targetEventType)
      ) {
        const opMap: Record<string, AuditWorkerOperationName> = {
          "audit.telemetry_anonymize_batch": "anonymization",
          "audit.telemetry_purge_batch": "purge",
          "audit.telemetry_erasure_batch": "erasure",
          "audit.maintenance_cycle": "maintenanceCycle",
        };
        return blockOperation(opMap[targetEventType]);
      }

      if (activeWorkerState !== activeState || activeState.shuttingDown) {
        throw new AuditWorkerLifecycleError(
          "AUDIT WORKER LIFECYCLE ERROR: Cannot record ledger operation while worker is stopped or shutting down."
        );
      }

      const permittedEventType = assertPermittedLedgerOnlyEventType(targetEventType);

      const trackedOp = executeLedgerRecordedOperation<void>(
        {
          client: activeState.connected.auditPrisma,
          eventType: permittedEventType,
          workerInstanceId: config.workerInstanceId,
          startMetadata: ledgerOpts.startMetadata,
          completionMetadata: ledgerOpts.completionMetadata,
          failureMetadata: ledgerOpts.failureMetadata,
          allowMaintenanceExecution: false,
          log: options.log,
        },
        ledgerOpts.operation
      );

      activeState.activeLedgerOperations.add(trackedOp);
      try {
        return await trackedOp;
      } finally {
        activeState.activeLedgerOperations.delete(trackedOp);
      }
    };

    const handle: AuditMaintenanceWorkerHandle = {
      configSummary,
      identity: connected.identity,
      privileges,
      getStatus: () => ({
        running: activeWorkerState === activeState && !activeState.shuttingDown,
        starting: false,
        shuttingDown: activeState.shuttingDown,
        executionMode: "disabled",
        foundationOnly: true,
        batchesProcessed: 0,
        rowsAnonymized: 0,
        rowsPurged: 0,
        workerInstanceId: config.workerInstanceId,
      }),
      close: (closeOpts) => disconnectActiveState(activeState, closeOpts),
      recordLedgerOperation,
      runDryRun: () => blockOperation("dryRun"),
      runAnonymizationBatch: () => blockOperation("anonymization"),
      runPurgeBatch: () => blockOperation("purge"),
      runErasureBatch: () => blockOperation("erasure"),
      runMaintenanceCycle: () => blockOperation("maintenanceCycle"),
    };

    logWorkerEvent({
      log: options.log,
      level: "info",
      phase: "ready",
      event: "worker.startup.ready",
      message: "Audit maintenance worker started in foundation-only mode (execution disabled)",
      metadata: () => ({
        workerInstanceId: config.workerInstanceId,
        executionMode: config.executionMode,
        foundationOnly: true,
      }),
    });

    return handle;
  } catch (startupErr) {
    detachHandlers();
    if (activeWorkerState?.connected.auditPrisma === connected?.auditPrisma) {
      activeWorkerState = null;
    }

    let cleanupOk = true;
    const shouldDisconnect =
      disconnectOnStartupError || startupState.cancelled || connectTimedOut;
    if (shouldDisconnect) {
      try {
        await runStartupDisconnectOnce(startupState, config.dbDisconnectTimeoutMs);
      } catch (cleanupErr) {
        cleanupOk = false;
        logWorkerEvent({
          log: options.log,
          level: "error",
          phase: "startupRollback",
          event: "worker.startup.cleanup_failed",
          message: "Audit maintenance worker cleanup failed after startup error; preserving primary startup failure",
          primaryError: startupErr,
          componentError: cleanupErr,
          metadata: () => ({
            workerInstanceId: config.workerInstanceId,
            cleanupErr: sanitizeErrorForLog(cleanupErr),
          }),
        });
      }
    }

    logWorkerEvent({
      log: options.log,
      level: "fatal",
      phase: "startup",
      event: "worker.startup.failed",
      message: "Audit maintenance worker failed during startup",
      primaryError: startupErr,
      metadata: () => ({
        workerInstanceId: config.workerInstanceId,
        cleanupOk,
        err: sanitizeErrorForLog(startupErr),
      }),
    });

    const preservedPrimaryErr = preserveSanitizedPrimaryError(startupErr);
    if (exitOnFailure) {
      exitFn(1);
    }
    throw preservedPrimaryErr;
  } finally {
    if (inFlightWorkerStartup === startupState) {
      inFlightWorkerStartup = null;
    }
    resolveSettlement();
  }
}
