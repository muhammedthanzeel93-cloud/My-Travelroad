-- ==============================================================================
-- Migration: 20261206000009_phase9_telemetry_retention_indexes
-- Phase 9: Audit Telemetry Partial Retention Batch & Stage 2 Purge Indexes
-- Reference: TASK 02-B3-C2 (Retention Indexes & Legacy Data Backfill Readiness)
-- ==============================================================================
-- Index Strategy & Non-Redundancy Notes:
-- 1. `idx_telemetry_expiry` (000003) on `(retention_expires_at) WHERE is_anonymized = FALSE`
--    is a strict leading-column prefix of `idx_telemetry_expiry_batch` on
--    `(retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE`. Retaining
--    both would create redundant B-tree write/VACUUM overhead, so `idx_telemetry_expiry`
--    is dropped cleanly in favor of `idx_telemetry_expiry_batch`.
-- 2. `idx_telemetry_anonymized_purge` on `(anonymized_at, audit_log_id)
--    WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL` adds missing coverage
--    for Stage 2 queries inside `public.purge_eligible_audit_log_telemetry(INTEGER)`.
-- 3. `idx_telemetry_actor_email` (`actor_email WHERE actor_email IS NOT NULL`) serves
--    GDPR Right-to-Erasure email lookups and is preserved untouched.
-- 4. Online Production Rollout Note: Prisma Migrate wraps migration files inside an
--    explicit transaction block where PostgreSQL forbids `CREATE/DROP INDEX CONCURRENTLY`.
--    `CREATE INDEX IF NOT EXISTS` / `DROP INDEX IF EXISTS` enables live operations teams
--    to pre-create the replacement indexes `CONCURRENTLY` (as `migration_owner`) before
--    running `prisma migrate deploy` on large existing production tables.
-- 5. Security Invariants Preserved: ZERO data backfill, ZERO change to
--    `audit_telemetry_purge_policy` (stays fail-closed), ZERO grant changes.
-- ==============================================================================

-- 1. Replace single-column prefix index with keyset-ordered Stage 1 batch partial index
CREATE INDEX IF NOT EXISTS idx_telemetry_expiry_batch
    ON public.audit_log_telemetry (retention_expires_at, audit_log_id)
    WHERE is_anonymized = FALSE;

DROP INDEX IF EXISTS public.idx_telemetry_expiry;

-- 2. Add missing Stage 2 anonymized telemetry purge partial index
CREATE INDEX IF NOT EXISTS idx_telemetry_anonymized_purge
    ON public.audit_log_telemetry (anonymized_at, audit_log_id)
    WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL;

-- 3. Refresh planner statistics on audit_log_telemetry without mutating row data
ANALYZE public.audit_log_telemetry;

-- 4. Fail-Loud In-Migration Index, Ownership & Fail-Closed Policy Verification
DO $$
DECLARE
    v_batch_def TEXT;
    v_purge_def TEXT;
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'audit_log_telemetry'
          AND indexname = 'idx_telemetry_expiry'
    ) THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: Redundant prefix index public.idx_telemetry_expiry still exists!';
    END IF;

    SELECT indexdef INTO v_batch_def
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'audit_log_telemetry'
      AND indexname = 'idx_telemetry_expiry_batch';

    IF v_batch_def IS NULL
       OR v_batch_def !~ '\(retention_expires_at,\s*audit_log_id\)'
       OR v_batch_def !~* 'WHERE\s+\(?\s*is_anonymized\s*=\s*false\s*\)?' THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: idx_telemetry_expiry_batch missing or definition mismatch: %', COALESCE(v_batch_def, '<NULL>');
    END IF;

    SELECT indexdef INTO v_purge_def
    FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'audit_log_telemetry'
      AND indexname = 'idx_telemetry_anonymized_purge';

    IF v_purge_def IS NULL
       OR v_purge_def !~ '\(anonymized_at,\s*audit_log_id\)'
       OR v_purge_def !~* 'is_anonymized\s*=\s*true'
       OR v_purge_def !~* 'anonymized_at\s+IS\s+NOT\s+NULL' THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: idx_telemetry_anonymized_purge missing or definition mismatch: %', COALESCE(v_purge_def, '<NULL>');
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'audit_log_telemetry'
          AND indexname = 'idx_telemetry_actor_email'
    ) THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: Required erasure index idx_telemetry_actor_email missing!';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.audit_telemetry_purge_policy
        WHERE id = 1 AND (purge_enabled IS TRUE OR purge_grace_days IS NOT NULL)
    ) THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: audit_telemetry_purge_policy must remain fail-closed!';
    END IF;

    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'audit_maintenance_login') THEN
        IF has_table_privilege('audit_maintenance_login', 'public.audit_log_telemetry', 'DELETE')
           OR has_column_privilege('audit_maintenance_login', 'public.audit_log_telemetry', 'retention_expires_at', 'UPDATE') THEN
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: audit_maintenance_login security boundary weakened!';
        END IF;
    END IF;
END;
$$;
