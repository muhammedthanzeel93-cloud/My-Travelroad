/**
 * My Travelroad — PostgreSQL Connection Pool Limits, Timeout Bounds & PgBouncer Enforcement Tests
 * (TASK 02-B2-E3: LFC-04)
 */

import net from "node:net";
import { describe, it, expect, vi, afterEach } from "vitest";
import type { PrismaClient } from "@prisma/client";
import request from "supertest";
import { validateEnv } from "../../../src/config/env";
import {
  DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS,
  DEFAULT_PG_CONNECT_TIMEOUT_SEC,
  DEFAULT_PG_POOL_TIMEOUT_SEC,
  DEFAULT_ROLE_CONNECTION_LIMITS,
  HARD_MAX_COMBINED_RUNTIME_CONNECTIONS,
  MAX_ADMIN_CONNECTION_LIMIT,
  MAX_APP_CONNECTION_LIMIT,
  MAX_AUTH_CONNECTION_LIMIT,
  MAX_DIRECT_CONNECTION_LIMIT,
  MAX_PG_CONNECT_TIMEOUT_SEC,
  MAX_PG_POOL_TIMEOUT_SEC,
  MAX_PG_SOCKET_TIMEOUT_SEC,
  MAX_PG_STATEMENT_CACHE_SIZE,
  MIN_COMBINED_RUNTIME_CONNECTIONS,
  MIN_POSTGRES_CONNECTION_LIMIT,
  SUPPORTED_PRISMA_POSTGRES_QUERY_PARAMS,
  assertDeploymentPoolBudgetWithinLimit,
  calculateDeploymentPoolBudget,
  getUnsupportedPrismaQueryParams,
  inspectPooledEndpointIndicators,
  isDisallowedDirectMigrationUrl,
  isPooledPostgresUrl,
  resolveRuntimeDatasourceUrl,
  resolveRuntimePoolPolicy,
} from "../../../src/config/postgres-url";
import {
  assertProductionRolePoolsConfigured,
  assertRuntimeRolePoolsConfigured,
  connectDatabase,
  disconnectDatabase,
  resolveRuntimePoolPolicy as resolveDbPoolPolicy,
} from "../../../src/lib/db";
import { bootstrap } from "../../../src/server/index";
import { RedisSessionStore } from "../../../src/server/redis";

const VALID_JWT_SECRET = "test-secret-at-least-32-characters-long-for-e3!";
const TEST_SECRET = "SuperSecret_PoolPolicy_Pass_9988";

function validProductionEnv(
  overrides: Record<string, string | undefined> = {}
): Record<string, string | undefined> {
  return {
    NODE_ENV: "production",
    PORT: "4000",
    JWT_SECRET: VALID_JWT_SECRET,
    CORS_ALLOWED_ORIGINS: "https://mytravelroad.example.com",
    REDIS_URL: "rediss://default:RedisSecret_777@cache.example.com:6380",
    DATABASE_NAME: "mytravelroad",
    DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
    DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
    DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
    DIRECT_URL: `postgresql://migration_owner:${TEST_SECRET}@db.example.com:5432/mytravelroad?schema=public&sslmode=verify-full`,
    ...overrides,
  };
}

