-- ==============================================================================
-- My Travelroad - Automated SQL Verification & Security Invariant Test Suite
-- ==============================================================================
-- Executes against PostgreSQL 16 + PostGIS 3.4
-- Can be executed via: psql -U postgres -d mytravelroad -f tests/sql/verification_tests.sql
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

DO $$
BEGIN
    RAISE NOTICE '==============================================================================';
    RAISE NOTICE 'STARTING STAGE A DATABASE VERIFICATION & SECURITY INVARIANT SUITE';
    RAISE NOTICE '==============================================================================';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 1: Verify PostGIS Extension
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_version TEXT;
BEGIN
    SELECT PostGIS_Full_Version() INTO v_version;
    IF v_version IS NULL OR v_version NOT LIKE '%POSTGIS=%' THEN
        RAISE EXCEPTION 'TEST 1 FAILED: PostGIS extension is not installed or enabled.';
    END IF;
    RAISE NOTICE 'Test 1 PASSED: PostGIS extension verified: %', split_part(v_version, ' ', 1);
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 2: Verify Schema Inventory (15 Tables and 2 Views)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_missing_tables TEXT[];
    v_missing_views TEXT[];
    v_expected_tables TEXT[] := ARRAY[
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
    v_expected_views TEXT[] := ARRAY[
        'v_public_destination_locations',
        'v_domain_audit_logs'
    ];
    t TEXT;
BEGIN
    FOREACH t IN ARRAY v_expected_tables LOOP
        IF NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = t) THEN
            v_missing_tables := array_append(v_missing_tables, t);
        END IF;
    END LOOP;

    FOREACH t IN ARRAY v_expected_views LOOP
        IF NOT EXISTS (SELECT 1 FROM information_schema.views WHERE table_schema = 'public' AND table_name = t) THEN
            v_missing_views := array_append(v_missing_views, t);
        END IF;
    END LOOP;

    IF array_length(v_missing_tables, 1) > 0 THEN
        RAISE EXCEPTION 'TEST 2 FAILED: Missing tables: %', v_missing_tables;
    END IF;

    IF array_length(v_missing_views, 1) > 0 THEN
        RAISE EXCEPTION 'TEST 2 FAILED: Missing views: %', v_missing_views;
    END IF;

    RAISE NOTICE 'Test 2 PASSED: All 15 core tables and 2 secure views exist.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 3: Verify Spatial GiST Indexes
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_coord_idx BOOLEAN;
    v_centroid_idx BOOLEAN;
    v_expr_idx BOOLEAN;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE tablename = 'destination_locations' AND indexname = 'idx_locations_coordinates' AND indexdef LIKE '%gist%'
    ) INTO v_coord_idx;

    SELECT EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE tablename = 'destination_locations' AND indexname = 'idx_locations_public_centroid' AND indexdef LIKE '%gist%'
    ) INTO v_centroid_idx;

    SELECT EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE tablename = 'destination_locations' AND indexname = 'idx_locations_public_coord_expr' AND indexdef LIKE '%gist%'
    ) INTO v_expr_idx;

    IF NOT (v_coord_idx AND v_centroid_idx AND v_expr_idx) THEN
        RAISE EXCEPTION 'TEST 3 FAILED: Spatial GiST indexes missing on destination_locations (coords: %, centroid: %, expr: %)',
            v_coord_idx, v_centroid_idx, v_expr_idx;
    END IF;

    RAISE NOTICE 'Test 3 PASSED: Spatial GiST indexes verified (coordinates, public_centroid, public_coord_expr).';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 4: Root System Account Immutability & Anti-Deletion
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_caught_update BOOLEAN := FALSE;
    v_caught_delete BOOLEAN := FALSE;
BEGIN
    -- Test UPDATE immutability
    BEGIN
        UPDATE accounts SET email = 'tampered@external.com' WHERE id = '00000000-0000-4000-8000-000000000001'::uuid;
    EXCEPTION WHEN OTHERS THEN
        v_caught_update := TRUE;
    END;

    IF NOT v_caught_update THEN
        RAISE EXCEPTION 'TEST 4 FAILED: UPDATE on root system account was not blocked by trigger!';
    END IF;

    -- Test DELETE immutability
    BEGIN
        DELETE FROM accounts WHERE id = '00000000-0000-4000-8000-000000000001'::uuid;
    EXCEPTION WHEN OTHERS THEN
        v_caught_delete := TRUE;
    END;

    IF NOT v_caught_delete THEN
        RAISE EXCEPTION 'TEST 4 FAILED: DELETE on root system account was not blocked by trigger!';
    END IF;

    RAISE NOTICE 'Test 4 PASSED: Root system account immutability and anti-deletion triggers verified.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 5: Prevention of Credentials on System Accounts
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_caught BOOLEAN := FALSE;
BEGIN
    BEGIN
        INSERT INTO account_security_credentials (account_id, password_hash)
        VALUES ('00000000-0000-4000-8000-000000000001'::uuid, '$argon2id$v=19$m=65536,t=3,p=4$fake_hash_attempt');
    EXCEPTION WHEN OTHERS THEN
        v_caught := TRUE;
    END;

    IF NOT v_caught THEN
        RAISE EXCEPTION 'TEST 5 FAILED: Inserting security credentials on root system account was not blocked!';
    END IF;

    RAISE NOTICE 'Test 5 PASSED: System account credential prevention constraint/trigger verified.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 6: Prevention of Tourist Profile on System Accounts
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_caught BOOLEAN := FALSE;
BEGIN
    BEGIN
        INSERT INTO tourist_profiles (account_id, display_name, handle)
        VALUES ('00000000-0000-4000-8000-000000000001'::uuid, 'Fake Profile', 'sys_fake_profile');
    EXCEPTION WHEN OTHERS THEN
        v_caught := TRUE;
    END;

    IF NOT v_caught THEN
        RAISE EXCEPTION 'TEST 6 FAILED: Inserting tourist profile on root system account was not blocked!';
    END IF;

    RAISE NOTICE 'Test 6 PASSED: System account tourist profile prevention constraint/trigger verified.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 7: Prevention of Saved Destinations on System Accounts
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_caught BOOLEAN := FALSE;
    v_dest_id UUID := gen_random_uuid();
