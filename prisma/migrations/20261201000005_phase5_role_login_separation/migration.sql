-- ==============================================================================
-- Migration: 20261201000005_phase5_role_login_separation
-- Phase 5: Two-Layer PostgreSQL RBAC (NOLOGIN Groups + LOGIN Identities)
-- Reference: task_02_b1_a_r3_role_provisioning_plan.md
-- ==============================================================================
-- Design Summary:
-- 1. Privilege Group Roles (NOLOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE):
--    - app_user
--    - auth_service_role
--    - admin_service_role
--    - audit_maintenance_role
-- 2. Dedicated Runtime Service Accounts (LOGIN, INHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE):
--    - app_user_login          -> member of app_user (DATABASE_URL)
--    - auth_service_login      -> member of auth_service_role (DATABASE_AUTH_URL)
--    - admin_service_login     -> member of admin_service_role (DATABASE_ADMIN_URL)
--    - audit_maintenance_login -> member of audit_maintenance_role (scheduled telemetry retention)
-- 3. Isolated Migration / Schema Identity (LOGIN, NOSUPERUSER):
--    - migration_owner         -> unpooled DIRECT_URL for Prisma Migrate & db:seed only
--
-- Security Invariants:
-- - Zero hardcoded passwords in migration SQL.
-- - Idempotent across fresh DBs, partial upgrades, and DBA-pre-provisioned managed DBs.
-- - Never silently skips missing roles, unsafe role attributes, or missing memberships.
-- ==============================================================================

-- 1. Provision & Harden NOLOGIN Privilege Group Roles
DO $$
DECLARE
    v_group TEXT;
    v_groups TEXT[] := ARRAY[
        'app_user',
        'auth_service_role',
        'admin_service_role',
        'audit_maintenance_role'
    ];
    v_role_rec RECORD;
BEGIN
    FOREACH v_group IN ARRAY v_groups LOOP
        SELECT
            rolsuper,
            rolinherit,
            rolcreaterole,
            rolcreatedb,
            rolcanlogin,
            rolreplication,
            rolbypassrls
        INTO v_role_rec
        FROM pg_roles
        WHERE rolname = v_group;

        IF NOT FOUND THEN
            BEGIN
                EXECUTE format(
                    'CREATE ROLE %I WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS',
                    v_group
                );
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: Missing required NOLOGIN group role "%" and current migration role "%" lacks CREATEROLE. Pre-provision via DBA/provider before deploying migrations: CREATE ROLE %I WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;',
                        v_group, current_user, v_group;
            END;
        ELSIF v_role_rec.rolsuper
           OR v_role_rec.rolinherit
           OR v_role_rec.rolcreaterole
           OR v_role_rec.rolcreatedb
           OR v_role_rec.rolcanlogin
           OR v_role_rec.rolreplication
           OR v_role_rec.rolbypassrls THEN
            BEGIN
                EXECUTE format(
                    'ALTER ROLE %I WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS',
                    v_group
                );
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: Existing group role "%" has unsafe attributes (login: %, superuser: %, createdb: %, createrole: %, inherit: %, replication: %, bypassrls: %) and current migration role "%" lacks authority to harden it. Remediate via DBA: ALTER ROLE %I WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;',
                        v_group,
                        v_role_rec.rolcanlogin,
                        v_role_rec.rolsuper,
                        v_role_rec.rolcreatedb,
                        v_role_rec.rolcreaterole,
                        v_role_rec.rolinherit,
                        v_role_rec.rolreplication,
                        v_role_rec.rolbypassrls,
                        current_user,
                        v_group;
            END;
        END IF;
    END LOOP;
END;
$$;

-- 2. Provision & Harden Runtime Service LOGIN Accounts + Isolated migration_owner
DO $$
DECLARE
    v_login TEXT;
    v_runtime_logins TEXT[] := ARRAY[
        'app_user_login',
        'auth_service_login',
        'admin_service_login',
        'audit_maintenance_login'
    ];
    v_role_rec RECORD;
