/**
 * My Travelroad — Structured Application Logger
 * Built on Pino with sensitive credential, token, and header redaction.
 */

import pino from "pino";
import { env } from "./env";

export const logger = pino({
  level: env.NODE_ENV === "test" ? "silent" : env.LOG_LEVEL,
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.cookie",
      "res.headers['set-cookie']",
      "headers.authorization",
      "headers.cookie",
      "password",
      "*.password",
      "token",
      "*.token",
      "refreshToken",
      "*.refreshToken",
      "accessToken",
      "*.accessToken",
      "secret",
      "*.secret",
      "credentials",
      "*.credentials",
      "databaseUrl",
      "*.databaseUrl",
      "authUrl",
      "*.authUrl",
      "adminUrl",
      "*.adminUrl",
      "auditUrl",
      "*.auditUrl",
      "databaseAuthUrl",
      "*.databaseAuthUrl",
      "databaseAdminUrl",
      "*.databaseAdminUrl",
      "databaseAuditUrl",
      "*.databaseAuditUrl",
      "directUrl",
      "*.directUrl",
      "connectionString",
      "*.connectionString",
      "redisUrl",
      "*.redisUrl",
    ],
    censor: "[REDACTED]",
  },
  formatters: {
    level(label) {
      return { level: label };
    },
  },
  timestamp: pino.stdTimeFunctions.isoTime,
});

/**
 * Strips embedded credentials in PostgreSQL/Redis/HTTP connection URLs, Bearer tokens,
 * raw JWTs, and secret key-value fields before logging.
 */
export function sanitizeUrlSecrets(value: string): string {
  return value
    .replace(/((?:postgres(?:ql)?|rediss?):\/\/)[^\s"'`]+@/gi, "$1[REDACTED]@")
    .replace(/(https?:\/\/)[^\s"'`/@:]+:[^\s"'`/@]+@/gi, "$1[REDACTED]@")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]")
    .replace(
      /\b((?:[A-Z0-9_]*_)?(?:password|pass|pwd|secret|secret_key|api_key|apikey|access_token|refresh_token|token|credentials)(?:["'])?)\s*([:=])\s*(["']?)([^&\s;"',}\]]+)\3/gi,
      (_match, key, sep, quote) => `${key}${sep}${quote}[REDACTED]${quote}`
    );
}

/**
 * Safely extracts and scrubs an error message without allowing throwing getters
 * or non-coercible error values to interrupt rollback or fallback reporting.
 */
export function extractSafeErrorMessage(err: unknown): string {
  try {
    const raw = err instanceof Error ? err.message : String(err);
    return sanitizeUrlSecrets(typeof raw === "string" ? raw : String(raw));
  } catch {
    return "[Unreadable error message]";
  }
}

/**
 * Extracts a safe, credential-free error summary for structured logging.
 */
export function sanitizeErrorForLog(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    let safeName = "Error";
    try {
      safeName = sanitizeUrlSecrets(
        typeof err.name === "string" ? err.name : String(err.name)
      );
    } catch {
      safeName = "Error";
    }

    const record: Record<string, unknown> = {
      name: safeName,
      message: extractSafeErrorMessage(err),
    };

    try {
      const maybeCode = (err as { code?: unknown }).code;
      if (typeof maybeCode === "string" || typeof maybeCode === "number") {
        record.code =
          typeof maybeCode === "string" ? sanitizeUrlSecrets(maybeCode) : maybeCode;
      }
    } catch {
      // Ignore unreadable error.code getters during fault containment
    }

    try {
      if (
        env.NODE_ENV !== "production" &&
        typeof err.stack === "string" &&
        err.stack.length > 0
      ) {
        record.stack = sanitizeUrlSecrets(err.stack);
      }
    } catch {
      // Ignore unreadable error.stack getters during fault containment
    }

    return record;
  }

  return {
    message: extractSafeErrorMessage(err),
  };
}
