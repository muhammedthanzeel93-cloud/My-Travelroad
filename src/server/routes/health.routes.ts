/**
 * My Travelroad — Health & Readiness Endpoints
 * Basic process liveness and sanitized database connectivity probes.
 */

import { Router, Request, Response } from "express";
import { PrismaClient } from "@prisma/client";
import { env } from "../../config/env";
import { sanitizeErrorForLog } from "../../config/logger";
import {
  parseReadinessTimeoutMs,
  probePostgresReadiness,
  probeRedisReadiness,
  type ReadinessPingableStore,
} from "../../lib/readiness";
import {
  DatabaseConfigurationError,
  assertAllNonDefaultSingletons,
  assertExplicitRuntimeClients,
} from "../../lib/runtime-clients";
import { RedisSessionStore } from "../redis/session.store";
import { ApiSuccessResponse, ApiErrorResponse } from "../types/response.types";
import { ErrorCode } from "../errors/error-codes";

export interface HealthRouterOptions {
  prismaClient: PrismaClient;
  authPrismaClient: PrismaClient;
  adminPrismaClient: PrismaClient;
  sessionStore?: ReadinessPingableStore;
  includeRedisProbe?: boolean;
  readinessTimeoutMs?: number;
  dbTimeoutMs?: number;
  redisTimeoutMs?: number;
  isShuttingDown?: () => boolean;
}

function sendReadinessUnavailable(
  res: Response,
  requestId: string,
  timestamp: string,
  message: string
): void {
  const errorResponse: ApiErrorResponse = {
    success: false,
    error: {
      code: ErrorCode.SERVICE_UNAVAILABLE,
      message,
      requestId,
      timestamp,
    },
  };
  res.status(503).json(errorResponse);
}

export function createHealthRouter(options: HealthRouterOptions): Router {
  const { prismaClient, authPrismaClient, adminPrismaClient } =
    assertExplicitRuntimeClients({
      prismaClient: options?.prismaClient,
      authPrismaClient: options?.authPrismaClient,
      adminPrismaClient: options?.adminPrismaClient,
    });
  assertAllNonDefaultSingletons(
    { prismaClient, authPrismaClient, adminPrismaClient },
    "health readiness router"
  );

  const baseTimeoutMs =
    options?.readinessTimeoutMs !== undefined
      ? parseReadinessTimeoutMs(options.readinessTimeoutMs, "readinessTimeoutMs")
      : parseReadinessTimeoutMs(env.READINESS_PROBE_TIMEOUT_MS, "READINESS_PROBE_TIMEOUT_MS");
  const dbTimeoutMs =
    options?.dbTimeoutMs !== undefined
      ? parseReadinessTimeoutMs(options.dbTimeoutMs, "dbTimeoutMs")
      : baseTimeoutMs;
  const redisTimeoutMs =
    options?.redisTimeoutMs !== undefined
      ? parseReadinessTimeoutMs(options.redisTimeoutMs, "redisTimeoutMs")
      : baseTimeoutMs;

  const checkRedis = Boolean(options?.includeRedisProbe);
  const isShuttingDown = options?.isShuttingDown;
  const sessionStore: ReadinessPingableStore | undefined = checkRedis
    ? (options?.sessionStore ?? new RedisSessionStore())
    : undefined;
  if (checkRedis && (!sessionStore || typeof sessionStore.ping !== "function")) {
    throw new DatabaseConfigurationError(
      "CONFIGURATION ERROR: Health readiness router requires a valid sessionStore exposing ping() when includeRedisProbe is enabled."
    );
  }

  const router = Router();

  /**
   * GET /health
   * Liveness probe verifying process responsiveness.
   */
  router.get("/", (_req: Request, res: Response) => {
    const response: ApiSuccessResponse<{
      status: string;
      uptime: number;
      timestamp: string;
    }> = {
      success: true,
      data: {
        status: "ok",
        uptime: process.uptime(),
        timestamp: new Date().toISOString(),
      },
    };

    res.status(200).json(response);
  });

  /**
   * GET /health/ready
   * Readiness probe verifying active connectivity across all three runtime PostgreSQL pools
   * (app, auth, admin) and optionally Redis within bounded execution timeouts.
   * Suppresses connection strings, role names, internal timeout diagnostics, and traces on failure.
   */
  router.get("/ready", async (req: Request, res: Response) => {
    const requestId = req.id || "unknown";
    const timestamp = new Date().toISOString();

    if (isShuttingDown?.()) {
      if (req.log) {
        req.log.warn({ requestId }, "Readiness probe rejected because server is shutting down");
      }
      sendReadinessUnavailable(
        res,
        requestId,
        timestamp,
        "Server is shutting down"
      );
      return;
    }

    const dbTargets = [
      { label: "app_db", client: prismaClient },
      { label: "auth_db", client: authPrismaClient },
      { label: "admin_db", client: adminPrismaClient },
    ] as const;

    const [dbOutcomes, redisOutcome] = await Promise.all([
      Promise.all(
        dbTargets.map((target) =>
          probePostgresReadiness(target.client, target.label, dbTimeoutMs)
        )
      ),
      checkRedis && sessionStore
        ? probeRedisReadiness(sessionStore, redisTimeoutMs)
        : Promise.resolve(null),
    ]);

    const failedDb = dbOutcomes.find((outcome) => !outcome.ok);
    if (failedDb) {
      if (req.log) {
        req.log.error(
          {
            err: sanitizeErrorForLog(failedDb.error),
            failedPools: dbOutcomes.filter((o) => !o.ok).map((o) => o.label),
            timedOut: dbOutcomes.some((o) => o.timedOut),
            requestId,
          },
          "Database readiness probe failed"
        );
      }

      sendReadinessUnavailable(
        res,
        requestId,
        timestamp,
        "Database readiness check failed"
      );
      return;
    }

    if (redisOutcome && !redisOutcome.ok) {
      if (req.log) {
        req.log.error(
          {
            err: sanitizeErrorForLog(redisOutcome.error),
            timedOut: redisOutcome.timedOut,
            requestId,
          },
          "Redis readiness probe failed"
        );
      }

      sendReadinessUnavailable(
        res,
        requestId,
        timestamp,
        "Redis readiness check failed"
      );
      return;
    }

    if (checkRedis && sessionStore) {
      const response: ApiSuccessResponse<{
        status: string;
        database: string;
        redis: string;
        timestamp: string;
      }> = {
        success: true,
        data: {
          status: "ready",
          database: "connected",
          redis: "connected",
          timestamp,
        },
      };

      res.status(200).json(response);
      return;
    }

    const response: ApiSuccessResponse<{
      status: string;
      database: string;
      timestamp: string;
    }> = {
      success: true,
      data: {
        status: "ready",
        database: "connected",
        timestamp,
      },
    };

    res.status(200).json(response);
  });

  return router;
}
