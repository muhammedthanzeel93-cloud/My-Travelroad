import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPooledPostgresUrl } from "../../src/config/postgres-url";
import { assertTestDatabaseSafety, normalizeHost } from "../helpers/db-safety.helper";
import {
  buildSafePsqlInvocation,
  copyAllowlistedEnv,
  parseAndValidateTestTarget,
  type PsqlTarget,
  type SafePsqlInvocation,
  type SqlEnv,
} from "./run_verification";

export const UNREACHABLE_DATABASE_SENTINEL =
  "postgresql://no_fallback:unused@127.0.0.1:59999/no_fallback_test";
export const FORWARD_PROBE_MIGRATION_NAME =
  "20991231000007_ci_verify_migration_owner_forward";

const PRISMA_TLS_ENV_KEYS = new Set<string>(["SSL_CERT_FILE", "SSL_CERT_DIR"]);

export interface SafePrismaInvocation {
  bin: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface PrismaExecutionResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface PsqlCapturedResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type PrismaExecutor = (
  invocation: SafePrismaInvocation,
  cwd: string,
  label: string
) => PrismaExecutionResult;

export type PsqlCapturedExecutor = (
  invocation: SafePsqlInvocation,
  label: string
) => PsqlCapturedResult;

export interface MigrationDeployConfig {
  bootstrapUrl: string;
  bootstrapAdminUrl: string;
  verifyBootstrapUrl: string;
  migrationUrl: string;
  verifyMigrationUrl: string;
  bootstrapTarget: PsqlTarget;
  bootstrapAdminTarget: PsqlTarget;
  verifyBootstrapTarget: PsqlTarget;
  migrationTarget: PsqlTarget;
  verifyMigrationTarget: PsqlTarget;
  baseDatabaseName: string;
  verifyDatabaseName: string;
}

export interface StagedPrismaWorkspace {
  tempDir: string;
  tempSchemaPath: string;
  committedMigrations: string[];
}

export interface RunMigrationVerifyOptions {
  env?: SqlEnv;
  repoRoot?: string;
  psqlBin?: string;
  prismaBin?: string;
  execPrisma?: PrismaExecutor;
  execPsql?: PsqlCapturedExecutor;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export interface MigrationDeployOutcome {
  ok: boolean;
  baseDatabaseName: string;
  verifyDatabaseName: string;
  committedMigrationCount: number;
  forwardMigrationName: string;
  appliedSessionUser: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function quoteSqlIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function quoteSqlLiteral(literal: string): string {
  return `'${literal.replace(/'/g, "''")}'`;
}

/**
 * Redacts PostgreSQL connection URIs and explicit runtime secrets before logging or raising errors.
 */
export function scrubCredentialUrls(text: string, secrets: string[] = []): string {
  let sanitized = text.replace(/(postgres(?:ql)?:\/\/)([^@\s/]+)@/gi, "$1***@");
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      sanitized = sanitized.replace(new RegExp(escapeRegExp(secret), "g"), "***");
    }
  }
  return sanitized;
}

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function extractPrefixedLine(output: string, prefix: string): string | null {
  const lines = stripAnsi(output).split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length);
    }
  }
  return null;
}

/**
 * Derives an isolated PostgreSQL verification database name under the 63-byte identifier limit
 * that preserves test-database naming policy (`contains 'test'`, never 'prod').
 */
export function deriveVerifyDatabaseName(baseDatabase: string): string {
  const sanitizedBase = baseDatabase
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, "_");
  const strippedStem = sanitizedBase.replace(/_test$/, "");
  const stem = strippedStem.length > 0 ? strippedStem : "travelroad";
  const suffix = "_mig_verify_test";
  const maxStemLen = Math.max(1, 63 - suffix.length);
  return `${stem.slice(0, maxStemLen)}${suffix}`;
}

export function withReplacedDatabase(rawUrl: string, databaseName: string): string {
  const parsed = new URL(rawUrl.trim());
  parsed.pathname = `/${encodeURIComponent(databaseName)}`;
  return parsed.toString();
}

