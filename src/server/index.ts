/**
 * My Travelroad — Server Bootstrap & Graceful Shutdown Lifecycle
 * Initializes HTTP listener, establishes verified multi-role database pools,
 * cleans up fail-closed on startup failures, and enforces idempotent bounded shutdown.
 */

import type { Server } from "node:http";
import type { Express } from "express";
import type { Redis as RedisInstance } from "ioredis";
import { createApp } from "./app";
import { env, isLocalHostname, validateEnv, type Env } from "../config/env";
import { logger, sanitizeErrorForLog, sanitizeUrlSecrets } from "../config/logger";
import {
  connectDatabase,
  disconnectDatabase,
  type ConnectDatabaseOptions,
  type ConnectedRuntimeClients,
} from "../lib/db";
import { raceWithTimeout } from "../lib/timeout";
import {
  DEFAULT_REDIS_DISCONNECT_TIMEOUT_MS,
  RedisSessionStore,
  disconnectRedis,
  disconnectRedisClient,
} from "./redis";

export const DEFAULT_HTTP_DRAIN_TIMEOUT_MS = 5000;
export const DEFAULT_DB_DISCONNECT_TIMEOUT_MS = 3000;
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

export interface BootstrapOptions {
  env?: Record<string, string | undefined>;
  sessionStore?: RedisSessionStore;
  connectDatabaseFn?: (
    sourceEnv: Record<string, string | undefined>,
    options?: ConnectDatabaseOptions
  ) => Promise<ConnectedRuntimeClients>;
  connectOptions?: ConnectDatabaseOptions;
  includeRedisReadinessProbe?: boolean;
  exitOnFailure?: boolean;
  registerSignalHandlers?: boolean;
  port?: number;
  httpDrainTimeoutMs?: number;
  dbDisconnectTimeoutMs?: number;
  redisDisconnectTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  onStartupRollback?: (result: StartupRollbackCleanupResult) => void;
}

export type StartupRollbackPhase = "createApp" | "httpListen" | "startupRollback";

export interface StartupCleanupError {
  component: "postgres" | "redis";
  message: string;
}

export interface StartupRollbackCleanupResult {
  ok: boolean;
  postgresClosed: boolean;
  redisClosed: boolean;
  errors: StartupCleanupError[];
}

export interface ShutdownComponentError {
  component: "http" | "postgres" | "redis";
  message: string;
}

export interface ShutdownResult {
  ok: boolean;
  exitCode: 0 | 1;
  signal?: string;
  httpClosed: boolean;
  httpForced: boolean;
  databaseClosed: boolean;
  redisClosed: boolean;
  errors: ShutdownComponentError[];
}

export interface BootstrappedServer {
  app: Express;
  server: Server;
  runtimeClients: ConnectedRuntimeClients;
  close: () => Promise<ShutdownResult>;
}

/**
 * Determines whether Redis is configured as a required runtime dependency for readiness probes.
 */
export function isRedisReadinessRequired(
  activeEnv: Pick<
    Env,
    | "REDIS_URL"
    | "REDIS_SENTINEL_HOSTS"
    | "REDIS_PASSWORD"
    | "REDIS_TLS_ENABLED"
    | "REDIS_HOST"
    | "NODE_ENV"
  >
): boolean {
  return Boolean(
    activeEnv.REDIS_URL ||
      activeEnv.REDIS_SENTINEL_HOSTS ||
      (activeEnv.REDIS_PASSWORD && activeEnv.REDIS_PASSWORD.trim().length > 0) ||
      activeEnv.REDIS_TLS_ENABLED ||
      (activeEnv.REDIS_HOST && !isLocalHostname(activeEnv.REDIS_HOST)) ||
      activeEnv.NODE_ENV === "production"
  );
}

