import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDisallowedDirectMigrationUrl } from "../../src/config/postgres-url";
import { assertTestDatabaseSafety, normalizeHost } from "../helpers/db-safety.helper";
import {
  buildSafePsqlInvocation,
  copyAllowlistedEnv,
  parseAndValidateTestTarget,
  type PsqlTarget,
  type SafePsqlInvocation,
  type SqlEnv,
} from "./run_verification";
import {
  assertServerMigrationIdentity,
  buildForbiddenSuperuserMigrationSql,
  buildForwardProbeMigrationSql,
  buildPostDeployOwnershipCheckSql,
  buildServerIdentityQuerySql,
  classifyCommittedMigrations,
  FORBIDDEN_SUPERUSER_MIGRATION_NAME,
  FORWARD_PROBE_MIGRATION_NAME,
  parseMigrationVerifyPhase,
  parseServerIdentityRecord,
  STAGE1_BOOTSTRAP_MIGRATIONS,
  STAGE2_OWNERSHIP_MIGRATION,
  type MigrationVerifyPhase,
  type ServerMigrationIdentityRecord,
} from "./migration_identity_helpers";

export {
  assertServerMigrationIdentity,
  buildForbiddenSuperuserMigrationSql,
  buildForwardProbeMigrationSql,
  buildPostDeployOwnershipCheckSql,
  buildServerIdentityQuerySql,
  classifyCommittedMigrations,
  FORBIDDEN_SUPERUSER_MIGRATION_NAME,
  FORWARD_PROBE_MIGRATION_NAME,
  parseMigrationVerifyPhase,
  parseServerIdentityRecord,
  STAGE1_BOOTSTRAP_MIGRATIONS,
  STAGE2_OWNERSHIP_MIGRATION,
};
export type { MigrationVerifyPhase, ServerMigrationIdentityRecord };

export const UNREACHABLE_DATABASE_SENTINEL =
  "postgresql://no_fallback:unused@127.0.0.1:59999/no_fallback_test";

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

export interface BootstrapDeployConfig {
  bootstrapUrl: string;
  bootstrapTarget: PsqlTarget;
  baseDatabaseName: string;
}

export interface MigrationDeployConfig {
  bootstrapUrl: string;
  bootstrapAdminUrl: string;
  verifyBootstrapUrl: string;
  migrationUrl: string;
  verifyMigrationUrl: string;
  appNegativeUrl?: string;
  verifyAppUrl?: string;
  bootstrapTarget: PsqlTarget;
  bootstrapAdminTarget: PsqlTarget;
  verifyBootstrapTarget: PsqlTarget;
  migrationTarget: PsqlTarget;
  verifyMigrationTarget: PsqlTarget;
  appNegativeTarget?: PsqlTarget;
  verifyAppTarget?: PsqlTarget;
  baseDatabaseName: string;
  verifyDatabaseName: string;
}

