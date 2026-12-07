-- ==============================================================================
-- Migration: 20261207000010_phase10_audit_maintenance_run_lifecycle
-- Phase 10: Append-Only Audit Maintenance Run Lifecycle (`started -> completed | failed`),
--           Concurrency-Safe Transition Enforcement & Narrowly Scoped Functions
-- Reference: TASK 02-B3-D2
-- ==============================================================================
-- Security & Architecture Objectives:
-- 1. Extend `public.audit_maintenance_runs` (without altering `000001`–`000009` or
--    weakening `trg_audit_maintenance_runs_immutable` BEFORE UPDATE OR DELETE) to track
--    stable `run_id` lifecycles across append-only `started` -> `completed` | `failed` rows.
-- 2. Enforce concurrency-safe single-start and single-terminal uniqueness via partial
--    unique indexes (`uq_audit_maint_runs_one_started`, `uq_audit_maint_runs_one_terminal`)
--    plus BEFORE INSERT trigger `trg_enforce_audit_maintenance_run_lifecycle` blocking
--    reopened, overwritten, orphaned, or mismatched transitions.
-- 3. Provide three `migration_owner`-owned `SECURITY DEFINER` lifecycle functions
--    (`SET search_path = pg_catalog, public`) with `EXECUTE` granted exclusively to
--    `audit_maintenance_role` and revoked from `PUBLIC` and all other runtime roles:
--      - `public.start_audit_maintenance_run(...)`
--      - `public.complete_audit_maintenance_run(...)`
--      - `public.fail_audit_maintenance_run(...)`
-- 4. Reuse `public.is_valid_audit_maintenance_metadata(JSONB)` (`000008`), forbid
--    arbitrary actor attribution, preserve `audit_logs` / `audit_log_telemetry` denials,
--    and keep `audit_telemetry_purge_policy` fail-closed.
-- ==============================================================================

-- 1. Add Stable `run_id` Lifecycle Tracking & Nullable `completed_at` on `public.audit_maintenance_runs`
ALTER TABLE public.audit_maintenance_runs
    ADD COLUMN run_id UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
    ALTER COLUMN completed_at DROP NOT NULL,
    ALTER COLUMN completed_at DROP DEFAULT;

CREATE INDEX idx_audit_maint_runs_run_lifecycle
    ON public.audit_maintenance_runs (run_id, created_at ASC, id ASC);

CREATE UNIQUE INDEX uq_audit_maint_runs_one_started
    ON public.audit_maintenance_runs (run_id)
    WHERE execution_status = 'started';

CREATE UNIQUE INDEX uq_audit_maint_runs_one_terminal
    ON public.audit_maintenance_runs (run_id)
    WHERE execution_status IN (
        'completed',
        'failed',
        'succeeded',
        'partial_failure',
        'skipped_locked'
    );

-- 2. Strengthen Lifecycle Status, Timestamp, Worker Identity & Sanitized Error Code CHECKs
ALTER TABLE public.audit_maintenance_runs
    DROP CONSTRAINT IF EXISTS ck_audit_maint_runs_status,
    DROP CONSTRAINT IF EXISTS ck_audit_maint_runs_completed_after_started;

ALTER TABLE public.audit_maintenance_runs
    ADD CONSTRAINT ck_audit_maint_runs_status CHECK (
        execution_status IN (
            'started',
            'completed',
            'failed',
            'succeeded',
            'partial_failure',
            'skipped_locked'
        )
    ),
    ADD CONSTRAINT ck_audit_maint_runs_worker_id_safe CHECK (
        worker_instance_id ~ '^[A-Za-z0-9._:-]{1,128}$'
    ),
    ADD CONSTRAINT ck_audit_maint_runs_lifecycle_timestamps CHECK (
        (
            execution_status = 'started'
            AND completed_at IS NULL
            AND error_code IS NULL
            AND batches_processed = 0
            AND rows_scanned = 0
            AND rows_anonymized = 0
            AND rows_purged = 0
            AND poison_rows_skipped = 0
        )
        OR (
            execution_status IN (
                'completed',
                'failed',
                'succeeded',
                'partial_failure',
                'skipped_locked'
            )
            AND completed_at IS NOT NULL
            AND completed_at >= started_at
        )
    ),
    ADD CONSTRAINT ck_audit_maint_runs_error_code_safe CHECK (
        (
            execution_status = 'failed'
            AND error_code IS NOT NULL
            AND error_code ~ '^[A-Z0-9_.:-]{1,64}$'
        )
        OR (
            execution_status = 'partial_failure'
            AND (error_code IS NULL OR error_code ~ '^[A-Z0-9_.:-]{1,64}$')
        )
        OR (
            execution_status IN ('started', 'completed', 'succeeded', 'skipped_locked')
            AND error_code IS NULL
        )
    );

