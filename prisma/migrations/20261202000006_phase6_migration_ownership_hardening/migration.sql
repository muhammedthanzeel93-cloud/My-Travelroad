-- ==============================================================================
-- Migration: 20261202000006_phase6_migration_ownership_hardening
-- Phase 6: Non-Superuser Migration Ownership & Least-Privilege Hardening
-- Reference: task_02_b1_a_r4_ownership_and_exact_mapping_plan.md
-- ==============================================================================
-- Ownership Model Summary:
-- - migration_owner: Dedicated LOGIN identity with:
--     LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS
--   * Holds zero runtime group memberships.
--   * Holds USAGE + CREATE on schema public (and USAGE on extensions schema if present).
--   * Owns all 15 domain tables (+ _prisma_migrations), both views, and all 4 trigger functions
--     (including SECURITY DEFINER child-guard trigger), enabling Prisma Migrate & seeding
--     without PostgreSQL SUPERUSER privileges.
-- - Extension objects (uuid-ossp, postgis, spatial_ref_sys, geometry_columns, geography_columns)
--   remain owned by provider/extension bootstrap owner and are not modified here.
-- - Runtime roles (4 NOLOGIN groups + 4 *_login accounts) never own application objects,
--   never receive CREATE on schema public, and never inherit migration_owner.
-- - Zero passwords or secrets are embedded in this migration.
-- ==============================================================================

-- 1. Enforce Least-Privilege Attributes on `migration_owner` & Verify All 9 Roles Exist
DO $$
DECLARE
    v_role_rec RECORD;
    v_runtime_role TEXT;
BEGIN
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
    WHERE rolname = 'migration_owner';

    IF NOT FOUND THEN
        BEGIN
            CREATE ROLE migration_owner
                WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
        EXCEPTION
            WHEN insufficient_privilege THEN
                RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: Required migration identity "migration_owner" does not exist and "%" lacks CREATEROLE. Pre-provision via DBA: CREATE ROLE migration_owner WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;',
                    current_user;
        END;
    ELSIF NOT v_role_rec.rolcanlogin
       OR v_role_rec.rolsuper
       OR v_role_rec.rolcreatedb
       OR v_role_rec.rolcreaterole
       OR v_role_rec.rolinherit
       OR v_role_rec.rolreplication
       OR v_role_rec.rolbypassrls THEN
        BEGIN
            ALTER ROLE migration_owner
                WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
        EXCEPTION
            WHEN insufficient_privilege THEN
                RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: "migration_owner" has unsafe attributes (login=%, super=%, createdb=%, createrole=%, inherit=%, replication=%, bypassrls=%) and "%" lacks authority to harden it. Remediate via DBA: ALTER ROLE migration_owner WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;',
                    v_role_rec.rolcanlogin,
                    v_role_rec.rolsuper,
                    v_role_rec.rolcreatedb,
                    v_role_rec.rolcreaterole,
                    v_role_rec.rolinherit,
                    v_role_rec.rolreplication,
                    v_role_rec.rolbypassrls,
                    current_user;
        END;
    END IF;

    -- Confirm zero runtime privilege memberships on migration_owner, and zero migration_owner on runtimes
    FOREACH v_runtime_role IN ARRAY ARRAY[
        'app_user',
        'auth_service_role',
        'admin_service_role',
        'audit_maintenance_role',
        'app_user_login',
        'auth_service_login',
        'admin_service_login',
        'audit_maintenance_login'
    ] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_runtime_role) THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: Expected role "%" is missing; Phase 5 RBAC provisioning is incomplete.', v_runtime_role;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM pg_auth_members am
            JOIN pg_roles r_parent ON r_parent.oid = am.roleid
            JOIN pg_roles r_member ON r_member.oid = am.member
            WHERE r_parent.rolname = v_runtime_role
              AND r_member.rolname = 'migration_owner'
        ) THEN
            BEGIN
                EXECUTE format('REVOKE %I FROM migration_owner', v_runtime_role);
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: "migration_owner" must not belong to runtime role "%" and "%" cannot revoke it.',
                        v_runtime_role, current_user;
            END;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM pg_auth_members am
            JOIN pg_roles r_parent ON r_parent.oid = am.roleid
            JOIN pg_roles r_member ON r_member.oid = am.member
            WHERE r_parent.rolname = 'migration_owner'
              AND r_member.rolname = v_runtime_role
        ) THEN
            BEGIN
                EXECUTE format('REVOKE migration_owner FROM %I', v_runtime_role);
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: Runtime role "%" must not hold membership in "migration_owner" and "%" cannot revoke it.',
                        v_runtime_role, current_user;
            END;
        END IF;
    END LOOP;
END;
$$;

