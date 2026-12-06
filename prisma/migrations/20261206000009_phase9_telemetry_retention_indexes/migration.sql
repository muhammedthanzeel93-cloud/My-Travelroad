-- ==============================================================================
-- Migration: 20261206000009_phase9_telemetry_retention_indexes
-- Phase 9: Audit Telemetry Partial Retention Batch & Stage 2 Purge Indexes
-- Reference: TASK 02-B3-C2 & TASK 02-B3-C2-R1 (Concurrent Index Validity)
-- ==============================================================================
-- Index Strategy & Online Concurrent Rollout Rules:
-- 1. `idx_telemetry_expiry` (000003) on `(retention_expires_at) WHERE is_anonymized = FALSE`
--    is a strict leading-column prefix of `idx_telemetry_expiry_batch` on
--    `(retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE`. Retaining
--    both creates redundant B-tree write/VACUUM overhead, so `idx_telemetry_expiry`
--    is dropped ONLY AFTER `idx_telemetry_expiry_batch` is verified present, valid,
--    and ready in `pg_catalog.pg_index`.
-- 2. `idx_telemetry_anonymized_purge` on `(anonymized_at, audit_log_id)
--    WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL` adds missing coverage
--    for Stage 2 queries inside `public.purge_eligible_audit_log_telemetry(INTEGER)`.
-- 3. `idx_telemetry_actor_email` (`actor_email WHERE actor_email IS NOT NULL`) serves
--    GDPR Right-to-Erasure email lookups and is preserved untouched and verified valid.
-- 4. Online Production Concurrent Sequence (`DIRECT_URL` / `migration_owner`, OUTSIDE Tx):
--      a) CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_telemetry_expiry_batch ...;
--      b) CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_telemetry_anonymized_purge ...;
--      c) Inspect `pg_catalog.pg_index` (`indisvalid = TRUE AND indisready = TRUE`) for both;
--         if a concurrent build failed and left an INVALID index, run `DROP INDEX CONCURRENTLY`
--         before retrying `CREATE INDEX CONCURRENTLY`.
--      d) ONLY AFTER confirming `idx_telemetry_expiry_batch` is valid & ready, run
--         `DROP INDEX CONCURRENTLY IF EXISTS public.idx_telemetry_expiry;`.
--      e) Run `npx prisma migrate deploy` (`000009` checks `indisvalid` + `indisready` via
--         `pg_index` and fails closed if any pre-existing index is invalid or unready).
-- 5. Security Invariants Preserved: ZERO data backfill, ZERO change to
--    `audit_telemetry_purge_policy` (stays fail-closed), ZERO grant changes.
-- ==============================================================================

-- 1. Ensure Stage 1 composite batch index exists, then verify pg_index validity/readiness BEFORE dropping old prefix index
CREATE INDEX IF NOT EXISTS idx_telemetry_expiry_batch
    ON public.audit_log_telemetry (retention_expires_at, audit_log_id)
    WHERE is_anonymized = FALSE;

DO $$
DECLARE
    v_valid BOOLEAN;
    v_ready BOOLEAN;
    v_def TEXT;
BEGIN
    SELECT
        idx.indisvalid,
        idx.indisready,
        pg_catalog.pg_get_indexdef(idx.indexrelid)
    INTO v_valid, v_ready, v_def
    FROM pg_catalog.pg_index idx
    JOIN pg_catalog.pg_class ic ON ic.oid = idx.indexrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
    JOIN pg_catalog.pg_class tbl ON tbl.oid = idx.indrelid
    WHERE ns.nspname = 'public'
      AND tbl.relname = 'audit_log_telemetry'
      AND ic.relname = 'idx_telemetry_expiry_batch';

    IF NOT FOUND
       OR v_valid IS NOT TRUE
       OR v_ready IS NOT TRUE
       OR v_def !~ '\(retention_expires_at,\s*audit_log_id\)'
       OR v_def !~* 'WHERE\s+\(?\s*is_anonymized\s*=\s*false\s*\)?' THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: idx_telemetry_expiry_batch invalid, unready, or definition mismatch (valid=%, ready=%, def=%). Drop any INVALID concurrent index and rebuild cleanly before retrying.',
            v_valid, v_ready, COALESCE(v_def, '<NULL>');
    END IF;
END;
$$;

