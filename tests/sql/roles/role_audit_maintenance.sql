-- ==============================================================================
-- Live Role Isolation Test: audit_maintenance_login (Real Authenticated Session)
-- ==============================================================================
-- Security Model:
--   - audit_maintenance_role holds SELECT, INSERT on audit_logs (sweep ledger),
--     SELECT, UPDATE, DELETE on audit_log_telemetry (retention/erasure only), and
--     SELECT on v_domain_audit_logs.
--   - audit_maintenance_role intentionally does NOT hold INSERT on audit_log_telemetry.
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
    v_root_account_id CONSTANT UUID := '00000000-0000-4000-8000-000000000001'::uuid;
    v_fixture_log_id CONSTANT UUID := '11111111-1111-4111-8111-111111111103'::uuid;
    v_sweep_log_id UUID := gen_random_uuid();
    v_email VARCHAR(255);
    v_cnt BIGINT;
    v_row_cnt INT;
    v_denied BOOLEAN;
BEGIN
    IF current_user <> 'audit_maintenance_login' OR session_user <> 'audit_maintenance_login' THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: Expected session/current user "audit_maintenance_login", got current_user="%", session_user="%"!',
            current_user, session_user;
    END IF;

    -- 1. Authorized telemetry & domain audit view reads on fixture seeded by privileged setup
    SELECT actor_email INTO v_email
    FROM public.audit_log_telemetry
    WHERE audit_log_id = v_fixture_log_id;

    IF v_email IS DISTINCT FROM 'retention_target@mytravelroad.local' THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login failed to read seeded audit_log_telemetry record!';
    END IF;

    SELECT COUNT(*) INTO v_cnt
    FROM public.v_domain_audit_logs
    WHERE id = v_fixture_log_id;

    IF v_cnt <> 1 THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login failed to read v_domain_audit_logs!';
    END IF;

    -- 2. Authorized GDPR anonymization UPDATE and retention DELETE on audit_log_telemetry
    UPDATE public.audit_log_telemetry
    SET is_anonymized = TRUE,
        actor_email = NULL,
        ip_address = NULL,
        anonymized_at = CURRENT_TIMESTAMP
    WHERE audit_log_id = v_fixture_log_id;

    GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
    IF v_row_cnt <> 1 THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login expected 1 anonymized telemetry row, updated %!', v_row_cnt;
    END IF;

    DELETE FROM public.audit_log_telemetry
    WHERE audit_log_id = v_fixture_log_id;

    GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
    IF v_row_cnt <> 1 THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login expected 1 deleted telemetry row, deleted %!', v_row_cnt;
    END IF;

    -- 3. Authorized append-only retention ledger INSERT into audit_logs (rolled back cleanly)
    INSERT INTO public.audit_logs (
        id, actor_account_id, actor_role, action, entity_type, entity_id
    ) VALUES (
        v_sweep_log_id, v_root_account_id, 'super_admin', 'R5_AUDIT_SESSION_CHECK', 'telemetry', v_sweep_log_id::text
    );

    -- 4. Least-privilege denial: INSERT into audit_log_telemetry must fail (42501)
    v_denied := FALSE;
    BEGIN
        INSERT INTO public.audit_log_telemetry (
            audit_log_id, actor_email, retention_expires_at, is_anonymized
        ) VALUES (
            v_sweep_log_id, 'unauthorized_insert@mytravelroad.local', CURRENT_TIMESTAMP + INTERVAL '1 day', FALSE
        );
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly holds INSERT privilege on public.audit_log_telemetry!';
    END IF;

    -- 5. Least-privilege denials across non-audit tables, immutable audit_logs, and DDL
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

    RAISE NOTICE 'ROLE CHECK PASSED: audit_maintenance_login live retention lifecycle, INSERT denial & isolation verified.';
END;
$$;

ROLLBACK;