BEGIN
    FOREACH v_login IN ARRAY v_runtime_logins LOOP
        SELECT
            rolsuper,
            rolinherit,
            rolcreaterole,
            rolcreatedb,
            rolcanlogin,
            rolreplication,
            rolbypassrls
        INTO v_role_rec
        FROM pg_roles
        WHERE rolname = v_login;

        IF NOT FOUND THEN
            BEGIN
                EXECUTE format(
                    'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS',
                    v_login
                );
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: Missing required LOGIN identity "%" and current migration role "%" lacks CREATEROLE. Pre-provision via DBA/provider (with secret-managed password) before deploying migrations: CREATE ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS;',
                        v_login, current_user, v_login;
            END;
        ELSIF v_role_rec.rolsuper
           OR NOT v_role_rec.rolinherit
           OR v_role_rec.rolcreaterole
           OR v_role_rec.rolcreatedb
           OR NOT v_role_rec.rolcanlogin
           OR v_role_rec.rolreplication
           OR v_role_rec.rolbypassrls THEN
            BEGIN
                EXECUTE format(
                    'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS',
                    v_login
                );
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: Existing runtime LOGIN role "%" violates least-privilege attributes (login: %, superuser: %, createdb: %, createrole: %, inherit: %, replication: %, bypassrls: %) and "%" lacks authority to harden it. Remediate via DBA without altering passwords: ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS;',
                        v_login,
                        v_role_rec.rolcanlogin,
                        v_role_rec.rolsuper,
                        v_role_rec.rolcreatedb,
                        v_role_rec.rolcreaterole,
                        v_role_rec.rolinherit,
                        v_role_rec.rolreplication,
                        v_role_rec.rolbypassrls,
                        current_user,
                        v_login;
            END;
        END IF;
    END LOOP;

    -- Isolated migration_owner role (LOGIN, NOSUPERUSER) for DIRECT_URL migrations & seeding only
    SELECT
        rolsuper,
        rolcanlogin
    INTO v_role_rec
    FROM pg_roles
    WHERE rolname = 'migration_owner';

    IF NOT FOUND THEN
        BEGIN
            CREATE ROLE migration_owner WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS;
        EXCEPTION
            WHEN insufficient_privilege THEN
                RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: Missing dedicated migration identity "migration_owner" and current migration role "%" lacks CREATEROLE. Pre-provision via DBA before deploying migrations.',
                    current_user;
        END;
    ELSE
        IF v_role_rec.rolsuper THEN
            BEGIN
                ALTER ROLE migration_owner WITH NOSUPERUSER;
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: "migration_owner" must not be a PostgreSQL superuser and "%" lacks authority to revoke SUPERUSER.',
                        current_user;
            END;
        END IF;
        IF NOT v_role_rec.rolcanlogin THEN
            BEGIN
                ALTER ROLE migration_owner WITH LOGIN;
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: "migration_owner" must allow LOGIN for DIRECT_URL migrations and "%" lacks authority to grant LOGIN.',
                        current_user;
            END;
        END IF;
    END IF;
END;
$$;

-- 3. Enforce Exact 1:1 Role Memberships & Revoke Any Cross-Role Inheritance
DO $$
DECLARE
    v_pairs TEXT[][] := ARRAY[
        ['app_user', 'app_user_login'],
        ['auth_service_role', 'auth_service_login'],
        ['admin_service_role', 'admin_service_login'],
        ['audit_maintenance_role', 'audit_maintenance_login']
    ];
    v_all_protected_roles TEXT[] := ARRAY[
        'app_user',
        'auth_service_role',
        'admin_service_role',
        'audit_maintenance_role',
        'app_user_login',
        'auth_service_login',
        'admin_service_login',
        'audit_maintenance_login',
        'migration_owner'
    ];
    v_i INT;
    v_group TEXT;
    v_login TEXT;
    v_candidate TEXT;
    v_group_oid OID;
    v_login_oid OID;
    v_cand_oid OID;
    v_is_member BOOLEAN;
    v_has_admin BOOLEAN;
