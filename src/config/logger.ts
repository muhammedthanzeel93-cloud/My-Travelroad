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
 * Strips embedded credentials in PostgreSQL or Redis connection URLs before logging.
 */
export function sanitizeUrlSecrets(value: string): string {
  return value
    .replace(/((?:postgres(?:ql)?|rediss?):\/\/)[^\s"'`]+@/gi, "$1[REDACTED]@")
    .replace(/(password|secret|token)=([^&\s;]+)/gi, "$1=[REDACTED]");
}

/**
 * Extracts a safe, credential-free error summary for structured logging.
 */
export function sanitizeErrorForLog(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    const record: Record<string, unknown> = {
      name: err.name,
      message: sanitizeUrlSecrets(err.message),
    };
    const maybeCode = (err as { code?: unknown }).code;
    if (typeof maybeCode === "string" || typeof maybeCode === "number") {
      record.code = maybeCode;
    }
    if (env.NODE_ENV !== "production" && err.stack) {
      record.stack = sanitizeUrlSecrets(err.stack);
    }
    return record;
  }
  return {
    message: sanitizeUrlSecrets(String(err)),
  };
}
