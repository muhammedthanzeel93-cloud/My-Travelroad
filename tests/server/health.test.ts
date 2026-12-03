/**
 * Tests for Health and Bounded Multi-Pool Readiness Endpoints (src/server/routes/health.routes.ts)
 */

import { describe, it, expect, vi } from "vitest";
import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { createApp, type AppOptions } from "../../src/server/app";
import { createHealthRouter } from "../../src/server/routes/health.routes";
import { prisma as defaultPublicSingleton } from "../../src/lib/db";
import { DatabaseConfigurationError } from "../../src/lib/runtime-clients";

const HEALTH_ENDPOINTS = ["/health/ready", "/api/v1/health/ready"] as const;
const LIVENESS_ENDPOINTS = ["/health", "/api/v1/health"] as const;

const makeStubClient = (
  impl: () => Promise<unknown> = () => Promise.resolve([{ "?column?": 1 }])
) => ({ $queryRaw: vi.fn().mockImplementation(impl) }) as unknown as PrismaClient;

const createTestHealthApp = (overrides: Partial<AppOptions> = {}) =>
  createApp({
    prismaClient: overrides.prismaClient ?? makeStubClient(),
    authPrismaClient: overrides.authPrismaClient ?? makeStubClient(),
    adminPrismaClient: overrides.adminPrismaClient ?? makeStubClient(),
    ...overrides,
  });

function makeFailingSecretClient(roleHint: string, password: string): PrismaClient {
  return {
    $queryRaw: vi
      .fn()
      .mockRejectedValue(
        new Error(
          `FATAL: password authentication failed for user '${roleHint}' at postgresql://${roleHint}:${password}@10.0.0.5:5432/production`
        )
      ),
  } as unknown as PrismaClient;
}

function assertSanitizedUnavailableBody(
  body: Record<string, unknown>,
  expectedMessage: string,
  forbiddenTokens: string[] = []
): void {
  expect(body).toEqual({
    success: false,
    error: {
      code: "SERVICE_UNAVAILABLE",
      message: expectedMessage,
      requestId: expect.any(String),
      timestamp: expect.any(String),
    },
  });

  const rawBody = JSON.stringify(body);
  for (const baseSecret of [
    "FATAL",
    "app_user_login",
    "auth_service_login",
    "admin_service_login",
    "migration_owner",
    "stack",
    ...forbiddenTokens,
  ]) {
    expect(rawBody).not.toContain(baseSecret);
  }
}

