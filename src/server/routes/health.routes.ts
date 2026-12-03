/**
 * My Travelroad — Health & Readiness Endpoints
 * Basic process liveness and sanitized database connectivity probes.
 */

import { Router, Request, Response } from "express";
import { PrismaClient } from "@prisma/client";
import { assertValidPrismaClient } from "../../lib/runtime-clients";
import { sanitizeErrorForLog } from "../../config/logger";
import { RedisSessionStore } from "../redis/session.store";
import { ApiSuccessResponse, ApiErrorResponse } from "../types/response.types";
import { ErrorCode } from "../errors/error-codes";

export interface HealthRouterOptions {
  prismaClient: PrismaClient;
  sessionStore?: RedisSessionStore;
  includeRedisProbe?: boolean;
}

function isPrismaClientLike(value: unknown): value is PrismaClient {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { $queryRaw?: unknown }).$queryRaw === "function"
  );
}

export function createHealthRouter(
  prismaOrOptions: PrismaClient | HealthRouterOptions
): Router {
  const resolvedOptions: Partial<HealthRouterOptions> = isPrismaClientLike(prismaOrOptions)
    ? { prismaClient: prismaOrOptions }
    : (prismaOrOptions ?? {});
  const prismaClient = assertValidPrismaClient(
    resolvedOptions.prismaClient,
    "prismaClient",
    "health readiness router (app_user_login)"
  );
  const checkRedis = Boolean(resolvedOptions.includeRedisProbe);
  const sessionStore = checkRedis
    ? (resolvedOptions.sessionStore ?? new RedisSessionStore())
    : undefined;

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
   * Readiness probe verifying active database (and optionally Redis) connectivity.
   * Suppresses connection strings, error messages, and internal traces on failure.
   */
  router.get("/ready", async (req: Request, res: Response) => {
    const requestId = req.id || "unknown";
    const timestamp = new Date().toISOString();

    try {
      await prismaClient.$queryRaw`SELECT 1`;
    } catch (err) {
      if (req.log) {
        req.log.error(
          { err: sanitizeErrorForLog(err), requestId },
          "Database readiness probe failed"
        );
      }

      const errorResponse: ApiErrorResponse = {
        success: false,
        error: {
          code: ErrorCode.SERVICE_UNAVAILABLE,
          message: "Database readiness check failed",
          requestId,
          timestamp,
        },
      };

      res.status(503).json(errorResponse);
      return;
    }

    if (checkRedis && sessionStore) {
      const redisReady = await sessionStore.ping();
      if (!redisReady) {
        if (req.log) {
          req.log.error({ requestId }, "Redis readiness probe failed");
        }

        const errorResponse: ApiErrorResponse = {
          success: false,
          error: {
            code: ErrorCode.SERVICE_UNAVAILABLE,
            message: "Redis readiness check failed",
            requestId,
            timestamp,
          },
        };

        res.status(503).json(errorResponse);
        return;
      }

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
