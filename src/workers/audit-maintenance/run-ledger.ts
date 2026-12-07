/**
 * My Travelroad — Audit Maintenance Worker Run Ledger Service (TASK 02-B3-D2)
 *
 * Manages append-only lifecycle persistence on `public.audit_maintenance_runs` via
 * narrowly scoped `migration_owner`-owned SECURITY DEFINER functions:
 *   - `public.start_audit_maintenance_run(...)`
 *   - `public.complete_audit_maintenance_run(...)`
 *   - `public.fail_audit_maintenance_run(...)`
 *
 * Security & Correctness Invariants:
 * - Never touches `public.audit_logs`, `public.audit_log_telemetry`, or `audit_telemetry_purge_policy`.
 * - Enforces exact allowlisted event types & closed metadata schema matching DB checks 1-to-1
 *   without silently deleting, truncating, or altering disallowed metadata fields.
 * - Rejects arbitrary actor attribution or caller-supplied privileged role claims.
 * - Prevents duplicate/concurrent/reopened terminal transitions and preserves original
 *   operational errors if recording a terminal ledger failure also errors.
 */

import type { PrismaClient } from "@prisma/client";
import { sanitizeErrorForLog, sanitizeUrlSecrets } from "../../config/logger";
import { safeLifecycleLog, type LifecycleLogSink } from "../../lib/lifecycle-log";
import { assertNotDefaultSingleton, assertValidPrismaClient } from "../../lib/runtime-clients";
import { AUDIT_WORKER_INSTANCE_ID_REGEX } from "./worker.config";

export const AUDIT_MAINTENANCE_RUN_EVENT_TYPES = [
  "audit.telemetry_anonymize_batch",
  "audit.telemetry_purge_batch",
  "audit.telemetry_erasure_batch",
  "audit.maintenance_cycle",
  "audit.maintenance_heartbeat",
] as const;

export type AuditMaintenanceRunEventType =
  (typeof AUDIT_MAINTENANCE_RUN_EVENT_TYPES)[number];

export const LEDGER_ONLY_PERMITTED_EVENT_TYPES = [
  "audit.maintenance_heartbeat",
] as const;

export type LedgerOnlyPermittedEventType =
  (typeof LEDGER_ONLY_PERMITTED_EVENT_TYPES)[number];

export const AUDIT_MAINTENANCE_RUN_STATES = [
  "started",
  "completed",
  "failed",
] as const;

export type AuditMaintenanceRunLifecycleState =
  (typeof AUDIT_MAINTENANCE_RUN_STATES)[number];

const ALLOWED_EVENT_TYPE_SET = new Set<string>(AUDIT_MAINTENANCE_RUN_EVENT_TYPES);
const PERMITTED_LEDGER_ONLY_EVENT_SET = new Set<string>(
  LEDGER_ONLY_PERMITTED_EVENT_TYPES
);

const ALLOWED_MODES = new Set([
  "once",
  "cron",
  "daemon",
  "dry_run",
  "role_check",
  "integration_test",
]);
const ALLOWED_PHASES = new Set([
  "anonymize",
  "purge",
  "erasure",
  "cycle",
  "heartbeat",
  "lock_acquire",
  "lock_release",
]);
const ALLOWED_LOCK_BACKENDS = new Set([
  "redis_and_pg_xact",
  "pg_xact_only",
  "none",
]);

const SQL_STATE_REGEX = /^[A-Z0-9]{5}$/;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ERROR_CODE_REGEX = /^[A-Z0-9_.:-]{1,64}$/;
const SENSITIVE_STRING_PATTERN =
  /(@|:\/\/|bearer\s|eyJ[A-Za-z0-9_-]+\.|password=|secret=|token=|cookie=|[0-9]{1,3}(\.[0-9]{1,3}){3})/i;

const FORBIDDEN_ATTRIBUTION_KEYS = [
  "actorAccountId",
  "actor_account_id",
  "actorRole",
  "actor_role",
  "actorEmail",
  "actor_email",
  "actor",
  "userId",
  "user_id",
  "privilegedRole",
  "privileged_role",
  "role",
] as const;

