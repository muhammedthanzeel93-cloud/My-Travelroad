/**
 * Audit Retention Configuration & Ingestion Safety Unit Tests (TASK 02-B3-B)
 *
 * Covers requirements:
 * 9. 90-day default retention & bounded positive integer configuration
 * 10. Invalid IP address handling (net.isIP() pre-cast safety)
 * 11. User-Agent length bounding (<= 512 chars) and control-character/secret sanitization
 * 12. Snapshot/context secret scrubbing & zero secret/PII leakage on audit failure logs
 */

import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  DEFAULT_AUDIT_TELEMETRY_RETENTION_DAYS,
  MAX_AUDIT_TELEMETRY_RETENTION_DAYS,
  parseAuditTelemetryRetentionDays,
  validateEnv,
} from "../../../src/config/env";
import { logger } from "../../../src/config/logger";
import {
  DestinationService,
  MAX_AUDIT_USER_AGENT_LENGTH,
  computeAuditRetentionExpiresAt,
  sanitizeAuditContextNotes,
  sanitizeAuditIpAddress,
  sanitizeAuditStateSnapshot,
  sanitizeAuditUserAgent,
} from "../../../src/server/destinations/destination.service";
import type { AuthenticatedPrincipal } from "../../../src/server/auth/auth.types";
import type { AccountId } from "../../../src/types/domain/common.types";

const BASE_TEST_ENV = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://app_user_login:TestPwd99@127.0.0.1:5432/travelroad_test",
  JWT_SECRET: "test_jwt_secret_at_least_32_characters_long_for_ci_units",
};

const TEST_ACTOR: AuthenticatedPrincipal = {
  accountId: "11111111-1111-4000-8000-000000000001" as AccountId,
  email: "canary-admin@mytravelroad.test",
  role: "super_admin",
  accountType: "system",
  accountStatus: "active",
  emailVerified: true,
};

