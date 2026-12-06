-- ==============================================================================
-- My Travelroad - Complete Fail-Closed SQL Security & Role Isolation Suite
-- ==============================================================================
-- Executes Tests 1-16, Test 17A (catalog matrix), and Test 17B (mandatory live
-- SET LOCAL ROLE runtime & migration_owner DDL isolation verification).
--
-- IMPORTANT (FAIL-CLOSED GUARANTEE):
-- - Test 17B NEVER silently skips if the session role cannot switch into all 5
--   dedicated LOGIN identities (app_user_login, auth_service_login,
--   admin_service_login, audit_maintenance_login, migration_owner).
-- - For multi-session real LOGIN verification without superuser role switching,
--   run `npm run test:sql` with dedicated TEST_*_DATABASE_URL connections.
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

\ir partials/catalog_and_invariant_checks.sql

-- ------------------------------------------------------------------------------
-- Test 17B: Mandatory Fail-Closed Live Role-Isolation Execution
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_cat_id UUID := gen_random_uuid();
    v_dest_id UUID := gen_random_uuid();
    v_acc_id UUID := gen_random_uuid();
    v_log_id UUID := gen_random_uuid();
    v_sweep_log_id UUID := gen_random_uuid();
    v_can_switch_all BOOLEAN;
    v_denied BOOLEAN;
    v_postal VARCHAR(20);
    v_addr TEXT;
    v_cnt BIGINT;
    v_row_cnt INT;
