/**
 * Unit Tests for Production Role Pool Isolation Guard in src/lib/db.ts
 */

import { describe, it, expect, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import {
  assertProductionRolePoolsConfigured,
  assertRuntimeRolePoolsConfigured,
  checkDatabaseHealth,
  checkPostgisHealth,
  connectDatabase,
  disconnectDatabase,
  hasActiveRuntimeClients,
  prisma as defaultPublicSingleton,
} from "../../src/lib/db";
import { DatabaseConfigurationError } from "../../src/lib/runtime-clients";
import { isRedisReadinessRequired } from "../../src/server/index";

describe("Production Database Role Pool Isolation Guard", () => {
  it("rejects single-URL fallback and superusers even in development and test modes while allowing loopback hosts when all 3 distinct roles are set", () => {
    // Reject single-URL postgres fallback in development and test
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "development",
        DATABASE_URL: "postgresql://postgres:pass@localhost:5432/mytravelroad",
      })
    ).toThrowError(/RUNTIME DATABASE CONFIGURATION ERROR/);

    expect(() =>
      assertRuntimeRolePoolsConfigured({
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://app_user_login:pass@127.0.0.1:5432/mytravelroad_test",
      })
    ).toThrowError(/DATABASE_AUTH_URL is required/);

    // Permits non-production loopback URLs only when all 3 canonical runtime roles are separated
    expect(() =>
      assertRuntimeRolePoolsConfigured({
        NODE_ENV: "development",
        DATABASE_URL: "postgresql://app_user_login:pass@localhost:5432/mytravelroad",
        DATABASE_AUTH_URL: "postgresql://auth_service_login:pass@localhost:5432/mytravelroad",
        DATABASE_ADMIN_URL: "postgresql://admin_service_login:pass@localhost:5432/mytravelroad",
      })
    ).not.toThrow();

    // Even in non-production, superuser or migration_owner on runtime URLs is rejected
    expect(() =>
      assertRuntimeRolePoolsConfigured({
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://postgres:pass@127.0.0.1:5432/mytravelroad_test",
        DATABASE_AUTH_URL: "postgresql://auth_service_login:pass@127.0.0.1:5432/mytravelroad_test",
        DATABASE_ADMIN_URL: "postgresql://admin_service_login:pass@127.0.0.1:5432/mytravelroad_test",
      })
    ).toThrowError(/superuser role/);

    expect(() =>
      assertRuntimeRolePoolsConfigured({
        NODE_ENV: "development",
        DATABASE_URL: "postgresql://app_user_login:pass@127.0.0.1:5432/mytravelroad_test",
        DATABASE_AUTH_URL: "postgresql://migration_owner:pass@127.0.0.1:5432/mytravelroad_test",
        DATABASE_ADMIN_URL: "postgresql://admin_service_login:pass@127.0.0.1:5432/mytravelroad_test",
      })
    ).toThrowError(/must not use migration_owner/);
  });

  it("verifies connectDatabase checks live non-superuser identities across all 3 connected pools", async () => {
    const clients = await connectDatabase(
      {
        NODE_ENV: "production",
        DATABASE_URL:
          "postgresql://app_user_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10",
        DATABASE_AUTH_URL:
          "postgresql://auth_service_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10",
        DATABASE_ADMIN_URL:
          "postgresql://admin_service_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10",
        DIRECT_URL:
          "postgresql://migration_owner:secret@db.example.com:5432/prod?sslmode=verify-full",
        DATABASE_NAME: "prod",
      },
      {
        clientFactory: () =>
          ({
            $connect: vi.fn().mockResolvedValue(undefined),
            $disconnect: vi.fn().mockResolvedValue(undefined),
          }) as unknown as PrismaClient,
        identityExecutor: async (_client, roleKey) => ({
          currentUser:
            roleKey === "app"
              ? "app_user_login"
              : roleKey === "auth"
              ? "auth_service_login"
              : "admin_service_login",
          sessionUser:
            roleKey === "app"
              ? "app_user_login"
              : roleKey === "auth"
              ? "auth_service_login"
              : "admin_service_login",
          rolsuper: false,
        }),
      }
    );

    expect(clients.identities.app.rolsuper).toBe(false);
    expect(clients.identities.auth.currentUser).toBe("auth_service_login");
    expect(clients.identities.admin.currentUser).toBe("admin_service_login");
    expect(hasActiveRuntimeClients()).toBe(true);
    await disconnectDatabase();
    expect(hasActiveRuntimeClients()).toBe(false);
  });

  it("throws in production when DATABASE_AUTH_URL, DATABASE_ADMIN_URL, or DIRECT_URL is missing", () => {
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL:
          "postgresql://app_user_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10",
        DIRECT_URL: "postgresql://migration_owner:secret@db.example.com:5432/prod?sslmode=verify-full",
      })
    ).toThrowError(/PRODUCTION DATABASE CONFIGURATION ERROR/);
  });

  it("throws in production when two runtime pools share the exact URL or role username", () => {
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL:
          "postgresql://app_user_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10",
        DATABASE_AUTH_URL:
          "postgresql://app_user_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=require&connection_limit=5&connect_timeout=5&pool_timeout=10",
        DATABASE_ADMIN_URL:
          "postgresql://admin_service_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10",
        DIRECT_URL: "postgresql://migration_owner:secret@db.example.com:5432/prod?sslmode=verify-full",
      })
    ).toThrowError(/distinct database roles/);
  });

  it("rejects incorrect mappings, swapped roles, reused identities, NOLOGIN names, superusers, missing DBs, and pooler DIRECT_URL in production without leaking secrets", () => {
    const secret = "SuperSecretLifecyclePass_987";

    // Runtime pool reusing migration_owner identity
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://migration_owner:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DIRECT_URL: `postgresql://migration_owner:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/must not use migration_owner/);

    // Runtime pool authenticating with bare NOLOGIN group role name
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://app_user:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DIRECT_URL: `postgresql://migration_owner:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/NOLOGIN capability group role/);

    // Swapped runtime identities (auth_service_login in DATABASE_URL, app_user_login in DATABASE_AUTH_URL)
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://auth_service_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        DATABASE_AUTH_URL: `postgresql://app_user_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DIRECT_URL: `postgresql://migration_owner:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/distinct database roles/);

    // DIRECT_URL using runtime identity or superuser
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://app_user_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DIRECT_URL: `postgresql://app_user_login:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/must not use a runtime application identity/);

    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://app_user_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DIRECT_URL: `postgresql://postgres:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/superuser role/);

    // Missing username, mismatched database target, and pooler DIRECT_URL
    let caughtError = "";
    try {
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${secret}@db.example.com:6543/other_db?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DIRECT_URL: `postgresql://migration_owner:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
      });
    } catch (e) {
      caughtError = (e as Error).message;
    }
    expect(caughtError).toContain("explicit database login identity");
    expect(caughtError).toContain("same PostgreSQL database");
    expect(caughtError).toContain("bypass PgBouncer");
    expect(caughtError).not.toContain(secret);
  });

  it("enforces explicit DB_USERNAME_PREFIX and DB_POOLER_TENANT_ID rules in production", () => {
    const secret = "SuperSecretLifecyclePass_987";

    // Rejects arbitrary unconfigured dot-suffix on runtime pooled user
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://app_user_login.projref123:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DIRECT_URL: `postgresql://migration_owner:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/required production PostgreSQL login identity/);

    // Accepts explicit DB_USERNAME_PREFIX + DB_POOLER_TENANT_ID when matching
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DB_USERNAME_PREFIX: "proj1_",
        DB_POOLER_TENANT_ID: "projref123",
        DATABASE_URL: `postgresql://proj1_app_user_login.projref123:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        DATABASE_AUTH_URL: `postgresql://proj1_auth_service_login.projref123:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DATABASE_ADMIN_URL: `postgresql://proj1_admin_service_login.projref123:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DIRECT_URL: `postgresql://proj1_migration_owner:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).not.toThrow();

    // Rejects tenant suffix on unpooled DIRECT_URL even when DB_POOLER_TENANT_ID is set
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DB_USERNAME_PREFIX: "proj1_",
        DB_POOLER_TENANT_ID: "projref123",
        DATABASE_URL: `postgresql://proj1_app_user_login.projref123:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        DATABASE_AUTH_URL: `postgresql://proj1_auth_service_login:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DATABASE_ADMIN_URL: `postgresql://proj1_admin_service_login:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DIRECT_URL: `postgresql://proj1_migration_owner.projref123:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/required production PostgreSQL login identity/);
  });

  it("passes in production when all role URLs, pool bounds, PgBouncer flags, database users, target DB, and TLS are valid", () => {
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL:
          "postgresql://app_user_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10",
        DATABASE_AUTH_URL:
          "postgresql://auth_service_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10",
        DATABASE_ADMIN_URL:
          "postgresql://admin_service_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10",
        DIRECT_URL: "postgresql://migration_owner:secret@db.example.com:5432/prod?sslmode=verify-full",
        DATABASE_NAME: "prod",
      })
    ).not.toThrow();
  });

  it("rejects pooled :6543 URLs missing pgbouncer=true, missing connection_limit/timeouts, invalid pool_timeout=0, and budget overflow in production (LFC-04)", () => {
    const validBase = {
      NODE_ENV: "production",
      DATABASE_URL:
        "postgresql://app_user_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10",
      DATABASE_AUTH_URL:
        "postgresql://auth_service_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10",
      DATABASE_ADMIN_URL:
        "postgresql://admin_service_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10",
      DIRECT_URL: "postgresql://migration_owner:secret@db.example.com:5432/prod?sslmode=verify-full",
    };

    expect(() =>
      assertProductionRolePoolsConfigured({
        ...validBase,
        DATABASE_URL:
          "postgresql://app_user_login:secret@db.example.com:6543/prod?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10",
      })
    ).toThrowError(/must specify 'pgbouncer=true'/);

    // Valid session pooler on *.pooler.*:5432 passes without pgbouncer=true (both with DB_PGBOUNCER_MODE="session" and omitted), while pool_mode in URL is rejected
    expect(() =>
      assertProductionRolePoolsConfigured({
        ...validBase,
        DATABASE_URL:
          "postgresql://app_user_login:secret@aws-0-ap-south-1.pooler.example.com:5432/prod?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10",
      })
    ).not.toThrow();

    expect(() =>
      assertProductionRolePoolsConfigured({
        ...validBase,
        DB_PGBOUNCER_MODE: "session",
        DATABASE_URL:
          "postgresql://app_user_login:secret@aws-0-ap-south-1.pooler.example.com:5432/prod?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10",
        DATABASE_AUTH_URL:
          "postgresql://auth_service_login:secret@aws-0-ap-south-1.pooler.example.com:5432/prod?sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10",
        DATABASE_ADMIN_URL:
          "postgresql://admin_service_login:secret@aws-0-ap-south-1.pooler.example.com:5432/prod?sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10",
      })
    ).not.toThrow();

    expect(() =>
      assertProductionRolePoolsConfigured({
        ...validBase,
        DATABASE_URL:
          "postgresql://app_user_login:secret@db.example.com:6543/prod?pgbouncer=true&pool_mode=transaction&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10",
      })
    ).toThrowError(/unsupported Prisma query parameter 'pool_mode'/);

    expect(() =>
      assertProductionRolePoolsConfigured({
        ...validBase,
        DATABASE_AUTH_URL:
          "postgresql://auth_service_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connect_timeout=5&pool_timeout=10",
      })
    ).toThrowError(/must explicitly specify 'connection_limit'/);

    expect(() =>
      assertProductionRolePoolsConfigured({
        ...validBase,
        DATABASE_ADMIN_URL:
          "postgresql://admin_service_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=0",
      })
    ).toThrowError(/pool_timeout/);

    expect(() =>
      assertProductionRolePoolsConfigured({
        ...validBase,
        DATABASE_URL:
          "postgresql://app_user_login:secret@db.example.com:6543/prod?pgbouncer=true&sslmode=verify-full&connection_limit=15&connect_timeout=5&pool_timeout=10",
      })
    ).toThrowError(/exceeds the approved per-instance budget/);
  });

  describe("Explicit Bounded Database & PostGIS Health Helpers (TASK 02-B2-E1)", () => {
    const makeStub = (impl: () => Promise<unknown> = () => Promise.resolve([{ "?column?": 1 }])) =>
      ({ $queryRaw: vi.fn().mockImplementation(impl) }) as unknown as PrismaClient;

    it("rejects missing, empty, duplicate, module-singleton, or invalid timeout inputs in checkDatabaseHealth and checkPostgisHealth", async () => {
      const c1 = makeStub();
      const c2 = makeStub();

      await expect(checkDatabaseHealth(undefined as any)).rejects.toThrow(
        DatabaseConfigurationError
      );
      await expect(checkDatabaseHealth([])).rejects.toThrow(DatabaseConfigurationError);
      await expect(checkDatabaseHealth([c1, c1])).rejects.toThrow(/distinct PrismaClient/);
      await expect(checkDatabaseHealth([defaultPublicSingleton, c2])).rejects.toThrow(
        /Default public Prisma singleton/
      );
      await expect(checkDatabaseHealth([c1], { timeoutMs: 50 })).rejects.toThrow(
        DatabaseConfigurationError
      );

      await expect(checkPostgisHealth(undefined as any)).rejects.toThrow(
        DatabaseConfigurationError
      );
      await expect(checkPostgisHealth(defaultPublicSingleton)).rejects.toThrow(
        /Default public Prisma singleton/
      );
      await expect(checkPostgisHealth(c1, { timeoutMs: 0 })).rejects.toThrow(
        DatabaseConfigurationError
      );
    });

    it("verifies checkDatabaseHealth probes all explicit pools cleanly and fails closed on SQL error or never-resolving timeout", async () => {
      const app = makeStub();
      const auth = makeStub();
      const admin = makeStub();

      expect(await checkDatabaseHealth([app, auth, admin])).toBe(true);
      expect(await checkDatabaseHealth({ appPrisma: app, authPrisma: auth, adminPrisma: admin })).toBe(true);

      const failingAuth = makeStub(() => Promise.reject(new Error("connection lost")));
      expect(await checkDatabaseHealth([app, failingAuth, admin])).toBe(false);

      const unhandledSpy = vi.fn();
      process.on("unhandledRejection", unhandledSpy);
      try {
        const hungAdmin = makeStub(() => new Promise(() => {}));
        expect(await checkDatabaseHealth([app, auth, hungAdmin], { timeoutMs: 100 })).toBe(false);

        const lateRejectPostgis = makeStub(
          () =>
            new Promise((_res, reject) => {
              setTimeout(() => reject(new Error("late postgis fail")), 140);
            })
        );
        expect(await checkPostgisHealth(lateRejectPostgis, { timeoutMs: 100 })).toEqual({
          available: false,
        });
        await new Promise((r) => setTimeout(r, 80));
        expect(unhandledSpy).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandledSpy);
      }

      const validPostgis = makeStub(() => Promise.resolve([{ version: "3.4 USE_GEOS=1" }]));
      expect(await checkPostgisHealth(validPostgis)).toEqual({
        available: true,
        version: "3.4 USE_GEOS=1",
      });
    });

    it("determines Redis readiness requiredness accurately from runtime configuration", () => {
      const baseEnv = {
        NODE_ENV: "development" as const,
        REDIS_URL: undefined,
        REDIS_SENTINEL_HOSTS: undefined,
        REDIS_PASSWORD: undefined,
        REDIS_TLS_ENABLED: false,
        REDIS_HOST: "127.0.0.1",
      };

      expect(isRedisReadinessRequired(baseEnv)).toBe(false);
      expect(isRedisReadinessRequired({ ...baseEnv, NODE_ENV: "production" })).toBe(true);
      expect(isRedisReadinessRequired({ ...baseEnv, REDIS_URL: "redis://127.0.0.1:6379" })).toBe(true);
      expect(isRedisReadinessRequired({ ...baseEnv, REDIS_SENTINEL_HOSTS: "10.0.0.1:26379" })).toBe(true);
      expect(isRedisReadinessRequired({ ...baseEnv, REDIS_PASSWORD: "secret" })).toBe(true);
      expect(isRedisReadinessRequired({ ...baseEnv, REDIS_TLS_ENABLED: true })).toBe(true);
      expect(isRedisReadinessRequired({ ...baseEnv, REDIS_HOST: "redis.internal" })).toBe(true);
    });
  });
});