describe("Audit Retention & Ingestion Safety (TASK 02-B3-B)", () => {
  it("validates AUDIT_TELEMETRY_RETENTION_DAYS with 90-day default, positive integer bounds, and documented 365-day ceiling", () => {
    expect(DEFAULT_AUDIT_TELEMETRY_RETENTION_DAYS).toBe(90);
    expect(MAX_AUDIT_TELEMETRY_RETENTION_DAYS).toBe(365);

    expect(validateEnv(BASE_TEST_ENV).AUDIT_TELEMETRY_RETENTION_DAYS).toBe(90);
    expect(
      validateEnv({ ...BASE_TEST_ENV, AUDIT_TELEMETRY_RETENTION_DAYS: "" })
        .AUDIT_TELEMETRY_RETENTION_DAYS
    ).toBe(90);
    expect(
      validateEnv({ ...BASE_TEST_ENV, AUDIT_TELEMETRY_RETENTION_DAYS: "1" })
        .AUDIT_TELEMETRY_RETENTION_DAYS
    ).toBe(1);
    expect(
      validateEnv({ ...BASE_TEST_ENV, AUDIT_TELEMETRY_RETENTION_DAYS: "365" })
        .AUDIT_TELEMETRY_RETENTION_DAYS
    ).toBe(365);

    for (const invalidVal of ["0", "-10", "90.5", "366", "10000", "ninety", "90days"]) {
      expect(() =>
        validateEnv({ ...BASE_TEST_ENV, AUDIT_TELEMETRY_RETENTION_DAYS: invalidVal })
      ).toThrow(/AUDIT_TELEMETRY_RETENTION_DAYS must be a positive integer between 1 and 365 days/);
    }

    expect(parseAuditTelemetryRetentionDays(90)).toEqual({ value: 90 });
    expect(() => computeAuditRetentionExpiresAt(0)).toThrow(/AUDIT RETENTION CONFIGURATION ERROR/);
    expect(() => computeAuditRetentionExpiresAt(366)).toThrow(/AUDIT RETENTION CONFIGURATION ERROR/);

    const mockPrisma = { $transaction: vi.fn() } as unknown as PrismaClient;
    expect(() => new DestinationService(mockPrisma, { telemetryRetentionDays: -5 })).toThrow(
      /AUDIT RETENTION CONFIGURATION ERROR/
    );
  });

  it("validates IP addresses with net.isIP() and maps invalid or missing values cleanly to null", () => {
    // Valid IPv4 & IPv6 preserved
    expect(sanitizeAuditIpAddress("203.0.113.5")).toBe("203.0.113.5");
    expect(sanitizeAuditIpAddress("  198.51.100.42  ")).toBe("198.51.100.42");
    expect(sanitizeAuditIpAddress("2001:db8::1")).toBe("2001:db8::1");
    expect(sanitizeAuditIpAddress("::ffff:127.0.0.1")).toBe("::ffff:127.0.0.1");

    // Malformed, port-suffixed, zone-suffixed, multi-IP, or control-char inputs mapped to null
    expect(sanitizeAuditIpAddress(undefined)).toBeNull();
    expect(sanitizeAuditIpAddress(null)).toBeNull();
    expect(sanitizeAuditIpAddress("")).toBeNull();
    expect(sanitizeAuditIpAddress("unknown")).toBeNull();
    expect(sanitizeAuditIpAddress("10.0.0.1:443")).toBeNull();
    expect(sanitizeAuditIpAddress("[::1]:443")).toBeNull();
    expect(sanitizeAuditIpAddress("fe80::1%eth0")).toBeNull();
    expect(sanitizeAuditIpAddress("203.0.113.5, 10.0.0.1")).toBeNull();
    expect(sanitizeAuditIpAddress("203.0.113.5\r\n")).toBeNull();
    expect(sanitizeAuditIpAddress("not-an-ip")).toBeNull();
  });

  it("strips control characters, bounds length to 512 chars, and scrubs embedded credentials in User-Agent & context/snapshots", () => {
    expect(sanitizeAuditUserAgent(undefined)).toBeNull();
    expect(sanitizeAuditUserAgent("\r\n\t\u0000\u001b")).toBeNull();
    expect(sanitizeAuditUserAgent("Mozilla/5.0\r\n\t(X11;\u0000 Linux)")).toBe(
      "Mozilla/5.0 (X11; Linux)"
    );

    // Length bounded cleanly to MAX_AUDIT_USER_AGENT_LENGTH (512)
    const oversizedUa = "A".repeat(900);
    const boundedUa = sanitizeAuditUserAgent(oversizedUa);
    expect(boundedUa).toHaveLength(MAX_AUDIT_USER_AGENT_LENGTH);

    // Embedded tokens / URLs scrubbed even inside User-Agent or contextNotes
    const noisyUa =
      "CustomClient/1.0 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signature123 postgres://audit_maintenance_login:SecretPass99@db.example.com:5432/prod";
    const cleanedUa = sanitizeAuditUserAgent(noisyUa)!;
    expect(cleanedUa).not.toContain("SecretPass99");
    expect(cleanedUa).not.toContain("signature123");
    expect(cleanedUa).toContain("Bearer [REDACTED]");
    expect(cleanedUa).toContain("postgres://[REDACTED]@db.example.com:5432/prod");

    const bareJwtUa = sanitizeAuditUserAgent(
      "Client/1.0 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.signature123"
    )!;
    expect(bareJwtUa).toBe("Client/1.0 [REDACTED_JWT]");

    expect(
      sanitizeAuditContextNotes(
        "ticket=INC-42 password=SuperSecretValue123\r\nhttps://example.com/@traveler"
      )
    ).toBe("ticket=INC-42 password=[REDACTED] https://example.com/@traveler");

    const sanitizedSnapshot = sanitizeAuditStateSnapshot({
      title: "Adyanpara",
      website: "https://example.com/@traveler",
      databaseAuditUrl:
        "postgresql://audit_maintenance_login:SecretAuditPwd@db.example.com:6543/prod",
      nested: {
        token: "secret-api-token",
        dsnNote: "Connect via postgresql://admin_service_login:NestedPwd@db.example.com/prod",
      },
    });
    expect(sanitizedSnapshot).toEqual({
      title: "Adyanpara",
      website: "https://example.com/@traveler",
      databaseAuditUrl: "[REDACTED]",
      nested: {
        token: "[REDACTED]",
        dsnNote: "Connect via postgresql://[REDACTED]@db.example.com/prod",
      },
    });
  });

  it("writes 90-day default retention, nullifies invalid IPs before ::inet cast, and omits PII/secrets on audit failure logs", async () => {
    const capturedRawCalls: Array<{ strings: readonly string[]; values: unknown[] }> = [];
    const mockTx = {
      destination: {
        findUnique: vi.fn().mockResolvedValue({
          id: "22222222-2222-4000-8000-000000000001",
          publicationStatus: "published",
        }),
        update: vi.fn().mockResolvedValue({
          id: "22222222-2222-4000-8000-000000000001",
          publicationStatus: "archived",
          updatedAt: new Date("2026-12-05T10:00:00.000Z"),
        }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({
          id: "33333333-3333-4000-8000-000000000001",
        }),
      },
      $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        capturedRawCalls.push({ strings: Array.from(strings), values });
        return 1;
      }),
    };

    const mockPrisma = {
      $transaction: vi.fn(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx)),
    } as unknown as PrismaClient;

    const service = new DestinationService(mockPrisma);

    const beforeMs = Date.now();
    await service.archiveDestination(TEST_ACTOR, "22222222-2222-4000-8000-000000000001", {
      ipAddress: "10.0.0.1:443", // malformed host:port -> must NOT interpolate ::inet
      userAgent: "CuratorAgent/2.0\r\n\u0000Bearer my-secret-bearer-token-999",
    });
    const afterMs = Date.now();

    expect(capturedRawCalls).toHaveLength(1);
    const { values } = capturedRawCalls[0];
    // Parameters order: [auditLog.id, email, ipParam (null), userAgent, prevState, newState, notes, retentionExpiresAt]
    expect(values[2]).toBeNull();
    expect(values[3]).toBe("CuratorAgent/2.0 Bearer [REDACTED]");
    expect(String(values[3])).not.toContain("my-secret-bearer-token-999");

    const retentionDate = values[7] as Date;
    expect(retentionDate).toBeInstanceOf(Date);
    const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000;
    expect(retentionDate.getTime()).toBeGreaterThanOrEqual(beforeMs + ninetyDaysMs - 1000);
    expect(retentionDate.getTime()).toBeLessThanOrEqual(afterMs + ninetyDaysMs + 1000);

    // Valid IPv4 uses parameterized Prisma.Sql fragment containing `::inet`
    capturedRawCalls.length = 0;
    await service.archiveDestination(TEST_ACTOR, "22222222-2222-4000-8000-000000000001", {
      ipAddress: "203.0.113.77",
      userAgent: "Browser/1.0",
    });
    expect(capturedRawCalls[0].values[2]).not.toBeNull();
    expect((capturedRawCalls[0].values[2] as { values?: unknown[] }).values).toEqual([
      "203.0.113.77",
    ]);

    // Simulate DB insert error carrying leaked connection password -> logger.error must stay sanitized
    const logSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined as never);
    try {
      mockTx.$executeRaw.mockRejectedValueOnce(
        new Error("postgresql://audit_maintenance_login:RawLeakedSecret77@db.example.com:6543/prod error")
      );
      await expect(
        service.archiveDestination(TEST_ACTOR, "22222222-2222-4000-8000-000000000001", {
          ipAddress: "203.0.113.77",
          userAgent: "CanarySensitiveUA_888",
        })
      ).rejects.toThrow(/Failed to record mandatory audit log/);

      expect(logSpy).toHaveBeenCalledTimes(1);
      const serializedLogCall = JSON.stringify(logSpy.mock.calls[0]);
      expect(serializedLogCall).not.toContain("RawLeakedSecret77");
      expect(serializedLogCall).not.toContain("canary-admin@mytravelroad.test");
      expect(serializedLogCall).not.toContain("203.0.113.77");
      expect(serializedLogCall).not.toContain("CanarySensitiveUA_888");
    } finally {
      logSpy.mockRestore();
    }
  });
});
