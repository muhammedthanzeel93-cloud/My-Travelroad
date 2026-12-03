import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  assertTestDatabaseSafety,
  normalizeHost,
  parseDatabaseConfig,
} from "../helpers/db-safety.helper";

export type SqlVerificationMode = "all" | "catalog" | "roles";

export type CategoryStatus = "PASSED" | "FAILED" | "NOT RUN";

export type TestCategoryName =
  | "SQL catalog inspection"
  | "Live runtime-role authentication tests"
  | "Migration-owner DDL tests"
  | "PostgreSQL/PostGIS integration tests"
  | "Redis integration tests";

export interface CategoryReportEntry {
  category: TestCategoryName;
  status: CategoryStatus;
  detail: string;
}

export interface PsqlTarget {
  envVar: string;
  host: string;
  port: number;
  database: string;
  username: string;
  password?: string;
  sslMode?: string;
}

export interface RoleSessionTargets {
  appUser: PsqlTarget;
  authService: PsqlTarget;
  adminService: PsqlTarget;
  auditMaintenance: PsqlTarget;
  migrationOwner: PsqlTarget;
}

export interface SqlRunnerConfig {
  mode: SqlVerificationMode;
  catalogTarget: PsqlTarget;
  roleTargets?: RoleSessionTargets;
}

export type SqlEnv = Record<string, string | undefined>;

export interface SafePsqlInvocation {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface PsqlExecutionResult {
  status: number | null;
  error?: Error;
}

export type PsqlExecutor = (
  invocation: SafePsqlInvocation,
  label: string
) => PsqlExecutionResult;

export interface RunSqlVerificationOptions {
  argv?: string[];
  env?: SqlEnv;
  sqlDir?: string;
  psqlBin?: string;
  execPsql?: PsqlExecutor;
  log?: (line: string) => void;
}

export interface SqlVerificationOutcome {
  mode: SqlVerificationMode;
  categories: CategoryReportEntry[];
  ok: boolean;
}

const RUNTIME_LOGIN_USERNAMES = [
  "app_user_login",
  "auth_service_login",
  "admin_service_login",
  "audit_maintenance_login",
] as const;

const ROLE_ENV_REQUIREMENTS = [
  { key: "appUser", envVar: "TEST_APP_DATABASE_URL", expectedUser: "app_user_login" },
  { key: "authService", envVar: "TEST_AUTH_DATABASE_URL", expectedUser: "auth_service_login" },
  { key: "adminService", envVar: "TEST_ADMIN_DATABASE_URL", expectedUser: "admin_service_login" },
  {
    key: "auditMaintenance",
    envVar: "TEST_AUDIT_DATABASE_URL",
    expectedUser: "audit_maintenance_login",
  },
  { key: "migrationOwner", envVar: "TEST_MIGRATION_DATABASE_URL", expectedUser: "migration_owner" },
] as const;

export const ALLOWED_OS_ENV_KEYS_UPPER = new Set<string>([
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "TZ",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "OS",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "COMMONPROGRAMFILES(X86)",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
]);

export const ALLOWED_LIBPQ_CLIENT_ENV_KEYS = new Set<string>([
  "PGPASSFILE",
  "PGSSLROOTCERT",
  "PGSSLCERT",
  "PGSSLKEY",
  "PGSSLCRL",
  "PGSSLCRLDIR",
  "PGSSLSNI",
  "PGCLIENTENCODING",
  "PGCONNECT_TIMEOUT",
  "PGAPPNAME",
  "KRB5CCNAME",
  "PGGSSENCMODE",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
]);

export function copyAllowlistedEnv(
  baseEnv: SqlEnv,
  allowedExtraKeys?: ReadonlySet<string>
): NodeJS.ProcessEnv {
  const childEnv: SqlEnv = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || value === "") {
      continue;
    }

    if (
      ALLOWED_OS_ENV_KEYS_UPPER.has(key.toUpperCase()) ||
      (allowedExtraKeys && allowedExtraKeys.has(key))
    ) {
      childEnv[key] = value;
    }
  }

  return childEnv as NodeJS.ProcessEnv;
}