/**
 * Validates all environment targets fail-closed before launching Prisma or PostgreSQL clients.
 */
export function validateMigrationDeployConfig(
  env: SqlEnv = process.env
): MigrationDeployConfig {
  if (env.NODE_ENV === "production") {
    throw new Error("Refusing migration-owner deploy verification while NODE_ENV=production.");
  }

  if (env.ALLOW_DESTRUCTIVE_DB_TESTS !== "true") {
    throw new Error(
      "ALLOW_DESTRUCTIVE_DB_TESTS=true is required to run migration-owner Prisma verification."
    );
  }

  const bootstrapTarget = parseAndValidateTestTarget(
    "TEST_DATABASE_URL",
    env.TEST_DATABASE_URL,
    env
  );
  if (bootstrapTarget.username === "migration_owner") {
    throw new Error(
      'TEST_DATABASE_URL must use a bootstrap role (e.g. postgres), not "migration_owner".'
    );
  }

  const rawMigrationUrl = env.TEST_MIGRATION_DATABASE_URL?.trim();
  const migrationTarget = parseAndValidateTestTarget(
    "TEST_MIGRATION_DATABASE_URL",
    rawMigrationUrl,
    env,
    "migration_owner"
  );

  const parsedMigUrl = new URL(rawMigrationUrl!);
  if (isPooledPostgresUrl(parsedMigUrl)) {
    throw new Error(
      "TEST_MIGRATION_DATABASE_URL must point to an unpooled direct PostgreSQL endpoint (PgBouncer/pooler URLs rejected)."
    );
  }

  if (
    normalizeHost(migrationTarget.host) !== normalizeHost(bootstrapTarget.host) ||
    migrationTarget.port !== bootstrapTarget.port ||
    migrationTarget.database !== bootstrapTarget.database
  ) {
    throw new Error(
      `TEST_MIGRATION_DATABASE_URL (${normalizeHost(migrationTarget.host)}:${migrationTarget.port}/${migrationTarget.database}) must target the exact same database instance as TEST_DATABASE_URL (${normalizeHost(bootstrapTarget.host)}:${bootstrapTarget.port}/${bootstrapTarget.database}).`
    );
  }

  const bootstrapUrl = env.TEST_DATABASE_URL!.trim();
  const migrationUrl = rawMigrationUrl!;
  const baseDatabaseName = bootstrapTarget.database;
  const verifyDatabaseName = deriveVerifyDatabaseName(baseDatabaseName);

  if (verifyDatabaseName === baseDatabaseName) {
    throw new Error(
      `Derived verification database "${verifyDatabaseName}" must differ from base database "${baseDatabaseName}".`
    );
  }

  assertTestDatabaseSafety(verifyDatabaseName, migrationTarget.host, {
    testDatabaseUrl: migrationUrl,
    allowDestructiveDbTests: env.ALLOW_DESTRUCTIVE_DB_TESTS,
    nodeEnv: env.NODE_ENV,
    testAllowedDbHosts: env.TEST_ALLOWED_DB_HOSTS,
  });

  const bootstrapAdminUrl = withReplacedDatabase(bootstrapUrl, "postgres");
  const verifyBootstrapUrl = withReplacedDatabase(bootstrapUrl, verifyDatabaseName);
  const verifyMigrationUrl = withReplacedDatabase(migrationUrl, verifyDatabaseName);

  const verifyBootstrapTarget = parseAndValidateTestTarget(
    "TEST_DATABASE_URL",
    verifyBootstrapUrl,
    env
  );
  const verifyMigrationTarget = parseAndValidateTestTarget(
    "TEST_MIGRATION_DATABASE_URL",
    verifyMigrationUrl,
    env,
    "migration_owner"
  );
  const bootstrapAdminTarget: PsqlTarget = {
    ...bootstrapTarget,
    database: "postgres",
  };

  return {
    bootstrapUrl,
    bootstrapAdminUrl,
    verifyBootstrapUrl,
    migrationUrl,
    verifyMigrationUrl,
    bootstrapTarget,
    bootstrapAdminTarget,
    verifyBootstrapTarget,
    migrationTarget,
    verifyMigrationTarget,
    baseDatabaseName,
    verifyDatabaseName,
  };
}

