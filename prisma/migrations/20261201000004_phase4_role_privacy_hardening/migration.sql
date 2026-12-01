-- ==============================================================================
-- Migration: 20261201000004_phase4_role_privacy_hardening
-- Phase 4: Restricted Location Privacy View Hardening & 4-Role Least Privilege
-- Reference: task_02_b1_a_inspection_and_role_plan.md
-- ==============================================================================

-- 1. Harden `v_public_destination_locations` View with `security_barrier = true`
-- Masks postal_code, nearest_transit_hub, and formatted_address whenever is_restricted = TRUE.
-- Note: PostgreSQL CREATE OR REPLACE VIEW preserves existing column order (#1-#13)
-- and appends `formatted_address` at column #14.
CREATE OR REPLACE VIEW v_public_destination_locations
WITH (security_barrier = true) AS
SELECT
    dl.destination_id,
    dl.is_restricted,
    dl.restriction_reason,
    CASE
        WHEN dl.is_restricted THEN dl.public_approximate_centroid
        ELSE dl.coordinates
    END AS public_coordinates,
    CASE
        WHEN dl.is_restricted THEN dl.public_approximate_display_name
        ELSE dl.locality
    END AS public_locality_name,
    dl.taluk_or_subdivision,
    dl.district,
    dl.state_or_province,
    dl.country_code,
    CASE
        WHEN dl.is_restricted THEN NULL::varchar(20)
        ELSE dl.postal_code
    END AS postal_code,
    CASE
        WHEN dl.is_restricted THEN NULL::jsonb
        ELSE dl.nearest_transit_hub
    END AS nearest_transit_hub,
    dl.created_at,
    dl.updated_at,
    CASE
        WHEN dl.is_restricted THEN NULL::text
        ELSE dl.formatted_address
    END AS formatted_address
FROM destination_locations dl;

-- 2. Enforce Baseline PUBLIC Revocations (Sensitive Internal Tables & Views)
REVOKE ALL ON destination_locations FROM PUBLIC;
REVOKE ALL ON account_security_credentials FROM PUBLIC;
REVOKE ALL ON accounts FROM PUBLIC;
REVOKE ALL ON audit_logs FROM PUBLIC;
REVOKE ALL ON audit_log_telemetry FROM PUBLIC;
REVOKE ALL ON v_domain_audit_logs FROM PUBLIC;

-- Revoke schema CREATE from PUBLIC when current migration role owns or has authority over `public`
DO $$
BEGIN
    EXECUTE 'REVOKE CREATE ON SCHEMA public FROM PUBLIC';
EXCEPTION
    WHEN insufficient_privilege THEN
        RAISE NOTICE 'Skipping REVOKE CREATE ON SCHEMA public FROM PUBLIC due to insufficient privilege on managed host.';
END;
$$;

-- 3. Provision Application Database Roles safely (tolerate managed hosts lacking CREATEROLE)
DO $$
DECLARE
    v_role TEXT;
    v_roles TEXT[] := ARRAY['app_user', 'auth_service_role', 'admin_service_role', 'audit_maintenance_role'];
BEGIN
    FOREACH v_role IN ARRAY v_roles LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            BEGIN
                EXECUTE format('CREATE ROLE %I', v_role);
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE NOTICE 'Skipping CREATE ROLE %: insufficient privilege; pre-provision via managed host provider.', v_role;
            END;
        END IF;
    END LOOP;
END;
$$;

-- 4. Least-Privilege Schema Grants (No CREATE on public for runtime roles; grant extension schema usage if separate)
DO $$
DECLARE
    v_role TEXT;
    v_runtime_roles TEXT[] := ARRAY['app_user', 'auth_service_role', 'admin_service_role', 'audit_maintenance_role'];
    v_has_extensions_schema BOOLEAN;
BEGIN
    SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'extensions') INTO v_has_extensions_schema;

    FOREACH v_role IN ARRAY v_runtime_roles LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', v_role);
            BEGIN
                EXECUTE format('REVOKE CREATE ON SCHEMA public FROM %I', v_role);
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE NOTICE 'Skipping REVOKE CREATE ON SCHEMA public FROM %', v_role;
            END;
            IF v_has_extensions_schema THEN
                EXECUTE format('GRANT USAGE ON SCHEMA extensions TO %I', v_role);
            END IF;
        END IF;
    END LOOP;
END;
$$;

-- 5. Apply Per-Role Object & Column Least Privileges Conditionally

-- 5a. app_user: Public discovery (via view ONLY) + traveler bookmarks/profiles
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
        REVOKE ALL ON accounts, account_security_credentials, tourist_profiles,
                      destination_categories, destinations, destination_secondary_categories,
                      destination_locations, destination_media, destination_opening_hours,
                      destination_verifications, verification_evidence, verification_records,
                      saved_destinations, audit_logs, audit_log_telemetry,
                      v_public_destination_locations, v_domain_audit_logs FROM app_user;

        GRANT SELECT ON destination_categories, destinations, destination_secondary_categories,
                        destination_media, destination_opening_hours, destination_verifications,
                        verification_evidence, verification_records TO app_user;
        GRANT SELECT ON v_public_destination_locations TO app_user;
        GRANT SELECT, INSERT, UPDATE, DELETE ON saved_destinations TO app_user;
        GRANT SELECT, INSERT, UPDATE ON tourist_profiles TO app_user;
    END IF;
