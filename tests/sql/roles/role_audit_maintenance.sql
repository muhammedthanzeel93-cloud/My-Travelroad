-- ==============================================================================
-- Live Role Isolation Test: audit_maintenance_login (Real Authenticated Session)
-- ==============================================================================
-- Hardened Security Model (TASK 02-B3-C1 & R1 / Phases 7–8):
--   - audit_maintenance_role holds:
--     * SELECT on audit_log_telemetry + column-scoped UPDATE exclusively on
--       (actor_email, ip_address, user_agent, previous_state_snapshot,
--        new_state_snapshot, context_notes, is_anonymized, anonymized_at).
--     * EXECUTE on public.purge_eligible_audit_log_telemetry(INTEGER) (SECURITY DEFINER,
--       fail-closed until audit_telemetry_purge_policy is approved/enabled).
--     * SELECT, INSERT on public.audit_maintenance_runs (append-only run ledger
--       guarded by strict metadata schema CHECK ck_audit_maint_runs_metadata_safe).
--   - audit_maintenance_role intentionally does NOT hold:
--     * ANY privilege (SELECT/INSERT/UPDATE/DELETE) on public.audit_logs or
--       public.v_domain_audit_logs (eliminates AMW-11 fabrication & UUID harvesting).
--     * INSERT or direct DELETE on public.audit_log_telemetry.
--     * UPDATE on audit_log_telemetry.retention_expires_at or audit_log_id.
--     * SELECT/INSERT/UPDATE/DELETE on public.audit_telemetry_purge_policy.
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
    v_invalid_param BOOLEAN;
    v_bad_meta JSONB;
    v_bad_meta_payloads JSONB[];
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

    -- 2. Authorized Stage 1 GDPR anonymization UPDATE (approved columns only);
    --    direct DELETE is revoked (42501) and default purge policy fails closed (P0001).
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

    v_denied := FALSE;
    BEGIN
        DELETE FROM public.audit_log_telemetry
        WHERE audit_log_id = v_fixture_log_id;
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED (F1): audit_maintenance_login still holds direct DELETE on public.audit_log_telemetry!';
    END IF;

    v_constraint_rejected := FALSE;
    BEGIN
        PERFORM public.purge_eligible_audit_log_telemetry(100);
    EXCEPTION WHEN raise_exception THEN
        v_constraint_rejected := TRUE;
    END;
    IF NOT v_constraint_rejected THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED (F1): purge_eligible_audit_log_telemetry succeeded despite unapproved fail-closed policy!';
    END IF;

    -- Argument bounds check on SECURITY DEFINER purge function (22023)
    v_invalid_param := FALSE;
    BEGIN
        PERFORM public.purge_eligible_audit_log_telemetry(0);
    EXCEPTION WHEN invalid_parameter_value THEN
        v_invalid_param := TRUE;
    END;
    IF NOT v_invalid_param THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED (F1): purge_eligible_audit_log_telemetry accepted batch_limit = 0!';
    END IF;

    v_invalid_param := FALSE;
    BEGIN
        PERFORM public.purge_eligible_audit_log_telemetry(1001);
    EXCEPTION WHEN invalid_parameter_value THEN
        v_invalid_param := TRUE;
    END;
    IF NOT v_invalid_param THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED (F1): purge_eligible_audit_log_telemetry accepted batch_limit = 1001!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.audit_telemetry_purge_policy LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED (F1): audit_maintenance_login unexpectedly accessed public.audit_telemetry_purge_policy!';
    END IF;

    -- 3. Authorized append-only execution record INSERT & SELECT on audit_maintenance_runs
    --    (valid full metadata + empty '{}' succeed; sensitive/invalid payloads raise 23514)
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
        '{"batchLimit": 500, "batchIndex": 1, "mode": "role_check", "phase": "anonymize", "durationMs": 15, "exitCode": 0, "attemptCount": 1, "skippedLocked": false, "dryRun": false, "lockAcquired": true, "lockBackend": "redis_and_pg_xact", "sqlState": "40P01"}'::jsonb
    );

    INSERT INTO public.audit_maintenance_runs (
        event_type, execution_status, worker_instance_id, started_at, operational_metadata
    ) VALUES (
        'audit.maintenance_heartbeat', 'succeeded', 'ci-role-check-worker-01', CURRENT_TIMESTAMP, '{}'::jsonb
    );

    v_bad_meta_payloads := ARRAY[
        '{"mode": {"password": "Secret"}}'::jsonb,
        '{"extra": {"api_key": "sk_test_123"}}'::jsonb,
        '{"api_key": "sk_test_123"}'::jsonb,
        '{"Api-Key": "sk_test_123"}'::jsonb,
        '{"Client_Secret": "super_secret"}'::jsonb,
        '{"access_token": "tok_123"}'::jsonb,
        '{"passwordHash": "argon2_hash"}'::jsonb,
        '{"database_url": "postgres://user:pass@host/db"}'::jsonb,
        '{"REDIS_URL": "rediss://:pass@redis:6380"}'::jsonb,
        '{"Set-Cookie": "sid=abc"}'::jsonb,
        '{"actor_email": "admin@mytravelroad.local"}'::jsonb,
        '{"ip_address": "192.0.2.50"}'::jsonb,
        '{"Batch_Limit": 500}'::jsonb,
        '{"mode": "Bearer eyJhbGciOiJIUzI1NiJ9.a.b"}'::jsonb,
        '{"sqlState": "postgres://u:p@h/db"}'::jsonb,
        '{"mode": "admin@mytravelroad.local"}'::jsonb,
        '{"phase": "192.0.2.50"}'::jsonb,
        '{"batchLimit": "500"}'::jsonb,
        '{"batchLimit": 1.5}'::jsonb,
        '{"durationMs": -1}'::jsonb,
        '{"skippedLocked": "true"}'::jsonb,
        '[]'::jsonb,
        '"raw-string"'::jsonb,
        '123'::jsonb,
        'null'::jsonb,
        jsonb_build_object('oversizedNote', repeat('A', 9000))
    ];

    FOREACH v_bad_meta IN ARRAY v_bad_meta_payloads LOOP
        v_constraint_rejected := FALSE;
        BEGIN
            INSERT INTO public.audit_maintenance_runs (
                event_type, execution_status, worker_instance_id, started_at, operational_metadata
            ) VALUES (
                'audit.maintenance_cycle', 'succeeded', 'bad-meta-worker', CURRENT_TIMESTAMP, v_bad_meta
            );
        EXCEPTION WHEN check_violation THEN
            v_constraint_rejected := TRUE;
        END;
        IF NOT v_constraint_rejected THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED (F2): audit_maintenance_runs accepted unsafe operational_metadata payload: %', v_bad_meta::text;
        END IF;
    END LOOP;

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

    -- 3c. Phase 10 SECURITY DEFINER lifecycle: started -> completed & started -> failed
    DECLARE
        v_lc_run_ok UUID;
        v_lc_run_fail UUID;
        v_lc_status VARCHAR(32);
        v_lc_err_code VARCHAR(64);
        v_lc_completed_at TIMESTAMPTZ(6);
        v_lc_started_at TIMESTAMPTZ(6);
        v_lc_rejected BOOLEAN;
    BEGIN
        SELECT s.run_id, s.execution_status, s.completed_at, s.started_at
        INTO v_lc_run_ok, v_lc_status, v_lc_completed_at, v_lc_started_at
        FROM public.start_audit_maintenance_run(
            'audit.maintenance_heartbeat',
            'role-check-worker-d2',
            '{"mode":"role_check","phase":"heartbeat"}'::jsonb,
            NULL
        ) AS s;

        IF v_lc_run_ok IS NULL OR v_lc_status IS DISTINCT FROM 'started' OR v_lc_completed_at IS NOT NULL THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED: start_audit_maintenance_run did not create started run with NULL completed_at!';
        END IF;

        SELECT c.execution_status, c.completed_at
        INTO v_lc_status, v_lc_completed_at
        FROM public.complete_audit_maintenance_run(
            v_lc_run_ok, 1, 5, 0, 0, 0, NULL, '{"exitCode":0,"durationMs":12}'::jsonb
        ) AS c;

        IF v_lc_status IS DISTINCT FROM 'completed' OR v_lc_completed_at IS NULL THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED: complete_audit_maintenance_run did not record terminal completed row!';
        END IF;

        -- Duplicate completion must fail cleanly (P0001)
        v_lc_rejected := FALSE;
        BEGIN
            PERFORM 1 FROM public.complete_audit_maintenance_run(v_lc_run_ok, 1, 5, 0, 0, 0, NULL, '{}'::jsonb);
        EXCEPTION WHEN raise_exception THEN
            v_lc_rejected := TRUE;
        END;
        IF NOT v_lc_rejected THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED: Duplicate complete_audit_maintenance_run on terminated run was not rejected!';
        END IF;

        -- Started -> failed transition
        SELECT s.run_id
        INTO v_lc_run_fail
        FROM public.start_audit_maintenance_run(
            'audit.maintenance_heartbeat',
            'role-check-worker-d2',
            '{"mode":"role_check","phase":"heartbeat"}'::jsonb,
            NULL
        ) AS s;

        SELECT f.execution_status, f.error_code
        INTO v_lc_status, v_lc_err_code
        FROM public.fail_audit_maintenance_run(
            v_lc_run_fail, 'ROLE_TEST_TRANSIENT_FAILURE', 0, 0, 0, 0, 0, NULL, '{"exitCode":1}'::jsonb
        ) AS f;

        IF v_lc_status IS DISTINCT FROM 'failed' OR v_lc_err_code IS DISTINCT FROM 'ROLE_TEST_TRANSIENT_FAILURE' THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED: fail_audit_maintenance_run did not record failed run with sanitized error_code!';
        END IF;

        -- Reopening failed run as started or completed must fail (P0001)
        v_lc_rejected := FALSE;
        BEGIN
            PERFORM 1 FROM public.start_audit_maintenance_run(
                'audit.maintenance_heartbeat',
                'role-check-worker-d2',
                '{}'::jsonb,
                v_lc_run_fail
            );
        EXCEPTION WHEN raise_exception THEN
            v_lc_rejected := TRUE;
        END;
        IF NOT v_lc_rejected THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED: start_audit_maintenance_run reopened a terminated run_id!';
        END IF;

        v_lc_rejected := FALSE;
        BEGIN
            PERFORM 1 FROM public.complete_audit_maintenance_run(v_lc_run_fail, 0, 0, 0, 0, 0, NULL, '{}'::jsonb);
        EXCEPTION WHEN raise_exception THEN
            v_lc_rejected := TRUE;
        END;
        IF NOT v_lc_rejected THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED: complete_audit_maintenance_run succeeded on failed run!';
        END IF;

        -- Orphaned completion for non-existent run_id must fail (P0001)
        v_lc_rejected := FALSE;
        BEGIN
            PERFORM 1 FROM public.complete_audit_maintenance_run(gen_random_uuid(), 0, 0, 0, 0, 0, NULL, '{}'::jsonb);
        EXCEPTION WHEN raise_exception THEN
            v_lc_rejected := TRUE;
        END;
        IF NOT v_lc_rejected THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED: orphaned complete_audit_maintenance_run did not raise P0001!';
        END IF;

        -- Mismatched event_type via direct INSERT for started run must fail (P0001)
        SELECT s.run_id, s.started_at
        INTO v_lc_run_fail, v_lc_started_at
        FROM public.start_audit_maintenance_run(
            'audit.maintenance_heartbeat',
            'role-check-worker-d2',
            '{}'::jsonb,
            NULL
        ) AS s;

        v_lc_rejected := FALSE;
        BEGIN
            INSERT INTO public.audit_maintenance_runs (
                run_id, event_type, execution_status, worker_instance_id, started_at, completed_at
            ) VALUES (
                v_lc_run_fail, 'audit.telemetry_purge_batch', 'completed', 'role-check-worker-d2', v_lc_started_at, clock_timestamp()
            );
        EXCEPTION WHEN raise_exception THEN
            v_lc_rejected := TRUE;
        END;
        IF NOT v_lc_rejected THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED: event_type mismatch on terminal transition was not blocked!';
        END IF;

        -- Unsafe / non-sanitized error_code via fail_audit_maintenance_run must fail (22023)
        v_lc_rejected := FALSE;
        BEGIN
            PERFORM 1 FROM public.fail_audit_maintenance_run(
                v_lc_run_fail, 'postgres://secret@host/db', 0, 0, 0, 0, 0, NULL, '{}'::jsonb
            );
        EXCEPTION WHEN invalid_parameter_value OR check_violation THEN
            v_lc_rejected := TRUE;
        END;
        IF NOT v_lc_rejected THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED: fail_audit_maintenance_run accepted raw URL as error_code!';
        END IF;

        -- Direct EXECUTE of trigger function must be denied (42501 / catalog check)
        IF has_function_privilege(current_user, 'public.trg_validate_audit_maintenance_run_transition()', 'EXECUTE') THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login unexpectedly holds EXECUTE on trigger function!';
        END IF;
        v_lc_rejected := FALSE;
        BEGIN
            EXECUTE 'SELECT public.trg_validate_audit_maintenance_run_transition()';
        EXCEPTION WHEN insufficient_privilege OR feature_not_supported THEN
            v_lc_rejected := TRUE;
        END;
        IF NOT v_lc_rejected THEN
            RAISE EXCEPTION 'ROLE CHECK FAILED: audit_maintenance_login was able to directly EXECUTE trigger function!';
        END IF;
    END;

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