/**
 * Constructs a minimal allowlisted environment for Prisma CLI / Schema Engine subprocesses.
 * Ensures DATABASE_URL always points to an unreachable sentinel so Prisma must use DIRECT_URL.
 */
export function buildSafePrismaChildEnv(
  directUrl: string,
  baseEnv: SqlEnv = process.env
): NodeJS.ProcessEnv {
  const childEnv = copyAllowlistedEnv(baseEnv, PRISMA_TLS_ENV_KEYS);
  childEnv.DATABASE_URL = UNREACHABLE_DATABASE_SENTINEL;
  childEnv.DIRECT_URL = directUrl;
  childEnv.PRISMA_HIDE_UPDATE_MESSAGE = "1";
  childEnv.CHECKPOINT_DISABLE = "1";
  return childEnv;
}

export function buildSafePrismaInvocation(
  prismaArgs: string[],
  directUrl: string,
  repoRoot: string,
  baseEnv: SqlEnv = process.env,
  prismaBinOverride?: string
): SafePrismaInvocation {
  const prismaCliPath = path.join(repoRoot, "node_modules", "prisma", "build", "index.js");
  return {
    bin: prismaBinOverride ?? process.execPath,
    args: prismaBinOverride ? prismaArgs : [prismaCliPath, ...prismaArgs],
    env: buildSafePrismaChildEnv(directUrl, baseEnv),
  };
}