export interface StagedPrismaWorkspace {
  tempDir: string;
  tempSchemaPath: string;
  tempMigrationsDir: string;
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

export interface BootstrapDeployOutcome {
  ok: boolean;
  phase: "bootstrap";
  baseDatabaseName: string;
  stage1AppliedCount: number;
  stage2AppliedCount: number;
}

export interface MigrationDeployOutcome {
  ok: boolean;
  phase?: "verify";
  baseDatabaseName: string;
  verifyDatabaseName: string;
  committedMigrationCount: number;
  postBootstrapMigrationCount: number;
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

function assertCommonEnvSafety(env: SqlEnv, purpose: string): void {
  if (env.NODE_ENV === "production") {
    throw new Error(`Refusing ${purpose} while NODE_ENV=production.`);
  }

  if (env.ALLOW_DESTRUCTIVE_DB_TESTS !== "true") {
    throw new Error(
      `ALLOW_DESTRUCTIVE_DB_TESTS=true is required to run ${purpose}.`
    );
  }
}

function assertSameDbInstance(
  candidate: PsqlTarget,
  baseline: PsqlTarget,
  candidateEnvVar: string
): void {
  if (
    normalizeHost(candidate.host) !== normalizeHost(baseline.host) ||
    candidate.port !== baseline.port ||
    candidate.database !== baseline.database
  ) {
    throw new Error(
      `${candidateEnvVar} (${normalizeHost(candidate.host)}:${candidate.port}/${candidate.database}) must target the exact same database instance as TEST_DATABASE_URL (${normalizeHost(baseline.host)}:${baseline.port}/${baseline.database}).`
    );
  }
}

/**
 * Validates configuration for bootstrap Stage 1 & Stage 2 execution (before migration_owner passwords exist).
 */
export function validateBootstrapConfig(env: SqlEnv = process.env): BootstrapDeployConfig {
  assertCommonEnvSafety(env, "bootstrap Prisma migration staging");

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

  const bootstrapUrl = env.TEST_DATABASE_URL!.trim();
  if (isDisallowedDirectMigrationUrl(new URL(bootstrapUrl))) {
    throw new Error(
      "TEST_DATABASE_URL must point to an unpooled direct PostgreSQL endpoint (PgBouncer/pooler URLs rejected)."
    );
  }

  return {
    bootstrapUrl,
    bootstrapTarget,
    baseDatabaseName: bootstrapTarget.database,
  };
}

/**
 * Validates all environment targets fail-closed before launching Prisma or PostgreSQL clients.
 */
export function validateMigrationDeployConfig(
  env: SqlEnv = process.env
): MigrationDeployConfig {
  assertCommonEnvSafety(env, "migration-owner Prisma verification");

  const bootstrapCfg = validateBootstrapConfig(env);
  const bootstrapTarget = bootstrapCfg.bootstrapTarget;
  const bootstrapUrl = bootstrapCfg.bootstrapUrl;

  const rawMigrationUrl = env.TEST_MIGRATION_DATABASE_URL?.trim();
  const migrationTarget = parseAndValidateTestTarget(
    "TEST_MIGRATION_DATABASE_URL",
    rawMigrationUrl,
    env,
    "migration_owner"
  );

  if (isDisallowedDirectMigrationUrl(new URL(rawMigrationUrl!))) {
    throw new Error(
      "TEST_MIGRATION_DATABASE_URL must point to an unpooled direct PostgreSQL endpoint (PgBouncer/pooler URLs rejected)."
    );
  }

  assertSameDbInstance(migrationTarget, bootstrapTarget, "TEST_MIGRATION_DATABASE_URL");

  const requireAppNegative =
    env.GITHUB_ACTIONS === "true" ||
    env.REQUIRE_RUNTIME_NEGATIVE_MIGRATION_TEST === "true";
  const rawAppUrl = env.TEST_APP_DATABASE_URL?.trim();
  let appNegativeTarget: PsqlTarget | undefined;
  if (rawAppUrl || requireAppNegative) {
    appNegativeTarget = parseAndValidateTestTarget(
      "TEST_APP_DATABASE_URL",
      rawAppUrl,
      env,
      "app_user_login"
    );
    assertSameDbInstance(appNegativeTarget, bootstrapTarget, "TEST_APP_DATABASE_URL");
  }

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
  const verifyAppUrl = rawAppUrl ? withReplacedDatabase(rawAppUrl, verifyDatabaseName) : undefined;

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
  const verifyAppTarget = verifyAppUrl
    ? parseAndValidateTestTarget("TEST_APP_DATABASE_URL", verifyAppUrl, env, "app_user_login")
    : undefined;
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
    appNegativeUrl: rawAppUrl,
    verifyAppUrl,
    bootstrapTarget,
    bootstrapAdminTarget,
    verifyBootstrapTarget,
    migrationTarget,
    verifyMigrationTarget,
    appNegativeTarget,
    verifyAppTarget,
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

/**
 * Lists repository migrations containing a `migration.sql` file, sorted chronologically.
 */
export function listCommittedMigrations(repoRoot: string): string[] {
  const sourceMigrationsDir = path.join(repoRoot, "prisma", "migrations");
  if (!fs.existsSync(sourceMigrationsDir)) {
    throw new Error(`Missing prisma migrations directory under "${repoRoot}".`);
  }

  return fs
    .readdirSync(sourceMigrationsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        /^\d+_/.test(entry.name) &&
        fs.existsSync(path.join(sourceMigrationsDir, entry.name, "migration.sql"))
    )
    .map((entry) => entry.name)
    .sort();
}

/**
 * Stages a temporary copy of prisma/schema.prisma and an explicit list of migration directories
 * in os.tmpdir(), optionally adding ephemeral CI probe migrations without touching the repo.
 */
export function stageTempMigrationsSubset(
  repoRoot: string,
  migrationDirs: readonly string[],
  tempPrefix: string,
  extraMigrations: Array<{ name: string; sql: string }> = []
): StagedPrismaWorkspace {
  const sourceSchema = path.join(repoRoot, "prisma", "schema.prisma");
  const sourceMigrationsDir = path.join(repoRoot, "prisma", "migrations");

  if (!fs.existsSync(sourceSchema) || !fs.existsSync(sourceMigrationsDir)) {
    throw new Error(`Missing prisma schema or migrations directory under "${repoRoot}".`);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), tempPrefix));
  const tempSchemaPath = path.join(tempDir, "schema.prisma");
  const tempMigrationsDir = path.join(tempDir, "migrations");

