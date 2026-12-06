/**
 * My Travelroad — Fault-Isolated Structured Lifecycle Logging
 * Shared across HTTP server bootstrap and standalone worker lifecycles (`E4-R1-R1`).
 * Isolates logger exceptions (including throwing getters / revoked Proxies) and emits
 * credential-scrubbed JSON lines directly to stderr without recursive logger calls.
 */

import {
  extractSafeErrorMessage,
  logger,
  sanitizeErrorForLog,
  sanitizeUrlSecrets,
} from "../config/logger";

export type LifecycleLogSink = Partial<Pick<typeof logger, "info" | "error" | "fatal">>;

export interface SafeLifecycleLogParams {
  log?: LifecycleLogSink;
  level: "info" | "error" | "fatal";
  phase: string;
  message: string;
  fallbackEvent?: string;
  component?: string;
  metadata?: () => Record<string, unknown>;
  primaryError?: unknown;
  componentError?: unknown;
  extra?: Record<string, unknown>;
}

const DEFAULT_FALLBACK_EVENT = "startup_rollback_logger_failure";

export function buildFallbackErrorSummary(err: unknown): {
  name?: string;
  message: string;
  code?: string | number;
} {
  try {
    const sanitized = sanitizeErrorForLog(err);
    const summary: { name?: string; message: string; code?: string | number } = {
      message:
        sanitized && typeof sanitized.message === "string"
          ? sanitizeUrlSecrets(sanitized.message)
          : extractSafeErrorMessage(err),
    };
    if (
      sanitized &&
      typeof sanitized.name === "string" &&
      sanitized.name.length > 0
    ) {
      summary.name = sanitizeUrlSecrets(sanitized.name);
    }
    if (
      sanitized &&
      (typeof sanitized.code === "string" || typeof sanitized.code === "number")
    ) {
      summary.code =
        typeof sanitized.code === "string"
          ? sanitizeUrlSecrets(sanitized.code)
          : sanitized.code;
    }
    return summary;
  } catch {
    return {
      name: "UnreadableError",
      message: "[Unreadable error message]",
    };
  }
}

export function serializeFallbackLine(
  record: Record<string, unknown>,
  fallbackEvent: string = DEFAULT_FALLBACK_EVENT
): string {
  try {
    return sanitizeUrlSecrets(JSON.stringify(record));
  } catch {
    try {
      const level = typeof record.level === "string" ? record.level : "error";
      const phase = typeof record.phase === "string" ? record.phase : "lifecycle";
      const message =
        typeof record.message === "string"
          ? sanitizeUrlSecrets(record.message)
          : "Lifecycle logging fallback";
      return sanitizeUrlSecrets(
        `{"level":"${level}","event":"${fallbackEvent}","phase":"${phase}","message":"${message.replace(/"/g, "'")}"}`
      );
    } catch {
      return `{"level":"error","event":"${fallbackEvent}","message":"Lifecycle logging fallback"}`;
    }
  }
}

export function writeSafeFallbackStderr(
  record: Record<string, unknown>,
  fallbackEvent: string = DEFAULT_FALLBACK_EVENT
): void {
  try {
    if (typeof process.stderr?.write !== "function") {
      return;
    }
    const safeLine = serializeFallbackLine(record, fallbackEvent);
    process.stderr.write(`${safeLine}\n`);
  } catch {
    // Never allow fallback stream errors to interrupt rollback or mask primary errors
  }
}

function emitLifecycleLogRecord(
  targetLogger: LifecycleLogSink | typeof logger,
  level: "info" | "error" | "fatal",
  payload: Record<string, unknown> | undefined,
  message: string
): void {
  if (level === "fatal") {
    const fatalFn = targetLogger.fatal;
    if (typeof fatalFn !== "function") {
      throw new TypeError("Configured logger does not implement fatal()");
    }
    if (payload !== undefined) {
      fatalFn.call(targetLogger, payload, message);
    } else {
      fatalFn.call(targetLogger, message);
    }
    return;
  }

  if (level === "error") {
    const errorFn = targetLogger.error;
    if (typeof errorFn !== "function") {
      throw new TypeError("Configured logger does not implement error()");
    }
    if (payload !== undefined) {
      errorFn.call(targetLogger, payload, message);
    } else {
      errorFn.call(targetLogger, message);
    }
    return;
  }

  const infoFn = targetLogger.info;
  if (typeof infoFn !== "function") {
    throw new TypeError("Configured logger does not implement info()");
  }
  if (payload !== undefined) {
    infoFn.call(targetLogger, payload, message);
  } else {
    infoFn.call(targetLogger, message);
  }
}

/**
 * Invokes structured lifecycle logging inside exception isolation and falls back
 * directly to secret-scrubbed stderr output without recursively calling any logger.
 */
export function safeLifecycleLog(params: SafeLifecycleLogParams): void {
  const fallbackEvent = params.fallbackEvent ?? DEFAULT_FALLBACK_EVENT;
  try {
    const customHasMethod =
      params.log !== undefined && typeof params.log[params.level] === "function";
    const targetLogger = customHasMethod ? params.log! : logger;
    const payload = params.metadata ? params.metadata() : undefined;
    emitLifecycleLogRecord(targetLogger, params.level, payload, params.message);
  } catch (logErr) {
    try {
      const fallbackRecord: Record<string, unknown> = {
        timestamp: new Date().toISOString(),
        level: params.level,
        event: fallbackEvent,
        phase: params.phase,
        message: sanitizeUrlSecrets(params.message),
        loggerError: buildFallbackErrorSummary(logErr),
      };
      if (params.component) {
        fallbackRecord.component = params.component;
      }
      if (params.componentError !== undefined) {
        fallbackRecord.componentError = buildFallbackErrorSummary(params.componentError);
      }
      if (params.primaryError !== undefined) {
        fallbackRecord.primaryError = buildFallbackErrorSummary(params.primaryError);
      }
      if (params.extra) {
        Object.assign(fallbackRecord, params.extra);
      }
      writeSafeFallbackStderr(fallbackRecord, fallbackEvent);
    } catch {
      try {
        if (typeof process.stderr?.write === "function") {
          process.stderr.write(
            `{"level":"error","event":"${fallbackEvent}","message":"Fallback error formatting failed"}\n`
          );
        }
      } catch {
        // Ignore secondary fallback stderr failure
      }
    }
  }
}
