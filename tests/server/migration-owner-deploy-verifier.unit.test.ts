import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertServerMigrationIdentity,
  buildForbiddenSuperuserMigrationSql,
  buildForwardProbeMigrationSql,
  buildSafePrismaChildEnv,
  classifyCommittedMigrations,
  deriveVerifyDatabaseName,
  FORBIDDEN_SUPERUSER_MIGRATION_NAME,
  FORWARD_PROBE_MIGRATION_NAME,
  listCommittedMigrations,
  parseMigrationVerifyPhase,
  parseServerIdentityRecord,
  runBootstrapMigrationSequence,
  runMigrationOwnerDeploymentVerification,
  scrubCredentialUrls,
  STAGE1_BOOTSTRAP_MIGRATIONS,
  STAGE2_OWNERSHIP_MIGRATION,
  UNREACHABLE_DATABASE_SENTINEL,
  validateBootstrapConfig,
  validateMigrationDeployConfig,
  type SafePrismaInvocation,
  type ServerMigrationIdentityRecord,
} from "../sql/verify_migration_deploy";
import type { SafePsqlInvocation, SqlEnv } from "../sql/run_verification";

const REPO_ROOT = path.resolve(__dirname, "../..");

function buildValidEnv(overrides: SqlEnv = {}): SqlEnv {
  return {
    NODE_ENV: "test",
    ALLOW_DESTRUCTIVE_DB_TESTS: "true",
    TEST_DATABASE_URL:
      "postgresql://postgres:BootSecret%2399@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
    TEST_APP_DATABASE_URL:
      "postgresql://app_user_login:AppSecret%2399@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
    TEST_MIGRATION_DATABASE_URL:
      "postgresql://migration_owner:MigSecret%2399@127.0.0.1:5432/mytravelroad_test?schema=public&sslmode=disable",
    ...overrides,
  };
}

function buildValidServerIdentity(
  overrides: Partial<ServerMigrationIdentityRecord> = {}
): ServerMigrationIdentityRecord {
  return {
    currentUser: "migration_owner",
    sessionUser: "migration_owner",
    rolsuper: false,
    rolcreatedb: false,
    rolcreaterole: false,
    rolinherit: false,
    rolreplication: false,
    rolbypassrls: false,
    hasProhibitedMembership: false,
    ...overrides,
  };
}

function formatServerIdentityLine(rec: ServerMigrationIdentityRecord): string {
  return `__SERVER_IDENTITY__:${[
    rec.currentUser,
    rec.sessionUser,
    rec.rolsuper,
    rec.rolcreatedb,
    rec.rolcreaterole,
    rec.rolinherit,
    rec.rolreplication,
    rec.rolbypassrls,
    rec.hasProhibitedMembership,
  ].join("|")}\n`;
}

