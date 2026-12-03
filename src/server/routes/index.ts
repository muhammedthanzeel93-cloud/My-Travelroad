/**
 * My Travelroad — Root API Router
 * Aggregates foundational routes. Future authentication and domain modules mount here.
 */

import { Router, RequestHandler } from "express";
import { PrismaClient } from "@prisma/client";
import { assertExplicitRuntimeClients } from "../../lib/runtime-clients";
import { createHealthRouter } from "./health.routes";
import { createAuthRouter } from "./auth.routes";
import { RedisSessionStore } from "../redis/session.store";
import { createDestinationRouter } from "../destinations/destination.routes";
import { createAdminDestinationRouter } from "../destinations/admin-destination.routes";

export interface ApiRouterOptions {
  prismaClient: PrismaClient;
  authPrismaClient: PrismaClient;
  adminPrismaClient: PrismaClient;
  rateLimiter?: RequestHandler;
  sessionStore?: RedisSessionStore;
  includeRedisReadinessProbe?: boolean;
  readinessTimeoutMs?: number;
  dbReadinessTimeoutMs?: number;
  redisReadinessTimeoutMs?: number;
  isShuttingDown?: () => boolean;
}

export function createApiRouter(options: ApiRouterOptions): Router {
  const { prismaClient, authPrismaClient, adminPrismaClient } =
    assertExplicitRuntimeClients({
      prismaClient: options?.prismaClient,
      authPrismaClient: options?.authPrismaClient,
      adminPrismaClient: options?.adminPrismaClient,
    });

  const router = Router();

  // Foundational health & readiness endpoints
  router.use(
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

  // Module A: Authentication & Identity endpoints
  router.use(
    "/auth",
    createAuthRouter({
      authPrismaClient,
      rateLimiter: options.rateLimiter,
      sessionStore: options.sessionStore,
    })
  );

  // Module D: Destinations (Public Discovery)
  router.use(
    "/destinations",
    createDestinationRouter({
      prismaClient,
    })
  );

  // Module F: Administration — Destinations Management
  router.use(
    "/admin/destinations",
    createAdminDestinationRouter({
      adminPrismaClient,
      authPrismaClient,
    })
  );

  return router;
}
