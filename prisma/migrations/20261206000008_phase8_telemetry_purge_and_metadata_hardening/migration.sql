-- ==============================================================================
-- Migration: 20261206000008_phase8_telemetry_purge_and_metadata_hardening
-- Phase 8: Enforce Audit Telemetry Purge Eligibility & Maintenance Metadata Safety
-- Reference: TASK 02-B3-C1-R1 (Remediating Red-Team Findings F1 & F2)
-- ==============================================================================
-- Security Objectives:
-- 1. (F1) Eliminate unrestricted DELETE bypass on `public.audit_log_telemetry` by
--    revoking direct DELETE from `audit_maintenance_role` and `audit_maintenance_login`.
-- 2. (F1) Create `public.audit_telemetry_purge_policy` (owned by `migration_owner`)
--    seeded FAIL-CLOSED (`purge_enabled = FALSE, purge_grace_days = NULL`) because
--    no approved `AUDIT_TELEMETRY_PURGE_GRACE_DAYS` duration has been established in
--    project policy yet. Runtime roles cannot modify the policy table (`42501`).
-- 3. (F1) Create `migration_owner`-owned `SECURITY DEFINER` purge function
--    `public.purge_eligible_audit_log_telemetry(INTEGER)` with pinned
--    `search_path = pg_catalog, public`, strict argument bounds (`1..1000`),
--    fail-closed policy enforcement, bounded `FOR UPDATE OF alt SKIP LOCKED` delete,
--    and `EXECUTE` granted exclusively to `audit_maintenance_role`. Enforces:
--      - `is_anonymized = TRUE`
--      - `anonymized_at IS NOT NULL`
--      - `retention_expires_at <= CURRENT_TIMESTAMP`
--      - `anonymized_at <= CURRENT_TIMESTAMP - make_interval(days => purge_grace_days)`
--      - parent `public.audit_logs` record remains intact and immutable
-- 4. (F2) Create `migration_owner`-owned `IMMUTABLE` validator function
--    `public.is_valid_audit_maintenance_metadata(JSONB)` and attach `CHECK`
--    constraint `ck_audit_maint_runs_metadata_safe` to `public.audit_maintenance_runs`
--    rejecting (`23514`) disallowed/sensitive keys, nested objects/arrays, mixed-case
--    or separator variations, secret/PII values, non-object JSON, and > 8192B JSON
--    loudly without silently stripping invalid fields.
-- ==============================================================================

-- 1. Create Singleton Fail-Closed Purge Policy Table (Owned by `migration_owner`)
CREATE TABLE public.audit_telemetry_purge_policy (
    id INTEGER PRIMARY KEY DEFAULT 1,
    purge_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    purge_grace_days INTEGER NULL,
    requires_anonymized BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT ck_audit_purge_policy_singleton CHECK (id = 1),
    CONSTRAINT ck_audit_purge_policy_grace_bounds CHECK (
        purge_grace_days IS NULL OR (purge_grace_days >= 1 AND purge_grace_days <= 3650)
    ),
    CONSTRAINT ck_audit_purge_policy_require_anon CHECK (requires_anonymized = TRUE)
);

INSERT INTO public.audit_telemetry_purge_policy (
    id,
    purge_enabled,
    purge_grace_days,
    requires_anonymized
) VALUES (
    1,
    FALSE,
    NULL,
    TRUE
);

-- 2. Revoke Unrestricted Direct DELETE on `public.audit_log_telemetry` & Create Bounded SECURITY DEFINER Purge Function
REVOKE DELETE ON public.audit_log_telemetry FROM PUBLIC;
REVOKE ALL ON public.audit_telemetry_purge_policy FROM PUBLIC;

DO $$
DECLARE
    v_role TEXT;
