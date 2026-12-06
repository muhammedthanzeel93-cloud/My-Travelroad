/**
 * My Travelroad — Audit Maintenance Worker Configuration Validation (TASK 02-B3-D1)
 *
 * Fail-closed validation for standalone worker startup:
 * - Enforces explicit opt-in (`AUDIT_WORKER_ENABLED="true"`).
 * - Enforces foundation-only execution safety (`AUDIT_WORKER_EXECUTION_MODE="disabled"` default;
 *   rejects non-disabled maintenance modes until subsequent execution tasks).
 * - Validates dedicated `DATABASE_AUDIT_URL` via shared `assertAuditWorkerPostgresConfigured()`
 *   without ever falling back to `DATABASE_URL`, `DATABASE_AUTH_URL`, `DATABASE_ADMIN_URL`,
 *   or `DIRECT_URL`, and never invents production retention or purge grace policies.
 * - Enforces integer batch-size and timeout bounds while scrubbing secrets from every error/summary.
 */

import { parseAuditTelemetryRetentionDays } from "../../config/env";
import { sanitizeUrlSecrets } from "../../config/logger";
import { assertAuditWorkerPostgresConfigured, DatabaseConfigurationError } from "../../lib/db";

export const AUDIT_WORKER_EXECUTION_MODES = ["disabled"] as const;
export type AuditWorkerExecutionMode = (typeof AUDIT_WORKER_EXECUTION_MODES)[number];

export const MIN_AUDIT_WORKER_BATCH_SIZE = 1;
export const DEFAULT_AUDIT_WORKER_BATCH_SIZE = 500;
export const MAX_AUDIT_WORKER_BATCH_SIZE = 1000;

export const MIN_AUDIT_WORKER_CONNECT_TIMEOUT_MS = 100;
export const DEFAULT_AUDIT_WORKER_CONNECT_TIMEOUT_MS = 5000;
export const MAX_AUDIT_WORKER_CONNECT_TIMEOUT_MS = 30_000;

export const MIN_AUDIT_WORKER_STATEMENT_TIMEOUT_MS = 100;
export const DEFAULT_AUDIT_WORKER_STATEMENT_TIMEOUT_MS = 5000;
export const MAX_AUDIT_WORKER_STATEMENT_TIMEOUT_MS = 30_000;

export const MIN_AUDIT_WORKER_LOCK_TIMEOUT_MS = 50;
export const DEFAULT_AUDIT_WORKER_LOCK_TIMEOUT_MS = 1000;
export const MAX_AUDIT_WORKER_LOCK_TIMEOUT_MS = 10_000;

export const MIN_AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS = 100;
export const DEFAULT_AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS = 3000;
export const MAX_AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS = 30_000;

export const MIN_AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS = 500;
export const DEFAULT_AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS = 10_000;
export const MAX_AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS = 60_000;

export const AUDIT_WORKER_INSTANCE_ID_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;

export class AuditWorkerConfigurationError extends DatabaseConfigurationError {
  constructor(message: string) {
    super(sanitizeUrlSecrets(message));
    this.name = "AuditWorkerConfigurationError";
  }
}

export interface AuditWorkerConfigOverrides {
  workerInstanceId?: string;
  batchSize?: number;
  connectTimeoutMs?: number;
  statementTimeoutMs?: number;
  lockTimeoutMs?: number;
  dbDisconnectTimeoutMs?: number;
  shutdownTimeoutMs?: number;
}

export interface ValidatedAuditWorkerConfig {
  nodeEnv: string;
  enabled: true;
  executionMode: AuditWorkerExecutionMode;
  foundationOnly: true;
  expectedAuditRole: string;
  rolePrefix: string;
  workerInstanceId: string;
  batchSize: number;
  connectTimeoutMs: number;
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  dbDisconnectTimeoutMs: number;
  shutdownTimeoutMs: number;
  telemetryRetentionDays: number;
}

export interface SafeAuditWorkerConfigSummary {
  nodeEnv: string;
  enabled: boolean;
  executionMode: AuditWorkerExecutionMode;
  foundationOnly: true;
  expectedAuditRole: string;
  workerInstanceId: string;
  batchSize: number;
  connectTimeoutMs: number;
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  dbDisconnectTimeoutMs: number;
  shutdownTimeoutMs: number;
  telemetryRetentionDays: number;
}

function parseStrictBooleanSetting(
  raw: unknown,
  fieldName: string,
  defaultValue: boolean
): { value: boolean; issue?: string } {
  if (raw === undefined) {
    return { value: defaultValue };
  }
  if (typeof raw === "boolean") {
    return { value: raw };
  }
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "") {
      return { value: defaultValue };
    }
    if (normalized === "true") {
      return { value: true };
    }
    if (normalized === "false") {
      return { value: false };
    }
  }
  return {
    value: defaultValue,
    issue: `${fieldName} must be 'true' or 'false'.`,
  };
}