-- 3. BEFORE INSERT Lifecycle Transition Enforcement Trigger (Serialized per `run_id`)
CREATE OR REPLACE FUNCTION public.trg_validate_audit_maintenance_run_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_start_row public.audit_maintenance_runs%ROWTYPE;
BEGIN
    IF NEW.run_id IS NULL THEN
        RAISE EXCEPTION 'INVALID_RUN_ID: run_id must be a non-null UUID.'
            USING ERRCODE = '22023';
    END IF;

    -- Serialize concurrent INSERT transitions on the same run_id cleanly across transactions
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(NEW.run_id::text, 0));

    IF NEW.execution_status = 'started' THEN
        IF EXISTS (
            SELECT 1
            FROM public.audit_maintenance_runs r
            WHERE r.run_id = NEW.run_id
        ) THEN
            RAISE EXCEPTION 'INVALID_RUN_TRANSITION: Run % already exists and cannot be reopened or started again.',
                NEW.run_id
                USING ERRCODE = 'P0001';
        END IF;

        IF NEW.completed_at IS NOT NULL THEN
            RAISE EXCEPTION 'INVALID_RUN_TIMESTAMP: Started run % must have completed_at = NULL.',
                NEW.run_id
                USING ERRCODE = '23514';
        END IF;

        RETURN NEW;
    END IF;

    IF NEW.execution_status IN ('completed', 'failed') THEN
        IF EXISTS (
            SELECT 1
            FROM public.audit_maintenance_runs r
            WHERE r.run_id = NEW.run_id
              AND r.execution_status IN (
                  'completed',
                  'failed',
                  'succeeded',
                  'partial_failure',
                  'skipped_locked'
              )
        ) THEN
            RAISE EXCEPTION 'INVALID_RUN_TRANSITION: Run % already terminated and cannot transition to %.',
                NEW.run_id, NEW.execution_status
                USING ERRCODE = 'P0001';
        END IF;

        SELECT *
        INTO v_start_row
        FROM public.audit_maintenance_runs r
        WHERE r.run_id = NEW.run_id
          AND r.execution_status = 'started'
        ORDER BY r.created_at ASC, r.id ASC
        LIMIT 1;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'INVALID_RUN_TRANSITION: Cannot transition run % to % without an existing started record.',
                NEW.run_id, NEW.execution_status
                USING ERRCODE = 'P0001';
        END IF;

        IF NEW.event_type IS DISTINCT FROM v_start_row.event_type THEN
            RAISE EXCEPTION 'INVALID_RUN_TRANSITION: Terminal event_type (%) must match started event_type (%).',
                NEW.event_type, v_start_row.event_type
                USING ERRCODE = 'P0001';
        END IF;

        IF NEW.worker_instance_id IS DISTINCT FROM v_start_row.worker_instance_id THEN
            RAISE EXCEPTION 'INVALID_RUN_TRANSITION: Terminal worker_instance_id must match started run worker_instance_id.'
                USING ERRCODE = 'P0001';
        END IF;

        IF NEW.started_at IS DISTINCT FROM v_start_row.started_at THEN
            RAISE EXCEPTION 'INVALID_RUN_TRANSITION: Terminal started_at must match started run timestamp.'
                USING ERRCODE = 'P0001';
        END IF;

        IF NEW.completed_at IS NULL OR NEW.completed_at < v_start_row.started_at THEN
            RAISE EXCEPTION 'INVALID_RUN_TIMESTAMP: Terminal completed_at must be non-null and >= started_at.'
                USING ERRCODE = '23514';
        END IF;

        RETURN NEW;
    END IF;

    IF NEW.execution_status IN ('succeeded', 'partial_failure', 'skipped_locked') THEN
        IF EXISTS (
            SELECT 1
            FROM public.audit_maintenance_runs r
            WHERE r.run_id = NEW.run_id
        ) THEN
            RAISE EXCEPTION 'INVALID_RUN_TRANSITION: Run % already contains lifecycle entries and cannot accept status %.',
                NEW.run_id, NEW.execution_status
                USING ERRCODE = 'P0001';
        END IF;

        IF NEW.completed_at IS NULL THEN
            NEW.completed_at := pg_catalog.GREATEST(NEW.started_at, pg_catalog.clock_timestamp());
        END IF;

        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'INVALID_RUN_STATUS: Unsupported execution_status %.', NEW.execution_status
        USING ERRCODE = '23514';