BEGIN
    FOREACH v_role IN ARRAY ARRAY[
        'app_user',
        'auth_service_role',
        'admin_service_role',
        'audit_maintenance_role',
        'app_user_login',
        'auth_service_login',
        'admin_service_login',
        'audit_maintenance_login'
    ] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            EXECUTE format('REVOKE DELETE ON public.audit_log_telemetry FROM %I', v_role);
            EXECUTE format('REVOKE ALL ON public.audit_telemetry_purge_policy FROM %I', v_role);
        END IF;
    END LOOP;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_maintenance_login') THEN
        REVOKE ALL ON public.audit_log_telemetry FROM audit_maintenance_login;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'admin_service_role') THEN
        GRANT SELECT ON public.audit_telemetry_purge_policy TO admin_service_role;
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.purge_eligible_audit_log_telemetry(
    p_batch_limit INTEGER DEFAULT 500
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_purge_enabled BOOLEAN;
    v_purge_grace_days INTEGER;
    v_requires_anonymized BOOLEAN;
    v_deleted_count INTEGER := 0;
BEGIN
    IF p_batch_limit IS NULL OR p_batch_limit < 1 OR p_batch_limit > 1000 THEN
        RAISE EXCEPTION 'INVALID_BATCH_LIMIT: p_batch_limit must be an integer between 1 and 1000.'
            USING ERRCODE = '22023';
    END IF;

    SELECT
        p.purge_enabled,
        p.purge_grace_days,
        p.requires_anonymized
    INTO
        v_purge_enabled,
        v_purge_grace_days,
        v_requires_anonymized
    FROM public.audit_telemetry_purge_policy p
    WHERE p.id = 1
    FOR SHARE;

    IF NOT FOUND
       OR v_purge_enabled IS NOT TRUE
       OR v_purge_grace_days IS NULL
       OR v_purge_grace_days < 1
       OR v_requires_anonymized IS NOT TRUE THEN
        RAISE EXCEPTION 'PURGE_POLICY_DISABLED: Physical purge of audit_log_telemetry is fail-closed until purge_enabled = TRUE and an approved AUDIT_TELEMETRY_PURGE_GRACE_DAYS policy are configured.'
            USING ERRCODE = 'P0001';
    END IF;

    WITH eligible AS (
        SELECT alt.audit_log_id
        FROM public.audit_log_telemetry alt
        JOIN public.audit_logs al ON al.id = alt.audit_log_id
        WHERE alt.is_anonymized = TRUE
          AND alt.anonymized_at IS NOT NULL
          AND alt.retention_expires_at <= CURRENT_TIMESTAMP
          AND alt.anonymized_at <= CURRENT_TIMESTAMP - pg_catalog.make_interval(days => v_purge_grace_days)
        ORDER BY alt.anonymized_at ASC, alt.audit_log_id ASC
        LIMIT p_batch_limit
        FOR UPDATE OF alt SKIP LOCKED
    ),
    deleted AS (
        DELETE FROM public.audit_log_telemetry alt
        USING eligible e
        WHERE alt.audit_log_id = e.audit_log_id
        RETURNING alt.audit_log_id
    )
    SELECT pg_catalog.count(*)::integer
    INTO v_deleted_count
    FROM deleted;

    RETURN COALESCE(v_deleted_count, 0);
END;
$$;

-- 3. Strict Schema-Allowlisted Validator for `public.audit_maintenance_runs.operational_metadata` (F2)
CREATE OR REPLACE FUNCTION public.is_valid_audit_maintenance_metadata(
    p_metadata JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_entry RECORD;
    v_val_type TEXT;
    v_str TEXT;
    v_num NUMERIC;
BEGIN
    IF p_metadata IS NULL THEN
        RETURN FALSE;
    END IF;

    IF pg_catalog.jsonb_typeof(p_metadata) <> 'object' THEN
        RETURN FALSE;
    END IF;

    IF pg_catalog.pg_column_size(p_metadata) > 8192 THEN
        RETURN FALSE;
    END IF;

    FOR v_entry IN
        SELECT key, value
        FROM pg_catalog.jsonb_each(p_metadata)
    LOOP
        v_val_type := pg_catalog.jsonb_typeof(v_entry.value);

        -- Strictly forbid nested objects, arrays, and nulls
        IF v_val_type NOT IN ('string', 'number', 'boolean') THEN
            RETURN FALSE;
        END IF;

        CASE v_entry.key
            WHEN 'mode' THEN
                IF v_val_type <> 'string' THEN RETURN FALSE; END IF;
                v_str := v_entry.value #>> '{}';
                IF v_str NOT IN ('once', 'cron', 'daemon', 'dry_run', 'role_check', 'integration_test') THEN
                    RETURN FALSE;
                END IF;

            WHEN 'phase' THEN
                IF v_val_type <> 'string' THEN RETURN FALSE; END IF;
                v_str := v_entry.value #>> '{}';
                IF v_str NOT IN ('anonymize', 'purge', 'erasure', 'cycle', 'heartbeat', 'lock_acquire', 'lock_release') THEN
                    RETURN FALSE;
                END IF;

            WHEN 'lockBackend' THEN
                IF v_val_type <> 'string' THEN RETURN FALSE; END IF;
                v_str := v_entry.value #>> '{}';
                IF v_str NOT IN ('redis_and_pg_xact', 'pg_xact_only', 'none') THEN
                    RETURN FALSE;
                END IF;

            WHEN 'sqlState' THEN
                IF v_val_type <> 'string' THEN RETURN FALSE; END IF;
                v_str := v_entry.value #>> '{}';
                IF v_str !~ '^[A-Z0-9]{5}$' THEN
                    RETURN FALSE;
                END IF;

            WHEN 'batchLimit' THEN
                IF v_val_type <> 'number' THEN RETURN FALSE; END IF;
                v_str := v_entry.value #>> '{}';
                IF v_str !~ '^(0|[1-9][0-9]{0,8})$' THEN RETURN FALSE; END IF;
                v_num := v_str::numeric;
                IF v_num < 1 OR v_num > 10000 THEN
                    RETURN FALSE;
                END IF;

            WHEN 'batchIndex' THEN
                IF v_val_type <> 'number' THEN RETURN FALSE; END IF;
                v_str := v_entry.value #>> '{}';
                IF v_str !~ '^(0|[1-9][0-9]{0,8})$' THEN RETURN FALSE; END IF;
                v_num := v_str::numeric;
                IF v_num < 0 OR v_num > 1000000 THEN
                    RETURN FALSE;
                END IF;

            WHEN 'durationMs' THEN
                IF v_val_type <> 'number' THEN RETURN FALSE; END IF;
                v_str := v_entry.value #>> '{}';
                IF v_str !~ '^(0|[1-9][0-9]{0,8})$' THEN RETURN FALSE; END IF;
                v_num := v_str::numeric;
                IF v_num < 0 OR v_num > 86400000 THEN
                    RETURN FALSE;
                END IF;

            WHEN 'exitCode' THEN
                IF v_val_type <> 'number' THEN RETURN FALSE; END IF;
                v_str := v_entry.value #>> '{}';
                IF v_str !~ '^(0|[1-9][0-9]{0,8})$' THEN RETURN FALSE; END IF;
                v_num := v_str::numeric;
                IF v_num < 0 OR v_num > 255 THEN
                    RETURN FALSE;
                END IF;

            WHEN 'attemptCount' THEN
                IF v_val_type <> 'number' THEN RETURN FALSE; END IF;
                v_str := v_entry.value #>> '{}';
                IF v_str !~ '^(0|[1-9][0-9]{0,8})$' THEN RETURN FALSE; END IF;
                v_num := v_str::numeric;
                IF v_num < 0 OR v_num > 100 THEN
                    RETURN FALSE;
                END IF;

            WHEN 'skippedLocked', 'dryRun', 'lockAcquired' THEN
                IF v_val_type <> 'boolean' THEN RETURN FALSE; END IF;

            ELSE
                RETURN FALSE;
        END CASE;

        IF v_val_type = 'string' THEN
            IF v_str ~* '(@|://|bearer\s|eyJ[A-Za-z0-9_-]+\.|password=|secret=|token=|cookie=|[0-9]{1,3}(\.[0-9]{1,3}){3})' THEN
                RETURN FALSE;
            END IF;
        END IF;
    END LOOP;

    RETURN TRUE;
END;
$$;

ALTER TABLE public.audit_maintenance_runs
    ADD CONSTRAINT ck_audit_maint_runs_metadata_safe
    CHECK (public.is_valid_audit_maintenance_metadata(operational_metadata));

-- 4. Enforce Exclusive `migration_owner` Ownership & Narrow Function Execute Privileges
DO $$
DECLARE
    v_owner TEXT;
    v_role TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'migration_owner') THEN
        SELECT tableowner INTO v_owner
        FROM pg_tables
        WHERE schemaname = 'public' AND tablename = 'audit_telemetry_purge_policy';
        IF v_owner IS DISTINCT FROM 'migration_owner' THEN
            ALTER TABLE public.audit_telemetry_purge_policy OWNER TO migration_owner;
        END IF;

        SELECT r.rolname INTO v_owner
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles r ON r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname = 'purge_eligible_audit_log_telemetry'
          AND pg_get_function_identity_arguments(p.oid) = 'p_batch_limit integer';
        IF v_owner IS DISTINCT FROM 'migration_owner' THEN
            ALTER FUNCTION public.purge_eligible_audit_log_telemetry(INTEGER) OWNER TO migration_owner;
        END IF;

        SELECT r.rolname INTO v_owner
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles r ON r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname = 'is_valid_audit_maintenance_metadata'
          AND pg_get_function_identity_arguments(p.oid) = 'p_metadata jsonb';
        IF v_owner IS DISTINCT FROM 'migration_owner' THEN
            ALTER FUNCTION public.is_valid_audit_maintenance_metadata(JSONB) OWNER TO migration_owner;
        END IF;
    END IF;

    REVOKE ALL ON FUNCTION public.purge_eligible_audit_log_telemetry(INTEGER) FROM PUBLIC;
    REVOKE ALL ON FUNCTION public.is_valid_audit_maintenance_metadata(JSONB) FROM PUBLIC;

    FOREACH v_role IN ARRAY ARRAY[
        'app_user',
        'auth_service_role',
        'admin_service_role',
        'audit_maintenance_role',
        'app_user_login',
        'auth_service_login',
        'admin_service_login',
        'audit_maintenance_login'
    ] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            EXECUTE format('REVOKE ALL ON FUNCTION public.purge_eligible_audit_log_telemetry(INTEGER) FROM %I', v_role);
            EXECUTE format('REVOKE ALL ON FUNCTION public.is_valid_audit_maintenance_metadata(JSONB) FROM %I', v_role);
        END IF;
    END LOOP;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_maintenance_role') THEN
        GRANT EXECUTE ON FUNCTION public.purge_eligible_audit_log_telemetry(INTEGER) TO audit_maintenance_role;
        GRANT EXECUTE ON FUNCTION public.is_valid_audit_maintenance_metadata(JSONB) TO audit_maintenance_role;
    END IF;
END;
$$;

-- 5. Fail-Loud In-Migration Security & Metadata Assertions
DO $$
DECLARE
    v_role TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_maintenance_login') THEN
        IF has_table_privilege('audit_maintenance_login', 'public.audit_log_telemetry', 'DELETE') THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 8]: audit_maintenance_login still holds direct DELETE on public.audit_log_telemetry!';
        END IF;

        IF NOT has_function_privilege('audit_maintenance_login', 'public.purge_eligible_audit_log_telemetry(integer)', 'EXECUTE') THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 8]: audit_maintenance_login missing EXECUTE on public.purge_eligible_audit_log_telemetry(integer)!';
        END IF;

        IF has_table_privilege('audit_maintenance_login', 'public.audit_telemetry_purge_policy', 'INSERT')
           OR has_table_privilege('audit_maintenance_login', 'public.audit_telemetry_purge_policy', 'UPDATE')
           OR has_table_privilege('audit_maintenance_login', 'public.audit_telemetry_purge_policy', 'DELETE') THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 8]: audit_maintenance_login must not modify public.audit_telemetry_purge_policy!';
        END IF;
    END IF;

    FOREACH v_role IN ARRAY ARRAY['app_user_login', 'auth_service_login', 'admin_service_login'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            IF has_function_privilege(v_role, 'public.purge_eligible_audit_log_telemetry(integer)', 'EXECUTE') THEN
                RAISE EXCEPTION 'MIGRATION FAILED [Phase 8]: runtime role "%" must NOT hold EXECUTE on purge_eligible_audit_log_telemetry!', v_role;
            END IF;
        END IF;
    END LOOP;

    IF EXISTS (
        SELECT 1
        FROM public.audit_telemetry_purge_policy
        WHERE id = 1 AND (purge_enabled IS TRUE OR purge_grace_days IS NOT NULL)
    ) THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 8]: audit_telemetry_purge_policy must remain fail-closed until AUDIT_TELEMETRY_PURGE_GRACE_DAYS is approved!';
    END IF;

    IF NOT public.is_valid_audit_maintenance_metadata('{}'::jsonb)
       OR NOT public.is_valid_audit_maintenance_metadata('{"mode":"once","phase":"anonymize","batchLimit":500,"skippedLocked":false,"durationMs":12,"sqlState":"40P01"}'::jsonb)
       OR public.is_valid_audit_maintenance_metadata('{"password":"secret"}'::jsonb)
       OR public.is_valid_audit_maintenance_metadata('{"mode":"once","nested":{"api_key":"secret"}}'::jsonb)
       OR public.is_valid_audit_maintenance_metadata('{"Api-Key":"secret"}'::jsonb)
       OR public.is_valid_audit_maintenance_metadata('[]'::jsonb)
       OR public.is_valid_audit_maintenance_metadata('{"mode":"user@example.com"}'::jsonb) THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 8]: is_valid_audit_maintenance_metadata self-check failed!';
    END IF;
END;
$$;