BEGIN
    SELECT (
        rolsuper OR (
            pg_has_role(current_user, 'app_user_login', 'SET')
            AND pg_has_role(current_user, 'auth_service_login', 'SET')
            AND pg_has_role(current_user, 'admin_service_login', 'SET')
            AND pg_has_role(current_user, 'audit_maintenance_login', 'SET')
            AND pg_has_role(current_user, 'migration_owner', 'SET')
        )
    )
    INTO v_can_switch_all
    FROM pg_roles WHERE rolname = current_user;

    IF NOT COALESCE(v_can_switch_all, FALSE) THEN
        RAISE EXCEPTION 'TEST 17B FAILED (FAIL-CLOSED): Session user "%" cannot switch to all 5 required LOGIN identities for live runtime/DDL isolation probes. Execute "npm run test:sql" using real per-role TEST_*_DATABASE_URL connections (or execute verification_tests.sql from a privileged bootstrap test session).',
            current_user;
    END IF;

    -- Ephemeral fixture within rolled-back transaction
    INSERT INTO destination_categories (id, slug, name, short_label, description, icon_key)
    VALUES (v_cat_id, 'r5-rt-cat', 'R5 Runtime Cat', 'R5Cat', 'Live role check', 'shield');

    INSERT INTO destinations (id, slug, title, short_description, full_description, primary_category_id, publication_status)
    VALUES (v_dest_id, 'r5-rt-dest', 'R5 Runtime Site', 'Short', 'Full', v_cat_id, 'published');

    INSERT INTO destination_locations (
        destination_id, coordinates, is_restricted, restriction_reason,
        public_approximate_centroid, public_approximate_display_name,
        formatted_address, locality, taluk_or_subdivision, district, state_or_province, country_code,
        postal_code, nearest_transit_hub
    ) VALUES (
        v_dest_id,
        ST_SetSRID(ST_MakePoint(76.2234, 11.2789), 4326)::geography,
        TRUE, 'tribal_settlement', NULL, 'Buffer Area',
        'Hidden Address 99', 'Hidden', 'Nilambur', 'Malappuram', 'Kerala', 'IN',
        '679999', '{"type":"bus_terminal","name":"Hidden Stop"}'::jsonb
    );

    -- 1. app_user_login: view succeeds & masks; raw table read, CREATE TABLE, and ALTER TABLE fail
    EXECUTE 'SET LOCAL ROLE app_user_login';
    BEGIN
        SELECT postal_code, formatted_address INTO v_postal, v_addr
        FROM public.v_public_destination_locations
        WHERE destination_id = v_dest_id;

        IF v_postal IS NOT NULL OR v_addr IS NOT NULL THEN
            RAISE EXCEPTION 'TEST 17B FAILED: app_user_login view query exposed restricted metadata!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'SELECT 1 FROM public.destination_locations LIMIT 1';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: app_user_login read raw destination_locations!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'CREATE TABLE public._r5_unauth_app_ddl (id INT)';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: app_user_login created table in schema public!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'ALTER TABLE public.destinations ADD COLUMN _r5_unauth INT';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: app_user_login executed ALTER TABLE DDL on destinations!';
        END IF;
    EXCEPTION WHEN OTHERS THEN
        EXECUTE 'RESET ROLE';
        RAISE;
    END;
    EXECUTE 'RESET ROLE';

    -- 2. auth_service_login: registration + lockout update succeed; role/type/DDL denied
    EXECUTE 'SET LOCAL ROLE auth_service_login';
    BEGIN
        INSERT INTO public.accounts (id, email, type, role, status)
        VALUES (v_acc_id, 'r5_auth_rt@mytravelroad.local', 'individual', 'traveler', 'active');

        INSERT INTO public.account_security_credentials (account_id, password_hash)
        VALUES (v_acc_id, '$argon2id$v=19$m=65536,t=3,p=4$dGVzdHNhbHQxMjM0NTY3OA$dGVzdGhhc2gxMjM0NTY3ODkwMTIzNDU2Nzg5MDEyMzQ');

        PERFORM failed_login_attempts, locked_until
        FROM public.account_security_credentials
        WHERE account_id = v_acc_id
        FOR UPDATE;

        UPDATE public.account_security_credentials
        SET failed_login_attempts = 1
        WHERE account_id = v_acc_id;

        INSERT INTO public.tourist_profiles (account_id, display_name, handle)
        VALUES (v_acc_id, 'R5 Auth User', 'r5_auth_rt_1');

        v_denied := FALSE;
        BEGIN
            EXECUTE format('UPDATE public.accounts SET role = ''super_admin'' WHERE id = %L::uuid', v_acc_id);
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: auth_service_login escalated accounts.role!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE format('UPDATE public.accounts SET type = ''system'' WHERE id = %L::uuid', v_acc_id);
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: auth_service_login mutated accounts.type!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'ALTER TABLE public.accounts ADD COLUMN _r5_unauth INT';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: auth_service_login executed ALTER TABLE DDL on accounts!';
        END IF;
    EXCEPTION WHEN OTHERS THEN
        EXECUTE 'RESET ROLE';
        RAISE;
    END;
    EXECUTE 'RESET ROLE';

    -- 3. admin_service_login: unmasked location read & audit append succeed; credentials/audit mutation/DDL denied
    EXECUTE 'SET LOCAL ROLE admin_service_login';
    BEGIN
        SELECT formatted_address INTO v_addr
        FROM public.destination_locations
        WHERE destination_id = v_dest_id;

        IF v_addr IS DISTINCT FROM 'Hidden Address 99' THEN
            RAISE EXCEPTION 'TEST 17B FAILED: admin_service_login could not read authorized raw destination_locations!';
        END IF;

        INSERT INTO public.audit_logs (id, actor_account_id, actor_role, action, entity_type, entity_id)
        VALUES (v_log_id, '00000000-0000-4000-8000-000000000001'::uuid, 'super_admin', 'R5_ADMIN_CHECK', 'destination', v_dest_id::text);

        INSERT INTO public.audit_log_telemetry (audit_log_id, actor_email, retention_expires_at, is_anonymized)
        VALUES (v_log_id, 'retention@mytravelroad.local', CURRENT_TIMESTAMP - INTERVAL '1 day', FALSE);

        v_denied := FALSE;
        BEGIN
            EXECUTE 'SELECT password_hash FROM public.account_security_credentials LIMIT 1';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: admin_service_login read account_security_credentials!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'DELETE FROM public.audit_logs WHERE false';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: admin_service_login holds DELETE on audit_logs!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'DELETE FROM public.audit_log_telemetry WHERE false';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: admin_service_login holds DELETE on audit_log_telemetry!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'ALTER TABLE public.destination_locations ADD COLUMN _r5_unauth INT';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: admin_service_login executed ALTER TABLE DDL!';
        END IF;
    EXCEPTION WHEN OTHERS THEN
        EXECUTE 'RESET ROLE';
        RAISE;
    END;
    EXECUTE 'RESET ROLE';

    -- 4. audit_maintenance_login: telemetry retention lifecycle & audit_maintenance_runs succeed;
    --    audit_logs read/insert/mutation, v_domain_audit_logs read, retention_expires_at update, accounts & DDL denied
    EXECUTE 'SET LOCAL ROLE audit_maintenance_login';
    BEGIN
        UPDATE public.audit_log_telemetry
        SET is_anonymized = TRUE,
            actor_email = NULL,
            ip_address = NULL,
            user_agent = NULL,
            anonymized_at = CURRENT_TIMESTAMP
        WHERE audit_log_id = v_log_id;
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        IF v_row_cnt <> 1 THEN
            RAISE EXCEPTION 'TEST 17B FAILED: audit_maintenance_login anonymized % telemetry rows instead of 1!', v_row_cnt;
        END IF;

        v_denied := FALSE;
        BEGIN
            DELETE FROM public.audit_log_telemetry WHERE audit_log_id = v_log_id;
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED (F1): audit_maintenance_login unexpectedly holds direct DELETE on audit_log_telemetry!';
        END IF;

        v_denied := FALSE;
        BEGIN
            PERFORM public.purge_eligible_audit_log_telemetry(100);
        EXCEPTION WHEN raise_exception THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED (F1): purge_eligible_audit_log_telemetry succeeded while policy was disabled/unapproved!';
        END IF;

        v_denied := FALSE;
        BEGIN
            INSERT INTO public.audit_maintenance_runs (
                event_type, execution_status, worker_instance_id, started_at, operational_metadata
            ) VALUES (
                'audit.maintenance_cycle', 'succeeded', 'test17b-bad-meta', CURRENT_TIMESTAMP, '{"secret_key":"leak"}'::jsonb
            );
        EXCEPTION WHEN check_violation THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED (F2): audit_maintenance_runs accepted unsafe operational_metadata!';
        END IF;

        INSERT INTO public.audit_maintenance_runs (
            id, event_type, execution_status, worker_instance_id, started_at, completed_at, batches_processed, rows_scanned, rows_anonymized, rows_purged, operational_metadata
        ) VALUES (
            v_sweep_log_id, 'audit.telemetry_anonymize_batch', 'succeeded', 'test17b-worker', CURRENT_TIMESTAMP - INTERVAL '1 second', CURRENT_TIMESTAMP, 1, 1, 1, 0, '{"mode":"role_check","batchLimit":500}'::jsonb
        );

        v_denied := FALSE;
        BEGIN
            INSERT INTO public.audit_logs (id, actor_account_id, actor_role, action, entity_type, entity_id)
            VALUES (v_sweep_log_id, '00000000-0000-4000-8000-000000000001'::uuid, 'super_admin', 'R5_RETENTION_CHECK', 'telemetry', v_sweep_log_id::text);
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: audit_maintenance_login unexpectedly holds INSERT on audit_logs!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'SELECT 1 FROM public.v_domain_audit_logs LIMIT 1';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: audit_maintenance_login unexpectedly holds SELECT on v_domain_audit_logs!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'UPDATE public.audit_log_telemetry SET retention_expires_at = CURRENT_TIMESTAMP WHERE false';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: audit_maintenance_login unexpectedly modified retention_expires_at!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'DELETE FROM public.audit_maintenance_runs WHERE false';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: audit_maintenance_login holds DELETE on audit_maintenance_runs!';
        END IF;

        v_denied := FALSE;
        BEGIN
            INSERT INTO public.audit_log_telemetry (audit_log_id, actor_email, retention_expires_at, is_anonymized)
            VALUES (v_sweep_log_id, 'unauthorized_insert@mytravelroad.local', CURRENT_TIMESTAMP + INTERVAL '1 day', FALSE);
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: audit_maintenance_login unexpectedly holds INSERT on audit_log_telemetry!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'SELECT 1 FROM public.accounts LIMIT 1';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: audit_maintenance_login read accounts!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'DELETE FROM public.audit_logs WHERE false';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: audit_maintenance_login holds DELETE on audit_logs!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'CREATE TABLE public._r5_unauth_audit_ddl (id INT)';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: audit_maintenance_login created table in schema public!';
        END IF;

        v_denied := FALSE;
        BEGIN
            EXECUTE 'ALTER TABLE public.audit_log_telemetry ADD COLUMN _r5_unauth INT';
        EXCEPTION WHEN insufficient_privilege THEN
            v_denied := TRUE;
        END;
        IF NOT v_denied THEN
            RAISE EXCEPTION 'TEST 17B FAILED: audit_maintenance_login executed ALTER TABLE DDL!';
        END IF;
    EXCEPTION WHEN OTHERS THEN
        EXECUTE 'RESET ROLE';
        RAISE;
    END;
    EXECUTE 'RESET ROLE';

    -- 4b. Test 17B Purge Eligibility Boundary Proof (F1: 4 negative cohorts blocked + 1 eligible row purged)
    DECLARE
        v_c1_not_anon UUID := gen_random_uuid();
        v_c2_null_anon_at UUID := gen_random_uuid();
        v_c3_in_grace UUID := gen_random_uuid();
        v_c4_policy_unexpired UUID := gen_random_uuid();
        v_c5_eligible UUID := gen_random_uuid();
        v_purged_cnt INT;
        v_remaining_ineligible INT;
        v_eligible_still_present BOOLEAN;
        v_parent_logs_cnt INT;
    BEGIN
        INSERT INTO public.audit_logs (id, actor_account_id, actor_role, action, entity_type, entity_id)
        VALUES
            (v_c1_not_anon, '00000000-0000-4000-8000-000000000001'::uuid, 'super_admin', 'R8_COHORT_1', 'telemetry', v_c1_not_anon::text),
            (v_c2_null_anon_at, '00000000-0000-4000-8000-000000000001'::uuid, 'super_admin', 'R8_COHORT_2', 'telemetry', v_c2_null_anon_at::text),
            (v_c3_in_grace, '00000000-0000-4000-8000-000000000001'::uuid, 'super_admin', 'R8_COHORT_3', 'telemetry', v_c3_in_grace::text),
            (v_c4_policy_unexpired, '00000000-0000-4000-8000-000000000001'::uuid, 'super_admin', 'R8_COHORT_4', 'telemetry', v_c4_policy_unexpired::text),
            (v_c5_eligible, '00000000-0000-4000-8000-000000000001'::uuid, 'super_admin', 'R8_COHORT_5', 'telemetry', v_c5_eligible::text);

        INSERT INTO public.audit_log_telemetry (audit_log_id, retention_expires_at, is_anonymized, anonymized_at)
        VALUES
            (v_c1_not_anon, CURRENT_TIMESTAMP - INTERVAL '40 days', FALSE, NULL),
            (v_c2_null_anon_at, CURRENT_TIMESTAMP - INTERVAL '40 days', TRUE, NULL),
            (v_c3_in_grace, CURRENT_TIMESTAMP - INTERVAL '40 days', TRUE, CURRENT_TIMESTAMP - INTERVAL '5 days'),
            (v_c4_policy_unexpired, CURRENT_TIMESTAMP + INTERVAL '10 days', TRUE, CURRENT_TIMESTAMP - INTERVAL '40 days'),
            (v_c5_eligible, CURRENT_TIMESTAMP - INTERVAL '40 days', TRUE, CURRENT_TIMESTAMP - INTERVAL '40 days');

        UPDATE public.audit_telemetry_purge_policy
        SET purge_enabled = TRUE, purge_grace_days = 30
        WHERE id = 1;

        EXECUTE 'SET LOCAL ROLE audit_maintenance_login';
        BEGIN
            SELECT public.purge_eligible_audit_log_telemetry(100) INTO v_purged_cnt;
            IF v_purged_cnt <> 1 THEN
                RAISE EXCEPTION 'TEST 17B FAILED (F1): Expected exactly 1 eligible telemetry row purged, got %!', v_purged_cnt;
            END IF;

            SELECT COUNT(*) INTO v_remaining_ineligible
            FROM public.audit_log_telemetry
            WHERE audit_log_id IN (v_c1_not_anon, v_c2_null_anon_at, v_c3_in_grace, v_c4_policy_unexpired);
            IF v_remaining_ineligible <> 4 THEN
                RAISE EXCEPTION 'TEST 17B FAILED (F1): Expected all 4 ineligible cohorts preserved, found %!', v_remaining_ineligible;
            END IF;

            SELECT EXISTS (SELECT 1 FROM public.audit_log_telemetry WHERE audit_log_id = v_c5_eligible)
            INTO v_eligible_still_present;
            IF v_eligible_still_present THEN
                RAISE EXCEPTION 'TEST 17B FAILED (F1): Eligible telemetry row was not purged!';
            END IF;
        EXCEPTION WHEN OTHERS THEN
            EXECUTE 'RESET ROLE';
            RAISE;
        END;
        EXECUTE 'RESET ROLE';

        SELECT COUNT(*) INTO v_parent_logs_cnt
        FROM public.audit_logs
        WHERE id IN (v_c1_not_anon, v_c2_null_anon_at, v_c3_in_grace, v_c4_policy_unexpired, v_c5_eligible);
        IF v_parent_logs_cnt <> 5 THEN
            RAISE EXCEPTION 'TEST 17B FAILED (F1): Immutable parent audit_logs rows altered by telemetry purge (count=%)!', v_parent_logs_cnt;
        END IF;
    END;

    -- 5. migration_owner: non-superuser CREATE / ALTER / DROP DDL succeeds
    EXECUTE 'SET LOCAL ROLE migration_owner';
    BEGIN
        EXECUTE 'CREATE TABLE public._r5_migration_owner_ddl_smoke (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), label TEXT NOT NULL)';
        EXECUTE 'ALTER TABLE public._r5_migration_owner_ddl_smoke ADD COLUMN checked_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP';
        EXECUTE 'DROP TABLE public._r5_migration_owner_ddl_smoke';
        EXECUTE 'ALTER TABLE public.destinations ADD COLUMN _r5_probe TEXT NULL';
        EXECUTE 'ALTER TABLE public.destinations DROP COLUMN _r5_probe';
    EXCEPTION WHEN OTHERS THEN
        EXECUTE 'RESET ROLE';
        RAISE;
    END;
    EXECUTE 'RESET ROLE';

    RAISE NOTICE 'Test 17B PASSED: All 5 dedicated LOGIN role isolation & DDL probes executed and passed.';
END;
$$;

DO $$
BEGIN
    RAISE NOTICE '==============================================================================';
    RAISE NOTICE 'ALL 17 DATABASE TESTS PASSED SUCCESSFULLY (INCLUDING FAIL-CLOSED LIVE ROLES)!';
    RAISE NOTICE '==============================================================================';
END;
$$;

ROLLBACK;
