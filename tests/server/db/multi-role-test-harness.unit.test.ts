/**
 * My Travelroad — Unit Tests for Multi-Role PostgreSQL & Redis Integration Harness (TASK 02-B2-B)
 * Verifies fail-closed config validation, superuser rejection, PG server identity checks,
 * bootstrap-isolation guards, Proxy dispatch tracking, Redis DB 15 safety, and guaranteed cleanup.
 */

import { describe, it, expect, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  AUDIT_TEST_ROLE_IDENTITY,
  assertNoBootstrapClientInAppOptions,
  CANONICAL_TEST_ROLE_IDENTITIES,
  createIsolatedTestApp,
  createIsolatedTestRedisClient,
  createTrackedRoleClients,
  disconnectMultiRoleTestClients,
  resolveAuditTestConfig,
  resolveMultiRoleTestConfig,
  runWithGuaranteedCleanup,
  verifyClientPostgresIdentity,
  type MultiRoleTestClients,
} from "../../helpers/multi-role-pg.helper";

const BASE_VALID_ENV = {
  NODE_ENV: "test",
  ALLOW_DESTRUCTIVE_DB_TESTS: "true",
  DATABASE_URL: "postgresql://no_fallback:unused@127.0.0.1:59999/no_fallback_test",
  TEST_DATABASE_URL: "postgresql://postgres:boot_secret@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
  TEST_APP_DATABASE_URL: "postgresql://app_user_login:app_secret@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
  TEST_AUTH_DATABASE_URL: "postgresql://auth_service_login:auth_secret@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
  TEST_ADMIN_DATABASE_URL: "postgresql://admin_service_login:admin_secret@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
};