function defaultPrismaExecutor(
  invocation: SafePrismaInvocation,
  cwd: string
): PrismaExecutionResult {
  const result = spawnSync(invocation.bin, invocation.args, {
    cwd,
    encoding: "utf8",
    env: invocation.env,
  });

  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function defaultPsqlCapturedExecutor(invocation: SafePsqlInvocation): PsqlCapturedResult {
  const result = spawnSync(invocation.bin, invocation.args, {
    encoding: "utf8",
    env: invocation.env,
  });

  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

export function buildForwardProbeMigrationSql(): string {
  return `-- Ephemeral CI-only forward migration verifying non-superuser migration_owner execution.
-- Never committed to repository migration history.

DO $$
DECLARE
    v_role_rec RECORD;
    v_runtime_role TEXT;
    v_dummy BIGINT;
BEGIN
    IF current_user <> 'migration_owner' OR session_user <> 'migration_owner' THEN
        RAISE EXCEPTION 'MIGRATION IDENTITY CHECK FAILED: Expected current_user/session_user = "migration_owner", got current_user="%", session_user="%"',
            current_user, session_user;
    END IF;

    SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolinherit, rolreplication, rolbypassrls
    INTO v_role_rec
    FROM pg_roles
    WHERE rolname = 'migration_owner';

    IF NOT FOUND
       OR NOT v_role_rec.rolcanlogin
       OR v_role_rec.rolsuper
       OR v_role_rec.rolcreatedb
       OR v_role_rec.rolcreaterole
       OR v_role_rec.rolinherit
       OR v_role_rec.rolreplication
       OR v_role_rec.rolbypassrls THEN
        RAISE EXCEPTION 'MIGRATION SECURITY CHECK FAILED: migration_owner holds unsafe role attributes.';
    END IF;

    FOREACH v_runtime_role IN ARRAY ARRAY[
        'app_user', 'auth_service_role', 'admin_service_role', 'audit_maintenance_role',
        'app_user_login', 'auth_service_login', 'admin_service_login', 'audit_maintenance_login'
    ] LOOP
        IF pg_has_role(current_user, v_runtime_role, 'USAGE') THEN
            RAISE EXCEPTION 'MIGRATION SECURITY CHECK FAILED: migration_owner unexpectedly inherits "%".', v_runtime_role;
        END IF;
    END LOOP;

    -- Assert unauthorized administrative actions are strictly denied (SQLSTATE 42501)
    BEGIN
        CREATE ROLE _ci_forbidden_role;
        RAISE EXCEPTION 'SECURITY FAILURE: migration_owner was permitted to CREATE ROLE.';
    EXCEPTION
        WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
        ALTER ROLE app_user_login WITH NOLOGIN;
        RAISE EXCEPTION 'SECURITY FAILURE: migration_owner was permitted to ALTER ROLE app_user_login.';
    EXCEPTION
        WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
        GRANT app_user TO migration_owner;
        RAISE EXCEPTION 'SECURITY FAILURE: migration_owner was permitted to GRANT runtime role to self.';
    EXCEPTION
        WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
        CREATE SCHEMA _ci_forbidden_schema;
        RAISE EXCEPTION 'SECURITY FAILURE: migration_owner was permitted to CREATE SCHEMA in database.';
    EXCEPTION
        WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
        CREATE TABLE _ci_unrelated_admin_schema.forbidden_tbl (id INT);
        RAISE EXCEPTION 'SECURITY FAILURE: migration_owner was permitted to create object in unrelated schema.';
    EXCEPTION
        WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
        SELECT count(*) INTO v_dummy FROM _ci_unrelated_admin_schema.protected_records;
        RAISE EXCEPTION 'SECURITY FAILURE: migration_owner was permitted to SELECT from unrelated schema.';
    EXCEPTION
        WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
        ALTER TABLE public.spatial_ref_sys OWNER TO migration_owner;
        RAISE EXCEPTION 'SECURITY FAILURE: migration_owner was permitted to alter PostGIS extension table owner.';
    EXCEPTION
        WHEN insufficient_privilege THEN NULL;
    END;

    BEGIN
        SELECT count(*) INTO v_dummy FROM pg_catalog.pg_authid;
        RAISE EXCEPTION 'SECURITY FAILURE: migration_owner was permitted to query pg_authid password hashes.';
    EXCEPTION
        WHEN insufficient_privilege THEN NULL;
    END;
END;
$$;

CREATE TABLE public._ci_migration_owner_forward_probe (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    destination_id UUID NULL REFERENCES public.destinations(id) ON DELETE CASCADE,
    applied_by_user NAME NOT NULL,
    session_identity NAME NOT NULL,
    label VARCHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE public._ci_migration_owner_forward_probe
    ADD COLUMN verified_note TEXT NOT NULL DEFAULT 'forward-ddl-ok';

CREATE INDEX idx_ci_mig_owner_forward_probe_label
    ON public._ci_migration_owner_forward_probe (label);

INSERT INTO public._ci_migration_owner_forward_probe (applied_by_user, session_identity, label)
VALUES (current_user, session_user, 'applied_via_prisma_migrate_deploy');

ALTER TABLE public.destinations ADD COLUMN _ci_forward_mig_col VARCHAR(32) NULL;
ALTER TABLE public.destinations DROP COLUMN _ci_forward_mig_col;
`;
}

/**
 * Stages a temporary copy of prisma/schema.prisma + committed migrations in os.tmpdir()
 * alongside one forward CI probe migration, keeping the repository workspace pristine.
 */
export function stageTempPrismaWorkspace(repoRoot: string): StagedPrismaWorkspace {
  const sourceSchema = path.join(repoRoot, "prisma", "schema.prisma");
  const sourceMigrationsDir = path.join(repoRoot, "prisma", "migrations");

  if (!fs.existsSync(sourceSchema) || !fs.existsSync(sourceMigrationsDir)) {
    throw new Error(`Missing prisma schema or migrations directory under "${repoRoot}".`);
  }

  const entries = fs.readdirSync(sourceMigrationsDir, { withFileTypes: true });
  const committedMigrations = entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        /^\d+_/.test(entry.name) &&
        fs.existsSync(path.join(sourceMigrationsDir, entry.name, "migration.sql"))
    )
    .map((entry) => entry.name)
    .sort();

  if (committedMigrations.length < 6) {
    throw new Error(
      `Expected at least 6 committed Prisma migrations, found ${committedMigrations.length}.`
    );
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "travelroad-mig-verify-"));
  const tempSchemaPath = path.join(tempDir, "schema.prisma");
  const tempMigrationsDir = path.join(tempDir, "migrations");

  try {
    fs.copyFileSync(sourceSchema, tempSchemaPath);
    fs.mkdirSync(tempMigrationsDir, { recursive: true });

    const lockFile = path.join(sourceMigrationsDir, "migration_lock.toml");
    if (fs.existsSync(lockFile)) {
      fs.copyFileSync(lockFile, path.join(tempMigrationsDir, "migration_lock.toml"));
    }

    for (const dirName of committedMigrations) {
      fs.cpSync(
        path.join(sourceMigrationsDir, dirName),
        path.join(tempMigrationsDir, dirName),
        { recursive: true }
      );
    }

    const forwardDir = path.join(tempMigrationsDir, FORWARD_PROBE_MIGRATION_NAME);
    fs.mkdirSync(forwardDir, { recursive: true });
    fs.writeFileSync(
      path.join(forwardDir, "migration.sql"),
      buildForwardProbeMigrationSql(),
      "utf8"
    );

    return { tempDir, tempSchemaPath, committedMigrations };
  } catch (err) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw err;
  }
}