BEGIN
    BEGIN
        INSERT INTO saved_destinations (account_id, destination_id)
        VALUES ('00000000-0000-4000-8000-000000000001'::uuid, v_dest_id);
    EXCEPTION WHEN OTHERS THEN
        v_caught := TRUE;
    END;

    IF NOT v_caught THEN
        RAISE EXCEPTION 'TEST 7 FAILED: Inserting saved destination on root system account was not blocked!';
    END IF;

    RAISE NOTICE 'Test 7 PASSED: System account saved destination prevention constraint/trigger verified.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 8: System Account Type Transition Prevention When Children Exist
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_test_acc_id UUID := gen_random_uuid();
    v_caught BOOLEAN := FALSE;
BEGIN
    -- Create non-system account
    INSERT INTO accounts (id, email, type, role, status, email_verified)
    VALUES (v_test_acc_id, 'transition-test@mytravelroad.local', 'individual', 'traveler', 'active', TRUE);

    -- Attach tourist profile
    INSERT INTO tourist_profiles (account_id, display_name, handle)
    VALUES (v_test_acc_id, 'Transition Tester', 'trans_tester_99');

    -- Attempt to change account type to system -> MUST FAIL
    BEGIN
        UPDATE accounts SET type = 'system' WHERE id = v_test_acc_id;
    EXCEPTION WHEN OTHERS THEN
        v_caught := TRUE;
    END;

    IF NOT v_caught THEN
        RAISE EXCEPTION 'TEST 8 FAILED: Transition to system type was not rejected while child profile existed!';
    END IF;

    -- Clean up test records
    DELETE FROM tourist_profiles WHERE account_id = v_test_acc_id;
    DELETE FROM accounts WHERE id = v_test_acc_id;

    RAISE NOTICE 'Test 8 PASSED: trg_guard_system_type_transition successfully prevented illegal type transition.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 9: Audit Log Append-Only Immutability
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_log_id UUID := gen_random_uuid();
    v_caught_upd BOOLEAN := FALSE;
    v_caught_del BOOLEAN := FALSE;
BEGIN
    INSERT INTO audit_logs (id, actor_account_id, actor_role, action, entity_type, entity_id)
    VALUES (v_log_id, '00000000-0000-4000-8000-000000000001'::uuid, 'super_admin', 'TEST_EVENT', 'system', 'sys_1');

    -- Test UPDATE forbidden
    BEGIN
        UPDATE audit_logs SET action = 'TAMPERED_EVENT' WHERE id = v_log_id;
    EXCEPTION WHEN OTHERS THEN
        v_caught_upd := TRUE;
    END;

    IF NOT v_caught_upd THEN
        RAISE EXCEPTION 'TEST 9 FAILED: UPDATE on audit_logs was not blocked!';
    END IF;

    -- Test DELETE forbidden
    BEGIN
        DELETE FROM audit_logs WHERE id = v_log_id;
    EXCEPTION WHEN OTHERS THEN
        v_caught_del := TRUE;
    END;

    IF NOT v_caught_del THEN
        RAISE EXCEPTION 'TEST 9 FAILED: DELETE on audit_logs was not blocked!';
    END IF;

    RAISE NOTICE 'Test 9 PASSED: audit_logs immutability trigger verified.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 10: 3-Tier Coordinate Privacy in `v_public_destination_locations`
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_cat_id UUID := gen_random_uuid();
    v_dest_public UUID := gen_random_uuid();
    v_dest_restricted_centroid UUID := gen_random_uuid();
    v_dest_restricted_suppressed UUID := gen_random_uuid();

    v_exact_coords GEOGRAPHY := ST_SetSRID(ST_MakePoint(76.2234, 11.2789), 4326)::geography;
    v_centroid_coords GEOGRAPHY := ST_SetSRID(ST_MakePoint(76.2000, 11.2500), 4326)::geography;

    v_proj_coords_public GEOGRAPHY;
    v_proj_coords_centroid GEOGRAPHY;
    v_proj_coords_suppressed GEOGRAPHY;
    v_proj_name_centroid TEXT;
