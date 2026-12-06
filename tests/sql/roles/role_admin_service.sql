-- ==============================================================================
-- Live Role Isolation Test: admin_service_login (Real Authenticated Session)
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
    v_fixture_dest_id CONSTANT UUID := '11111111-1111-4111-8111-111111111102'::uuid;
    v_root_account_id CONSTANT UUID := '00000000-0000-4000-8000-000000000001'::uuid;
    v_log_id UUID := gen_random_uuid();
    v_addr TEXT;
    v_postal VARCHAR(20);
    v_cnt BIGINT;
    v_denied BOOLEAN;
BEGIN
    IF current_user <> 'admin_service_login' OR session_user <> 'admin_service_login' THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: Expected session/current user "admin_service_login", got current_user="%", session_user="%"!',
            current_user, session_user;
    END IF;

    SELECT formatted_address, postal_code
    INTO v_addr, v_postal
    FROM public.destination_locations
    WHERE destination_id = v_fixture_dest_id;

    IF v_addr IS DISTINCT FROM 'R5 Secret Hamlet 42' OR v_postal IS DISTINCT FROM '679999' THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login failed to read authorized unmasked destination_locations row!';
    END IF;

    INSERT INTO public.audit_logs (
        id, actor_account_id, actor_role, action, entity_type, entity_id
    ) VALUES (
        v_log_id, v_root_account_id, 'super_admin', 'R5_ADMIN_SESSION_CHECK', 'destination', v_fixture_dest_id::text
    );

    INSERT INTO public.audit_log_telemetry (
        audit_log_id, actor_email, retention_expires_at, is_anonymized
    ) VALUES (
        v_log_id, 'admin_probe@mytravelroad.local', CURRENT_TIMESTAMP + INTERVAL '7 days', FALSE
    );

    SELECT COUNT(*) INTO v_cnt
    FROM public.v_domain_audit_logs
    WHERE id = v_log_id;

    IF v_cnt <> 1 THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login could not query inserted record from v_domain_audit_logs!';
    END IF;

    SELECT COUNT(*) INTO v_cnt
    FROM public.audit_maintenance_runs
    WHERE id = '11111111-1111-4111-8111-111111111104'::uuid;

    IF v_cnt <> 1 THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login could not SELECT maintenance run record from public.audit_maintenance_runs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        INSERT INTO public.audit_maintenance_runs (
            event_type, execution_status, worker_instance_id, started_at
        ) VALUES (
            'audit.maintenance_heartbeat', 'succeeded', 'unauth-admin-writer', CURRENT_TIMESTAMP
        );
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login unexpectedly holds INSERT privilege on public.audit_maintenance_runs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'UPDATE public.audit_maintenance_runs SET execution_status = ''failed'' WHERE false';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login unexpectedly holds UPDATE privilege on public.audit_maintenance_runs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'DELETE FROM public.audit_maintenance_runs WHERE false';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login unexpectedly holds DELETE privilege on public.audit_maintenance_runs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT password_hash FROM public.account_security_credentials LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login unexpectedly read public.account_security_credentials!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'UPDATE public.audit_logs SET action = ''TAMPERED'' WHERE false';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login unexpectedly holds UPDATE privilege on public.audit_logs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'DELETE FROM public.audit_logs WHERE false';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login unexpectedly holds DELETE privilege on public.audit_logs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'UPDATE public.audit_log_telemetry SET is_anonymized = TRUE WHERE false';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login unexpectedly holds UPDATE privilege on public.audit_log_telemetry!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'DELETE FROM public.audit_log_telemetry WHERE false';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login unexpectedly holds DELETE privilege on public.audit_log_telemetry!';
    END IF;

    v_denied := FALSE;
    BEGIN
        PERFORM public.purge_eligible_audit_log_telemetry(10);
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login unexpectedly executed public.purge_eligible_audit_log_telemetry!';
    END IF;

    SELECT COUNT(*) INTO v_cnt FROM public.audit_telemetry_purge_policy WHERE id = 1;
    IF v_cnt <> 1 THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login could not read audit_telemetry_purge_policy!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'UPDATE public.audit_telemetry_purge_policy SET purge_enabled = TRUE WHERE id = 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login unexpectedly mutated public.audit_telemetry_purge_policy!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'CREATE TABLE public._r5_unauth_admin_ddl (id INT)';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login unexpectedly created a table in schema public!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'ALTER TABLE public.destination_locations ADD COLUMN _r5_unauth INT';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: admin_service_login unexpectedly executed ALTER TABLE DDL!';
    END IF;

    RAISE NOTICE 'ROLE CHECK PASSED: admin_service_login live location/audit privileges & credential boundaries verified.';
END;
$$;

ROLLBACK;