function runPrismaOrThrow(
  execPrisma: PrismaExecutor,
  prismaArgs: string[],
  directUrl: string,
  repoRoot: string,
  env: SqlEnv,
  prismaBin: string | undefined,
  secrets: string[],
  label: string
): PrismaExecutionResult {
  const invocation = buildSafePrismaInvocation(
    prismaArgs,
    directUrl,
    repoRoot,
    env,
    prismaBin
  );
  const result = execPrisma(invocation, repoRoot, label);

  if (result.error) {
    throw new Error(
      `${label} failed to spawn Prisma CLI: ${scrubCredentialUrls(result.error.message, secrets)}`
    );
  }

  if (result.status !== 0) {
    const detail = scrubCredentialUrls(`${result.stdout}\n${result.stderr}`.trim(), secrets);
    throw new Error(`${label} failed with exit code ${result.status ?? "unknown"}:\n${detail}`);
  }

  return result;
}

function runPsqlSqlOrThrow(
  execPsql: PsqlCapturedExecutor,
  target: PsqlTarget,
  tempDir: string,
  scriptName: string,
  sqlContent: string,
  env: SqlEnv,
  psqlBin: string | undefined,
  secrets: string[],
  label: string
): string {
  const scriptPath = path.join(tempDir, scriptName);
  fs.writeFileSync(scriptPath, sqlContent, "utf8");
  const invocation = buildSafePsqlInvocation(target, scriptPath, env, psqlBin);
  const result = execPsql(invocation, label);

  if (result.error) {
    throw new Error(
      `${label} failed executing "${invocation.bin}": ${scrubCredentialUrls(result.error.message, secrets)}`
    );
  }

  if (result.status !== 0) {
    const detail = scrubCredentialUrls(`${result.stdout}\n${result.stderr}`.trim(), secrets);
    throw new Error(
      `${label} failed with exit code ${result.status ?? "unknown"} as role "${target.username}":\n${detail}`
    );
  }

  return result.stdout;
}

