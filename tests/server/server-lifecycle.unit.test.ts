/**
 * My Travelroad — Startup Failure, Bounded Drain & Graceful Shutdown Fault-Injection Tests
 * (TASK 02-B2-E2: LFC-02 & LFC-03)
 */

import http from "node:http";
import net from "node:net";
import { describe, it, expect, vi, afterEach } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Redis as RedisInstance } from "ioredis";
import request from "supertest";
import {
  bootstrap,
  cleanupStartupResources,
  type StartupRollbackCleanupResult,
} from "../../src/server/index";
import { logger } from "../../src/config/logger";
import {
  connectDatabase,
  disconnectDatabase,
  hasActiveRuntimeClients,
  type ConnectedRuntimeClients,
} from "../../src/lib/db";
import {
  RedisSessionStore,
  disconnectRedis,
  disconnectRedisClient,
  getRedisClient,
} from "../../src/server/redis";

const VALID_TEST_ENV = {
  NODE_ENV: "test",
  PORT: "4000",
  JWT_SECRET: "a_test_jwt_secret_that_is_at_least_32_characters_long",
  CORS_ALLOWED_ORIGINS: "http://localhost:3000",
  DATABASE_URL:
    "postgresql://app_user_login:BootSecretApp_1@127.0.0.1:5432/mytravelroad_test",
  DATABASE_AUTH_URL:
    "postgresql://auth_service_login:BootSecretAuth_2@127.0.0.1:5432/mytravelroad_test",
  DATABASE_ADMIN_URL:
    "postgresql://admin_service_login:BootSecretAdmin_3@127.0.0.1:5432/mytravelroad_test",
};

function makeMockPrismaClient(
  label: string,
  overrides: Partial<{
    $connect: () => Promise<void>;
    $disconnect: () => Promise<void>;
    $queryRaw: () => Promise<unknown>;
  }> = {}
): PrismaClient {
  return {
    _label: label,
    $connect: overrides.$connect ?? vi.fn().mockResolvedValue(undefined),
    $disconnect: overrides.$disconnect ?? vi.fn().mockResolvedValue(undefined),
    $queryRaw:
      overrides.$queryRaw ?? vi.fn().mockResolvedValue([{ "?column?": 1 }]),
    account: { findUnique: vi.fn() },
    destination: { findUnique: vi.fn() },
  } as unknown as PrismaClient;
}

function makeMockRuntimeBundle(
  overrides: {
    app?: Partial<{ $connect: () => Promise<void>; $disconnect: () => Promise<void>; $queryRaw: () => Promise<unknown> }>;
    auth?: Partial<{ $connect: () => Promise<void>; $disconnect: () => Promise<void>; $queryRaw: () => Promise<unknown> }>;
    admin?: Partial<{ $connect: () => Promise<void>; $disconnect: () => Promise<void>; $queryRaw: () => Promise<unknown> }>;
  } = {}
): ConnectedRuntimeClients {
  return {
    appPrisma: makeMockPrismaClient("app", overrides.app),
    authPrisma: makeMockPrismaClient("auth", overrides.auth),
    adminPrisma: makeMockPrismaClient("admin", overrides.admin),
    identities: {
      app: { currentUser: "app_user_login", sessionUser: "app_user_login", rolsuper: false },
      auth: {
        currentUser: "auth_service_login",
        sessionUser: "auth_service_login",
        rolsuper: false,
      },
      admin: {
        currentUser: "admin_service_login",
        sessionUser: "admin_service_login",
        rolsuper: false,
      },
    },
  };
}

function makeMockRedisClient(
  overrides: Partial<{
    status: string;
    quit: () => Promise<string>;
    disconnect: () => void;
    ping: () => Promise<string>;
  }> = {}
): RedisInstance {
  return {
    status: overrides.status ?? "ready",
    quit: overrides.quit ?? vi.fn().mockResolvedValue("OK"),
    disconnect: overrides.disconnect ?? vi.fn(),
    ping: overrides.ping ?? vi.fn().mockResolvedValue("PONG"),
  } as unknown as RedisInstance;
}