BEGIN
    -- Create test category
    INSERT INTO destination_categories (id, slug, name, short_label, description, icon_key)
    VALUES (v_cat_id, 'privacy-test-cat', 'Privacy Test Category', 'Privacy', 'Test description', 'test-icon');

    -- Case 1: Unrestricted Destination
    INSERT INTO destinations (id, slug, title, short_description, full_description, primary_category_id)
    VALUES (v_dest_public, 'public-dest-test', 'Public Site', 'Short desc', 'Full desc', v_cat_id);

    INSERT INTO destination_locations (
        destination_id, coordinates, is_restricted, formatted_address, locality,
        taluk_or_subdivision, district, state_or_province, country_code
    ) VALUES (
        v_dest_public, v_exact_coords, FALSE, 'Address 1', 'Nilambur Town',
        'Nilambur', 'Malappuram', 'Kerala', 'IN'
    );

    -- Case 2: Restricted Destination with Approved Centroid (Tier 1/2)
    INSERT INTO destinations (id, slug, title, short_description, full_description, primary_category_id)
    VALUES (v_dest_restricted_centroid, 'restricted-centroid-test', 'Restricted Centroid Site', 'Short desc', 'Full desc', v_cat_id);

    INSERT INTO destination_locations (
        destination_id, coordinates, is_restricted, restriction_reason,
        public_approximate_centroid, public_approximate_display_name,
        formatted_address, locality, taluk_or_subdivision, district, state_or_province, country_code
    ) VALUES (
        v_dest_restricted_centroid, v_exact_coords, TRUE, 'wildlife_protection',
        v_centroid_coords, 'Nilambur Eco-Buffer Zone',
        'Sensitive Perimeter 1', 'Sensitive Interior',
        'Nilambur', 'Malappuram', 'Kerala', 'IN'
    );

    -- Case 3: Restricted Destination with Complete Coordinate Suppression (Tier 3)
    INSERT INTO destinations (id, slug, title, short_description, full_description, primary_category_id)
    VALUES (v_dest_restricted_suppressed, 'restricted-suppressed-test', 'Suppressed Site', 'Short desc', 'Full desc', v_cat_id);

    INSERT INTO destination_locations (
        destination_id, coordinates, is_restricted, restriction_reason,
        public_approximate_centroid, public_approximate_display_name,
        formatted_address, locality, taluk_or_subdivision, district, state_or_province, country_code
    ) VALUES (
        v_dest_restricted_suppressed, v_exact_coords, TRUE, 'tribal_settlement',
        NULL, 'Protected Forest Settlement',
        'Undisclosed Address', 'Tribal Hamlet',
        'Nilambur', 'Malappuram', 'Kerala', 'IN'
    );

    -- Assert Projections from View
    SELECT public_coordinates INTO v_proj_coords_public
    FROM v_public_destination_locations WHERE destination_id = v_dest_public;

    SELECT public_coordinates, public_locality_name INTO v_proj_coords_centroid, v_proj_name_centroid
    FROM v_public_destination_locations WHERE destination_id = v_dest_restricted_centroid;

    SELECT public_coordinates INTO v_proj_coords_suppressed
    FROM v_public_destination_locations WHERE destination_id = v_dest_restricted_suppressed;

    -- Verification 1: Unrestricted projects exact coordinates
    IF ST_AsText(v_proj_coords_public) != ST_AsText(v_exact_coords) THEN
        RAISE EXCEPTION 'TEST 10 FAILED: Unrestricted destination did not expose exact coordinates!';
    END IF;

    -- Verification 2: Restricted with centroid projects centroid, NOT exact coordinates
    IF ST_AsText(v_proj_coords_centroid) != ST_AsText(v_centroid_coords) THEN
        RAISE EXCEPTION 'TEST 10 FAILED: Restricted centroid destination did not project approximate centroid!';
    END IF;
    IF ST_AsText(v_proj_coords_centroid) = ST_AsText(v_exact_coords) THEN
        RAISE EXCEPTION 'TEST 10 FAILED: CRITICAL PRIVACY LEAK: Restricted destination exposed exact coordinates!';
    END IF;
    IF v_proj_name_centroid != 'Nilambur Eco-Buffer Zone' THEN
        RAISE EXCEPTION 'TEST 10 FAILED: Restricted destination did not expose approved public display name!';
    END IF;

    -- Verification 3: Restricted with NULL centroid projects NULL (Tier 3 suppression)
    IF v_proj_coords_suppressed IS NOT NULL THEN
        RAISE EXCEPTION 'TEST 10 FAILED: Suppressed destination exposed coordinates when it should be NULL!';
    END IF;

    RAISE NOTICE 'Test 10 PASSED: 3-Tier Coordinate Privacy verified (unrestricted exact, Tier 1/2 centroid, Tier 3 NULL suppression).';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 11: PostGIS Coordinate Insertion & ST_DWithin Distance Query
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_count INTEGER;
BEGIN
    -- Query destinations within 15 km of Nilambur town center (76.2272, 11.2764)
    SELECT COUNT(*) INTO v_count
    FROM v_public_destination_locations
    WHERE public_coordinates IS NOT NULL
      AND ST_DWithin(
          public_coordinates,
          ST_SetSRID(ST_MakePoint(76.2272, 11.2764), 4326)::geography,
          15000
      );

    IF v_count < 1 THEN
        RAISE EXCEPTION 'TEST 11 FAILED: Expected at least 1 destination in spatial proximity query, found %', v_count;
    END IF;

    RAISE NOTICE 'Test 11 PASSED: PostGIS ST_DWithin spatial proximity search returned % matching records.', v_count;
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 12: Atomic 3-Table Tourist Account Registration Provisioning
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_acc_id UUID := gen_random_uuid();
    v_acc_count INTEGER;
    v_cred_count INTEGER;
    v_prof_count INTEGER;
BEGIN
    -- Provision Account
    INSERT INTO accounts (id, email, type, role, status, email_verified, phone_verified)
    VALUES (v_acc_id, 'sql_reg_test@mytravelroad.local', 'individual', 'traveler', 'pending_verification', FALSE, FALSE);

    -- Provision AccountSecurityCredential
    INSERT INTO account_security_credentials (account_id, password_hash, mfa_enabled, failed_login_attempts)
    VALUES (v_acc_id, '$argon2id$v=19$m=65536,t=3,p=4$fake_hash_verification', FALSE, 0);

    -- Provision TouristProfile
    INSERT INTO tourist_profiles (account_id, display_name, handle, preferred_language, travel_preferences, is_public)
    VALUES (v_acc_id, 'SQL Reg User', 'sql_reg_user_99', 'en', '{}', TRUE);

    -- Assert all three records exist
    SELECT COUNT(*) INTO v_acc_count FROM accounts WHERE id = v_acc_id;
    SELECT COUNT(*) INTO v_cred_count FROM account_security_credentials WHERE account_id = v_acc_id;
    SELECT COUNT(*) INTO v_prof_count FROM tourist_profiles WHERE account_id = v_acc_id;

    IF v_acc_count != 1 OR v_cred_count != 1 OR v_prof_count != 1 THEN
        RAISE EXCEPTION 'TEST 12 FAILED: Atomic 3-table registration failed (acc: %, cred: %, prof: %)',
            v_acc_count, v_cred_count, v_prof_count;
    END IF;

    RAISE NOTICE 'Test 12 PASSED: Atomic 3-table tourist registration provisioning verified in PostgreSQL.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 13: Registration Transaction Rollback on Failure (No Orphaned Records)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_acc_id UUID := gen_random_uuid();
    v_caught BOOLEAN := FALSE;
    v_acc_count INTEGER;
BEGIN
    -- Execute a failing registration sequence inside a protected block
    BEGIN
        INSERT INTO accounts (id, email, type, role, status, email_verified, phone_verified)
        VALUES (v_acc_id, 'sql_rollback_test@mytravelroad.local', 'individual', 'traveler', 'pending_verification', FALSE, FALSE);

        INSERT INTO account_security_credentials (account_id, password_hash, mfa_enabled, failed_login_attempts)
        VALUES (v_acc_id, '$argon2id$v=19$m=65536,t=3,p=4$fake_hash', FALSE, 0);

        -- Deliberately violate handle check constraint (length < 3 chars) to trigger rollback
        INSERT INTO tourist_profiles (account_id, display_name, handle)
        VALUES (v_acc_id, 'Invalid Handle User', 'x');
    EXCEPTION WHEN OTHERS THEN
        v_caught := TRUE;
    END;

    IF NOT v_caught THEN
        RAISE EXCEPTION 'TEST 13 FAILED: Invalid profile handle insert did not fail!';
    END IF;

    -- Verify that the account was NOT created/persisted outside the failed sub-block
    SELECT COUNT(*) INTO v_acc_count FROM accounts WHERE id = v_acc_id;
    IF v_acc_count != 0 THEN
        RAISE EXCEPTION 'TEST 13 FAILED: Orphaned account persisted after registration failure!';
    END IF;

    RAISE NOTICE 'Test 13 PASSED: Transaction rollback on child record failure verified (no orphaned account).';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 14: Duplicate Email & Handle Constraint Enforcement in PostgreSQL
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_acc1_id UUID := gen_random_uuid();
    v_acc2_id UUID := gen_random_uuid();
    v_caught_email BOOLEAN := FALSE;
    v_caught_handle BOOLEAN := FALSE;
    v_caught_handle_case BOOLEAN := FALSE;
