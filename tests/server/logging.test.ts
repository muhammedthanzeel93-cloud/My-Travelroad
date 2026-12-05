/**
 * Tests for Structured Logging and Sensitive Data Redaction (src/config/logger.ts)
 */

import { describe, it, expect } from "vitest";
import pino from "pino";
import express from "express";
import request from "supertest";
import { Prisma } from "@prisma/client";
import { requestIdMiddleware } from "../../src/server/middleware/request-id";
import { createRequestLoggerMiddleware } from "../../src/server/middleware/request-logger";
import {
  LOG_REDACT_PATHS,
  extractSafeErrorMessage,
  sanitizeUrlSecrets,
  sanitizeErrorForLog,
} from "../../src/config/logger";
import { prisma, PRISMA_LOG_CONFIG } from "../../src/lib/db";

describe("Pino Sensitive Data Redaction", () => {
  it("redacts authorization headers, cookies, passwords, and tokens", () => {
    let output = "";
    const destination = {
      write: (str: string) => {
        output += str;
      },
    };

    const testLogger = pino(
      {
        level: "info",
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
          ],
          censor: "[REDACTED]",
        },
      },
      destination
    );

    testLogger.info(
      {
        headers: {
          authorization: "Bearer my-secret-jwt-token-12345",
          cookie: "refresh_token=sensitive-cookie-payload",
        },
        user: {
          email: "traveler@example.com",
          password: "MySuperSecretPassword#123",
          token: "sensitive-auth-token",
        },
        refreshToken: "rt_sensitive_refresh_family_uuid",
        secret: "aws_secret_access_key_value",
      },
      "Test sensitive log entry"
    );

    const logRecord = JSON.parse(output.trim());

    // Verified redacted fields
    expect(logRecord.headers.authorization).toBe("[REDACTED]");
    expect(logRecord.headers.cookie).toBe("[REDACTED]");
    expect(logRecord.user.password).toBe("[REDACTED]");
    expect(logRecord.user.token).toBe("[REDACTED]");
    expect(logRecord.refreshToken).toBe("[REDACTED]");
    expect(logRecord.secret).toBe("[REDACTED]");

    // Verified non-sensitive field preserved
    expect(logRecord.user.email).toBe("traveler@example.com");

    // Raw sensitive strings MUST NOT appear anywhere in the output
    expect(output).not.toContain("my-secret-jwt-token-12345");
    expect(output).not.toContain("sensitive-cookie-payload");
    expect(output).not.toContain("MySuperSecretPassword#123");
    expect(output).not.toContain("sensitive-auth-token");
    expect(output).not.toContain("rt_sensitive_refresh_family_uuid");
    expect(output).not.toContain("aws_secret_access_key_value");
  });

  it("excludes query strings from request URL logging", async () => {
    let capturedLogs = "";
    const testLogger = pino(
      { level: "debug" },
      {
        write: (msg: string) => {
          capturedLogs += msg;
        },
      }
    );

    const app = express();
    app.use(requestIdMiddleware);
    // Mount the actual production requestLoggerMiddleware configured with testLogger
    app.use(createRequestLoggerMiddleware(testLogger));

    app.get("/api/v1/destinations", (_req, res) => {
      res.json({ success: true });
    });

    const response = await request(app)
      .get("/api/v1/destinations?token=SENSITIVE_QUERY_TOKEN_999&password=SENSITIVE_PASSWORD_888&filter=beaches")
      .expect(200);

    expect(response.body.success).toBe(true);

    // Parse logged records
    const lines = capturedLogs.trim().split("\n").filter(Boolean);
    const parsedRecords = lines.map((line) => JSON.parse(line));

    // Verify both debug and info log entries record the pathname without query parameters
    const incomingRecord = parsedRecords.find(
      (r) => r.msg === "Incoming request"
    );
    expect(incomingRecord).toBeDefined();
    expect(incomingRecord.path).toBe("/api/v1/destinations");

    const completionRecord = parsedRecords.find(
      (r) => r.msg === "Request completed"
    );
    expect(completionRecord).toBeDefined();
    expect(completionRecord.path).toBe("/api/v1/destinations");
    expect(completionRecord.statusCode).toBe(200);

    // Assert that sensitive query string values and parameter names are completely absent from logs
    expect(capturedLogs).not.toContain("SENSITIVE_QUERY_TOKEN_999");
    expect(capturedLogs).not.toContain("SENSITIVE_PASSWORD_888");
    expect(capturedLogs).not.toContain("token=");
    expect(capturedLogs).not.toContain("password=");
  });

  it("verifies Prisma logging configuration suppresses raw query and bound parameter logging", async () => {
    // Explicitly assert on the exported PRISMA_LOG_CONFIG constant to guarantee test failure if query logging is enabled
    expect(PRISMA_LOG_CONFIG).toEqual(["error", "warn"]);
    expect(PRISMA_LOG_CONFIG).not.toContain("query");
    expect(PRISMA_LOG_CONFIG).not.toContain("info");

    // Inspect the Prisma Client instance internal log options if available
    const clientOptions =
      (prisma as any)._engineConfig || (prisma as any)._options;
    if (clientOptions && clientOptions.log) {
      // Must not include "query" or "info" log levels
      const logLevels = Array.isArray(clientOptions.log)
        ? clientOptions.log.map((entry: any) =>
            typeof entry === "string" ? entry : entry.level
          )
        : [];
      expect(logLevels).not.toContain("query");
      expect(logLevels).not.toContain("info");
      expect(logLevels).toEqual(expect.arrayContaining(["error", "warn"]));
    }

    // Verify that running a parameterized raw query with a sensitive marker string
    // does not output the sensitive value or SQL statement to stdout/stderr
    let stdoutBuffer = "";
    const originalStdoutWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: any) => {
      stdoutBuffer += typeof chunk === "string" ? chunk : chunk.toString();
      return true;
    };

    try {
      const sensitiveToken = "CONFIDENTIAL_BOUND_PARAMETER_SECRET_XYZ_12345";
      try {
        await prisma.$queryRaw(
          Prisma.sql`SELECT 1 AS check_col, ${sensitiveToken} AS token_col`
        );
      } catch {
        // Expected offline failure when local PostgreSQL is not running
      }

      // Ensure the sensitive bound parameter was NOT written to stdout by Prisma query logging
      expect(stdoutBuffer).not.toContain(
        "CONFIDENTIAL_BOUND_PARAMETER_SECRET_XYZ_12345"
      );
      expect(stdoutBuffer).not.toContain("SELECT 1 AS check_col");
    } finally {
      process.stdout.write = originalStdoutWrite;
    }
  });

  it("strips credentials and passwords from PostgreSQL and Redis URLs inside logged errors", () => {
    const rawMsg =
      "Connection failed at postgresql://admin_role:P@ssw0rd!Secret@db.hosted.example:5432/prod?password=leakValue and rediss://default:RedisPass123@cache.example.com:6380";

    const sanitized = sanitizeUrlSecrets(rawMsg);
    expect(sanitized).toContain("postgresql://[REDACTED]@db.hosted.example:5432/prod");
    expect(sanitized).toContain("rediss://[REDACTED]@cache.example.com:6380");
    expect(sanitized).not.toContain("P@ssw0rd!Secret");
    expect(sanitized).not.toContain("leakValue");
    expect(sanitized).not.toContain("RedisPass123");

    const safeErr = sanitizeErrorForLog(new Error(rawMsg)) as Record<string, unknown>;
    expect(String(safeErr.message)).not.toContain("P@ssw0rd!Secret");
    expect(String(safeErr.message)).not.toContain("RedisPass123");

    const tokenMsg =
      'Auth failed Bearer TopSecretBearer_999 token="SecretTok_888" REDIS_PASSWORD=RedisPass_777 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.SigValue_666';
    const sanitizedTokenMsg = sanitizeUrlSecrets(tokenMsg);
    expect(sanitizedTokenMsg).not.toContain("TopSecretBearer_999");
    expect(sanitizedTokenMsg).not.toContain("SecretTok_888");
    expect(sanitizedTokenMsg).not.toContain("RedisPass_777");
    expect(sanitizedTokenMsg).not.toContain("SigValue_666");

    const httpSinkMsg =
      "Logger sink failed across https://username:password_555@logs.example.com/v1/events, https://username_only_666@sink.example.com/a, https://:pass_only_777@sink.example.com/b, and https://user:p@ss_888@host.example.com/c while keeping https://example.com/@traveler, http://example.com/@traveler/posts, https://api.example.com:8443/v1/health, and https://example.com/search?email=user@example.com";
    const sanitizedHttpSinkMsg = sanitizeUrlSecrets(httpSinkMsg);
    expect(sanitizedHttpSinkMsg).toContain("https://[REDACTED]@logs.example.com/v1/events");
    expect(sanitizedHttpSinkMsg).toContain("https://[REDACTED]@sink.example.com/a");
    expect(sanitizedHttpSinkMsg).toContain("https://[REDACTED]@sink.example.com/b");
    expect(sanitizedHttpSinkMsg).toContain("https://[REDACTED]@host.example.com/c");
    expect(sanitizedHttpSinkMsg).toContain("https://example.com/@traveler");
    expect(sanitizedHttpSinkMsg).toContain("http://example.com/@traveler/posts");
    expect(sanitizedHttpSinkMsg).toContain("https://api.example.com:8443/v1/health");
    expect(sanitizedHttpSinkMsg).toContain("https://example.com/search?email=user@example.com");
    expect(sanitizedHttpSinkMsg).not.toContain("password_555");
    expect(sanitizedHttpSinkMsg).not.toContain("username_only_666");
    expect(sanitizedHttpSinkMsg).not.toContain("pass_only_777");
    expect(sanitizedHttpSinkMsg).not.toContain("p@ss_888");
  });

  it("extracts and sanitizes hostile objects, non-coercible primitives, and revoked Proxies without throwing", () => {
    const throwingError = new Error("initial");
    // Materialize/override `stack` before redefining `name` or `message`: on some
    // V8 builds, redefining `Error.prototype`'s native lazy `stack` accessor reads
    // `err.name` / `err.message` to format the header before replacing the property.
    Object.defineProperty(throwingError, "stack", {
      get() {
        throw new Error("throwing stack getter");
      },
    });
    Object.defineProperty(throwingError, "name", {
      get() {
        throw new Error("throwing name getter");
      },
    });
    Object.defineProperty(throwingError, "message", {
      get() {
        throw new Error("throwing message getter");
      },
    });
    Object.defineProperty(throwingError, "code", {
      get() {
        throw new Error("throwing code getter");
      },
    });

    expect(extractSafeErrorMessage(throwingError)).toBe("[Unreadable error message]");
    expect(extractSafeErrorMessage(Symbol("symbol_reason"))).toBe("Symbol(symbol_reason)");
    expect(
      extractSafeErrorMessage({
        toString() {
          throw new Error("throwing toString");
        },
      })
    ).toBe("[Unreadable error message]");
    expect(extractSafeErrorMessage(Object.create(null))).toBe("[Unreadable error message]");

    const sanitizedThrowing = sanitizeErrorForLog(throwingError);
    expect(sanitizedThrowing.name).toBe("Error");
    expect(sanitizedThrowing.message).toBe("[Unreadable error message]");

    // Revoked Proxies (Error target and plain object target) must never throw
    const revokedErrorProxy = Proxy.revocable(
      new Error("revoked https://secret_user:secret_pass@db.internal"),
      {}
    );
    revokedErrorProxy.revoke();
    const revokedObjProxy = Proxy.revocable({ secret: "should_not_leak" }, {});
    revokedObjProxy.revoke();

    expect(() => sanitizeErrorForLog(revokedErrorProxy.proxy)).not.toThrow();
    expect(() => sanitizeErrorForLog(revokedObjProxy.proxy)).not.toThrow();
    expect(extractSafeErrorMessage(revokedErrorProxy.proxy)).toBe("[Unreadable error message]");
    expect(sanitizeErrorForLog(revokedErrorProxy.proxy)).toEqual({
      message: "[Unreadable error message]",
    });
    expect(sanitizeErrorForLog(revokedObjProxy.proxy)).toEqual({
      message: "[Unreadable error message]",
    });

    // Non-revoked Proxy with throwing getPrototypeOf and property traps
    const hostileTrapProxy = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("trap getPrototypeOf failure");
        },
        get() {
          throw new Error("trap get failure");
        },
      }
    );
    expect(() => sanitizeErrorForLog(hostileTrapProxy)).not.toThrow();
    expect(sanitizeErrorForLog(hostileTrapProxy)).toEqual({
      message: "[Unreadable error message]",
    });

    // Circular objects and non-Error primitive values
    const circularObj: Record<string, unknown> = { secret: "ignored" };
    circularObj.self = circularObj;
    expect(sanitizeErrorForLog(circularObj)).toEqual({ message: "[object Object]" });
    expect(sanitizeErrorForLog(Object.create(null))).toEqual({
      message: "[Unreadable error message]",
    });
    expect(sanitizeErrorForLog(null)).toEqual({ message: "null" });
    expect(sanitizeErrorForLog(undefined)).toEqual({ message: "undefined" });
    expect(sanitizeErrorForLog(BigInt(42))).toEqual({ message: "42" });
  });

  it("redacts DATABASE_AUDIT_URL, databaseAuditUrl, and auditUrl credentials cleanly via LOG_REDACT_PATHS and sanitizeUrlSecrets", () => {
    let output = "";
    const auditLogger = pino(
      {
        level: "info",
        redact: { paths: LOG_REDACT_PATHS, censor: "[REDACTED]" },
      },
      {
        write: (str: string) => {
          output += str;
        },
      }
    );

    const secretAuditDsn =
      "postgresql://audit_maintenance_login:SuperSecretAuditPass99@db-pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=1";

    auditLogger.error(
      {
        DATABASE_AUDIT_URL: secretAuditDsn,
        databaseAuditUrl: secretAuditDsn,
        auditUrl: secretAuditDsn,
        nested: { DATABASE_AUDIT_URL: secretAuditDsn, auditUrl: secretAuditDsn },
      },
      "Audit pool diagnostic"
    );

    const parsed = JSON.parse(output.trim());
    expect(parsed.DATABASE_AUDIT_URL).toBe("[REDACTED]");
    expect(parsed.databaseAuditUrl).toBe("[REDACTED]");
    expect(parsed.auditUrl).toBe("[REDACTED]");
    expect(parsed.nested.DATABASE_AUDIT_URL).toBe("[REDACTED]");
    expect(parsed.nested.auditUrl).toBe("[REDACTED]");
    expect(output).not.toContain("SuperSecretAuditPass99");

    const sanitizedMsg = sanitizeUrlSecrets(
      `Connection failed for ${secretAuditDsn}`
    );
    expect(sanitizedMsg).toContain("postgresql://[REDACTED]@db-pooler.example.com:6543/prod");
    expect(sanitizedMsg).not.toContain("SuperSecretAuditPass99");
  });
});