export function parseCliMode(argv: string[]): SqlVerificationMode {
  let mode: SqlVerificationMode = "all";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      continue;
    }

    if (arg.startsWith("--mode=")) {
      const value = arg.slice("--mode=".length);
      if (value === "all" || value === "catalog" || value === "roles") {
        mode = value;
        continue;
      }
      throw new Error(
        `Invalid --mode value "${value}". Expected one of: all, catalog, roles.`
      );
    }

    if (arg === "--mode") {
      const next = argv[i + 1];
      if (next === "all" || next === "catalog" || next === "roles") {
        mode = next;
        i += 1;
        continue;
      }
      throw new Error(
        `Invalid --mode value "${next ?? ""}". Expected one of: all, catalog, roles.`
      );
    }

    throw new Error(`Unsupported CLI flag "${arg}". Supported flags: --mode=all|catalog|roles.`);
  }

  return mode;
}

export function parseAndValidateTestTarget(
  envVarName: string,
  rawUrl: string | undefined,
  env: SqlEnv,
  expectedUsername?: string
): PsqlTarget {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    throw new Error(
      `Missing ${envVarName}. Live SQL verification fails closed and never falls back to DATABASE_URL, DIRECT_URL, or ambient PG* variables.`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Invalid ${envVarName}: must be a valid postgresql:// or postgres:// connection URL.`
    );
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `Invalid ${envVarName}: unsupported protocol "${parsed.protocol}". Expected postgres:// or postgresql://.`
    );
  }

  let username: string;
  let password: string | undefined;
  try {
    username = decodeURIComponent(parsed.username);
    password = parsed.password ? decodeURIComponent(parsed.password) : undefined;
  } catch {
    throw new Error(
      `Invalid ${envVarName}: URL credentials contain malformed percent-encoding.`
    );
  }

  if (!username) {
    throw new Error(`Invalid ${envVarName}: connection URL must specify a database username.`);
  }

  if (expectedUsername && username !== expectedUsername) {
    throw new Error(
      `${envVarName} must authenticate as "${expectedUsername}", received "${username}".`
    );
  }

  if (!expectedUsername && (RUNTIME_LOGIN_USERNAMES as readonly string[]).includes(username)) {
    throw new Error(
      `${envVarName} must use a privileged test bootstrap/catalog identity (e.g. postgres), not runtime role "${username}".`
    );
  }

  const dbConfig = parseDatabaseConfig(trimmed);
  assertTestDatabaseSafety(dbConfig.database, dbConfig.host, {
    testDatabaseUrl: trimmed,
    allowDestructiveDbTests: env.ALLOW_DESTRUCTIVE_DB_TESTS,
    nodeEnv: env.NODE_ENV,
    testAllowedDbHosts: env.TEST_ALLOWED_DB_HOSTS,
  });

  const sslMode = parsed.searchParams.get("sslmode")?.trim() || undefined;

  return {
    envVar: envVarName,
    host: dbConfig.host,
    port: Number(dbConfig.port),
    database: dbConfig.database,
    username,
    password,
    sslMode,
  };
}

export function validateSqlRunnerConfig(
  mode: SqlVerificationMode,
  env: SqlEnv = process.env
): SqlRunnerConfig {
  if (env.NODE_ENV === "production") {
    throw new Error("Refusing SQL verification while NODE_ENV=production.");
  }

  if (env.ALLOW_DESTRUCTIVE_DB_TESTS !== "true") {
    throw new Error(
      "ALLOW_DESTRUCTIVE_DB_TESTS=true is required to execute SQL verification against isolated test databases."
    );
  }

  const catalogTarget = parseAndValidateTestTarget("TEST_DATABASE_URL", env.TEST_DATABASE_URL, env);

  if (mode === "catalog") {
    return { mode, catalogTarget };
  }

  const targetsByKey: Partial<Record<keyof RoleSessionTargets, PsqlTarget>> = {};
  const expectedHost = normalizeHost(catalogTarget.host);
  const expectedPort = catalogTarget.port;
  const expectedDb = catalogTarget.database;

  for (const spec of ROLE_ENV_REQUIREMENTS) {
    const target = parseAndValidateTestTarget(
      spec.envVar,
      env[spec.envVar],
      env,
      spec.expectedUser
    );

    if (
      normalizeHost(target.host) !== expectedHost ||
      target.port !== expectedPort ||
      target.database !== expectedDb
    ) {
      throw new Error(
        `${spec.envVar} (${normalizeHost(target.host)}:${target.port}/${target.database}) must target the exact same test database instance as TEST_DATABASE_URL (${expectedHost}:${expectedPort}/${expectedDb}).`
      );
    }

    targetsByKey[spec.key] = target;
  }

  return {
    mode,
    catalogTarget,
    roleTargets: targetsByKey as RoleSessionTargets,
  };
}

