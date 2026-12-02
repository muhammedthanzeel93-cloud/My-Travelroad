-- ==============================================================================
-- Live DDL & Isolation Test: migration_owner (Real Authenticated Session)
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
    v_role_rec RECORD;
    v_forbidden_role TEXT;
    v_forbidden_roles TEXT[] := ARRAY[
        'app_user', 'auth_service_role', 'admin_service_role', 'audit_maintenance_role',
        'app_user_login', 'auth_service_login', 'admin_service_login', 'audit_maintenance_login'
    ];
BEGIN
    IF current_user <> 'migration_owner' OR session_user <> 'migration_owner' THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: Expected session/current user "migration_owner", got current_user="%", session_user="%"!',
            current_user, session_user;
    END IF;

    SELECT rolsuper, rolinherit, rolcreatedb, rolcreaterole, rolcanlogin, rolreplication, rolbypassrls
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
        RAISE EXCEPTION 'ROLE CHECK FAILED: migration_owner role attributes violate non-superuser NOINHERIT least privilege!';
    END IF;

    FOREACH v_forbidden_role IN ARRAY v_forbidden_roles LOOP
        IF pg_has_role(current_user, v_forbidden_role, 'USAGE') THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED: migration_owner unexpectedly inherits runtime privilege role "%"!',
                v_forbidden_role;
        END IF;
    END LOOP;

    EXECUTE 'CREATE TABLE public._r5_migration_owner_ddl_smoke (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), label TEXT NOT NULL)';
    EXECUTE 'ALTER TABLE public._r5_migration_owner_ddl_smoke ADD COLUMN checked_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP';
    EXECUTE 'CREATE INDEX idx_r5_migration_owner_ddl_smoke_label ON public._r5_migration_owner_ddl_smoke (label)';
    EXECUTE 'DROP TABLE public._r5_migration_owner_ddl_smoke';

    EXECUTE 'ALTER TABLE public.destinations ADD COLUMN _r5_migration_probe TEXT NULL';
    EXECUTE 'ALTER TABLE public.destinations DROP COLUMN _r5_migration_probe';

    RAISE NOTICE 'ROLE CHECK PASSED: migration_owner non-superuser DDL lifecycle & runtime separation verified.';
END;
$$;

ROLLBACK;
