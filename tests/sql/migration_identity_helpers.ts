export type MigrationVerifyPhase = "bootstrap" | "verify";

export const STAGE1_BOOTSTRAP_MIGRATIONS = [
  "20261114000001_phase1_core_foundation",
  "20261114000002_phase2_taxonomy_destinations",
  "20261114000003_phase3_verification_audit",
  "20261201000004_phase4_role_privacy_hardening",
  "20261201000005_phase5_role_login_separation",
] as const;

export const STAGE2_OWNERSHIP_MIGRATION =
  "20261202000006_phase6_migration_ownership_hardening" as const;

export const FORWARD_PROBE_MIGRATION_NAME =
  "20991231000007_ci_verify_migration_owner_forward" as const;

export const FORBIDDEN_SUPERUSER_MIGRATION_NAME =
  "20991231000008_ci_forbidden_superuser_op" as const;

export interface ClassifiedMigrations {
  bootstrapMigrations: readonly string[];
  ownershipMigration: string;
  stage2AllMigrations: readonly string[];
  postBootstrapMigrations: readonly string[];
}

export interface ServerMigrationIdentityRecord {
  currentUser: string;
  sessionUser: string;
  rolsuper: boolean;
  rolcreatedb: boolean;
  rolcreaterole: boolean;
  rolinherit: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
  hasProhibitedMembership: boolean;
}

/**
 * Parses `--phase=bootstrap|verify` CLI argument cleanly and fails closed on invalid flags.
 */
export function parseMigrationVerifyPhase(argv: string[]): MigrationVerifyPhase {
  let phase: MigrationVerifyPhase = "verify";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      continue;
    }

    if (arg.startsWith("--phase=")) {
      const value = arg.slice("--phase=".length);
      if (value === "bootstrap" || value === "verify") {
        phase = value;
        continue;
      }
      throw new Error(
        `Invalid --phase value "${value}". Expected one of: bootstrap, verify.`
      );
    }

    if (arg === "--phase") {
      const next = argv[i + 1];
      if (next === "bootstrap" || next === "verify") {
        phase = next;
        i += 1;
        continue;
      }
      throw new Error(
        `Invalid --phase value "${next ?? ""}". Expected one of: bootstrap, verify.`
      );
    }

    throw new Error(
      `Unsupported CLI flag "${arg}". Supported flags: --phase=bootstrap|verify.`
    );
  }

  return phase;
}

/**
 * Separates immutable bootstrap/ownership migrations from all subsequent committed migrations.
 * Rejects missing prerequisite migrations or backdated migrations sorting <= Phase 6.
 */
export function classifyCommittedMigrations(
  committedMigrations: readonly string[]
): ClassifiedMigrations {
  const sorted = [...committedMigrations].sort();
  const committedSet = new Set(sorted);

  for (const required of STAGE1_BOOTSTRAP_MIGRATIONS) {
    if (!committedSet.has(required)) {
      throw new Error(
        `Missing immutable Stage 1 bootstrap migration "${required}" in prisma/migrations.`
      );
    }
  }

  if (!committedSet.has(STAGE2_OWNERSHIP_MIGRATION)) {
    throw new Error(
      `Missing immutable Stage 2 ownership migration "${STAGE2_OWNERSHIP_MIGRATION}" in prisma/migrations.`
    );
  }

  const bootstrapAllowlist = new Set<string>([
    ...STAGE1_BOOTSTRAP_MIGRATIONS,
    STAGE2_OWNERSHIP_MIGRATION,
  ]);
  const postBootstrapMigrations: string[] = [];

  for (const migrationName of sorted) {
    if (bootstrapAllowlist.has(migrationName)) {
      continue;
    }
    if (migrationName <= STAGE2_OWNERSHIP_MIGRATION) {
      throw new Error(
        `SECURITY VIOLATION: Migration "${migrationName}" sorts on or before ownership boundary "${STAGE2_OWNERSHIP_MIGRATION}" and is not in the immutable bootstrap manifest.`
      );
    }
    postBootstrapMigrations.push(migrationName);
  }

  return {
    bootstrapMigrations: STAGE1_BOOTSTRAP_MIGRATIONS,
    ownershipMigration: STAGE2_OWNERSHIP_MIGRATION,
    stage2AllMigrations: [...STAGE1_BOOTSTRAP_MIGRATIONS, STAGE2_OWNERSHIP_MIGRATION],
    postBootstrapMigrations,
  };
}

function parsePgBool(raw: string, fieldName: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "t" || normalized === "true") {
    return true;
  }
  if (normalized === "f" || normalized === "false") {
    return false;
  }
  throw new Error(`Invalid PostgreSQL boolean value "${raw}" for ${fieldName}.`);
}

/**
 * Parses a `__SERVER_IDENTITY__:` line returned by `buildServerIdentityQuerySql()`.
 */