function validDevEnv(
  overrides: Record<string, string | undefined> = {}
): Record<string, string | undefined> {
  return {
    NODE_ENV: "development",
    PORT: "4000",
    JWT_SECRET: VALID_JWT_SECRET,
    CORS_ALLOWED_ORIGINS: "http://localhost:3000",
    DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test`,
    DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test`,
    DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test`,
    ...overrides,
  };
}

function assertErrorDoesNotLeakSecrets(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  expect(message).not.toContain(TEST_SECRET);
  expect(message).not.toContain("postgresql://");
  expect(message).not.toContain("postgres://");
  expect(message).not.toContain("db.example.com");
  expect(message).not.toContain("pooler.example.com");
  expect(message).not.toContain("aws-0-ap-south-1");
  return message;
}

describe("PostgreSQL Connection Pool Limits & PgBouncer Enforcement (TASK 02-B2-E3 / LFC-04)", () => {
  afterEach(async () => {
    await disconnectDatabase().catch(() => {});
  });

  describe("1. Valid pool sizing, timeout bounds, and documented defaults", () => {
    it("accepts valid connection_limit, connect_timeout, pool_timeout, socket_timeout, and statement_cache_size bounds in production", () => {
      const envMap = validProductionEnv({
        DB_MAX_POOL_CONNECTIONS: "25",
        DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@ep-main-pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=15&connect_timeout=1&pool_timeout=1&socket_timeout=60&statement_cache_size=0`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@ep-main-pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=require&connection_limit=5&connect_timeout=30&pool_timeout=30&socket_timeout=1`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@ep-main-pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-ca&connection_limit=5&connect_timeout=10&pool_timeout=15`,
        DIRECT_URL: `postgresql://migration_owner:${TEST_SECRET}@db.example.com:5432/mytravelroad?sslmode=verify-full&connection_limit=2&connect_timeout=10&pool_timeout=10&statement_cache_size=100`,
      });

      const parsed = validateEnv(envMap);
      expect(parsed.DB_MAX_POOL_CONNECTIONS).toBe(25);
      expect(() => assertProductionRolePoolsConfigured(envMap)).not.toThrow();

      const policy = resolveDbPoolPolicy({
        databaseUrl: envMap.DATABASE_URL,
        authUrl: envMap.DATABASE_AUTH_URL,
        adminUrl: envMap.DATABASE_ADMIN_URL,
        maxCombinedConnections: envMap.DB_MAX_POOL_CONNECTIONS,
      });
      expect(policy.totalConnections).toBe(25);
      expect(policy.app).toMatchObject({
        connectionLimit: 15,
        connectTimeout: 1,
        poolTimeout: 1,
        socketTimeout: 60,
        statementCacheSize: 0,
        connectionLimitSource: "explicit",
        isPooled: true,
      });
    });

    it("permits omitted connection_limit/timeouts in development/test and materializes documented 10/5/5 defaults in connectDatabase without rewriting invalid URLs", async () => {
      const dev = validDevEnv();
      expect(() => validateEnv(dev)).not.toThrow();
      expect(() => assertRuntimeRolePoolsConfigured(dev)).not.toThrow();

      const resolved = resolveRuntimePoolPolicy({
        databaseUrl: dev.DATABASE_URL,
        authUrl: dev.DATABASE_AUTH_URL,
        adminUrl: dev.DATABASE_ADMIN_URL,
      });
      expect(resolved).toMatchObject({
        totalConnections: DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS,
        maxCombinedConnections: DEFAULT_MAX_COMBINED_RUNTIME_CONNECTIONS,
        app: {
          connectionLimit: DEFAULT_ROLE_CONNECTION_LIMITS.DATABASE_URL,
          connectTimeout: DEFAULT_PG_CONNECT_TIMEOUT_SEC,
          poolTimeout: DEFAULT_PG_POOL_TIMEOUT_SEC,
          connectionLimitSource: "default",
        },
        auth: {
          connectionLimit: DEFAULT_ROLE_CONNECTION_LIMITS.DATABASE_AUTH_URL,
          connectTimeout: DEFAULT_PG_CONNECT_TIMEOUT_SEC,
          poolTimeout: DEFAULT_PG_POOL_TIMEOUT_SEC,
          connectionLimitSource: "default",
        },
        admin: {
          connectionLimit: DEFAULT_ROLE_CONNECTION_LIMITS.DATABASE_ADMIN_URL,
          connectTimeout: DEFAULT_PG_CONNECT_TIMEOUT_SEC,
          poolTimeout: DEFAULT_PG_POOL_TIMEOUT_SEC,
          connectionLimitSource: "default",
        },
      });

      const createdUrls: string[] = [];
      const connected = await connectDatabase(dev, {
        clientFactory: (datasourceUrl) => {
          createdUrls.push(datasourceUrl);
          return {
            $connect: vi.fn().mockResolvedValue(undefined),
            $disconnect: vi.fn().mockResolvedValue(undefined),
          } as unknown as PrismaClient;
        },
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
      expect(createdUrls).toHaveLength(3);
      expect(new URL(createdUrls[0]).searchParams.get("connection_limit")).toBe("10");
      expect(new URL(createdUrls[1]).searchParams.get("connection_limit")).toBe("5");
      expect(new URL(createdUrls[2]).searchParams.get("connection_limit")).toBe("5");
      for (const materialized of createdUrls) {
        const u = new URL(materialized);
        expect(u.searchParams.get("connect_timeout")).toBe(String(DEFAULT_PG_CONNECT_TIMEOUT_SEC));
        expect(u.searchParams.get("pool_timeout")).toBe(String(DEFAULT_PG_POOL_TIMEOUT_SEC));
      }

      // Invalid URLs fail closed BEFORE clientFactory runs (never silently rewritten)
      const rewriteCheckFactory = vi.fn();
      await expect(
        connectDatabase(
          validDevEnv({
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?connection_limit=0`,
          }),
          { clientFactory: rewriteCheckFactory }
        )
      ).rejects.toThrow(/connection_limit/);
      expect(rewriteCheckFactory).not.toHaveBeenCalled();
    });

    it("rejects omitted connection_limit, connect_timeout, or pool_timeout in production across all three runtime URLs", () => {
      const omitParam = (url: string, param: string): string => {
        const parsed = new URL(url);
        parsed.searchParams.delete(param);
        return parsed.toString();
      };

      const base = validProductionEnv();
      for (const field of ["DATABASE_URL", "DATABASE_AUTH_URL", "DATABASE_ADMIN_URL"] as const) {
        for (const param of ["connection_limit", "connect_timeout", "pool_timeout"] as const) {
          const brokenEnv = {
            ...base,
            [field]: omitParam(base[field]!, param),
          };
          let envErr: unknown;
          try {
            validateEnv(brokenEnv);
          } catch (e) {
            envErr = e;
          }
          expect(envErr).toBeInstanceOf(Error);
          const msg = assertErrorDoesNotLeakSecrets(envErr);
          expect(msg).toContain(field);
          expect(msg).toContain(param);

          expect(() => assertProductionRolePoolsConfigured(brokenEnv)).toThrow(param);
        }
      }
    });
  });

  describe("2. Invalid numeric, duplicate, and excessive URL parameter rejection", () => {
    it("rejects zero, negative, fractional, malformed, mixed-case, and excessive connection_limit values across runtime & DIRECT_URL", () => {
      const invalidCases = [
        "0",
        "-1",
        "-10",
        "5.5",
        "10.0",
        "1e1",
        "abc",
        "",
        " 5",
        String(MIN_POSTGRES_CONNECTION_LIMIT - 1),
      ];

      for (const badVal of invalidCases) {
        const dev = validDevEnv({
          DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?connection_limit=${encodeURIComponent(
            badVal
          )}`,
        });
        let err: unknown;
        try {
          validateEnv(dev);
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(Error);
        assertErrorDoesNotLeakSecrets(err);
      }

      // Per-role ceilings (app <= 15, auth <= 10, admin <= 10, direct <= 5)
      expect(() =>
        validateEnv(
          validProductionEnv({
            DB_MAX_POOL_CONNECTIONS: "30",
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=${
              MAX_APP_CONNECTION_LIMIT + 1
            }&connect_timeout=5&pool_timeout=10`,
          })
        )
      ).toThrow(/connection_limit/);

      expect(() =>
        validateEnv(
          validProductionEnv({
            DB_MAX_POOL_CONNECTIONS: "30",
            DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=${
              MAX_AUTH_CONNECTION_LIMIT + 1
            }&connect_timeout=5&pool_timeout=10`,
          })
        )
      ).toThrow(/connection_limit/);

      expect(() =>
        validateEnv(
          validProductionEnv({
            DB_MAX_POOL_CONNECTIONS: "30",
            DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=${
              MAX_ADMIN_CONNECTION_LIMIT + 1
            }&connect_timeout=5&pool_timeout=10`,
          })
        )
      ).toThrow(/connection_limit/);

      expect(() =>
        validateEnv(
          validProductionEnv({
            DIRECT_URL: `postgresql://migration_owner:${TEST_SECRET}@db.example.com:5432/mytravelroad?sslmode=verify-full&connection_limit=${
              MAX_DIRECT_CONNECTION_LIMIT + 1
            }`,
          })
        )
      ).toThrow(/DIRECT_URL.*connection_limit/);

      // Mixed-case query key bypass (e.g., CONNECTION_LIMIT=10 ignored by Rust driver)
      expect(() =>
        validateEnv(
          validDevEnv({
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?CONNECTION_LIMIT=10`,
          })
        )
      ).toThrow(/lowercase canonical naming/);
    });

    it("rejects invalid connect_timeout, pool_timeout, socket_timeout, and statement_cache_size values", () => {
      const badConnectTimeouts = ["0", "-2", "1.5", "fast", String(MAX_PG_CONNECT_TIMEOUT_SEC + 1)];
      for (const bad of badConnectTimeouts) {
        expect(() =>
          validateEnv(
            validDevEnv({
              DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?connect_timeout=${bad}`,
            })
          )
        ).toThrow(/connect_timeout/);
      }

      const badPoolTimeouts = ["0", "-1", "2.2", "none", String(MAX_PG_POOL_TIMEOUT_SEC + 1)];
      for (const bad of badPoolTimeouts) {
        expect(() =>
          validateEnv(
            validDevEnv({
              DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?pool_timeout=${bad}`,
            })
          )
        ).toThrow(/pool_timeout/);
      }

      for (const bad of ["0", "-5", "abc", String(MAX_PG_SOCKET_TIMEOUT_SEC + 1)]) {
        expect(() =>
          validateEnv(
            validDevEnv({
              DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?socket_timeout=${bad}`,
            })
          )
        ).toThrow(/socket_timeout/);
      }

      for (const bad of ["-1", "10.5", "abc", String(MAX_PG_STATEMENT_CACHE_SIZE + 1)]) {
        expect(() =>
          validateEnv(
            validDevEnv({
              DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?statement_cache_size=${bad}`,
            })
          )
        ).toThrow(/statement_cache_size/);
      }
    });

    it("detects and rejects duplicate security-sensitive URL query parameters including case variants", () => {
      const duplicateCases = [
        `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?connection_limit=5&connection_limit=50`,
        `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?connection_limit=5&CONNECTION_LIMIT=10`,
        `postgresql://app_user_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&pgbouncer=false&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        `postgresql://app_user_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&PgBouncer=false&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?connect_timeout=5&connect_timeout=10`,
        `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?pool_timeout=10&pool_timeout=20`,
        `postgresql://app_user_login:${TEST_SECRET}@db.example.com:5432/mytravelroad?sslmode=verify-full&sslmode=disable&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?schema=public&schema=private`,
      ];

      for (const badUrl of duplicateCases) {
        let err: unknown;
        try {
          validateEnv(validDevEnv({ DATABASE_URL: badUrl }));
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(Error);
        const msg = assertErrorDoesNotLeakSecrets(err);
        expect(msg).toMatch(/duplicate/i);
      }
    });
  });

  describe("3. Combined application pool budget enforcement", () => {
    it("enforces combined limit <= DB_MAX_POOL_CONNECTIONS (default 20, bounded override 3..30)", () => {
      // 15 + 5 + 5 = 25 > default 20 -> rejected
      let overDefaultErr: unknown;
      try {
        validateEnv(
          validProductionEnv({
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=15&connect_timeout=5&pool_timeout=10`,
          })
        );
      } catch (e) {
        overDefaultErr = e;
      }
      expect(overDefaultErr).toBeInstanceOf(Error);
      expect(assertErrorDoesNotLeakSecrets(overDefaultErr)).toMatch(
        /Combined PostgreSQL runtime pool connection_limit allocation \(25\) exceeds the approved per-instance budget \(20\)/
      );

      // Rebalancing to 12 + 4 + 4 = 20 passes under default budget
      expect(() =>
        validateEnv(
          validProductionEnv({
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=12&connect_timeout=5&pool_timeout=10`,
            DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=4&connect_timeout=5&pool_timeout=10`,
            DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=4&connect_timeout=5&pool_timeout=10`,
          })
        )
      ).not.toThrow();

      // Raising DB_MAX_POOL_CONNECTIONS to 30 allows 15 + 8 + 7 = 30
      expect(() =>
        validateEnv(
          validProductionEnv({
            DB_MAX_POOL_CONNECTIONS: "30",
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=15&connect_timeout=5&pool_timeout=10`,
            DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=8&connect_timeout=5&pool_timeout=10`,
            DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=7&connect_timeout=5&pool_timeout=10`,
          })
        )
      ).not.toThrow();

      // 15 + 9 + 7 = 31 > hard ceiling 30 -> rejected
      expect(() =>
        validateEnv(
          validProductionEnv({
            DB_MAX_POOL_CONNECTIONS: String(HARD_MAX_COMBINED_RUNTIME_CONNECTIONS),
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=15&connect_timeout=5&pool_timeout=10`,
            DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=9&connect_timeout=5&pool_timeout=10`,
            DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=7&connect_timeout=5&pool_timeout=10`,
          })
        )
      ).toThrow(/exceeds the approved per-instance budget/);

      // Reject invalid DB_MAX_POOL_CONNECTIONS outside [3, 30] in connectDatabase too
      expect(() =>
        assertRuntimeRolePoolsConfigured(
          validDevEnv({ DB_MAX_POOL_CONNECTIONS: String(MIN_COMBINED_RUNTIME_CONNECTIONS - 1) })
        )
      ).toThrow(/DB_MAX_POOL_CONNECTIONS/);
      expect(() =>
        assertRuntimeRolePoolsConfigured(
          validDevEnv({ DB_MAX_POOL_CONNECTIONS: String(HARD_MAX_COMBINED_RUNTIME_CONNECTIONS + 1) })
        )
      ).toThrow(/DB_MAX_POOL_CONNECTIONS/);
    });
  });

  describe("4. Endpoint heuristics, Prisma compatibility flag, operator-declared mode, DIRECT_URL & tenant suffixes", () => {
    it("separates URL heuristics, Prisma pgbouncer=true flag, and operator DB_PGBOUNCER_MODE without claiming remote verification", () => {
      // 4a. Generic pooler hostname on port 5432 (undeclared mode): URL pooler heuristic only, no pgbouncer=true forced
      const genericPooler5432Url = `postgresql://app_user_login:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10&statement_cache_size=100`;
      const neonPort5432Url = `postgresql://app_user_login:${TEST_SECRET}@ep-wild-pine-pooler.us-east-1.example.com:5432/mytravelroad?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`;

      const pooler5432Indicators = inspectPooledEndpointIndicators(new URL(genericPooler5432Url));
      expect(pooler5432Indicators).toEqual({
        hasPoolerHostnameHeuristic: true,
        hasTransactionPoolerPortHeuristic: false,
        hasPrismaPgBouncerCompatibilityFlag: false,
        prismaPgBouncerFlagValue: undefined,
        isDetectedPoolerEndpoint: true,
        declaredPgBouncerServerMode: undefined,
        isTransactionPoolingDeclared: false,
        isStatementPoolingDeclared: false,
        isSessionPoolingDeclared: false,
        isRemoteServerModeVerified: false,
        requiresPrismaPgBouncerCompatibility: false,
        isPooled: true,
      });
      expect(isPooledPostgresUrl(new URL(genericPooler5432Url))).toBe(true);
      expect("isConfirmedTransactionPooler" in pooler5432Indicators).toBe(false);

      // 4b. Pooler hostname on port 6543 and non-pooler hostname on port 6543 (detected by port heuristic)
      const pooler6543Url = `postgresql://app_user_login:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`;
      const pooler6543Indicators = inspectPooledEndpointIndicators(new URL(pooler6543Url));
      expect(pooler6543Indicators).toEqual({
        hasPoolerHostnameHeuristic: true,
        hasTransactionPoolerPortHeuristic: true,
        hasPrismaPgBouncerCompatibilityFlag: true,
        prismaPgBouncerFlagValue: "true",
        isDetectedPoolerEndpoint: true,
        declaredPgBouncerServerMode: undefined,
        isTransactionPoolingDeclared: false,
        isStatementPoolingDeclared: false,
        isSessionPoolingDeclared: false,
        isRemoteServerModeVerified: false,
        requiresPrismaPgBouncerCompatibility: true,
        isPooled: true,
      });
      expect(isPooledPostgresUrl(new URL(pooler6543Url))).toBe(true);
      expect("isConfirmedTransactionPooler" in pooler6543Indicators).toBe(false);

      const nonPoolerHostPort6543Url = `postgresql://app_user_login:${TEST_SECRET}@db.example.com:6543/mytravelroad?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`;
      expect(inspectPooledEndpointIndicators(new URL(nonPoolerHostPort6543Url))).toMatchObject({
        hasPoolerHostnameHeuristic: false,
        hasTransactionPoolerPortHeuristic: true,
        hasPrismaPgBouncerCompatibilityFlag: false,
        isDetectedPoolerEndpoint: true,
        isPooled: true,
        isRemoteServerModeVerified: false,
      });
      expect(isPooledPostgresUrl(new URL(nonPoolerHostPort6543Url))).toBe(true);

      // 4c. Normal custom hostname & custom port WITHOUT vs. WITH ?pgbouncer=true:
      // Neither qualifies as a detected pooler endpoint; ?pgbouncer=true only sets hasPrismaPgBouncerCompatibilityFlag
      const plainCustomEndpointUrl = `postgresql://app_user_login:${TEST_SECRET}@custom-db.internal.example.com:6432/mytravelroad?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`;
      const plainCustomIndicators = inspectPooledEndpointIndicators(new URL(plainCustomEndpointUrl));
      expect(plainCustomIndicators).toEqual({
        hasPoolerHostnameHeuristic: false,
        hasTransactionPoolerPortHeuristic: false,
        hasPrismaPgBouncerCompatibilityFlag: false,
        prismaPgBouncerFlagValue: undefined,
        isDetectedPoolerEndpoint: false,
        declaredPgBouncerServerMode: undefined,
        isTransactionPoolingDeclared: false,
        isStatementPoolingDeclared: false,
        isSessionPoolingDeclared: false,
        isRemoteServerModeVerified: false,
        requiresPrismaPgBouncerCompatibility: false,
        isPooled: false,
      });
      expect(isPooledPostgresUrl(new URL(plainCustomEndpointUrl))).toBe(false);

      const customEndpointWithFlagUrl = `postgresql://app_user_login:${TEST_SECRET}@custom-db.internal.example.com:6432/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`;
      const customFlagIndicators = inspectPooledEndpointIndicators(new URL(customEndpointWithFlagUrl));
      expect(customFlagIndicators).toEqual({
        hasPoolerHostnameHeuristic: false,
        hasTransactionPoolerPortHeuristic: false,
        hasPrismaPgBouncerCompatibilityFlag: true,
        prismaPgBouncerFlagValue: "true",
        isDetectedPoolerEndpoint: false,
        declaredPgBouncerServerMode: undefined,
        isTransactionPoolingDeclared: false,
        isStatementPoolingDeclared: false,
        isSessionPoolingDeclared: false,
        isRemoteServerModeVerified: false,
        requiresPrismaPgBouncerCompatibility: false,
        isPooled: false,
      });
      expect(isPooledPostgresUrl(new URL(customEndpointWithFlagUrl))).toBe(false);

      // DIRECT_URL rejects ?pgbouncer=true independently even when endpoint heuristics are false
      const directCustomFlagUrl = `postgresql://migration_owner:${TEST_SECRET}@db.example.com:5432/mytravelroad?pgbouncer=true&sslmode=verify-full`;
      expect(inspectPooledEndpointIndicators(new URL(directCustomFlagUrl))).toMatchObject({
        isDetectedPoolerEndpoint: false,
        isPooled: false,
        hasPrismaPgBouncerCompatibilityFlag: true,
        isRemoteServerModeVerified: false,
      });
      expect(isPooledPostgresUrl(new URL(directCustomFlagUrl))).toBe(false);
      expect(isDisallowedDirectMigrationUrl(new URL(directCustomFlagUrl))).toBe(true);

      // 4d. Operator-declared modes (transaction, session, statement) always stay distinct from remote verification
      const txDeclaredIndicators = inspectPooledEndpointIndicators(
        new URL(customEndpointWithFlagUrl),
        "transaction"
      );
      expect(txDeclaredIndicators).toMatchObject({
        declaredPgBouncerServerMode: "transaction",
        isTransactionPoolingDeclared: true,
        isStatementPoolingDeclared: false,
        isSessionPoolingDeclared: false,
        isDetectedPoolerEndpoint: false,
        hasPrismaPgBouncerCompatibilityFlag: true,
        requiresPrismaPgBouncerCompatibility: true,
        isRemoteServerModeVerified: false,
      });

      const stmtDeclaredIndicators = inspectPooledEndpointIndicators(
        new URL(customEndpointWithFlagUrl),
        "statement"
      );
      expect(stmtDeclaredIndicators).toMatchObject({
        declaredPgBouncerServerMode: "statement",
        isTransactionPoolingDeclared: false,
        isStatementPoolingDeclared: true,
        isSessionPoolingDeclared: false,
        requiresPrismaPgBouncerCompatibility: true,
        isRemoteServerModeVerified: false,
      });

      const sessionDeclaredIndicators = inspectPooledEndpointIndicators(
        new URL(genericPooler5432Url),
        "session"
      );
      expect(sessionDeclaredIndicators).toMatchObject({
        declaredPgBouncerServerMode: "session",
        isTransactionPoolingDeclared: false,
        isStatementPoolingDeclared: false,
        isSessionPoolingDeclared: true,
        requiresPrismaPgBouncerCompatibility: false,
        isRemoteServerModeVerified: false,
      });

      // resolveRuntimePoolPolicy keeps isPooled=false for plain host + ?pgbouncer=true while surfacing compatibility flag honestly
      const policy = resolveDbPoolPolicy({
        databaseUrl: customEndpointWithFlagUrl,
        authUrl: `postgresql://auth_service_login:${TEST_SECRET}@custom-db.internal.example.com:6432/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        adminUrl: `postgresql://admin_service_login:${TEST_SECRET}@custom-db.internal.example.com:6432/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
      });
      expect(policy.app.isPooled).toBe(false);
      expect(policy.app.poolerIndicators?.isDetectedPoolerEndpoint).toBe(false);
      expect(policy.app.poolerIndicators?.isRemoteServerModeVerified).toBe(false);
      expect(policy.app.poolerIndicators?.hasPrismaPgBouncerCompatibilityFlag).toBe(true);
      expect(policy.app.poolerIndicators?.isTransactionPoolingDeclared).toBe(false);

      // Accepted runtime configurations across all valid classification combinations:
      // - Generic pooler hostnames on port 5432 (with statement_cache_size=100 or omitted)
      // - Custom host & port with ?pgbouncer=true and undeclared DB_PGBOUNCER_MODE
      // - DB_PGBOUNCER_MODE="session" on 5432 (without pgbouncer, with pgbouncer=false, AND with redundant pgbouncer=true when statement_cache_size <= 0)
      // - DB_PGBOUNCER_MODE="session" on custom port 6543 WITH pgbouncer=true (custom session pooler bound on 6543 stays safe in either server mode)
      // - DB_PGBOUNCER_MODE="transaction" and "statement" with ?pgbouncer=true on custom host/port
      const validConfigs: Array<Record<string, string | undefined>> = [
        validProductionEnv({ DATABASE_URL: genericPooler5432Url }),
        validProductionEnv({ DATABASE_URL: neonPort5432Url }),
        validProductionEnv({ DATABASE_URL: customEndpointWithFlagUrl }),
        validProductionEnv({
          DB_PGBOUNCER_MODE: "session",
          DATABASE_URL: genericPooler5432Url,
          DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?pgbouncer=false&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
          DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        }),
        validProductionEnv({
          DB_PGBOUNCER_MODE: "session",
          DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@custom-db.internal.example.com:6432/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?pgbouncer=true&statement_cache_size=0&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
          DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        }),
        validProductionEnv({
          DB_PGBOUNCER_MODE: "transaction",
          DATABASE_URL: customEndpointWithFlagUrl,
        }),
        validProductionEnv({
          DB_PGBOUNCER_MODE: "statement",
          DATABASE_URL: customEndpointWithFlagUrl,
        }),
      ];

      for (const validConfig of validConfigs) {
        expect(() => validateEnv(validConfig)).not.toThrow();
      }

      // Transaction/statement declarations and port 6543 convention heuristic require ?pgbouncer=true
      const missingFlagTransactionCases = [
        {
          desc: "pooler hostname on port 6543 without pgbouncer=true",
          env: validProductionEnv({
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          }),
        },
        {
          desc: "port 6543 with DB_PGBOUNCER_MODE=session but missing pgbouncer=true (remote mode cannot be verified)",
          env: validProductionEnv({
            DB_PGBOUNCER_MODE: "session",
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@db.example.com:6543/mytravelroad?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          }),
        },
        {
          desc: "pooler host on 5432 when DB_PGBOUNCER_MODE=transaction omits pgbouncer=true",
          env: validProductionEnv({
            DB_PGBOUNCER_MODE: "transaction",
            DATABASE_URL: neonPort5432Url,
          }),
        },
        {
          desc: "custom host on 5432 when DB_PGBOUNCER_MODE=statement omits pgbouncer=true",
          env: validProductionEnv({
            DB_PGBOUNCER_MODE: "statement",
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@custom-db.internal.example.com:5432/mytravelroad?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          }),
        },
      ];

      for (const testCase of missingFlagTransactionCases) {
        let err: unknown;
        try {
          validateEnv(testCase.env);
        } catch (e) {
          err = e;
        }
        expect(err, testCase.desc).toBeInstanceOf(Error);
        const msg = assertErrorDoesNotLeakSecrets(err);
        expect(msg).toContain("pgbouncer=true");
        expect(msg.toLowerCase()).not.toContain("confirmed");
      }
    });

    it("rejects unsupported pool_mode / unknown URL parameters, never forwards metadata to createPrismaClient, and forwards valid pooled URLs safely", async () => {
      // Reject pool_mode and arbitrary unknown params in URLs without calling clientFactory
      const unsupportedUrls = [
        `postgresql://app_user_login:${TEST_SECRET}@db.example.com:5432/mytravelroad?pool_mode=transaction&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        `postgresql://app_user_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&pool_mode=transaction&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        `postgresql://app_user_login:${TEST_SECRET}@db.example.com:5432/mytravelroad?conection_limit=10&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
      ];

      const spyFactory = vi.fn();
      for (const badUrl of unsupportedUrls) {
        let err: unknown;
        try {
          validateEnv(validProductionEnv({ DATABASE_URL: badUrl }));
        } catch (e) {
          err = e;
        }
        expect(err).toBeInstanceOf(Error);
        const msg = assertErrorDoesNotLeakSecrets(err);
        expect(msg).toMatch(/unsupported Prisma/i);

        await expect(
          connectDatabase(validDevEnv({ DATABASE_URL: badUrl }), { clientFactory: spyFactory })
        ).rejects.toThrow(/unsupported Prisma/i);
      }
      expect(spyFactory).not.toHaveBeenCalled();

      // Guard inside resolveRuntimeDatasourceUrl refuses to forward unsupported keys even directly
      expect(() =>
        resolveRuntimeDatasourceUrl(
          `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?pool_mode=transaction`,
          "DATABASE_URL",
          {
            connectionLimit: 10,
            connectTimeout: 5,
            poolTimeout: 10,
            connectionLimitSource: "default",
            connectTimeoutSource: "default",
            poolTimeoutSource: "default",
            isPooled: false,
          },
          true
        )
      ).toThrow(/unsupported Prisma/i);

      // Valid DB_PGBOUNCER_MODE="transaction" + pooled :6543 runtime URLs pass ONLY supported Prisma params to clientFactory
      const forwardedUrls: string[] = [];
      const prodEnvWithMetadata = validProductionEnv({
        DB_PGBOUNCER_MODE: "transaction",
        DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@db.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@db.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@db.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
      });
      await connectDatabase(prodEnvWithMetadata, {
        clientFactory: (url) => {
          forwardedUrls.push(url);
          return {
            $connect: vi.fn().mockResolvedValue(undefined),
            $disconnect: vi.fn().mockResolvedValue(undefined),
          } as unknown as PrismaClient;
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

      expect(forwardedUrls).toHaveLength(3);
      for (const forwarded of forwardedUrls) {
        const parsedForwarded = new URL(forwarded);
        expect(parsedForwarded.searchParams.has("pool_mode")).toBe(false);
        expect(parsedForwarded.searchParams.get("pgbouncer")).toBe("true");
        expect(getUnsupportedPrismaQueryParams(parsedForwarded)).toEqual([]);
        parsedForwarded.searchParams.forEach((_v, k) => {
          expect(SUPPORTED_PRISMA_POSTGRES_QUERY_PARAMS.has(k)).toBe(true);
        });
      }
    });

    it("rejects genuinely contradictory PgBouncer, statement_cache_size, and DB_PGBOUNCER_MODE configurations", () => {
      const invalidCases: Array<{ desc: string; env: Record<string, string | undefined> }> = [
        {
          desc: "pgbouncer=true disables Prisma statement cache so statement_cache_size=100 contradicts it (mode unset)",
          env: validProductionEnv({
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@custom-db.internal.example.com:6432/mytravelroad?pgbouncer=true&statement_cache_size=100&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          }),
        },
        {
          desc: "pgbouncer=true + statement_cache_size=100 under DB_PGBOUNCER_MODE=session",
          env: validProductionEnv({
            DB_PGBOUNCER_MODE: "session",
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?pgbouncer=true&statement_cache_size=100&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          }),
        },
        {
          desc: "port 6543 + pgbouncer=false under DB_PGBOUNCER_MODE=session (remote mode cannot be verified)",
          env: validProductionEnv({
            DB_PGBOUNCER_MODE: "session",
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=false&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          }),
        },
        {
          desc: "DB_PGBOUNCER_MODE=transaction + pgbouncer=false",
          env: validProductionEnv({
            DB_PGBOUNCER_MODE: "transaction",
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@db.example.com:5432/mytravelroad?pgbouncer=false&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          }),
        },
        {
          desc: "DB_PGBOUNCER_MODE=statement + pgbouncer=false",
          env: validProductionEnv({
            DB_PGBOUNCER_MODE: "statement",
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@db.example.com:5432/mytravelroad?pgbouncer=false&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          }),
        },
        {
          desc: "port 6543 + pgbouncer=false with mode unset",
          env: validProductionEnv({
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@db.example.com:6543/mytravelroad?pgbouncer=false&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          }),
        },
        {
          desc: "port 6543 + pgbouncer=true + statement_cache_size=100",
          env: validProductionEnv({
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@pooler.example.com:6543/mytravelroad?pgbouncer=true&statement_cache_size=100&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          }),
        },
        {
          desc: "DB_PGBOUNCER_MODE=transaction + pgbouncer=true + statement_cache_size=50",
          env: validProductionEnv({
            DB_PGBOUNCER_MODE: "transaction",
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@db.example.com:5432/mytravelroad?pgbouncer=true&statement_cache_size=50&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          }),
        },
        {
          desc: "invalid pgbouncer boolean string",
          env: validProductionEnv({
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@db.example.com:6543/mytravelroad?pgbouncer=yes&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          }),
        },
        {
          desc: "invalid DB_PGBOUNCER_MODE enum value",
          env: validProductionEnv({
            DB_PGBOUNCER_MODE: "invalid_mode",
          }),
        },
      ];

      for (const badCase of invalidCases) {
        let err: unknown;
        try {
          validateEnv(badCase.env);
        } catch (e) {
          err = e;
        }
        expect(err, badCase.desc).toBeInstanceOf(Error);
        const msg = assertErrorDoesNotLeakSecrets(err);
        expect(msg.toLowerCase()).not.toContain("confirmed");
      }
    });

    it("strictly rejects pgbouncer=true, detected poolers (including port 5432 session poolers), and pool_mode on DIRECT_URL across all environments", () => {
      const badDirectUrls = [
        `postgresql://migration_owner:${TEST_SECRET}@db.example.com:5432/mytravelroad?pgbouncer=true&sslmode=verify-full`,
        `postgresql://migration_owner:${TEST_SECRET}@db.example.com:6543/mytravelroad?sslmode=verify-full`,
        `postgresql://migration_owner:${TEST_SECRET}@ep-foo-pooler.us-east-1.example.com:5432/mytravelroad?sslmode=verify-full`,
        `postgresql://migration_owner:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?sslmode=verify-full`,
        `postgresql://migration_owner:${TEST_SECRET}@db.example.com:5432/mytravelroad?pool_mode=session&sslmode=verify-full`,
        `postgresql://migration_owner:${TEST_SECRET}@db.example.com:5432/mytravelroad?pool_mode=transaction&sslmode=verify-full`,
      ];

      for (const badDirect of badDirectUrls) {
        let prodErr: unknown;
        try {
          validateEnv(validProductionEnv({ DIRECT_URL: badDirect }));
        } catch (e) {
          prodErr = e;
        }
        expect(prodErr).toBeInstanceOf(Error);
        expect(assertErrorDoesNotLeakSecrets(prodErr)).toContain("bypass PgBouncer");

        // Reject even when runtime uses session mode or in development mode
        expect(() =>
          validateEnv(validProductionEnv({ DB_PGBOUNCER_MODE: "session", DIRECT_URL: badDirect }))
        ).toThrow(/bypass PgBouncer/);
        expect(() => validateEnv(validDevEnv({ DIRECT_URL: badDirect }))).toThrow(/bypass PgBouncer/);
        expect(() =>
          assertRuntimeRolePoolsConfigured(validDevEnv({ DIRECT_URL: badDirect }))
        ).toThrow(/bypass PgBouncer/);
      }

      // Case-insensitive duplicate pgbouncer parameter and plain host ?pgbouncer=true:
      // isPooledPostgresUrl inspects endpoint heuristics only, while isDisallowedDirectMigrationUrl rejects compatibility flags too
      const plainWithDuplicateFlag = new URL(
        "postgresql://migration_owner:pw@db.example.com:5432/mytravelroad?pgbouncer=false&PgBouncer=true"
      );
      expect(isPooledPostgresUrl(plainWithDuplicateFlag)).toBe(false);
      expect(inspectPooledEndpointIndicators(plainWithDuplicateFlag).hasPrismaPgBouncerCompatibilityFlag).toBe(true);
      expect(isDisallowedDirectMigrationUrl(plainWithDuplicateFlag)).toBe(true);
      expect(
        isDisallowedDirectMigrationUrl(
          new URL("postgresql://migration_owner:pw@db.example.com:5432/mytravelroad?pgbouncer=true")
        )
      ).toBe(true);
      expect(
        isDisallowedDirectMigrationUrl(
          new URL("postgresql://migration_owner:pw@db.example.com:5432/mytravelroad?pool_mode=transaction")
        )
      ).toBe(true);
    });

    it("enforces DB_POOLER_TENANT_ID only on detected pooler endpoints and rejects tenant suffixes on non-pooler hosts even with pgbouncer=true", () => {
      // Valid prefix + tenant on detected pooler endpoint (:6543 + *.pooler.*)
      expect(() =>
        validateEnv(
          validProductionEnv({
            DB_USERNAME_PREFIX: "ten_",
            DB_POOLER_TENANT_ID: "projref123",
            DATABASE_URL: `postgresql://ten_app_user_login.projref123:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
            DATABASE_AUTH_URL: `postgresql://ten_auth_service_login.projref123:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
            DATABASE_ADMIN_URL: `postgresql://ten_admin_service_login.projref123:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
            DIRECT_URL: `postgresql://ten_migration_owner:${TEST_SECRET}@db.example.com:5432/mytravelroad?sslmode=verify-full`,
          })
        )
      ).not.toThrow();

      // Valid tenant on port 6543 convention endpoint (db.example.com:6543)
      expect(() =>
        validateEnv(
          validProductionEnv({
            DB_POOLER_TENANT_ID: "projref123",
            DATABASE_URL: `postgresql://app_user_login.projref123:${TEST_SECRET}@db.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
            DATABASE_AUTH_URL: `postgresql://auth_service_login.projref123:${TEST_SECRET}@db.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
            DATABASE_ADMIN_URL: `postgresql://admin_service_login.projref123:${TEST_SECRET}@db.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
          })
        )
      ).not.toThrow();

      // Valid tenant on Supavisor-style session-pooled endpoint (*.pooler.*:5432 with DB_PGBOUNCER_MODE="session")
      expect(() =>
        validateEnv(
          validProductionEnv({
            DB_POOLER_TENANT_ID: "projref123",
            DB_PGBOUNCER_MODE: "session",
            DATABASE_URL: `postgresql://app_user_login.projref123:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
            DATABASE_AUTH_URL: `postgresql://auth_service_login.projref123:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
            DATABASE_ADMIN_URL: `postgresql://admin_service_login.projref123:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
          })
        )
      ).not.toThrow();

      // Rejects valid tenant suffix when URL is NOT a detected pooler endpoint (:5432 direct non-pooler host)
      expect(() =>
        validateEnv(
          validProductionEnv({
            DB_POOLER_TENANT_ID: "projref123",
            DATABASE_URL: `postgresql://app_user_login.projref123:${TEST_SECRET}@db.example.com:5432/mytravelroad?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          })
        )
      ).toThrow(/DB_POOLER_TENANT_ID without a pooled PostgreSQL endpoint/);

      // Custom endpoint with ?pgbouncer=true MUST NOT qualify for DB_POOLER_TENANT_ID suffixes solely because of the Prisma flag
      for (const nonPoolerWithFlag of [
        `postgresql://app_user_login.projref123:${TEST_SECRET}@custom-db.internal.example.com:5432/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        `postgresql://app_user_login.projref123:${TEST_SECRET}@custom-db.internal.example.com:6432/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
      ]) {
        expect(() =>
          validateEnv(
            validProductionEnv({
              DB_POOLER_TENANT_ID: "projref123",
              DATABASE_URL: nonPoolerWithFlag,
            })
          )
        ).toThrow(/DB_POOLER_TENANT_ID without a pooled PostgreSQL endpoint/);
      }

      // Bare canonical username passes cleanly on custom host with ?pgbouncer=true even when DB_POOLER_TENANT_ID is set
      expect(() =>
        validateEnv(
          validProductionEnv({
            DB_POOLER_TENANT_ID: "projref123",
            DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@custom-db.internal.example.com:6432/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          })
        )
      ).not.toThrow();

      // Rejects tenant suffix on :6543 missing pgbouncer=true
      expect(() =>
        validateEnv(
          validProductionEnv({
            DB_POOLER_TENANT_ID: "projref123",
            DATABASE_URL: `postgresql://app_user_login.projref123:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          })
        )
      ).toThrow(/pgbouncer=true/);

      // Rejects wrong tenant suffix
      expect(() =>
        validateEnv(
          validProductionEnv({
            DB_POOLER_TENANT_ID: "projref123",
            DATABASE_URL: `postgresql://app_user_login.otherref:${TEST_SECRET}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
          })
        )
      ).toThrow(/required production PostgreSQL login identity/);
    });

    it("calculates deployment-wide connection totals across replicas, migration, audit maintenance, and operational reserves", () => {
      // 4 replicas * 20/instance + 5 migration + 2 audit + 13 ops = 100 <= 100 (fits)
      expect(
        calculateDeploymentPoolBudget({
          perInstanceMaxConnections: 20,
          maxReplicas: 4,
          migrationConnections: 5,
          auditMaintenanceConnections: 2,
          operationalReserveConnections: 13,
          databaseMaxConnections: 100,
        })
      ).toEqual({
        perInstanceMaxConnections: 20,
        maxReplicas: 4,
        maxAppConnections: 80,
        migrationConnections: 5,
        auditMaintenanceConnections: 2,
        operationalReserveConnections: 13,
        reservedNonAppConnections: 20,
        totalMaxDatabaseConnections: 100,
        databaseMaxConnections: 100,
        withinDatabaseLimit: true,
      });

      // Scaling to 6 replicas (including rolling surge) overflows 100 despite valid per-instance cap of 20
      const overflowSummary = calculateDeploymentPoolBudget({
        perInstanceMaxConnections: 20,
        maxReplicas: 6,
        migrationConnections: 5,
        auditMaintenanceConnections: 2,
        operationalReserveConnections: 13,
        databaseMaxConnections: 100,
      });
      expect(overflowSummary.totalMaxDatabaseConnections).toBe(140);
      expect(overflowSummary.withinDatabaseLimit).toBe(false);

      // Invalid per-instance or negative reserve inputs fail closed
      expect(() =>
        calculateDeploymentPoolBudget({
          perInstanceMaxConnections: 31,
          maxReplicas: 2,
          migrationConnections: 2,
          auditMaintenanceConnections: 1,
          operationalReserveConnections: 5,
        })
      ).toThrow(/DB_MAX_POOL_CONNECTIONS/);

      // Audit connections default to 1, cap at 2, and assertDeploymentPoolBudgetWithinLimit rejects overflows
      const defaultAuditBudget = calculateDeploymentPoolBudget({
        perInstanceMaxConnections: 20,
        maxReplicas: 2,
        migrationConnections: 2,
        operationalReserveConnections: 5,
        databaseMaxConnections: 50,
      });
      expect(defaultAuditBudget.auditMaintenanceConnections).toBe(1);
      expect(defaultAuditBudget.totalMaxDatabaseConnections).toBe(48);
      expect(defaultAuditBudget.withinDatabaseLimit).toBe(true);

      expect(() =>
        calculateDeploymentPoolBudget({
          perInstanceMaxConnections: 20,
          maxReplicas: 2,
          migrationConnections: 2,
          auditMaintenanceConnections: 3,
          operationalReserveConnections: 5,
        })
      ).toThrow(/auditMaintenanceConnections/);

      expect(() =>
        assertDeploymentPoolBudgetWithinLimit({
          perInstanceMaxConnections: 20,
          maxReplicas: 2,
          migrationConnections: 2,
          auditMaintenanceConnections: 2,
          operationalReserveConnections: 5,
          databaseMaxConnections: 48,
        })
      ).toThrow(/exceeds total databaseMaxConnections/);
    });
  });

  describe("5. Regression preservation for TASK E1 multi-pool readiness & TASK E2 startup/shutdown", () => {
    it("preserves E1 /health/ready & /api/v1/health/ready and E2 EADDRINUSE cleanup + idempotent shutdown with bounded pooled config", async () => {
      const makePoolStub = (failReady = false) =>
        ({
          $connect: vi.fn().mockResolvedValue(undefined),
          $disconnect: vi.fn().mockResolvedValue(undefined),
          $queryRaw: failReady
            ? vi.fn().mockRejectedValue(new Error("pool down"))
            : vi.fn().mockResolvedValue([{ "?column?": 1 }]),
        }) as unknown as PrismaClient;

      const devPooledEnv = validDevEnv({
        DB_MAX_POOL_CONNECTIONS: "24",
        DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?connection_limit=12&connect_timeout=5&pool_timeout=10`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?connection_limit=6&connect_timeout=5&pool_timeout=10`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@127.0.0.1:5432/mytravelroad_test?connection_limit=6&connect_timeout=5&pool_timeout=10`,
      });

      // E2 startup EADDRINUSE cleanup preserves 3 single disconnects + Redis teardown under E3 config
      const occupied = net.createServer();
      await new Promise<void>((resolve) => occupied.listen(0, () => resolve()));
      const occupiedPort = (occupied.address() as net.AddressInfo).port;
      const failRedis = {
        status: "ready",
        quit: vi.fn().mockResolvedValue("OK"),
        disconnect: vi.fn(),
        ping: vi.fn().mockResolvedValue("PONG"),
      };
      let capturedClients: Awaited<ReturnType<typeof connectDatabase>> | undefined;
      try {
        await expect(
          bootstrap({
            env: devPooledEnv,
            port: occupiedPort,
            sessionStore: new RedisSessionStore(failRedis as never),
            exitOnFailure: false,
            registerSignalHandlers: false,
            connectDatabaseFn: async (envMap) => {
              capturedClients = await connectDatabase(envMap, {
                clientFactory: () => makePoolStub(false),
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
        expect((capturedClients!.appPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
        expect((capturedClients!.authPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
        expect((capturedClients!.adminPrisma.$disconnect as any)).toHaveBeenCalledTimes(1);
        expect(failRedis.quit).toHaveBeenCalledTimes(1);
      } finally {
        await new Promise<void>((resolve) => occupied.close(() => resolve()));
      }

      // Healthy startup preserves E1 multi-pool readiness (200 OK) & E2 idempotent close()
      const healthyRedis = {
        status: "ready",
        quit: vi.fn().mockResolvedValue("OK"),
        disconnect: vi.fn(),
        ping: vi.fn().mockResolvedValue("PONG"),
      };
      const booted = await bootstrap({
        env: devPooledEnv,
        port: 0,
        sessionStore: new RedisSessionStore(healthyRedis as never),
        includeRedisReadinessProbe: true,
        exitOnFailure: false,
        registerSignalHandlers: false,
        connectDatabaseFn: (envMap) =>
          connectDatabase(envMap, {
            clientFactory: () => makePoolStub(false),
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
          }),
      });

      const r1 = await request(booted.server).get("/health/ready").expect(200);
      expect(r1.body.data).toMatchObject({ status: "ready", database: "connected", redis: "connected" });
      await request(booted.server).get("/api/v1/health/ready").expect(200);

      const [c1, c2] = await Promise.all([booted.close(), booted.close()]);
      expect(c1).toEqual(c2);
      expect(c1).toMatchObject({
        ok: true,
        exitCode: 0,
        httpClosed: true,
        databaseClosed: true,
        redisClosed: true,
      });
    });
  });
});