function parseStrictBoundedInteger(
  raw: unknown,
  fieldName: string,
  min: number,
  max: number,
  defaultValue: number
): { value: number; issue?: string } {
  const rangeMessage = `${fieldName} must be an integer between ${min} and ${max}.`;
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
      return { value: defaultValue, issue: rangeMessage };
    }
    parsed = Number.parseInt(trimmed, 10);
  } else if (typeof raw === "number") {
    parsed = raw;
  } else {
    return { value: defaultValue, issue: rangeMessage };
  }

  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return { value: defaultValue, issue: rangeMessage };
  }

  return { value: parsed };
}

function parseExecutionMode(raw: unknown): {
  value: AuditWorkerExecutionMode;
  issue?: string;
} {
  if (raw === undefined) {
    return { value: "disabled" };
  }
  if (typeof raw !== "string") {
    return {
      value: "disabled",
      issue:
        "AUDIT_WORKER_EXECUTION_MODE must be 'disabled' (maintenance execution is disabled in foundation-only mode).",
    };
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "" || normalized === "disabled") {
    return { value: "disabled" };
  }
  return {
    value: "disabled",
    issue:
      "AUDIT_WORKER_EXECUTION_MODE cannot enable maintenance operations in foundation-only mode (must be omitted or 'disabled').",
  };
}

function resolveWorkerInstanceId(
  overrideValue: unknown,
  envValue: unknown
): { value: string; issue?: string } {
  const candidate = overrideValue !== undefined ? overrideValue : envValue;
  if (candidate === undefined) {
    return { value: `audit-worker-${process.pid}` };
  }
  if (typeof candidate !== "string") {
    return {
      value: `audit-worker-${process.pid}`,
      issue:
        "AUDIT_WORKER_INSTANCE_ID must match ^[A-Za-z0-9._:-]{1,128}$ (non-empty bounded identifier).",
    };
  }
  const trimmed = candidate.trim();
  if (!AUDIT_WORKER_INSTANCE_ID_REGEX.test(trimmed)) {
    return {
      value: `audit-worker-${process.pid}`,
      issue:
        "AUDIT_WORKER_INSTANCE_ID must match ^[A-Za-z0-9._:-]{1,128}$ (non-empty bounded identifier).",
    };
  }
  return { value: trimmed };
}

/**
 * Validates all Audit Maintenance Worker settings and dedicated `DATABASE_AUDIT_URL`
 * without ever exposing credentials, URLs, or falling back to unrelated database URLs.
 */
