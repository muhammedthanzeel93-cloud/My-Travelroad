-- ==============================================================================
-- Live Role Isolation Test: audit_maintenance_login (Real Authenticated Session)
-- ==============================================================================
-- Hardened Security Model (TASK 02-B3-C1 / Phase 7):
--   - audit_maintenance_role holds:
--     * SELECT, DELETE on audit_log_telemetry + column-scoped UPDATE exclusively on
--       (actor_email, ip_address, user_agent, previous_state_snapshot,
--        new_state_snapshot, context_notes, is_anonymized, anonymized_at).
--     * SELECT, INSERT on public.audit_maintenance_runs (append-only run ledger).
--   - audit_maintenance_role intentionally does NOT hold:
--     * ANY privilege (SELECT/INSERT/UPDATE/DELETE) on public.audit_logs or
--       public.v_domain_audit_logs (eliminates AMW-11 fabrication & UUID harvesting).
--     * INSERT on public.audit_log_telemetry.
--     * UPDATE on audit_log_telemetry.retention_expires_at or audit_log_id.
--     * UPDATE or DELETE on public.audit_maintenance_runs.
--     * ANY access to accounts or core domain tables.
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
    v_root_account_id CONSTANT UUID := '00000000-0000-4000-8000-000000000001'::uuid;
    v_human_admin_id CONSTANT UUID := '22222222-2222-4222-8222-222222222201'::uuid;
    v_fixture_log_id CONSTANT UUID := '11111111-1111-4111-8111-111111111103'::uuid;
    v_sweep_log_id UUID := gen_random_uuid();
    v_run_id UUID := gen_random_uuid();
    v_locked_id UUID;
    v_email VARCHAR(255);
    v_run_status VARCHAR(32);
    v_row_cnt INT;
    v_denied BOOLEAN;
    v_constraint_rejected BOOLEAN;
