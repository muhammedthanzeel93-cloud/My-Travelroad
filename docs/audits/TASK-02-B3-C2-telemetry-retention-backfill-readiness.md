# TASK 02-B3-C2 & R1 — Audit Telemetry Retention Indexes, Provenance Safety & Backfill Readiness

- **Document Status:** Retention Provenance Investigation, Phase 9 Exact Structural Catalog Verification & Legacy Backfill Readiness Assessment (**Zero Backfill Executed**)
- **Repository:** `muhammedthanzeel93-cloud/My-Travelroad`
- **Branch:** `feat/task-12-destination-verification`
- **Migration Applied:** [`prisma/migrations/20261206000009_phase9_telemetry_retention_indexes/migration.sql`](../../prisma/migrations/20261206000009_phase9_telemetry_retention_indexes/migration.sql)
- **Prerequisite Hardening:** [`000007` (`TASK 02-B3-C1`)](../../prisma/migrations/20261206000007_phase7_audit_ledger_hardening/migration.sql) & [`000008` (`TASK 02-B3-C1-R1`)](../../prisma/migrations/20261206000008_phase8_telemetry_purge_and_metadata_hardening/migration.sql)

---

> [!IMPORTANT]
> **Security, Provenance & Policy Guardrails Enforced (`TASK 02-B3-C2-R1`)**
> - **Zero Backfill Executed:** No `UPDATE` or `DELETE` was executed against existing `audit_log_telemetry` data.
> - **Custom Retention Protection (`F1`):** Because `audit_log_telemetry` stores zero writer-version or configured-retention provenance and no repository deployment cutoff exists, `>90d` non-anonymized records are **not** automatically assumed legacy. Unproven `>90d` records classify as `unresolved_provenance_excluded` and are **strictly excluded** from backfill.
> - **Fail-Closed Purge Policy Preserved:** `public.audit_telemetry_purge_policy` remains `purge_enabled = FALSE, purge_grace_days = NULL`. Direct `DELETE` remains denied (`42501`).
> - **Invalid Concurrent & Exact Structural Index Guard (`F2` & `TASK 02-B3-C2-R2`):** Migration `000009`, `Test 3B`, and integration tests enforce `pg_catalog.pg_index` (`indisvalid = TRUE`, `indisready = TRUE`, `indislive = TRUE`, `indisunique = FALSE`), `pg_am.amname = 'btree'`, exact `indnkeyatts`/`indnatts`, exact ordered `indkey` column names & ascending `ASC NULLS LAST` properties, and exact `pg_catalog.pg_get_expr(idx.indpred, idx.indrelid)` predicates across all three telemetry partial indexes (`idx_telemetry_expiry_batch`, `idx_telemetry_anonymized_purge`, and `idx_telemetry_actor_email`), eliminating fragile regex substring checks.

---

## 1. Phase 1 & R1 — Read-Only Provenance, Schema & Cohort Investigation

### 1.1 Historical Writer & Retention Configuration Provenance (Verified Facts)
1. **Hardcoded `+365d` Legacy Writer (`< commit 4c9586987991b8381725a06a3f36a5a2ec21f7cc`):**
   - `DestinationService.recordAuditLog()` previously computed `new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)` (`+365` days), conflicting with the `90`-day specification in [`database-architecture.md`](../architecture/database-architecture.md).