describe("Health & Multi-Pool Bounded Readiness Probes", () => {
  it("preserves GET /health and GET /api/v1/health as fast liveness probes without calling DB or Redis", async () => {
    const appClient = makeStubClient();
    const authClient = makeStubClient();
    const adminClient = makeStubClient();
    const store = { ping: vi.fn().mockResolvedValue(true) } as any;

    const app = createTestHealthApp({
      prismaClient: appClient,
      authPrismaClient: authClient,
      adminPrismaClient: adminClient,
      sessionStore: store,
      includeRedisReadinessProbe: true,
    });

    for (const path of LIVENESS_ENDPOINTS) {
      const response = await request(app).get(path);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        data: {
          status: "ok",
          uptime: expect.any(Number),
          timestamp: expect.any(String),
        },
      });
      expect(response.headers["x-request-id"]).toBeDefined();
    }

    expect((appClient as any).$queryRaw).not.toHaveBeenCalled();
    expect((authClient as any).$queryRaw).not.toHaveBeenCalled();
    expect((adminClient as any).$queryRaw).not.toHaveBeenCalled();
    expect(store.ping).not.toHaveBeenCalled();
  });

  it("returns 200 OK on both health mounts only when all three DB pools succeed and omits Redis when not configured", async () => {
    const appClient = makeStubClient();
    const authClient = makeStubClient();
    const adminClient = makeStubClient();
    const unconfiguredStore = { ping: vi.fn().mockResolvedValue(true) } as any;

    const app = createTestHealthApp({
      prismaClient: appClient,
      authPrismaClient: authClient,
      adminPrismaClient: adminClient,
      sessionStore: unconfiguredStore,
      includeRedisReadinessProbe: false,
    });

    for (const path of HEALTH_ENDPOINTS) {
      const response = await request(app).get(path);
      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        success: true,
        data: {
          status: "ready",
          database: "connected",
          timestamp: expect.any(String),
        },
      });
      expect(response.body.data.redis).toBeUndefined();
    }

    expect((appClient as any).$queryRaw).toHaveBeenCalledTimes(2);
    expect((authClient as any).$queryRaw).toHaveBeenCalledTimes(2);
    expect((adminClient as any).$queryRaw).toHaveBeenCalledTimes(2);
    expect(unconfiguredStore.ping).not.toHaveBeenCalled();
  });

  it("returns sanitized 503 on both mounts when app, auth, or admin database pool individually fails", async () => {
    const failingSlots = [
      { key: "prismaClient" as const, roleHint: "app_user_login", secret: "AppSecret_111" },
      { key: "authPrismaClient" as const, roleHint: "auth_service_login", secret: "AuthSecret_222" },
      { key: "adminPrismaClient" as const, roleHint: "admin_service_login", secret: "AdminSecret_333" },
    ];

    for (const slot of failingSlots) {
      const failingApp = createTestHealthApp({
        [slot.key]: makeFailingSecretClient(slot.roleHint, slot.secret),
      });

      for (const path of HEALTH_ENDPOINTS) {
        const response = await request(failingApp).get(path);
        expect(response.status).toBe(503);
        assertSanitizedUnavailableBody(
          response.body,
          "Database readiness check failed",
          [slot.secret, "10.0.0.5"]
        );
      }
    }
  });

  it("probes Redis on both mounts when configured as required and returns 503 if unavailable or throwing", async () => {
    const okStore = { ping: vi.fn().mockResolvedValue(true) } as any;
    const readyApp = createTestHealthApp({
      sessionStore: okStore,
      includeRedisReadinessProbe: true,
    });

    for (const path of HEALTH_ENDPOINTS) {
      const okRes = await request(readyApp).get(path);
      expect(okRes.status).toBe(200);
      expect(okRes.body.data).toMatchObject({
        status: "ready",
        database: "connected",
        redis: "connected",
      });
    }

    const falseStore = { ping: vi.fn().mockResolvedValue(false) } as any;
    const falseApp = createTestHealthApp({
      sessionStore: falseStore,
      includeRedisReadinessProbe: true,
    });
    for (const path of HEALTH_ENDPOINTS) {
      const failRes = await request(falseApp).get(path);
      expect(failRes.status).toBe(503);
      assertSanitizedUnavailableBody(failRes.body, "Redis readiness check failed");
    }

    const throwingStore = {
      ping: vi.fn().mockRejectedValue(new Error("rediss://default:RedisSecret_777@cache.internal:6380 ECONNREFUSED")),
    } as any;
    const throwingApp = createTestHealthApp({
      sessionStore: throwingStore,
      includeRedisReadinessProbe: true,
    });
    for (const path of HEALTH_ENDPOINTS) {
      const errRes = await request(throwingApp).get(path);
      expect(errRes.status).toBe(503);
      assertSanitizedUnavailableBody(errRes.body, "Redis readiness check failed", [
        "RedisSecret_777",
        "cache.internal",
      ]);
    }
  });

  it("bounds never-resolving database and Redis probes to configured timeout without leaking unhandled rejections", async () => {
    const unhandledListener = vi.fn();
    process.on("unhandledRejection", unhandledListener);

    try {
      // 1. Never-resolving probe on each DB slot independently times out around 100ms -> 503
      const neverResolving = () => new Promise<unknown>(() => {});
      for (const slot of ["prismaClient", "authPrismaClient", "adminPrismaClient"] as const) {
        const timedOutApp = createTestHealthApp({
          [slot]: makeStubClient(neverResolving),
          readinessTimeoutMs: 100,
        });

        for (const path of HEALTH_ENDPOINTS) {
          const startedAt = Date.now();
          const res = await request(timedOutApp).get(path);
          const elapsedMs = Date.now() - startedAt;

          expect(res.status).toBe(503);
          expect(elapsedMs).toBeLessThan(2000);
          assertSanitizedUnavailableBody(res.body, "Database readiness check failed", [
            "timed out",
          ]);
        }
      }

      // 2. Never-resolving Redis ping times out around 100ms -> 503
      const hungRedisApp = createTestHealthApp({
        sessionStore: { ping: vi.fn().mockImplementation(() => new Promise<boolean>(() => {})) } as any,
        includeRedisReadinessProbe: true,
        readinessTimeoutMs: 100,
      });

      for (const path of HEALTH_ENDPOINTS) {
        const res = await request(hungRedisApp).get(path);
        expect(res.status).toBe(503);
        assertSanitizedUnavailableBody(res.body, "Redis readiness check failed", ["timed out"]);
      }

      // 3. Delayed rejection firing AFTER timeout must not trigger unhandledRejection
      const lateRejectClient = makeStubClient(
        () =>
          new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error("late failure post-timeout")), 140);
          })
      );
      const lateRejectApp = createTestHealthApp({
        authPrismaClient: lateRejectClient,
        readinessTimeoutMs: 100,
      });

      const lateRes = await request(lateRejectApp).get("/health/ready");
      expect(lateRes.status).toBe(503);
      await new Promise((r) => setTimeout(r, 80));
      expect(unhandledListener).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandledListener);
    }
  });

  it("handles concurrent healthy and timed-out readiness probes predictably in parallel", async () => {
    const delayedHealthyApp = createTestHealthApp({
      prismaClient: makeStubClient(
        () => new Promise((r) => setTimeout(() => r([{ "?column?": 1 }]), 15))
      ),
      authPrismaClient: makeStubClient(
        () => new Promise((r) => setTimeout(() => r([{ "?column?": 1 }]), 15))
      ),
      adminPrismaClient: makeStubClient(
        () => new Promise((r) => setTimeout(() => r([{ "?column?": 1 }]), 15))
      ),
      sessionStore: {
        ping: vi.fn().mockImplementation(() => new Promise<boolean>((r) => setTimeout(() => r(true), 15))),
      } as any,
      includeRedisReadinessProbe: true,
      readinessTimeoutMs: 150,
    });

    const okResponses = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        request(delayedHealthyApp).get(HEALTH_ENDPOINTS[i % 2])
      )
    );
    for (const res of okResponses) {
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("ready");
    }

    // Parallel failing probes finish in bounded ~100ms (not 4x sequential)
    const hungAllApp = createTestHealthApp({
      prismaClient: makeStubClient(() => new Promise(() => {})),
      authPrismaClient: makeStubClient(() => new Promise(() => {})),
      adminPrismaClient: makeStubClient(() => new Promise(() => {})),
      sessionStore: { ping: vi.fn().mockImplementation(() => new Promise(() => {})) } as any,
      includeRedisReadinessProbe: true,
      dbReadinessTimeoutMs: 100,
      redisReadinessTimeoutMs: 100,
    });

    const start = Date.now();
    const failResponses = await Promise.all([
      request(hungAllApp).get("/health/ready"),
      request(hungAllApp).get("/api/v1/health/ready"),
      request(hungAllApp).get("/health/ready"),
    ]);
    const totalMs = Date.now() - start;

    expect(totalMs).toBeLessThan(1500);
    for (const res of failResponses) {
      expect(res.status).toBe(503);
      assertSanitizedUnavailableBody(res.body, "Database readiness check failed");
    }
  });

  it("rejects missing, singleton, duplicate clients, or invalid readiness timeouts synchronously in createHealthRouter", () => {
    const appClient = makeStubClient();
    const authClient = makeStubClient();
    const adminClient = makeStubClient();

    expect(() => createHealthRouter({} as any)).toThrow(DatabaseConfigurationError);
    expect(() => createHealthRouter(appClient as any)).toThrow(DatabaseConfigurationError);
    expect(() =>
      createHealthRouter({ prismaClient: appClient, authPrismaClient: authClient } as any)
    ).toThrow(/adminPrismaClient/);
    expect(() =>
      createHealthRouter({
        prismaClient: defaultPublicSingleton,
        authPrismaClient: authClient,
        adminPrismaClient: adminClient,
      })
    ).toThrow(/Default public Prisma singleton/);
    expect(() =>
      createHealthRouter({
        prismaClient: appClient,
        authPrismaClient: appClient,
        adminPrismaClient: adminClient,
      })
    ).toThrow(/distinct PrismaClient instances/);

    for (const badTimeout of [0, -10, 99, 30_001, 150.5, Number.NaN, "1000" as any]) {
      expect(() =>
        createHealthRouter({
          prismaClient: appClient,
          authPrismaClient: authClient,
          adminPrismaClient: adminClient,
          readinessTimeoutMs: badTimeout,
        })
      ).toThrow(DatabaseConfigurationError);
    }

    expect(() =>
      createHealthRouter({
        prismaClient: appClient,
        authPrismaClient: authClient,
        adminPrismaClient: adminClient,
        includeRedisProbe: true,
        sessionStore: {} as any,
      })
    ).toThrow(DatabaseConfigurationError);
  });
});
