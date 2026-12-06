-- ==============================================================================
-- Migration: 20261206000009_phase9_telemetry_retention_indexes
-- Phase 9: Audit Telemetry Partial Retention Batch & Stage 2 Purge Indexes
-- Reference: TASK 02-B3-C2, R1 & R2 (Exact Structural Catalog Verification)
-- ==============================================================================
-- Index Strategy & Online Concurrent Rollout Rules:
-- 1. `idx_telemetry_expiry` (000003) on `(retention_expires_at) WHERE is_anonymized = FALSE`
--    is a strict leading-column prefix of `idx_telemetry_expiry_batch` on
--    `(retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE`. Retaining
--    both creates redundant B-tree write/VACUUM overhead, so `idx_telemetry_expiry`
--    is dropped ONLY AFTER `idx_telemetry_expiry_batch` is verified present, valid,
--    ready, and structurally exact in PostgreSQL system catalogs.
-- 2. `idx_telemetry_anonymized_purge` on `(anonymized_at, audit_log_id)
--    WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL` adds missing coverage
--    for Stage 2 queries inside `public.purge_eligible_audit_log_telemetry(INTEGER)`.
-- 3. `idx_telemetry_actor_email` (`(actor_email) WHERE actor_email IS NOT NULL`) serves
--    GDPR Right-to-Erasure email lookups and is preserved and structurally verified.
-- 4. Online Production Concurrent Sequence (`DIRECT_URL` / `migration_owner`, OUTSIDE Tx):
--      a) CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_telemetry_expiry_batch ...;
--      b) CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_telemetry_anonymized_purge ...;
--      c) Inspect `pg_catalog.pg_index`, `pg_am`, `pg_attribute`, and
--         `pg_get_expr(idx.indpred, idx.indrelid)` (`indisvalid = TRUE AND indisready = TRUE`,
--         `amname = 'btree'`, exact key columns/order, exact predicate) for all 3 indexes;
--         if a concurrent build failed and left an INVALID or mismatched index, run
--         `DROP INDEX CONCURRENTLY` before retrying `CREATE INDEX CONCURRENTLY`.
--      d) ONLY AFTER confirming `idx_telemetry_expiry_batch` is valid, ready & exact, run
--         `DROP INDEX CONCURRENTLY IF EXISTS public.idx_telemetry_expiry;`.
--      e) Run `npx prisma migrate deploy` (`000009` checks `indisvalid`, `indisready`,
--         `amname`, key columns/order/sort properties, `indnatts`/`indnkeyatts`, and
--         `pg_get_expr(indpred, indrelid)` and fails closed on any mismatch).
-- 5. Security Invariants Preserved: ZERO data backfill, ZERO change to
--    `audit_telemetry_purge_policy` (stays fail-closed), ZERO grant changes.
-- ==============================================================================

-- 1. Ensure Stage 1 composite batch index exists, then verify exact catalog structure & validity BEFORE dropping old prefix index
CREATE INDEX IF NOT EXISTS idx_telemetry_expiry_batch
    ON public.audit_log_telemetry (retention_expires_at, audit_log_id)
    WHERE is_anonymized = FALSE;

DO $$
DECLARE
    v_target_schema CONSTANT TEXT := 'public';
    v_target_table CONSTANT TEXT := 'audit_log_telemetry';
    v_expected_cols CONSTANT TEXT[] := ARRAY['retention_expires_at', 'audit_log_id']::text[];
    v_expected_asc CONSTANT BOOLEAN[] := ARRAY[TRUE, TRUE]::boolean[];
    v_expected_nulls_first CONSTANT BOOLEAN[] := ARRAY[FALSE, FALSE]::boolean[];
    v_expected_pred CONSTANT TEXT := '(is_anonymized = false)';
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
BEGIN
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
      AND ic.relname = 'idx_telemetry_expiry_batch';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: idx_telemetry_expiry_batch missing on %.% before dropping idx_telemetry_expiry!',
            v_target_schema, v_target_table;
    END IF;

    IF v_valid IS NOT TRUE
       OR v_ready IS NOT TRUE
       OR v_live IS NOT TRUE
       OR v_unique IS NOT FALSE
       OR v_amname IS DISTINCT FROM 'btree'
       OR v_has_exprs IS TRUE
       OR v_has_pred IS NOT TRUE
       OR v_nkeyatts IS DISTINCT FROM cardinality(v_expected_cols)
       OR v_natts IS DISTINCT FROM cardinality(v_expected_cols)
       OR v_key_cols IS DISTINCT FROM v_expected_cols
       OR v_key_asc_flags IS DISTINCT FROM v_expected_asc
       OR v_key_nulls_first_flags IS DISTINCT FROM v_expected_nulls_first
       OR v_pred_expr IS DISTINCT FROM v_expected_pred THEN
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: idx_telemetry_expiry_batch invalid, unready, or structural mismatch (valid=%, ready=%, live=%, unique=%, am=%, exprs=%, natts=%, nkeyatts=%, cols=%, asc=%, nulls_first=%, pred=%, def=%). Drop any INVALID or mismatched concurrent index and rebuild cleanly before retrying.',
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
END;
$$;

DROP INDEX IF EXISTS public.idx_telemetry_expiry;

-- 2. Add missing Stage 2 anonymized telemetry purge partial index
CREATE INDEX IF NOT EXISTS idx_telemetry_anonymized_purge
    ON public.audit_log_telemetry (anonymized_at, audit_log_id)
    WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL;

-- 3. Refresh planner statistics on audit_log_telemetry without mutating row data
ANALYZE public.audit_log_telemetry;

-- 4a. Fail-Loud In-Migration pg_index Validity, Readiness & Exact Structural Verification
-- BEGIN_PHASE9_INDEX_CATALOG_VERIFICATION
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
        RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: Redundant prefix index %.idx_telemetry_expiry still exists!',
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
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: Required index % missing on %.%!',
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
            RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: % invalid, unready, or structural mismatch (valid=%, ready=%, live=%, unique=%, am=%, exprs=%, natts=%, nkeyatts=%, cols=%, asc=%, nulls_first=%, pred=%, def=%). Drop any INVALID or mismatched concurrent index and rebuild cleanly before retrying.',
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
END;
$$;
-- END_PHASE9_INDEX_CATALOG_VERIFICATION

-- 4b. Fail-Closed Policy & Maintenance Role Security Boundary
DO $$
BEGIN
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