  try {
    fs.copyFileSync(sourceSchema, tempSchemaPath);
    fs.mkdirSync(tempMigrationsDir, { recursive: true });

    const lockFile = path.join(sourceMigrationsDir, "migration_lock.toml");
    if (fs.existsSync(lockFile)) {
      fs.copyFileSync(lockFile, path.join(tempMigrationsDir, "migration_lock.toml"));
    }

    for (const dirName of migrationDirs) {
      fs.cpSync(
        path.join(sourceMigrationsDir, dirName),
        path.join(tempMigrationsDir, dirName),
        { recursive: true }
      );
    }

    for (const extra of extraMigrations) {
      const extraDir = path.join(tempMigrationsDir, extra.name);
      fs.mkdirSync(extraDir, { recursive: true });
      fs.writeFileSync(path.join(extraDir, "migration.sql"), extra.sql, "utf8");
    }

    return {
      tempDir,
      tempSchemaPath,
      tempMigrationsDir,
      committedMigrations: [...migrationDirs],
    };
  } catch (err) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Stages a temporary copy of all committed migrations alongside one forward CI probe migration.
 */
export function stageTempPrismaWorkspace(repoRoot: string): StagedPrismaWorkspace {
  const committed = listCommittedMigrations(repoRoot);
  classifyCommittedMigrations(committed);
  return stageTempMigrationsSubset(repoRoot, committed, "travelroad-mig-verify-", [
    { name: FORWARD_PROBE_MIGRATION_NAME, sql: buildForwardProbeMigrationSql() },
  ]);
}

function runPrismaRaw(
  execPrisma: PrismaExecutor,
  prismaArgs: string[],
  directUrl: string,
  repoRoot: string,
  env: SqlEnv,
  prismaBin: string | undefined,
  label: string
): PrismaExecutionResult {
  const invocation = buildSafePrismaInvocation(prismaArgs, directUrl, repoRoot, env, prismaBin);
  return execPrisma(invocation, repoRoot, label);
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
  const result = runPrismaRaw(execPrisma, prismaArgs, directUrl, repoRoot, env, prismaBin, label);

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

function inspectServerIdentity(
  execPsql: PsqlCapturedExecutor,
  target: PsqlTarget,
  tempDir: string,
  scriptName: string,
  env: SqlEnv,
  psqlBin: string | undefined,
  secrets: string[],
  label: string
): ServerMigrationIdentityRecord {
  const raw = runPsqlSqlOrThrow(
    execPsql,
    target,
    tempDir,
    scriptName,
    buildServerIdentityQuerySql(),
    env,
    psqlBin,
    secrets,
    label
  );
  const payload = extractPrefixedLine(raw, "__SERVER_IDENTITY__:");
  if (payload === null) {
    throw new Error(`${label} did not emit a __SERVER_IDENTITY__ record.`);
  }
  return parseServerIdentityRecord(payload);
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
 * Applies strictly Stage 1 (000001-000005) and Stage 2 (000006) immutable migrations via postgres
 * so post-bootstrap committed migrations (000007+) can never execute under bootstrap superuser.
 */
export async function runBootstrapMigrationSequence(
  options: RunMigrationVerifyOptions = {}
): Promise<BootstrapDeployOutcome> {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? path.resolve(__dirname, "../..");
  const execPrisma = options.execPrisma ?? defaultPrismaExecutor;
  const execPsql = options.execPsql ?? defaultPsqlCapturedExecutor;
  const log = options.log ?? ((line: string) => console.log(line));

  const config = validateBootstrapConfig(env);
  const secrets = [config.bootstrapTarget.password ?? ""];
  const committed = listCommittedMigrations(repoRoot);
  const classified = classifyCommittedMigrations(committed);

  const stage1 = stageTempMigrationsSubset(
    repoRoot,
    classified.bootstrapMigrations,
    "travelroad-bootstrap-s1-"
  );
  let stage2: StagedPrismaWorkspace | null = null;

  try {
    const preRaw = runPsqlSqlOrThrow(
      execPsql,
      config.bootstrapTarget,
      stage1.tempDir,
      "check_empty_db.sql",
      `\\set QUIET on
\\pset tuples_only on
\\pset format unaligned
DO $$
DECLARE
  v_count INT := 0;
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    EXECUTE 'SELECT COUNT(*) FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL'
    INTO v_count;
  END IF;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'Bootstrap sequence requires a clean database with 0 applied migrations; found %', v_count;
  END IF;
END;
$$;
SELECT '__PRE_COUNT__:0';
`,
      env,
      options.psqlBin,
      secrets,
      "Verify empty or unbootstrapped database before Stage 1"
    );
    const preStr = extractPrefixedLine(preRaw, "__PRE_COUNT__:");
    const preCount = preStr !== null ? Number.parseInt(preStr, 10) : Number.NaN;
    if (preCount !== 0) {
      throw new Error(
        `Bootstrap sequence requires a clean database with 0 applied migrations; found ${preStr ?? "unknown"}.`
      );
    }

    runPrismaOrThrow(
      execPrisma,
      ["migrate", "deploy", "--schema", stage1.tempSchemaPath],
      config.bootstrapUrl,
      repoRoot,
      env,
      options.prismaBin,
      secrets,
      "Stage 1 bootstrap Prisma migrate deploy (000001-000005)"
    );

    const s1Raw = runPsqlSqlOrThrow(
      execPsql,
      config.bootstrapTarget,
      stage1.tempDir,
      "verify_stage1.sql",
      `\\set QUIET on
\\pset tuples_only on
\\pset format unaligned
DO $$
DECLARE
  v_count INT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
  IF v_count <> ${classified.bootstrapMigrations.length} THEN
    RAISE EXCEPTION 'Stage 1 expected ${classified.bootstrapMigrations.length} migrations, got %', v_count;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'migration_owner' AND rolcanlogin = TRUE AND rolsuper = FALSE) THEN
    RAISE EXCEPTION 'Stage 1 failed to provision migration_owner login identity.';
  END IF;
END;
$$;
SELECT '__S1_COUNT__:' || COUNT(*) FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
`,
      env,
      options.psqlBin,
      secrets,
      "Verify Stage 1 bootstrap ledger and migration_owner creation"
    );
    const s1CountStr = extractPrefixedLine(s1Raw, "__S1_COUNT__:");
    log(
      `[test:sql:migrations] Stage 1 PASSED (${s1CountStr ?? "?"} bootstrap migrations 000001-000005 applied via bootstrap role; migration_owner created).`
    );

    stage2 = stageTempMigrationsSubset(
      repoRoot,
      classified.stage2AllMigrations,
      "travelroad-bootstrap-s2-"
    );

    runPrismaOrThrow(
      execPrisma,
      ["migrate", "deploy", "--schema", stage2.tempSchemaPath],
      config.bootstrapUrl,
      repoRoot,
      env,
      options.prismaBin,
      secrets,
      "Stage 2 ownership Prisma migrate deploy (000006)"
    );

    const s2Raw = runPsqlSqlOrThrow(
      execPsql,
      config.bootstrapTarget,
      stage2.tempDir,
      "verify_stage2.sql",
      `\\set QUIET on
\\pset tuples_only on
\\pset format unaligned
DO $$
DECLARE
  v_count INT;
BEGIN
  SELECT COUNT(*) INTO v_count FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
  IF v_count <> ${classified.stage2AllMigrations.length} THEN
    RAISE EXCEPTION 'Stage 2 expected ${classified.stage2AllMigrations.length} migrations, got %', v_count;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = '_prisma_migrations' AND tableowner = 'migration_owner') THEN
    RAISE EXCEPTION 'Stage 2 failed to transfer _prisma_migrations ownership to migration_owner.';
  END IF;
END;
$$;
SELECT '__S2_COUNT__:' || COUNT(*) FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
`,
      env,
      options.psqlBin,
      secrets,
      "Verify Stage 2 ownership-hardening ledger and _prisma_migrations owner"
    );
    const s2CountStr = extractPrefixedLine(s2Raw, "__S2_COUNT__:");
    log(
      `[test:sql:migrations] Stage 2 PASSED (${s2CountStr ?? "?"} total migrations through ${STAGE2_OWNERSHIP_MIGRATION} applied via bootstrap; ownership handed to migration_owner; ${classified.postBootstrapMigrations.length} post-bootstrap migration(s) strictly deferred to migration_owner).`
    );

    return {
      ok: true,
      phase: "bootstrap",
      baseDatabaseName: config.baseDatabaseName,
      stage1AppliedCount: classified.bootstrapMigrations.length,
      stage2AppliedCount: classified.stage2AllMigrations.length,
    };
  } finally {
    fs.rmSync(stage1.tempDir, { recursive: true, force: true });
    if (stage2) {
      fs.rmSync(stage2.tempDir, { recursive: true, force: true });
    }
  }
}

function assertExpectedRejection(
  result: PrismaExecutionResult,
  secrets: string[],
  label: string,
  expectedPatterns: RegExp[]
): void {
  if (result.error) {
    throw new Error(
      `${label} failed to execute Prisma CLI: ${scrubCredentialUrls(result.error.message, secrets)}`
    );
  }
  if (result.status === 0) {
    throw new Error(
      `SECURITY FAILURE: ${label} unexpectedly succeeded (exit 0) instead of failing closed!`
    );
  }
  const combined = scrubCredentialUrls(`${result.stdout}\n${result.stderr}`, secrets);
  if (!expectedPatterns.some((pattern) => pattern.test(combined))) {
    throw new Error(
      `${label} failed with unexpected error instead of permission denial:\n${combined.trim()}`
    );
  }
}

/**
 * Executes Stage 3 (real committed post-bootstrap migrations 000007+ strictly as migration_owner)
 * and Stage 4 (server-side identity assertions, superuser/runtime rejection tests, forward migration
 * probe, and forbidden CREATE ROLE rejection) without modifying committed migrations or base DB ledger.
 */
export async function runMigrationOwnerDeploymentVerification(
  options: RunMigrationVerifyOptions = {}
): Promise<MigrationDeployOutcome> {
  const env = options.env ?? process.env;
  const repoRoot = options.repoRoot ?? path.resolve(__dirname, "../..");
  const execPrisma = options.execPrisma ?? defaultPrismaExecutor;
  const execPsql = options.execPsql ?? defaultPsqlCapturedExecutor;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? ((line: string) => console.log(line));

  const config = validateMigrationDeployConfig(env);
  const secrets = [
    config.bootstrapTarget.password ?? "",
    config.migrationTarget.password ?? "",
    config.appNegativeTarget?.password ?? "",
  ];
  const committedAll = listCommittedMigrations(repoRoot);
  const classified = classifyCommittedMigrations(committedAll);
  const expectedStage2Count = classified.stage2AllMigrations.length;
  const expectedTotalCount = committedAll.length;
  const staged = stageTempPrismaWorkspace(repoRoot);
  let verifyDbCreated = false;
  let primaryError: Error | null = null;

  try {
    // 1. Live server-side identity verification over migration_owner's exact DIRECT_URL target
    const migrationServerIdentity = inspectServerIdentity(
      execPsql,
      config.migrationTarget,
      staged.tempDir,
      "check_migration_identity.sql",
      env,
      options.psqlBin,
      secrets,
      "Inspect live PostgreSQL identity on TEST_MIGRATION_DATABASE_URL"
    );
    assertServerMigrationIdentity(migrationServerIdentity);
    log(
      `[test:sql:migrations] Server-side identity verified: current_user="${migrationServerIdentity.currentUser}", session_user="${migrationServerIdentity.sessionUser}", rolsuper=${migrationServerIdentity.rolsuper}.`
    );

    // 2. Verify bootstrap stopped cleanly at Phase 6 (never ran 000007+ as postgres)
    const preStage3Raw = runPsqlSqlOrThrow(
      execPsql,
      config.bootstrapTarget,
      staged.tempDir,
      "check_pre_stage3_ledger.sql",
      `\\set QUIET on
\\pset tuples_only on
\\pset format unaligned
SELECT '__PRE_STAGE3_COUNT__:' || COUNT(*) FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
`,
      env,
      options.psqlBin,
      secrets,
      "Inspect pre-Stage-3 _prisma_migrations count on base DB"
    );
    const preStage3Str = extractPrefixedLine(preStage3Raw, "__PRE_STAGE3_COUNT__:");
    const preStage3Count =
      preStage3Str !== null ? Number.parseInt(preStage3Str, 10) : Number.NaN;
    if (preStage3Count !== expectedStage2Count) {
      throw new Error(
        `Bootstrap boundary violation: expected exactly ${expectedStage2Count} migrations prior to Stage 3, found ${preStage3Str ?? "unknown"} (post-bootstrap migrations must not apply under bootstrap superuser).`
      );
    }

    // 3. Stage 3: Execute real repository prisma migrate deploy + status strictly as migration_owner
    const repoDeployRes = runPrismaOrThrow(
      execPrisma,
      ["migrate", "deploy"],
      config.migrationUrl,
      repoRoot,
      env,
      options.prismaBin,
      secrets,
      "Stage 3 committed repository prisma migrate deploy as migration_owner"
    );
    const cleanRepoDeploy = stripAnsi(repoDeployRes.stdout);
    if (!cleanRepoDeploy.includes(config.baseDatabaseName)) {
      throw new Error(
        `Stage 3 Prisma deploy did not confirm target database "${config.baseDatabaseName}".`
      );
    }
    for (const postMig of classified.postBootstrapMigrations) {
      if (!cleanRepoDeploy.includes(postMig)) {
        throw new Error(
          `Stage 3 Prisma deploy did not apply committed post-bootstrap migration "${postMig}" as migration_owner.`
        );
      }
    }

    runPrismaOrThrow(
      execPrisma,
      ["migrate", "status"],
      config.migrationUrl,
      repoRoot,
      env,
      options.prismaBin,
      secrets,
      "Stage 3 committed repository prisma migrate status as migration_owner"
    );

    // Assert final committed migration count and universal non-extension public ownership
    const postStage3Raw = runPsqlSqlOrThrow(
      execPsql,
      config.bootstrapTarget,
      staged.tempDir,
      "verify_stage3_base.sql",
      `\\set QUIET on
\\pset tuples_only on
\\pset format unaligned
${buildPostDeployOwnershipCheckSql().replace("\\set QUIET on\n\\pset tuples_only on\n\\pset format unaligned\n", "")}
SELECT '__STAGE3_COUNT__:' || COUNT(*) FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;
`,
      env,
      options.psqlBin,
      secrets,
      "Verify Stage 3 migration ledger and non-extension object ownership"
    );
    const stage3CountStr = extractPrefixedLine(postStage3Raw, "__STAGE3_COUNT__:");
    const stage3Count = stage3CountStr !== null ? Number.parseInt(stage3CountStr, 10) : Number.NaN;
    if (stage3Count !== expectedTotalCount) {
      throw new Error(
        `Stage 3 expected ${expectedTotalCount} applied committed migrations on "${config.baseDatabaseName}", found ${stage3CountStr ?? "unknown"}.`
      );
    }
    log(
      `[test:sql:migrations] Stage 3 PASSED: Repository post-bootstrap check/deploy succeeded as "migration_owner" (${expectedTotalCount} total committed migrations, ${classified.postBootstrapMigrations.length} post-bootstrap applied, all non-extension public objects owned by migration_owner).`
    );

    // 4. Stage 4: Negative superuser/runtime identity checks + isolated forward/forbidden probes
    const bootstrapServerIdentity = inspectServerIdentity(
      execPsql,
      config.bootstrapTarget,
      staged.tempDir,
      "check_superuser_rejection.sql",
      env,
      options.psqlBin,
      secrets,
      "Inspect live postgres superuser identity for negative rejection proof"
    );
    let superuserRejected = false;
    try {
      assertServerMigrationIdentity(bootstrapServerIdentity);
    } catch {
      superuserRejected = true;
    }
    if (!superuserRejected) {
      throw new Error(
        "SECURITY FAILURE: Server-side identity guard failed to reject bootstrap superuser."
      );
    }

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

    if (config.verifyAppTarget && config.verifyAppUrl) {
      const appIdentity = inspectServerIdentity(
        execPsql,
        config.verifyAppTarget,
        staged.tempDir,
        "check_runtime_identity.sql",
        env,
        options.psqlBin,
        secrets,
        "Inspect runtime app_user_login identity for negative rejection proof"
      );
      let runtimeRejected = false;
      try {
        assertServerMigrationIdentity(appIdentity);
      } catch {
        runtimeRejected = true;
      }
      if (!runtimeRejected) {
        throw new Error(
          "SECURITY FAILURE: Server-side identity guard failed to reject runtime identity app_user_login."
        );
      }

      const runtimeDeployRes = runPrismaRaw(
        execPrisma,
        ["migrate", "deploy", "--schema", staged.tempSchemaPath],
        config.verifyAppUrl,
        repoRoot,
        env,
        options.prismaBin,
        "Negative runtime app_user_login Prisma migrate deploy attempt"
      );
      assertExpectedRejection(
        runtimeDeployRes,
        secrets,
        "Runtime app_user_login Prisma migrate deploy",
        [/permission denied/i, /denied access/i, /42501/, /P3018/, /P1010/]
      );
    }

    const deployRes = runPrismaOrThrow(
      execPrisma,
      ["migrate", "deploy", "--schema", staged.tempSchemaPath],
      config.verifyMigrationUrl,
      repoRoot,
      env,
      options.prismaBin,
      secrets,
      "Stage 4 forward prisma migrate deploy as migration_owner"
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
      "Stage 4 post-deploy prisma migrate status as migration_owner"
    );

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
  IF v_total <> ${expectedTotalCount + 1} THEN
    RAISE EXCEPTION 'Expected ${expectedTotalCount + 1} applied migrations in verify DB, found %', v_total;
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
    if (
      proofOut !==
      "migration_owner|migration_owner|forward-ddl-ok|applied_via_prisma_migrate_deploy"
    ) {
      throw new Error(
        `Unexpected forward probe proof row output: "${proofOut ?? proofRaw.trim()}".`
      );
    }

    // Negative Proof D: Stage unguarded CREATE ROLE migration and assert Prisma fails closed
    const forbiddenDir = path.join(staged.tempMigrationsDir, FORBIDDEN_SUPERUSER_MIGRATION_NAME);
    fs.mkdirSync(forbiddenDir, { recursive: true });
    fs.writeFileSync(
      path.join(forbiddenDir, "migration.sql"),
      buildForbiddenSuperuserMigrationSql(),
      "utf8"
    );
    const forbiddenDeployRes = runPrismaRaw(
      execPrisma,
      ["migrate", "deploy", "--schema", staged.tempSchemaPath],
      config.verifyMigrationUrl,
      repoRoot,
      env,
      options.prismaBin,
      "Negative privileged CREATE ROLE migration attempt as migration_owner"
    );
    assertExpectedRejection(
      forbiddenDeployRes,
      secrets,
      "Privileged CREATE ROLE migration via migration_owner",
      [/permission denied/i, /42501/, /P3018/]
    );

    runPsqlSqlOrThrow(
      execPsql,
      config.verifyBootstrapTarget,
      staged.tempDir,
      "verify_forbidden_absent.sql",
      `\\set QUIET on
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '_ci_forbidden_role_from_deploy') THEN
    RAISE EXCEPTION 'SECURITY FAILURE: _ci_forbidden_role_from_deploy exists despite rejected migration!';
  END IF;
END;
$$;
`,
      env,
      options.psqlBin,
      secrets,
      "Verify rejected superuser migration created no role"
    );

    log(
      `[test:sql:migrations] PASSED: Prisma migrate deploy applied "${FORWARD_PROBE_MIGRATION_NAME}" strictly as non-superuser "${proofOut.split("|")[0]}" against isolated "${config.verifyDatabaseName}" (ledger=${expectedTotalCount + 1}, superuser & runtime identity rejections + privileged CREATE ROLE denial verified).`
    );

    return {
      ok: true,
      phase: "verify",
      baseDatabaseName: config.baseDatabaseName,
      verifyDatabaseName: config.verifyDatabaseName,
      committedMigrationCount: expectedTotalCount,
      postBootstrapMigrationCount: classified.postBootstrapMigrations.length,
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
  IF v_count <> ${expectedTotalCount} THEN
    RAISE EXCEPTION 'Base database ledger contamination detected: expected ${expectedTotalCount}, got %', v_count;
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
  const phase = parseMigrationVerifyPhase(process.argv.slice(2));
  const runner =
    phase === "bootstrap"
      ? runBootstrapMigrationSequence()
      : runMigrationOwnerDeploymentVerification();

  runner
    .then(() => {
      process.exit(0);
    })
    .catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`\n[test:sql:migrations] Verification aborted: ${message}`);
      process.exit(1);
    });
}