BEGIN
    FOR v_i IN 1 .. array_length(v_pairs, 1) LOOP
        v_group := v_pairs[v_i][1];
        v_login := v_pairs[v_i][2];

        SELECT oid INTO v_group_oid FROM pg_roles WHERE rolname = v_group;
        SELECT oid INTO v_login_oid FROM pg_roles WHERE rolname = v_login;

        SELECT
            EXISTS (
                SELECT 1 FROM pg_auth_members am
                WHERE am.roleid = v_group_oid AND am.member = v_login_oid
            ),
            EXISTS (
                SELECT 1 FROM pg_auth_members am
                WHERE am.roleid = v_group_oid AND am.member = v_login_oid AND am.admin_option = TRUE
            )
        INTO v_is_member, v_has_admin;

        IF v_has_admin THEN
            BEGIN
                EXECUTE format('REVOKE ADMIN OPTION FOR %I FROM %I', v_group, v_login);
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: "%" must not hold ADMIN OPTION on "%" and "%" cannot revoke it.',
                        v_login, v_group, current_user;
            END;
        END IF;

        IF NOT v_is_member THEN
            BEGIN
                EXECUTE format('GRANT %I TO %I', v_group, v_login);
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: Failed to grant privilege group "%" to LOGIN identity "%" (current role: "%"). Pre-provision via DBA: GRANT %I TO %I;',
                        v_group, v_login, current_user, v_group, v_login;
            END;
        END IF;

        -- Remove any prohibited cross-role memberships on v_login
        FOREACH v_candidate IN ARRAY v_all_protected_roles LOOP
            IF v_candidate <> v_group AND v_candidate <> v_login THEN
                SELECT oid INTO v_cand_oid FROM pg_roles WHERE rolname = v_candidate;
                IF EXISTS (
                    SELECT 1 FROM pg_auth_members am
                    WHERE am.roleid = v_cand_oid AND am.member = v_login_oid
                ) THEN
                    BEGIN
                        EXECUTE format('REVOKE %I FROM %I', v_candidate, v_login);
                    EXCEPTION
                        WHEN insufficient_privilege THEN
                            RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: Prohibited cross-role membership ("%" in "%") could not be revoked by "%".',
                                v_login, v_candidate, current_user;
                    END;
                END IF;
            END IF;
        END LOOP;
    END LOOP;

    -- Ensure migration_owner and group roles do not hold unintended runtime memberships
    SELECT oid INTO v_login_oid FROM pg_roles WHERE rolname = 'migration_owner';
    FOREACH v_candidate IN ARRAY ARRAY[
        'app_user',
        'auth_service_role',
        'admin_service_role',
        'audit_maintenance_role',
        'app_user_login',
        'auth_service_login',
        'admin_service_login',
        'audit_maintenance_login'
    ] LOOP
        SELECT oid INTO v_cand_oid FROM pg_roles WHERE rolname = v_candidate;
        IF EXISTS (
            SELECT 1 FROM pg_auth_members am
            WHERE am.roleid = v_cand_oid AND am.member = v_login_oid
        ) THEN
            BEGIN
                EXECUTE format('REVOKE %I FROM migration_owner', v_candidate);
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: "migration_owner" must not belong to runtime role "%" and "%" cannot revoke it.',
                        v_candidate, current_user;
            END;
        END IF;
    END LOOP;
END;
$$;