2. **Configurable `1..365`-Day Writer (`>= commit 4c9586987991b8381725a06a3f36a5a2ec21f7cc`, authored `2026-12-05 15:26:47 +0530` on `feat/task-12-destination-verification`):**
   - `TASK 02-B3-B` introduced `AUDIT_TELEMETRY_RETENTION_DAYS` (`1..365`, default `90`) in [`src/config/env.ts`](../../src/config/env.ts#L34-L84) and updated [`DestinationService.recordAuditLog()`](../../src/server/destinations/destination.service.ts#L304-L333) to persist `computeAuditRetentionExpiresAt(this.telemetryRetentionDays)`.
   - **Important Clock/Latency Subtlety:** `retentionExpiresAt` is computed in Node.js (`Date.now() + retentionDays * 86400s`) immediately before executing `INSERT INTO audit_log_telemetry`, while `audit_logs."timestamp"` is populated by PostgreSQL `DEFAULT CURRENT_TIMESTAMP`. Stored `retention_expires_at - al."timestamp"` therefore exhibits minor execution latency / container clock-skew variance (milliseconds to seconds).
3. **Why Stored Rows Lack Reconstructible Writer Provenance (`000003` Schema):**
   - `public.audit_log_telemetry` and `public.audit_logs` contain **zero** provenance columns (no `retention_days_configured`, `writer_version`, `policy_source`, or `deployment_sha`).
   - Consequently, a legacy row written by hardcoded `+365d` code is **storage-identical** to a post-`4c95869` row where operations intentionally configured `AUDIT_TELEMETRY_RETENTION_DAYS=365` (or e.g. `180`).
4. **Why Repository Evidence Cannot Establish a Deployment Cutoff:**
   - Git history establishes only feature-branch commit time (`4c95869` is not even merged to `main` at `99b117c7c6ee79b0c3778879bc32580d8dde00b8`).
   - CI/CD release logs, Kubernetes deployment timestamps, and historical runtime `AUDIT_TELEMETRY_RETENTION_DAYS` environment configs do not exist inside the repository.
   - **Result:** Neither writer provenance nor deployment cutoff can be reconstructed from repository or PostgreSQL row state alone. External operator release evidence supplying a verified `:legacy_writer_cutoff_at TIMESTAMPTZ` (and attesting that pre-cutoff instances ran exclusively the unconfigured hardcoded `+365d` writer) is mandatory before any legacy row can be separated from intentional `>90d` configurations.
5. **Local Dataset Availability Finding:**
   - **No approved local PostgreSQL database or pre-populated audit telemetry dataset exists in this workspace** (port `5432` has no server; hosted/production DBs are excluded; [`prisma/seed.ts`](../../prisma/seed.ts) inserts zero `audit_logs` or `audit_log_telemetry` rows). Live record counts are intentionally N/A and never fabricated.

### 1.2 Provenance-Safe Cohort Taxonomy (`Zero Silent Shortening of Custom Retention`)

| Cohort | Read-Only Condition | Classification & Backfill Disposition |
|---|---|---|
| **Confirmed Legacy `+365d` Eligible** | `:legacy_writer_cutoff_at IS NOT NULL` AND `alt.is_anonymized = FALSE` AND `al."timestamp" < :legacy_writer_cutoff_at` AND `alt.retention_expires_at BETWEEN (al."timestamp" + INTERVAL '364 days') AND (al."timestamp" + INTERVAL '366 days')` | **Backfill-eligible only when verified external deployment cutoff is provided** (tolerance `364d..366d` absorbs Node-to-PG clock skew; count = **`0`** whenever cutoff is `NULL`). |
| **Unresolved Provenance (`> 90d` Excluded)** | `alt.is_anonymized = FALSE` AND `alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')` AND (`:legacy_writer_cutoff_at IS NULL` OR (`al."timestamp" < :legacy_writer_cutoff_at` AND NOT `+364d..+366d`)) | **STRICTLY EXCLUDED** (`unresolved_provenance_excluded`): when no verified cutoff exists, ALL un-anonymized `>90d` rows land here and are protected from automatic shortening. |
| **Post-Cutoff Intentional Custom Retention (`> 90d` Excluded)** | `:legacy_writer_cutoff_at IS NOT NULL` AND `alt.is_anonymized = FALSE` AND `al."timestamp" >= :legacy_writer_cutoff_at` AND `alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')` | **STRICTLY EXCLUDED** (`post_cutoff_custom_retention_excluded`): legitimately written under `AUDIT_TELEMETRY_RETENTION_DAYS` in `91..365`; never shortened. |
| **Already Shortened / `<= 90d` Default Preserved** | `alt.is_anonymized = FALSE` AND `alt.retention_expires_at <= (al."timestamp" + INTERVAL '90 days')` | **PRESERVED UNTOUCHED**: GDPR-shortened or default `90d` rows are never extended or modified. |
| **Already Expired Un-anonymized** | `alt.is_anonymized = FALSE AND alt.retention_expires_at <= CURRENT_TIMESTAMP` | Pending Stage 1 PII anonymization in future `TASK 02-B3-D`. |
| **Already Anonymized** | `alt.is_anonymized = TRUE` | Excluded from Stage 1 index and excluded from legacy backfill. |
| **Anomalies (Manual Audit Required)** | `alt.retention_expires_at IS NULL`, `al."timestamp" IS NULL`, `(alt.is_anonymized = TRUE AND alt.anonymized_at IS NULL)`, `alt.retention_expires_at < al."timestamp"`, `alt.retention_expires_at > al."timestamp" + INTERVAL '366 days'`, or `al."timestamp" > CURRENT_TIMESTAMP + INTERVAL '5 minutes'` | Halts any planned backfill until resolved by DBA inspection. |

---

## 2. Phase 2 & R1 — Retention Indexes & Concurrent Validity Hardening (`000009`)

### 2.1 Index Coverage & Non-Redundancy
1. **`idx_telemetry_expiry_batch`:** `(retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE` replaces redundant prefix index `idx_telemetry_expiry (retention_expires_at) WHERE is_anonymized = FALSE` (`000003`).
2. **`idx_telemetry_anonymized_purge`:** `(anonymized_at, audit_log_id) WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL` accelerates Stage 2 candidate selection inside `public.purge_eligible_audit_log_telemetry(INTEGER)`.
3. **`idx_telemetry_actor_email`:** `(actor_email) WHERE actor_email IS NOT NULL` is preserved unchanged.

### 2.2 Safe Concurrent Pre-Creation, Validity Checking & Rollout Sequence
Because PostgreSQL can leave an `INVALID` index (`pg_index.indisvalid = FALSE`) if `CREATE INDEX CONCURRENTLY` fails mid-build—and `CREATE INDEX IF NOT EXISTS` would silently skip rebuilding an already-named invalid index—both operational rollout and migration `000009` enforce strict `pg_index` catalog validation:

1. **Pre-create replacements concurrently (as `migration_owner`, outside any transaction):**
   ```sql
   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_telemetry_expiry_batch
       ON public.audit_log_telemetry (retention_expires_at, audit_log_id)
       WHERE is_anonymized = FALSE;

   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_telemetry_anonymized_purge
       ON public.audit_log_telemetry (anonymized_at, audit_log_id)
       WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL;
   ```
2. **Verify validity, readiness & exact catalog structure BEFORE dropping `idx_telemetry_expiry` (`R2`):**
   ```sql
   SELECT
       ic.relname AS index_name,
       am.amname AS access_method,
       idx.indisvalid,
       idx.indisready,
       idx.indisunique,
       idx.indnatts,
       idx.indnkeyatts,
       ARRAY(
           SELECT a.attname::text
           FROM unnest(idx.indkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_catalog.pg_attribute a
             ON a.attrelid = idx.indrelid
            AND a.attnum = k.attnum
            AND NOT a.attisdropped
           WHERE k.ord <= idx.indnkeyatts
           ORDER BY k.ord ASC
       ) AS key_columns,
       pg_catalog.pg_get_expr(idx.indpred, idx.indrelid) AS partial_predicate
   FROM pg_catalog.pg_index idx
   JOIN pg_catalog.pg_class ic ON ic.oid = idx.indexrelid
   JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
   JOIN pg_catalog.pg_am am ON am.oid = ic.relam
   JOIN pg_catalog.pg_class tbl ON tbl.oid = idx.indrelid
   JOIN pg_catalog.pg_namespace tblns ON tblns.oid = tbl.relnamespace
   WHERE ns.nspname = 'public'
     AND tblns.nspname = 'public'
     AND tbl.relname = 'audit_log_telemetry'
     AND ic.relkind = 'i'
     AND ic.relname IN ('idx_telemetry_expiry_batch', 'idx_telemetry_anonymized_purge', 'idx_telemetry_actor_email');
   ```
   - Confirm `indisvalid = TRUE`, `indisready = TRUE`, `indisunique = FALSE`, `amname = 'btree'`, exact key columns/order (`indnatts = indnkeyatts`), and exact `partial_predicate` matches before proceeding. If any index is invalid or structurally mismatched, drop that index with `DROP INDEX CONCURRENTLY IF EXISTS public.<index_name>` and rebuild `CONCURRENTLY` cleanly before continuing.
3. **Drop old prefix index concurrently ONLY AFTER confirming `idx_telemetry_expiry_batch` is valid, ready & exact:**
   ```sql
   DROP INDEX CONCURRENTLY IF EXISTS public.idx_telemetry_expiry;
   ```
4. **Apply Prisma migration `000009` (`npx prisma migrate deploy`):** `000009` itself verifies `idx.indisvalid = TRUE`, `idx.indisready = TRUE`, `idx.indislive = TRUE`, `idx.indisunique = FALSE`, `amname = 'btree'`, `indexprs IS NULL`, `indnatts = indnkeyatts`, exact ordered key columns + `ASC NULLS LAST` properties, and exact `pg_get_expr(idx.indpred, idx.indrelid)` predicates across all three telemetry partial indexes **before** dropping `idx_telemetry_expiry` and again at completion—failing loudly on any invalid or mismatched pre-existing index.

---

## 3. Phase 3 & R1 — Provenance-Safe Dry-Run SQL & Backfill Readiness (Not Executed)

### 3.1 Read-Only Dry-Run & Provenance Stratification SQL

```sql
-- Supply :legacy_writer_cutoff_at::timestamptz ONLY from verified external release records
-- attesting when pre-4c95869 hardcoded-365d writers were fully drained; pass NULL when unknown.
WITH params AS (
    SELECT NULL::timestamptz AS legacy_writer_cutoff_at
)
SELECT
    COUNT(*) AS total_telemetry_rows,
    COUNT(*) FILTER (WHERE alt.retention_expires_at IS NULL) AS null_expiry_rows,
    COUNT(*) FILTER (WHERE al."timestamp" IS NULL) AS null_parent_timestamp_rows,
    COUNT(*) FILTER (WHERE alt.is_anonymized = TRUE) AS already_anonymized_rows,
    COUNT(*) FILTER (
        WHERE alt.is_anonymized = FALSE
          AND alt.retention_expires_at <= CURRENT_TIMESTAMP
    ) AS already_expired_unanonymized_rows,
    COUNT(*) FILTER (
        WHERE alt.is_anonymized = FALSE
          AND alt.retention_expires_at IS NOT NULL
          AND al."timestamp" IS NOT NULL
          AND alt.retention_expires_at <= (al."timestamp" + INTERVAL '90 days')
    ) AS already_shortened_or_default_preserved_rows,
    COUNT(*) FILTER (
        WHERE p.legacy_writer_cutoff_at IS NOT NULL
          AND alt.is_anonymized = FALSE
          AND alt.retention_expires_at IS NOT NULL
          AND al."timestamp" IS NOT NULL
          AND al."timestamp" < p.legacy_writer_cutoff_at
          AND alt.retention_expires_at >= (al."timestamp" + INTERVAL '364 days')
          AND alt.retention_expires_at <= (al."timestamp" + INTERVAL '366 days')
          AND alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')
    ) AS confirmed_legacy_365d_eligible_rows,
    COUNT(*) FILTER (
        WHERE p.legacy_writer_cutoff_at IS NOT NULL
          AND alt.is_anonymized = FALSE
          AND alt.retention_expires_at IS NOT NULL
          AND al."timestamp" IS NOT NULL
          AND al."timestamp" >= p.legacy_writer_cutoff_at
          AND alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')
    ) AS post_cutoff_custom_retention_excluded_rows,
    COUNT(*) FILTER (
        WHERE alt.is_anonymized = FALSE
          AND alt.retention_expires_at IS NOT NULL
          AND al."timestamp" IS NOT NULL
          AND alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')
          AND (
              p.legacy_writer_cutoff_at IS NULL
              OR (
                  al."timestamp" < p.legacy_writer_cutoff_at
                  AND NOT (
                      alt.retention_expires_at >= (al."timestamp" + INTERVAL '364 days')
                      AND alt.retention_expires_at <= (al."timestamp" + INTERVAL '366 days')
                  )
              )
          )
    ) AS unresolved_provenance_excluded_rows,
    COUNT(*) FILTER (
        WHERE (alt.is_anonymized = TRUE AND alt.anonymized_at IS NULL)
           OR (alt.retention_expires_at < al."timestamp")
           OR (alt.retention_expires_at > al."timestamp" + INTERVAL '366 days')
           OR (al."timestamp" > CURRENT_TIMESTAMP + INTERVAL '5 minutes')
    ) AS anomalous_rows
FROM public.audit_log_telemetry alt
JOIN public.audit_logs al ON al.id = alt.audit_log_id
CROSS JOIN params p;
```

### 3.2 Provenance-Guarded Eligibility, Idempotence, Timeouts & Rollback
- **Required Backfill Eligibility Predicate (Never Executed Without Verified Cutoff + Floor Approval):**
  ```sql
  WHERE :legacy_writer_cutoff_at IS NOT NULL
    AND alt.is_anonymized = FALSE
    AND alt.retention_expires_at IS NOT NULL
    AND al."timestamp" IS NOT NULL
    AND alt.retention_expires_at >= al."timestamp"
    AND al."timestamp" < :legacy_writer_cutoff_at
    AND alt.retention_expires_at >= (al."timestamp" + INTERVAL '364 days')
    AND alt.retention_expires_at <= (al."timestamp" + INTERVAL '366 days')
    AND alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')
  ```
- **Cutover Floor Policy & `LEAST` Preservation:** Applying `LEAST(alt.retention_expires_at, GREATEST(al."timestamp" + INTERVAL '90 days', :cutover_floor_at))` (when a notice floor is approved) preserves `<=90d` rows untouched (`LEAST` + `>`), prevents modifying post-cutoff custom `>90d` rows (`al."timestamp" < :legacy_writer_cutoff_at`), and refuses execution when `:legacy_writer_cutoff_at IS NULL` or dry-run anomaly checks are non-zero.
- **Idempotence, Chunking (`<= 1,000`), Timeouts, & Identity:** Every chunked update runs strictly as non-superuser `migration_owner` (`DIRECT_URL`, since `audit_maintenance_login` holds `42501` on `UPDATE(retention_expires_at)` and `SELECT ON audit_logs`) with `SET LOCAL lock_timeout = '1000ms'`, `SET LOCAL statement_timeout = '5000ms'`, `ORDER BY alt.audit_log_id ASC LIMIT 1000 FOR UPDATE OF alt SKIP LOCKED`, and `50–100ms` inter-batch sleep; updated rows converge to `<= 90d` (plus optional cutover floor) so re-runs touch `0` rows.
- **Backup & Rollback:** Mandatory encrypted pre-backfill `(audit_log_id, retention_expires_at)` snapshot + PITR verification + WORM archival check for aged cohorts before any mutation; `audit_telemetry_purge_policy` remains fail-closed (`purge_enabled = FALSE, purge_grace_days = NULL`) throughout.
