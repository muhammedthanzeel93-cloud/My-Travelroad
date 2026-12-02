-- ==============================================================================
-- Live Role Isolation Test: audit_maintenance_login (Real Authenticated Session)
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
    v_root_account_id CONSTANT UUID := '00000000-0000-4000-8000-000000000001'::uuid;
    v_log_id UUID := gen_random_uuid();
    v_cnt BIGINT;
    v_denied BOOLEAN;
BEGIN
    IF current_user <> 'audit_maintenance_login' OR session_user <> 'audit_maintenance_login' THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: Expected session/current user "audit_maintenance_login", got current_user="%", session_user="%"!',
            current_user, session_user;
    END IF;

    INSERT INTO public.audit_logs (
        id, actor_account_id, actor_role, action, entity_type, entity_id
    ) VALUES (
        v_log_id, v_root_account_id, 'super_admin', 'R5_AUDIT_SESSION_CHECK', 'telemetry', v_log_id::text
    );

    INSERT INTO public.audit_log_telemetry (
        audit_log_id, actor_email, retention_expires_at, is_anonymized
    ) VALUES (
        v_log_id, 'retention_probe@mytravelroad.local', CURRENT_TIMESTAMP - INTERVAL '1 day', FALSE
    );

    UPDATE public.audit_log_telemetry
    SET is_anonymized = TRUE, actor_email = NULL
    WHERE audit_log_id = v_log_id;

    SELECT COUNT(*) INTO v_cnt
    FROM public.v_domain_audit_logs
    WHERE id = v_log_id;

    IF v_cnt <> 1 THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login failed to read v_domain_audit_logs!';
    END IF;

    DELETE FROM public.audit_log_telemetry
    WHERE audit_log_id = v_log_id;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.accounts LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly read public.accounts!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.account_security_credentials LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly read public.account_security_credentials!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.destination_locations LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly read public.destination_locations!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.v_public_destination_locations LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly read public.v_public_destination_locations!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'UPDATE public.audit_logs SET action = ''TAMPERED'' WHERE false';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly holds UPDATE privilege on public.audit_logs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'DELETE FROM public.audit_logs WHERE false';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly holds DELETE privilege on public.audit_logs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'CREATE TABLE public._r5_unauth_audit_ddl (id INT)';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly created a table in schema public!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'ALTER TABLE public.audit_log_telemetry ADD COLUMN _r5_unauth INT';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly executed ALTER TABLE DDL!';
    END IF;

    RAISE NOTICE 'ROLE CHECK PASSED: audit_maintenance_login live retention lifecycle & table isolation verified.';
END;
$$;

ROLLBACK;
