/**
 * Audit Worker Configuration, Isolated Identity Verification & Pool Budget Unit Tests (TASK 02-B3-B)
 *
 * Covers requirements:
 * 1. Optional DATABASE_AUDIT_URL for ordinary web API deployments
 * 2. Mandatory DATABASE_AUDIT_URL in audit-worker mode (zero fallback to DATABASE_URL/DIRECT_URL)
 * 3. Wrong database identity rejection (app/auth/admin/NOLOGIN/mismatch)
 * 4. Superuser & migration_owner rejection (static URL + server-side rolsuper checks)
 * 5. Duplicate runtime-client / singleton identity rejection
 * 6. TLS, timeout, duplicate parameter & PgBouncer compatibility validation
 * 7. Audit pool connection limits (default 1, max 2, rejects 0 / >= 3)
 * 8. Total deployment pool-budget enforcement (separate from API DB_MAX_POOL_CONNECTIONS)
 * 12. Credential stripping on audit validation/startup errors
 * 13. Deterministic connection cleanup ($disconnect) when identity verification fails
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { validateEnv } from "../../../src/config/env";
import {
  DEFAULT_AUDIT_CONNECTION_LIMIT,
  MAX_AUDIT_CONNECTION_LIMIT,
  assertDeploymentPoolBudgetWithinLimit,
  calculateDeploymentPoolBudget,
  resolveAuditWorkerPoolPolicy,
  resolveExpectedRuntimeRoles,
  validateAuditWorkerPostgresEnvironment,
  validateProductionPostgresEnvironment,
  validateRuntimeStartupPostgresEnvironment,
} from "../../../src/config/postgres-url";
import {
  adminPrisma,
  assertAuditWorkerPostgresConfigured,
  authPrisma,
  connectAuditDatabase,
  disconnectAuditDatabase,
  hasActiveAuditClient,
  prisma as defaultPublicSingleton,
} from "../../../src/lib/db";

const TEST_SECRET = "TestAuditPwd_Placeholder99";
const TEST_JWT = "test_jwt_secret_at_least_32_characters_long_for_ci_units";

function validProdApiEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    NODE_ENV: "production",
    JWT_SECRET: TEST_JWT,
    REDIS_URL: "rediss://default:TestRedisPwd@redis.example.com:6380",
    REDIS_TLS_ENABLED: "true",
    DATABASE_NAME: "prod_travelroad",
    DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@db.example.com:6543/prod_travelroad?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
    DATABASE_AUTH_URL: `postgresql://auth_service_login:${TEST_SECRET}@db.example.com:6543/prod_travelroad?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
    DATABASE_ADMIN_URL: `postgresql://admin_service_login:${TEST_SECRET}@db.example.com:6543/prod_travelroad?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
    DIRECT_URL: `postgresql://migration_owner:${TEST_SECRET}@db.example.com:5432/prod_travelroad?sslmode=verify-full`,
    ...overrides,
  };
}

function validProdAuditUrl(params = "pgbouncer=true&sslmode=verify-full&connection_limit=1&connect_timeout=5&pool_timeout=10", username = "audit_maintenance_login") {
  return `postgresql://${username}:${TEST_SECRET}@db.example.com:6543/prod_travelroad?${params}`;
}

afterEach(async () => {
  await disconnectAuditDatabase();
});

describe("Audit Worker Configuration, Identity Isolation & Pool Budget (TASK 02-B3-B)", () => {
  it("keeps DATABASE_AUDIT_URL optional for ordinary web API deployments and returns canonical audit role mapping", () => {
    const parsedApiEnv = validateEnv(validProdApiEnv());
    expect(parsedApiEnv.DATABASE_AUDIT_URL).toBeUndefined();
    expect(parsedApiEnv.AUDIT_WORKER_ENABLED).toBe(false);
    expect(parsedApiEnv.AUDIT_TELEMETRY_RETENTION_DAYS).toBe(90);

    const startupIssues = validateRuntimeStartupPostgresEnvironment({
      databaseUrl: parsedApiEnv.DATABASE_URL,
      authUrl: parsedApiEnv.DATABASE_AUTH_URL,
      adminUrl: parsedApiEnv.DATABASE_ADMIN_URL,
      directUrl: parsedApiEnv.DIRECT_URL,
      expectedDatabaseName: parsedApiEnv.DATABASE_NAME,
    });
    expect(startupIssues).toEqual([]);

    const resolvedRoles = resolveExpectedRuntimeRoles({ usernamePrefix: "proj1_" });
    expect(resolvedRoles.roles.audit).toBe("proj1_audit_maintenance_login");
  });

  it("requires DATABASE_AUDIT_URL when audit-worker mode is enabled and forbids fallback to DATABASE_URL or DIRECT_URL", async () => {
    expect(() =>
      validateEnv(
        validProdApiEnv({
          AUDIT_WORKER_ENABLED: "true",
          DATABASE_AUDIT_URL: undefined,
        })
      )
    ).toThrow(/DATABASE_AUDIT_URL is required when audit worker mode is enabled/);

    expect(() =>
      assertAuditWorkerPostgresConfigured({
        NODE_ENV: "development",
        DATABASE_URL: `postgresql://app_user_login:${TEST_SECRET}@127.0.0.1:5432/dev_db`,
        DIRECT_URL: `postgresql://migration_owner:${TEST_SECRET}@127.0.0.1:5432/dev_db`,
      })
    ).toThrow(/DATABASE_AUDIT_URL is required/);

    await expect(
      connectAuditDatabase({
        NODE_ENV: "production",
        DATABASE_URL: validProdApiEnv().DATABASE_URL,
        DIRECT_URL: validProdApiEnv().DIRECT_URL,
      })
    ).rejects.toThrow(/DATABASE_AUDIT_URL is required/);
  });

  it("rejects wrong runtime identities, NOLOGIN group roles, superusers, and migration_owner in URL validation", async () => {
    const rejectedRoles = [
      { user: "postgres", pattern: /superuser/i },
      { user: "rdsadmin", pattern: /superuser/i },
      { user: "migration_owner", pattern: /migration_owner/i },
      { user: "audit_maintenance_role", pattern: /NOLOGIN capability group role/i },
      { user: "app_user_login", pattern: /audit_maintenance_login/i },
      { user: "auth_service_login", pattern: /audit_maintenance_login/i },
      { user: "admin_service_login", pattern: /audit_maintenance_login/i },
      { user: "custom_auditor", pattern: /audit_maintenance_login/i },
    ];

    for (const testCase of rejectedRoles) {
      const urlWithSecret = validProdAuditUrl(
        "pgbouncer=true&sslmode=verify-full&connection_limit=1&connect_timeout=5&pool_timeout=10",
        testCase.user
      );
      const issues = validateAuditWorkerPostgresEnvironment({
        auditUrl: urlWithSecret,
        expectedDatabaseName: "prod_travelroad",
      });
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.map((i) => i.message).join(" ")).toMatch(testCase.pattern);
      expect(issues.map((i) => i.message).join(" ")).not.toContain(TEST_SECRET);
    }

    // Also verify validateEnv rejects reusing DATABASE_URL or DIRECT_URL as DATABASE_AUDIT_URL
    expect(() =>
      validateEnv(
        validProdApiEnv({
          AUDIT_WORKER_ENABLED: "true",
          DATABASE_AUDIT_URL: validProdApiEnv().DATABASE_URL,
        })
      )
    ).toThrow(/distinct|audit_maintenance_login/i);
  });

  it("enforces TLS, timeouts, duplicate parameters, and PgBouncer transaction compatibility on DATABASE_AUDIT_URL", () => {
    // Missing sslmode on non-local host rejected
    const missingTlsIssues = validateAuditWorkerPostgresEnvironment({
      auditUrl: `postgresql://audit_maintenance_login:${TEST_SECRET}@db.example.com:5432/prod_travelroad?connection_limit=1&connect_timeout=5&pool_timeout=10`,
    });
    expect(missingTlsIssues.map((i) => i.message).join(" ")).toMatch(/must enforce TLS/);

    // Invalid timeouts rejected
    const badTimeoutIssues = validateAuditWorkerPostgresEnvironment({
      auditUrl: validProdAuditUrl("pgbouncer=true&sslmode=verify-full&connection_limit=1&connect_timeout=0&pool_timeout=31"),
    });
    expect(badTimeoutIssues.map((i) => i.message).join(" ")).toMatch(/connect_timeout/);
    expect(badTimeoutIssues.map((i) => i.message).join(" ")).toMatch(/pool_timeout/);

    // Port 6543 / transaction mode without pgbouncer=true rejected; with pgbouncer=true accepted
    const missingPgBouncerFlag = validateAuditWorkerPostgresEnvironment({
      auditUrl: `postgresql://audit_maintenance_login:${TEST_SECRET}@db-pooler.example.com:6543/prod_travelroad?sslmode=verify-full&connection_limit=1&connect_timeout=5&pool_timeout=10`,
      pgbouncerMode: "transaction",
    });
    expect(missingPgBouncerFlag.map((i) => i.message).join(" ")).toMatch(/pgbouncer=true/);

    const validPooledAudit = validateAuditWorkerPostgresEnvironment({
      auditUrl: `postgresql://audit_maintenance_login:${TEST_SECRET}@db-pooler.example.com:6543/prod_travelroad?pgbouncer=true&sslmode=verify-full&connection_limit=1&connect_timeout=5&pool_timeout=10`,
      pgbouncerMode: "transaction",
    });
    expect(validPooledAudit).toEqual([]);
  });

  it("enforces audit connection limits (default 1, max 2) separately from API replica DB_MAX_POOL_CONNECTIONS and validates total deployment pool budget", () => {
    expect(DEFAULT_AUDIT_CONNECTION_LIMIT).toBe(1);
    expect(MAX_AUDIT_CONNECTION_LIMIT).toBe(2);

    // Non-production omission defaults audit connection_limit to 1
    const devPolicy = resolveAuditWorkerPoolPolicy({
      auditUrl: `postgresql://audit_maintenance_login:${TEST_SECRET}@127.0.0.1:5432/dev_db`,
    });
    expect(devPolicy.audit.connectionLimit).toBe(1);
    expect(devPolicy.audit.connectionLimitSource).toBe("default");
    expect(devPolicy.maxAuditConnections).toBe(2);

    // Reject connection_limit = 0 or >= 3 for DATABASE_AUDIT_URL
    for (const invalidLimit of ["0", "3", "5"]) {
      const issues = validateAuditWorkerPostgresEnvironment({
        auditUrl: validProdAuditUrl(
          `pgbouncer=true&sslmode=verify-full&connection_limit=${invalidLimit}&connect_timeout=5&pool_timeout=10`
        ),
      });
      expect(issues.some((i) => i.message.includes("'connection_limit'"))).toBe(true);
    }

    // API replica pool sum (10 + 5 + 5 = 20) still passes DB_MAX_POOL_CONNECTIONS=20 when audit uses limit=2
    const prodWithAudit = validateProductionPostgresEnvironment({
      ...validProdApiEnv({
        DATABASE_AUDIT_URL: validProdAuditUrl(
          "pgbouncer=true&sslmode=verify-full&connection_limit=2&connect_timeout=5&pool_timeout=10"
        ),
      }),
      databaseUrl: validProdApiEnv().DATABASE_URL,
      authUrl: validProdApiEnv().DATABASE_AUTH_URL,
      adminUrl: validProdApiEnv().DATABASE_ADMIN_URL,
      auditUrl: validProdAuditUrl(
        "pgbouncer=true&sslmode=verify-full&connection_limit=2&connect_timeout=5&pool_timeout=10"
      ),
      directUrl: validProdApiEnv().DIRECT_URL,
      expectedDatabaseName: "prod_travelroad",
      maxCombinedConnections: 20,
    });
    expect(prodWithAudit).toEqual([]);

    // Deployment pool budget defaults auditMaintenanceConnections to 1 and rejects overflow
    const summary = calculateDeploymentPoolBudget({
      perInstanceMaxConnections: 20,
      maxReplicas: 2,
      migrationConnections: 2,
      operationalReserveConnections: 5,
      databaseMaxConnections: 48,
    });
    expect(summary.auditMaintenanceConnections).toBe(1);
    expect(summary.totalMaxDatabaseConnections).toBe(48);
    expect(summary.withinDatabaseLimit).toBe(true);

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

    // Env-level deployment budget check fails when total replicas + audit connections exceed DB_DEPLOYMENT_MAX_CONNECTIONS
    expect(() =>
      validateEnv(
        validProdApiEnv({
          AUDIT_WORKER_ENABLED: "true",
          DATABASE_AUDIT_URL: validProdAuditUrl(
            "pgbouncer=true&sslmode=verify-full&connection_limit=2&connect_timeout=5&pool_timeout=10"
          ),
          DB_MAX_POOL_CONNECTIONS: "20",
          DB_MAX_REPLICAS: "4",
          DB_DEPLOYMENT_MAX_CONNECTIONS: "81", // 4*20 + 2 audit = 82 > 81
        })
      )
    ).toThrow(/exceeds DB_DEPLOYMENT_MAX_CONNECTIONS/);
  });

  it("verifies server-side audit identity and rejects singleton/sibling client collisions", async () => {
    const validAuditEnv = validProdApiEnv({
      AUDIT_WORKER_ENABLED: "true",
      DATABASE_AUDIT_URL: validProdAuditUrl(
        "pgbouncer=true&sslmode=verify-full&connection_limit=1&connect_timeout=5&pool_timeout=10"
      ),
    });

    // Reject resolving to default public singleton, authPrisma, adminPrisma, or existing sibling client
    const forbiddenClients = [
      defaultPublicSingleton,
      authPrisma,
      adminPrisma,
    ].filter((c): c is PrismaClient => Boolean(c));

    for (const forbidden of forbiddenClients) {
      await expect(
        connectAuditDatabase(validAuditEnv, {
          clientFactory: () => forbidden,
        })
      ).rejects.toThrow(/singleton|distinct/i);
      expect(hasActiveAuditClient()).toBe(false);
    }

    const mockExistingAdmin = { $connect: vi.fn(), $disconnect: vi.fn() } as unknown as PrismaClient;
    await expect(
      connectAuditDatabase(validAuditEnv, {
        existingRuntimeClients: { adminPrisma: mockExistingAdmin },
        clientFactory: () => mockExistingAdmin,
      })
    ).rejects.toThrow(/distinct from app, auth, and admin/i);
    expect(mockExistingAdmin.$disconnect).not.toHaveBeenCalled();

    // Reject if server identity unexpectedly matches an existing sibling role identity
    const duplicateIdentityMock = {
      $connect: vi.fn().mockResolvedValue(undefined),
      $disconnect: vi.fn().mockResolvedValue(undefined),
    } as unknown as PrismaClient;
    await expect(
      connectAuditDatabase(validAuditEnv, {
        clientFactory: () => duplicateIdentityMock,
        identityExecutor: async () => ({
          currentUser: "app_user_login",
          sessionUser: "app_user_login",
          rolsuper: false,
        }),
      })
    ).rejects.toThrow(/expected PostgreSQL identity 'audit_maintenance_login', received 'app_user_login'/);
    expect(duplicateIdentityMock.$disconnect).toHaveBeenCalledTimes(1);

    // Succeeds when distinct non-superuser audit_maintenance_login verifies cleanly
    const healthyClient = {
      $connect: vi.fn().mockResolvedValue(undefined),
      $disconnect: vi.fn().mockResolvedValue(undefined),
    } as unknown as PrismaClient;
    const connected = await connectAuditDatabase(validAuditEnv, {
      clientFactory: () => healthyClient,
      identityExecutor: async (_client, roleKey) => {
        expect(roleKey).toBe("audit");
        return {
          currentUser: "audit_maintenance_login",
          sessionUser: "audit_maintenance_login",
          rolsuper: false,
        };
      },
    });
    expect(connected.auditPrisma).toBe(healthyClient);
    expect(connected.identity.currentUser).toBe("audit_maintenance_login");
    expect(hasActiveAuditClient()).toBe(true);

    await disconnectAuditDatabase();
    expect(healthyClient.$disconnect).toHaveBeenCalledTimes(1);
    expect(hasActiveAuditClient()).toBe(false);
  });

  it("cleans up the audit client deterministically and scrubs secrets if server identity verification fails", async () => {
    const validAuditEnv = validProdApiEnv({
      AUDIT_WORKER_ENABLED: "true",
      DATABASE_AUDIT_URL: validProdAuditUrl(),
    });

    const failureCases = [
      {
        name: "rolsuper=true",
        identity: { currentUser: "postgres", sessionUser: "postgres", rolsuper: true },
        expectedError: /superuser role/,
      },
      {
        name: "migration_owner identity",
        identity: {
          currentUser: "migration_owner",
          sessionUser: "migration_owner",
          rolsuper: false,
        },
        expectedError: /must not execute as 'migration_owner'/,
      },
      {
        name: "session/current user mismatch",
        identity: {
          currentUser: "audit_maintenance_login",
          sessionUser: "admin_service_login",
          rolsuper: false,
        },
        expectedError: /effective role does not match session identity/,
      },
    ];

    for (const failure of failureCases) {
      const clientMock = {
        $connect: vi.fn().mockResolvedValue(undefined),
        $disconnect: vi.fn().mockResolvedValue(undefined),
      } as unknown as PrismaClient;

      await expect(
        connectAuditDatabase(validAuditEnv, {
          clientFactory: () => clientMock,
          identityExecutor: async () => failure.identity,
        })
      ).rejects.toThrow(failure.expectedError);

      expect(clientMock.$disconnect).toHaveBeenCalledTimes(1);
      expect(hasActiveAuditClient()).toBe(false);
    }

    // Even when identity query throws a secret-bearing URL and $disconnect also rejects, cleanup still executes and secrets are scrubbed
    const noisyFailMock = {
      $connect: vi.fn().mockResolvedValue(undefined),
      $disconnect: vi.fn().mockRejectedValue(new Error("disconnect timeout")),
    } as unknown as PrismaClient;

    let thrownMessage = "";
    try {
      await connectAuditDatabase(validAuditEnv, {
        clientFactory: () => noisyFailMock,
        identityExecutor: async () => {
          throw new Error(
            `Query failed on ${validProdAuditUrl()}`
          );
        },
      });
    } catch (err) {
      thrownMessage = err instanceof Error ? err.message : String(err);
    }

    expect(noisyFailMock.$disconnect).toHaveBeenCalledTimes(1);
    expect(hasActiveAuditClient()).toBe(false);
    expect(thrownMessage).toContain("postgresql://[REDACTED]@db.example.com:6543/prod_travelroad");
    expect(thrownMessage).not.toContain(TEST_SECRET);
  });
});