END;
$$;

CREATE TRIGGER trg_enforce_audit_maintenance_run_lifecycle
BEFORE INSERT ON public.audit_maintenance_runs
FOR EACH ROW
EXECUTE FUNCTION public.trg_validate_audit_maintenance_run_transition();

-- 4. Narrowly Scoped SECURITY DEFINER Run Lifecycle Functions (Zero Actor Attribution)
CREATE OR REPLACE FUNCTION public.start_audit_maintenance_run(
    p_event_type VARCHAR(64),
    p_worker_instance_id VARCHAR(128),
    p_operational_metadata JSONB DEFAULT '{}'::jsonb,
    p_run_id UUID DEFAULT NULL
)
RETURNS TABLE (
    id UUID,
    run_id UUID,
    event_type VARCHAR(64),
    execution_status VARCHAR(32),
    worker_instance_id VARCHAR(128),
    started_at TIMESTAMPTZ(6),
    completed_at TIMESTAMPTZ(6),
    operational_metadata JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_run_id UUID;
    v_started_at TIMESTAMPTZ(6);
BEGIN
    IF p_event_type IS NULL OR p_event_type NOT IN (
        'audit.telemetry_anonymize_batch',
        'audit.telemetry_purge_batch',
        'audit.telemetry_erasure_batch',
        'audit.maintenance_cycle',
        'audit.maintenance_heartbeat'
    ) THEN
        RAISE EXCEPTION 'INVALID_EVENT_TYPE: Unsupported audit maintenance event_type.'
            USING ERRCODE = '23514';
    END IF;

    IF p_worker_instance_id IS NULL OR p_worker_instance_id !~ '^[A-Za-z0-9._:-]{1,128}$' THEN
        RAISE EXCEPTION 'INVALID_WORKER_INSTANCE_ID: worker_instance_id must match ^[A-Za-z0-9._:-]{1,128}$.'
            USING ERRCODE = '22023';
    END IF;

    IF NOT public.is_valid_audit_maintenance_metadata(p_operational_metadata) THEN
        RAISE EXCEPTION 'UNSAFE_OPERATIONAL_METADATA: operational_metadata violated allowlist schema or safety rules.'
            USING ERRCODE = '23514';
    END IF;

    v_run_id := COALESCE(p_run_id, pg_catalog.gen_random_uuid());
    v_started_at := pg_catalog.clock_timestamp();

    RETURN QUERY
    INSERT INTO public.audit_maintenance_runs (
        run_id,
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
        error_code,
        operational_metadata
    ) VALUES (
        v_run_id,
        p_event_type,
        'started',
        p_worker_instance_id,
        v_started_at,
        NULL,
        0,
        0,
        0,
        0,
        0,
        NULL,
        p_operational_metadata
    )
    RETURNING
        audit_maintenance_runs.id,
        audit_maintenance_runs.run_id,
        audit_maintenance_runs.event_type,
        audit_maintenance_runs.execution_status,
        audit_maintenance_runs.worker_instance_id,
        audit_maintenance_runs.started_at,
        audit_maintenance_runs.completed_at,
        audit_maintenance_runs.operational_metadata;
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_audit_maintenance_run(
    p_run_id UUID,
    p_batches_processed INTEGER DEFAULT 0,
    p_rows_scanned INTEGER DEFAULT 0,
    p_rows_anonymized INTEGER DEFAULT 0,
    p_rows_purged INTEGER DEFAULT 0,
    p_poison_rows_skipped INTEGER DEFAULT 0,
    p_watermark_audit_log_id UUID DEFAULT NULL,
    p_operational_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
    id UUID,
    run_id UUID,
    event_type VARCHAR(64),
    execution_status VARCHAR(32),
    worker_instance_id VARCHAR(128),
    started_at TIMESTAMPTZ(6),
    completed_at TIMESTAMPTZ(6),
    operational_metadata JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_start_row public.audit_maintenance_runs%ROWTYPE;
    v_completed_at TIMESTAMPTZ(6);
BEGIN
    IF p_run_id IS NULL THEN
        RAISE EXCEPTION 'INVALID_RUN_ID: p_run_id is required.'
            USING ERRCODE = '22023';
    END IF;

    IF p_batches_processed IS NULL OR p_batches_processed < 0
       OR p_rows_scanned IS NULL OR p_rows_scanned < 0
       OR p_rows_anonymized IS NULL OR p_rows_anonymized < 0
       OR p_rows_purged IS NULL OR p_rows_purged < 0
       OR p_poison_rows_skipped IS NULL OR p_poison_rows_skipped < 0 THEN
        RAISE EXCEPTION 'INVALID_RUN_METRICS: batch and row counts must be non-negative integers.'
            USING ERRCODE = '22023';
    END IF;

    IF NOT public.is_valid_audit_maintenance_metadata(p_operational_metadata) THEN
        RAISE EXCEPTION 'UNSAFE_OPERATIONAL_METADATA: operational_metadata violated allowlist schema or safety rules.'
            USING ERRCODE = '23514';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_run_id::text, 0));

    SELECT *
    INTO v_start_row
    FROM public.audit_maintenance_runs r
    WHERE r.run_id = p_run_id
      AND r.execution_status = 'started'
    ORDER BY r.created_at ASC, r.id ASC
    LIMIT 1
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'INVALID_RUN_TRANSITION: Started run % does not exist.', p_run_id
            USING ERRCODE = 'P0001';
    END IF;

    v_completed_at := pg_catalog.GREATEST(v_start_row.started_at, pg_catalog.clock_timestamp());

    RETURN QUERY
    INSERT INTO public.audit_maintenance_runs (
        run_id,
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
        error_code,
        operational_metadata
    ) VALUES (
        v_start_row.run_id,
        v_start_row.event_type,
        'completed',
        v_start_row.worker_instance_id,
        v_start_row.started_at,
        v_completed_at,
        p_batches_processed,
        p_rows_scanned,
        p_rows_anonymized,
        p_rows_purged,
        p_poison_rows_skipped,
        p_watermark_audit_log_id,
        NULL,
        p_operational_metadata
    )
    RETURNING
        audit_maintenance_runs.id,
        audit_maintenance_runs.run_id,
        audit_maintenance_runs.event_type,
        audit_maintenance_runs.execution_status,
        audit_maintenance_runs.worker_instance_id,
        audit_maintenance_runs.started_at,
        audit_maintenance_runs.completed_at,
        audit_maintenance_runs.operational_metadata;