export interface AuditMaintenanceMetadata {
  mode?: "once" | "cron" | "daemon" | "dry_run" | "role_check" | "integration_test";
  phase?:
    | "anonymize"
    | "purge"
    | "erasure"
    | "cycle"
    | "heartbeat"
    | "lock_acquire"
    | "lock_release";
  lockBackend?: "redis_and_pg_xact" | "pg_xact_only" | "none";
  sqlState?: string;
  batchLimit?: number;
  batchIndex?: number;
  durationMs?: number;
  exitCode?: number;
  attemptCount?: number;
  skippedLocked?: boolean;
  dryRun?: boolean;
  lockAcquired?: boolean;
}

export interface AuditMaintenanceRunMetrics {
  batchesProcessed?: number;
  rowsScanned?: number;
  rowsAnonymized?: number;
  rowsPurged?: number;
  poisonRowsSkipped?: number;
  watermarkAuditLogId?: string | null;
}

export interface AuditMaintenanceRunRecord {
  id: string;
  runId: string;
  eventType: AuditMaintenanceRunEventType;
  executionStatus: AuditMaintenanceRunLifecycleState;
  workerInstanceId: string;
  startedAt: Date;
  completedAt: Date | null;
  errorCode: string | null;
  operationalMetadata: AuditMaintenanceMetadata;
}

export class AuditWorkerLedgerValidationError extends Error {
  constructor(message: string) {
    super(sanitizeUrlSecrets(message));
    this.name = "AuditWorkerLedgerValidationError";
  }
}

export class AuditWorkerLedgerTransitionError extends Error {
  constructor(message: string) {
    super(sanitizeUrlSecrets(message));
    this.name = "AuditWorkerLedgerTransitionError";
  }
}

/**
 * Validates exact lowercase membership in the approved audit maintenance event-type allowlist.
 * Rejects unknown, mixed-case, whitespace-padded, or domain event types loudly.
 */
export function validateAuditMaintenanceEventType(
  eventType: unknown
): AuditMaintenanceRunEventType {
  if (typeof eventType !== "string" || !ALLOWED_EVENT_TYPE_SET.has(eventType)) {
    throw new AuditWorkerLedgerValidationError(
      `AUDIT LEDGER VALIDATION ERROR: Unsupported or malformed audit maintenance eventType.`
    );
  }
  return eventType as AuditMaintenanceRunEventType;
}

/**
 * Validates that an event type is explicitly permitted for foundation/ledger-only execution
 * while active maintenance operations (anonymize, purge, erasure, cycle) remain disabled.
 */
export function assertPermittedLedgerOnlyEventType(
  eventType: unknown
): LedgerOnlyPermittedEventType {
  const validated = validateAuditMaintenanceEventType(eventType);
  if (!PERMITTED_LEDGER_ONLY_EVENT_SET.has(validated)) {
    throw new AuditWorkerLedgerValidationError(
      `AUDIT LEDGER EXECUTION DISABLED: Event type '${validated}' is blocked in ledger-only foundation mode.`
    );
  }
  return validated as LedgerOnlyPermittedEventType;
}

/**
 * Validates closed-schema scalar operational metadata strictly matching DB `is_valid_audit_maintenance_metadata(JSONB)`
 * without ever silently deleting, truncating, or coercing invalid entries.
 */