-- 4. Schema Privileges & Explicit Object Grant Hygiene
-- Never touch extension-owned PostGIS relations (spatial_ref_sys, geometry_columns, geography_columns).
-- Revoke any accidental direct object grants from LOGIN roles so privileges live strictly on NOLOGIN groups.
DO $$
DECLARE
    v_role TEXT;
    v_runtime_roles TEXT[] := ARRAY[
        'app_user',
        'auth_service_role',
        'admin_service_role',
        'audit_maintenance_role',
        'app_user_login',
        'auth_service_login',
        'admin_service_login',
        'audit_maintenance_login'
    ];
    v_login_roles TEXT[] := ARRAY[
        'app_user_login',
        'auth_service_login',
        'admin_service_login',
        'audit_maintenance_login'
    ];
    v_app_relations TEXT[] := ARRAY[
        'accounts',
        'account_security_credentials',
        'tourist_profiles',
        'destination_categories',
        'destinations',
        'destination_secondary_categories',
        'destination_locations',
        'destination_media',
        'destination_opening_hours',
        'destination_verifications',
        'verification_evidence',
        'verification_records',
        'saved_destinations',
        'audit_logs',
        'audit_log_telemetry',
        'v_public_destination_locations',
        'v_domain_audit_logs'
    ];
    v_rel TEXT;
    v_has_extensions_schema BOOLEAN;
BEGIN
    SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'extensions')
    INTO v_has_extensions_schema;

    -- Ensure PUBLIC cannot create objects in schema public
    BEGIN
        EXECUTE 'REVOKE CREATE ON SCHEMA public FROM PUBLIC';
    EXCEPTION
        WHEN insufficient_privilege THEN
            IF EXISTS (
                SELECT 1
                FROM pg_catalog.pg_namespace n
                CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) AS acl
                WHERE n.nspname = 'public'
                  AND acl.grantee = 0::oid
                  AND acl.privilege_type = 'CREATE'
            ) THEN
                RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: PUBLIC still holds CREATE privilege on schema public and "%" lacks authority to revoke it.',
                    current_user;
            END IF;
    END;

    -- Grant USAGE (never CREATE) on schema public (and extensions if present) to all runtime roles & logins
    FOREACH v_role IN ARRAY v_runtime_roles LOOP
        BEGIN
            EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', v_role);
        EXCEPTION
            WHEN insufficient_privilege THEN
                IF NOT has_schema_privilege(v_role, 'public', 'USAGE') THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: Runtime role "%" lacks USAGE privilege on schema public and "%" cannot grant it.',
                        v_role, current_user;
                END IF;
        END;

        BEGIN
            EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', v_role);
        EXCEPTION
            WHEN insufficient_privilege THEN
                IF has_schema_privilege(v_role, 'public', 'CREATE') THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: Runtime role "%" still holds CREATE privilege on schema public and "%" cannot revoke it.',
                        v_role, current_user;
                END IF;
        END;

        IF v_has_extensions_schema THEN
            BEGIN
                EXECUTE format('GRANT USAGE ON SCHEMA extensions TO %I', v_role);
            EXCEPTION
                WHEN insufficient_privilege THEN
                    IF NOT has_schema_privilege(v_role, 'extensions', 'USAGE') THEN
                        RAISE EXCEPTION 'MIGRATION FAILED [Phase 5]: Runtime role "%" lacks USAGE privilege on schema extensions and "%" cannot grant it.',
                            v_role, current_user;
                    END IF;
            END;
        END IF;
    END LOOP;

    -- Harden audit_maintenance_role across ALL 17 application relations before re-applying narrow audit grants
    FOREACH v_rel IN ARRAY v_app_relations LOOP
        EXECUTE format('REVOKE ALL ON %I FROM audit_maintenance_role', v_rel);
    END LOOP;
    GRANT SELECT, INSERT ON audit_logs TO audit_maintenance_role;
    GRANT SELECT, UPDATE, DELETE ON audit_log_telemetry TO audit_maintenance_role;
    GRANT SELECT ON v_domain_audit_logs TO audit_maintenance_role;

    -- Re-assert narrow app_user, auth_service_role, and admin_service_role object grants cleanly
    FOREACH v_rel IN ARRAY v_app_relations LOOP
        EXECUTE format('REVOKE ALL ON %I FROM app_user, auth_service_role, admin_service_role', v_rel);
    END LOOP;

    -- 4a. app_user
    GRANT SELECT ON destination_categories, destinations, destination_secondary_categories,
                    destination_media, destination_opening_hours, destination_verifications,
                    verification_evidence, verification_records TO app_user;
    GRANT SELECT ON v_public_destination_locations TO app_user;
    GRANT SELECT, INSERT, UPDATE, DELETE ON saved_destinations TO app_user;
    GRANT SELECT, INSERT, UPDATE ON tourist_profiles TO app_user;

    -- 4b. auth_service_role
    GRANT SELECT, INSERT ON accounts TO auth_service_role;
    GRANT UPDATE (email, phone, email_verified, phone_verified, status, last_login_at, updated_at)
        ON accounts TO auth_service_role;
    GRANT SELECT, INSERT ON account_security_credentials TO auth_service_role;
    GRANT UPDATE (
        password_hash,
        mfa_enabled,
        mfa_secret_encrypted,
        failed_login_attempts,
        locked_until,
        password_changed_at,
        updated_at
    ) ON account_security_credentials TO auth_service_role;
    GRANT SELECT, INSERT ON tourist_profiles TO auth_service_role;

    -- 4c. admin_service_role
    GRANT SELECT ON accounts, destination_categories, v_public_destination_locations TO admin_service_role;
    GRANT UPDATE (role, status, updated_at) ON accounts TO admin_service_role;
    GRANT SELECT, INSERT, UPDATE ON destinations, destination_locations, destination_media,
                                    destination_opening_hours, destination_verifications,
                                    verification_evidence, verification_records TO admin_service_role;
    GRANT SELECT, INSERT, DELETE ON destination_secondary_categories TO admin_service_role;
    GRANT SELECT, INSERT ON audit_logs TO admin_service_role;
    GRANT SELECT, INSERT ON audit_log_telemetry TO admin_service_role;
    GRANT SELECT ON v_domain_audit_logs TO admin_service_role;

    -- Strip any direct relation grants or trigger function EXECUTE on *_login identities
    FOREACH v_role IN ARRAY v_login_roles LOOP
        FOREACH v_rel IN ARRAY v_app_relations LOOP
            EXECUTE format('REVOKE ALL ON %I FROM %I', v_rel, v_role);
        END LOOP;
        EXECUTE format('REVOKE ALL ON FUNCTION public.trg_prevent_system_account_child_records() FROM %I', v_role);
    END LOOP;
