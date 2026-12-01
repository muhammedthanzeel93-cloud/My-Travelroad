/**
 * My Travelroad — Server Bootstrap & Graceful Shutdown Lifecycle
 * Initializes HTTP listener, establishes database lifecycle, and traps termination signals.
 */

import { createApp } from "./app";
import { env } from "../config/env";
import { logger, sanitizeErrorForLog } from "../config/logger";
import {
  prisma,
  authPrisma,
  adminPrisma,
  connectDatabase,
  disconnectDatabase,
} from "../lib/db";
import { RedisSessionStore, disconnectRedis } from "./redis";

async function bootstrap(): Promise<void> {
  // 1. Establish database connections across active pools
  try {
    await connectDatabase();
    logger.info("Connected to PostgreSQL database successfully");
  } catch (err) {
    logger.fatal(
      { err: sanitizeErrorForLog(err) },
      "Failed to connect to database during bootstrap"
    );
    process.exit(1);
  }

  // 2. Instantiate Express application with role-separated DB pools and Redis session store
  const sessionStore = new RedisSessionStore();
  const hasExplicitRedisConfig = Boolean(
    env.REDIS_URL || env.REDIS_SENTINEL_HOSTS || env.NODE_ENV === "production"
  );

  const app = createApp({
    prismaClient: prisma,
    authPrismaClient: authPrisma,
    adminPrismaClient: adminPrisma,
    sessionStore,
    includeRedisReadinessProbe: hasExplicitRedisConfig,
    corsOrigins: env.CORS_ALLOWED_ORIGINS,
  });

  // 3. Start HTTP server
  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        env: env.NODE_ENV,
        origins: env.CORS_ALLOWED_ORIGINS,
      },
      `Server listening on http://localhost:${env.PORT}`
    );
  });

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

    server.close(async (serverErr) => {
      if (serverErr) {
        logger.error({ err: sanitizeErrorForLog(serverErr) }, "Error closing HTTP server");
      } else {
        logger.info("HTTP server closed to new connections");
      }

      try {
        await disconnectDatabase();
        logger.info("Database connections closed cleanly");
      } catch (dbErr) {
        logger.error(
          { err: sanitizeErrorForLog(dbErr) },
          "Error disconnecting from database during shutdown"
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
      process.exit(serverErr ? 1 : 0);
    });
  }

  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));

  process.on("uncaughtException", (error) => {
    logger.fatal({ error }, "Uncaught exception detected");
    process.exit(1);
  });

  process.on("unhandledRejection", (reason) => {
    logger.fatal({ reason }, "Unhandled promise rejection detected");
    process.exit(1);
  });
}

// Execute bootstrap only when invoked directly
if (require.main === module) {
  bootstrap().catch((err) => {
    logger.fatal({ err }, "Fatal error during server bootstrap");
    process.exit(1);
  });
}

export { bootstrap };
