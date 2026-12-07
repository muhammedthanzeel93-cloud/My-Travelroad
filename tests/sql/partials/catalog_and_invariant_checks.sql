-- ==============================================================================
-- Shared Partial: Tests 1-16 + Test 17A Catalog Matrix
-- Included by catalog_verification.sql and verification_tests.sql via psql \ir.
-- Expects caller to open BEGIN; ... ROLLBACK;. Never silently skips role checks.
-- ==============================================================================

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
-- Test 2: Verify Schema Inventory (17 Tables and 2 Views)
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
        'audit_log_telemetry',
        'audit_maintenance_runs',
        'audit_telemetry_purge_policy'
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

    RAISE NOTICE 'Test 2 PASSED: All 17 core tables and 2 secure views exist.';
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
-- Test 3B: Verify Audit Telemetry Retention & Stage 2 Purge Partial Indexes
--          (Exact pg_catalog structural & pg_index validity checks — TASK 02-B3-C2-R2)
-- ------------------------------------------------------------------------------
-- BEGIN_TEST_3B_INDEX_CATALOG_VERIFICATION
DO $$
DECLARE
    v_target_schema CONSTANT TEXT := 'public';
    v_target_table CONSTANT TEXT := 'audit_log_telemetry';
    v_spec RECORD;
    v_valid BOOLEAN;
    v_ready BOOLEAN;
    v_live BOOLEAN;
    v_unique BOOLEAN;
    v_natts SMALLINT;
    v_nkeyatts SMALLINT;
    v_has_exprs BOOLEAN;
    v_has_pred BOOLEAN;
    v_amname TEXT;
    v_pred_expr TEXT;
    v_index_def TEXT;
    v_key_cols TEXT[];
    v_key_asc_flags BOOLEAN[];
    v_key_nulls_first_flags BOOLEAN[];
    v_expected_asc BOOLEAN[];
    v_expected_nulls_first BOOLEAN[];
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class ic
        JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
        WHERE ns.nspname = v_target_schema
          AND ic.relname = 'idx_telemetry_expiry'
          AND ic.relkind = 'i'
    ) THEN
        RAISE EXCEPTION 'TEST 3B FAILED: Redundant prefix index %.idx_telemetry_expiry must not coexist with idx_telemetry_expiry_batch!',
            v_target_schema;
    END IF;

    FOR v_spec IN
        SELECT *
        FROM (
            VALUES
                (
                    'idx_telemetry_expiry_batch'::text,
                    'btree'::text,
                    ARRAY['retention_expires_at', 'audit_log_id']::text[],
                    '(is_anonymized = false)'::text
                ),
                (
                    'idx_telemetry_anonymized_purge'::text,
                    'btree'::text,
                    ARRAY['anonymized_at', 'audit_log_id']::text[],
                    '((is_anonymized = true) AND (anonymized_at IS NOT NULL))'::text
                ),
                (
                    'idx_telemetry_actor_email'::text,
                    'btree'::text,
                    ARRAY['actor_email']::text[],
                    '(actor_email IS NOT NULL)'::text
                )
        ) AS specs(index_name, expected_am, expected_cols, expected_pred)
    LOOP
        v_expected_asc := array_fill(TRUE, ARRAY[cardinality(v_spec.expected_cols)]);
        v_expected_nulls_first := array_fill(FALSE, ARRAY[cardinality(v_spec.expected_cols)]);

        SELECT
            idx.indisvalid,
            idx.indisready,
            idx.indislive,
            idx.indisunique,
            idx.indnatts,
            idx.indnkeyatts,
            (idx.indexprs IS NOT NULL),
            (idx.indpred IS NOT NULL),
            am.amname::text,
            pg_catalog.pg_get_expr(idx.indpred, idx.indrelid)::text,
            pg_catalog.pg_get_indexdef(idx.indexrelid)::text,
            ARRAY(
                SELECT a.attname::text
                FROM unnest(idx.indkey) WITH ORDINALITY AS k(attnum, ord)
                JOIN pg_catalog.pg_attribute a
                  ON a.attrelid = idx.indrelid
                 AND a.attnum = k.attnum
                 AND NOT a.attisdropped
                WHERE k.ord <= idx.indnkeyatts
                ORDER BY k.ord ASC
            ),
            ARRAY(
                SELECT pg_catalog.pg_index_column_has_property(idx.indexrelid, k.ord::integer, 'asc')
                FROM unnest(idx.indkey) WITH ORDINALITY AS k(attnum, ord)
                WHERE k.ord <= idx.indnkeyatts
                ORDER BY k.ord ASC
            ),
            ARRAY(
                SELECT pg_catalog.pg_index_column_has_property(idx.indexrelid, k.ord::integer, 'nulls_first')
                FROM unnest(idx.indkey) WITH ORDINALITY AS k(attnum, ord)
                WHERE k.ord <= idx.indnkeyatts
                ORDER BY k.ord ASC
            )
        INTO
            v_valid,
            v_ready,
            v_live,
            v_unique,
            v_natts,
            v_nkeyatts,
            v_has_exprs,
            v_has_pred,
            v_amname,
            v_pred_expr,
            v_index_def,
            v_key_cols,
            v_key_asc_flags,
            v_key_nulls_first_flags
        FROM pg_catalog.pg_index idx
        JOIN pg_catalog.pg_class ic ON ic.oid = idx.indexrelid
        JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
        JOIN pg_catalog.pg_am am ON am.oid = ic.relam
        JOIN pg_catalog.pg_class tbl ON tbl.oid = idx.indrelid
        JOIN pg_catalog.pg_namespace tblns ON tblns.oid = tbl.relnamespace
        WHERE ns.nspname = v_target_schema
          AND tblns.nspname = v_target_schema
          AND tbl.relname = v_target_table
          AND ic.relkind = 'i'
          AND ic.relname = v_spec.index_name;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'TEST 3B FAILED: Required index % missing on %.%!',
                v_spec.index_name, v_target_schema, v_target_table;
        END IF;

        IF v_valid IS NOT TRUE
           OR v_ready IS NOT TRUE
           OR v_live IS NOT TRUE
           OR v_unique IS NOT FALSE
           OR v_amname IS DISTINCT FROM v_spec.expected_am
           OR v_has_exprs IS TRUE
           OR v_has_pred IS NOT TRUE
           OR v_nkeyatts IS DISTINCT FROM cardinality(v_spec.expected_cols)
           OR v_natts IS DISTINCT FROM cardinality(v_spec.expected_cols)
           OR v_key_cols IS DISTINCT FROM v_spec.expected_cols
           OR v_key_asc_flags IS DISTINCT FROM v_expected_asc
           OR v_key_nulls_first_flags IS DISTINCT FROM v_expected_nulls_first
           OR v_pred_expr IS DISTINCT FROM v_spec.expected_pred THEN
            RAISE EXCEPTION 'TEST 3B FAILED: % invalid, unready, or structural mismatch (valid=%, ready=%, live=%, unique=%, am=%, exprs=%, natts=%, nkeyatts=%, cols=%, asc=%, nulls_first=%, pred=%, def=%).',
                v_spec.index_name,
                v_valid,
                v_ready,
                v_live,
                v_unique,
                COALESCE(v_amname, '<NULL>'),
                v_has_exprs,
                v_natts,
                v_nkeyatts,
                COALESCE(v_key_cols::text, '<NULL>'),
                COALESCE(v_key_asc_flags::text, '<NULL>'),
                COALESCE(v_key_nulls_first_flags::text, '<NULL>'),
                COALESCE(v_pred_expr, '<NULL>'),
                COALESCE(v_index_def, '<NULL>');
        END IF;
    END LOOP;

    RAISE NOTICE 'Test 3B PASSED: Telemetry partial indexes verified via exact pg_catalog structure & pg_index validity/readiness (zero redundant idx_telemetry_expiry).';