export function buildSafeChildEnv(
  target: PsqlTarget,
  baseEnv: SqlEnv = process.env
): NodeJS.ProcessEnv {
  const childEnv = copyAllowlistedEnv(baseEnv, ALLOWED_LIBPQ_CLIENT_ENV_KEYS);

  if (target.password) {
    childEnv.PGPASSWORD = target.password;
  }
  if (target.sslMode) {
    childEnv.PGSSLMODE = target.sslMode;
  }

  return childEnv;
}

export function buildSafePsqlInvocation(
  target: PsqlTarget,
  scriptPath: string,
  baseEnv: SqlEnv = process.env,
  psqlBinOverride?: string
): SafePsqlInvocation {
  const childEnv = buildSafeChildEnv(target, baseEnv);

  const bin = psqlBinOverride || baseEnv.PSQL_BIN || "psql";
  const args = [
    "-X",
    "-v",
    "ON_ERROR_STOP=1",
    "-h",
    target.host,
    "-p",
    String(target.port),
    "-U",
    target.username,
    "-d",
    target.database,
    "-f",
    scriptPath,
  ];

  return { bin, args, env: childEnv };
}

function defaultPsqlExecutor(invocation: SafePsqlInvocation): PsqlExecutionResult {
  const result = spawnSync(invocation.bin, invocation.args, {
    stdio: "inherit",
    env: invocation.env,
  });

  return {
    status: result.status,
    error: result.error,
  };
}

export function formatCategorySummary(categories: CategoryReportEntry[]): string {
  const lines = [
    "",
    "==============================================================================",
    "SQL & Integration Verification Summary",
    "==============================================================================",
  ];

  for (const entry of categories) {
    lines.push(`- ${entry.category}: ${entry.status} (${entry.detail})`);
  }

  lines.push("==============================================================================");
  return lines.join("\n");
}

function createInitialCategories(mode: SqlVerificationMode): CategoryReportEntry[] {
  return [
    {
      category: "SQL catalog inspection",
      status: "NOT RUN",
      detail:
        mode === "roles"
          ? "Skipped in --mode=roles; run 'npm run test:sql:catalog' or 'npm run test:sql'"
          : "Pending execution",
    },
    {
      category: "Live runtime-role authentication tests",
      status: "NOT RUN",
      detail:
        mode === "catalog"
          ? "Skipped in --mode=catalog; run 'npm run test:sql:roles' or 'npm run test:sql'"
          : "Pending execution",
    },
    {
      category: "Migration-owner DDL tests",
      status: "NOT RUN",
      detail:
        mode === "catalog"
          ? "Skipped in --mode=catalog; run 'npm run test:sql:roles' or 'npm run test:sql'"
          : "Pending execution",
    },
    {
      category: "PostgreSQL/PostGIS integration tests",
      status: "NOT RUN",
      detail: "Separate Vitest scope: execute 'npm run test:integration:pg'",
    },
    {
      category: "Redis integration tests",
      status: "NOT RUN",
      detail: "Separate Vitest scope: execute 'npm run test:integration:redis'",
    },
  ];
}

function setCategoryStatus(
  categories: CategoryReportEntry[],
  name: TestCategoryName,
  status: CategoryStatus,
  detail: string
): void {
  const target = categories.find((entry) => entry.category === name);
  if (target) {
    target.status = status;
    target.detail = detail;
  }
}

function assertScriptExists(scriptPath: string): void {
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`Required SQL verification script not found: ${scriptPath}`);
  }
}

function runScriptOrThrow(
  executor: PsqlExecutor,
  target: PsqlTarget,
  scriptPath: string,
  baseEnv: SqlEnv,
  psqlBin: string | undefined,
  label: string
): void {
  assertScriptExists(scriptPath);
  const invocation = buildSafePsqlInvocation(target, scriptPath, baseEnv, psqlBin);
  const result = executor(invocation, label);

  if (result.error) {
    throw new Error(
      `Failed executing ${label} with "${invocation.bin}" (check PATH or PSQL_BIN): ${result.error.message}`
    );
  }

  if (result.status !== 0) {
    throw new Error(
      `${label} failed with exit code ${result.status ?? "unknown"} as role "${target.username}".`
    );
  }
}