END;
$$;

-- 5. Strict Fail-Loud Post-Verification Inside Migration
-- Guarantees migration fails if any role, attribute, membership, schema lock, or least-privilege grant failed.
DO $$
DECLARE
    v_pairs TEXT[][] := ARRAY[
        ['app_user', 'app_user_login'],
        ['auth_service_role', 'auth_service_login'],
        ['admin_service_role', 'admin_service_login'],
        ['audit_maintenance_role', 'audit_maintenance_login']
    ];
    v_i INT;
    v_group TEXT;
    v_login TEXT;
    v_role TEXT;
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_namespace n
        CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) AS acl
        WHERE n.nspname = 'public'
          AND acl.grantee = 0::oid
          AND acl.privilege_type = 'CREATE'
    ) THEN
        RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 5]: PUBLIC must not hold CREATE privilege on schema public.';
    END IF;

    FOREACH v_role IN ARRAY ARRAY[
        'app_user',
        'auth_service_role',
        'admin_service_role',
        'audit_maintenance_role'
    ] LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_roles
            WHERE rolname = v_role
              AND rolcanlogin = FALSE
              AND rolinherit = FALSE
              AND rolsuper = FALSE
              AND rolcreatedb = FALSE
              AND rolcreaterole = FALSE
              AND rolreplication = FALSE
              AND rolbypassrls = FALSE
        ) THEN
            RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 5]: Group role "%" missing or holds disallowed privileges/LOGIN.', v_role;
        END IF;

        IF NOT has_schema_privilege(v_role, 'public', 'USAGE')
           OR has_schema_privilege(v_role, 'public', 'CREATE') THEN
            RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 5]: Group role "%" schema public privilege check failed.', v_role;
        END IF;
    END LOOP;

    FOREACH v_role IN ARRAY ARRAY[
        'app_user_login',
        'auth_service_login',
        'admin_service_login',
        'audit_maintenance_login'
    ] LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_roles
            WHERE rolname = v_role
              AND rolcanlogin = TRUE
              AND rolinherit = TRUE
              AND rolsuper = FALSE
              AND rolcreatedb = FALSE
              AND rolcreaterole = FALSE
              AND rolbypassrls = FALSE
        ) THEN
            RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 5]: Runtime LOGIN identity "%" missing or misconfigured.', v_role;
        END IF;

        IF NOT has_schema_privilege(v_role, 'public', 'USAGE')
           OR has_schema_privilege(v_role, 'public', 'CREATE') THEN
            RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 5]: Runtime LOGIN identity "%" schema public privilege check failed.', v_role;
        END IF;
    END LOOP;

    IF NOT EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolname = 'migration_owner'
          AND rolcanlogin = TRUE
          AND rolsuper = FALSE
    ) THEN
        RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 5]: Dedicated "migration_owner" LOGIN identity missing or misconfigured.';
    END IF;

    FOR v_i IN 1 .. array_length(v_pairs, 1) LOOP
        v_group := v_pairs[v_i][1];
        v_login := v_pairs[v_i][2];

        IF NOT pg_has_role(v_login, v_group, 'USAGE') THEN
            RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 5]: "%" is not an active inheriting member of "%".',
                v_login, v_group;
        END IF;
    END LOOP;

    IF has_table_privilege('app_user_login', 'destination_locations', 'SELECT')
       OR NOT has_table_privilege('app_user_login', 'v_public_destination_locations', 'SELECT') THEN
        RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 5]: app_user_login location view boundary check failed.';
    END IF;

    IF has_column_privilege('auth_service_login', 'accounts', 'role', 'UPDATE')
       OR has_column_privilege('auth_service_login', 'accounts', 'type', 'UPDATE') THEN
        RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 5]: auth_service_login privilege boundary check failed.';
    END IF;

    IF has_table_privilege('admin_service_login', 'account_security_credentials', 'SELECT')
       OR has_table_privilege('admin_service_login', 'audit_logs', 'UPDATE')
       OR has_table_privilege('admin_service_login', 'audit_logs', 'DELETE')
       OR has_table_privilege('admin_service_login', 'audit_log_telemetry', 'UPDATE') THEN
        RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 5]: admin_service_login credential/audit isolation check failed.';
    END IF;

    IF has_table_privilege('audit_maintenance_login', 'accounts', 'SELECT')
       OR has_table_privilege('audit_maintenance_login', 'account_security_credentials', 'SELECT')
       OR has_table_privilege('audit_maintenance_login', 'destination_locations', 'SELECT')
       OR has_table_privilege('audit_maintenance_login', 'audit_logs', 'UPDATE')
       OR has_table_privilege('audit_maintenance_login', 'audit_logs', 'DELETE')
       OR has_table_privilege('audit_maintenance_login', 'audit_log_telemetry', 'INSERT')
       OR NOT has_table_privilege('audit_maintenance_login', 'audit_log_telemetry', 'SELECT')
       OR NOT has_table_privilege('audit_maintenance_login', 'audit_log_telemetry', 'UPDATE')
       OR NOT has_table_privilege('audit_maintenance_login', 'audit_log_telemetry', 'DELETE') THEN
        RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 5]: audit_maintenance_login isolation check failed.';
    END IF;
END;
$$;