END;
$$;
-- END_TEST_3B_INDEX_CATALOG_VERIFICATION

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
    INSERT INTO accounts (id, email, type, role, status, email_verified)
    VALUES (v_test_acc_id, 'transition-test@mytravelroad.local', 'individual', 'traveler', 'active', TRUE);

    INSERT INTO tourist_profiles (account_id, display_name, handle)
    VALUES (v_test_acc_id, 'Transition Tester', 'trans_tester_99');

    BEGIN
        UPDATE accounts SET type = 'system' WHERE id = v_test_acc_id;
    EXCEPTION WHEN OTHERS THEN
        v_caught := TRUE;
    END;

    IF NOT v_caught THEN
        RAISE EXCEPTION 'TEST 8 FAILED: Transition to system type was not rejected while child profile existed!';
    END IF;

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

    BEGIN
        UPDATE audit_logs SET action = 'TAMPERED_EVENT' WHERE id = v_log_id;
    EXCEPTION WHEN OTHERS THEN
        v_caught_upd := TRUE;
    END;

    IF NOT v_caught_upd THEN
        RAISE EXCEPTION 'TEST 9 FAILED: UPDATE on audit_logs was not blocked!';
    END IF;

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
    INSERT INTO destination_categories (id, slug, name, short_label, description, icon_key)
    VALUES (v_cat_id, 'privacy-test-cat', 'Privacy Test Category', 'Privacy', 'Test description', 'test-icon');

    INSERT INTO destinations (id, slug, title, short_description, full_description, primary_category_id)
    VALUES (v_dest_public, 'public-dest-test', 'Public Site', 'Short desc', 'Full desc', v_cat_id);

    INSERT INTO destination_locations (
        destination_id, coordinates, is_restricted, formatted_address, locality,
        taluk_or_subdivision, district, state_or_province, country_code
    ) VALUES (
        v_dest_public, v_exact_coords, FALSE, 'Address 1', 'Nilambur Town',
        'Nilambur', 'Malappuram', 'Kerala', 'IN'
    );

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

    SELECT public_coordinates INTO v_proj_coords_public
    FROM v_public_destination_locations WHERE destination_id = v_dest_public;

    SELECT public_coordinates, public_locality_name INTO v_proj_coords_centroid, v_proj_name_centroid
    FROM v_public_destination_locations WHERE destination_id = v_dest_restricted_centroid;

    SELECT public_coordinates INTO v_proj_coords_suppressed
    FROM v_public_destination_locations WHERE destination_id = v_dest_restricted_suppressed;

    IF ST_AsText(v_proj_coords_public) != ST_AsText(v_exact_coords) THEN
        RAISE EXCEPTION 'TEST 10 FAILED: Unrestricted destination did not expose exact coordinates!';
    END IF;

    IF ST_AsText(v_proj_coords_centroid) != ST_AsText(v_centroid_coords) THEN
        RAISE EXCEPTION 'TEST 10 FAILED: Restricted centroid destination did not project approximate centroid!';
    END IF;
    IF ST_AsText(v_proj_coords_centroid) = ST_AsText(v_exact_coords) THEN
        RAISE EXCEPTION 'TEST 10 FAILED: CRITICAL PRIVACY LEAK: Restricted destination exposed exact coordinates!';
    END IF;
    IF v_proj_name_centroid != 'Nilambur Eco-Buffer Zone' THEN
        RAISE EXCEPTION 'TEST 10 FAILED: Restricted destination did not expose approved public display name!';
    END IF;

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
    INSERT INTO accounts (id, email, type, role, status, email_verified, phone_verified)
    VALUES (v_acc_id, 'sql_reg_test@mytravelroad.local', 'individual', 'traveler', 'pending_verification', FALSE, FALSE);

    INSERT INTO account_security_credentials (account_id, password_hash, mfa_enabled, failed_login_attempts)
    VALUES (v_acc_id, '$argon2id$v=19$m=65536,t=3,p=4$fake_hash_verification', FALSE, 0);

    INSERT INTO tourist_profiles (account_id, display_name, handle, preferred_language, travel_preferences, is_public)
    VALUES (v_acc_id, 'SQL Reg User', 'sql_reg_user_99', 'en', '{}', TRUE);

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
    BEGIN
        INSERT INTO accounts (id, email, type, role, status, email_verified, phone_verified)
        VALUES (v_acc_id, 'sql_rollback_test@mytravelroad.local', 'individual', 'traveler', 'pending_verification', FALSE, FALSE);

        INSERT INTO account_security_credentials (account_id, password_hash, mfa_enabled, failed_login_attempts)
        VALUES (v_acc_id, '$argon2id$v=19$m=65536,t=3,p=4$fake_hash', FALSE, 0);

        INSERT INTO tourist_profiles (account_id, display_name, handle)
        VALUES (v_acc_id, 'Invalid Handle User', 'x');
    EXCEPTION WHEN OTHERS THEN
        v_caught := TRUE;
    END;

    IF NOT v_caught THEN
        RAISE EXCEPTION 'TEST 13 FAILED: Invalid profile handle insert did not fail!';
    END IF;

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
    INSERT INTO accounts (id, email, type, role, status, email_verified)
    VALUES (v_acc1_id, 'unique_test@mytravelroad.local', 'individual', 'traveler', 'pending_verification', FALSE);

    INSERT INTO tourist_profiles (account_id, display_name, handle)
    VALUES (v_acc1_id, 'Unique User', 'unique_handle_100');

    BEGIN
        INSERT INTO accounts (id, email, type, role, status, email_verified)
        VALUES (v_acc2_id, 'unique_test@mytravelroad.local', 'individual', 'traveler', 'pending_verification', FALSE);
    EXCEPTION WHEN unique_violation THEN
        v_caught_email := TRUE;
    END;

    IF NOT v_caught_email THEN
        RAISE EXCEPTION 'TEST 14 FAILED: Duplicate email was not rejected by uq_accounts_email!';
    END IF;

    BEGIN
        INSERT INTO tourist_profiles (account_id, display_name, handle)
        VALUES (v_acc2_id, 'Second User', 'unique_handle_100');
    EXCEPTION WHEN unique_violation THEN
        v_caught_handle := TRUE;
    END;

    IF NOT v_caught_handle THEN
        RAISE EXCEPTION 'TEST 14 FAILED: Duplicate handle was not rejected by uq_profiles_handle!';
    END IF;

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
-- Test 15: Sequential Duplicate Registration Conflict Invariant
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_email TEXT := 'conflict_test@mytravelroad.local';
    v_acc1 UUID := gen_random_uuid();
    v_acc2 UUID := gen_random_uuid();
    v_success_count INTEGER := 0;
    v_conflict_count INTEGER := 0;
