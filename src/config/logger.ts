/**
 * My Travelroad — Structured Application Logger
 * Built on Pino with sensitive credential, token, and header redaction.
 */

import pino from "pino";
import { env } from "./env";

export const LOG_REDACT_PATHS: string[] = [
  "req.headers.authorization",
  "req.headers.cookie",
  "res.headers['set-cookie']",
  "headers.authorization",
  "headers.cookie",
  "password",
  "*.password",
  "passwordHash",
  "*.passwordHash",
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
  "DATABASE_URL",
  "*.DATABASE_URL",
  "DATABASE_AUTH_URL",
  "*.DATABASE_AUTH_URL",
  "DATABASE_ADMIN_URL",
  "*.DATABASE_ADMIN_URL",
  "DATABASE_AUDIT_URL",
  "*.DATABASE_AUDIT_URL",
  "DIRECT_URL",
  "*.DIRECT_URL",
  "REDIS_URL",
  "*.REDIS_URL",
];

export const logger = pino({
  level: env.NODE_ENV === "test" ? "silent" : env.LOG_LEVEL,
  redact: {
    paths: LOG_REDACT_PATHS,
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
 * Strips embedded credentials in PostgreSQL/Redis/HTTP(S) connection URLs,
 * Bearer tokens, raw JWTs, and secret key-value fields before logging.
 */
export function sanitizeUrlSecrets(value: string): string {
  try {
    const input = typeof value === "string" ? value : String(value);
    return input
      .replace(/((?:postgres(?:ql)?|rediss?):\/\/)[^\s"'`]+@/gi, "$1[REDACTED]@")
      .replace(/(https?:\/\/)[^\s"'`/?#<>()[\]{}]+@/gi, "$1[REDACTED]@")
      .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]")
      .replace(
        /\b((?:[A-Z0-9_]*_)?(?:password|pass|pwd|secret|secret_key|api_key|apikey|access_token|refresh_token|token|credentials)(?:["'])?)\s*([:=])\s*(["']?)([^&\s;"',}\]]+)\3/gi,
        (_match, key, sep, quote) => `${key}${sep}${quote}[REDACTED]${quote}`
      );
  } catch {
    return "[Unreadable log string]";
  }
}

function isErrorInstance(err: unknown): boolean {
  try {
    return err instanceof Error;
  } catch {
    return false;
  }
}

/**
 * Safely extracts and scrubs an error message without allowing revoked Proxies,
 * throwing getters, or non-coercible values to interrupt rollback or fallback reporting.
 */
export function extractSafeErrorMessage(err: unknown): string {
  try {
    const raw = isErrorInstance(err) ? (err as Error).message : String(err);
    return sanitizeUrlSecrets(typeof raw === "string" ? raw : String(raw));
  } catch {
    return "[Unreadable error message]";
  }
}

/**
 * Extracts a safe, credential-free error summary for structured logging without throwing
 * even on revoked Proxies or hostile objects.
 */
export function sanitizeErrorForLog(err: unknown): Record<string, unknown> {
  try {
    if (isErrorInstance(err)) {
      const errObj = err as Error;
      let safeName = "Error";
      try {
        safeName = sanitizeUrlSecrets(
          typeof errObj.name === "string" ? errObj.name : String(errObj.name)
        );
      } catch {
        safeName = "Error";
      }

      const record: Record<string, unknown> = {
        name: safeName,
        message: extractSafeErrorMessage(errObj),
      };

      try {
        const maybeCode = (errObj as { code?: unknown }).code;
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
          typeof errObj.stack === "string" &&
          errObj.stack.length > 0
        ) {
          record.stack = sanitizeUrlSecrets(errObj.stack);
        }
      } catch {
        // Ignore unreadable error.stack getters during fault containment
      }

      return record;
    }

    return {
      message: extractSafeErrorMessage(err),
    };
  } catch {
    return {
      name: "UnreadableError",
      message: "[Unreadable error message]",
    };
  }
}