export function runSqlVerification(options: RunSqlVerificationOptions = {}): SqlVerificationOutcome {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  const sqlDir = options.sqlDir ?? __dirname;
  const execPsql = options.execPsql ?? defaultPsqlExecutor;
  const log = options.log ?? ((line: string) => console.log(line));

  const mode = parseCliMode(argv);
  const config = validateSqlRunnerConfig(mode, env);
  const categories = createInitialCategories(mode);
  let failure: Error | null = null;

  log(
    `[test:sql] Mode=${mode} | Host=${config.catalogTarget.host}:${config.catalogTarget.port} | Database=${config.catalogTarget.database}`
  );

  try {
    if (mode === "all" || mode === "catalog") {
      try {
        runScriptOrThrow(
          execPsql,
          config.catalogTarget,
          path.join(sqlDir, "catalog_verification.sql"),
          env,
          options.psqlBin,
          "SQL catalog & security invariant inspection"
        );
        setCategoryStatus(
          categories,
          "SQL catalog inspection",
          "PASSED",
          `Tests 1-16 + Test 17A passed via ${config.catalogTarget.username}`
        );
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        setCategoryStatus(categories, "SQL catalog inspection", "FAILED", error.message);
        throw error;
      }
    }

    if ((mode === "all" || mode === "roles") && config.roleTargets) {
      const rolesDir = path.join(sqlDir, "roles");
      let primaryError: Error | null = null;

      try {
        runScriptOrThrow(
          execPsql,
          config.catalogTarget,
          path.join(rolesDir, "setup_fixture.sql"),
          env,
          options.psqlBin,
          "Role-isolation deterministic fixture setup"
        );
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        setCategoryStatus(
          categories,
          "Live runtime-role authentication tests",
          "FAILED",
          `Fixture setup failed: ${error.message}`
        );
        throw error;
      }

      try {
        const runtimeSessions = [
          {
            label: "app_user_login live authentication & masking probe",
            target: config.roleTargets.appUser,
            script: path.join(rolesDir, "role_app_user.sql"),
          },
          {
            label: "auth_service_login live authentication & column-update boundary probe",
            target: config.roleTargets.authService,
            script: path.join(rolesDir, "role_auth_service.sql"),
          },
          {
            label: "admin_service_login live unmasked location & audit probe",
            target: config.roleTargets.adminService,
            script: path.join(rolesDir, "role_admin_service.sql"),
          },
          {
            label: "audit_maintenance_login live retention lifecycle & isolation probe",
            target: config.roleTargets.auditMaintenance,
            script: path.join(rolesDir, "role_audit_maintenance.sql"),
          },
        ];

        for (const session of runtimeSessions) {
          runScriptOrThrow(
            execPsql,
            session.target,
            session.script,
            env,
            options.psqlBin,
            session.label
          );
        }

        setCategoryStatus(
          categories,
          "Live runtime-role authentication tests",
          "PASSED",
          "All 4 real LOGIN sessions verified (app_user_login, auth_service_login, admin_service_login, audit_maintenance_login)"
        );

        try {
          runScriptOrThrow(
            execPsql,
            config.roleTargets.migrationOwner,
            path.join(rolesDir, "role_migration_owner.sql"),
            env,
            options.psqlBin,
            "migration_owner live non-superuser DDL & runtime separation probe"
          );
          setCategoryStatus(
            categories,
            "Migration-owner DDL tests",
            "PASSED",
            "Live migration_owner DDL smoke test passed inside rolled-back transaction"
          );
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          setCategoryStatus(categories, "Migration-owner DDL tests", "FAILED", error.message);
          primaryError = error;
        }
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        setCategoryStatus(
          categories,
          "Live runtime-role authentication tests",
          "FAILED",
          error.message
        );
        primaryError = error;
      } finally {
        try {
          runScriptOrThrow(
            execPsql,
            config.catalogTarget,
            path.join(rolesDir, "teardown_fixture.sql"),
            env,
            options.psqlBin,
            "Role-isolation fixture teardown"
          );
        } catch (teardownErr) {
          const tdError =
            teardownErr instanceof Error ? teardownErr : new Error(String(teardownErr));
          if (primaryError) {
            primaryError = new Error(
              `${primaryError.message} (Fixture teardown also failed: ${tdError.message})`
            );
          } else {
            primaryError = tdError;
          }
        }
      }

      if (primaryError) {
        throw primaryError;
      }
    }
  } catch (err) {
    failure = err instanceof Error ? err : new Error(String(err));
  }

  log(formatCategorySummary(categories));

  if (failure) {
    throw failure;
  }

  return {
    mode,
    categories,
    ok: true,
  };
}

function isCliEntrypoint(): boolean {
  if (process.env.VITEST === "true") {
    return false;
  }
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const base = path.basename(entry);
  return base === "run_verification.ts" || base === "run_verification.js";
}

if (isCliEntrypoint()) {
  try {
    runSqlVerification();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`\n[test:sql] Verification aborted: ${message}`);
    process.exit(1);
  }
}