async function cloneCleanVerifyDatabase(
  execPsql: PsqlCapturedExecutor,
  config: MigrationDeployConfig,
  tempDir: string,
  env: SqlEnv,
  psqlBin: string | undefined,
  secrets: string[],
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  const baseDbLit = quoteSqlLiteral(config.baseDatabaseName);
  const baseDbIdent = quoteSqlIdent(config.baseDatabaseName);
  const verifyDbIdent = quoteSqlIdent(config.verifyDatabaseName);

  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const activeCountOut = runPsqlSqlOrThrow(
      execPsql,
      config.bootstrapAdminTarget,
      tempDir,
      "check_active_sessions.sql",
      `\\set QUIET on\n\\pset tuples_only on\n\\pset format unaligned\nSELECT '__ACTIVE__:' || COUNT(*) FROM pg_stat_activity WHERE datname = ${baseDbLit} AND pid <> pg_backend_pid();\n`,
      env,
      psqlBin,
      secrets,
      "Check idle connections on base database before clone"
    );
    const extracted = extractPrefixedLine(activeCountOut, "__ACTIVE__:");
    const activeCount = extracted !== null ? Number.parseInt(extracted, 10) : Number.NaN;
    if (activeCount === 0) {
      break;
    }
    if (attempt === 10) {
      throw new Error(
        `Timed out waiting for active connections on "${config.baseDatabaseName}" to close before cloning.`
      );
    }
    await sleep(250);
  }

  runPsqlSqlOrThrow(
    execPsql,
    config.bootstrapAdminTarget,
    tempDir,
    "create_verify_db.sql",
    `DROP DATABASE IF EXISTS ${verifyDbIdent} WITH (FORCE);\nCREATE DATABASE ${verifyDbIdent} WITH TEMPLATE ${baseDbIdent};\n`,
    env,
    psqlBin,
    secrets,
    "Clone disposable migration verification database"
  );
}

/**
 * Executes end-to-end live verification proving Prisma runs forward migrations strictly as
 * non-superuser `migration_owner` via DIRECT_URL without touching committed migrations or base DB ledger.
 */