export function parseServerIdentityRecord(payload: string): ServerMigrationIdentityRecord {
  const parts = payload.trim().split("|");
  if (parts.length !== 9) {
    throw new Error(
      `Malformed server-side PostgreSQL identity payload: expected 9 fields, received ${parts.length}.`
    );
  }

  return {
    currentUser: parts[0],
    sessionUser: parts[1],
    rolsuper: parsePgBool(parts[2], "rolsuper"),
    rolcreatedb: parsePgBool(parts[3], "rolcreatedb"),
    rolcreaterole: parsePgBool(parts[4], "rolcreaterole"),
    rolinherit: parsePgBool(parts[5], "rolinherit"),
    rolreplication: parsePgBool(parts[6], "rolreplication"),
    rolbypassrls: parsePgBool(parts[7], "rolbypassrls"),
    hasProhibitedMembership: parsePgBool(parts[8], "hasProhibitedMembership"),
  };
}

/**
 * Enforces server-verified non-superuser `migration_owner` session attributes fail-closed.
 */
export function assertServerMigrationIdentity(record: ServerMigrationIdentityRecord): void {
  if (record.rolsuper) {
    throw new Error(
      `SECURITY VIOLATION: Rejecting PostgreSQL superuser identity "${record.currentUser}" (rolsuper=true) for post-bootstrap migration execution.`
    );
  }

  if (record.currentUser !== "migration_owner" || record.sessionUser !== "migration_owner") {
    throw new Error(
      `SECURITY VIOLATION: Expected authenticated PostgreSQL identity "migration_owner", got current_user="${record.currentUser}", session_user="${record.sessionUser}".`
    );
  }

  if (
    record.rolcreatedb ||
    record.rolcreaterole ||
    record.rolinherit ||
    record.rolreplication ||
    record.rolbypassrls
  ) {
    throw new Error(
      `SECURITY VIOLATION: migration_owner holds disallowed role flags (createdb=${record.rolcreatedb}, createrole=${record.rolcreaterole}, inherit=${record.rolinherit}, replication=${record.rolreplication}, bypassrls=${record.rolbypassrls}).`
    );
  }

  if (record.hasProhibitedMembership) {
    throw new Error(
      "SECURITY VIOLATION: migration_owner unexpectedly holds prohibited runtime or database-owner role membership."
    );
  }
}

export function buildServerIdentityQuerySql(): string {
  return `\\set QUIET on
\\pset tuples_only on
\\pset format unaligned
SELECT
  '__SERVER_IDENTITY__:' ||
  current_user || '|' ||
  session_user || '|' ||
  r.rolsuper::text || '|' ||
  r.rolcreatedb::text || '|' ||
  r.rolcreaterole::text || '|' ||
  r.rolinherit::text || '|' ||
  r.rolreplication::text || '|' ||
  r.rolbypassrls::text || '|' ||
  (
    pg_has_role(current_user, 'pg_database_owner', 'USAGE')
    OR pg_has_role(current_user, 'app_user', 'USAGE')
    OR pg_has_role(current_user, 'auth_service_role', 'USAGE')
    OR pg_has_role(current_user, 'admin_service_role', 'USAGE')
    OR pg_has_role(current_user, 'audit_maintenance_role', 'USAGE')
    OR pg_has_role(current_user, 'app_user_login', 'USAGE')
    OR pg_has_role(current_user, 'auth_service_login', 'USAGE')
    OR pg_has_role(current_user, 'admin_service_login', 'USAGE')
    OR pg_has_role(current_user, 'audit_maintenance_login', 'USAGE')
  )::text
FROM pg_catalog.pg_roles r
WHERE r.rolname = current_user;
`;
}

export function buildPostDeployOwnershipCheckSql(): string {
  return `\\set QUIET on
\\pset tuples_only on
\\pset format unaligned
DO $$
DECLARE
  v_rel RECORD;
  v_fn RECORD;
BEGIN
  FOR v_rel IN
    SELECT c.relname, c.relkind::text AS relkind, pg_catalog.pg_get_userbyid(c.relowner) AS owner_name
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      AND NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_class'::regclass
          AND d.objid = c.oid
          AND d.deptype = 'e'
      )
      AND pg_catalog.pg_get_userbyid(c.relowner) <> 'migration_owner'
  LOOP
    RAISE EXCEPTION 'OWNERSHIP DRIFT VIOLATION: Relation public.% (kind=%) is owned by "%" instead of "migration_owner".',
      v_rel.relname, v_rel.relkind, v_rel.owner_name;
  END LOOP;

  FOR v_fn IN
    SELECT p.proname, pg_catalog.pg_get_userbyid(p.proowner) AS owner_name
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_proc'::regclass
          AND d.objid = p.oid
          AND d.deptype = 'e'
      )
      AND pg_catalog.pg_get_userbyid(p.proowner) <> 'migration_owner'
  LOOP
    RAISE EXCEPTION 'OWNERSHIP DRIFT VIOLATION: Function public.%() is owned by "%" instead of "migration_owner".',
      v_fn.proname, v_fn.owner_name;
  END LOOP;
END;
$$;
`;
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

export function buildForbiddenSuperuserMigrationSql(): string {
  return `-- Ephemeral CI-only negative test migration proving post-bootstrap Prisma deploy
-- fails closed when attempting a superuser/CREATEROLE operation as migration_owner.
CREATE ROLE _ci_forbidden_role_from_deploy;
`;
}
