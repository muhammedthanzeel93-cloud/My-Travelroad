-- ==============================================================================
-- Live Role Isolation Test: auth_service_login (Real Authenticated Session)
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
    v_acc_id UUID := gen_random_uuid();
    v_denied BOOLEAN;
BEGIN
    IF current_user <> 'auth_service_login' OR session_user <> 'auth_service_login' THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: Expected session/current user "auth_service_login", got current_user="%", session_user="%"!',
            current_user, session_user;
    END IF;

    INSERT INTO public.accounts (id, email, type, role, status)
    VALUES (v_acc_id, 'r5_auth_session@mytravelroad.local', 'individual', 'traveler', 'active');

    INSERT INTO public.account_security_credentials (account_id, password_hash)
    VALUES (
        v_acc_id,
        '$argon2id$v=19$m=65536,t=3,p=4$dGVzdHNhbHQxMjM0NTY3OA$dGVzdGhhc2gxMjM0NTY3ODkwMTIzNDU2Nzg5MDEyMzQ'
    );

    PERFORM failed_login_attempts, locked_until
    FROM public.account_security_credentials
    WHERE account_id = v_acc_id
    FOR UPDATE;

    UPDATE public.account_security_credentials
    SET failed_login_attempts = 1
    WHERE account_id = v_acc_id;

    UPDATE public.accounts
    SET last_login_at = CURRENT_TIMESTAMP
    WHERE id = v_acc_id;

    INSERT INTO public.tourist_profiles (account_id, display_name, handle)
    VALUES (v_acc_id, 'R5 Auth Session User', 'r5_auth_session_1');

    v_denied := FALSE;
    BEGIN
        EXECUTE format('UPDATE public.accounts SET role = ''super_admin'' WHERE id = %L::uuid', v_acc_id);
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: auth_service_login unexpectedly mutated accounts.role!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE format('UPDATE public.accounts SET type = ''system'' WHERE id = %L::uuid', v_acc_id);
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: auth_service_login unexpectedly mutated accounts.type!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE format('DELETE FROM public.accounts WHERE id = %L::uuid', v_acc_id);
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: auth_service_login unexpectedly deleted from public.accounts!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.destination_locations LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: auth_service_login unexpectedly read public.destination_locations!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.audit_logs LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: auth_service_login unexpectedly read public.audit_logs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.audit_maintenance_runs LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: auth_service_login unexpectedly read public.audit_maintenance_runs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        PERFORM public.purge_eligible_audit_log_telemetry(10);
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: auth_service_login unexpectedly executed public.purge_eligible_audit_log_telemetry!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.audit_telemetry_purge_policy LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: auth_service_login unexpectedly read public.audit_telemetry_purge_policy!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'CREATE TABLE public._r5_unauth_auth_ddl (id INT)';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: auth_service_login unexpectedly created a table in schema public!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'ALTER TABLE public.accounts ADD COLUMN _r5_unauth INT';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: auth_service_login unexpectedly executed ALTER TABLE DDL on public.accounts!';
    END IF;

    RAISE NOTICE 'ROLE CHECK PASSED: auth_service_login live auth writes & privilege boundaries verified.';
END;
$$;

ROLLBACK;
