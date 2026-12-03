import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildForwardProbeMigrationSql,
  buildSafePrismaChildEnv,
  deriveVerifyDatabaseName,
  FORWARD_PROBE_MIGRATION_NAME,
  runMigrationOwnerDeploymentVerification,
  scrubCredentialUrls,
  UNREACHABLE_DATABASE_SENTINEL,
  validateMigrationDeployConfig,
  type SafePrismaInvocation,
} from "../sql/verify_migration_deploy";
import type { SafePsqlInvocation, SqlEnv } from "../sql/run_verification";

const REPO_ROOT = path.resolve(__dirname, "../..");

function buildValidEnv(overrides: SqlEnv = {}): SqlEnv {
  return {
    NODE_ENV: "test",
    ALLOW_DESTRUCTIVE_DB_TESTS: "true",
    TEST_DATABASE_URL:
      "postgresql://postgres:BootSecret%2399@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
    TEST_MIGRATION_DATABASE_URL:
      "postgresql://migration_owner:MigSecret%2399@127.0.0.1:5432/mytravelroad_test?schema=public&sslmode=disable",
    ...overrides,
  };
}

describe("Migration-owner Prisma deploy verifier (fail-closed isolation)", () => {
  describe("deriveVerifyDatabaseName", () => {
    it("derives deterministic test-conforming DB name under 63 characters", () => {
      expect(deriveVerifyDatabaseName("mytravelroad_test")).toBe("mytravelroad_mig_verify_test");
      const longName = `${"very_long_database_identifier_prefix_".repeat(2)}test`;
      const derived = deriveVerifyDatabaseName(longName);
      expect(derived.length).toBeLessThanOrEqual(63);
      expect(derived.endsWith("_mig_verify_test")).toBe(true);
      expect(derived.includes("test")).toBe(true);
    });
  });

  describe("validateMigrationDeployConfig", () => {
    it("accepts valid isolated test configuration and derives isolated clone targets", () => {
      const cfg = validateMigrationDeployConfig(buildValidEnv());
      expect(cfg.bootstrapTarget.username).toBe("postgres");
      expect(cfg.migrationTarget.username).toBe("migration_owner");
      expect(cfg.baseDatabaseName).toBe("mytravelroad_test");
      expect(cfg.verifyDatabaseName).toBe("mytravelroad_mig_verify_test");
      expect(cfg.bootstrapAdminTarget.database).toBe("postgres");
      expect(cfg.verifyBootstrapTarget.database).toBe("mytravelroad_mig_verify_test");
      expect(cfg.verifyMigrationTarget.database).toBe("mytravelroad_mig_verify_test");
      expect(cfg.verifyMigrationTarget.username).toBe("migration_owner");
    });

    it("fails closed when NODE_ENV=production or destructive test opt-in is missing", () => {
      expect(() =>
        validateMigrationDeployConfig(buildValidEnv({ NODE_ENV: "production" }))
      ).toThrow(/NODE_ENV=production/);

      expect(() =>
        validateMigrationDeployConfig(buildValidEnv({ ALLOW_DESTRUCTIVE_DB_TESTS: "false" }))
      ).toThrow(/ALLOW_DESTRUCTIVE_DB_TESTS=true/);
    });

    it("rejects missing URLs without falling back to DATABASE_URL or DIRECT_URL", () => {
      expect(() =>
        validateMigrationDeployConfig(
          buildValidEnv({
            TEST_MIGRATION_DATABASE_URL: undefined,
            DIRECT_URL: "postgresql://migration_owner:x@127.0.0.1:5432/mytravelroad_test",
          })
        )
      ).toThrow(/Missing TEST_MIGRATION_DATABASE_URL/);

      expect(() =>
        validateMigrationDeployConfig(
          buildValidEnv({
            TEST_DATABASE_URL: undefined,
            DATABASE_URL: "postgresql://postgres:x@127.0.0.1:5432/mytravelroad_test",
          })
        )
      ).toThrow(/Missing TEST_DATABASE_URL/);
    });

    it("enforces exact migration_owner identity and rejects bootstrap or runtime roles on TEST_MIGRATION_DATABASE_URL", () => {
      for (const badUser of [
        "postgres",
        "app_user_login",
        "auth_service_login",
        "admin_service_login",
        "audit_maintenance_login",
        "app_user",
      ]) {
        expect(() =>
          validateMigrationDeployConfig(
            buildValidEnv({
              TEST_MIGRATION_DATABASE_URL: `postgresql://${badUser}:pw@127.0.0.1:5432/mytravelroad_test?sslmode=disable`,
            })
          )
        ).toThrow(/must authenticate as "migration_owner"/);
      }

      expect(() =>
        validateMigrationDeployConfig(
          buildValidEnv({
            TEST_DATABASE_URL:
              "postgresql://migration_owner:pw@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
          })
        )
      ).toThrow(/must use a bootstrap role/);
    });

    it("rejects pooled PgBouncer endpoints on TEST_MIGRATION_DATABASE_URL", () => {
      expect(() =>
        validateMigrationDeployConfig(
          buildValidEnv({
            TEST_MIGRATION_DATABASE_URL:
              "postgresql://migration_owner:pw@127.0.0.1:5432/mytravelroad_test?pgbouncer=true",
          })
        )
      ).toThrow(/unpooled direct PostgreSQL endpoint/);

      expect(() =>
        validateMigrationDeployConfig(
          buildValidEnv({
            TEST_MIGRATION_DATABASE_URL:
              "postgresql://migration_owner:pw@127.0.0.1:6543/mytravelroad_test?sslmode=disable",
          })
        )
      ).toThrow(/unpooled direct PostgreSQL endpoint/);
    });

    it("rejects mismatched host/port/database and non-test database names", () => {
      expect(() =>
        validateMigrationDeployConfig(
          buildValidEnv({
            TEST_MIGRATION_DATABASE_URL:
              "postgresql://migration_owner:pw@127.0.0.1:5432/other_test?sslmode=disable",
          })
        )
      ).toThrow(/must target the exact same database instance/);

      expect(() =>
        validateMigrationDeployConfig(
          buildValidEnv({
            TEST_DATABASE_URL:
              "postgresql://postgres:pw@127.0.0.1:5432/mytravelroad?sslmode=disable",
            TEST_MIGRATION_DATABASE_URL:
              "postgresql://migration_owner:pw@127.0.0.1:5432/mytravelroad?sslmode=disable",
          })
        )
      ).toThrow(/naming policy/);
    });
  });

  describe("buildSafePrismaChildEnv & credential scrubbing", () => {
    it("isolates child env with unreachable DATABASE_URL sentinel and excludes unrelated secrets", () => {
      const targetDirect =
        "postgresql://migration_owner:SecretValue123@127.0.0.1:5432/mytravelroad_mig_verify_test?sslmode=disable";
      const childEnv = buildSafePrismaChildEnv(targetDirect, {
        PATH: "/usr/bin",
        HOME: "/home/runner",
        TMP: "/tmp",
        SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
        DATABASE_URL: "postgresql://app_user_login:ShouldStrip@db.example.com:5432/prod",
        DATABASE_AUTH_URL: "postgresql://auth_service_login:SecretAuth@db.example.com:5432/prod",
        DATABASE_ADMIN_URL: "postgresql://admin_service_login:SecretAdmin@db.example.com:5432/prod",
        TEST_DATABASE_URL: "postgresql://postgres:BootSecret@127.0.0.1:5432/mytravelroad_test",
        TEST_APP_DATABASE_URL: "postgresql://app_user_login:AppSecret@127.0.0.1:5432/mytravelroad_test",
        TEST_AUTH_DATABASE_URL: "postgresql://auth_service_login:AuthSecret@127.0.0.1:5432/mytravelroad_test",
        TEST_ADMIN_DATABASE_URL: "postgresql://admin_service_login:AdminSecret@127.0.0.1:5432/mytravelroad_test",
        TEST_AUDIT_DATABASE_URL: "postgresql://audit_maintenance_login:AuditSecret@127.0.0.1:5432/mytravelroad_test",
        TEST_MIGRATION_DATABASE_URL:
          "postgresql://migration_owner:MigSecret@127.0.0.1:5432/mytravelroad_test",
        JWT_SECRET: "super-secret-jwt-key-value",
        REDIS_URL: "redis://:redispass@127.0.0.1:6379",
        PGPASSWORD: "leaked-ambient-password",
        PGUSER: "postgres",
        PGHOST: "evil-host",
      });

      expect(childEnv.PATH).toBe("/usr/bin");
      expect(childEnv.HOME).toBe("/home/runner");
      expect(childEnv.SSL_CERT_FILE).toBe("/etc/ssl/certs/ca-certificates.crt");
      expect(childEnv.DATABASE_URL).toBe(UNREACHABLE_DATABASE_SENTINEL);
      expect(childEnv.DIRECT_URL).toBe(targetDirect);

      for (const forbidden of [
        "DATABASE_AUTH_URL",
        "DATABASE_ADMIN_URL",
        "TEST_DATABASE_URL",
        "TEST_APP_DATABASE_URL",
        "TEST_AUTH_DATABASE_URL",
        "TEST_ADMIN_DATABASE_URL",
        "TEST_AUDIT_DATABASE_URL",
        "TEST_MIGRATION_DATABASE_URL",
        "JWT_SECRET",
        "REDIS_URL",
        "PGPASSWORD",
        "PGUSER",
        "PGHOST",
      ]) {
        expect(childEnv[forbidden]).toBeUndefined();
      }
    });

    it("redacts PostgreSQL URIs and literal passwords in error messages", () => {
      const sanitized = scrubCredentialUrls(
        "Failed connecting with postgresql://migration_owner:MySecretPw%231@127.0.0.1:5432/db and raw MySecretPw#1",
        ["MySecretPw#1"]
      );
      expect(sanitized).not.toContain("MySecretPw");
      expect(sanitized).toContain("postgresql://***@127.0.0.1:5432/db");
    });
  });

  describe("runMigrationOwnerDeploymentVerification", () => {
    it("executes staged migration_owner workflow end-to-end and cleans up temp workspace without altering repo", async () => {
      const env = buildValidEnv({
        PATH: process.env.PATH,
        JWT_SECRET: "should-not-leak",
        TEST_APP_DATABASE_URL:
          "postgresql://app_user_login:AppSecret@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
      });

      const prismaCalls: Array<{ inv: SafePrismaInvocation; label: string; forwardSql?: string }> = [];
      const psqlCalls: Array<{ inv: SafePsqlInvocation; label: string }> = [];
      let stagedTempDir = "";

      const outcome = await runMigrationOwnerDeploymentVerification({
        env,
        repoRoot: REPO_ROOT,
        sleep: async () => {},
        log: () => {},
        execPrisma: (inv, _cwd, label) => {
          let forwardSql: string | undefined;
          const schemaIdx = inv.args.indexOf("--schema");
          if (schemaIdx !== -1 && inv.args[schemaIdx + 1]) {
            const schemaPath = inv.args[schemaIdx + 1];
            stagedTempDir = path.dirname(schemaPath);
            const forwardFile = path.join(
              stagedTempDir,
              "migrations",
              FORWARD_PROBE_MIGRATION_NAME,
              "migration.sql"
            );
            forwardSql = fs.readFileSync(forwardFile, "utf8");
          }

          prismaCalls.push({ inv, label, forwardSql });

          if (label.includes("Base DB prisma migrate status")) {
            return {
              status: 0,
              stdout: 'Datasource "db": PostgreSQL database "mytravelroad_test", schema "public"\nDatabase schema is up to date!',
              stderr: "",
            };
          }
          if (label.includes("Forward prisma migrate deploy")) {
            return {
              status: 0,
              stdout: `Datasource "db": PostgreSQL database "mytravelroad_mig_verify_test", schema "public"\nApplying migration \`${FORWARD_PROBE_MIGRATION_NAME}\`\nAll migrations have been successfully applied.`,
              stderr: "",
            };
          }
          return {
            status: 0,
            stdout: 'Datasource "db": PostgreSQL database "mytravelroad_mig_verify_test", schema "public"\nDatabase schema is up to date!',
            stderr: "",
          };
        },
        execPsql: (inv, label) => {
          psqlCalls.push({ inv, label });
          if (label.includes("Inspect baseline")) {
            return { status: 0, stdout: "Tuples only is on.\n__BASE_COUNT__:6\n", stderr: "" };
          }
          if (label.includes("Check idle connections")) {
            return { status: 0, stdout: "__ACTIVE__:0\n", stderr: "" };
          }
          if (label.includes("Verify forward migration ledger")) {
            return {
              status: 0,
              stdout: "DO\n__PROOF__:migration_owner|migration_owner|forward-ddl-ok|applied_via_prisma_migrate_deploy\n",
              stderr: "",
            };
          }
          if (label.includes("remains uncontaminated")) {
            return { status: 0, stdout: "__FINAL_COUNT__:6\n", stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
      });

      expect(outcome).toEqual({
        ok: true,
        baseDatabaseName: "mytravelroad_test",
        verifyDatabaseName: "mytravelroad_mig_verify_test",
        committedMigrationCount: 6,
        forwardMigrationName: FORWARD_PROBE_MIGRATION_NAME,
        appliedSessionUser: "migration_owner",
      });

      expect(prismaCalls).toHaveLength(3);
      for (const call of prismaCalls) {
        expect(call.inv.env.DATABASE_URL).toBe(UNREACHABLE_DATABASE_SENTINEL);
        expect(call.inv.env.JWT_SECRET).toBeUndefined();
        expect(call.inv.env.TEST_DATABASE_URL).toBeUndefined();
        expect(call.inv.env.TEST_APP_DATABASE_URL).toBeUndefined();
        expect(call.inv.env.DIRECT_URL).toContain("migration_owner:");
      }
      expect(prismaCalls[1].forwardSql).toContain("CREATE TABLE public._ci_migration_owner_forward_probe");
      expect(prismaCalls[1].forwardSql).toContain("CREATE ROLE _ci_forbidden_role");
      expect(prismaCalls[1].forwardSql).toContain("pg_catalog.pg_authid");

      for (const psqlCall of psqlCalls) {
        expect(psqlCall.inv.env.JWT_SECRET).toBeUndefined();
        expect(psqlCall.inv.env.TEST_MIGRATION_DATABASE_URL).toBeUndefined();
      }

      expect(psqlCalls.some((c) => c.label.includes("Drop disposable"))).toBe(true);
      expect(psqlCalls.some((c) => c.label.includes("remains uncontaminated"))).toBe(true);
      expect(stagedTempDir).not.toBe("");
      expect(fs.existsSync(stagedTempDir)).toBe(false);
      expect(
        fs.existsSync(path.join(REPO_ROOT, "prisma", "migrations", FORWARD_PROBE_MIGRATION_NAME))
      ).toBe(false);
    });

    it("always drops disposable clone DB and deletes temp workspace even when forward deploy fails", async () => {
      const env = buildValidEnv({ PATH: process.env.PATH });
      const labels: string[] = [];
      let capturedTempDir = "";

      await expect(
        runMigrationOwnerDeploymentVerification({
          env,
          repoRoot: REPO_ROOT,
          sleep: async () => {},
          log: () => {},
          execPrisma: (inv, _cwd, label) => {
            const schemaIdx = inv.args.indexOf("--schema");
            if (schemaIdx !== -1) {
              capturedTempDir = path.dirname(inv.args[schemaIdx + 1]);
            }
            if (label.includes("Forward prisma migrate deploy")) {
              return { status: 1, stdout: "", stderr: "P3018 simulated failure" };
            }
            return { status: 0, stdout: "mytravelroad_test", stderr: "" };
          },
          execPsql: (_inv, label) => {
            labels.push(label);
            if (label.includes("Inspect baseline")) {
              return { status: 0, stdout: "__BASE_COUNT__:6\n", stderr: "" };
            }
            if (label.includes("Check idle connections")) {
              return { status: 0, stdout: "__ACTIVE__:0\n", stderr: "" };
            }
            if (label.includes("remains uncontaminated")) {
              return { status: 0, stdout: "__FINAL_COUNT__:6\n", stderr: "" };
            }
            return { status: 0, stdout: "", stderr: "" };
          },
        })
      ).rejects.toThrow(/P3018 simulated failure/);

      expect(labels).toContain("Drop disposable migration verification database");
      expect(labels).toContain("Verify base database remains uncontaminated");
      expect(capturedTempDir).not.toBe("");
      expect(fs.existsSync(capturedTempDir)).toBe(false);
    });

    it("includes all required identity, DDL, and denial probes in generated forward SQL", () => {
      const sql = buildForwardProbeMigrationSql();
      expect(sql).toContain("current_user <> 'migration_owner'");
      expect(sql).toContain("REFERENCES public.destinations(id)");
      expect(sql).toContain("ALTER TABLE public.destinations ADD COLUMN");
      expect(sql).toContain("CREATE ROLE _ci_forbidden_role");
      expect(sql).toContain("ALTER ROLE app_user_login");
      expect(sql).toContain("GRANT app_user TO migration_owner");
      expect(sql).toContain("CREATE SCHEMA _ci_forbidden_schema");
      expect(sql).toContain("_ci_unrelated_admin_schema.forbidden_tbl");
      expect(sql).toContain("_ci_unrelated_admin_schema.protected_records");
      expect(sql).toContain("public.spatial_ref_sys OWNER TO migration_owner");
      expect(sql).toContain("pg_catalog.pg_authid");
    });
  });
});