async function closeSessionStoreResource(
  sessionStore: RedisSessionStore | undefined,
  timeoutMs: number
): Promise<void> {
  const errors: string[] = [];

  if (sessionStore) {
    try {
      if (typeof sessionStore.close === "function") {
        await sessionStore.close({ timeoutMs });
      } else if (
        typeof (sessionStore as unknown as { getClient?: unknown }).getClient === "function"
      ) {
        const client = (sessionStore as unknown as { getClient: () => RedisInstance }).getClient();
        await disconnectRedisClient(client, { timeoutMs });
      } else if (
        typeof (sessionStore as unknown as { quit?: unknown }).quit === "function" ||
        typeof (sessionStore as unknown as { disconnect?: unknown }).disconnect === "function"
      ) {
        await disconnectRedisClient(sessionStore as unknown as RedisInstance, { timeoutMs });
      }
    } catch (err) {
      errors.push(sanitizeUrlSecrets(err instanceof Error ? err.message : String(err)));
    }
  }

  // Ensure any fallback/default singleton Redis socket is also closed idempotently.
  try {
    await disconnectRedis({ timeoutMs });
  } catch (err) {
    errors.push(sanitizeUrlSecrets(err instanceof Error ? err.message : String(err)));
  }

  if (errors.length > 0) {
    throw new Error(errors.join("; "));
  }
}

async function drainHttpServer(
  server: Server,
  drainTimeoutMs: number
): Promise<{ httpClosed: boolean; httpForced: boolean; error?: ShutdownComponentError }> {
  let idleSweepTimer: ReturnType<typeof setInterval> | undefined;

  try {
    await raceWithTimeout(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => {
            if (err) reject(err);
            else resolve();
          });
          // Close already-idle keep-alive connections immediately and sweep newly-idle
          // keep-alive sockets after active in-flight requests complete their responses.
          server.closeIdleConnections?.();
          if (typeof server.closeIdleConnections === "function") {
            idleSweepTimer = setInterval(() => {
              server.closeIdleConnections();
            }, 20);
            idleSweepTimer.unref?.();
          }
        }),
      drainTimeoutMs,
      () => new Error(`HTTP server drain timed out after ${drainTimeoutMs}ms`)
    );
    return { httpClosed: true, httpForced: false };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const httpForced = rawMsg.includes("HTTP server drain timed out");
    try {
      server.closeAllConnections?.();
    } catch {
      // Best-effort connection termination fallback
    }
    return {
      httpClosed: false,
      httpForced,
      error: {
        component: "http",
        message: sanitizeUrlSecrets(rawMsg),
      },
    };
  } finally {
    if (idleSweepTimer !== undefined) {
      clearInterval(idleSweepTimer);
    }
  }
}

/**
 * Independently disconnects PostgreSQL runtime pools and Redis/session-store
 * resources within bounded timeouts during startup rollback, logs sanitized
 * component failures with actionable metadata, and returns a structured outcome
 * without throwing so the original startup exception remains primary.
 */
export async function cleanupStartupResources(params: {
  runtimeClients: ConnectedRuntimeClients;
  sessionStore?: RedisSessionStore;
  dbTimeoutMs: number;
  redisTimeoutMs: number;
  phase?: StartupRollbackPhase;
  log?: Pick<typeof logger, "error">;
}): Promise<StartupRollbackCleanupResult> {
  const [pgSettled, redisSettled] = await Promise.allSettled([
    Promise.resolve().then(() =>
      disconnectDatabase(params.runtimeClients, { timeoutMs: params.dbTimeoutMs })
    ),
    Promise.resolve().then(() =>
      closeSessionStoreResource(params.sessionStore, params.redisTimeoutMs)
    ),
  ]);

  const activeLogger = params.log ?? logger;
  const phase = params.phase ?? "startupRollback";
  const errors: StartupCleanupError[] = [];

  const outcomes: Array<{
    component: "postgres" | "redis";
    settled: PromiseSettledResult<void>;
    logMessage: string;
  }> = [
    {
      component: "postgres",
      settled: pgSettled,
      logMessage: "Startup rollback failed while disconnecting PostgreSQL runtime pools",
    },
    {
      component: "redis",
      settled: redisSettled,
      logMessage: "Startup rollback failed while disconnecting Redis/session store",
    },
  ];

  for (const entry of outcomes) {
    if (entry.settled.status === "rejected") {
      const rawMsg =
        entry.settled.reason instanceof Error
          ? entry.settled.reason.message
          : String(entry.settled.reason);
      const safeMessage = sanitizeUrlSecrets(rawMsg);
      errors.push({ component: entry.component, message: safeMessage });
      activeLogger.error(
        {
          component: entry.component,
          phase,
          err: sanitizeErrorForLog(entry.settled.reason),
        },
        entry.logMessage
      );
    }
  }

  return {
    ok: errors.length === 0,
    postgresClosed: pgSettled.status === "fulfilled",
    redisClosed: redisSettled.status === "fulfilled",
    errors,
  };
}

