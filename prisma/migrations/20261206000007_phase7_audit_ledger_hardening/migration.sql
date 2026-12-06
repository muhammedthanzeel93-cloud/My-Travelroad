-- ==============================================================================
-- Migration: 20261206000007_phase7_audit_ledger_hardening
-- Phase 7: Audit Ledger Privilege Hardening, Telemetry Column Narrowing, and
--          Separate Append-Only Execution Ledger (`audit_maintenance_runs`)
-- Reference: TASK 02-B3-C1 / AMW-11 (F1) & Telemetry Narrowing
-- ==============================================================================
-- Security Objectives:
-- 1. Eliminate the critical AMW-11 audit-ledger fabrication vulnerability by revoking
--    ALL privileges (INSERT, SELECT, UPDATE, DELETE) on `public.audit_logs` and
--    `public.v_domain_audit_logs` from `audit_maintenance_role` and `audit_maintenance_login`.
-- 2. Create `public.audit_maintenance_runs` (owned by `migration_owner`) as an
--    isolated, append-only operational execution ledger guarded by CHECK constraints
--    and a `BEFORE UPDATE OR DELETE` immutability trigger (`trg_audit_maintenance_runs_immutable`),
--    with ZERO actor_account_id / actor_role attribution fields.
-- 3. Grant `SELECT, INSERT` on `public.audit_maintenance_runs` strictly to
--    `audit_maintenance_role`, `SELECT` strictly to `admin_service_role`, and
--    revoke all privileges from `PUBLIC` and all other runtime roles.
-- 4. Narrow `audit_maintenance_role` UPDATE privilege on `public.audit_log_telemetry`
--    from table-wide UPDATE to column-level UPDATE exclusively on approved PII
--    anonymization fields, blocking runtime modification of `retention_expires_at`
--    and `audit_log_id` (`42501`), while preserving `SELECT` (including `FOR UPDATE
--    SKIP LOCKED`) and `DELETE` for Stage 1 anonymization and Stage 2 deletion.
-- ==============================================================================

-- 1. Create `public.audit_maintenance_runs` (Append-Only Worker Execution Ledger)
CREATE TABLE public.audit_maintenance_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_type VARCHAR(64) NOT NULL,
    execution_status VARCHAR(32) NOT NULL,
    worker_instance_id VARCHAR(128) NOT NULL,
    started_at TIMESTAMPTZ(6) NOT NULL,
    completed_at TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    batches_processed INTEGER NOT NULL DEFAULT 0,
    rows_scanned INTEGER NOT NULL DEFAULT 0,
    rows_anonymized INTEGER NOT NULL DEFAULT 0,
    rows_purged INTEGER NOT NULL DEFAULT 0,
    poison_rows_skipped INTEGER NOT NULL DEFAULT 0,
    watermark_audit_log_id UUID NULL,
    error_code VARCHAR(64) NULL,
    operational_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT ck_audit_maint_runs_event_type CHECK (
        event_type IN (
            'audit.telemetry_anonymize_batch',
            'audit.telemetry_purge_batch',
            'audit.telemetry_erasure_batch',
            'audit.maintenance_cycle',
            'audit.maintenance_heartbeat'
        )
    ),
    CONSTRAINT ck_audit_maint_runs_status CHECK (
        execution_status IN (
            'succeeded',
            'partial_failure',
            'failed',
            'skipped_locked'
        )
    ),
    CONSTRAINT ck_audit_maint_runs_worker_id_nonempty CHECK (
        char_length(btrim(worker_instance_id)) > 0
    ),
    CONSTRAINT ck_audit_maint_runs_completed_after_started CHECK (
        completed_at >= started_at
    ),
    CONSTRAINT ck_audit_maint_runs_counts_nonneg CHECK (
        batches_processed >= 0
        AND rows_scanned >= 0
        AND rows_anonymized >= 0
        AND rows_purged >= 0
        AND poison_rows_skipped >= 0
    ),
    CONSTRAINT ck_audit_maint_runs_metadata_object_bounded CHECK (
        jsonb_typeof(operational_metadata) = 'object'
        AND pg_column_size(operational_metadata) <= 8192
    )
);