END;
$$;

-- 5b. auth_service_role: Registration, login, lockout counters, refresh & JWT revocation verification
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth_service_role') THEN
        REVOKE ALL ON accounts, account_security_credentials, tourist_profiles,
                      destination_categories, destinations, destination_secondary_categories,
                      destination_locations, destination_media, destination_opening_hours,
                      destination_verifications, verification_evidence, verification_records,
                      saved_destinations, audit_logs, audit_log_telemetry,
                      v_public_destination_locations, v_domain_audit_logs FROM auth_service_role;

        GRANT SELECT, INSERT ON accounts TO auth_service_role;
        GRANT UPDATE (email, phone, email_verified, phone_verified, status, last_login_at, updated_at)
            ON accounts TO auth_service_role;

        GRANT SELECT, INSERT ON account_security_credentials TO auth_service_role;
        GRANT UPDATE (
            password_hash,
            mfa_enabled,
            mfa_secret_encrypted,
            failed_login_attempts,
            locked_until,
            password_changed_at,
            updated_at
        ) ON account_security_credentials TO auth_service_role;

        GRANT SELECT, INSERT ON tourist_profiles TO auth_service_role;
    END IF;
END;
$$;

-- 5c. admin_service_role: Destination curation, raw location inspection & append-only audit insertion
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'admin_service_role') THEN
        REVOKE ALL ON accounts, account_security_credentials, tourist_profiles,
                      destination_categories, destinations, destination_secondary_categories,
                      destination_locations, destination_media, destination_opening_hours,
                      destination_verifications, verification_evidence, verification_records,
                      saved_destinations, audit_logs, audit_log_telemetry,
                      v_public_destination_locations, v_domain_audit_logs FROM admin_service_role;

        GRANT SELECT ON accounts, destination_categories, v_public_destination_locations TO admin_service_role;
        GRANT UPDATE (role, status, updated_at) ON accounts TO admin_service_role;

        GRANT SELECT, INSERT, UPDATE ON destinations, destination_locations, destination_media,
                                        destination_opening_hours, destination_verifications,
                                        verification_evidence, verification_records TO admin_service_role;
        GRANT SELECT, INSERT, DELETE ON destination_secondary_categories TO admin_service_role;

        GRANT SELECT, INSERT ON audit_logs TO admin_service_role;
        GRANT SELECT, INSERT ON audit_log_telemetry TO admin_service_role;
        GRANT SELECT ON v_domain_audit_logs TO admin_service_role;
    END IF;
END;
$$;

-- 5d. audit_maintenance_role: Scheduled PII anonymization & retention cleanup on telemetry only
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_maintenance_role') THEN
        REVOKE ALL ON audit_logs, audit_log_telemetry, v_domain_audit_logs FROM audit_maintenance_role;
        GRANT SELECT, INSERT ON audit_logs TO audit_maintenance_role;
        GRANT SELECT, UPDATE, DELETE ON audit_log_telemetry TO audit_maintenance_role;
        GRANT SELECT ON v_domain_audit_logs TO audit_maintenance_role;
    END IF;
END;
$$;

-- 6. Harden Cross-Table Trigger Function for Least-Privilege Role Execution
-- Re-defines Phase 1 trg_prevent_system_account_child_records() as SECURITY DEFINER with a pinned
-- pg_catalog, public search_path, schema-qualified public.accounts lookup, and revoked PUBLIC EXECUTE
-- so app_user and auth_service_role writes succeed without exposing accounts or leaving trigger EXECUTE open.
CREATE OR REPLACE FUNCTION public.trg_prevent_system_account_child_records()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_account_type VARCHAR(32);
BEGIN
    SELECT type INTO v_account_type
      FROM public.accounts
     WHERE id = NEW.account_id
     FOR UPDATE;
    IF v_account_type = 'system' THEN
        RAISE EXCEPTION 'INTEGRITY VIOLATION: System accounts (type = system) are strictly barred from possessing security credentials, tourist profiles, or saved destinations.';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_prevent_system_account_child_records() FROM PUBLIC;

DO $$
DECLARE
    v_role TEXT;
    v_roles TEXT[] := ARRAY['app_user', 'auth_service_role', 'admin_service_role', 'audit_maintenance_role'];
BEGIN
    FOREACH v_role IN ARRAY v_roles LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            EXECUTE format('REVOKE ALL ON FUNCTION public.trg_prevent_system_account_child_records() FROM %I', v_role);
        END IF;
    END LOOP;
END;
$$;