DROP INDEX IF EXISTS public.idx_telemetry_expiry;

-- 2. Add missing Stage 2 anonymized telemetry purge partial index
CREATE INDEX IF NOT EXISTS idx_telemetry_anonymized_purge
    ON public.audit_log_telemetry (anonymized_at, audit_log_id)
    WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL;

-- 3. Refresh planner statistics on audit_log_telemetry without mutating row data
ANALYZE public.audit_log_telemetry;

-- 4. Fail-Loud In-Migration pg_index Validity/Readiness, Definition & Fail-Closed Policy Verification
DO $$
DECLARE
    v_valid BOOLEAN;
    v_ready BOOLEAN;
    v_def TEXT;
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_class ic
        JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
        WHERE ns.nspname = 'public'
          AND ic.relname = 'idx_telemetry_expiry'
          AND ic.relkind = 'i'
    ) THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: Redundant prefix index public.idx_telemetry_expiry still exists!';
    END IF;

    -- Re-verify idx_telemetry_expiry_batch in pg_index (schema, table, predicate, indisvalid, indisready)
    SELECT
        idx.indisvalid,
        idx.indisready,
        pg_catalog.pg_get_indexdef(idx.indexrelid)
    INTO v_valid, v_ready, v_def
    FROM pg_catalog.pg_index idx
    JOIN pg_catalog.pg_class ic ON ic.oid = idx.indexrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
    JOIN pg_catalog.pg_class tbl ON tbl.oid = idx.indrelid
    WHERE ns.nspname = 'public'
      AND tbl.relname = 'audit_log_telemetry'
      AND ic.relname = 'idx_telemetry_expiry_batch';

    IF NOT FOUND
       OR v_valid IS NOT TRUE
       OR v_ready IS NOT TRUE
       OR v_def !~ '\(retention_expires_at,\s*audit_log_id\)'
       OR v_def !~* 'WHERE\s+\(?\s*is_anonymized\s*=\s*false\s*\)?' THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: idx_telemetry_expiry_batch catalog validity check failed (valid=%, ready=%, def=%)!',
            v_valid, v_ready, COALESCE(v_def, '<NULL>');
    END IF;

    -- Verify idx_telemetry_anonymized_purge in pg_index (schema, table, predicate, indisvalid, indisready)
    SELECT
        idx.indisvalid,
        idx.indisready,
        pg_catalog.pg_get_indexdef(idx.indexrelid)
    INTO v_valid, v_ready, v_def
    FROM pg_catalog.pg_index idx
    JOIN pg_catalog.pg_class ic ON ic.oid = idx.indexrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
    JOIN pg_catalog.pg_class tbl ON tbl.oid = idx.indrelid
    WHERE ns.nspname = 'public'
      AND tbl.relname = 'audit_log_telemetry'
      AND ic.relname = 'idx_telemetry_anonymized_purge';

    IF NOT FOUND
       OR v_valid IS NOT TRUE
       OR v_ready IS NOT TRUE
       OR v_def !~ '\(anonymized_at,\s*audit_log_id\)'
       OR v_def !~* 'is_anonymized\s*=\s*true'
       OR v_def !~* 'anonymized_at\s+IS\s+NOT\s+NULL' THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: idx_telemetry_anonymized_purge invalid, unready, or definition mismatch (valid=%, ready=%, def=%). Drop any INVALID concurrent index and rebuild cleanly before retrying.',
            v_valid, v_ready, COALESCE(v_def, '<NULL>');
    END IF;

    -- Verify preserved idx_telemetry_actor_email is valid & ready
    SELECT
        idx.indisvalid,
        idx.indisready
    INTO v_valid, v_ready
    FROM pg_catalog.pg_index idx
    JOIN pg_catalog.pg_class ic ON ic.oid = idx.indexrelid
    JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
    JOIN pg_catalog.pg_class tbl ON tbl.oid = idx.indrelid
    WHERE ns.nspname = 'public'
      AND tbl.relname = 'audit_log_telemetry'
      AND ic.relname = 'idx_telemetry_actor_email';

    IF NOT FOUND OR v_valid IS NOT TRUE OR v_ready IS NOT TRUE THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: Required erasure index idx_telemetry_actor_email missing, invalid, or unready (valid=%, ready=%)!',
            v_valid, v_ready;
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