CREATE INDEX idx_audit_maint_runs_completed_at
    ON public.audit_maintenance_runs (completed_at DESC);
CREATE INDEX idx_audit_maint_runs_event_status
    ON public.audit_maintenance_runs (event_type, execution_status);

-- 2. Attach Append-Only Immutability Trigger on `public.audit_maintenance_runs`
CREATE OR REPLACE FUNCTION public.trg_prevent_audit_maintenance_runs_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'FATAL: audit_maintenance_runs is append-only and strictly immutable. UPDATE and DELETE operations are forbidden.';
END;
$$;

CREATE TRIGGER trg_audit_maintenance_runs_immutable
BEFORE UPDATE OR DELETE ON public.audit_maintenance_runs
FOR EACH STATEMENT
EXECUTE FUNCTION public.trg_prevent_audit_maintenance_runs_mutation();

-- Ensure migration_owner owns the new table and trigger function cleanly even if invoked by bootstrap
DO $$
DECLARE
    v_tbl_owner TEXT;
    v_fn_owner TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'migration_owner') THEN
        SELECT tableowner INTO v_tbl_owner
        FROM pg_tables
        WHERE schemaname = 'public' AND tablename = 'audit_maintenance_runs';

        IF v_tbl_owner IS DISTINCT FROM 'migration_owner' THEN
            ALTER TABLE public.audit_maintenance_runs OWNER TO migration_owner;
        END IF;

        SELECT r.rolname INTO v_fn_owner
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_roles r ON r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname = 'trg_prevent_audit_maintenance_runs_mutation'
          AND pg_get_function_identity_arguments(p.oid) = '';

        IF v_fn_owner IS DISTINCT FROM 'migration_owner' THEN
            ALTER FUNCTION public.trg_prevent_audit_maintenance_runs_mutation() OWNER TO migration_owner;
        END IF;
    END IF;
END;
$$;

-- 3. Harden Trigger Function Execution & Revoke PUBLIC Access
REVOKE ALL ON public.audit_maintenance_runs FROM PUBLIC;
REVOKE ALL ON FUNCTION public.trg_prevent_audit_maintenance_runs_mutation() FROM PUBLIC;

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
            EXECUTE format(
                'REVOKE ALL ON FUNCTION public.trg_prevent_audit_maintenance_runs_mutation() FROM %I',
                v_role
            );
            EXECUTE format(
                'REVOKE ALL ON public.audit_maintenance_runs FROM %I',
                v_role
            );
        END IF;
    END LOOP;
END;
$$;

-- 4. Revoke ALL Privileges on `audit_logs` & `v_domain_audit_logs` from Maintenance Identity
--    and Narrow `audit_log_telemetry` UPDATE Grants to Approved PII Anonymization Columns Only
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_maintenance_role') THEN
        REVOKE ALL ON public.audit_logs FROM audit_maintenance_role;
        REVOKE ALL ON public.v_domain_audit_logs FROM audit_maintenance_role;
        REVOKE ALL ON public.audit_log_telemetry FROM audit_maintenance_role;

        -- Preserve Stage 1 row lock/scan & Stage 2 deletion, while narrowing UPDATE strictly
        -- to approved anonymization columns (excluding retention_expires_at and audit_log_id).
        GRANT SELECT, DELETE ON public.audit_log_telemetry TO audit_maintenance_role;
        GRANT UPDATE (
            actor_email,
            ip_address,
            user_agent,
            previous_state_snapshot,
            new_state_snapshot,
            context_notes,
            is_anonymized,
            anonymized_at
        ) ON public.audit_log_telemetry TO audit_maintenance_role;

        -- Grant append-only execution tracking on separate `audit_maintenance_runs` ledger
        GRANT SELECT, INSERT ON public.audit_maintenance_runs TO audit_maintenance_role;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_maintenance_login') THEN
        REVOKE ALL ON public.audit_logs FROM audit_maintenance_login;
        REVOKE ALL ON public.v_domain_audit_logs FROM audit_maintenance_login;
        REVOKE ALL ON public.audit_log_telemetry FROM audit_maintenance_login;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'admin_service_role') THEN
        GRANT SELECT ON public.audit_maintenance_runs TO admin_service_role;
    END IF;