async function rollbackBootstrapFailure(params: {
  err: unknown;
  phase: StartupRollbackPhase;
  fatalMessage: string;
  runtimeClients: ConnectedRuntimeClients;
  sessionStore?: RedisSessionStore;
  dbTimeoutMs: number;
  redisTimeoutMs: number;
  exitOnFailure: boolean;
  onStartupRollback?: (result: StartupRollbackCleanupResult) => void;
}): Promise<never> {
  const rollbackCleanup = await cleanupStartupResources({
    runtimeClients: params.runtimeClients,
    sessionStore: params.sessionStore,
    dbTimeoutMs: params.dbTimeoutMs,
    redisTimeoutMs: params.redisTimeoutMs,
    phase: params.phase,
  });

  if (params.onStartupRollback) {
    try {
      params.onStartupRollback(rollbackCleanup);
    } catch {
      // Observer callback failures must not mask cleanup telemetry or primary startup error
    }
  }

  logger.fatal(
    {
      err: sanitizeErrorForLog(params.err),
      phase: params.phase,
      rollbackCleanup,
    },
    params.fatalMessage
  );

  if (params.exitOnFailure) {
    process.exit(1);
  }
  throw params.err;
}

async function bootstrap(
  options: BootstrapOptions = {}
): Promise<BootstrappedServer> {
  const sourceEnv = options.env ?? process.env;
  const activeEnv = options.env ? validateEnv(options.env) : env;
  const exitOnFailure = options.exitOnFailure ?? require.main === module;
  const registerSignals = options.registerSignalHandlers ?? require.main === module;
  const connectFn = options.connectDatabaseFn ?? connectDatabase;
  const httpDrainTimeoutMs = options.httpDrainTimeoutMs ?? DEFAULT_HTTP_DRAIN_TIMEOUT_MS;
  const dbDisconnectTimeoutMs = options.dbDisconnectTimeoutMs ?? DEFAULT_DB_DISCONNECT_TIMEOUT_MS;
  const redisDisconnectTimeoutMs =
    options.redisDisconnectTimeoutMs ?? DEFAULT_REDIS_DISCONNECT_TIMEOUT_MS;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;

  let isShuttingDown = false;

  // 1. Validate runtime URL configuration, connect all three role pools, and verify live PG identities BEFORE opening HTTP port
  let runtimeClients: ConnectedRuntimeClients;
  try {
    runtimeClients = await connectFn(sourceEnv, options.connectOptions);
    logger.info("Connected and verified multi-role PostgreSQL runtime pools");
  } catch (err) {
    logger.fatal(
      { err: sanitizeErrorForLog(err) },
      "Failed to validate or connect runtime database pools during bootstrap"
    );
    if (exitOnFailure) {
      process.exit(1);
    }
    throw err;
  }

  // 2. Instantiate Redis store and Express application strictly with verified role-separated DB pools
  let sessionStore: RedisSessionStore | undefined = options.sessionStore;
  const hasRequiredRedis =
    options.includeRedisReadinessProbe ?? isRedisReadinessRequired(activeEnv);

  let app: Express;
  try {
    if (!sessionStore) {
      sessionStore = new RedisSessionStore();
    }
    app = createApp({
      prismaClient: runtimeClients.appPrisma,
      authPrismaClient: runtimeClients.authPrisma,
      adminPrismaClient: runtimeClients.adminPrisma,
      sessionStore,
      includeRedisReadinessProbe: hasRequiredRedis,
      readinessTimeoutMs: activeEnv.READINESS_PROBE_TIMEOUT_MS,
      isShuttingDown: () => isShuttingDown,
      corsOrigins: activeEnv.CORS_ALLOWED_ORIGINS,
    });
  } catch (err) {
    return rollbackBootstrapFailure({
      err,
      phase: "createApp",
      fatalMessage:
        "Failed to wire Express application runtime database boundaries during bootstrap",
      runtimeClients,
      sessionStore,
      dbTimeoutMs: dbDisconnectTimeoutMs,
      redisTimeoutMs: redisDisconnectTimeoutMs,
      exitOnFailure,
      onStartupRollback: options.onStartupRollback,
    });
  }

  // 3. Start HTTP server only after all database and wiring invariants have succeeded
  const listenPort = options.port ?? activeEnv.PORT;
  let server: Server;
  try {
    server = await new Promise<Server>((resolve, reject) => {
      const srv = app.listen(listenPort);
      const onListening = () => {
        srv.off("error", onError);
        resolve(srv);
      };
      const onError = (listenErr: Error) => {
        srv.off("listening", onListening);
        try {
          srv.close();
          srv.closeAllConnections?.();
        } catch {
          // Ignore partial server close errors during bind failure rollback
        }
        reject(listenErr);
      };
      srv.once("listening", onListening);
      srv.once("error", onError);
    });
  } catch (err) {
    return rollbackBootstrapFailure({
      err,
      phase: "httpListen",
      fatalMessage: "Failed to bind HTTP listener during bootstrap",
      runtimeClients,
      sessionStore,
      dbTimeoutMs: dbDisconnectTimeoutMs,
      redisTimeoutMs: redisDisconnectTimeoutMs,
      exitOnFailure,
      onStartupRollback: options.onStartupRollback,
    });
  }

  const boundPort = (server.address() as { port?: number } | null)?.port ?? listenPort;
  logger.info(
    {
      port: boundPort,
      env: activeEnv.NODE_ENV,
      origins: activeEnv.CORS_ALLOWED_ORIGINS,
    },
    `Server listening on http://localhost:${boundPort}`
  );

  // 4. Idempotent bounded shutdown controller
  let shutdownPromise: Promise<ShutdownResult> | null = null;
  let handlersDetached = false;

  const sigtermListener = () => {
    void handleSignalShutdown("SIGTERM");
  };
  const sigintListener = () => {
    void handleSignalShutdown("SIGINT");
  };
  const uncaughtExceptionListener = (error: Error) => {
    void handleFatalError("uncaughtException", error);
  };
  const unhandledRejectionListener = (reason: unknown) => {
    void handleFatalError("unhandledRejection", reason);
  };

  function detachProcessHandlers(): void {
    if (!registerSignals || handlersDetached) {
      return;
    }
    handlersDetached = true;
    process.off("SIGTERM", sigtermListener);
    process.off("SIGINT", sigintListener);
    process.off("uncaughtException", uncaughtExceptionListener);
    process.off("unhandledRejection", unhandledRejectionListener);
  }

  async function executeShutdown(trigger?: {
    signal?: string;
    fatalError?: unknown;
  }): Promise<ShutdownResult> {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    isShuttingDown = true;
    detachProcessHandlers();

    shutdownPromise = (async () => {
      const errors: ShutdownComponentError[] = [];

      // Stop new traffic & drain active HTTP connections within budget
      const httpOutcome = await drainHttpServer(server, httpDrainTimeoutMs);
      if (httpOutcome.error) {
        errors.push(httpOutcome.error);
        logger.error(
          { err: httpOutcome.error.message, httpForced: httpOutcome.httpForced },
          "HTTP server drain encountered an error during shutdown"
        );
      }

      // Always disconnect PostgreSQL runtime pools regardless of HTTP drain outcome
      let databaseClosed = false;
      try {
        await disconnectDatabase(runtimeClients, { timeoutMs: dbDisconnectTimeoutMs });
        databaseClosed = true;
      } catch (dbErr) {
        const msg = sanitizeUrlSecrets(
          dbErr instanceof Error ? dbErr.message : String(dbErr)
        );
        errors.push({ component: "postgres", message: msg });
        logger.error(
          { err: sanitizeErrorForLog(dbErr) },
          "Error disconnecting PostgreSQL runtime pools during shutdown"
        );
      }

      // Always close Redis (both injected sessionStore client and default singleton)
      let redisClosed = false;
      try {
        await closeSessionStoreResource(sessionStore, redisDisconnectTimeoutMs);
        redisClosed = true;
      } catch (redisErr) {
        const msg = sanitizeUrlSecrets(
          redisErr instanceof Error ? redisErr.message : String(redisErr)
        );
        errors.push({ component: "redis", message: msg });
        logger.error(
          { err: sanitizeErrorForLog(redisErr) },
          "Error disconnecting Redis during shutdown"
        );
      }

      const ok = errors.length === 0 && trigger?.fatalError === undefined;
      const exitCode: 0 | 1 = ok ? 0 : 1;

      if (ok) {
        logger.info(
          { signal: trigger?.signal },
          "Graceful shutdown concluded cleanly"
        );
      } else {
        logger.error(
          {
            signal: trigger?.signal,
            exitCode,
            httpClosed: httpOutcome.httpClosed,
            databaseClosed,
            redisClosed,
            errorCount: errors.length,
          },
          "Shutdown completed with cleanup errors or fatal condition"
        );
      }

      return {
        ok,
        exitCode,
        signal: trigger?.signal,
        httpClosed: httpOutcome.httpClosed,
        httpForced: httpOutcome.httpForced,
        databaseClosed,
        redisClosed,
        errors,
      };
    })();

    return shutdownPromise;
  }

  async function handleSignalShutdown(signal: string): Promise<void> {
    if (shutdownPromise) {
      return;
    }

    logger.info({ signal }, "Received termination signal. Commencing graceful shutdown...");

    const forceExitTimer = setTimeout(() => {
      logger.error(
        `Graceful shutdown timeout exceeded (${shutdownTimeoutMs}ms). Forcing termination.`
      );
      process.exit(1);
    }, shutdownTimeoutMs);
    forceExitTimer.unref();

    const result = await executeShutdown({ signal });
    clearTimeout(forceExitTimer);
    process.exit(result.exitCode);
  }

  let fatalHandled = false;
  async function handleFatalError(event: string, reason: unknown): Promise<void> {
    logger.fatal(
      { err: sanitizeErrorForLog(reason), event },
      "Fatal runtime error detected; attempting bounded resource cleanup"
    );

    if (fatalHandled) {
      process.exit(1);
      return;
    }
    fatalHandled = true;

    const forceExitTimer = setTimeout(() => {
      logger.error(
        `Fatal cleanup timeout exceeded (${shutdownTimeoutMs}ms). Forcing exit.`
      );
      process.exit(1);
    }, shutdownTimeoutMs);
    forceExitTimer.unref();

    try {
      await executeShutdown({ signal: event, fatalError: reason });
    } finally {
      clearTimeout(forceExitTimer);
      process.exit(1);
    }
  }

  if (registerSignals) {
    process.on("SIGTERM", sigtermListener);
    process.on("SIGINT", sigintListener);
    process.on("uncaughtException", uncaughtExceptionListener);
    process.on("unhandledRejection", unhandledRejectionListener);
  }

  return {
    app,
    server,
    runtimeClients,
    close: () => executeShutdown(),
  };
}

// Execute bootstrap only when invoked directly
if (require.main === module) {
  bootstrap().catch((err) => {
    logger.fatal({ err: sanitizeErrorForLog(err) }, "Fatal error during server bootstrap");
    process.exit(1);
  });
}

export { bootstrap };