END;
$$;

CREATE OR REPLACE FUNCTION public.fail_audit_maintenance_run(
    p_run_id UUID,
    p_error_code VARCHAR(64),
    p_batches_processed INTEGER DEFAULT 0,
    p_rows_scanned INTEGER DEFAULT 0,
    p_rows_anonymized INTEGER DEFAULT 0,
    p_rows_purged INTEGER DEFAULT 0,
    p_poison_rows_skipped INTEGER DEFAULT 0,
    p_watermark_audit_log_id UUID DEFAULT NULL,
    p_operational_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
    id UUID,
    run_id UUID,
    event_type VARCHAR(64),
    execution_status VARCHAR(32),
    worker_instance_id VARCHAR(128),
    started_at TIMESTAMPTZ(6),
    completed_at TIMESTAMPTZ(6),
    error_code VARCHAR(64),
    operational_metadata JSONB
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_start_row public.audit_maintenance_runs%ROWTYPE;
    v_completed_at TIMESTAMPTZ(6);
BEGIN
    IF p_run_id IS NULL THEN
        RAISE EXCEPTION 'INVALID_RUN_ID: p_run_id is required.'
            USING ERRCODE = '22023';
    END IF;

    IF p_error_code IS NULL OR p_error_code !~ '^[A-Z0-9_.:-]{1,64}$' THEN
        RAISE EXCEPTION 'INVALID_ERROR_CODE: error_code must match ^[A-Z0-9_.:-]{1,64}$.'
            USING ERRCODE = '22023';
    END IF;

    IF p_batches_processed IS NULL OR p_batches_processed < 0
       OR p_rows_scanned IS NULL OR p_rows_scanned < 0
       OR p_rows_anonymized IS NULL OR p_rows_anonymized < 0
       OR p_rows_purged IS NULL OR p_rows_purged < 0
       OR p_poison_rows_skipped IS NULL OR p_poison_rows_skipped < 0 THEN
        RAISE EXCEPTION 'INVALID_RUN_METRICS: batch and row counts must be non-negative integers.'
            USING ERRCODE = '22023';
    END IF;

    IF NOT public.is_valid_audit_maintenance_metadata(p_operational_metadata) THEN
        RAISE EXCEPTION 'UNSAFE_OPERATIONAL_METADATA: operational_metadata violated allowlist schema or safety rules.'
            USING ERRCODE = '23514';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_run_id::text, 0));

    SELECT *
    INTO v_start_row
    FROM public.audit_maintenance_runs r
    WHERE r.run_id = p_run_id
      AND r.execution_status = 'started'
    ORDER BY r.created_at ASC, r.id ASC
    LIMIT 1
    FOR SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'INVALID_RUN_TRANSITION: Started run % does not exist.', p_run_id
            USING ERRCODE = 'P0001';
    END IF;

    v_completed_at := pg_catalog.GREATEST(v_start_row.started_at, pg_catalog.clock_timestamp());

    RETURN QUERY
    INSERT INTO public.audit_maintenance_runs (
        run_id,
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
        error_code,
        operational_metadata
    ) VALUES (
        v_start_row.run_id,
        v_start_row.event_type,
        'failed',
        v_start_row.worker_instance_id,
        v_start_row.started_at,
        v_completed_at,
        p_batches_processed,
        p_rows_scanned,
        p_rows_anonymized,
        p_rows_purged,
        p_poison_rows_skipped,
        p_watermark_audit_log_id,
        p_error_code,
        p_operational_metadata
    )
    RETURNING
        audit_maintenance_runs.id,
        audit_maintenance_runs.run_id,
        audit_maintenance_runs.event_type,
        audit_maintenance_runs.execution_status,
        audit_maintenance_runs.worker_instance_id,
        audit_maintenance_runs.started_at,
        audit_maintenance_runs.completed_at,
        audit_maintenance_runs.error_code,
        audit_maintenance_runs.operational_metadata;