END;
$$;

-- 5. Fail-Loud In-Migration Privilege & Ownership Verification
DO $$
DECLARE
    v_priv TEXT;
    v_col TEXT;
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_maintenance_login') THEN
        FOREACH v_priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
            IF has_table_privilege('audit_maintenance_login', 'public.audit_logs', v_priv) THEN
                RAISE EXCEPTION 'MIGRATION FAILED [Phase 7]: audit_maintenance_login still holds % privilege on public.audit_logs!', v_priv;
            END IF;
            IF has_table_privilege('audit_maintenance_login', 'public.v_domain_audit_logs', v_priv) THEN
                RAISE EXCEPTION 'MIGRATION FAILED [Phase 7]: audit_maintenance_login still holds % privilege on public.v_domain_audit_logs!', v_priv;
            END IF;
        END LOOP;

        IF has_column_privilege('audit_maintenance_login', 'public.audit_log_telemetry', 'retention_expires_at', 'UPDATE')
           OR has_column_privilege('audit_maintenance_login', 'public.audit_log_telemetry', 'audit_log_id', 'UPDATE')
           OR has_table_privilege('audit_maintenance_login', 'public.audit_log_telemetry', 'INSERT') THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 7]: audit_maintenance_login holds excessive write privilege on public.audit_log_telemetry!';
        END IF;

        FOREACH v_col IN ARRAY ARRAY[
            'actor_email',
            'ip_address',
            'user_agent',
            'previous_state_snapshot',
            'new_state_snapshot',
            'context_notes',
            'is_anonymized',
            'anonymized_at'
        ] LOOP
            IF NOT has_column_privilege('audit_maintenance_login', 'public.audit_log_telemetry', v_col, 'UPDATE') THEN
                RAISE EXCEPTION 'MIGRATION FAILED [Phase 7]: audit_maintenance_login missing required anonymization UPDATE privilege on audit_log_telemetry.%!', v_col;
            END IF;
        END LOOP;

        IF NOT has_table_privilege('audit_maintenance_login', 'public.audit_log_telemetry', 'SELECT')
           OR NOT has_table_privilege('audit_maintenance_login', 'public.audit_log_telemetry', 'DELETE') THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 7]: audit_maintenance_login missing SELECT or DELETE on public.audit_log_telemetry!';
        END IF;

        IF NOT has_table_privilege('audit_maintenance_login', 'public.audit_maintenance_runs', 'SELECT')
           OR NOT has_table_privilege('audit_maintenance_login', 'public.audit_maintenance_runs', 'INSERT')
           OR has_table_privilege('audit_maintenance_login', 'public.audit_maintenance_runs', 'UPDATE')
           OR has_table_privilege('audit_maintenance_login', 'public.audit_maintenance_runs', 'DELETE') THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 7]: audit_maintenance_login privilege boundary on public.audit_maintenance_runs invalid!';
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'admin_service_login') THEN
        IF NOT has_table_privilege('admin_service_login', 'public.audit_maintenance_runs', 'SELECT')
           OR has_table_privilege('admin_service_login', 'public.audit_maintenance_runs', 'INSERT')
           OR has_table_privilege('admin_service_login', 'public.audit_maintenance_runs', 'UPDATE')
           OR has_table_privilege('admin_service_login', 'public.audit_maintenance_runs', 'DELETE') THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 7]: admin_service_login must hold strictly SELECT on public.audit_maintenance_runs!';
        END IF;

        IF NOT has_table_privilege('admin_service_login', 'public.audit_logs', 'INSERT')
           OR NOT has_table_privilege('admin_service_login', 'public.audit_log_telemetry', 'INSERT') THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 7]: admin_service_login lost required audit logging INSERT privileges!';
        END IF;
    END IF;
END;
$$;
