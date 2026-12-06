-- ==============================================================================
-- Live Role Isolation Test: app_user_login (Real Authenticated Session)
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

DO $$
DECLARE
    v_fixture_dest_id CONSTANT UUID := '11111111-1111-4111-8111-111111111102'::uuid;
    v_coords geography;
    v_postal VARCHAR(20);
    v_transit JSONB;
    v_addr TEXT;
    v_denied BOOLEAN;
BEGIN
    IF current_user <> 'app_user_login' OR session_user <> 'app_user_login' THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: Expected session/current user "app_user_login", got current_user="%", session_user="%"!',
            current_user, session_user;
    END IF;

    SELECT public_coordinates, postal_code, nearest_transit_hub, formatted_address
    INTO v_coords, v_postal, v_transit, v_addr
    FROM public.v_public_destination_locations
    WHERE destination_id = v_fixture_dest_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: app_user_login could not read seeded fixture row from v_public_destination_locations!';
    END IF;

    IF v_coords IS NOT NULL OR v_postal IS NOT NULL OR v_transit IS NOT NULL OR v_addr IS NOT NULL THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: app_user_login observed unmasked restricted fields on v_public_destination_locations!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.destination_locations LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: app_user_login unexpectedly read raw public.destination_locations!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.accounts LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: app_user_login unexpectedly read public.accounts!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.account_security_credentials LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: app_user_login unexpectedly read public.account_security_credentials!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.audit_logs LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: app_user_login unexpectedly read public.audit_logs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.audit_maintenance_runs LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: app_user_login unexpectedly read public.audit_maintenance_runs!';
    END IF;

    v_denied := FALSE;
    BEGIN
        PERFORM public.purge_eligible_audit_log_telemetry(10);
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: app_user_login unexpectedly executed public.purge_eligible_audit_log_telemetry!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'SELECT 1 FROM public.audit_telemetry_purge_policy LIMIT 1';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: app_user_login unexpectedly read public.audit_telemetry_purge_policy!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'CREATE TABLE public._r5_unauth_app_ddl (id INT)';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: app_user_login unexpectedly created a table in schema public!';
    END IF;

    v_denied := FALSE;
    BEGIN
        EXECUTE 'ALTER TABLE public.destinations ADD COLUMN _r5_unauth INT';
    EXCEPTION WHEN insufficient_privilege THEN
        v_denied := TRUE;
    END;
    IF NOT v_denied THEN
        RAISE EXCEPTION 'ROLE CHECK FAILED: app_user_login unexpectedly executed ALTER TABLE DDL on public.destinations!';
    END IF;

    RAISE NOTICE 'ROLE CHECK PASSED: app_user_login live authentication, view masking & boundary isolation verified.';
END;
$$;

ROLLBACK;
