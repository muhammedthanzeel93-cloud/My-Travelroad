/**
 * My Travelroad — Server Bootstrap & Graceful Shutdown Lifecycle
 * Initializes HTTP listener, establishes verified multi-role database pools, and traps termination signals.
 */

import type { Server } from "node:http";
import type { Express } from "express";
import { createApp } from "./app";
import { env, isLocalHostname, validateEnv, type Env } from "../config/env";
import { logger, sanitizeErrorForLog } from "../config/logger";
import {
  connectDatabase,
  disconnectDatabase,
  type ConnectDatabaseOptions,
  type ConnectedRuntimeClients,
} from "../lib/db";
import { RedisSessionStore, disconnectRedis } from "./redis";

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
}

export interface BootstrappedServer {
  app: Express;
  server: Server;
  runtimeClients: ConnectedRuntimeClients;
  close: () => Promise<void>;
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

async function bootstrap(
  options: BootstrapOptions = {}
): Promise<BootstrappedServer> {
  const sourceEnv = options.env ?? process.env;
  const activeEnv = options.env ? validateEnv(options.env) : env;
  const exitOnFailure = options.exitOnFailure ?? require.main === module;
  const registerSignals = options.registerSignalHandlers ?? require.main === module;
  const connectFn = options.connectDatabaseFn ?? connectDatabase;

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

  // 2. Instantiate Express application strictly with verified role-separated DB pools and Redis session store
  const sessionStore = options.sessionStore ?? new RedisSessionStore();
  const hasRequiredRedis =
    options.includeRedisReadinessProbe ?? isRedisReadinessRequired(activeEnv);

  let app: Express;
  try {
    app = createApp({
      prismaClient: runtimeClients.appPrisma,
      authPrismaClient: runtimeClients.authPrisma,
      adminPrismaClient: runtimeClients.adminPrisma,
      sessionStore,
      includeRedisReadinessProbe: hasRequiredRedis,
      readinessTimeoutMs: activeEnv.READINESS_PROBE_TIMEOUT_MS,
      corsOrigins: activeEnv.CORS_ALLOWED_ORIGINS,
    });
  } catch (err) {
    await Promise.allSettled([
      runtimeClients.appPrisma.$disconnect(),
      runtimeClients.authPrisma.$disconnect(),
      runtimeClients.adminPrisma.$disconnect(),
    ]);
    logger.fatal(
      { err: sanitizeErrorForLog(err) },
      "Failed to wire Express application runtime database boundaries during bootstrap"
    );
    if (exitOnFailure) {
      process.exit(1);
    }
    throw err;
  }

  // 3. Start HTTP server only after all database and wiring invariants have succeeded
  const listenPort = options.port ?? activeEnv.PORT;
  const server = await new Promise<Server>((resolve, reject) => {
    const srv = app.listen(listenPort, () => resolve(srv));
    srv.once("error", reject);
  });

  logger.info(
    {
      port: (server.address() as { port?: number } | null)?.port ?? listenPort,
      env: activeEnv.NODE_ENV,
      origins: activeEnv.CORS_ALLOWED_ORIGINS,
    },
    `Server listening on http://localhost:${listenPort}`
  );

  async function closeRuntimeResources(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    await Promise.allSettled([
      runtimeClients.appPrisma.$disconnect(),
      runtimeClients.authPrisma.$disconnect(),
      runtimeClients.adminPrisma.$disconnect(),
      disconnectDatabase(),
    ]);
  }

  // 4. Graceful shutdown handler
  let isShuttingDown = false;

  async function gracefulShutdown(signal: string): Promise<void> {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logger.info({ signal }, "Received termination signal. Commencing graceful shutdown...");

    // Force exit if drain exceeds 10 seconds
    const forceExitTimer = setTimeout(() => {
      logger.error("Graceful shutdown timeout exceeded (10s). Forcing termination.");
      process.exit(1);
    }, 10000);
    forceExitTimer.unref();

    let serverCloseFailed = false;
    try {
      await closeRuntimeResources();
      logger.info("HTTP server and database connections closed cleanly");
    } catch (closeErr) {
      serverCloseFailed = true;
      logger.error(
        { err: sanitizeErrorForLog(closeErr) },
        "Error closing HTTP server or database pools during shutdown"
      );
    }

    try {
      await disconnectRedis();
      logger.info("Redis connection closed cleanly");
    } catch (redisErr) {
      logger.error(
        { err: sanitizeErrorForLog(redisErr) },
        "Error disconnecting from Redis during shutdown"
      );
    }

    clearTimeout(forceExitTimer);
    logger.info("Graceful shutdown concluded successfully");
    process.exit(serverCloseFailed ? 1 : 0);
  }

  if (registerSignals) {
    process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
    process.on("SIGINT", () => void gracefulShutdown("SIGINT"));

    process.on("uncaughtException", (error) => {
      logger.fatal({ err: sanitizeErrorForLog(error) }, "Uncaught exception detected");
      process.exit(1);
    });

    process.on("unhandledRejection", (reason) => {
      logger.fatal({ err: sanitizeErrorForLog(reason) }, "Unhandled promise rejection detected");
      process.exit(1);
    });
  }

  return {
    app,
    server,
    runtimeClients,
    close: closeRuntimeResources,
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
