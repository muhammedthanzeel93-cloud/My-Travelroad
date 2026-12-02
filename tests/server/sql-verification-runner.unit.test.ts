import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildSafePsqlInvocation,
  formatCategorySummary,
  parseCliMode,
  runSqlVerification,
  validateSqlRunnerConfig,
  type SafePsqlInvocation,
  type SqlEnv,
} from "../sql/run_verification";

const SQL_DIR = path.resolve(__dirname, "../sql");

function buildValidTestEnv(overrides: SqlEnv = {}): SqlEnv {
  return {
    NODE_ENV: "test",
    ALLOW_DESTRUCTIVE_DB_TESTS: "true",
    TEST_DATABASE_URL:
      "postgresql://postgres:BootstrapPass%231@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
    TEST_APP_DATABASE_URL:
      "postgresql://app_user_login:AppPass1@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
    TEST_AUTH_DATABASE_URL:
      "postgresql://auth_service_login:AuthPass1@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
    TEST_ADMIN_DATABASE_URL:
      "postgresql://admin_service_login:AdminPass1@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
    TEST_AUDIT_DATABASE_URL:
      "postgresql://audit_maintenance_login:AuditPass1@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
    TEST_MIGRATION_DATABASE_URL:
      "postgresql://migration_owner:MigrationPass1@127.0.0.1:5432/mytravelroad_test?sslmode=disable",
    ...overrides,
  };
}

