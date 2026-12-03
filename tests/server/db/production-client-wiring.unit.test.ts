/**
 * My Travelroad — Unit Tests for Fail-Closed Runtime Client Wiring & Startup Identity Verification
 * (TASK 02-B2-C)
 */

import { describe, it, expect, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import request from "supertest";
import { createApp } from "../../../src/server/app";
import { createApiRouter } from "../../../src/server/routes";
import { createAuthRouter } from "../../../src/server/routes/auth.routes";
import { createHealthRouter } from "../../../src/server/routes/health.routes";
import { createDestinationRouter } from "../../../src/server/destinations/destination.routes";
import { createAdminDestinationRouter } from "../../../src/server/destinations/admin-destination.routes";
import { DestinationService } from "../../../src/server/destinations/destination.service";
import { createAuthenticateMiddleware } from "../../../src/server/middleware/authenticate";
import { registerTouristAccount } from "../../../src/server/services/registration.service";
import { authenticateLogin } from "../../../src/server/services/login.service";
import { SessionService } from "../../../src/server/services/session.service";
import { bootstrap } from "../../../src/server/index";
import {
  connectDatabase,
  disconnectDatabase,
  prisma as defaultPublicSingleton,
  resolveDistinctRolePrismaClient,
} from "../../../src/lib/db";
import { DatabaseConfigurationError } from "../../../src/lib/runtime-clients";

function makeMockPrismaClient(label: string): PrismaClient {
  return {
    _label: label,
    $connect: vi.fn().mockResolvedValue(undefined),
    $disconnect: vi.fn().mockResolvedValue(undefined),
    $queryRaw: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
    $transaction: vi.fn(),
    account: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() },
    destination: { findUnique: vi.fn() },
  } as unknown as PrismaClient;
}