export function validateAuditMaintenanceMetadata(
  metadata: unknown
): AuditMaintenanceMetadata {
  if (metadata === undefined) {
    return {};
  }

  if (
    metadata === null ||
    typeof metadata !== "object" ||
    Array.isArray(metadata)
  ) {
    throw new AuditWorkerLedgerValidationError(
      "AUDIT LEDGER VALIDATION ERROR: operationalMetadata must be a plain JSON object."
    );
  }

  const proto = Object.getPrototypeOf(metadata);
  if (proto !== Object.prototype && proto !== null) {
    throw new AuditWorkerLedgerValidationError(
      "AUDIT LEDGER VALIDATION ERROR: operationalMetadata must be a plain JSON object."
    );
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(metadata);
  } catch {
    throw new AuditWorkerLedgerValidationError(
      "AUDIT LEDGER VALIDATION ERROR: operationalMetadata could not be serialized cleanly."
    );
  }

  if (Buffer.byteLength(serialized, "utf8") > 8192) {
    throw new AuditWorkerLedgerValidationError(
      "AUDIT LEDGER VALIDATION ERROR: operationalMetadata exceeds maximum 8192-byte limit."
    );
  }

  const entries = Object.entries(metadata as Record<string, unknown>);
  const validated: Record<string, unknown> = {};

  for (const [key, value] of entries) {
    if (value === null || (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")) {
      throw new AuditWorkerLedgerValidationError(
        `AUDIT LEDGER VALIDATION ERROR: operationalMetadata field '${key}' must be a non-null scalar string, number, or boolean.`
      );
    }

    if (typeof value === "number" && !Number.isSafeInteger(value)) {
      throw new AuditWorkerLedgerValidationError(
        `AUDIT LEDGER VALIDATION ERROR: operationalMetadata numeric field '${key}' must be a safe integer.`
      );
    }

    if (typeof value === "string" && SENSITIVE_STRING_PATTERN.test(value)) {
      throw new AuditWorkerLedgerValidationError(
        `AUDIT LEDGER VALIDATION ERROR: operationalMetadata field '${key}' rejected because string contains forbidden credential or PII pattern.`
      );
    }

    switch (key) {
      case "mode":
        if (typeof value !== "string" || !ALLOWED_MODES.has(value)) {
          throw new AuditWorkerLedgerValidationError(
            "AUDIT LEDGER VALIDATION ERROR: operationalMetadata.mode is invalid."
          );
        }
        break;
      case "phase":
        if (typeof value !== "string" || !ALLOWED_PHASES.has(value)) {
          throw new AuditWorkerLedgerValidationError(
            "AUDIT LEDGER VALIDATION ERROR: operationalMetadata.phase is invalid."
          );
        }
        break;
      case "lockBackend":
        if (typeof value !== "string" || !ALLOWED_LOCK_BACKENDS.has(value)) {
          throw new AuditWorkerLedgerValidationError(
            "AUDIT LEDGER VALIDATION ERROR: operationalMetadata.lockBackend is invalid."
          );
        }
        break;
      case "sqlState":
        if (typeof value !== "string" || !SQL_STATE_REGEX.test(value)) {
          throw new AuditWorkerLedgerValidationError(
            "AUDIT LEDGER VALIDATION ERROR: operationalMetadata.sqlState must match ^[A-Z0-9]{5}$."
          );
        }
        break;
      case "batchLimit":
        if (typeof value !== "number" || value < 1 || value > 10_000) {
          throw new AuditWorkerLedgerValidationError(
            "AUDIT LEDGER VALIDATION ERROR: operationalMetadata.batchLimit must be an integer between 1 and 10000."
          );
        }
        break;
      case "batchIndex":
        if (typeof value !== "number" || value < 0 || value > 1_000_000) {
          throw new AuditWorkerLedgerValidationError(
            "AUDIT LEDGER VALIDATION ERROR: operationalMetadata.batchIndex must be an integer between 0 and 1000000."
          );
        }
        break;
      case "durationMs":
        if (typeof value !== "number" || value < 0 || value > 86_400_000) {
          throw new AuditWorkerLedgerValidationError(
            "AUDIT LEDGER VALIDATION ERROR: operationalMetadata.durationMs must be an integer between 0 and 86400000."
          );
        }
        break;
      case "exitCode":
        if (typeof value !== "number" || value < 0 || value > 255) {
          throw new AuditWorkerLedgerValidationError(
            "AUDIT LEDGER VALIDATION ERROR: operationalMetadata.exitCode must be an integer between 0 and 255."
          );
        }
        break;
      case "attemptCount":
        if (typeof value !== "number" || value < 0 || value > 100) {
          throw new AuditWorkerLedgerValidationError(
            "AUDIT LEDGER VALIDATION ERROR: operationalMetadata.attemptCount must be an integer between 0 and 100."
          );
        }
        break;
      case "skippedLocked":
      case "dryRun":
      case "lockAcquired":
        if (typeof value !== "boolean") {
          throw new AuditWorkerLedgerValidationError(
            `AUDIT LEDGER VALIDATION ERROR: operationalMetadata.${key} must be a boolean.`
          );
        }
        break;
      default:
        throw new AuditWorkerLedgerValidationError(
          `AUDIT LEDGER VALIDATION ERROR: operationalMetadata key '${key}' is not in the closed allowlist.`
        );
    }

    validated[key] = value;
  }

  return validated as AuditMaintenanceMetadata;
}

function assertNoArbitraryActorAttribution(input: object): void {
  const record = input as Record<string, unknown>;
  for (const forbiddenKey of FORBIDDEN_ATTRIBUTION_KEYS) {
    if (forbiddenKey in record && record[forbiddenKey] !== undefined) {
      throw new AuditWorkerLedgerValidationError(
        `AUDIT LEDGER SECURITY ERROR: Arbitrary actor or role attribution field '${forbiddenKey}' is forbidden.`
      );
    }
  }
}

function normalizeAndValidateMetrics(metrics: AuditMaintenanceRunMetrics = {}): {
  batchesProcessed: number;
  rowsScanned: number;
  rowsAnonymized: number;
  rowsPurged: number;
  poisonRowsSkipped: number;
  watermarkAuditLogId: string | null;
} {
  const numericFields: Array<[string, number | undefined]> = [
    ["batchesProcessed", metrics.batchesProcessed],
    ["rowsScanned", metrics.rowsScanned],
    ["rowsAnonymized", metrics.rowsAnonymized],
    ["rowsPurged", metrics.rowsPurged],
    ["poisonRowsSkipped", metrics.poisonRowsSkipped],
  ];

  for (const [name, val] of numericFields) {
    if (
      val !== undefined &&
      (typeof val !== "number" || !Number.isSafeInteger(val) || val < 0 || val > 1_000_000_000)
    ) {
      throw new AuditWorkerLedgerValidationError(
        `AUDIT LEDGER VALIDATION ERROR: metric '${name}' must be a non-negative integer.`
      );
    }
  }

  let watermarkAuditLogId: string | null = null;
  if (metrics.watermarkAuditLogId !== undefined && metrics.watermarkAuditLogId !== null) {
    if (
      typeof metrics.watermarkAuditLogId !== "string" ||
      !UUID_REGEX.test(metrics.watermarkAuditLogId)
    ) {
      throw new AuditWorkerLedgerValidationError(
        "AUDIT LEDGER VALIDATION ERROR: watermarkAuditLogId must be a valid UUID or null."
      );
    }
    watermarkAuditLogId = metrics.watermarkAuditLogId;
  }

  return {
    batchesProcessed: metrics.batchesProcessed ?? 0,
    rowsScanned: metrics.rowsScanned ?? 0,
    rowsAnonymized: metrics.rowsAnonymized ?? 0,
    rowsPurged: metrics.rowsPurged ?? 0,
    poisonRowsSkipped: metrics.poisonRowsSkipped ?? 0,
    watermarkAuditLogId,
  };
}

/**
 * Maps an arbitrary error into a strict, sanitized, secret-free classification code
 * conforming to PostgreSQL CHECK `^[A-Z0-9_.:-]{1,64}$`. Never returns raw error messages,
 * URLs, credentials, or PII.
 */
export function classifyAuditWorkerErrorCode(err: unknown): string {
  if (typeof err === "string" && ERROR_CODE_REGEX.test(err)) {
    return err;
  }

  if (err && typeof err === "object") {
    const record = err as {
      name?: unknown;
      code?: unknown;
      meta?: { code?: unknown };
    };

    const sqlState =
      typeof record.meta?.code === "string"
        ? record.meta.code
        : typeof record.code === "string"
          ? record.code
          : undefined;
    if (sqlState && /^P[0-9]{4}$/.test(sqlState)) {
      return `PRISMA_${sqlState}`;
    }
    if (sqlState && SQL_STATE_REGEX.test(sqlState)) {
      return `SQLSTATE_${sqlState}`;
    }

    if (record.name === "AuditWorkerConfigurationError" || record.name === "DatabaseConfigurationError") {
      return "AUDIT_WORKER_CONFIG_ERROR";
    }
    if (record.name === "AuditWorkerPrivilegeError") {
      return "AUDIT_WORKER_PRIVILEGE_ERROR";
    }
    if (record.name === "AuditWorkerExecutionDisabledError") {
      return "AUDIT_WORKER_EXECUTION_DISABLED";
    }
    if (record.name === "AuditWorkerLedgerValidationError") {
      return "AUDIT_LEDGER_VALIDATION_ERROR";
    }
    if (record.name === "AuditWorkerLedgerTransitionError") {
      return "AUDIT_LEDGER_TRANSITION_ERROR";
    }
    if (record.name === "AuditWorkerLifecycleError") {
      const msg = err instanceof Error ? err.message : "";
      if (/timed out/i.test(msg)) {
        return "AUDIT_WORKER_TIMEOUT";
      }
      if (/abort/i.test(msg)) {
        return "AUDIT_WORKER_ABORTED";
      }
      return "AUDIT_WORKER_LIFECYCLE_ERROR";
    }
  }

  return "AUDIT_WORKER_OPERATION_FAILED";
}

export interface StartAuditRunInput {
  eventType: AuditMaintenanceRunEventType;
  workerInstanceId: string;
  metadata?: AuditMaintenanceMetadata;
  runId?: string;
}

export interface AuditMaintenanceRunHandle {
  readonly id: string;
  readonly runId: string;
  readonly eventType: AuditMaintenanceRunEventType;
  readonly workerInstanceId: string;
  readonly startedAt: Date;
  getLifecycleState: () =>
    | "started"
    | "completing"
    | "completed"
    | "failing"
    | "failed";
  complete: (
    metrics?: AuditMaintenanceRunMetrics,
    metadata?: AuditMaintenanceMetadata
  ) => Promise<AuditMaintenanceRunRecord>;
  fail: (
    errOrCode: unknown,
    metrics?: AuditMaintenanceRunMetrics,
    metadata?: AuditMaintenanceMetadata
  ) => Promise<AuditMaintenanceRunRecord>;
}

type RawRunProcedureRow = {
  id: string;
  run_id: string;
  event_type: string;
  execution_status: string;
  worker_instance_id: string;
  started_at: Date;
  completed_at: Date | null;
  error_code?: string | null;
  operational_metadata: unknown;
};

function mapRawRowToRecord(row: RawRunProcedureRow): AuditMaintenanceRunRecord {
  return {
    id: row.id,
    runId: row.run_id,
    eventType: row.event_type as AuditMaintenanceRunEventType,
    executionStatus: row.execution_status as AuditMaintenanceRunLifecycleState,
    workerInstanceId: row.worker_instance_id,
    startedAt:
      row.started_at instanceof Date ? row.started_at : new Date(row.started_at),
    completedAt:
      row.completed_at === null || row.completed_at === undefined
        ? null
        : row.completed_at instanceof Date
          ? row.completed_at
          : new Date(row.completed_at),
    errorCode: row.error_code ?? null,
    operationalMetadata:
      row.operational_metadata &&
      typeof row.operational_metadata === "object" &&
      !Array.isArray(row.operational_metadata)
        ? (row.operational_metadata as AuditMaintenanceMetadata)
        : {},
  };
}

/**
 * Starts an append-only `audit_maintenance_runs` lifecycle run via `public.start_audit_maintenance_run(...)`
 * using strictly an explicit non-singleton audit Prisma client. Returns a single-transition handle
 * enforcing `started -> completed | failed` with zero duplicate terminal writes.
 */
export async function startTrackedAuditMaintenanceRun(
  client: PrismaClient,
  input: StartAuditRunInput
): Promise<AuditMaintenanceRunHandle> {
  const verifiedClient = assertValidPrismaClient(
    client,
    "auditPrisma",
    "audit maintenance run ledger"
  );
  assertNotDefaultSingleton(
    verifiedClient,
    "auditPrisma",
    "audit maintenance run ledger"
  );

  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AuditWorkerLedgerValidationError(
      "AUDIT LEDGER VALIDATION ERROR: startTrackedAuditMaintenanceRun requires an options object."
    );
  }
  assertNoArbitraryActorAttribution(input);

  const eventType = validateAuditMaintenanceEventType(input.eventType);
  if (
    typeof input.workerInstanceId !== "string" ||
    !AUDIT_WORKER_INSTANCE_ID_REGEX.test(input.workerInstanceId)
  ) {
    throw new AuditWorkerLedgerValidationError(
      "AUDIT LEDGER VALIDATION ERROR: workerInstanceId must match ^[A-Za-z0-9._:-]{1,128}$."
    );
  }

  let validatedRunId: string | null = null;
  if (input.runId !== undefined) {
    if (typeof input.runId !== "string" || !UUID_REGEX.test(input.runId)) {
      throw new AuditWorkerLedgerValidationError(
        "AUDIT LEDGER VALIDATION ERROR: runId must be a valid UUID."
      );
    }
    validatedRunId = input.runId;
  }

  const startMeta = validateAuditMaintenanceMetadata(input.metadata);
  const rows = await verifiedClient.$queryRaw<Array<RawRunProcedureRow>>`
    SELECT
      id::text AS id,
      run_id::text AS run_id,
      event_type,
      execution_status,
      worker_instance_id,
      started_at,
      completed_at,
      operational_metadata
    FROM public.start_audit_maintenance_run(
      ${eventType}::varchar,
      ${input.workerInstanceId}::varchar,
      ${JSON.stringify(startMeta)}::jsonb,
      ${validatedRunId}::uuid
    )
  `;

  if (!rows || rows.length !== 1) {
    throw new AuditWorkerLedgerTransitionError(
      "AUDIT LEDGER ERROR: start_audit_maintenance_run returned no lifecycle record."
    );
  }

  const startedRecord = mapRawRowToRecord(rows[0]);
  let localState:
    | "started"
    | "completing"
    | "completed"
    | "failing"
    | "failed" = "started";
  let terminalPromise: Promise<AuditMaintenanceRunRecord> | null = null;

  const complete = async (
    metrics: AuditMaintenanceRunMetrics = {},
    metadata?: AuditMaintenanceMetadata
  ): Promise<AuditMaintenanceRunRecord> => {
    if (terminalPromise !== null || localState !== "started") {
      throw new AuditWorkerLedgerTransitionError(
        `AUDIT LEDGER TRANSITION ERROR: Run '${startedRecord.runId}' has already started terminal transition (${localState}).`
      );
    }

    assertNoArbitraryActorAttribution(metrics);
    const cleanMetrics = normalizeAndValidateMetrics(metrics);
    const cleanMeta = validateAuditMaintenanceMetadata(metadata);

    localState = "completing";
    const opPromise = (async () => {
      try {
        const resultRows = await verifiedClient.$queryRaw<Array<RawRunProcedureRow>>`
          SELECT
            id::text AS id,
            run_id::text AS run_id,
            event_type,
            execution_status,
            worker_instance_id,
            started_at,
            completed_at,
            operational_metadata
          FROM public.complete_audit_maintenance_run(
            ${startedRecord.runId}::uuid,
            ${cleanMetrics.batchesProcessed}::integer,
            ${cleanMetrics.rowsScanned}::integer,
            ${cleanMetrics.rowsAnonymized}::integer,
            ${cleanMetrics.rowsPurged}::integer,
            ${cleanMetrics.poisonRowsSkipped}::integer,
            ${cleanMetrics.watermarkAuditLogId}::uuid,
            ${JSON.stringify(cleanMeta)}::jsonb
          )
        `;

        if (!resultRows || resultRows.length !== 1) {
          throw new AuditWorkerLedgerTransitionError(
            "AUDIT LEDGER ERROR: complete_audit_maintenance_run returned no record."
          );
        }

        localState = "completed";
        return mapRawRowToRecord(resultRows[0]);
      } catch (err) {
        localState = "failed";
        throw new AuditWorkerLedgerTransitionError(
          `AUDIT LEDGER TRANSITION ERROR: Failed to record completion for run '${startedRecord.runId}': ${
            err instanceof Error ? sanitizeUrlSecrets(err.message) : sanitizeUrlSecrets(String(err))
          }`
        );
      }
    })();

    terminalPromise = opPromise;
    return opPromise;
  };

  const fail = async (
    errOrCode: unknown,
    metrics: AuditMaintenanceRunMetrics = {},
    metadata?: AuditMaintenanceMetadata
  ): Promise<AuditMaintenanceRunRecord> => {
    if (terminalPromise !== null || localState !== "started") {
      throw new AuditWorkerLedgerTransitionError(
        `AUDIT LEDGER TRANSITION ERROR: Run '${startedRecord.runId}' has already started terminal transition (${localState}).`
      );
    }

    assertNoArbitraryActorAttribution(metrics);
    const cleanMetrics = normalizeAndValidateMetrics(metrics);
    const cleanMeta = validateAuditMaintenanceMetadata(metadata);
    const safeErrorCode = classifyAuditWorkerErrorCode(errOrCode);

    localState = "failing";
    const opPromise = (async () => {
      try {
        const resultRows = await verifiedClient.$queryRaw<Array<RawRunProcedureRow>>`
          SELECT
            id::text AS id,
            run_id::text AS run_id,
            event_type,
            execution_status,
            worker_instance_id,
            started_at,
            completed_at,
            error_code,
            operational_metadata
          FROM public.fail_audit_maintenance_run(
            ${startedRecord.runId}::uuid,
            ${safeErrorCode}::varchar,
            ${cleanMetrics.batchesProcessed}::integer,
            ${cleanMetrics.rowsScanned}::integer,
            ${cleanMetrics.rowsAnonymized}::integer,
            ${cleanMetrics.rowsPurged}::integer,
            ${cleanMetrics.poisonRowsSkipped}::integer,
            ${cleanMetrics.watermarkAuditLogId}::uuid,
            ${JSON.stringify(cleanMeta)}::jsonb
          )
        `;

        if (!resultRows || resultRows.length !== 1) {
          throw new AuditWorkerLedgerTransitionError(
            "AUDIT LEDGER ERROR: fail_audit_maintenance_run returned no record."
          );
        }

        localState = "failed";
        return mapRawRowToRecord(resultRows[0]);
      } catch (err) {
        localState = "failed";
        throw new AuditWorkerLedgerTransitionError(
          `AUDIT LEDGER TRANSITION ERROR: Failed to record failure for run '${startedRecord.runId}': ${
            err instanceof Error ? sanitizeUrlSecrets(err.message) : sanitizeUrlSecrets(String(err))
          }`
        );
      }
    })();

    terminalPromise = opPromise;
    return opPromise;
  };

  return {
    id: startedRecord.id,
    runId: startedRecord.runId,
    eventType: startedRecord.eventType,
    workerInstanceId: startedRecord.workerInstanceId,
    startedAt: startedRecord.startedAt,
    getLifecycleState: () => localState,
    complete,
    fail,
  };
}