END;
$$;

-- 5. Enforce Exclusive `migration_owner` Ownership & Narrow Function Execute Grants
DO $$
DECLARE
    v_fn_sig TEXT;
    v_owner TEXT;
    v_role TEXT;
    v_fn_sigs CONSTANT TEXT[] := ARRAY[
        'public.trg_validate_audit_maintenance_run_transition()',
        'public.start_audit_maintenance_run(character varying, character varying, jsonb, uuid)',
        'public.complete_audit_maintenance_run(uuid, integer, integer, integer, integer, integer, uuid, jsonb)',
        'public.fail_audit_maintenance_run(uuid, character varying, integer, integer, integer, integer, integer, uuid, jsonb)'
    ];
    v_roles CONSTANT TEXT[] := ARRAY[
        'app_user',
        'auth_service_role',
        'admin_service_role',
        'audit_maintenance_role',
        'app_user_login',
        'auth_service_login',
        'admin_service_login',
        'audit_maintenance_login'
    ];
BEGIN
    FOREACH v_fn_sig IN ARRAY v_fn_sigs LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'migration_owner') THEN
            SELECT r.rolname INTO v_owner
            FROM pg_proc p
            JOIN pg_roles r ON r.oid = p.proowner
            WHERE p.oid = v_fn_sig::regprocedure;

            IF v_owner IS DISTINCT FROM 'migration_owner' THEN
                EXECUTE format('ALTER FUNCTION %s OWNER TO migration_owner', v_fn_sig);
            END IF;
        END IF;

        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn_sig);
        FOREACH v_role IN ARRAY v_roles LOOP
            IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
                EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I', v_fn_sig, v_role);
            END IF;
        END LOOP;
    END LOOP;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_maintenance_role') THEN
        GRANT EXECUTE ON FUNCTION public.start_audit_maintenance_run(VARCHAR, VARCHAR, JSONB, UUID) TO audit_maintenance_role;
        GRANT EXECUTE ON FUNCTION public.complete_audit_maintenance_run(UUID, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, UUID, JSONB) TO audit_maintenance_role;
        GRANT EXECUTE ON FUNCTION public.fail_audit_maintenance_run(UUID, VARCHAR, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, UUID, JSONB) TO audit_maintenance_role;
    END IF;
