/**
 * My Travelroad — Express Application Factory
 * Configures centralized middleware, security headers, routing, and error handling.
 */

import express, { Express, RequestHandler } from "express";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { PrismaClient } from "@prisma/client";
import { Logger } from "pino";
import { env } from "../config/env";
import { assertExplicitRuntimeClients } from "../lib/runtime-clients";
import { requestIdMiddleware } from "./middleware/request-id";
import { createCorsMiddleware } from "./middleware/cors";
import {
  requestLoggerMiddleware,
  createRequestLoggerMiddleware,
} from "./middleware/request-logger";
import { notFoundHandler, errorHandler } from "./middleware/error-handler";
import { createHealthRouter } from "./routes/health.routes";
import { createApiRouter } from "./routes";
import { RedisSessionStore } from "./redis/session.store";

export interface AppOptions {
  prismaClient: PrismaClient;
  authPrismaClient: PrismaClient;
  adminPrismaClient: PrismaClient;
  corsOrigins?: string[];
  logger?: Logger;
  rateLimiter?: RequestHandler;
  sessionStore?: RedisSessionStore;
  includeRedisReadinessProbe?: boolean;
  readinessTimeoutMs?: number;
  dbReadinessTimeoutMs?: number;
  redisReadinessTimeoutMs?: number;
  isShuttingDown?: () => boolean;
  trustProxy?: boolean | number | string;
}

export function createApp(options: AppOptions): Express {
  const { prismaClient, authPrismaClient, adminPrismaClient } =
    assertExplicitRuntimeClients({
      prismaClient: options?.prismaClient,
      authPrismaClient: options?.authPrismaClient,
      adminPrismaClient: options?.adminPrismaClient,
    });

  const app = express();

  // Configure explicit reverse-proxy trust (defaults false in test/local to block header spoofing)
  app.set("trust proxy", options.trustProxy ?? env.TRUST_PROXY ?? false);

  // 1. Request ID Generation & Tracing
  app.use(requestIdMiddleware);

  // 2. HTTP Security Headers (API CSP default-src 'none', HSTS, nosniff)
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
    })
  );

  // 3. CORS Controls
  const allowedOrigins = options.corsOrigins ?? env.CORS_ALLOWED_ORIGINS;
  app.use(createCorsMiddleware(allowedOrigins));

  // 4. Body Parsing with Explicit Size Limits
  app.use(express.json({ limit: "100kb" }));

  // 5. Cookie Parser
  app.use(cookieParser());

  // 6. Correlated Request Logger
  app.use(
    options.logger
      ? createRequestLoggerMiddleware(options.logger)
      : requestLoggerMiddleware
  );

  // 7. Route Mounting
  // Top-level liveness & readiness probes for load balancers / container orchestrators
  app.use(
    "/health",
    createHealthRouter({
      prismaClient,
      authPrismaClient,
      adminPrismaClient,
      sessionStore: options.sessionStore,
      includeRedisProbe: options.includeRedisReadinessProbe,
      readinessTimeoutMs: options.readinessTimeoutMs,
      dbTimeoutMs: options.dbReadinessTimeoutMs,
      redisTimeoutMs: options.redisReadinessTimeoutMs,
      isShuttingDown: options.isShuttingDown,
    })
  );

  // Versioned API routes
  app.use(
    "/api/v1",
    createApiRouter({
      prismaClient,
      authPrismaClient,
      adminPrismaClient,
      rateLimiter: options.rateLimiter,
      sessionStore: options.sessionStore,
      includeRedisReadinessProbe: options.includeRedisReadinessProbe,
      readinessTimeoutMs: options.readinessTimeoutMs,
      dbReadinessTimeoutMs: options.dbReadinessTimeoutMs,
      redisReadinessTimeoutMs: options.redisReadinessTimeoutMs,
      isShuttingDown: options.isShuttingDown,
    })
  );

  // 8. 404 Catch-All Handler
  app.use(notFoundHandler);

  // 9. Centralized Error Handler
  app.use(errorHandler);

  return app;
}