describe("SQL verification runner (fail-closed multi-session isolation)", () => {
  describe("parseCliMode", () => {
    it("defaults to 'all' and supports explicit mode flags", () => {
      expect(parseCliMode([])).toBe("all");
      expect(parseCliMode(["--mode=catalog"])).toBe("catalog");
      expect(parseCliMode(["--mode", "roles"])).toBe("roles");
      expect(parseCliMode(["--", "--mode=all"])).toBe("all");
    });

    it("fails closed on invalid modes or unknown flags", () => {
      expect(() => parseCliMode(["--mode=skip-roles"])).toThrow(/Invalid --mode/);
      expect(() => parseCliMode(["--mode"])).toThrow(/Invalid --mode/);
      expect(() => parseCliMode(["--allow-skips"])).toThrow(/Unsupported CLI flag/);
    });
  });

  describe("validateSqlRunnerConfig", () => {
    it("rejects execution when ALLOW_DESTRUCTIVE_DB_TESTS is missing or NODE_ENV=production", () => {
      expect(() =>
        validateSqlRunnerConfig("catalog", buildValidTestEnv({ ALLOW_DESTRUCTIVE_DB_TESTS: "false" }))
      ).toThrow(/ALLOW_DESTRUCTIVE_DB_TESTS=true/);

      expect(() =>
        validateSqlRunnerConfig("catalog", buildValidTestEnv({ NODE_ENV: "production" }))
      ).toThrow(/NODE_ENV=production/);
    });

    it("never falls back to DATABASE_URL, DIRECT_URL, or ambient PG* variables", () => {
      const env = buildValidTestEnv({
        TEST_DATABASE_URL: undefined,
        DATABASE_URL: "postgresql://postgres:pass@127.0.0.1:5432/mytravelroad_test",
        DIRECT_URL: "postgresql://postgres:pass@127.0.0.1:5432/mytravelroad_test",
        PGUSER: "postgres",
        PGDATABASE: "mytravelroad_test",
        PGHOST: "127.0.0.1",
      });

      expect(() => validateSqlRunnerConfig("catalog", env)).toThrow(/Missing TEST_DATABASE_URL/);
    });

    it("requires all 5 role URLs in 'all' and 'roles' modes while allowing single URL in 'catalog' mode", () => {
      const catalogOnlyEnv = buildValidTestEnv({
        TEST_APP_DATABASE_URL: undefined,
        TEST_AUTH_DATABASE_URL: undefined,
        TEST_ADMIN_DATABASE_URL: undefined,
        TEST_AUDIT_DATABASE_URL: undefined,
        TEST_MIGRATION_DATABASE_URL: undefined,
      });

      expect(validateSqlRunnerConfig("catalog", catalogOnlyEnv).roleTargets).toBeUndefined();
      expect(() => validateSqlRunnerConfig("all", catalogOnlyEnv)).toThrow(
        /Missing TEST_APP_DATABASE_URL/
      );
      expect(() => validateSqlRunnerConfig("roles", catalogOnlyEnv)).toThrow(
        /Missing TEST_APP_DATABASE_URL/
      );

      expect(() =>
        validateSqlRunnerConfig("all", buildValidTestEnv({ TEST_MIGRATION_DATABASE_URL: undefined }))
      ).toThrow(/Missing TEST_MIGRATION_DATABASE_URL/);
    });

    it("enforces exact dedicated LOGIN username mapping and blocks runtime roles on TEST_DATABASE_URL", () => {
      expect(() =>
        validateSqlRunnerConfig(
          "roles",
          buildValidTestEnv({
            TEST_APP_DATABASE_URL:
              "postgresql://auth_service_login:WrongSecret@127.0.0.1:5432/mytravelroad_test",
          })
        )
      ).toThrow(/TEST_APP_DATABASE_URL must authenticate as "app_user_login"/);

      expect(() =>
        validateSqlRunnerConfig(
          "catalog",
          buildValidTestEnv({
            TEST_DATABASE_URL:
              "postgresql://app_user_login:Secret123@127.0.0.1:5432/mytravelroad_test",
          })
        )
      ).toThrow(/not runtime role "app_user_login"/);
    });

    it("rejects mismatched target databases across role URLs and non-test or remote targets", () => {
      expect(() =>
        validateSqlRunnerConfig(
          "roles",
          buildValidTestEnv({
            TEST_AUDIT_DATABASE_URL:
              "postgresql://audit_maintenance_login:AuditPass1@127.0.0.1:5432/other_test",
          })
        )
      ).toThrow(/must target the exact same test database instance/);

      expect(() =>
        validateSqlRunnerConfig(
          "catalog",
          buildValidTestEnv({
            TEST_DATABASE_URL: "postgresql://postgres:SuperSecret99@127.0.0.1:5432/mytravelroad",
          })
        )
      ).toThrow(/test/i);

      try {
        validateSqlRunnerConfig(
          "catalog",
          buildValidTestEnv({
            TEST_DATABASE_URL:
              "postgresql://postgres:UltraSecretPass123@db.example.supabase.co:5432/mytravelroad_test",
          })
        );
        expect.fail("Expected remote host rejection");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        expect(message).not.toContain("UltraSecretPass123");
      }

      try {
        validateSqlRunnerConfig(
          "catalog",
          buildValidTestEnv({
            TEST_DATABASE_URL: "not-a-url-SecretInlinePass",
          })
        );
        expect.fail("Expected invalid URL rejection");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        expect(message).not.toContain("SecretInlinePass");
      }
    });
  });

  describe("buildSafePsqlInvocation", () => {
    it("scrubs ambient PG* variables, puts credentials only in PGPASSWORD, and never leaks passwords to CLI args", () => {
      const config = validateSqlRunnerConfig("catalog", buildValidTestEnv());
      const ambientEnv: SqlEnv = {
        PATH: process.env.PATH,
        PGHOST: "wrong-host",
        PGPORT: "9999",
        PGDATABASE: "wrong-db",
        PGUSER: "wrong-user",
        PGPASSWORD: "wrong-ambient-password",
        PGSSLMODE: "require",
        PGSERVICE: "wrong-service",
        PSQL_BIN: "/custom/bin/psql",
      };

      const invocation = buildSafePsqlInvocation(
        config.catalogTarget,
        path.join(SQL_DIR, "catalog_verification.sql"),
        ambientEnv
      );

      expect(invocation.bin).toBe("/custom/bin/psql");
      expect(invocation.args).toEqual([
        "-X",
        "-v",
        "ON_ERROR_STOP=1",
        "-h",
        "127.0.0.1",
        "-p",
        "5432",
        "-U",
        "postgres",
        "-d",
        "mytravelroad_test",
        "-f",
        path.join(SQL_DIR, "catalog_verification.sql"),
      ]);
      expect(invocation.args.join(" ")).not.toContain("BootstrapPass");
      expect(invocation.env.PGPASSWORD).toBe("BootstrapPass#1");
      expect(invocation.env.PGSSLMODE).toBe("disable");
      expect(invocation.env.PGHOST).toBeUndefined();
      expect(invocation.env.PGDATABASE).toBeUndefined();
      expect(invocation.env.PGUSER).toBeUndefined();
      expect(invocation.env.PGSERVICE).toBeUndefined();
    });
  });

  describe("runSqlVerification execution & reporting", () => {
    it("executes all 8 steps in '--mode=all' with dedicated identities and prints accurate 5-category statuses", () => {
      const calls: Array<{ user: string; script: string; password?: string }> = [];
      const logs: string[] = [];

      const outcome = runSqlVerification({
        argv: ["--mode=all"],
        env: buildValidTestEnv(),
        sqlDir: SQL_DIR,
        execPsql: (inv: SafePsqlInvocation) => {
          const userIdx = inv.args.indexOf("-U") + 1;
          const fileIdx = inv.args.indexOf("-f") + 1;
          calls.push({
            user: inv.args[userIdx],
            script: path.relative(SQL_DIR, inv.args[fileIdx]).replace(/\\/g, "/"),
            password: inv.env.PGPASSWORD,
          });
          return { status: 0 };
        },
        log: (line) => logs.push(line),
      });

      expect(outcome.ok).toBe(true);
      expect(calls).toEqual([
        { user: "postgres", script: "catalog_verification.sql", password: "BootstrapPass#1" },
        { user: "postgres", script: "roles/setup_fixture.sql", password: "BootstrapPass#1" },
        { user: "app_user_login", script: "roles/role_app_user.sql", password: "AppPass1" },
        { user: "auth_service_login", script: "roles/role_auth_service.sql", password: "AuthPass1" },
        {
          user: "admin_service_login",
          script: "roles/role_admin_service.sql",
          password: "AdminPass1",
        },
        {
          user: "audit_maintenance_login",
          script: "roles/role_audit_maintenance.sql",
          password: "AuditPass1",
        },
        {
          user: "migration_owner",
          script: "roles/role_migration_owner.sql",
          password: "MigrationPass1",
        },
        { user: "postgres", script: "roles/teardown_fixture.sql", password: "BootstrapPass#1" },
      ]);

      const summary = formatCategorySummary(outcome.categories);
      expect(summary).toContain("- SQL catalog inspection: PASSED");
      expect(summary).toContain("- Live runtime-role authentication tests: PASSED");
      expect(summary).toContain("- Migration-owner DDL tests: PASSED");
      expect(summary).toContain("- PostgreSQL/PostGIS integration tests: NOT RUN");
      expect(summary).toContain("- Redis integration tests: NOT RUN");
      expect(logs.join("\n")).not.toContain("BootstrapPass");
      expect(logs.join("\n")).not.toContain("AuthPass1");
    });

    it("never reports runtime-role or DDL tests as PASSED in '--mode=catalog'", () => {
      const logs: string[] = [];
      const outcome = runSqlVerification({
        argv: ["--mode=catalog"],
        env: buildValidTestEnv({
          TEST_APP_DATABASE_URL: undefined,
          TEST_AUTH_DATABASE_URL: undefined,
          TEST_ADMIN_DATABASE_URL: undefined,
          TEST_AUDIT_DATABASE_URL: undefined,
          TEST_MIGRATION_DATABASE_URL: undefined,
        }),
        sqlDir: SQL_DIR,
        execPsql: () => ({ status: 0 }),
        log: (line) => logs.push(line),
      });

      const byName = new Map(outcome.categories.map((c) => [c.category, c.status]));
      expect(byName.get("SQL catalog inspection")).toBe("PASSED");
      expect(byName.get("Live runtime-role authentication tests")).toBe("NOT RUN");
      expect(byName.get("Migration-owner DDL tests")).toBe("NOT RUN");
      expect(byName.get("PostgreSQL/PostGIS integration tests")).toBe("NOT RUN");
      expect(byName.get("Redis integration tests")).toBe("NOT RUN");
    });

    it("runs teardown_fixture.sql even when a live role probe fails and stops fail-closed", () => {
      const executedScripts: string[] = [];
      const logs: string[] = [];

      expect(() =>
        runSqlVerification({
          argv: ["--mode=roles"],
          env: buildValidTestEnv(),
          sqlDir: SQL_DIR,
          execPsql: (inv) => {
            const rel = path
              .relative(SQL_DIR, inv.args[inv.args.indexOf("-f") + 1])
              .replace(/\\/g, "/");
            executedScripts.push(rel);
            if (rel === "roles/role_admin_service.sql") {
              return { status: 3 };
            }
            return { status: 0 };
          },
          log: (line) => logs.push(line),
        })
      ).toThrow(/exit code 3 as role "admin_service_login"/);

      expect(executedScripts).toEqual([
        "roles/setup_fixture.sql",
        "roles/role_app_user.sql",
        "roles/role_auth_service.sql",
        "roles/role_admin_service.sql",
        "roles/teardown_fixture.sql",
      ]);

      const output = logs.join("\n");
      expect(output).toContain("- SQL catalog inspection: NOT RUN");
      expect(output).toContain("- Live runtime-role authentication tests: FAILED");
      expect(output).toContain("- Migration-owner DDL tests: NOT RUN");
    });
  });
});