describe("Migration-owner Prisma deploy verifier (fail-closed isolation)", () => {
  describe("parseMigrationVerifyPhase", () => {
    it("defaults to verify and accepts explicit --phase values", () => {
      expect(parseMigrationVerifyPhase([])).toBe("verify");
      expect(parseMigrationVerifyPhase(["--phase=bootstrap"])).toBe("bootstrap");
      expect(parseMigrationVerifyPhase(["--phase", "bootstrap"])).toBe("bootstrap");
      expect(parseMigrationVerifyPhase(["--", "--phase=verify"])).toBe("verify");
    });

    it("fails closed on invalid phase or unsupported flags", () => {
      expect(() => parseMigrationVerifyPhase(["--phase=skip"])).toThrow(/Invalid --phase/);
      expect(() => parseMigrationVerifyPhase(["--phase"])).toThrow(/Invalid --phase/);
      expect(() => parseMigrationVerifyPhase(["--skip-identity"])).toThrow(/Unsupported CLI flag/);
    });
  });

  describe("classifyCommittedMigrations", () => {
    it("separates immutable Stage 1 & 2 bootstrap migrations from future 000007+ migrations", () => {
      const base = [...STAGE1_BOOTSTRAP_MIGRATIONS, STAGE2_OWNERSHIP_MIGRATION];
      const noFuture = classifyCommittedMigrations(base);
      expect(noFuture.bootstrapMigrations).toHaveLength(5);
      expect(noFuture.ownershipMigration).toBe(STAGE2_OWNERSHIP_MIGRATION);
      expect(noFuture.stage2AllMigrations).toHaveLength(6);
      expect(noFuture.postBootstrapMigrations).toEqual([]);

      const withFuture = classifyCommittedMigrations([
        ...base,
        "20261205000007_add_reviews",
        "20261206000008_add_tags",
      ]);
      expect(withFuture.postBootstrapMigrations).toEqual([
        "20261205000007_add_reviews",
        "20261206000008_add_tags",
      ]);
    });

    it("fails closed on missing bootstrap prerequisites or backdated migrations <= Phase 6", () => {
      const base = [...STAGE1_BOOTSTRAP_MIGRATIONS, STAGE2_OWNERSHIP_MIGRATION];
      expect(() => classifyCommittedMigrations(base.slice(0, 5))).toThrow(
        /Missing immutable Stage 2 ownership migration/
      );

      expect(() =>
        classifyCommittedMigrations([...base, "20261201999999_sneaky_bootstrap_bypass"])
      ).toThrow(/sorts on or before ownership boundary/);
    });
  });

  describe("assertServerMigrationIdentity & parseServerIdentityRecord", () => {
    it("parses and accepts strict non-superuser migration_owner server record", () => {
      const parsed = parseServerIdentityRecord(
        "migration_owner|migration_owner|false|false|false|false|false|false|false"
      );
      expect(() => assertServerMigrationIdentity(parsed)).not.toThrow();
    });

    it("rejects PostgreSQL superuser, wrong user, elevated flags, and runtime memberships", () => {
      expect(() =>
        assertServerMigrationIdentity(
          buildValidServerIdentity({ currentUser: "postgres", sessionUser: "postgres", rolsuper: true })
        )
      ).toThrow(/Rejecting PostgreSQL superuser identity/);

      expect(() =>
        assertServerMigrationIdentity(
          buildValidServerIdentity({ rolsuper: true })
        )
      ).toThrow(/Rejecting PostgreSQL superuser identity/);

      expect(() =>
        assertServerMigrationIdentity(
          buildValidServerIdentity({ currentUser: "app_user_login", sessionUser: "app_user_login" })
        )
      ).toThrow(/Expected authenticated PostgreSQL identity "migration_owner"/);

      expect(() =>
        assertServerMigrationIdentity(buildValidServerIdentity({ rolcreaterole: true }))
      ).toThrow(/disallowed role flags/);

      expect(() =>
        assertServerMigrationIdentity(buildValidServerIdentity({ rolinherit: true }))
      ).toThrow(/disallowed role flags/);

      expect(() =>
        assertServerMigrationIdentity(buildValidServerIdentity({ hasProhibitedMembership: true }))
      ).toThrow(/prohibited runtime or database-owner role membership/);
    });
  });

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

  describe("validateBootstrapConfig & validateMigrationDeployConfig", () => {
    it("validates bootstrap config without requiring migration_owner password URL yet", () => {
      const cfg = validateBootstrapConfig({
        NODE_ENV: "test",
        ALLOW_DESTRUCTIVE_DB_TESTS: "true",
        TEST_DATABASE_URL: "postgresql://postgres:BootSecret@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
      });
      expect(cfg.bootstrapTarget.username).toBe("postgres");
      expect(cfg.baseDatabaseName).toBe("mytravelroad_test");
    });

    it("accepts valid isolated test configuration and derives isolated clone targets", () => {
      const cfg = validateMigrationDeployConfig(buildValidEnv());
      expect(cfg.bootstrapTarget.username).toBe("postgres");
      expect(cfg.migrationTarget.username).toBe("migration_owner");
      expect(cfg.appNegativeTarget?.username).toBe("app_user_login");
      expect(cfg.baseDatabaseName).toBe("mytravelroad_test");
      expect(cfg.verifyDatabaseName).toBe("mytravelroad_mig_verify_test");
      expect(cfg.bootstrapAdminTarget.database).toBe("postgres");
      expect(cfg.verifyBootstrapTarget.database).toBe("mytravelroad_mig_verify_test");
      expect(cfg.verifyMigrationTarget.database).toBe("mytravelroad_mig_verify_test");
      expect(cfg.verifyAppTarget?.database).toBe("mytravelroad_mig_verify_test");
    });

    it("fails closed when GITHUB_ACTIONS=true and TEST_APP_DATABASE_URL is missing", () => {
      expect(() =>
        validateMigrationDeployConfig(
          buildValidEnv({
            GITHUB_ACTIONS: "true",
            TEST_APP_DATABASE_URL: undefined,
          })
        )
      ).toThrow(/Missing TEST_APP_DATABASE_URL/);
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

    it("rejects pooled PgBouncer endpoints and mismatched databases", () => {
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

  describe("runBootstrapMigrationSequence", () => {
    it("deploys strictly 5 Stage-1 and 6 Stage-2 migrations via bootstrap, ignoring future 000007+ dirs", async () => {
      const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), "travelroad-sim-repo-"));
      try {
        fs.cpSync(path.join(REPO_ROOT, "prisma"), path.join(tempRepo, "prisma"), {
          recursive: true,
        });
        const futureDir = path.join(tempRepo, "prisma", "migrations", "20261205000007_future_feature");
        fs.mkdirSync(futureDir, { recursive: true });
        fs.writeFileSync(path.join(futureDir, "migration.sql"), "CREATE TABLE public.future_t (id INT);\n");

        const stageMigrationCounts: Array<{ label: string; dirs: string[]; directUrl?: string; dbUrl?: string }> = [];

        const outcome = await runBootstrapMigrationSequence({
          env: buildValidEnv({ TEST_MIGRATION_DATABASE_URL: undefined }),
          repoRoot: tempRepo,
          log: () => {},
          execPrisma: (inv, _cwd, label) => {
            const schemaIdx = inv.args.indexOf("--schema");
            const tempSchemaDir = path.dirname(inv.args[schemaIdx + 1]);
            const dirs = fs
              .readdirSync(path.join(tempSchemaDir, "migrations"))
              .filter((d) => /^\d+_/.test(d))
              .sort();
            stageMigrationCounts.push({
              label,
              dirs,
              directUrl: inv.env.DIRECT_URL,
              dbUrl: inv.env.DATABASE_URL,
            });
            return { status: 0, stdout: "All migrations have been successfully applied.", stderr: "" };
          },
          execPsql: (_inv, label) => {
            if (label.includes("before Stage 1")) {
              return { status: 0, stdout: "__PRE_COUNT__:0\n", stderr: "" };
            }
            if (label.includes("Verify Stage 1")) {
              return { status: 0, stdout: "__S1_COUNT__:5\n", stderr: "" };
            }
            if (label.includes("Verify Stage 2")) {
              return { status: 0, stdout: "__S2_COUNT__:6\n", stderr: "" };
            }
            return { status: 0, stdout: "", stderr: "" };
          },
        });

        expect(outcome).toEqual({
          ok: true,
          phase: "bootstrap",
          baseDatabaseName: "mytravelroad_test",
          stage1AppliedCount: 5,
          stage2AppliedCount: 6,
        });
        expect(stageMigrationCounts).toHaveLength(2);
        expect(stageMigrationCounts[0].dirs).toEqual([...STAGE1_BOOTSTRAP_MIGRATIONS]);
        expect(stageMigrationCounts[1].dirs).toEqual([
          ...STAGE1_BOOTSTRAP_MIGRATIONS,
          STAGE2_OWNERSHIP_MIGRATION,
        ]);
        expect(stageMigrationCounts[1].dirs).not.toContain("20261205000007_future_feature");
        expect(stageMigrationCounts[0].dbUrl).toBe(UNREACHABLE_DATABASE_SENTINEL);
        expect(stageMigrationCounts[0].directUrl).toContain("postgres:");
      } finally {
        fs.rmSync(tempRepo, { recursive: true, force: true });
      }
    });
  });

  describe("runMigrationOwnerDeploymentVerification", () => {
    it("executes Stages 3 & 4 including server identity, future committed deploy, negative rejections, and cleanup", async () => {
      const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), "travelroad-sim-stage3-"));
      try {
        fs.cpSync(path.join(REPO_ROOT, "prisma"), path.join(tempRepo, "prisma"), {
          recursive: true,
        });
        const futureName = "20261205000007_future_feature";
        const futureDir = path.join(tempRepo, "prisma", "migrations", futureName);
        fs.mkdirSync(futureDir, { recursive: true });
        fs.writeFileSync(path.join(futureDir, "migration.sql"), "CREATE TABLE public.future_t (id INT);\n");

        const tempCommitted = listCommittedMigrations(tempRepo);
        const tempClassified = classifyCommittedMigrations(tempCommitted);

        const env = buildValidEnv({
          PATH: process.env.PATH,
          JWT_SECRET: "should-not-leak",
        });

        const prismaCalls: Array<{ inv: SafePrismaInvocation; label: string; forwardSql?: string }> = [];
        const psqlCalls: Array<{ inv: SafePsqlInvocation; label: string }> = [];
        let stagedTempDir = "";

        const outcome = await runMigrationOwnerDeploymentVerification({
          env,
          repoRoot: tempRepo,
          sleep: async () => {},
          log: () => {},
          execPrisma: (inv, _cwd, label) => {
            let forwardSql: string | undefined;
            const schemaIdx = inv.args.indexOf("--schema");
            if (schemaIdx !== -1 && inv.args[schemaIdx + 1]) {
              stagedTempDir = path.dirname(inv.args[schemaIdx + 1]);
              const forwardFile = path.join(
                stagedTempDir,
                "migrations",
                FORWARD_PROBE_MIGRATION_NAME,
                "migration.sql"
              );
              if (fs.existsSync(forwardFile)) {
                forwardSql = fs.readFileSync(forwardFile, "utf8");
              }
            }
            prismaCalls.push({ inv, label, forwardSql });

            if (label.includes("Stage 3 committed repository prisma migrate deploy")) {
              return {
                status: 0,
                stdout: [
                  'Datasource "db": PostgreSQL database "mytravelroad_test"',
                  ...tempClassified.postBootstrapMigrations.map((m) => `Applying migration \`${m}\``),
                  "All migrations have been successfully applied.",
                ].join("\n"),
                stderr: "",
              };
            }
            if (label.includes("Stage 3 committed repository prisma migrate status")) {
              return { status: 0, stdout: "Database schema is up to date!", stderr: "" };
            }
            if (label.includes("Negative runtime app_user_login")) {
              return {
                status: 1,
                stdout: "",
                stderr: "ERROR: permission denied for table _prisma_migrations (42501)",
              };
            }
            if (label.includes("Stage 4 forward prisma migrate deploy")) {
              return {
                status: 0,
                stdout: `Datasource "db": PostgreSQL database "mytravelroad_mig_verify_test"\nApplying migration \`${FORWARD_PROBE_MIGRATION_NAME}\``,
                stderr: "",
              };
            }
            if (label.includes("Negative privileged CREATE ROLE")) {
              return {
                status: 1,
                stdout: "",
                stderr: `Migration \`${FORBIDDEN_SUPERUSER_MIGRATION_NAME}\` failed: 42501 permission denied to create role`,
              };
            }
            return {
              status: 0,
              stdout: 'Datasource "db": PostgreSQL database "mytravelroad_mig_verify_test"',
              stderr: "",
            };
          },
          execPsql: (inv, label) => {
            psqlCalls.push({ inv, label });
            if (label.includes("Inspect live PostgreSQL identity on TEST_MIGRATION_DATABASE_URL")) {
              return { status: 0, stdout: formatServerIdentityLine(buildValidServerIdentity()), stderr: "" };
            }
            if (label.includes("Inspect pre-Stage-3")) {
              return { status: 0, stdout: "__PRE_STAGE3_COUNT__:6\n", stderr: "" };
            }
            if (label.includes("Verify Stage 3 migration ledger")) {
              return { status: 0, stdout: `__STAGE3_COUNT__:${tempCommitted.length}\n`, stderr: "" };
            }
            if (label.includes("Inspect live postgres superuser identity")) {
              return {
                status: 0,
                stdout: formatServerIdentityLine(
                  buildValidServerIdentity({ currentUser: "postgres", sessionUser: "postgres", rolsuper: true })
                ),
                stderr: "",
              };
            }
            if (label.includes("Inspect runtime app_user_login identity")) {
              return {
                status: 0,
                stdout: formatServerIdentityLine(
                  buildValidServerIdentity({ currentUser: "app_user_login", sessionUser: "app_user_login", rolinherit: true })
                ),
                stderr: "",
              };
            }
            if (label.includes("Check idle connections")) {
              return { status: 0, stdout: "__ACTIVE__:0\n", stderr: "" };
            }
            if (label.includes("Verify forward migration ledger")) {
              return {
                status: 0,
                stdout: "__PROOF__:migration_owner|migration_owner|forward-ddl-ok|applied_via_prisma_migrate_deploy\n",
                stderr: "",
              };
            }
            if (label.includes("remains uncontaminated")) {
              return { status: 0, stdout: `__FINAL_COUNT__:${tempCommitted.length}\n`, stderr: "" };
            }
            return { status: 0, stdout: "", stderr: "" };
          },
        });

        expect(outcome).toEqual({
          ok: true,
          phase: "verify",
          baseDatabaseName: "mytravelroad_test",
          verifyDatabaseName: "mytravelroad_mig_verify_test",
          committedMigrationCount: tempCommitted.length,
          postBootstrapMigrationCount: tempClassified.postBootstrapMigrations.length,
          forwardMigrationName: FORWARD_PROBE_MIGRATION_NAME,
          appliedSessionUser: "migration_owner",
        });

        expect(prismaCalls).toHaveLength(6);
        expect(prismaCalls[0].inv.env.DIRECT_URL).toContain("migration_owner:");
        expect(prismaCalls[0].inv.args).toEqual([
          path.join(tempRepo, "node_modules", "prisma", "build", "index.js"),
          "migrate",
          "deploy",
        ]);
        expect(prismaCalls[2].inv.env.DIRECT_URL).toContain("app_user_login:");
        expect(prismaCalls[3].forwardSql).toContain("CREATE TABLE public._ci_migration_owner_forward_probe");

        for (const call of prismaCalls) {
          expect(call.inv.env.DATABASE_URL).toBe(UNREACHABLE_DATABASE_SENTINEL);
          expect(call.inv.env.JWT_SECRET).toBeUndefined();
          expect(call.inv.env.TEST_DATABASE_URL).toBeUndefined();
        }
        for (const psqlCall of psqlCalls) {
          expect(psqlCall.inv.env.JWT_SECRET).toBeUndefined();
        }
        expect(fs.existsSync(stagedTempDir)).toBe(false);
      } finally {
        fs.rmSync(tempRepo, { recursive: true, force: true });
      }
    });

    it("fails closed if PostgreSQL reports superuser session on migration URL or forbidden CREATE ROLE succeeds", async () => {
      const env = buildValidEnv({ PATH: process.env.PATH });
      const committedMigrations = listCommittedMigrations(REPO_ROOT);
      const classified = classifyCommittedMigrations(committedMigrations);
      const totalCommitted = committedMigrations.length;

      await expect(
        runMigrationOwnerDeploymentVerification({
          env,
          repoRoot: REPO_ROOT,
          sleep: async () => {},
          log: () => {},
          execPrisma: () => ({ status: 0, stdout: "", stderr: "" }),
          execPsql: () => ({
            status: 0,
            stdout: formatServerIdentityLine(buildValidServerIdentity({ rolsuper: true })),
            stderr: "",
          }),
        })
      ).rejects.toThrow(/Rejecting PostgreSQL superuser identity/);

      await expect(
        runMigrationOwnerDeploymentVerification({
          env,
          repoRoot: REPO_ROOT,
          sleep: async () => {},
          log: () => {},
          execPrisma: (_inv, _cwd, label) => {
            if (label.includes("Stage 3 committed repository prisma migrate deploy")) {
              return {
                status: 0,
                stdout: [
                  'Datasource "db": PostgreSQL database "mytravelroad_test"',
                  ...classified.postBootstrapMigrations.map((m) => `Applying migration \`${m}\``),
                ].join("\n"),
                stderr: "",
              };
            }
            if (label.includes("Negative runtime app_user_login")) {
              return { status: 1, stdout: "", stderr: "42501 permission denied" };
            }
            if (label.includes("Negative privileged CREATE ROLE")) {
              return { status: 0, stdout: "Applied!", stderr: "" };
            }
            if (label.includes("Stage 4 forward")) {
              return {
                status: 0,
                stdout: `mytravelroad_mig_verify_test ${FORWARD_PROBE_MIGRATION_NAME}`,
                stderr: "",
              };
            }
            return { status: 0, stdout: "mytravelroad_test", stderr: "" };
          },
          execPsql: (_inv, label) => {
            if (label.includes("TEST_MIGRATION_DATABASE_URL")) {
              return { status: 0, stdout: formatServerIdentityLine(buildValidServerIdentity()), stderr: "" };
            }
            if (label.includes("Inspect pre-Stage-3")) {
              return { status: 0, stdout: "__PRE_STAGE3_COUNT__:6\n", stderr: "" };
            }
            if (label.includes("Verify Stage 3 migration ledger")) {
              return { status: 0, stdout: `__STAGE3_COUNT__:${totalCommitted}\n`, stderr: "" };
            }
            if (label.includes("postgres superuser")) {
              return {
                status: 0,
                stdout: formatServerIdentityLine(
                  buildValidServerIdentity({ currentUser: "postgres", sessionUser: "postgres", rolsuper: true })
                ),
                stderr: "",
              };
            }
            if (label.includes("runtime app_user_login")) {
              return {
                status: 0,
                stdout: formatServerIdentityLine(
                  buildValidServerIdentity({ currentUser: "app_user_login", sessionUser: "app_user_login" })
                ),
                stderr: "",
              };
            }
            if (label.includes("Check idle connections")) {
              return { status: 0, stdout: "__ACTIVE__:0\n", stderr: "" };
            }
            if (label.includes("Verify forward migration ledger")) {
              return {
                status: 0,
                stdout: "__PROOF__:migration_owner|migration_owner|forward-ddl-ok|applied_via_prisma_migrate_deploy\n",
                stderr: "",
              };
            }
            if (label.includes("remains uncontaminated")) {
              return { status: 0, stdout: `__FINAL_COUNT__:${totalCommitted}\n`, stderr: "" };
            }
            return { status: 0, stdout: "", stderr: "" };
          },
        })
      ).rejects.toThrow(/unexpectedly succeeded/);
    });

    it("fails closed if bootstrap accidentally leaked post-bootstrap migrations into pre-Stage-3 state", async () => {
      await expect(
        runMigrationOwnerDeploymentVerification({
          env: buildValidEnv(),
          repoRoot: REPO_ROOT,
          log: () => {},
          execPrisma: () => ({ status: 0, stdout: "", stderr: "" }),
          execPsql: (_inv, label) => {
            if (label.includes("TEST_MIGRATION_DATABASE_URL")) {
              return { status: 0, stdout: formatServerIdentityLine(buildValidServerIdentity()), stderr: "" };
            }
            if (label.includes("Inspect pre-Stage-3")) {
              return { status: 0, stdout: "__PRE_STAGE3_COUNT__:7\n", stderr: "" };
            }
            if (label.includes("remains uncontaminated")) {
              return { status: 0, stdout: "__FINAL_COUNT__:6\n", stderr: "" };
            }
            return { status: 0, stdout: "", stderr: "" };
          },
        })
      ).rejects.toThrow(/Bootstrap boundary violation/);
    });

    it("always drops disposable clone DB and deletes temp workspace even when forward deploy fails", async () => {
      const env = buildValidEnv({ PATH: process.env.PATH, TEST_APP_DATABASE_URL: undefined });
      const committedMigrations = listCommittedMigrations(REPO_ROOT);
      const classified = classifyCommittedMigrations(committedMigrations);
      const totalCommitted = committedMigrations.length;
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
            if (label.includes("Stage 3 committed repository prisma migrate deploy")) {
              return {
                status: 0,
                stdout: [
                  'Datasource "db": PostgreSQL database "mytravelroad_test"',
                  ...classified.postBootstrapMigrations.map((m) => `Applying migration \`${m}\``),
                ].join("\n"),
                stderr: "",
              };
            }
            if (label.includes("Stage 4 forward")) {
              return { status: 1, stdout: "", stderr: "P3018 simulated failure" };
            }
            return { status: 0, stdout: "mytravelroad_test", stderr: "" };
          },
          execPsql: (_inv, label) => {
            labels.push(label);
            if (label.includes("TEST_MIGRATION_DATABASE_URL")) {
              return { status: 0, stdout: formatServerIdentityLine(buildValidServerIdentity()), stderr: "" };
            }
            if (label.includes("Inspect pre-Stage-3")) {
              return { status: 0, stdout: "__PRE_STAGE3_COUNT__:6\n", stderr: "" };
            }
            if (label.includes("Verify Stage 3 migration ledger")) {
              return { status: 0, stdout: `__STAGE3_COUNT__:${totalCommitted}\n`, stderr: "" };
            }
            if (label.includes("postgres superuser")) {
              return {
                status: 0,
                stdout: formatServerIdentityLine(
                  buildValidServerIdentity({ currentUser: "postgres", sessionUser: "postgres", rolsuper: true })
                ),
                stderr: "",
              };
            }
            if (label.includes("Check idle connections")) {
              return { status: 0, stdout: "__ACTIVE__:0\n", stderr: "" };
            }
            if (label.includes("remains uncontaminated")) {
              return { status: 0, stdout: `__FINAL_COUNT__:${totalCommitted}\n`, stderr: "" };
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

    it("generates required identity, denial, and forbidden CREATE ROLE SQL", () => {
      const forwardSql = buildForwardProbeMigrationSql();
      expect(forwardSql).toContain("current_user <> 'migration_owner'");
      expect(forwardSql).toContain("REFERENCES public.destinations(id)");
      expect(forwardSql).toContain("ALTER TABLE public.destinations ADD COLUMN");
      expect(forwardSql).toContain("pg_catalog.pg_authid");

      const forbiddenSql = buildForbiddenSuperuserMigrationSql();
      expect(forbiddenSql.trim()).toContain("CREATE ROLE _ci_forbidden_role_from_deploy;");
    });
  });
});