describe("Multi-Role PostgreSQL Integration Test Harness", () => {
  it("resolves valid dedicated bootstrap + three least-privilege runtime URLs", () => {
    const config = resolveMultiRoleTestConfig(BASE_VALID_ENV);
    expect(config.bootstrap.username).toBe("postgres");
    expect(config.app.username).toBe(CANONICAL_TEST_ROLE_IDENTITIES.app);
    expect(config.auth.username).toBe(CANONICAL_TEST_ROLE_IDENTITIES.auth);
    expect(config.admin.username).toBe(CANONICAL_TEST_ROLE_IDENTITIES.admin);
    expect(config.app.config.database).toBe("mytravelroad_test");
  });

  it("fails closed when any required runtime URL is missing without falling back to DATABASE_URL or TEST_DATABASE_URL", () => {
    for (const key of [
      "TEST_DATABASE_URL",
      "TEST_APP_DATABASE_URL",
      "TEST_AUTH_DATABASE_URL",
      "TEST_ADMIN_DATABASE_URL",
    ] as const) {
      const envCopy: Record<string, string | undefined> = { ...BASE_VALID_ENV };
      delete envCopy[key];
      expect(() => resolveMultiRoleTestConfig(envCopy)).toThrowError(key);
    }
  });

  it("rejects incorrect usernames, swapped role URLs, NOLOGIN group roles, superusers, and migration_owner without leaking passwords", () => {
    // Superuser passed into TEST_APP_DATABASE_URL
    let superErr = "";
    try {
      resolveMultiRoleTestConfig({
        ...BASE_VALID_ENV,
        TEST_APP_DATABASE_URL: "postgresql://postgres:SuperSecretPass123@127.0.0.1:5432/mytravelroad_test",
      });
    } catch (e) {
      superErr = (e as Error).message;
    }
    expect(superErr).toMatch(/must not use a PostgreSQL superuser role/i);
    expect(superErr).not.toContain("SuperSecretPass123");

    // migration_owner passed into TEST_ADMIN_DATABASE_URL
    expect(() =>
      resolveMultiRoleTestConfig({
        ...BASE_VALID_ENV,
        TEST_ADMIN_DATABASE_URL: "postgresql://migration_owner:secret@127.0.0.1:5432/mytravelroad_test",
      })
    ).toThrowError(/must not use 'migration_owner'/i);

    // NOLOGIN group role passed into TEST_AUTH_DATABASE_URL
    expect(() =>
      resolveMultiRoleTestConfig({
        ...BASE_VALID_ENV,
        TEST_AUTH_DATABASE_URL: "postgresql://auth_service_role:secret@127.0.0.1:5432/mytravelroad_test",
      })
    ).toThrowError(/NOLOGIN group role/i);

    // Swapped runtime roles
    expect(() =>
      resolveMultiRoleTestConfig({
        ...BASE_VALID_ENV,
        TEST_AUTH_DATABASE_URL: BASE_VALID_ENV.TEST_APP_DATABASE_URL,
      })
    ).toThrowError(/expected PostgreSQL username 'auth_service_login'/i);

    // Target database mismatch
    expect(() =>
      resolveMultiRoleTestConfig({
        ...BASE_VALID_ENV,
        TEST_ADMIN_DATABASE_URL: "postgresql://admin_service_login:secret@127.0.0.1:5432/other_test_db",
      })
    ).toThrowError(/must target the same isolated test database/i);
  });

  it("rejects server-side PostgreSQL superuser identity and runtime identity mismatches even when URL claims match", async () => {
    const fakeClient = {} as PrismaClient;

    // Server returns rolsuper=true even though current_user matches app_user_login
    await expect(
      verifyClientPostgresIdentity(
        fakeClient,
        "app_user_login",
        "testAppPrisma",
        async () => ({
          currentUser: "app_user_login",
          sessionUser: "app_user_login",
          rolsuper: true,
        }),
        "app"
      )
    ).rejects.toThrowError(/rolsuper=true/);

    // Server returns mismatched current_user (e.g. auth client connected as app_user_login)
    await expect(
      verifyClientPostgresIdentity(
        fakeClient,
        "auth_service_login",
        "testAuthPrisma",
        async () => ({
          currentUser: "app_user_login",
          sessionUser: "app_user_login",
          rolsuper: false,
        }),
        "auth"
      )
    ).rejects.toThrowError(/expected PG identity 'auth_service_login'/);

    // Valid non-superuser PG server identity succeeds
    await expect(
      verifyClientPostgresIdentity(
        fakeClient,
        "admin_service_login",
        "testAdminPrisma",
        async () => ({
          currentUser: "admin_service_login",
          sessionUser: "admin_service_login",
          rolsuper: false,
        }),
        "admin"
      )
    ).resolves.toEqual({
      currentUser: "admin_service_login",
      sessionUser: "admin_service_login",
      rolsuper: false,
    });
  });

  it("prevents injecting the bootstrap client or reusing runtime clients inside createIsolatedTestApp", () => {
    const mockClients = {
      bootstrap: { name: "bootstrap" } as unknown as PrismaClient,
      app: { name: "app" } as unknown as PrismaClient,
      auth: { name: "auth" } as unknown as PrismaClient,
      admin: { name: "admin" } as unknown as PrismaClient,
    };

    expect(() =>
      createIsolatedTestApp(mockClients, {
        prismaClient: mockClients.bootstrap,
      })
    ).toThrowError(/Bootstrap fixture client.*must NEVER be injected/i);

    expect(() =>
      assertNoBootstrapClientInAppOptions(mockClients, {
        prismaClient: mockClients.app,
        authPrismaClient: mockClients.bootstrap,
        adminPrismaClient: mockClients.admin,
      })
    ).toThrowError(/Bootstrap fixture client.*must NEVER be injected/i);

    expect(() =>
      assertNoBootstrapClientInAppOptions(mockClients, {
        prismaClient: mockClients.app,
        authPrismaClient: mockClients.app,
        adminPrismaClient: mockClients.admin,
      })
    ).toThrowError(/distinct runtime PrismaClient instance/i);

    // Valid distinct separation passes
    expect(() =>
      createIsolatedTestApp(mockClients)
    ).not.toThrow();
  });

  it("tracks top-level and transactional Prisma operations accurately per role via createTrackedRoleClients", async () => {
    const createMockClient = () => ({
      $queryRaw: vi.fn().mockResolvedValue([{ ok: 1 }]),
      $transaction: vi.fn(async (fn: (tx: any) => Promise<any>) =>
        fn({
          auditLog: {
            create: vi.fn().mockResolvedValue({ id: "audit-1" }),
          },
          $executeRaw: vi.fn().mockResolvedValue(1),
        })
      ),
      account: {
        findUnique: vi.fn().mockResolvedValue({ id: "acct-1" }),
      },
    });

    const mockClients: MultiRoleTestClients = {
      bootstrap: createMockClient() as unknown as PrismaClient,
      app: createMockClient() as unknown as PrismaClient,
      auth: createMockClient() as unknown as PrismaClient,
      admin: createMockClient() as unknown as PrismaClient,
      config: resolveMultiRoleTestConfig(BASE_VALID_ENV),
    };

    const tracked = createTrackedRoleClients(mockClients);
    await tracked.app.$queryRaw`SELECT 1`;
    await tracked.auth.account.findUnique({ where: { id: "acct-1" } });
    await tracked.admin.$transaction(async (tx) => {
      await tx.auditLog.create({ data: {} as any });
      await tx.$executeRaw`INSERT INTO audit_log_telemetry VALUES (...)`;
    });

    expect(tracked.getCalls("bootstrap")).toHaveLength(0);
    expect(tracked.getCalls("app").map((c) => c.operation)).toEqual(["$queryRaw"]);
    expect(tracked.getCalls("auth").map((c) => c.operation)).toEqual(["account.findUnique"]);
    expect(tracked.getCalls("admin").map((c) => c.operation)).toEqual([
      "$transaction",
      "auditLog.create",
      "$executeRaw",
    ]);
  });

  it("guarantees fixture cleanup and disconnects all four Prisma clients even after a test failure", async () => {
    const disconnectBootstrap = vi.fn().mockRejectedValueOnce(new Error("disconnect boom"));
    const disconnectApp = vi.fn().mockResolvedValue(undefined);
    const disconnectAuth = vi.fn().mockResolvedValue(undefined);
    const disconnectAdmin = vi.fn().mockResolvedValue(undefined);

    const clientsStub = {
      bootstrap: { $disconnect: disconnectBootstrap } as unknown as PrismaClient,
      app: { $disconnect: disconnectApp } as unknown as PrismaClient,
      auth: { $disconnect: disconnectAuth } as unknown as PrismaClient,
      admin: { $disconnect: disconnectAdmin } as unknown as PrismaClient,
    };

    const cleanupRan = vi.fn().mockImplementation(async () => {
      await disconnectMultiRoleTestClients(clientsStub);
    });

    await expect(
      runWithGuaranteedCleanup(async () => {
        throw new Error("Simulated test assertion failure");
      }, cleanupRan)
    ).rejects.toThrowError(/Simulated test assertion failure/);

    expect(cleanupRan).toHaveBeenCalledTimes(1);
    expect(disconnectBootstrap).toHaveBeenCalledTimes(1);
    expect(disconnectApp).toHaveBeenCalledTimes(1);
    expect(disconnectAuth).toHaveBeenCalledTimes(1);
    expect(disconnectAdmin).toHaveBeenCalledTimes(1);
  });

  it("enforces Redis USE_REAL_REDIS=true and rejects Redis DB 0 before touching any socket", async () => {
    await expect(
      createIsolatedTestRedisClient({ USE_REAL_REDIS: "false", TEST_REDIS_DB: "15" })
    ).rejects.toThrowError(/USE_REAL_REDIS=true/);

    await expect(
      createIsolatedTestRedisClient({ USE_REAL_REDIS: "true", TEST_REDIS_DB: "0" })
    ).rejects.toThrowError(/Redis DB 0 is forbidden/);

    await expect(
      createIsolatedTestRedisClient({ USE_REAL_REDIS: "true", TEST_REDIS_DB: "16" })
    ).rejects.toThrowError(/between 1 and 15/);
  });

  it("validates TEST_AUDIT_DATABASE_URL strictly for audit_maintenance_login without secret exposure (TASK 02-B3-C1)", () => {
    const validAuditEntry = resolveAuditTestConfig({
      ...BASE_VALID_ENV,
      TEST_AUDIT_DATABASE_URL:
        "postgresql://audit_maintenance_login:audit_secret@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
    });
    expect(validAuditEntry.username).toBe(AUDIT_TEST_ROLE_IDENTITY);
    expect(validAuditEntry.config.database).toBe("mytravelroad_test");

    expect(() => resolveAuditTestConfig(BASE_VALID_ENV)).toThrowError(/TEST_AUDIT_DATABASE_URL/);
    expect(() =>
      resolveAuditTestConfig({
        ...BASE_VALID_ENV,
        TEST_AUDIT_DATABASE_URL: BASE_VALID_ENV.TEST_ADMIN_DATABASE_URL,
      })
    ).toThrowError(/expected PostgreSQL username 'audit_maintenance_login'/i);
    expect(() =>
      resolveAuditTestConfig({
        ...BASE_VALID_ENV,
        TEST_AUDIT_DATABASE_URL:
          "postgresql://postgres:AuditSuperSecret99@127.0.0.1:5432/mytravelroad_test",
      })
    ).toThrowError(/must not use a PostgreSQL superuser role/i);
  });
});