BEGIN
    IF current_user <> 'audit_maintenance_login' OR session_user <> 'audit_maintenance_login' THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: Expected session/current user "audit_maintenance_login", got current_user="%", session_user="%"!',
            current_user, session_user;
    END IF;

    -- 1. Authorized telemetry scan (including FOR UPDATE SKIP LOCKED) on fixture seeded by setup
    SELECT actor_email INTO v_email
    FROM public.audit_log_telemetry
    WHERE audit_log_id = v_fixture_log_id;

    IF v_email IS DISTINCT FROM 'retention_target@mytravelroad.local' THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login failed to read seeded audit_log_telemetry record!';
    END IF;

    SELECT audit_log_id INTO v_locked_id
    FROM public.audit_log_telemetry
    WHERE audit_log_id = v_fixture_log_id
      AND is_anonymized = FALSE
      AND retention_expires_at <= CURRENT_TIMESTAMP
    ORDER BY retention_expires_at ASC, audit_log_id ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED;

    IF v_locked_id IS DISTINCT FROM v_fixture_log_id THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login failed FOR UPDATE SKIP LOCKED telemetry selection!';
    END IF;

    -- 2. Authorized Stage 1 GDPR anonymization UPDATE (approved columns only) & Stage 2 DELETE
    UPDATE public.audit_log_telemetry
    SET is_anonymized = TRUE,
        actor_email = NULL,
        ip_address = NULL,
        user_agent = NULL,
        previous_state_snapshot = NULL,
        new_state_snapshot = NULL,
        context_notes = NULL,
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

    -- 3. Authorized append-only execution record INSERT & SELECT on audit_maintenance_runs
    INSERT INTO public.audit_maintenance_runs (
        id,
        event_type,
        execution_status,
        worker_instance_id,
        started_at,
        completed_at,
        batches_processed,
        rows_scanned,
        rows_anonymized,
        rows_purged,
        poison_rows_skipped,
        watermark_audit_log_id,
        operational_metadata
    ) VALUES (
        v_run_id,
        'audit.telemetry_anonymize_batch',
        'succeeded',
        'ci-role-check-worker-01',
        CURRENT_TIMESTAMP - INTERVAL '1 second',
        CURRENT_TIMESTAMP,
        1,
        1,
        1,
        0,
        0,
        v_fixture_log_id,
        '{"batchLimit": 500, "mode": "role_check"}'::jsonb
    );

    SELECT execution_status INTO v_run_status
    FROM public.audit_maintenance_runs
    WHERE id = v_run_id;

    IF v_run_status IS DISTINCT FROM 'succeeded' THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login could not SELECT its audit_maintenance_runs record!';
    END IF;

    -- 3b. Bounded structure enforcement: arbitrary domain event_type must fail CHECK (23514)
    v_constraint_rejected := FALSE;
    BEGIN
        INSERT INTO public.audit_maintenance_runs (
            event_type, execution_status, worker_instance_id, started_at
        ) VALUES (
            'destination.publish', 'succeeded', 'spoof-worker', CURRENT_TIMESTAMP
        );
    EXCEPTION WHEN check_violation THEN
        v_constraint_rejected := TRUE;
    END;
    IF NOT v_constraint_rejected THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_runs accepted arbitrary domain event_type instead of raising 23514!';
    END IF;

    -- 4. Mandatory AMW-11 Negative Tests: Direct audit_logs INSERT & SELECT denied (42501)
    v_denied := FALSE;
    BEGIN
        INSERT INTO public.audit_logs (
            id, actor_account_id, actor_role, action, entity_type, entity_id
        ) VALUES (
            v_sweep_log_id, v_root_account_id, 'super_admin', 'R5_AUDIT_SESSION_CHECK', 'telemetry', v_sweep_log_id::text
        );
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED (AMW-11): audit_maintenance_login fabricated super_admin event on public.audit_logs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        INSERT INTO public.audit_logs (
            id, actor_account_id, actor_role, action, entity_type, entity_id
        ) VALUES (
            gen_random_uuid(), v_human_admin_id, 'super_admin', 'destination.publish', 'destination', '11111111-1111-4111-8111-111111111102'
        );
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED (AMW-11): audit_maintenance_login fabricated human-admin event on public.audit_logs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.audit_logs LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly holds SELECT on public.audit_logs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.v_domain_audit_logs LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly holds SELECT on public.v_domain_audit_logs!';
    END IF;

    -- 5. Narrowed Telemetry Write Boundary: retention_expires_at, audit_log_id UPDATE & INSERT denied (42501)
    v_denied := FALSE;
    BEGIN
        UPDATE public.audit_log_telemetry
        SET retention_expires_at = CURRENT_TIMESTAMP + INTERVAL '365 days'
        WHERE FALSE;
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly holds UPDATE on audit_log_telemetry.retention_expires_at!';
    END IF;

    v_denied := FALSE;
    BEGIN
        UPDATE public.audit_log_telemetry
        SET audit_log_id = gen_random_uuid()
        WHERE FALSE;
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly holds UPDATE on audit_log_telemetry.audit_log_id!';
    END IF;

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

    -- 6. Immutability & Privilege Denials on audit_maintenance_runs, audit_logs, protected tables, and DDL
    v_denied := FALSE;
    BEGIN
        EXECUTE format('UPDATE public.audit_maintenance_runs SET execution_status = ''failed'' WHERE id = %L::uuid', v_run_id);
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly holds UPDATE privilege on public.audit_maintenance_runs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE format('DELETE FROM public.audit_maintenance_runs WHERE id = %L::uuid', v_run_id);
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly holds DELETE privilege on public.audit_maintenance_runs!';
    END IF;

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

    RAISE NOTICE 'ROLE CHECK PASSED: audit_maintenance_login hardened ledger isolation, telemetry column narrowing & audit_maintenance_runs verified.';
END;
$$;

ROLLBACK;