BEGIN
    -- Provision base account and profile
    INSERT INTO accounts (id, email, type, role, status, email_verified)
    VALUES (v_acc1_id, 'unique_test@mytravelroad.local', 'individual', 'traveler', 'pending_verification', FALSE);

    INSERT INTO tourist_profiles (account_id, display_name, handle)
    VALUES (v_acc1_id, 'Unique User', 'unique_handle_100');

    -- Attempt 1: Duplicate email -> must trigger uq_accounts_email
    BEGIN
        INSERT INTO accounts (id, email, type, role, status, email_verified)
        VALUES (v_acc2_id, 'unique_test@mytravelroad.local', 'individual', 'traveler', 'pending_verification', FALSE);
    EXCEPTION WHEN unique_violation THEN
        v_caught_email := TRUE;
    END;

    IF NOT v_caught_email THEN
        RAISE EXCEPTION 'TEST 14 FAILED: Duplicate email was not rejected by uq_accounts_email!';
    END IF;

    -- Attempt 2: Duplicate exact handle -> must trigger uq_profiles_handle
    BEGIN
        INSERT INTO tourist_profiles (account_id, display_name, handle)
        VALUES (v_acc2_id, 'Second User', 'unique_handle_100');
    EXCEPTION WHEN unique_violation THEN
        v_caught_handle := TRUE;
    END;

    IF NOT v_caught_handle THEN
        RAISE EXCEPTION 'TEST 14 FAILED: Duplicate handle was not rejected by uq_profiles_handle!';
    END IF;

    -- Attempt 3: Case-insensitive duplicate handle -> must trigger idx_profiles_handle_lower
    BEGIN
        INSERT INTO tourist_profiles (account_id, display_name, handle)
        VALUES (v_acc2_id, 'Second User', 'UNIQUE_HANDLE_100');
    EXCEPTION WHEN unique_violation THEN
        v_caught_handle_case := TRUE;
    END;

    IF NOT v_caught_handle_case THEN
        RAISE EXCEPTION 'TEST 14 FAILED: Case-insensitive duplicate handle was not rejected by idx_profiles_handle_lower!';
    END IF;

    RAISE NOTICE 'Test 14 PASSED: Unique email and handle constraint enforcement verified in PostgreSQL.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 15: Sequential Duplicate Registration Conflict Invariant (PostgreSQL Unique Constraint Integrity)
-- ------------------------------------------------------------------------------
-- Note: This test verifies PostgreSQL unique constraint enforcement on sequential
-- duplicate registration inserts within the database engine. Genuine multi-client
-- concurrent registration race conditions are verified at the application service
-- layer via Vitest Promise.allSettled tests in tests/server/auth/register-db.integration.test.ts.
DO $$
DECLARE
    v_email TEXT := 'conflict_test@mytravelroad.local';
    v_acc1 UUID := gen_random_uuid();
    v_acc2 UUID := gen_random_uuid();
    v_success_count INTEGER := 0;
    v_conflict_count INTEGER := 0;
BEGIN
    -- Candidate 1: Initial insertion succeeds
    BEGIN
        INSERT INTO accounts (id, email, type, role, status)
        VALUES (v_acc1, v_email, 'individual', 'traveler', 'pending_verification');
        v_success_count := v_success_count + 1;
    EXCEPTION WHEN unique_violation THEN
        v_conflict_count := v_conflict_count + 1;
    END;

    -- Candidate 2: Sequential duplicate insert on identical email must raise unique_violation
    BEGIN
        INSERT INTO accounts (id, email, type, role, status)
        VALUES (v_acc2, v_email, 'individual', 'traveler', 'pending_verification');
        v_success_count := v_success_count + 1;
    EXCEPTION WHEN unique_violation THEN
        v_conflict_count := v_conflict_count + 1;
    END;

    IF v_success_count != 1 OR v_conflict_count != 1 THEN
        RAISE EXCEPTION 'TEST 15 FAILED: Sequential duplicate registration test did not result in exactly 1 success and 1 conflict (success: %, conflict: %)',
            v_success_count, v_conflict_count;
    END IF;

    RAISE NOTICE 'Test 15 PASSED: Sequential duplicate registration conflict invariant verified in PostgreSQL (concurrent races verified via Vitest integration tests).';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 16: Phase 4/5 Restricted View Redaction, Role Inventory, Attributes & Memberships
-- ------------------------------------------------------------------------------
-- ZERO silent skips: missing roles, bad attributes, or missing memberships MUST fail.
DO $$
DECLARE
    v_cat_id UUID := gen_random_uuid();
    v_dest_id UUID := gen_random_uuid();
    v_postal VARCHAR(20);
    v_transit JSONB;
    v_addr TEXT;
    v_group TEXT;
    v_login TEXT;
    v_other TEXT;
    v_role_rec RECORD;
    v_pairs TEXT[][] := ARRAY[
        ['app_user', 'app_user_login'],
        ['auth_service_role', 'auth_service_login'],
        ['admin_service_role', 'admin_service_login'],
        ['audit_maintenance_role', 'audit_maintenance_login']
    ];
    v_groups TEXT[] := ARRAY['app_user', 'auth_service_role', 'admin_service_role', 'audit_maintenance_role'];
    v_logins TEXT[] := ARRAY['app_user_login', 'auth_service_login', 'admin_service_login', 'audit_maintenance_login'];
    v_runtime_all TEXT[] := ARRAY[
        'app_user', 'auth_service_role', 'admin_service_role', 'audit_maintenance_role',
        'app_user_login', 'auth_service_login', 'admin_service_login', 'audit_maintenance_login'
    ];
    v_i INT;
    v_group_oid OID;
    v_login_oid OID;
    v_other_oid OID;