describe("Server Startup Cleanup, Idempotent Drain & Shutdown Lifecycle (TASK 02-B2-E2)", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await disconnectDatabase().catch(() => {});
    await disconnectRedis().catch(() => {});
  });

  it("cleans up already-created pools during partial connectDatabase initialization and survives rollback errors", async () => {
    const createdDisconnects: string[] = [];

    // 1. Factory throws synchronously after allocating pool #1 and pool #2 -> first two disconnect cleanly
    let factoryCount = 0;
    await expect(
      connectDatabase(VALID_TEST_ENV, {
        clientFactory: (url) => {
          factoryCount += 1;
          if (factoryCount === 3) {
            throw new Error(`Factory initialization failure for ${url}`);
          }
          return makeMockPrismaClient(`partial_${factoryCount}`, {
            $disconnect: vi.fn().mockImplementation(async () => {
              createdDisconnects.push(`pool_${createdDisconnects.length + 1}`);
            }),
          });
        },
      })
    ).rejects.toThrow(/DATABASE STARTUP VERIFICATION FAILED/);
    expect(createdDisconnects).toHaveLength(2);
    expect(hasActiveRuntimeClients()).toBe(false);

    // 2. Pool #1/$disconnect rejects during $connect failure rollback -> pools #2 & #3 still disconnect
    let callIdx = 0;
    const pool2Disconnect = vi.fn().mockResolvedValue(undefined);
    const pool3Disconnect = vi.fn().mockResolvedValue(undefined);
    await expect(
      connectDatabase(VALID_TEST_ENV, {
        clientFactory: () => {
          callIdx += 1;
          if (callIdx === 1) {
            return makeMockPrismaClient("p1", {
              $disconnect: vi.fn().mockRejectedValue(new Error("disconnect failure on p1")),
            });
          }
          if (callIdx === 2) {
            return makeMockPrismaClient("p2", { $disconnect: pool2Disconnect });
          }
          return makeMockPrismaClient("p3", {
            $connect: vi.fn().mockRejectedValue(new Error("connect failed on p3")),
            $disconnect: pool3Disconnect,
          });
        },
      })
    ).rejects.toThrow(/connect failed on p3/);
    expect(pool2Disconnect).toHaveBeenCalledTimes(1);
    expect(pool3Disconnect).toHaveBeenCalledTimes(1);
    expect(hasActiveRuntimeClients()).toBe(false);
  });

  it("disconnects all 3 PG pools (each once) and closes Redis when app.listen fails with EADDRINUSE", async () => {
    // Occupy an ephemeral port on 127.0.0.1 / ::
    const blockingServer = net.createServer();
    await new Promise<void>((resolve) => blockingServer.listen(0, () => resolve()));
    const occupiedPort = (blockingServer.address() as net.AddressInfo).port;

    const customRedis = makeMockRedisClient();
    const customStore = new RedisSessionStore(customRedis);

    let capturedClients: ConnectedRuntimeClients | undefined;
    try {
      await expect(
        bootstrap({
          env: VALID_TEST_ENV,
          port: occupiedPort,
          sessionStore: customStore,
          exitOnFailure: false,
          registerSignalHandlers: false,
          connectDatabaseFn: async (envMap) => {
            capturedClients = await connectDatabase(envMap, {
              clientFactory: (url) => makeMockPrismaClient(url),
              identityExecutor: async (_c, roleKey) => ({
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
            return capturedClients;
          },
        })
      ).rejects.toThrow(/EADDRINUSE|address already in use/i);

      expect(capturedClients).toBeDefined();
      expect((capturedClients!.appPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
      expect((capturedClients!.authPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
      expect((capturedClients!.adminPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
      expect(hasActiveRuntimeClients()).toBe(false);
      expect((customRedis.quit as any)).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve) => blockingServer.close(() => resolve()));
    }

    // Verify exitOnFailure: true invokes process.exit(1) AFTER PG and Redis cleanup
    const blocker2 = net.createServer();
    await new Promise<void>((resolve) => blocker2.listen(0, () => resolve()));
    const occupiedPort2 = (blocker2.address() as net.AddressInfo).port;
    const bundle2 = makeMockRuntimeBundle();
    const redis2 = makeMockRedisClient();
    const store2 = new RedisSessionStore(redis2);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);

    try {
      await expect(
        bootstrap({
          env: VALID_TEST_ENV,
          port: occupiedPort2,
          sessionStore: store2,
          exitOnFailure: true,
          registerSignalHandlers: false,
          connectDatabaseFn: async () => bundle2,
        })
      ).rejects.toThrow();

      expect((bundle2.appPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
      expect((bundle2.authPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
      expect((bundle2.adminPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
      expect((redis2.quit as any)).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      await new Promise<void>((resolve) => blocker2.close(() => resolve()));
    }
  });

  it("cleans up all 3 PG pools (once), resets activeRuntimeClients, and closes Redis when createApp throws during bootstrap", async () => {
    const customRedis = makeMockRedisClient();
    const customStore = new RedisSessionStore(customRedis);
    const sharedClient = makeMockPrismaClient("duplicate_to_fail_createApp");
    const adminClient = makeMockPrismaClient("admin_ok");

    // Populate connectDatabase registry, then make createApp fail via duplicate role instance
    const realClients = await connectDatabase(VALID_TEST_ENV, {
      clientFactory: () => sharedClient,
      identityExecutor: async (_c, roleKey) => ({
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
    }).catch(() => undefined);
    expect(realClients).toBeUndefined(); // because clientFactory returned identical client!

    // Valid 3 distinct clients registered in connectDatabase, then Step 2 returns duplicate auth client to force createApp throw
    let idx = 0;
    const distinctClients = await connectDatabase(VALID_TEST_ENV, {
      clientFactory: () => {
        idx += 1;
        return idx === 3 ? adminClient : makeMockPrismaClient(`pool_${idx}`);
      },
      identityExecutor: async (_c, roleKey) => ({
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
    expect(hasActiveRuntimeClients()).toBe(true);

    const injectedBadBundle: ConnectedRuntimeClients = {
      appPrisma: distinctClients.appPrisma,
      authPrisma: distinctClients.appPrisma, // Forces createApp assertExplicitRuntimeClients failure
      adminPrisma: distinctClients.adminPrisma,
      identities: distinctClients.identities,
    };

    await expect(
      bootstrap({
        env: VALID_TEST_ENV,
        sessionStore: customStore,
        exitOnFailure: false,
        registerSignalHandlers: false,
        connectDatabaseFn: async () => injectedBadBundle,
      })
    ).rejects.toThrow(/distinct PrismaClient instances/);

    expect((distinctClients.appPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((distinctClients.adminPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect(hasActiveRuntimeClients()).toBe(false);
    expect((customRedis.quit as any)).toHaveBeenCalledTimes(1);
  });

  it("closes custom injected sessionStore Redis client cleanly on booted.close() and preserves idempotency", async () => {
    const customRedis = makeMockRedisClient();
    const customStore = new RedisSessionStore(customRedis);
    const bundle = makeMockRuntimeBundle();

    const booted = await bootstrap({
      env: VALID_TEST_ENV,
      port: 0,
      sessionStore: customStore,
      exitOnFailure: false,
      registerSignalHandlers: false,
      connectDatabaseFn: async () => bundle,
    });

    const closeSpy = vi.spyOn(booted.server, "close");

    // Trigger concurrent and subsequent close() calls -> must share single execution
    const [res1, res2] = await Promise.all([booted.close(), booted.close()]);
    const res3 = await booted.close();

    expect(res1).toEqual({
      ok: true,
      exitCode: 0,
      signal: undefined,
      httpClosed: true,
      httpForced: false,
      databaseClosed: true,
      redisClosed: true,
      errors: [],
    });
    expect(res2).toEqual(res1);
    expect(res3).toEqual(res1);

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect((bundle.appPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((bundle.authPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((bundle.adminPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((customRedis.quit as any)).toHaveBeenCalledTimes(1);
  });


  it("drains active slow HTTP connection cleanly while /health/ready & /api/v1/health/ready fail closed with 503 during shutdown", async () => {
    const bundle = makeMockRuntimeBundle();
    const customRedis = makeMockRedisClient();
    const customStore = new RedisSessionStore(customRedis);

    const booted = await bootstrap({
      env: VALID_TEST_ENV,
      port: 0,
      sessionStore: customStore,
      includeRedisReadinessProbe: true,
      exitOnFailure: false,
      registerSignalHandlers: false,
      httpDrainTimeoutMs: 3000,
      connectDatabaseFn: async () => bundle,
    });

    const address = booted.server.address() as net.AddressInfo;
    const baseUrl = `http://127.0.0.1:${address.port}`;

    // Verify readiness initially 200
    await request(baseUrl).get("/health/ready").expect(200);
    await request(baseUrl).get("/api/v1/health/ready").expect(200);

    // Intercept next non-health TCP HTTP request cleanly on server.on("request") using custom slow route at front of stack
    let finishSlowRequest!: () => void;
    let signalSlowArrived!: () => void;
    const slowArrived = new Promise<void>((res) => {
      signalSlowArrived = res;
    });
    const originalListeners = booted.server.listeners("request").slice();
    booted.server.removeAllListeners("request");
    booted.server.on("request", (req, res) => {
      if (req.url === "/_test/slow") {
        signalSlowArrived();
        finishSlowRequest = () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ finished: true }));
        };
        return;
      }
      for (const listener of originalListeners) {
        (listener as (...args: unknown[]) => void)(req, res);
      }
    });

    const slowHttpPromise = new Promise<{ statusCode?: number; body: string }>((resolve, reject) => {
      const req = http.get(`${baseUrl}/_test/slow`, (res) => {
        let body = "";
        res.on("data", (c) => {
          body += String(c);
        });
        res.on("end", () => resolve({ statusCode: res.statusCode, body }));
      });
      req.on("error", reject);
    });

    await slowArrived;

    // Begin shutdown while slow request is active; server stops accepting new connections except already open sockets or supertest?
    // Check readiness directly against booted.app (and open keep-alive socket) while closePromise is draining!
    const closePromise = booted.close();

    // Readiness checks immediately return 503 "Server is shutting down" without invoking DB/Redis probes
    const preReadyCalls = ((bundle.appPrisma.$queryRaw as any).mock.calls as unknown[]).length;
    const [readyDuringDrain1, readyDuringDrain2, liveDuringDrain] = await Promise.all([
      request(booted.app).get("/health/ready"),
      request(booted.app).get("/api/v1/health/ready"),
      request(booted.app).get("/health"),
    ]);
    expect(readyDuringDrain1.status).toBe(503);
    expect(readyDuringDrain2.status).toBe(503);
    expect(liveDuringDrain.status).toBe(200);
    expect(readyDuringDrain1.body.error.message).toBe("Server is shutting down");
    expect(readyDuringDrain2.body.error.message).toBe("Server is shutting down");
    expect(((bundle.appPrisma.$queryRaw as any).mock.calls as unknown[]).length).toBe(preReadyCalls);

    // Finish slow in-flight request inside drain budget -> clean HTTP drain & DB/Redis disconnect
    finishSlowRequest();
    const slowResponse = await slowHttpPromise;
    expect(slowResponse.statusCode).toBe(200);

    const result = await closePromise;
    expect(result).toEqual({
      ok: true,
      exitCode: 0,
      signal: undefined,
      httpClosed: true,
      httpForced: false,
      databaseClosed: true,
      redisClosed: true,
      errors: [],
    });
  });

  it("forces stuck HTTP sockets after httpDrainTimeoutMs and STILL disconnects PG and Redis cleanly", async () => {
    const bundle = makeMockRuntimeBundle();
    const customRedis = makeMockRedisClient();
    const customStore = new RedisSessionStore(customRedis);

    const booted = await bootstrap({
      env: VALID_TEST_ENV,
      port: 0,
      sessionStore: customStore,
      exitOnFailure: false,
      registerSignalHandlers: false,
      httpDrainTimeoutMs: 80,
      connectDatabaseFn: async () => bundle,
    });

    const port = (booted.server.address() as net.AddressInfo).port;
    booted.server.removeAllListeners("request");
    let hungSocketArrived!: () => void;
    const arrived = new Promise<void>((res) => {
      hungSocketArrived = res;
    });
    booted.server.on("request", (_req, _res) => {
      hungSocketArrived();
      // Never ends response
    });

    const clientReq = http.get(`http://127.0.0.1:${port}/hung`);
    clientReq.on("error", () => {}); // Expect socket reset on closeAllConnections
    await arrived;

    const result = await booted.close();
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.httpClosed).toBe(false);
    expect(result.httpForced).toBe(true);
    expect(result.databaseClosed).toBe(true);
    expect(result.redisClosed).toBe(true);
    expect(result.errors.some((e) => e.component === "http")).toBe(true);
    expect((bundle.appPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((bundle.authPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((bundle.adminPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((customRedis.quit as any)).toHaveBeenCalledTimes(1);
  });

  it("continues cleaning remaining resources when server.close rejects, PG disconnect fails, or Redis quit rejects/times out", async () => {
    // Case A: server.close rejects + PG auth pool rejects + Redis quit rejects (with disconnect fallback)
    const failingRedis = makeMockRedisClient({
      quit: vi.fn().mockRejectedValue(new Error("redis://:SecretRedis_1@host QUIT failed")),
      disconnect: vi.fn(),
    });
    const storeA = new RedisSessionStore(failingRedis);
    const bundleA = makeMockRuntimeBundle({
      auth: {
        $disconnect: vi
          .fn()
          .mockRejectedValue(new Error("auth pool postgresql://auth:PgSecret_2@db disconnect err")),
      },
    });

    const bootedA = await bootstrap({
      env: VALID_TEST_ENV,
      port: 0,
      sessionStore: storeA,
      exitOnFailure: false,
      registerSignalHandlers: false,
      connectDatabaseFn: async () => bundleA,
    });

    // Inject failure on bootedA.server.close (still free real port first so listener doesn't linger)
    await new Promise<void>((res) => bootedA.server.close(() => res()));
    vi.spyOn(bootedA.server, "close").mockImplementation(((cb?: (err?: Error) => void) => {
      cb?.(new Error("Synthetic server.close failure"));
      return bootedA.server;
    }) as never);

    const resA = await bootedA.close();
    expect(resA.ok).toBe(false);
    expect(resA.exitCode).toBe(1);
    expect(resA.httpClosed).toBe(false);
    expect(resA.databaseClosed).toBe(false);
    expect(resA.redisClosed).toBe(false);
    expect(resA.errors.map((e) => e.component)).toEqual(["http", "postgres", "redis"]);
    // All remaining PG pools and Redis disconnect fallback ran!
    expect((bundleA.appPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((bundleA.adminPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((failingRedis.disconnect as any)).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(resA.errors)).not.toContain("SecretRedis_1");
    expect(JSON.stringify(resA.errors)).not.toContain("PgSecret_2");

    // Case B: Redis quit never resolves -> bounded timeout + disconnect() fallback + zero unhandledRejection
    const unhandledSpy = vi.fn();
    process.on("unhandledRejection", unhandledSpy);
    try {
      const hungRedis = makeMockRedisClient({
        quit: vi.fn().mockImplementation(() => new Promise<string>(() => {})),
        disconnect: vi.fn(),
      });
      const bundleB = makeMockRuntimeBundle();
      const bootedB = await bootstrap({
        env: VALID_TEST_ENV,
        port: 0,
        sessionStore: new RedisSessionStore(hungRedis),
        redisDisconnectTimeoutMs: 60,
        exitOnFailure: false,
        registerSignalHandlers: false,
        connectDatabaseFn: async () => bundleB,
      });

      const resB = await bootedB.close();
      expect(resB.ok).toBe(false);
      expect(resB.exitCode).toBe(1);
      expect(resB.httpClosed).toBe(true);
      expect(resB.databaseClosed).toBe(true);
      expect(resB.redisClosed).toBe(false);
      expect(resB.errors.some((e) => e.component === "redis" && e.message.includes("timed out"))).toBe(
        true
      );
      expect((hungRedis.disconnect as any)).toHaveBeenCalledTimes(1);

      await disconnectRedisClient(
        makeMockRedisClient({
          quit: () =>
            new Promise((_res, rej) =>
              setTimeout(() => rej(new Error("late redis reject")), 90)
            ),
        }),
        { timeoutMs: 40 }
      ).catch(() => {});
      await new Promise((r) => setTimeout(r, 80));
      expect(unhandledSpy).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandledSpy);
    }
  });

  it("handles repeated SIGTERM/SIGINT idempotently, detaches signal handlers, propagates failed teardown exitCode=1, and drains on fatal errors", async () => {
    const captured = new Map<string, (...args: any[]) => void>();
    const realOn = process.on.bind(process);
    const realOff = process.off.bind(process);

    vi.spyOn(process, "on").mockImplementation(((event: string, fn: any) => {
      if (
        event === "SIGTERM" ||
        event === "SIGINT" ||
        event === "uncaughtException" ||
        event === "unhandledRejection"
      ) {
        captured.set(event, fn);
        return process;
      }
      return realOn(event as any, fn);
    }) as any);

    const offSpy = vi.spyOn(process, "off").mockImplementation(((event: string, fn: any) => {
      if (captured.get(event) === fn) {
        captured.delete(event);
        return process;
      }
      return realOff(event as any, fn);
    }) as any);

    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);

    // 1. Clean signal shutdown with repeated SIGTERM + SIGINT
    const cleanBundle = makeMockRuntimeBundle();
    const cleanRedis = makeMockRedisClient();
    const bootedClean = await bootstrap({
      env: VALID_TEST_ENV,
      port: 0,
      sessionStore: new RedisSessionStore(cleanRedis),
      exitOnFailure: false,
      registerSignalHandlers: true,
      connectDatabaseFn: async () => cleanBundle,
    });

    expect(captured.has("SIGTERM")).toBe(true);
    expect(captured.has("SIGINT")).toBe(true);
    expect(captured.has("uncaughtException")).toBe(true);
    expect(captured.has("unhandledRejection")).toBe(true);

    const sigtermHandler = captured.get("SIGTERM")!;
    const sigintHandler = captured.get("SIGINT")!;
    sigtermHandler();
    sigtermHandler();
    sigintHandler();

    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledTimes(1);
    });
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect((cleanBundle.appPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((cleanRedis.quit as any)).toHaveBeenCalledTimes(1);
    expect(captured.size).toBe(0);
    expect(offSpy).toHaveBeenCalled();
    void bootedClean;

    // 2. Signal shutdown with Redis quit failure -> exits 1 (not 0)
    exitSpy.mockClear();
    const badRedis = makeMockRedisClient({
      quit: vi.fn().mockRejectedValue(new Error("quit broken")),
    });
    const failBundle = makeMockRuntimeBundle();
    await bootstrap({
      env: VALID_TEST_ENV,
      port: 0,
      sessionStore: new RedisSessionStore(badRedis),
      exitOnFailure: false,
      registerSignalHandlers: true,
      connectDatabaseFn: async () => failBundle,
    });

    captured.get("SIGINT")!();
    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
    expect(captured.size).toBe(0);

    // 3. Fatal unhandledRejection attempts full HTTP/PG/Redis cleanup before exiting 1
    exitSpy.mockClear();
    const fatalBundle = makeMockRuntimeBundle();
    const fatalRedis = makeMockRedisClient();
    await bootstrap({
      env: VALID_TEST_ENV,
      port: 0,
      sessionStore: new RedisSessionStore(fatalRedis),
      exitOnFailure: false,
      registerSignalHandlers: true,
      connectDatabaseFn: async () => fatalBundle,
    });

    captured.get("unhandledRejection")!(new Error("boom unhandled"));
    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
    expect((fatalBundle.appPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((fatalBundle.authPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((fatalBundle.adminPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((fatalRedis.quit as any)).toHaveBeenCalledTimes(1);
    expect(captured.size).toBe(0);

    // 4. Default module singleton Redis (no options.sessionStore) gets closed on close()
    const singletonClient = getRedisClient();
    const singletonQuitSpy = vi.spyOn(singletonClient, "quit");
    const bootedDefault = await bootstrap({
      env: VALID_TEST_ENV,
      port: 0,
      exitOnFailure: false,
      registerSignalHandlers: false,
      connectDatabaseFn: async () => makeMockRuntimeBundle(),
    });
    const defRes = await bootedDefault.close();
    expect(defRes.ok).toBe(true);
    expect(defRes.redisClosed).toBe(true);
    // Notice ioredis-mock or wait client cleans cleanly without errors
    expect(singletonQuitSpy.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("collects independent structured PG and Redis outcomes with sanitized logs in cleanupStartupResources (TASK 02-B2-E4)", async () => {
    const pgSecret = "PgCleanupSecret_881";
    const redisSecret = "RedisCleanupSecret_992";
    const bearerSecret = "BearerSecretToken_773";
    const jwtSecret = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.SecretSignatureValue";

    // 1. PostgreSQL cleanup fails while Redis cleanup succeeds
    const logSpy1 = { error: vi.fn() };
    const pgFailBundle = makeMockRuntimeBundle({
      auth: {
        $disconnect: vi
          .fn()
          .mockRejectedValue(
            new Error(
              `disconnect error at postgresql://auth_service_login:${pgSecret}@db.internal:5432/prod Bearer ${bearerSecret}`
            )
          ),
      },
    });
    const okRedis1 = makeMockRedisClient();
    const resPgFail = await cleanupStartupResources({
      runtimeClients: pgFailBundle,
      sessionStore: new RedisSessionStore(okRedis1),
      dbTimeoutMs: 500,
      redisTimeoutMs: 500,
      phase: "httpListen",
      log: logSpy1,
    });

    expect(resPgFail.ok).toBe(false);
    expect(resPgFail.postgresClosed).toBe(false);
    expect(resPgFail.redisClosed).toBe(true);
    expect(resPgFail.errors).toHaveLength(1);
    expect(resPgFail.errors[0].component).toBe("postgres");
    expect(resPgFail.errors[0].message).toContain("postgresql://[REDACTED]@db.internal:5432/prod");
    const pgResSerialized = JSON.stringify(resPgFail);
    expect(pgResSerialized).not.toContain(pgSecret);
    expect(pgResSerialized).not.toContain(bearerSecret);
    expect((pgFailBundle.appPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((pgFailBundle.adminPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((okRedis1.quit as any)).toHaveBeenCalledTimes(1);
    expect(logSpy1.error).toHaveBeenCalledTimes(1);
    expect(logSpy1.error.mock.calls[0][0]).toMatchObject({
      component: "postgres",
      phase: "httpListen",
    });
    const pgLogSerialized = JSON.stringify(logSpy1.error.mock.calls);
    expect(pgLogSerialized).not.toContain(pgSecret);
    expect(pgLogSerialized).not.toContain(bearerSecret);

    // 2. Redis cleanup fails while PostgreSQL cleanup succeeds
    const logSpy2 = { error: vi.fn() };
    const okBundle2 = makeMockRuntimeBundle();
    const failingRedis2 = makeMockRedisClient({
      quit: vi
        .fn()
        .mockRejectedValue(
          new Error(
            `quit error rediss://default:${redisSecret}@redis.internal:6380 token=${jwtSecret}`
          )
        ),
      disconnect: vi.fn(),
    });
    const resRedisFail = await cleanupStartupResources({
      runtimeClients: okBundle2,
      sessionStore: new RedisSessionStore(failingRedis2),
      dbTimeoutMs: 500,
      redisTimeoutMs: 500,
      phase: "createApp",
      log: logSpy2,
    });

    expect(resRedisFail.ok).toBe(false);
    expect(resRedisFail.postgresClosed).toBe(true);
    expect(resRedisFail.redisClosed).toBe(false);
    expect(resRedisFail.errors).toHaveLength(1);
    expect(resRedisFail.errors[0].component).toBe("redis");
    expect(resRedisFail.errors[0].message).toContain("rediss://[REDACTED]@redis.internal:6380");
    const redisResSerialized = JSON.stringify(resRedisFail);
    expect(redisResSerialized).not.toContain(redisSecret);
    expect(redisResSerialized).not.toContain(jwtSecret);
    expect((okBundle2.appPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((okBundle2.authPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((okBundle2.adminPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((failingRedis2.quit as any)).toHaveBeenCalledTimes(1);
    expect((failingRedis2.disconnect as any)).toHaveBeenCalledTimes(1);
    expect(logSpy2.error).toHaveBeenCalledTimes(1);
    expect(logSpy2.error.mock.calls[0][0]).toMatchObject({
      component: "redis",
      phase: "createApp",
    });

    // 3. Both PG and Redis fail simultaneously (including synchronous throw from $disconnect)
    const logSpy3 = { error: vi.fn() };
    const syncThrowBundle = makeMockRuntimeBundle({
      app: {
        $disconnect: vi.fn(() => {
          throw new Error(`sync pg throw password=${pgSecret}`);
        }),
      },
    });
    const bothFailRedis = makeMockRedisClient({
      quit: vi.fn().mockRejectedValue(new Error(`async redis fail REDIS_PASSWORD=${redisSecret}`)),
      disconnect: vi.fn(),
    });
    const resBothFail = await cleanupStartupResources({
      runtimeClients: syncThrowBundle,
      sessionStore: new RedisSessionStore(bothFailRedis),
      dbTimeoutMs: 500,
      redisTimeoutMs: 500,
      log: logSpy3,
    });

    expect(resBothFail.ok).toBe(false);
    expect(resBothFail.postgresClosed).toBe(false);
    expect(resBothFail.redisClosed).toBe(false);
    expect(resBothFail.errors.map((e) => e.component)).toEqual(["postgres", "redis"]);
    const bothResSerialized = JSON.stringify(resBothFail);
    expect(bothResSerialized).not.toContain(pgSecret);
    expect(bothResSerialized).not.toContain(redisSecret);
    expect((syncThrowBundle.authPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((syncThrowBundle.adminPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((bothFailRedis.disconnect as any)).toHaveBeenCalledTimes(1);
    expect(logSpy3.error).toHaveBeenCalledTimes(2);
  });

  it("preserves primary error and logs structured sanitized rollback telemetry when createApp or EADDRINUSE fails alongside cleanup failures (TASK 02-B2-E4)", async () => {
    const pgSecret = "SuperSecretPgRollback_111";
    const redisSecret = "SuperSecretRedisRollback_222";
    const tokenSecret = "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYWRtaW4ifQ.SecretSig_333";

    const errorSpy = vi.spyOn(logger, "error");
    const fatalSpy = vi.spyOn(logger, "fatal");

    // A. createApp() fails AND both PG and Redis rollback fail -> original error preserved
    const badSharedClient = makeMockPrismaClient("shared_bad_pg", {
      $disconnect: vi
        .fn()
        .mockRejectedValue(
          new Error(`pg rollback failed postgresql://app_user_login:${pgSecret}@db.host:5432/prod`)
        ),
    });
    const badAdminClient = makeMockPrismaClient("admin_ok");
    const failingRedisA = makeMockRedisClient({
      quit: vi
        .fn()
        .mockRejectedValue(
          new Error(`redis rollback failed rediss://default:${redisSecret}@redis.host:6380`)
        ),
      disconnect: vi.fn(),
    });
    let rollbackA: StartupRollbackCleanupResult | undefined;

    await expect(
      bootstrap({
        env: VALID_TEST_ENV,
        sessionStore: new RedisSessionStore(failingRedisA),
        exitOnFailure: false,
        registerSignalHandlers: false,
        connectDatabaseFn: async () => ({
          appPrisma: badSharedClient,
          authPrisma: badSharedClient, // forces createApp() failure
          adminPrisma: badAdminClient,
          identities: {
            app: { currentUser: "app_user_login", sessionUser: "app_user_login", rolsuper: false },
            auth: { currentUser: "auth_service_login", sessionUser: "auth_service_login", rolsuper: false },
            admin: { currentUser: "admin_service_login", sessionUser: "admin_service_login", rolsuper: false },
          },
        }),
        onStartupRollback: (res) => {
          rollbackA = res;
          throw new Error("observer failure must not replace primary startup error");
        },
      })
    ).rejects.toThrow(/distinct PrismaClient instances/);

    expect(rollbackA).toBeDefined();
    expect(rollbackA!.ok).toBe(false);
    expect(rollbackA!.postgresClosed).toBe(false);
    expect(rollbackA!.redisClosed).toBe(false);
    expect(rollbackA!.errors.map((e) => e.component)).toEqual(["postgres", "redis"]);
    expect((badAdminClient.$disconnect as any)).toHaveBeenCalledTimes(1);
    expect((failingRedisA.quit as any)).toHaveBeenCalledTimes(1);
    expect((failingRedisA.disconnect as any)).toHaveBeenCalledTimes(1);

    const fatalCallA = fatalSpy.mock.calls.at(-1)!;
    expect(fatalCallA[0]).toMatchObject({
      phase: "createApp",
      rollbackCleanup: rollbackA,
    });
    const logsSerializedA = JSON.stringify([...errorSpy.mock.calls, fatalCallA]);
    expect(logsSerializedA).not.toContain(pgSecret);
    expect(logsSerializedA).not.toContain(redisSecret);

    // B. app.listen() fails with EADDRINUSE AND both PG & Redis cleanups fail (bounded timeouts + no unhandledRejection)
    errorSpy.mockClear();
    fatalSpy.mockClear();
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, () => resolve()));
    const occupiedPort = (blocker.address() as net.AddressInfo).port;

    const unhandledSpy = vi.fn();
    process.on("unhandledRejection", unhandledSpy);
    try {
      const hungPgBundle = makeMockRuntimeBundle({
        app: {
          $disconnect: vi.fn().mockImplementation(() => new Promise(() => {})),
        },
        auth: {
          $disconnect: vi
            .fn()
            .mockRejectedValue(new Error(`auth disconnect Bearer ${tokenSecret}`)),
        },
      });
      const hungFailRedis = makeMockRedisClient({
        quit: vi.fn().mockImplementation(() => new Promise(() => {})),
        disconnect: vi.fn(),
      });
      let rollbackB: StartupRollbackCleanupResult | undefined;

      await expect(
        bootstrap({
          env: VALID_TEST_ENV,
          port: occupiedPort,
          sessionStore: new RedisSessionStore(hungFailRedis),
          dbDisconnectTimeoutMs: 50,
          redisDisconnectTimeoutMs: 50,
          exitOnFailure: false,
          registerSignalHandlers: false,
          connectDatabaseFn: async () => hungPgBundle,
          onStartupRollback: (res) => {
            rollbackB = res;
          },
        })
      ).rejects.toThrow(/EADDRINUSE|address already in use/i);

      expect(rollbackB).toBeDefined();
      expect(rollbackB!.ok).toBe(false);
      expect(rollbackB!.postgresClosed).toBe(false);
      expect(rollbackB!.redisClosed).toBe(false);
      expect(rollbackB!.errors.map((e) => e.component)).toEqual(["postgres", "redis"]);
      expect(
        rollbackB!.errors.some((e) => e.component === "postgres" && e.message.includes("timed out"))
      ).toBe(true);
      expect(
        rollbackB!.errors.some((e) => e.component === "redis" && e.message.includes("timed out"))
      ).toBe(true);
      expect((hungPgBundle.adminPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
      expect((hungFailRedis.quit as any)).toHaveBeenCalledTimes(1);
      expect((hungFailRedis.disconnect as any)).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(2);
      const fatalCallB = fatalSpy.mock.calls.at(-1)!;
      expect(fatalCallB[0]).toMatchObject({
        phase: "httpListen",
        rollbackCleanup: rollbackB,
      });
      const logsSerializedB = JSON.stringify([...errorSpy.mock.calls, fatalCallB]);
      expect(logsSerializedB).not.toContain(tokenSecret);
      expect(unhandledSpy).not.toHaveBeenCalled();

      // C. exitOnFailure: true invokes process.exit(1) AFTER bounded failed rollback telemetry completes
      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation((() => undefined) as never);
      let rollbackC: StartupRollbackCleanupResult | undefined;
      await expect(
        bootstrap({
          env: VALID_TEST_ENV,
          port: occupiedPort,
          sessionStore: new RedisSessionStore(
            makeMockRedisClient({
              quit: vi.fn().mockRejectedValue(new Error("redis exit fail")),
            })
          ),
          exitOnFailure: true,
          registerSignalHandlers: false,
          connectDatabaseFn: async () => makeMockRuntimeBundle(),
          onStartupRollback: (res) => {
            rollbackC = res;
          },
        })
      ).rejects.toThrow(/EADDRINUSE|address already in use/i);
      expect(rollbackC).toMatchObject({
        ok: false,
        postgresClosed: true,
        redisClosed: false,
      });
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      process.off("unhandledRejection", unhandledSpy);
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