-- 2. Enforce Explicit Schema Privileges for `migration_owner` & Transfer Application Object Ownership
-- Note: USAGE alone on schema public is insufficient for DDL; migration_owner requires USAGE + CREATE
-- on schema public plus ownership of application tables, views, and functions.
DO $$
DECLARE
    v_app_tables TEXT[] := ARRAY[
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
        'audit_log_telemetry'
    ];
    v_app_views TEXT[] := ARRAY[
        'v_public_destination_locations',
        'v_domain_audit_logs'
    ];
    v_app_functions TEXT[] := ARRAY[
        'trg_protect_system_account',
        'trg_prevent_system_account_child_records',
        'trg_reject_system_type_with_children',
        'trg_prevent_audit_log_mutation'
    ];
    v_obj TEXT;
    v_owner TEXT;
    v_has_extensions_schema BOOLEAN;
BEGIN
    IF NOT has_schema_privilege('migration_owner', 'public', 'USAGE')
       OR NOT has_schema_privilege('migration_owner', 'public', 'CREATE') THEN
        BEGIN
            GRANT USAGE, CREATE ON SCHEMA public TO migration_owner;
        EXCEPTION
            WHEN insufficient_privilege THEN
                RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: "migration_owner" requires USAGE and CREATE on schema public and "%" lacks authority to grant them. Remediate via DBA: GRANT USAGE, CREATE ON SCHEMA public TO migration_owner;',
                    current_user;
        END;
    END IF;

    SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'extensions')
    INTO v_has_extensions_schema;

    IF v_has_extensions_schema AND NOT has_schema_privilege('migration_owner', 'extensions', 'USAGE') THEN
        BEGIN
            GRANT USAGE ON SCHEMA extensions TO migration_owner;
        EXCEPTION
            WHEN insufficient_privilege THEN
                RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: "migration_owner" lacks USAGE on schema extensions and "%" cannot grant it.',
                    current_user;
        END;
    END IF;

    -- Transfer ownership of all 15 domain tables (when not already owned by migration_owner)
    FOREACH v_obj IN ARRAY v_app_tables LOOP
        SELECT tableowner INTO v_owner
        FROM pg_tables
        WHERE schemaname = 'public' AND tablename = v_obj;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: Expected application table "public.%" is missing.', v_obj;
        END IF;

        IF v_owner <> 'migration_owner' THEN
            BEGIN
                EXECUTE format('ALTER TABLE public.%I OWNER TO migration_owner', v_obj);
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: Table "public.%" is owned by "%" instead of "migration_owner", and "%" cannot transfer ownership. Remediate via DBA: ALTER TABLE public.%I OWNER TO migration_owner;',
                        v_obj, v_owner, current_user, v_obj;
            END;
        END IF;
    END LOOP;

    -- Transfer _prisma_migrations ledger table if created by an earlier bootstrap user
    SELECT tableowner INTO v_owner
    FROM pg_tables
    WHERE schemaname = 'public' AND tablename = '_prisma_migrations';

    IF FOUND AND v_owner <> 'migration_owner' THEN
        BEGIN
            ALTER TABLE public._prisma_migrations OWNER TO migration_owner;
        EXCEPTION
            WHEN insufficient_privilege THEN
                RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: Ledger table "public._prisma_migrations" is owned by "%" instead of "migration_owner", and "%" cannot transfer ownership. Remediate via DBA: ALTER TABLE public._prisma_migrations OWNER TO migration_owner;',
                    v_owner, current_user;
        END;
    END IF;

    -- Transfer ownership of both application views (including security_barrier view)
    FOREACH v_obj IN ARRAY v_app_views LOOP
        SELECT viewowner INTO v_owner
        FROM pg_views
        WHERE schemaname = 'public' AND viewname = v_obj;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: Expected application view "public.%" is missing.', v_obj;
        END IF;

        IF v_owner <> 'migration_owner' THEN
            BEGIN
                EXECUTE format('ALTER VIEW public.%I OWNER TO migration_owner', v_obj);
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: View "public.%" is owned by "%" instead of "migration_owner", and "%" cannot transfer ownership. Remediate via DBA: ALTER VIEW public.%I OWNER TO migration_owner;',
                        v_obj, v_owner, current_user, v_obj;
            END;
        END IF;
    END LOOP;

    -- Transfer ownership of all 4 application trigger functions to non-superuser migration_owner
    FOREACH v_obj IN ARRAY v_app_functions LOOP
        SELECT r.rolname INTO v_owner
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles r ON r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname = v_obj
          AND pg_get_function_identity_arguments(p.oid) = '';

        IF NOT FOUND THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: Expected trigger function "public.%()" is missing.', v_obj;
        END IF;

        IF v_owner <> 'migration_owner' THEN
            BEGIN
                EXECUTE format('ALTER FUNCTION public.%I() OWNER TO migration_owner', v_obj);
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 6]: Function "public.%()" is owned by "%" instead of "migration_owner", and "%" cannot transfer ownership. Remediate via DBA: ALTER FUNCTION public.%I() OWNER TO migration_owner;',
                        v_obj, v_owner, current_user, v_obj;
            END;
        END IF;
    END LOOP;
END;
$$;

-- 3. Re-Assert Hardened Trigger Execution Boundaries
REVOKE ALL ON FUNCTION public.trg_prevent_system_account_child_records() FROM PUBLIC;