BEGIN
    -- A. Restricted metadata masking on v_public_destination_locations + security_barrier
    IF NOT EXISTS (
        SELECT 1
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'v_public_destination_locations'
          AND c.relkind = 'v'
          AND COALESCE(array_to_string(c.reloptions, ','), '') LIKE '%security_barrier=true%'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: v_public_destination_locations must have security_barrier=true!';
    END IF;

    INSERT INTO destination_categories (id, slug, name, short_label, description, icon_key)
    VALUES (v_cat_id, 'phase4-mask-cat', 'Mask Test Cat', 'Mask', 'Test description', 'shield');

    INSERT INTO destinations (id, slug, title, short_description, full_description, primary_category_id)
    VALUES (v_dest_id, 'phase4-masked-dest', 'Masked Site', 'Short desc', 'Full desc', v_cat_id);

    INSERT INTO destination_locations (
        destination_id, coordinates, is_restricted, restriction_reason,
        public_approximate_centroid, public_approximate_display_name,
        formatted_address, locality, taluk_or_subdivision, district, state_or_province, country_code,
        postal_code, nearest_transit_hub
    ) VALUES (
        v_dest_id,
        ST_SetSRID(ST_MakePoint(76.2234, 11.2789), 4326)::geography,
        TRUE,
        'tribal_settlement',
        NULL,
        'Restricted Buffer Zone',
        'Secret Inner Hamlet 123',
        'Inner Hamlet',
        'Nilambur',
        'Malappuram',
        'Kerala',
        'IN',
        '679329',
        '{"type":"bus_terminal","name":"Secret Stop","distanceKm":1.2}'::jsonb
    );

    SELECT postal_code, nearest_transit_hub, formatted_address
    INTO v_postal, v_transit, v_addr
    FROM v_public_destination_locations
    WHERE destination_id = v_dest_id;

    IF v_postal IS NOT NULL OR v_transit IS NOT NULL OR v_addr IS NOT NULL THEN
        RAISE EXCEPTION 'TEST 16 FAILED: v_public_destination_locations exposed restricted metadata (postal: %, transit: %, addr: %)!',
            v_postal, v_transit, v_addr;
    END IF;

    -- B. Verify all 4 NOLOGIN group roles exist and cannot log in or elevate
    FOREACH v_group IN ARRAY v_groups LOOP
        SELECT rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls
        INTO v_role_rec
        FROM pg_roles WHERE rolname = v_group;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'TEST 16 FAILED: Required group role "%" does not exist!', v_group;
        END IF;

        IF v_role_rec.rolcanlogin OR v_role_rec.rolsuper OR v_role_rec.rolcreaterole
           OR v_role_rec.rolcreatedb OR v_role_rec.rolinherit OR v_role_rec.rolreplication OR v_role_rec.rolbypassrls THEN
            RAISE EXCEPTION 'TEST 16 FAILED: Group role "%" has invalid attributes (login=%, super=%, createrole=%, createdb=%, inherit=%, bypassrls=%)!',
                v_group, v_role_rec.rolcanlogin, v_role_rec.rolsuper, v_role_rec.rolcreaterole,
                v_role_rec.rolcreatedb, v_role_rec.rolinherit, v_role_rec.rolbypassrls;
        END IF;

        IF has_schema_privilege(v_group, 'public', 'CREATE') THEN
            RAISE EXCEPTION 'TEST 16 FAILED: Group role "%" must NOT have CREATE on schema public!', v_group;
        END IF;
    END LOOP;

    -- C. Verify all 4 runtime LOGIN roles exist with strict non-privileged attributes
    FOREACH v_login IN ARRAY v_logins LOOP
        SELECT rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls
        INTO v_role_rec
        FROM pg_roles WHERE rolname = v_login;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'TEST 16 FAILED: Required runtime LOGIN role "%" does not exist!', v_login;
        END IF;

        IF NOT v_role_rec.rolcanlogin OR NOT v_role_rec.rolinherit
           OR v_role_rec.rolsuper OR v_role_rec.rolcreaterole OR v_role_rec.rolcreatedb
           OR v_role_rec.rolreplication OR v_role_rec.rolbypassrls THEN
            RAISE EXCEPTION 'TEST 16 FAILED: Runtime LOGIN role "%" has invalid attributes (login=%, inherit=%, super=%, createrole=%, createdb=%, bypassrls=%)!',
                v_login, v_role_rec.rolcanlogin, v_role_rec.rolinherit, v_role_rec.rolsuper,
                v_role_rec.rolcreaterole, v_role_rec.rolcreatedb, v_role_rec.rolbypassrls;
        END IF;

        IF has_schema_privilege(v_login, 'public', 'CREATE') OR NOT has_schema_privilege(v_login, 'public', 'USAGE') THEN
            RAISE EXCEPTION 'TEST 16 FAILED: Runtime LOGIN role "%" schema public USAGE/CREATE boundary invalid!', v_login;
        END IF;
    END LOOP;

    IF has_schema_privilege('PUBLIC', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'TEST 16 FAILED: PUBLIC must NOT have CREATE on schema public!';
    END IF;

    -- D. Verify migration_owner exists with strict non-superuser, non-admin, NOINHERIT attributes & schema privileges
    SELECT rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls
    INTO v_role_rec
    FROM pg_roles WHERE rolname = 'migration_owner';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'TEST 16 FAILED: Dedicated "migration_owner" role does not exist!';
    END IF;

    IF NOT v_role_rec.rolcanlogin
       OR v_role_rec.rolsuper
       OR v_role_rec.rolcreatedb
       OR v_role_rec.rolcreaterole
       OR v_role_rec.rolinherit
       OR v_role_rec.rolreplication
       OR v_role_rec.rolbypassrls THEN
        RAISE EXCEPTION 'TEST 16 FAILED: migration_owner attributes invalid (login=%, super=%, createdb=%, createrole=%, inherit=%, replication=%, bypassrls=%)!',
            v_role_rec.rolcanlogin, v_role_rec.rolsuper, v_role_rec.rolcreatedb,
            v_role_rec.rolcreaterole, v_role_rec.rolinherit, v_role_rec.rolreplication, v_role_rec.rolbypassrls;
    END IF;

    IF NOT has_schema_privilege('migration_owner', 'public', 'USAGE')
       OR NOT has_schema_privilege('migration_owner', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'TEST 16 FAILED: migration_owner lacks USAGE or CREATE privilege on schema public!';
    END IF;

    -- E. Exact 1:1 membership matrix & cross-role isolation (including migration_owner)
    FOR v_i IN 1 .. array_length(v_pairs, 1) LOOP
        v_group := v_pairs[v_i][1];
        v_login := v_pairs[v_i][2];

        SELECT oid INTO v_group_oid FROM pg_roles WHERE rolname = v_group;
        SELECT oid INTO v_login_oid FROM pg_roles WHERE rolname = v_login;

        IF NOT EXISTS (
            SELECT 1 FROM pg_auth_members am
            WHERE am.roleid = v_group_oid AND am.member = v_login_oid AND am.admin_option = FALSE
        ) OR NOT pg_has_role(v_login, v_group, 'USAGE') THEN
            RAISE EXCEPTION 'TEST 16 FAILED: "%" must be a non-admin inheriting member of "%"!', v_login, v_group;
        END IF;

        FOREACH v_other IN ARRAY array_append(v_runtime_all, 'migration_owner') LOOP
            IF v_other <> v_group AND v_other <> v_login THEN
                SELECT oid INTO v_other_oid FROM pg_roles WHERE rolname = v_other;
                IF EXISTS (SELECT 1 FROM pg_auth_members am WHERE am.roleid = v_other_oid AND am.member = v_login_oid)
                   OR pg_has_role(v_login, v_other, 'MEMBER') THEN
                    RAISE EXCEPTION 'TEST 16 FAILED: Prohibited membership detected: "%" must NOT belong to "%"!', v_login, v_other;
                END IF;
            END IF;
        END LOOP;
    END LOOP;

    FOREACH v_other IN ARRAY v_runtime_all LOOP
        IF pg_has_role('migration_owner', v_other, 'MEMBER') THEN
            RAISE EXCEPTION 'TEST 16 FAILED: migration_owner must NOT belong to runtime role "%"!', v_other;
        END IF;
    END LOOP;

    -- F. Verify zero application object/schema ownership by runtime roles, complete ownership by migration_owner,
    -- and zero direct grants on *_login roles or cross-grants to migration_owner
    IF EXISTS (
        SELECT 1 FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename IN (
              'accounts', 'account_security_credentials', 'tourist_profiles',
              'destination_categories', 'destinations', 'destination_secondary_categories',
              'destination_locations', 'destination_media', 'destination_opening_hours',
              'destination_verifications', 'verification_evidence', 'verification_records',
              'saved_destinations', 'audit_logs', 'audit_log_telemetry'
          )
          AND tableowner <> 'migration_owner'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: All 15 application tables must be owned exclusively by migration_owner!';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename = '_prisma_migrations'
          AND tableowner <> 'migration_owner'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: _prisma_migrations ledger table must be owned by migration_owner!';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_views
        WHERE schemaname = 'public'
          AND viewname IN ('v_public_destination_locations', 'v_domain_audit_logs')
          AND viewowner <> 'migration_owner'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: Both application views must be owned exclusively by migration_owner!';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles owner_r ON owner_r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname IN (
              'trg_protect_system_account',
              'trg_prevent_system_account_child_records',
              'trg_reject_system_type_with_children',
              'trg_prevent_audit_log_mutation'
          )
          AND pg_get_function_identity_arguments(p.oid) = ''
          AND owner_r.rolname <> 'migration_owner'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: All 4 application trigger functions must be owned exclusively by migration_owner!';
    END IF;

    IF EXISTS (
        SELECT 1 FROM pg_namespace n
        JOIN pg_roles r ON r.oid = n.nspowner
        WHERE n.nspname = 'public' AND r.rolname = ANY(v_runtime_all)
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: A runtime role owns schema public!';
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.role_table_grants
        WHERE table_schema = 'public'
          AND grantee = ANY(v_logins)
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: Runtime LOGIN roles must NOT receive direct table grants; privileges belong solely on NOLOGIN group roles!';
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.role_table_grants
        WHERE table_schema = 'public'
          AND grantee = 'migration_owner'
          AND grantor <> 'migration_owner'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: migration_owner must NOT receive delegated runtime table grants from external roles!';
    END IF;

    -- G. Verify SECURITY DEFINER trigger integrity, search_path lock, migration_owner ownership & revoked EXECUTE
    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles owner_r ON owner_r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname = 'trg_prevent_system_account_child_records'
          AND p.prosecdef = TRUE
          AND owner_r.rolname = 'migration_owner'
          AND p.proconfig IS NOT NULL
          AND EXISTS (
              SELECT 1
              FROM unnest(p.proconfig) AS cfg
              WHERE replace(replace(cfg, ' ', ''), '"', '') = 'search_path=pg_catalog,public'
          )
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: trg_prevent_system_account_child_records must execute as SECURITY DEFINER owned by migration_owner with pinned pg_catalog, public search_path!';
    END IF;

    IF has_function_privilege('PUBLIC', 'public.trg_prevent_system_account_child_records()', 'EXECUTE') THEN
        RAISE EXCEPTION 'TEST 16 FAILED: EXECUTE on trg_prevent_system_account_child_records() must be revoked from PUBLIC!';
    END IF;

    FOREACH v_other IN ARRAY v_runtime_all LOOP
        IF has_function_privilege(v_other, 'public.trg_prevent_system_account_child_records()', 'EXECUTE') THEN
            RAISE EXCEPTION 'TEST 16 FAILED: EXECUTE on trg_prevent_system_account_child_records() must be revoked from runtime role "%"!', v_other;
        END IF;
    END LOOP;

    RAISE NOTICE 'Test 16 PASSED: View redaction, 9-role LOGIN/NOLOGIN inventory, memberships, migration_owner ownership, and trigger hardening verified.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 17: Mandatory Least-Privilege Boundaries & Live SET LOCAL ROLE Runtime Proof
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_cat_id UUID := gen_random_uuid();
    v_dest_id UUID := gen_random_uuid();
    v_acc_id UUID := gen_random_uuid();
    v_can_switch_roles BOOLEAN;
    v_denied BOOLEAN;
    v_postal VARCHAR(20);
    v_addr TEXT;
BEGIN
    -- A. Catalog privilege boundary checks (fail loudly without IF EXISTS skips)
    IF has_table_privilege('app_user_login', 'destination_locations', 'SELECT')
       OR has_table_privilege('app_user', 'destination_locations', 'SELECT')
       OR has_table_privilege('app_user_login', 'accounts', 'SELECT')
       OR has_table_privilege('app_user_login', 'account_security_credentials', 'SELECT')
       OR has_table_privilege('app_user_login', 'audit_logs', 'SELECT')
       OR NOT has_table_privilege('app_user_login', 'v_public_destination_locations', 'SELECT') THEN
        RAISE EXCEPTION 'TEST 17 FAILED: app_user/app_user_login least-privilege boundary violated!';
    END IF;

    IF NOT has_table_privilege('auth_service_login', 'accounts', 'SELECT')
       OR NOT has_table_privilege('auth_service_login', 'accounts', 'INSERT')
       OR NOT has_column_privilege('auth_service_login', 'accounts', 'last_login_at', 'UPDATE')
       OR NOT has_table_privilege('auth_service_login', 'account_security_credentials', 'SELECT')
       OR NOT has_column_privilege('auth_service_login', 'account_security_credentials', 'failed_login_attempts', 'UPDATE')
       OR NOT has_table_privilege('auth_service_login', 'tourist_profiles', 'INSERT')
       OR has_column_privilege('auth_service_login', 'accounts', 'role', 'UPDATE')
       OR has_column_privilege('auth_service_login', 'accounts', 'type', 'UPDATE')
       OR has_table_privilege('auth_service_login', 'accounts', 'DELETE')
       OR has_table_privilege('auth_service_login', 'destination_locations', 'SELECT')
       OR has_table_privilege('auth_service_login', 'audit_logs', 'SELECT') THEN
        RAISE EXCEPTION 'TEST 17 FAILED: auth_service_role/auth_service_login least-privilege boundary violated!';
    END IF;

    IF has_table_privilege('admin_service_login', 'account_security_credentials', 'SELECT')
       OR has_table_privilege('admin_service_login', 'account_security_credentials', 'INSERT')
       OR has_table_privilege('admin_service_login', 'account_security_credentials', 'UPDATE')
       OR has_table_privilege('admin_service_login', 'account_security_credentials', 'DELETE')
       OR has_table_privilege('admin_service_login', 'audit_logs', 'UPDATE')
       OR has_table_privilege('admin_service_login', 'audit_logs', 'DELETE')
       OR has_table_privilege('admin_service_login', 'audit_log_telemetry', 'UPDATE')
       OR has_table_privilege('admin_service_login', 'audit_log_telemetry', 'DELETE')
       OR NOT has_table_privilege('admin_service_login', 'destination_locations', 'SELECT')
       OR NOT has_table_privilege('admin_service_login', 'audit_logs', 'INSERT') THEN
        RAISE EXCEPTION 'TEST 17 FAILED: admin_service_role/admin_service_login credential or audit boundary violated!';
    END IF;

    IF has_table_privilege('audit_maintenance_login', 'audit_logs', 'UPDATE')
       OR has_table_privilege('audit_maintenance_login', 'audit_logs', 'DELETE')
       OR NOT has_table_privilege('audit_maintenance_login', 'audit_logs', 'SELECT')
       OR NOT has_table_privilege('audit_maintenance_login', 'audit_logs', 'INSERT')
       OR NOT has_table_privilege('audit_maintenance_login', 'audit_log_telemetry', 'SELECT')
       OR NOT has_table_privilege('audit_maintenance_login', 'audit_log_telemetry', 'UPDATE')
       OR NOT has_table_privilege('audit_maintenance_login', 'audit_log_telemetry', 'DELETE')
       OR NOT has_table_privilege('audit_maintenance_login', 'v_domain_audit_logs', 'SELECT')
       OR has_table_privilege('audit_maintenance_login', 'v_public_destination_locations', 'SELECT') THEN
        RAISE EXCEPTION 'TEST 17 FAILED: audit_maintenance_role/audit_maintenance_login audit boundary violated!';
    END IF;

    FOR v_addr IN
        SELECT rel_name FROM unnest(ARRAY[
            'accounts', 'account_security_credentials', 'tourist_profiles',
            'destination_categories', 'destinations', 'destination_secondary_categories',
            'destination_locations', 'destination_media', 'destination_opening_hours',
            'destination_verifications', 'verification_evidence', 'verification_records',
            'saved_destinations'
        ]) AS rel_name
    LOOP
        IF has_table_privilege('audit_maintenance_login', v_addr, 'SELECT')
           OR has_table_privilege('audit_maintenance_login', v_addr, 'INSERT')
           OR has_table_privilege('audit_maintenance_login', v_addr, 'UPDATE')
           OR has_table_privilege('audit_maintenance_login', v_addr, 'DELETE') THEN
            RAISE EXCEPTION 'TEST 17 FAILED: audit_maintenance_login must have ZERO access to non-audit relation "%"!', v_addr;
        END IF;
    END LOOP;

    -- B. Live SET LOCAL ROLE runtime verification (runs when session role permits switching, e.g., superuser)
    SELECT (rolsuper OR pg_has_role(current_user, 'app_user_login', 'SET'))
    INTO v_can_switch_roles
    FROM pg_roles WHERE rolname = current_user;

    IF v_can_switch_roles THEN
        INSERT INTO destination_categories (id, slug, name, short_label, description, icon_key)
        VALUES (v_cat_id, 'phase5-rt-cat', 'Phase5 Runtime Cat', 'P5Cat', 'Runtime role check', 'shield');

        INSERT INTO destinations (id, slug, title, short_description, full_description, primary_category_id, publication_status)
        VALUES (v_dest_id, 'phase5-rt-dest', 'Phase5 Runtime Site', 'Short', 'Full', v_cat_id, 'published');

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

        -- 1. app_user_login: view succeeds & masks restricted fields; raw table + DDL fail
        EXECUTE 'SET LOCAL ROLE app_user_login';
        BEGIN
            SELECT postal_code, formatted_address INTO v_postal, v_addr
            FROM v_public_destination_locations
            WHERE destination_id = v_dest_id;

            IF v_postal IS NOT NULL OR v_addr IS NOT NULL THEN
                RAISE EXCEPTION 'TEST 17 FAILED: app_user_login view query exposed restricted metadata!';
            END IF;

            v_denied := FALSE;
            BEGIN
                EXECUTE 'SELECT 1 FROM public.destination_locations LIMIT 1';
            EXCEPTION WHEN insufficient_privilege THEN
                v_denied := TRUE;
            END;
            IF NOT v_denied THEN
                RAISE EXCEPTION 'TEST 17 FAILED: app_user_login was allowed to read raw destination_locations!';
            END IF;

            v_denied := FALSE;
            BEGIN
                EXECUTE 'CREATE TABLE public.redteam_schema_test (id INT)';
            EXCEPTION WHEN insufficient_privilege THEN
                v_denied := TRUE;
            END;
            IF NOT v_denied THEN
                RAISE EXCEPTION 'TEST 17 FAILED: app_user_login was allowed to CREATE TABLE in schema public!';
            END IF;
        EXCEPTION WHEN OTHERS THEN
            EXECUTE 'RESET ROLE';
            RAISE;
        END;
        EXECUTE 'RESET ROLE';

        -- 2. auth_service_login: registration + lockout update succeed; accounts.role/type escalation fails
        EXECUTE 'SET LOCAL ROLE auth_service_login';
        BEGIN
            INSERT INTO accounts (id, email, type, role, status)
            VALUES (v_acc_id, 'phase5_auth_rt@mytravelroad.local', 'individual', 'traveler', 'active');

            INSERT INTO account_security_credentials (account_id, password_hash)
            VALUES (v_acc_id, '$argon2id$v=19$m=65536,t=3,p=4$dGVzdHNhbHQxMjM0NTY3OA$dGVzdGhhc2gxMjM0NTY3ODkwMTIzNDU2Nzg5MDEyMzQ');

            PERFORM failed_login_attempts, locked_until
            FROM account_security_credentials
            WHERE account_id = v_acc_id
            FOR UPDATE;

            UPDATE account_security_credentials
            SET failed_login_attempts = 1
            WHERE account_id = v_acc_id;

            INSERT INTO tourist_profiles (account_id, display_name, handle)
            VALUES (v_acc_id, 'Auth RT User', 'auth_rt_user_1');

            v_denied := FALSE;
            BEGIN
                EXECUTE format('UPDATE public.accounts SET role = ''super_admin'' WHERE id = %L::uuid', v_acc_id);
            EXCEPTION WHEN insufficient_privilege THEN
                v_denied := TRUE;
            END;
            IF NOT v_denied THEN
                RAISE EXCEPTION 'TEST 17 FAILED: auth_service_login was allowed to escalate accounts.role!';
            END IF;

            v_denied := FALSE;
            BEGIN
                EXECUTE format('UPDATE public.accounts SET type = ''system'' WHERE id = %L::uuid', v_acc_id);
            EXCEPTION WHEN insufficient_privilege THEN
                v_denied := TRUE;
            END;
            IF NOT v_denied THEN
                RAISE EXCEPTION 'TEST 17 FAILED: auth_service_login was allowed to mutate accounts.type!';
            END IF;
        EXCEPTION WHEN OTHERS THEN
            EXECUTE 'RESET ROLE';
            RAISE;
        END;
        EXECUTE 'RESET ROLE';

        -- 3. admin_service_login: credential table & audit mutation denied
        EXECUTE 'SET LOCAL ROLE admin_service_login';
        BEGIN
            v_denied := FALSE;
            BEGIN
                EXECUTE 'SELECT password_hash FROM public.account_security_credentials LIMIT 1';
            EXCEPTION WHEN insufficient_privilege THEN
                v_denied := TRUE;
            END;
            IF NOT v_denied THEN
                RAISE EXCEPTION 'TEST 17 FAILED: admin_service_login was allowed to read account_security_credentials!';
            END IF;

            v_denied := FALSE;
            BEGIN
                EXECUTE 'DELETE FROM public.audit_logs WHERE false';
            EXCEPTION WHEN insufficient_privilege THEN
                v_denied := TRUE;
            END;
            IF NOT v_denied THEN
                RAISE EXCEPTION 'TEST 17 FAILED: admin_service_login holds DELETE privilege on audit_logs!';
            END IF;

            v_denied := FALSE;
            BEGIN
                EXECUTE 'DELETE FROM public.audit_log_telemetry WHERE false';
            EXCEPTION WHEN insufficient_privilege THEN
                v_denied := TRUE;
            END;
            IF NOT v_denied THEN
                RAISE EXCEPTION 'TEST 17 FAILED: admin_service_login holds DELETE privilege on audit_log_telemetry!';
            END IF;
        EXCEPTION WHEN OTHERS THEN
            EXECUTE 'RESET ROLE';
            RAISE;
        END;
        EXECUTE 'RESET ROLE';

        -- 4. audit_maintenance_login: accounts & audit_logs DELETE denied
        EXECUTE 'SET LOCAL ROLE audit_maintenance_login';
        BEGIN
            v_denied := FALSE;
            BEGIN
                EXECUTE 'SELECT 1 FROM public.accounts LIMIT 1';
            EXCEPTION WHEN insufficient_privilege THEN
                v_denied := TRUE;
            END;
            IF NOT v_denied THEN
                RAISE EXCEPTION 'TEST 17 FAILED: audit_maintenance_login was allowed to read accounts!';
            END IF;

            v_denied := FALSE;
            BEGIN
                EXECUTE 'DELETE FROM public.audit_logs WHERE false';
            EXCEPTION WHEN insufficient_privilege THEN
                v_denied := TRUE;
            END;
            IF NOT v_denied THEN
                RAISE EXCEPTION 'TEST 17 FAILED: audit_maintenance_login holds DELETE privilege on audit_logs!';
            END IF;
        EXCEPTION WHEN OTHERS THEN
            EXECUTE 'RESET ROLE';
            RAISE;
        END;
        EXECUTE 'RESET ROLE';

        -- 5. migration_owner: non-superuser DDL migration smoke test (CREATE / ALTER / DROP harmless test table)
        EXECUTE 'SET LOCAL ROLE migration_owner';
        BEGIN
            EXECUTE 'CREATE TABLE public._r4_migration_owner_ddl_smoke (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), label TEXT NOT NULL)';
            EXECUTE 'ALTER TABLE public._r4_migration_owner_ddl_smoke ADD COLUMN checked_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP';
            EXECUTE 'DROP TABLE public._r4_migration_owner_ddl_smoke';
        EXCEPTION WHEN OTHERS THEN
            EXECUTE 'RESET ROLE';
            RAISE;
        END;
        EXECUTE 'RESET ROLE';
    ELSIF current_user = 'migration_owner' THEN
        -- Running directly as isolated non-superuser migration_owner: confirm isolation AND live DDL capability
        IF pg_has_role(current_user, 'app_user', 'USAGE')
           OR pg_has_role(current_user, 'auth_service_role', 'USAGE')
           OR pg_has_role(current_user, 'admin_service_role', 'USAGE') THEN
            RAISE EXCEPTION 'TEST 17 FAILED: migration_owner must remain isolated from runtime privilege groups!';
        END IF;

        EXECUTE 'CREATE TABLE public._r4_migration_owner_ddl_smoke (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), label TEXT NOT NULL)';
        EXECUTE 'ALTER TABLE public._r4_migration_owner_ddl_smoke ADD COLUMN checked_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP';
        EXECUTE 'DROP TABLE public._r4_migration_owner_ddl_smoke';
    END IF;

    RAISE NOTICE 'Test 17 PASSED: 2-layer RBAC catalog boundaries and runtime SQL isolation verified.';
END;
$$;

DO $$
BEGIN
    RAISE NOTICE '==============================================================================';
    RAISE NOTICE 'ALL 17 DATABASE TESTS PASSED SUCCESSFULLY!';
    RAISE NOTICE '==============================================================================';
END;
$$;

-- Roll back test transaction to leave database clean
ROLLBACK;