export interface ExecuteLedgerOperationParams {
  client: PrismaClient;
  eventType: AuditMaintenanceRunEventType;
  workerInstanceId: string;
  startMetadata?: AuditMaintenanceMetadata;
  completionMetadata?: AuditMaintenanceMetadata;
  failureMetadata?: AuditMaintenanceMetadata;
  allowMaintenanceExecution?: boolean;
  log?: LifecycleLogSink;
  onStartRun?: (runHandle: AuditMaintenanceRunHandle) => void;
}

export interface ExecuteLedgerOperationOutcome<T = void> {
  runId: string;
  startedAt: Date;
  terminalRecord: AuditMaintenanceRunRecord;
  result: T;
}

/**
 * Executes a permitted operation wrapped in append-only `started -> completed | failed` ledger recording:
 * - Preserves original operational error intact if recording `fail_audit_maintenance_run(...)` fails.
 * - Avoids duplicate terminal transitions via `AuditMaintenanceRunHandle` state lock.
 */
export async function executeLedgerRecordedOperation<T = void>(
  params: ExecuteLedgerOperationParams,
  workFn?: (ctx: { runId: string; startedAt: Date }) => Promise<T> | T
): Promise<ExecuteLedgerOperationOutcome<T>> {
  if (!params.allowMaintenanceExecution) {
    assertPermittedLedgerOnlyEventType(params.eventType);
  } else {
    validateAuditMaintenanceEventType(params.eventType);
  }

  // Eagerly validate terminal metadata shapes before creating a `started` DB row
  // so invalid terminal metadata cannot leave a dangling `started` record.
  const completionMetadata = validateAuditMaintenanceMetadata(params.completionMetadata);
  const failureMetadata = validateAuditMaintenanceMetadata(params.failureMetadata);

  const runHandle = await startTrackedAuditMaintenanceRun(params.client, {
    eventType: params.eventType,
    workerInstanceId: params.workerInstanceId,
    metadata: params.startMetadata,
  });

  if (params.onStartRun) {
    try {
      params.onStartRun(runHandle);
    } catch {
      // Observer hook failures must not skip terminal recording
    }
  }

  let workResult: T;
  try {
    workResult = workFn
      ? await workFn({ runId: runHandle.runId, startedAt: runHandle.startedAt })
      : (undefined as T);
  } catch (operationalErr) {
    if (runHandle.getLifecycleState() === "started") {
      try {
        await runHandle.fail(operationalErr, {}, failureMetadata);
      } catch (ledgerErr) {
        safeLifecycleLog({
          log: params.log,
          level: "error",
          phase: "runLedger",
          fallbackEvent: "audit_worker_logger_failure",
          message:
            "Failed to record run failure in audit_maintenance_runs; preserving primary operational error",
          primaryError: operationalErr,
          componentError: ledgerErr,
          metadata: () => ({
            workerInstanceId: params.workerInstanceId,
            runId: runHandle.runId,
            err: sanitizeErrorForLog(ledgerErr),
          }),
        });
      }
    }
    throw operationalErr;
  }

  const terminalRecord = await runHandle.complete({}, completionMetadata);
  return {
    runId: runHandle.runId,
    startedAt: runHandle.startedAt,
    terminalRecord,
    result: workResult,
  };
}