DO $$
DECLARE
    v_role TEXT;
BEGIN
    FOREACH v_role IN ARRAY ARRAY[
        'app_user',
        'auth_service_role',
        'admin_service_role',
        'audit_maintenance_role',
        'app_user_login',
        'auth_service_login',
        'admin_service_login',
        'audit_maintenance_login'
    ] LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION public.trg_prevent_system_account_child_records() FROM %I', v_role);
    END LOOP;
END;
$$;

-- 4. Fail-Loud Post-Verification of Complete Phase 6 Ownership & Role Model
DO $$
DECLARE
    v_runtime_all TEXT[] := ARRAY[
        'app_user',
        'auth_service_role',
        'admin_service_role',
        'audit_maintenance_role',
        'app_user_login',
        'auth_service_login',
        'admin_service_login',
        'audit_maintenance_login'
    ];
    v_obj TEXT;
    v_role TEXT;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolname = 'migration_owner'
          AND rolcanlogin = TRUE
          AND rolinherit = FALSE
          AND rolsuper = FALSE
          AND rolcreatedb = FALSE
          AND rolcreaterole = FALSE
          AND rolreplication = FALSE
          AND rolbypassrls = FALSE
    ) THEN
        RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 6]: migration_owner attributes do not match LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS.';
    END IF;

    IF NOT has_schema_privilege('migration_owner', 'public', 'USAGE')
       OR NOT has_schema_privilege('migration_owner', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 6]: migration_owner must hold USAGE and CREATE on schema public.';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_namespace n
        CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) AS acl
        WHERE n.nspname = 'public'
          AND acl.grantee = 0::oid
          AND acl.privilege_type = 'CREATE'
    ) THEN
        RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 6]: PUBLIC must not hold CREATE on schema public.';
    END IF;

    FOREACH v_role IN ARRAY v_runtime_all LOOP
        IF pg_has_role('migration_owner', v_role, 'MEMBER')
           OR pg_has_role(v_role, 'migration_owner', 'MEMBER') THEN
            RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 6]: Prohibited membership between migration_owner and "%".', v_role;
        END IF;

        IF has_schema_privilege(v_role, 'public', 'CREATE') THEN
            RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 6]: Runtime role "%" must not hold CREATE on schema public.', v_role;
        END IF;
    END LOOP;

    FOREACH v_obj IN ARRAY ARRAY[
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
        'audit_log_telemetry'
    ] LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_tables
            WHERE schemaname = 'public' AND tablename = v_obj AND tableowner = 'migration_owner'
        ) THEN
            RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 6]: Table "public.%" is not owned by migration_owner.', v_obj;
        END IF;
    END LOOP;

    IF EXISTS (
        SELECT 1 FROM pg_tables
        WHERE schemaname = 'public' AND tablename = '_prisma_migrations' AND tableowner <> 'migration_owner'
    ) THEN
        RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 6]: Table "public._prisma_migrations" is not owned by migration_owner.';
    END IF;

    FOREACH v_obj IN ARRAY ARRAY['v_public_destination_locations', 'v_domain_audit_logs'] LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_views
            WHERE schemaname = 'public' AND viewname = v_obj AND viewowner = 'migration_owner'
        ) THEN
            RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 6]: View "public.%" is not owned by migration_owner.', v_obj;
        END IF;
    END LOOP;

    FOREACH v_obj IN ARRAY ARRAY[
        'trg_protect_system_account',
        'trg_prevent_system_account_child_records',
        'trg_reject_system_type_with_children',
        'trg_prevent_audit_log_mutation'
    ] LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM pg_proc p
            JOIN pg_namespace n ON n.oid = p.pronamespace
            JOIN pg_roles r ON r.oid = p.proowner
            WHERE n.nspname = 'public'
              AND p.proname = v_obj
              AND pg_get_function_identity_arguments(p.oid) = ''
              AND r.rolname = 'migration_owner'
        ) THEN
            RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 6]: Trigger function "public.%()" is not owned by migration_owner.', v_obj;
        END IF;
    END LOOP;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles r ON r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname = 'trg_prevent_system_account_child_records'
          AND r.rolname = 'migration_owner'
          AND p.prosecdef = TRUE
          AND p.proconfig IS NOT NULL
          AND EXISTS (
              SELECT 1
              FROM unnest(p.proconfig) AS cfg
              WHERE replace(replace(cfg, ' ', ''), '"', '') = 'search_path=pg_catalog,public'
          )
    ) THEN
        RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 6]: trg_prevent_system_account_child_records() SECURITY DEFINER owner or search_path invalid.';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
        WHERE n.nspname = 'public'
          AND p.proname = 'trg_prevent_system_account_child_records'
          AND pg_catalog.pg_get_function_identity_arguments(p.oid) = ''
          AND acl.grantee = 0::oid
          AND acl.privilege_type = 'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'MIGRATION VERIFICATION FAILED [Phase 6]: PUBLIC must not hold EXECUTE on trg_prevent_system_account_child_records().';
    END IF;
END;
$$;