BEGIN
    BEGIN
        INSERT INTO accounts (id, email, type, role, status)
        VALUES (v_acc1, v_email, 'individual', 'traveler', 'pending_verification');
        v_success_count := v_success_count + 1;
    EXCEPTION WHEN unique_violation THEN
        v_conflict_count := v_conflict_count + 1;
    END;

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

    RAISE NOTICE 'Test 15 PASSED: Sequential duplicate registration conflict invariant verified in PostgreSQL.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 16: Restricted View Redaction, 9-Role Attributes, Memberships & Ownership
-- ------------------------------------------------------------------------------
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
        TRUE, 'tribal_settlement', NULL, 'Restricted Buffer Zone',
        'Secret Inner Hamlet 123', 'Inner Hamlet',
        'Nilambur', 'Malappuram', 'Kerala', 'IN',
        '679329', '{"type":"bus_terminal","name":"Secret Stop","distanceKm":1.2}'::jsonb
    );

    SELECT postal_code, nearest_transit_hub, formatted_address
    INTO v_postal, v_transit, v_addr
    FROM v_public_destination_locations
    WHERE destination_id = v_dest_id;

    IF v_postal IS NOT NULL OR v_transit IS NOT NULL OR v_addr IS NOT NULL THEN
        RAISE EXCEPTION 'TEST 16 FAILED: v_public_destination_locations exposed restricted metadata (postal: %, transit: %, addr: %)!',
            v_postal, v_transit, v_addr;
    END IF;

    FOREACH v_group IN ARRAY v_groups LOOP
        SELECT rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls
        INTO v_role_rec
        FROM pg_roles WHERE rolname = v_group;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'TEST 16 FAILED: Required group role "%" does not exist!', v_group;
        END IF;

        IF v_role_rec.rolcanlogin OR v_role_rec.rolsuper OR v_role_rec.rolcreaterole
           OR v_role_rec.rolcreatedb OR v_role_rec.rolinherit OR v_role_rec.rolreplication OR v_role_rec.rolbypassrls THEN
            RAISE EXCEPTION 'TEST 16 FAILED: Group role "%" has invalid attributes!', v_group;
        END IF;

        IF has_schema_privilege(v_group, 'public', 'CREATE') THEN
            RAISE EXCEPTION 'TEST 16 FAILED: Group role "%" must NOT have CREATE on schema public!', v_group;
        END IF;
    END LOOP;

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
            RAISE EXCEPTION 'TEST 16 FAILED: Runtime LOGIN role "%" has invalid attributes!', v_login;
        END IF;

        IF has_schema_privilege(v_login, 'public', 'CREATE') OR NOT has_schema_privilege(v_login, 'public', 'USAGE') THEN
            RAISE EXCEPTION 'TEST 16 FAILED: Runtime LOGIN role "%" schema public USAGE/CREATE boundary invalid!', v_login;
        END IF;
    END LOOP;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_namespace n
        CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) AS acl
        WHERE n.nspname = 'public'
          AND acl.grantee = 0::oid
          AND acl.privilege_type = 'CREATE'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: PUBLIC must NOT have CREATE on schema public!';
    END IF;

    SELECT rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls
    INTO v_role_rec
    FROM pg_roles WHERE rolname = 'migration_owner';

    IF NOT FOUND
       OR NOT v_role_rec.rolcanlogin
       OR v_role_rec.rolsuper
       OR v_role_rec.rolcreatedb
       OR v_role_rec.rolcreaterole
       OR v_role_rec.rolinherit
       OR v_role_rec.rolreplication
       OR v_role_rec.rolbypassrls THEN
        RAISE EXCEPTION 'TEST 16 FAILED: migration_owner missing or attributes violate LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS!';
    END IF;

    IF NOT has_schema_privilege('migration_owner', 'public', 'USAGE')
       OR NOT has_schema_privilege('migration_owner', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'TEST 16 FAILED: migration_owner lacks USAGE or CREATE privilege on schema public!';
    END IF;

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

    IF EXISTS (
        SELECT 1 FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename IN (
              'accounts', 'account_security_credentials', 'tourist_profiles',
              'destination_categories', 'destinations', 'destination_secondary_categories',
              'destination_locations', 'destination_media', 'destination_opening_hours',
              'destination_verifications', 'verification_evidence', 'verification_records',
              'saved_destinations', 'audit_logs', 'audit_log_telemetry',
              'audit_maintenance_runs', 'audit_telemetry_purge_policy'
          )
          AND tableowner <> 'migration_owner'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: All 17 application tables must be owned exclusively by migration_owner!';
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
              'trg_prevent_audit_log_mutation',
              'trg_prevent_audit_maintenance_runs_mutation'
          )
          AND pg_get_function_identity_arguments(p.oid) = ''
          AND owner_r.rolname <> 'migration_owner'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: All 5 application trigger functions must be owned exclusively by migration_owner!';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger tg
        JOIN pg_class c ON c.oid = tg.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'audit_maintenance_runs'
          AND tg.tgname = 'trg_audit_maintenance_runs_immutable'
          AND NOT tg.tgisinternal
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: Trigger trg_audit_maintenance_runs_immutable missing on public.audit_maintenance_runs!';
    END IF;

    BEGIN
        DELETE FROM public.audit_maintenance_runs WHERE false;
        RAISE EXCEPTION 'TEST 16 FAILED: Statement-level DELETE unexpectedly bypassed trg_audit_maintenance_runs_immutable!';
    EXCEPTION
        WHEN raise_exception THEN
            NULL;
    END;

    BEGIN
        UPDATE public.audit_maintenance_runs SET execution_status = 'failed' WHERE false;
        RAISE EXCEPTION 'TEST 16 FAILED: Statement-level UPDATE unexpectedly bypassed trg_audit_maintenance_runs_immutable!';
    EXCEPTION
        WHEN raise_exception THEN
            NULL;
    END;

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
        RAISE EXCEPTION 'TEST 16 FAILED: Runtime LOGIN roles must NOT receive direct table grants!';
    END IF;

    IF EXISTS (
        SELECT 1 FROM information_schema.role_table_grants
        WHERE table_schema = 'public'
          AND grantee = 'migration_owner'
          AND grantor <> 'migration_owner'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: migration_owner must NOT receive delegated runtime table grants from external roles!';
    END IF;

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

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
        WHERE n.nspname = 'public'
          AND p.proname = 'trg_prevent_system_account_child_records'
          AND pg_catalog.pg_get_function_identity_arguments(p.oid) = ''
          AND acl.grantee = 0::oid
          AND acl.privilege_type = 'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: EXECUTE on trg_prevent_system_account_child_records() must be revoked from PUBLIC!';
    END IF;

    FOREACH v_other IN ARRAY v_runtime_all LOOP
        IF has_function_privilege(v_other, 'public.trg_prevent_system_account_child_records()', 'EXECUTE') THEN
            RAISE EXCEPTION 'TEST 16 FAILED: EXECUTE on trg_prevent_system_account_child_records() must be revoked from runtime role "%"!', v_other;
        END IF;
        IF has_function_privilege(v_other, 'public.trg_prevent_audit_maintenance_runs_mutation()', 'EXECUTE') THEN
            RAISE EXCEPTION 'TEST 16 FAILED: EXECUTE on trg_prevent_audit_maintenance_runs_mutation() must be revoked from runtime role "%"!', v_other;
        END IF;
    END LOOP;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
        WHERE n.nspname = 'public'
          AND p.proname = 'trg_prevent_audit_maintenance_runs_mutation'
          AND pg_catalog.pg_get_function_identity_arguments(p.oid) = ''
          AND acl.grantee = 0::oid
          AND acl.privilege_type = 'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: EXECUTE on trg_prevent_audit_maintenance_runs_mutation() must be revoked from PUBLIC!';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles owner_r ON owner_r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname = 'purge_eligible_audit_log_telemetry'
          AND pg_get_function_identity_arguments(p.oid) = 'p_batch_limit integer'
          AND p.prosecdef = TRUE
          AND owner_r.rolname = 'migration_owner'
          AND p.proconfig IS NOT NULL
          AND EXISTS (
              SELECT 1
              FROM unnest(p.proconfig) AS cfg
              WHERE replace(replace(cfg, ' ', ''), '"', '') = 'search_path=pg_catalog,public'
          )
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: purge_eligible_audit_log_telemetry(integer) must execute as SECURITY DEFINER owned by migration_owner with pinned pg_catalog, public search_path!';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles owner_r ON owner_r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname = 'is_valid_audit_maintenance_metadata'
          AND pg_get_function_identity_arguments(p.oid) = 'p_metadata jsonb'
          AND p.prosecdef = FALSE
          AND p.provolatile = 'i'
          AND owner_r.rolname = 'migration_owner'
          AND p.proconfig IS NOT NULL
          AND EXISTS (
              SELECT 1
              FROM unnest(p.proconfig) AS cfg
              WHERE replace(replace(cfg, ' ', ''), '"', '') = 'search_path=pg_catalog,public'
          )
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: is_valid_audit_maintenance_metadata(jsonb) must be IMMUTABLE INVOKER owned by migration_owner with pinned pg_catalog, public search_path!';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
        WHERE n.nspname = 'public'
          AND p.proname IN ('purge_eligible_audit_log_telemetry', 'is_valid_audit_maintenance_metadata')
          AND acl.grantee = 0::oid
          AND acl.privilege_type = 'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: EXECUTE on purge/metadata functions must be revoked from PUBLIC!';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'audit_maintenance_runs'
          AND con.conname = 'ck_audit_maint_runs_metadata_safe'
          AND con.contype = 'c'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: ck_audit_maint_runs_metadata_safe missing on public.audit_maintenance_runs!';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.audit_telemetry_purge_policy
        WHERE id = 1 AND (purge_enabled IS TRUE OR purge_grace_days IS NOT NULL OR requires_anonymized IS NOT TRUE)
    ) OR NOT EXISTS (SELECT 1 FROM public.audit_telemetry_purge_policy WHERE id = 1) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: audit_telemetry_purge_policy singleton must be seeded fail-closed (purge_enabled = FALSE, purge_grace_days = NULL)!';
    END IF;

    -- Phase 10 (TASK 02-B3-D2): Run lifecycle schema, indexes, constraints, trigger & SECURITY DEFINER functions
    IF NOT EXISTS (
        SELECT 1
        FROM information_schema.columns c_run
        JOIN information_schema.columns c_comp
          ON c_comp.table_schema = c_run.table_schema
         AND c_comp.table_name = c_run.table_name
        WHERE c_run.table_schema = 'public'
          AND c_run.table_name = 'audit_maintenance_runs'
          AND c_run.column_name = 'run_id'
          AND c_run.udt_name = 'uuid'
          AND c_run.is_nullable = 'NO'
          AND c_comp.column_name = 'completed_at'
          AND c_comp.is_nullable = 'YES'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: audit_maintenance_runs must define NOT NULL UUID run_id and nullable completed_at!';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_class cls
        JOIN pg_namespace n ON n.oid = cls.relnamespace
        JOIN pg_index idx ON idx.indexrelid = cls.oid
        WHERE n.nspname = 'public' AND cls.relname = 'idx_audit_maint_runs_run_lifecycle'
          AND idx.indisvalid = TRUE AND idx.indisready = TRUE
    ) OR NOT EXISTS (
        SELECT 1 FROM pg_class cls
        JOIN pg_namespace n ON n.oid = cls.relnamespace
        JOIN pg_index idx ON idx.indexrelid = cls.oid
        WHERE n.nspname = 'public' AND cls.relname = 'uq_audit_maint_runs_one_started'
          AND idx.indisunique = TRUE AND idx.indisvalid = TRUE AND idx.indisready = TRUE AND idx.indpred IS NOT NULL
    ) OR NOT EXISTS (
        SELECT 1 FROM pg_class cls
        JOIN pg_namespace n ON n.oid = cls.relnamespace
        JOIN pg_index idx ON idx.indexrelid = cls.oid
        WHERE n.nspname = 'public' AND cls.relname = 'uq_audit_maint_runs_one_terminal'
          AND idx.indisunique = TRUE AND idx.indisvalid = TRUE AND idx.indisready = TRUE AND idx.indpred IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: Phase 10 run lifecycle indexes missing, non-unique, or invalid on audit_maintenance_runs!';
    END IF;

    IF (
        SELECT count(*)
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = 'audit_maintenance_runs'
          AND con.contype = 'c'
          AND con.conname IN (
              'ck_audit_maint_runs_status',
              'ck_audit_maint_runs_worker_id_safe',
              'ck_audit_maint_runs_lifecycle_timestamps',
              'ck_audit_maint_runs_error_code_safe'
          )
    ) <> 4 THEN
        RAISE EXCEPTION 'TEST 16 FAILED: One or more Phase 10 CHECK constraints missing on audit_maintenance_runs!';
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE n.nspname = 'public'
          AND c.relname = 'audit_maintenance_runs'
          AND t.tgname = 'trg_enforce_audit_maintenance_run_lifecycle'
          AND p.proname = 'trg_validate_audit_maintenance_run_transition'
          AND NOT t.tgisinternal
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: trg_enforce_audit_maintenance_run_lifecycle trigger missing on public.audit_maintenance_runs!';
    END IF;

    IF (
        SELECT count(*)
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles owner_r ON owner_r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.prosecdef = TRUE
          AND owner_r.rolname = 'migration_owner'
          AND p.proconfig IS NOT NULL
          AND EXISTS (
              SELECT 1
              FROM unnest(p.proconfig) AS cfg
              WHERE replace(replace(cfg, ' ', ''), '"', '') = 'search_path=pg_catalog,public'
          )
          AND (
              (p.proname = 'trg_validate_audit_maintenance_run_transition' AND pg_get_function_identity_arguments(p.oid) = '')
              OR (p.proname = 'start_audit_maintenance_run' AND pg_get_function_identity_arguments(p.oid) = 'p_event_type character varying, p_worker_instance_id character varying, p_operational_metadata jsonb, p_run_id uuid')
              OR (p.proname = 'complete_audit_maintenance_run' AND pg_get_function_identity_arguments(p.oid) = 'p_run_id uuid, p_batches_processed integer, p_rows_scanned integer, p_rows_anonymized integer, p_rows_purged integer, p_poison_rows_skipped integer, p_watermark_audit_log_id uuid, p_operational_metadata jsonb')
              OR (p.proname = 'fail_audit_maintenance_run' AND pg_get_function_identity_arguments(p.oid) = 'p_run_id uuid, p_error_code character varying, p_batches_processed integer, p_rows_scanned integer, p_rows_anonymized integer, p_rows_purged integer, p_poison_rows_skipped integer, p_watermark_audit_log_id uuid, p_operational_metadata jsonb')
          )
    ) <> 4 THEN
        RAISE EXCEPTION 'TEST 16 FAILED: Phase 10 lifecycle functions must be SECURITY DEFINER owned by migration_owner with pinned pg_catalog, public search_path!';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
        WHERE n.nspname = 'public'
          AND p.proname IN (
              'trg_validate_audit_maintenance_run_transition',
              'start_audit_maintenance_run',
              'complete_audit_maintenance_run',
              'fail_audit_maintenance_run'
          )
          AND acl.grantee = 0::oid
          AND acl.privilege_type = 'EXECUTE'
    ) THEN
        RAISE EXCEPTION 'TEST 16 FAILED: EXECUTE on Phase 10 run lifecycle functions must be revoked from PUBLIC!';
    END IF;

    RAISE NOTICE 'Test 16 PASSED: View redaction, 9-role LOGIN/NOLOGIN inventory, memberships, ownership, and trigger hardening verified.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 17A: Mandatory Catalog Least-Privilege Matrix (No Silent Role Skips)
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_rel TEXT;
BEGIN
    IF has_table_privilege('app_user_login', 'destination_locations', 'SELECT')
       OR has_table_privilege('app_user', 'destination_locations', 'SELECT')
       OR has_table_privilege('app_user_login', 'accounts', 'SELECT')
       OR has_table_privilege('app_user_login', 'account_security_credentials', 'SELECT')
       OR has_table_privilege('app_user_login', 'audit_logs', 'SELECT')
       OR NOT has_table_privilege('app_user_login', 'v_public_destination_locations', 'SELECT') THEN
        RAISE EXCEPTION 'TEST 17A FAILED: app_user/app_user_login least-privilege catalog boundary violated!';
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
        RAISE EXCEPTION 'TEST 17A FAILED: auth_service_role/auth_service_login least-privilege catalog boundary violated!';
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
       OR NOT has_table_privilege('admin_service_login', 'audit_logs', 'INSERT')
       OR NOT has_table_privilege('admin_service_login', 'audit_maintenance_runs', 'SELECT')
       OR has_table_privilege('admin_service_login', 'audit_maintenance_runs', 'INSERT')
       OR has_table_privilege('admin_service_login', 'audit_maintenance_runs', 'UPDATE')
       OR has_table_privilege('admin_service_login', 'audit_maintenance_runs', 'DELETE')
       OR NOT has_table_privilege('admin_service_login', 'audit_telemetry_purge_policy', 'SELECT')
       OR has_table_privilege('admin_service_login', 'audit_telemetry_purge_policy', 'INSERT')
       OR has_table_privilege('admin_service_login', 'audit_telemetry_purge_policy', 'UPDATE')
       OR has_table_privilege('admin_service_login', 'audit_telemetry_purge_policy', 'DELETE')
       OR has_function_privilege('admin_service_login', 'public.purge_eligible_audit_log_telemetry(integer)', 'EXECUTE')
       OR has_function_privilege('admin_service_login', 'public.start_audit_maintenance_run(character varying, character varying, jsonb, uuid)', 'EXECUTE')
       OR has_function_privilege('admin_service_login', 'public.complete_audit_maintenance_run(uuid, integer, integer, integer, integer, integer, uuid, jsonb)', 'EXECUTE')
       OR has_function_privilege('admin_service_login', 'public.fail_audit_maintenance_run(uuid, character varying, integer, integer, integer, integer, integer, uuid, jsonb)', 'EXECUTE')
       OR has_function_privilege('admin_service_login', 'public.trg_validate_audit_maintenance_run_transition()', 'EXECUTE') THEN
        RAISE EXCEPTION 'TEST 17A FAILED: admin_service_role/admin_service_login credential or audit catalog boundary violated!';
    END IF;

    IF has_table_privilege('app_user_login', 'audit_maintenance_runs', 'SELECT')
       OR has_table_privilege('app_user_login', 'audit_maintenance_runs', 'INSERT')
       OR has_table_privilege('auth_service_login', 'audit_maintenance_runs', 'SELECT')
       OR has_table_privilege('auth_service_login', 'audit_maintenance_runs', 'INSERT')
       OR has_table_privilege('app_user_login', 'audit_telemetry_purge_policy', 'SELECT')
       OR has_table_privilege('auth_service_login', 'audit_telemetry_purge_policy', 'SELECT')
       OR has_function_privilege('app_user_login', 'public.purge_eligible_audit_log_telemetry(integer)', 'EXECUTE')
       OR has_function_privilege('auth_service_login', 'public.purge_eligible_audit_log_telemetry(integer)', 'EXECUTE')
       OR has_function_privilege('app_user_login', 'public.start_audit_maintenance_run(character varying, character varying, jsonb, uuid)', 'EXECUTE')
       OR has_function_privilege('auth_service_login', 'public.start_audit_maintenance_run(character varying, character varying, jsonb, uuid)', 'EXECUTE')
       OR has_function_privilege('app_user_login', 'public.complete_audit_maintenance_run(uuid, integer, integer, integer, integer, integer, uuid, jsonb)', 'EXECUTE')
       OR has_function_privilege('auth_service_login', 'public.complete_audit_maintenance_run(uuid, integer, integer, integer, integer, integer, uuid, jsonb)', 'EXECUTE')
       OR has_function_privilege('app_user_login', 'public.fail_audit_maintenance_run(uuid, character varying, integer, integer, integer, integer, integer, uuid, jsonb)', 'EXECUTE')
       OR has_function_privilege('auth_service_login', 'public.fail_audit_maintenance_run(uuid, character varying, integer, integer, integer, integer, integer, uuid, jsonb)', 'EXECUTE') THEN
        RAISE EXCEPTION 'TEST 17A FAILED: app_user_login / auth_service_login must have ZERO privileges on audit_maintenance_runs, audit_telemetry_purge_policy, or purge/lifecycle functions!';
    END IF;

    IF has_table_privilege('audit_maintenance_login', 'audit_logs', 'SELECT')
       OR has_table_privilege('audit_maintenance_login', 'audit_logs', 'INSERT')
       OR has_table_privilege('audit_maintenance_login', 'audit_logs', 'UPDATE')
       OR has_table_privilege('audit_maintenance_login', 'audit_logs', 'DELETE')
       OR has_table_privilege('audit_maintenance_login', 'v_domain_audit_logs', 'SELECT')
       OR has_table_privilege('audit_maintenance_login', 'v_domain_audit_logs', 'INSERT')
       OR has_table_privilege('audit_maintenance_login', 'v_domain_audit_logs', 'UPDATE')
       OR has_table_privilege('audit_maintenance_login', 'v_domain_audit_logs', 'DELETE')
       OR has_table_privilege('audit_maintenance_login', 'audit_log_telemetry', 'INSERT')
       OR NOT has_table_privilege('audit_maintenance_login', 'audit_log_telemetry', 'SELECT')
       OR has_table_privilege('audit_maintenance_login', 'audit_log_telemetry', 'DELETE')
       OR NOT has_function_privilege('audit_maintenance_login', 'public.purge_eligible_audit_log_telemetry(integer)', 'EXECUTE')
       OR NOT has_function_privilege('audit_maintenance_login', 'public.is_valid_audit_maintenance_metadata(jsonb)', 'EXECUTE')
       OR has_table_privilege('audit_maintenance_login', 'audit_telemetry_purge_policy', 'SELECT')
       OR has_table_privilege('audit_maintenance_login', 'audit_telemetry_purge_policy', 'INSERT')
       OR has_table_privilege('audit_maintenance_login', 'audit_telemetry_purge_policy', 'UPDATE')
       OR has_table_privilege('audit_maintenance_login', 'audit_telemetry_purge_policy', 'DELETE')
       OR has_column_privilege('audit_maintenance_login', 'audit_log_telemetry', 'retention_expires_at', 'UPDATE')
       OR has_column_privilege('audit_maintenance_login', 'audit_log_telemetry', 'audit_log_id', 'UPDATE')
       OR NOT has_column_privilege('audit_maintenance_login', 'audit_log_telemetry', 'actor_email', 'UPDATE')
       OR NOT has_column_privilege('audit_maintenance_login', 'audit_log_telemetry', 'ip_address', 'UPDATE')
       OR NOT has_column_privilege('audit_maintenance_login', 'audit_log_telemetry', 'user_agent', 'UPDATE')
       OR NOT has_column_privilege('audit_maintenance_login', 'audit_log_telemetry', 'previous_state_snapshot', 'UPDATE')
       OR NOT has_column_privilege('audit_maintenance_login', 'audit_log_telemetry', 'new_state_snapshot', 'UPDATE')
       OR NOT has_column_privilege('audit_maintenance_login', 'audit_log_telemetry', 'context_notes', 'UPDATE')
       OR NOT has_column_privilege('audit_maintenance_login', 'audit_log_telemetry', 'is_anonymized', 'UPDATE')
       OR NOT has_column_privilege('audit_maintenance_login', 'audit_log_telemetry', 'anonymized_at', 'UPDATE')
       OR NOT has_table_privilege('audit_maintenance_login', 'audit_maintenance_runs', 'SELECT')
       OR NOT has_table_privilege('audit_maintenance_login', 'audit_maintenance_runs', 'INSERT')
       OR has_table_privilege('audit_maintenance_login', 'audit_maintenance_runs', 'UPDATE')
       OR has_table_privilege('audit_maintenance_login', 'audit_maintenance_runs', 'DELETE')
       OR NOT has_function_privilege('audit_maintenance_login', 'public.start_audit_maintenance_run(character varying, character varying, jsonb, uuid)', 'EXECUTE')
       OR NOT has_function_privilege('audit_maintenance_login', 'public.complete_audit_maintenance_run(uuid, integer, integer, integer, integer, integer, uuid, jsonb)', 'EXECUTE')
       OR NOT has_function_privilege('audit_maintenance_login', 'public.fail_audit_maintenance_run(uuid, character varying, integer, integer, integer, integer, integer, uuid, jsonb)', 'EXECUTE')
       OR has_function_privilege('audit_maintenance_login', 'public.trg_validate_audit_maintenance_run_transition()', 'EXECUTE')
       OR has_table_privilege('audit_maintenance_login', 'v_public_destination_locations', 'SELECT') THEN
        RAISE EXCEPTION 'TEST 17A FAILED: audit_maintenance_role/audit_maintenance_login hardened audit catalog boundary violated!';
    END IF;

    FOR v_rel IN
        SELECT rel_name FROM unnest(ARRAY[
            'accounts', 'account_security_credentials', 'tourist_profiles',
            'destination_categories', 'destinations', 'destination_secondary_categories',
            'destination_locations', 'destination_media', 'destination_opening_hours',
            'destination_verifications', 'verification_evidence', 'verification_records',
            'saved_destinations'
        ]) AS rel_name
    LOOP
        IF has_table_privilege('audit_maintenance_login', v_rel, 'SELECT')
           OR has_table_privilege('audit_maintenance_login', v_rel, 'INSERT')
           OR has_table_privilege('audit_maintenance_login', v_rel, 'UPDATE')
           OR has_table_privilege('audit_maintenance_login', v_rel, 'DELETE') THEN
            RAISE EXCEPTION 'TEST 17A FAILED: audit_maintenance_login must have ZERO catalog privilege on non-audit relation "%"!', v_rel;
        END IF;
    END LOOP;

    RAISE NOTICE 'Test 17A PASSED: Role catalog privilege boundaries verified across all 5 identities.';
END;
$$;

-- ------------------------------------------------------------------------------
-- Test 17C: PUBLIC Pseudo-Role Catalog ACL Inspection & Regression Coverage
-- ------------------------------------------------------------------------------
DO $$
DECLARE
    v_rel TEXT;
    v_app_user_oid OID;
    v_owner_oid OID;
    v_public_exec BOOLEAN;
    v_app_user_exec BOOLEAN;
BEGIN
    SELECT oid INTO v_app_user_oid FROM pg_catalog.pg_roles WHERE rolname = 'app_user';
    SELECT oid INTO v_owner_oid FROM pg_catalog.pg_roles WHERE rolname = 'migration_owner';

    IF v_app_user_oid IS NULL OR v_owner_oid IS NULL THEN
        RAISE EXCEPTION 'TEST 17C FAILED: Required roles (app_user, migration_owner) missing!';
    END IF;

    -- 1. Confirm PUBLIC (grantee = 0) holds zero relation ACL grants on restricted internal objects
    FOREACH v_rel IN ARRAY ARRAY[
        'destination_locations',
        'account_security_credentials',
        'accounts',
        'audit_logs',
        'audit_log_telemetry',
        'audit_maintenance_runs',
        'audit_telemetry_purge_policy',
        'v_domain_audit_logs'
    ] LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = v_rel
        ) THEN
            RAISE EXCEPTION 'TEST 17C FAILED: Restricted relation "public.%" does not exist!', v_rel;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS acl
            WHERE n.nspname = 'public'
              AND c.relname = v_rel
              AND acl.grantee = 0::oid
        ) THEN
            RAISE EXCEPTION 'TEST 17C FAILED: PUBLIC (grantee = 0) retains direct ACL grant on restricted relation "public.%"!', v_rel;
        END IF;
    END LOOP;

    -- 2. Confirm NULL schema default ACL expansion evaluates cleanly without confusing owner with PUBLIC
    IF EXISTS (
        SELECT 1
        FROM aclexplode(acldefault('n', v_owner_oid)) AS acl
        WHERE acl.grantee = 0::oid AND acl.privilege_type = 'CREATE'
    ) THEN
        RAISE EXCEPTION 'TEST 17C FAILED: Default schema ACL unexpectedly grants CREATE to PUBLIC!';
    END IF;

    -- 3. Regression coverage on real pg_proc ACL states (NULL -> named-role only -> PUBLIC -> revoked)
    EXECUTE 'CREATE FUNCTION pg_temp._b1c_acl_probe() RETURNS INT LANGUAGE sql AS ''SELECT 1''';

    SELECT
        EXISTS (
            SELECT 1
            FROM pg_catalog.pg_proc p
            JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
            CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
            WHERE n.oid = pg_my_temp_schema()
              AND p.proname = '_b1c_acl_probe'
              AND acl.grantee = 0::oid
              AND acl.privilege_type = 'EXECUTE'
        )
    INTO v_public_exec;

    IF NOT v_public_exec THEN
        RAISE EXCEPTION 'TEST 17C FAILED (Regression): NULL proacl must detect default PUBLIC EXECUTE via acldefault!';
    END IF;

    EXECUTE 'REVOKE ALL ON FUNCTION pg_temp._b1c_acl_probe() FROM PUBLIC';
    EXECUTE 'GRANT EXECUTE ON FUNCTION pg_temp._b1c_acl_probe() TO app_user';

    SELECT
        EXISTS (
            SELECT 1
            FROM pg_catalog.pg_proc p
            CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
            WHERE p.pronamespace = pg_my_temp_schema()
              AND p.proname = '_b1c_acl_probe'
              AND acl.grantee = 0::oid
              AND acl.privilege_type = 'EXECUTE'
        ),
        EXISTS (
            SELECT 1
            FROM pg_catalog.pg_proc p
            CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
            WHERE p.pronamespace = pg_my_temp_schema()
              AND p.proname = '_b1c_acl_probe'
              AND acl.grantee = v_app_user_oid
              AND acl.privilege_type = 'EXECUTE'
        )
    INTO v_public_exec, v_app_user_exec;

    IF v_public_exec OR NOT v_app_user_exec THEN
        RAISE EXCEPTION 'TEST 17C FAILED (Regression): Named-role ACL confused with PUBLIC or missed named role grant (public=%, app_user=%)!',
            v_public_exec, v_app_user_exec;
    END IF;

    EXECUTE 'GRANT EXECUTE ON FUNCTION pg_temp._b1c_acl_probe() TO PUBLIC';
    SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
        WHERE p.pronamespace = pg_my_temp_schema()
          AND p.proname = '_b1c_acl_probe'
          AND acl.grantee = 0::oid
          AND acl.privilege_type = 'EXECUTE'
    ) INTO v_public_exec;

    IF NOT v_public_exec THEN
        RAISE EXCEPTION 'TEST 17C FAILED (Regression): Explicit GRANT EXECUTE TO PUBLIC was not detected by aclexplode!';
    END IF;

    EXECUTE 'REVOKE ALL ON FUNCTION pg_temp._b1c_acl_probe() FROM PUBLIC, app_user';
    EXECUTE 'DROP FUNCTION pg_temp._b1c_acl_probe()';

    RAISE NOTICE 'Test 17C PASSED: PUBLIC (grantee = 0) catalog ACL checks and NULL/named-role regression probes verified.';
END;
$$;