describe("Production Runtime Database Client Wiring & Fail-Closed Enforcement (TASK 02-B2-C)", () => {
  describe("Explicit Router, App, Middleware & Service Client Dependencies", () => {
    it("rejects missing prismaClient, authPrismaClient, or adminPrismaClient in createApp and createApiRouter", () => {
      const appClient = makeMockPrismaClient("app");
      const authClient = makeMockPrismaClient("auth");
      const adminClient = makeMockPrismaClient("admin");

      expect(() => createApp({} as any)).toThrow(DatabaseConfigurationError);
      expect(() =>
        createApp({ authPrismaClient: authClient, adminPrismaClient: adminClient } as any)
      ).toThrow(/prismaClient/);
      expect(() =>
        createApp({ prismaClient: appClient, adminPrismaClient: adminClient } as any)
      ).toThrow(/authPrismaClient/);
      expect(() =>
        createApp({ prismaClient: appClient, authPrismaClient: authClient } as any)
      ).toThrow(/adminPrismaClient/);

      expect(() => createApiRouter({} as any)).toThrow(DatabaseConfigurationError);
      expect(() =>
        createApiRouter({ prismaClient: appClient, adminPrismaClient: adminClient } as any)
      ).toThrow(/authPrismaClient/);
      expect(() =>
        createApiRouter({ prismaClient: appClient, authPrismaClient: authClient } as any)
      ).toThrow(/adminPrismaClient/);
      expect(() =>
        createApiRouter({ authPrismaClient: authClient, adminPrismaClient: adminClient } as any)
      ).toThrow(/prismaClient/);
    });

    it("rejects missing role clients and primary-client substitution across individual routers and middleware", () => {
      const appClient = makeMockPrismaClient("app");
      const authClient = makeMockPrismaClient("auth");
      const adminClient = makeMockPrismaClient("admin");

      // Public destination & health routers strictly require explicit role clients
      expect(() => createDestinationRouter({} as any)).toThrow(/prismaClient/);
      expect(() => createHealthRouter({} as any)).toThrow(/prismaClient/);
      expect(() => createHealthRouter(appClient as any)).toThrow(/prismaClient/);
      expect(() =>
        createHealthRouter({ prismaClient: appClient, authPrismaClient: authClient } as any)
      ).toThrow(/adminPrismaClient/);
      expect(() =>
        createHealthRouter({ prismaClient: appClient, adminPrismaClient: adminClient } as any)
      ).toThrow(/authPrismaClient/);

      // Auth router rejects omitted authPrismaClient and rejects primary prismaClient substitution
      expect(() => createAuthRouter({} as any)).toThrow(/authPrismaClient/);
      expect(() => createAuthRouter({ prismaClient: appClient } as any)).toThrow(
        /cannot substitute 'prismaClient'/
      );

      // Admin destination router requires BOTH adminPrismaClient and authPrismaClient and rejects prismaClient substitution
      expect(() => createAdminDestinationRouter({} as any)).toThrow(/adminPrismaClient/);
      expect(() =>
        createAdminDestinationRouter({ adminPrismaClient: adminClient } as any)
      ).toThrow(/authPrismaClient/);
      expect(() =>
        createAdminDestinationRouter({ authPrismaClient: authClient } as any)
      ).toThrow(/adminPrismaClient/);
      expect(() =>
        createAdminDestinationRouter({ prismaClient: appClient, authPrismaClient: authClient } as any)
      ).toThrow(/cannot substitute 'prismaClient'/);

      // Auth middleware & services require explicit client
      expect(() => createAuthenticateMiddleware(undefined as any)).toThrow(/dbClient/);
      expect(() => new DestinationService(undefined as any)).toThrow(/prismaClient/);
    });

    it("rejects async service calls when explicit PrismaClient is missing or is the default singleton", async () => {
      const fakeRegInput = {
        email: "user@example.com",
        password: "StrongPassword123!",
        displayName: "Test User",
        handle: "test_user",
        preferredLanguage: "en" as const,
      };
      const fakeLoginInput = {
        email: "user@example.com",
        password: "StrongPassword123!",
      };
      const sessionService = new SessionService({} as any);

      await expect(registerTouristAccount(fakeRegInput, undefined as any)).rejects.toThrow(
        /prismaClient/
      );
      await expect(
        registerTouristAccount(fakeRegInput, defaultPublicSingleton)
      ).rejects.toThrow(/Default public Prisma singleton/);

      await expect(authenticateLogin(fakeLoginInput, undefined as any)).rejects.toThrow(
        /prismaClient/
      );
      await expect(
        authenticateLogin(fakeLoginInput, defaultPublicSingleton)
      ).rejects.toThrow(/Default public Prisma singleton/);

      await expect(
        sessionService.rotateRefreshSession("rt_family.token", {}, undefined as any)
      ).rejects.toThrow(/prismaClient/);
      await expect(
        sessionService.rotateRefreshSession("rt_family.token", {}, defaultPublicSingleton)
      ).rejects.toThrow(/Default public Prisma singleton/);
    });

    it("rejects reusing the same PrismaClient across public, auth, and admin boundaries", () => {
      const c1 = makeMockPrismaClient("c1");
      const c2 = makeMockPrismaClient("c2");

      expect(() =>
        createApp({ prismaClient: c1, authPrismaClient: c1, adminPrismaClient: c2 })
      ).toThrow(/distinct PrismaClient instances/);

      expect(() =>
        createApp({ prismaClient: c1, authPrismaClient: c2, adminPrismaClient: c1 })
      ).toThrow(/distinct PrismaClient instances/);

      expect(() =>
        createApp({ prismaClient: c1, authPrismaClient: c2, adminPrismaClient: c2 })
      ).toThrow(/distinct PrismaClient instances/);

      expect(() =>
        createAdminDestinationRouter({ adminPrismaClient: c1, authPrismaClient: c1 })
      ).toThrow(/distinct 'adminPrismaClient' and 'authPrismaClient'/);
    });

    it("prevents default public Prisma singleton from silently replacing role clients or passing role guards", () => {
      const baseUrl = "postgresql://app_user_login:secret@127.0.0.1:5432/mytravelroad_test";
      expect(resolveDistinctRolePrismaClient(undefined, baseUrl, "authPrisma")).toBeUndefined();
      expect(resolveDistinctRolePrismaClient("   ", baseUrl, "adminPrisma")).toBeUndefined();
      expect(resolveDistinctRolePrismaClient(baseUrl, baseUrl, "authPrisma")).toBeUndefined();

      const distinctApp = makeMockPrismaClient("app");
      const distinctAuth = makeMockPrismaClient("auth");
      const distinctAdmin = makeMockPrismaClient("admin");

      expect(() =>
        createApp({
          prismaClient: distinctApp,
          authPrismaClient: defaultPublicSingleton,
          adminPrismaClient: distinctAdmin,
        })
      ).toThrow(/Default public Prisma singleton/);

      expect(() =>
        createApp({
          prismaClient: distinctApp,
          authPrismaClient: distinctAuth,
          adminPrismaClient: defaultPublicSingleton,
        })
      ).toThrow(/Default public Prisma singleton/);

      expect(() =>
        createAuthRouter({ authPrismaClient: defaultPublicSingleton })
      ).toThrow(/Default public Prisma singleton/);

      expect(() =>
        createAdminDestinationRouter({
          adminPrismaClient: defaultPublicSingleton,
          authPrismaClient: distinctAuth,
        })
      ).toThrow(/Default public Prisma singleton/);

      expect(() => createAuthenticateMiddleware(defaultPublicSingleton)).toThrow(
        /Default public Prisma singleton/
      );

      expect(() =>
        createHealthRouter({
          prismaClient: defaultPublicSingleton,
          authPrismaClient: distinctAuth,
          adminPrismaClient: distinctAdmin,
        })
      ).toThrow(/Default public Prisma singleton/);
    });

    it("does not leak database identities or role names in /health or /health/ready responses", async () => {
      const appClient = makeMockPrismaClient("app");
      const authClient = makeMockPrismaClient("auth");
      const adminClient = makeMockPrismaClient("admin");

      const app = createApp({
        prismaClient: appClient,
        authPrismaClient: authClient,
        adminPrismaClient: adminClient,
      });

      const okRes = await request(app).get("/health/ready").expect(200);
      const okJson = JSON.stringify(okRes.body);
      expect(okJson).not.toContain("app_user");
      expect(okJson).not.toContain("auth_service");
      expect(okJson).not.toContain("admin_service");
      expect(okJson).not.toContain("migration_owner");

      const failingAppClient = {
        $queryRaw: vi.fn().mockRejectedValue(
          new Error(
            "FATAL: role app_user_login failed on postgresql://app_user_login:SecretPass_789@db.example.com:5432/prod"
          )
        ),
      } as unknown as PrismaClient;

      const failApp = createApp({
        prismaClient: failingAppClient,
        authPrismaClient: authClient,
        adminPrismaClient: adminClient,
      });
      const errRes = await request(failApp).get("/health/ready").expect(503);
      const errJson = JSON.stringify(errRes.body);
      expect(errJson).not.toContain("SecretPass_789");
      expect(errJson).not.toContain("app_user_login");
      expect(errJson).not.toContain("db.example.com");

      const failingAuthApp = createApp({
        prismaClient: appClient,
        authPrismaClient: {
          $queryRaw: vi.fn().mockRejectedValue(new Error("auth_service_login AuthSecret_321 failed")),
        } as unknown as PrismaClient,
        adminPrismaClient: adminClient,
      });
      const authFailRes = await request(failingAuthApp).get("/api/v1/health/ready").expect(503);
      expect(JSON.stringify(authFailRes.body)).not.toContain("AuthSecret_321");
      expect(JSON.stringify(authFailRes.body)).not.toContain("auth_service_login");
    });
  });

  describe("Startup Validation, Live PG Identity Proof & Bootstrap Safety", () => {
    const validDevEnv = {
      NODE_ENV: "development",
      PORT: "4000",
      JWT_SECRET: "a_test_jwt_secret_that_is_at_least_32_characters_long",
      DATABASE_URL: "postgresql://app_user_login:SecretApp_123@127.0.0.1:5432/mytravelroad_test",
      DATABASE_AUTH_URL:
        "postgresql://auth_service_login:SecretAuth_456@127.0.0.1:5432/mytravelroad_test",
      DATABASE_ADMIN_URL:
        "postgresql://admin_service_login:SecretAdmin_789@127.0.0.1:5432/mytravelroad_test",
    };

    it("rejects superuser or migration_owner runtime identities and server-side identity mismatches, disconnecting cleanly without leaking passwords", async () => {
      const disconnected: string[] = [];
      const makeStubFactory = () => (url: string) =>
        ({
          _url: url,
          $connect: vi.fn().mockResolvedValue(undefined),
          $disconnect: vi.fn().mockImplementation(async () => {
            disconnected.push(url);
          }),
        }) as unknown as PrismaClient;

      // 1. Server resolves a pool to superuser (rolsuper=true) -> fails & disconnects all 3 clients
      disconnected.length = 0;
      await expect(
        connectDatabase(validDevEnv, {
          clientFactory: makeStubFactory(),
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
            rolsuper: roleKey === "admin",
          }),
        })
      ).rejects.toThrow(/superuser role/);
      expect(disconnected).toHaveLength(3);

      // 2. Server resolves a pool to migration_owner -> fails & disconnects all 3
      disconnected.length = 0;
      await expect(
        connectDatabase(validDevEnv, {
          clientFactory: makeStubFactory(),
          identityExecutor: async (_client, roleKey) => ({
            currentUser: roleKey === "auth" ? "migration_owner" : `${roleKey}_user_login`,
            sessionUser: roleKey === "auth" ? "migration_owner" : `${roleKey}_user_login`,
            rolsuper: false,
          }),
        })
      ).rejects.toThrow(/must not execute as 'migration_owner'/);
      expect(disconnected).toHaveLength(3);

      // 3. Server maps auth client onto app_user_login -> fails identity verification & disconnects cleanly
      disconnected.length = 0;
      let errMsg = "";
      try {
        await connectDatabase(validDevEnv, {
          clientFactory: makeStubFactory(),
          identityExecutor: async (_client, roleKey) => ({
            currentUser: roleKey === "admin" ? "admin_service_login" : "app_user_login",
            sessionUser: roleKey === "admin" ? "admin_service_login" : "app_user_login",
            rolsuper: false,
          }),
        });
      } catch (e) {
        errMsg = (e as Error).message;
      }
      expect(errMsg).toMatch(/expected PostgreSQL identity 'auth_service_login'/);
      expect(errMsg).not.toContain("SecretApp_123");
      expect(errMsg).not.toContain("SecretAuth_456");
      expect(errMsg).not.toContain("SecretAdmin_789");
      expect(disconnected).toHaveLength(3);

      // 4. Valid distinct non-superuser identities succeed and disconnect cleans up
      const connected = await connectDatabase(validDevEnv, {
        clientFactory: makeStubFactory(),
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
      });
      expect(connected.identities.app.currentUser).toBe("app_user_login");
      expect(connected.identities.auth.currentUser).toBe("auth_service_login");
      expect(connected.identities.admin.currentUser).toBe("admin_service_login");
      await disconnectDatabase();
    });

    it("fails bootstrap before binding HTTP listener when role configuration is missing, uses superuser, or reuses roles", async () => {
      const baseBootEnv = {
        NODE_ENV: "test",
        PORT: "4000",
        JWT_SECRET: "a_test_jwt_secret_that_is_at_least_32_characters_long",
        DATABASE_URL: "postgresql://app_user_login:BootSecret1@127.0.0.1:5432/mytravelroad_test",
        DATABASE_AUTH_URL:
          "postgresql://auth_service_login:BootSecret2@127.0.0.1:5432/mytravelroad_test",
        DATABASE_ADMIN_URL:
          "postgresql://admin_service_login:BootSecret3@127.0.0.1:5432/mytravelroad_test",
      };

      const { DATABASE_AUTH_URL: _omitAuth, ...missingAuthEnv } = baseBootEnv;
      await expect(
        bootstrap({
          env: missingAuthEnv,
          exitOnFailure: false,
          registerSignalHandlers: false,
        })
      ).rejects.toThrow(/DATABASE_AUTH_URL is required/);

      let superBootMsg = "";
      try {
        await bootstrap({
          env: {
            ...baseBootEnv,
            DATABASE_ADMIN_URL: "postgresql://postgres:LeakCheck999@127.0.0.1:5432/mytravelroad_test",
          },
          exitOnFailure: false,
          registerSignalHandlers: false,
        });
      } catch (e) {
        superBootMsg = (e as Error).message;
      }
      expect(superBootMsg).toMatch(/superuser role/);
      expect(superBootMsg).not.toContain("LeakCheck999");

      await expect(
        bootstrap({
          env: {
            ...baseBootEnv,
            DATABASE_ADMIN_URL:
              "postgresql://migration_owner:LeakCheck999@127.0.0.1:5432/mytravelroad_test",
          },
          exitOnFailure: false,
          registerSignalHandlers: false,
        })
      ).rejects.toThrow(/must not use migration_owner/);
    });
  });
});