export async function runMigrationOwnerDeploymentVerification(
  options: RunMigrationVerifyOptions = {}
): Promise<MigrationDeployOutcome> {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? path.resolve(__dirname, "../..");
  const execPrisma = options.execPrisma ?? defaultPrismaExecutor;
  const execPsql = options.execPsql ?? defaultPsqlCapturedExecutor;
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? ((line: string) => console.log(line));

  const config = validateMigrationDeployConfig(env);
  const secrets = [config.bootstrapTarget.password ?? "", config.migrationTarget.password ?? ""];
  const staged = stageTempPrismaWorkspace(repoRoot);
  const expectedBaselineCount = staged.committedMigrations.length;
  let verifyDbCreated = false;
  let primaryError: Error | null = null;

  try {
    // 1. Prove migration_owner authenticates and reads _prisma_migrations directly on base DB
    const baseStatusRes = runPrismaOrThrow(
      execPrisma,
      ["migrate", "status"],
      config.migrationUrl,
      repoRoot,
      env,
      options.prismaBin,
      secrets,
      "Base DB prisma migrate status as migration_owner"
    );
    if (!stripAnsi(baseStatusRes.stdout).includes(config.baseDatabaseName)) {
      throw new Error(
        `Prisma migrate status output did not confirm target database "${config.baseDatabaseName}".`
      );
    }
    log(
      `[test:sql:migrations] Verified 'prisma migrate status' directly on "${config.baseDatabaseName}" as role "migration_owner" (DATABASE_URL pointed at unreachable sentinel).`
    );

    // 2. Confirm clean baseline migration ledger count on base DB
    const baseCountRaw = runPsqlSqlOrThrow(
      execPsql,
      config.bootstrapTarget,
      staged.tempDir,
      "check_base_ledger.sql",
      `\\set QUIET on\n\\pset tuples_only on\n\\pset format unaligned\nSELECT '__BASE_COUNT__:' || COUNT(*) FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;\n`,
      env,
      options.psqlBin,
      secrets,
      "Inspect baseline _prisma_migrations ledger count"
    );
    const baseCountStr = extractPrefixedLine(baseCountRaw, "__BASE_COUNT__:");
    const baseLedgerCount =
      baseCountStr !== null ? Number.parseInt(baseCountStr, 10) : Number.NaN;
    if (baseLedgerCount !== expectedBaselineCount) {
      throw new Error(
        `Expected ${expectedBaselineCount} applied baseline migrations on "${config.baseDatabaseName}", found ${baseCountStr ?? "unknown"}.`
      );
    }

    // 3. Create isolated verification clone and unrelated restricted schema for denial tests
    await cloneCleanVerifyDatabase(
      execPsql,
      config,
      staged.tempDir,
      env,
      options.psqlBin,
      secrets,
      sleep
    );
    verifyDbCreated = true;

    runPsqlSqlOrThrow(
      execPsql,
      config.verifyBootstrapTarget,
      staged.tempDir,
      "prepare_verify_db.sql",
      `CREATE SCHEMA _ci_unrelated_admin_schema AUTHORIZATION postgres;
CREATE TABLE _ci_unrelated_admin_schema.protected_records (id INT PRIMARY KEY, note TEXT NOT NULL);
INSERT INTO _ci_unrelated_admin_schema.protected_records (id, note) VALUES (1, 'restricted');
REVOKE ALL ON SCHEMA _ci_unrelated_admin_schema FROM PUBLIC;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = '_prisma_migrations' AND tableowner = 'migration_owner') THEN
    RAISE EXCEPTION 'Clone missing migration_owner ownership on _prisma_migrations';
  END IF;
  IF NOT has_schema_privilege('migration_owner', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'Clone missing migration_owner CREATE privilege on schema public';
  END IF;
END;
$$;
`,
      env,
      options.psqlBin,
      secrets,
      "Prepare unrelated schema & verify ownership in disposable clone DB"
    );

    // 4. Execute real forward Prisma migration deploy + status strictly as migration_owner
    const deployRes = runPrismaOrThrow(
      execPrisma,
      ["migrate", "deploy", "--schema", staged.tempSchemaPath],
      config.verifyMigrationUrl,
      repoRoot,
      env,
      options.prismaBin,
      secrets,
      "Forward prisma migrate deploy as migration_owner"
    );
    const cleanDeployStdout = stripAnsi(deployRes.stdout);
    if (
      !cleanDeployStdout.includes(config.verifyDatabaseName) ||
      !cleanDeployStdout.includes(FORWARD_PROBE_MIGRATION_NAME)
    ) {
      throw new Error(
        `Prisma forward deploy did not report applying "${FORWARD_PROBE_MIGRATION_NAME}" against "${config.verifyDatabaseName}".`
      );
    }

    runPrismaOrThrow(
      execPrisma,
      ["migrate", "status", "--schema", staged.tempSchemaPath],
      config.verifyMigrationUrl,
      repoRoot,
      env,
      options.prismaBin,
      secrets,
      "Post-deploy prisma migrate status as migration_owner"
    );

    // 5. Inspect _prisma_migrations ledger and server-side recorded identity in verify DB
    const proofRaw = runPsqlSqlOrThrow(
      execPsql,
      config.verifyBootstrapTarget,
      staged.tempDir,
      "verify_forward_proof.sql",
      `\\set QUIET on
\\pset tuples_only on
\\pset format unaligned
DO $$
DECLARE
  v_total INT;
  v_rec RECORD;
BEGIN
  SELECT COUNT(*) INTO v_total FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
  IF v_total <> ${expectedBaselineCount + 1} THEN
    RAISE EXCEPTION 'Expected ${expectedBaselineCount + 1} applied migrations in verify DB, found %', v_total;
  END IF;
  SELECT migration_name, checksum, applied_steps_count, finished_at
  INTO v_rec
  FROM public._prisma_migrations
  WHERE migration_name = ${quoteSqlLiteral(FORWARD_PROBE_MIGRATION_NAME)}
    AND finished_at IS NOT NULL
    AND rolled_back_at IS NULL;
  IF NOT FOUND OR length(v_rec.checksum) <> 64 OR v_rec.applied_steps_count < 1 THEN
    RAISE EXCEPTION 'Forward migration ledger row missing or incomplete for %', ${quoteSqlLiteral(FORWARD_PROBE_MIGRATION_NAME)};
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = '_ci_migration_owner_forward_probe' AND tableowner = 'migration_owner') THEN
    RAISE EXCEPTION 'Forward probe table not owned by migration_owner';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = '_prisma_migrations' AND tableowner <> 'migration_owner') THEN
    RAISE EXCEPTION '_prisma_migrations ownership drifted away from migration_owner';
  END IF;
END;
$$;
SELECT '__PROOF__:' || applied_by_user || '|' || session_identity || '|' || verified_note || '|' || label
FROM public._ci_migration_owner_forward_probe
LIMIT 1;
`,
      env,
      options.psqlBin,
      secrets,
      "Verify forward migration ledger entry and recorded identity"
    );

    const proofOut = extractPrefixedLine(proofRaw, "__PROOF__:");
    if (proofOut !== "migration_owner|migration_owner|forward-ddl-ok|applied_via_prisma_migrate_deploy") {
      throw new Error(`Unexpected forward probe proof row output: "${proofOut ?? proofRaw.trim()}".`);
    }

    log(
      `[test:sql:migrations] PASSED: Prisma migrate deploy applied "${FORWARD_PROBE_MIGRATION_NAME}" strictly as non-superuser "${proofOut.split("|")[0]}" against isolated "${config.verifyDatabaseName}" (ledger=${expectedBaselineCount + 1}, 8 privilege denials verified).`
    );

    return {
      ok: true,
      baseDatabaseName: config.baseDatabaseName,
      verifyDatabaseName: config.verifyDatabaseName,
      committedMigrationCount: expectedBaselineCount,
      forwardMigrationName: FORWARD_PROBE_MIGRATION_NAME,
      appliedSessionUser: "migration_owner",
    };
  } catch (err) {
    primaryError = err instanceof Error ? err : new Error(String(err));
    throw primaryError;
  } finally {
    let cleanupError: Error | null = null;
    try {
      if (verifyDbCreated) {
        runPsqlSqlOrThrow(
          execPsql,
          config.bootstrapAdminTarget,
          staged.tempDir,
          "drop_verify_db.sql",
          `DROP DATABASE IF EXISTS ${quoteSqlIdent(config.verifyDatabaseName)} WITH (FORCE);\n`,
          env,
          options.psqlBin,
          secrets,
          "Drop disposable migration verification database"
        );
      }

      const parityRaw = runPsqlSqlOrThrow(
        execPsql,
        config.bootstrapTarget,
        staged.tempDir,
        "verify_base_clean.sql",
        `\\set QUIET on
\\pset tuples_only on
\\pset format unaligned
DO $$
DECLARE
  v_count INT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
  IF v_count <> ${expectedBaselineCount} THEN
    RAISE EXCEPTION 'Base database ledger contamination detected: expected ${expectedBaselineCount}, got %', v_count;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = '_ci_migration_owner_forward_probe') THEN
    RAISE EXCEPTION 'Base database contamination detected: _ci_migration_owner_forward_probe exists';
  END IF;
END;
$$;
SELECT '__FINAL_COUNT__:' || COUNT(*) FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
`,
        env,
        options.psqlBin,
        secrets,
        "Verify base database remains uncontaminated"
      );

      const finalCount = extractPrefixedLine(parityRaw, "__FINAL_COUNT__:") ?? parityRaw.trim();
      log(
        `[test:sql:migrations] Verified clean base database "${config.baseDatabaseName}" retains strictly ${finalCount} committed migrations after cleanup.`
      );
    } catch (err) {
      cleanupError = err instanceof Error ? err : new Error(String(err));
      if (primaryError) {
        log(
          `[test:sql:migrations] Cleanup warning after primary failure: ${cleanupError.message}`
        );
      }
    } finally {
      fs.rmSync(staged.tempDir, { recursive: true, force: true });
    }

    if (!primaryError && cleanupError) {
      throw cleanupError;
    }
  }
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
  return base === "verify_migration_deploy.ts" || base === "verify_migration_deploy.js";
}

if (isCliEntrypoint()) {
  runMigrationOwnerDeploymentVerification()
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`\n[test:sql:migrations] Verification aborted: ${message}`);
      process.exit(1);
    });
}