export function validateAuditWorkerConfig(
  sourceEnv: Record<string, string | undefined> = process.env,
  overrides: AuditWorkerConfigOverrides = {}
): ValidatedAuditWorkerConfig {
  const issues: string[] = [];

  const rawNodeEnv = (sourceEnv.NODE_ENV ?? "development").trim() || "development";
  if (!["development", "test", "production"].includes(rawNodeEnv)) {
    issues.push("NODE_ENV must be one of 'development', 'test', or 'production'.");
  }

  const enabledParsed = parseStrictBooleanSetting(
    sourceEnv.AUDIT_WORKER_ENABLED,
    "AUDIT_WORKER_ENABLED",
    false
  );
  if (enabledParsed.issue) {
    issues.push(enabledParsed.issue);
  } else if (!enabledParsed.value) {
    issues.push(
      "Audit maintenance worker is disabled (AUDIT_WORKER_ENABLED must be explicitly set to 'true' to start in foundation-only mode)."
    );
  }

  const executionModeParsed = parseExecutionMode(sourceEnv.AUDIT_WORKER_EXECUTION_MODE);
  if (executionModeParsed.issue) {
    issues.push(executionModeParsed.issue);
  }

  const instanceIdParsed = resolveWorkerInstanceId(
    overrides.workerInstanceId,
    sourceEnv.AUDIT_WORKER_INSTANCE_ID
  );
  if (instanceIdParsed.issue) {
    issues.push(instanceIdParsed.issue);
  }

  const batchSizeParsed = parseStrictBoundedInteger(
    overrides.batchSize ?? sourceEnv.AUDIT_WORKER_BATCH_SIZE,
    "AUDIT_WORKER_BATCH_SIZE",
    MIN_AUDIT_WORKER_BATCH_SIZE,
    MAX_AUDIT_WORKER_BATCH_SIZE,
    DEFAULT_AUDIT_WORKER_BATCH_SIZE
  );
  if (batchSizeParsed.issue) {
    issues.push(batchSizeParsed.issue);
  }

  const connectTimeoutParsed = parseStrictBoundedInteger(
    overrides.connectTimeoutMs ?? sourceEnv.AUDIT_WORKER_CONNECT_TIMEOUT_MS,
    "AUDIT_WORKER_CONNECT_TIMEOUT_MS",
    MIN_AUDIT_WORKER_CONNECT_TIMEOUT_MS,
    MAX_AUDIT_WORKER_CONNECT_TIMEOUT_MS,
    DEFAULT_AUDIT_WORKER_CONNECT_TIMEOUT_MS
  );
  if (connectTimeoutParsed.issue) {
    issues.push(connectTimeoutParsed.issue);
  }

  const statementTimeoutParsed = parseStrictBoundedInteger(
    overrides.statementTimeoutMs ?? sourceEnv.AUDIT_WORKER_STATEMENT_TIMEOUT_MS,
    "AUDIT_WORKER_STATEMENT_TIMEOUT_MS",
    MIN_AUDIT_WORKER_STATEMENT_TIMEOUT_MS,
    MAX_AUDIT_WORKER_STATEMENT_TIMEOUT_MS,
    DEFAULT_AUDIT_WORKER_STATEMENT_TIMEOUT_MS
  );
  if (statementTimeoutParsed.issue) {
    issues.push(statementTimeoutParsed.issue);
  }

  const lockTimeoutParsed = parseStrictBoundedInteger(
    overrides.lockTimeoutMs ?? sourceEnv.AUDIT_WORKER_LOCK_TIMEOUT_MS,
    "AUDIT_WORKER_LOCK_TIMEOUT_MS",
    MIN_AUDIT_WORKER_LOCK_TIMEOUT_MS,
    MAX_AUDIT_WORKER_LOCK_TIMEOUT_MS,
    DEFAULT_AUDIT_WORKER_LOCK_TIMEOUT_MS
  );
  if (lockTimeoutParsed.issue) {
    issues.push(lockTimeoutParsed.issue);
  }

  const dbDisconnectTimeoutParsed = parseStrictBoundedInteger(
    overrides.dbDisconnectTimeoutMs ?? sourceEnv.AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS,
    "AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS",
    MIN_AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS,
    MAX_AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS,
    DEFAULT_AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS
  );
  if (dbDisconnectTimeoutParsed.issue) {
    issues.push(dbDisconnectTimeoutParsed.issue);
  }

  const shutdownTimeoutParsed = parseStrictBoundedInteger(
    overrides.shutdownTimeoutMs ?? sourceEnv.AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS,
    "AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS",
    MIN_AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS,
    MAX_AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS,
    DEFAULT_AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS
  );
  if (shutdownTimeoutParsed.issue) {
    issues.push(shutdownTimeoutParsed.issue);
  }

  if (
    !shutdownTimeoutParsed.issue &&
    !dbDisconnectTimeoutParsed.issue &&
    shutdownTimeoutParsed.value < dbDisconnectTimeoutParsed.value
  ) {
    issues.push(
      `AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS (${shutdownTimeoutParsed.value}) must be greater than or equal to AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS (${dbDisconnectTimeoutParsed.value}).`
    );
  }

  const retentionParsed = parseAuditTelemetryRetentionDays(
    sourceEnv.AUDIT_TELEMETRY_RETENTION_DAYS
  );
  if (retentionParsed.issue) {
    issues.push(retentionParsed.issue);
  }

  let expectedAuditRole = "audit_maintenance_login";
  let rolePrefix = "";
  try {
    const resolvedRoles = assertAuditWorkerPostgresConfigured(sourceEnv);
    expectedAuditRole = resolvedRoles.roles.audit;
    rolePrefix = resolvedRoles.prefix;
  } catch (dbConfigErr) {
    const msg =
      dbConfigErr instanceof Error ? dbConfigErr.message : String(dbConfigErr);
    issues.push(sanitizeUrlSecrets(msg));
  }

  if (issues.length > 0) {
    throw new AuditWorkerConfigurationError(
      `AUDIT WORKER CONFIGURATION ERROR: ${issues.join(" ")}`
    );
  }

  return {
    nodeEnv: rawNodeEnv,
    enabled: true,
    executionMode: executionModeParsed.value,
    foundationOnly: true,
    expectedAuditRole,
    rolePrefix,
    workerInstanceId: instanceIdParsed.value,
    batchSize: batchSizeParsed.value,
    connectTimeoutMs: connectTimeoutParsed.value,
    statementTimeoutMs: statementTimeoutParsed.value,
    lockTimeoutMs: lockTimeoutParsed.value,
    dbDisconnectTimeoutMs: dbDisconnectTimeoutParsed.value,
    shutdownTimeoutMs: shutdownTimeoutParsed.value,
    telemetryRetentionDays: retentionParsed.value,
  };
}

/**
 * Returns a strict credential-free configuration summary suitable for structured logs and telemetry.
 */
export function toSafeAuditWorkerConfigSummary(
  config: ValidatedAuditWorkerConfig
): SafeAuditWorkerConfigSummary {
  return {
    nodeEnv: config.nodeEnv,
    enabled: config.enabled,
    executionMode: config.executionMode,
    foundationOnly: config.foundationOnly,
    expectedAuditRole: config.expectedAuditRole,
    workerInstanceId: config.workerInstanceId,
    batchSize: config.batchSize,
    connectTimeoutMs: config.connectTimeoutMs,
    statementTimeoutMs: config.statementTimeoutMs,
    lockTimeoutMs: config.lockTimeoutMs,
    dbDisconnectTimeoutMs: config.dbDisconnectTimeoutMs,
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    telemetryRetentionDays: config.telemetryRetentionDays,
  };
}