END;
$$;

-- 6. Fail-Loud In-Migration Security, Index, Ownership & Lifecycle Self-Checks
DO $$
DECLARE
    v_role TEXT;
    v_fn TEXT;
    v_exec_fns CONSTANT TEXT[] := ARRAY[
        'public.start_audit_maintenance_run(character varying, character varying, jsonb, uuid)',
        'public.complete_audit_maintenance_run(uuid, integer, integer, integer, integer, integer, uuid, jsonb)',
        'public.fail_audit_maintenance_run(uuid, character varying, integer, integer, integer, integer, integer, uuid, jsonb)'
    ];
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_index idx
        JOIN pg_catalog.pg_class ic ON ic.oid = idx.indexrelid
        JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
        WHERE ns.nspname = 'public'
          AND ic.relname = 'uq_audit_maint_runs_one_started'
          AND idx.indisvalid IS TRUE
          AND idx.indisunique IS TRUE
    ) OR NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_index idx
        JOIN pg_catalog.pg_class ic ON ic.oid = idx.indexrelid
        JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
        WHERE ns.nspname = 'public'
          AND ic.relname = 'uq_audit_maint_runs_one_terminal'
          AND idx.indisvalid IS TRUE
          AND idx.indisunique IS TRUE
    ) THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 10]: Required partial unique run lifecycle indexes missing or invalid!';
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
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 10]: EXECUTE on Phase 10 lifecycle functions must be revoked from PUBLIC!';
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_maintenance_login') THEN
        IF has_function_privilege('audit_maintenance_login', 'public.trg_validate_audit_maintenance_run_transition()', 'EXECUTE') THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 10]: audit_maintenance_login must NOT hold direct EXECUTE on trigger function!';
        END IF;

        FOREACH v_fn IN ARRAY v_exec_fns LOOP
            IF NOT has_function_privilege('audit_maintenance_login', v_fn, 'EXECUTE') THEN
                RAISE EXCEPTION 'MIGRATION FAILED [Phase 10]: audit_maintenance_login missing required EXECUTE on %!', v_fn;
            END IF;
        END LOOP;

        IF has_table_privilege('audit_maintenance_login', 'public.audit_logs', 'INSERT')
           OR has_table_privilege('audit_maintenance_login', 'public.audit_log_telemetry', 'DELETE')
           OR has_table_privilege('audit_maintenance_login', 'public.audit_maintenance_runs', 'UPDATE')
           OR has_table_privilege('audit_maintenance_login', 'public.audit_maintenance_runs', 'DELETE') THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 10]: audit_maintenance_login security boundary weakened!';
        END IF;
    END IF;

    FOREACH v_role IN ARRAY ARRAY['app_user_login', 'auth_service_login', 'admin_service_login'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
            FOREACH v_fn IN ARRAY v_exec_fns LOOP
                IF has_function_privilege(v_role, v_fn, 'EXECUTE') THEN
                    RAISE EXCEPTION 'MIGRATION FAILED [Phase 10]: runtime role "%" must NOT hold EXECUTE on %!', v_role, v_fn;
                END IF;
            END LOOP;
        END IF;
    END LOOP;

    IF EXISTS (
        SELECT 1
        FROM public.audit_telemetry_purge_policy
        WHERE id = 1 AND (purge_enabled IS TRUE OR purge_grace_days IS NOT NULL)
    ) THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 10]: audit_telemetry_purge_policy must remain fail-closed!';
    END IF;
END;
$$;
