# TASK 02-B3-C2 — Audit Telemetry Retention Indexes & Legacy Data Backfill Readiness

- **Document Status:** Retention Cohort Investigation, Phase 9 Index Record & Legacy Backfill Readiness Assessment (**Zero Backfill Executed**)
- **Repository:** `muhammedthanzeel93-cloud/My-Travelroad`
- **Branch:** `feat/task-12-destination-verification`
- **Migration Applied:** [`prisma/migrations/20261206000009_phase9_telemetry_retention_indexes/migration.sql`](../../prisma/migrations/20261206000009_phase9_telemetry_retention_indexes/migration.sql)
- **Prerequisite Hardening:** [`000007` (`TASK 02-B3-C1`)](../../prisma/migrations/20261206000007_phase7_audit_ledger_hardening/migration.sql) & [`000008` (`TASK 02-B3-C1-R1`)](../../prisma/migrations/20261206000008_phase8_telemetry_purge_and_metadata_hardening/migration.sql)

---

> [!IMPORTANT]
> **Security & Policy Guardrails Preserved**
> - **Zero Backfill Executed:** No `UPDATE` or `DELETE` was executed against existing `audit_log_telemetry` data.
> - **Fail-Closed Purge Policy Preserved:** `public.audit_telemetry_purge_policy` remains `purge_enabled = FALSE, purge_grace_days = NULL`. `AUDIT_TELEMETRY_PURGE_GRACE_DAYS` is **not** invented or enabled.
> - **Direct `DELETE` Denied (`42501`):** `audit_maintenance_role` / `audit_maintenance_login` still cannot execute direct `DELETE` on `audit_log_telemetry` or `UPDATE` on `retention_expires_at` (`42501`); physical purge remains exclusively routed through `public.purge_eligible_audit_log_telemetry(INTEGER)`.
> - **Worker & Hosted Access Excluded:** No maintenance worker or scheduler was implemented, and no hosted PostgreSQL or Redis instance was accessed.

---

## 1. Phase 1 — Read-Only Schema, Configuration & Cohort Investigation

### 1.1 Schema, Configuration & Retention History (Verified Facts)
1. **Database Table & Constraints ([`000003/migration.sql`](../../prisma/migrations/20261114000003_phase3_verification_audit/migration.sql#L165-L182)):**
   - `public.audit_log_telemetry` holds `audit_log_id UUID PRIMARY KEY` (`REFERENCES public.audit_logs(id) ON DELETE CASCADE ON UPDATE CASCADE`), `retention_expires_at TIMESTAMPTZ NOT NULL`, `is_anonymized BOOLEAN NOT NULL DEFAULT FALSE`, and `anonymized_at TIMESTAMPTZ NULL`.
   - Prior indexes (`000003`): `audit_log_telemetry_pkey`, `idx_telemetry_expiry (retention_expires_at) WHERE is_anonymized = FALSE`, and `idx_telemetry_actor_email (actor_email) WHERE actor_email IS NOT NULL`.
2. **Application Configuration Drift & Remediation History:**
   - **Pre-`4c95869` Legacy Assumption:** `DestinationService.recordAuditLog()` previously persisted `retention_expires_at = NOW() + 365 days`, diverging from the `90`-day requirement in [`database-architecture.md`](../architecture/database-architecture.md).
   - **Post-`4c95869` (`TASK 02-B3-B`):** [`src/config/env.ts`](../../src/config/env.ts#L34-L84) defines `AUDIT_TELEMETRY_RETENTION_DAYS` (`DEFAULT = 90`, `MIN = 1`, `MAX = 365`), and [`DestinationService`](../../src/server/destinations/destination.service.ts#L235-L325) computes `retention_expires_at` from `computeAuditRetentionExpiresAt(this.telemetryRetentionDays)` (`90` days by default) for new writes only.
3. **Local Dataset Availability Finding:**
   - **No approved local PostgreSQL database or pre-populated audit telemetry dataset exists in this workspace** (port `5432` has no local server; hosted/production databases are excluded; [`prisma/seed.ts`](../../prisma/seed.ts) provisions only root system account `00000000-0000-4000-8000-000000000001` and destination categories — zero `audit_logs` or `audit_log_telemetry` rows).
   - **Live record counts are intentionally N/A (not fabricated).** Exact counts must be captured prior to any backfill authorization by running the read-only dry-run SQL below as `migration_owner` (`DIRECT_URL`).

### 1.2 Cohort Taxonomy & Expected Baseline Characteristics

| Cohort | Read-Only Condition | Expected Baseline State & Pre-Backfill Classification |
|---|---|---|
| **Total Telemetry Rows** | All rows in `public.audit_log_telemetry` joined 1:1 with `public.audit_logs` | Dynamic per target environment; `0` in unseeded greenfield deployments. |
| **Null Expiry (`retention_expires_at IS NULL`)** | `alt.retention_expires_at IS NULL` | `0` expected because DDL enforces `NOT NULL` (`000003:L173`); checked explicitly in dry-run SQL against schema drift. |
| **Already Expired** | `alt.is_anonymized = FALSE AND alt.retention_expires_at <= CURRENT_TIMESTAMP` | Pending Stage 1 PII anonymization regardless of legacy vs `90d` calculation. |
| **Already Anonymized** | `alt.is_anonymized = TRUE` | Excluded from Stage 1 index and excluded from legacy retention backfill. |
| **Differing From `+90d` Default (Extended / Legacy `+365d`)** | `alt.retention_expires_at > al."timestamp" + INTERVAL '90 days'` | Rows created under hardcoded `+365d` or custom retention overrides `> 90d`; when `is_anonymized = FALSE`, this is the **potentially affected backfill cohort**. |
| **Differing From `+90d` Default (Shortened `< 90d`)** | `alt.retention_expires_at < al."timestamp" + INTERVAL '90 days'` | Explicit short retention / GDPR-targeted records; **strictly preserved untouched** by `LEAST(...)`. |
| **Anomalies** | `alt.retention_expires_at < al."timestamp"`, `alt.retention_expires_at > al."timestamp" + INTERVAL '365 days'`, `al."timestamp" > CURRENT_TIMESTAMP`, or `alt.is_anonymized = TRUE AND alt.anonymized_at IS NULL` | Must be inspected before executing any bulk `UPDATE`. |

---

## 2. Phase 2 — Retention Index Implementation & Non-Redundancy (`000009`)

### 2.1 Coverage Review vs. Redundancy Elimination
1. **`idx_telemetry_expiry_batch` vs. `idx_telemetry_expiry`:**
   - Requested: `(retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE`.
   - Existing `000003` index `idx_telemetry_expiry (retention_expires_at) WHERE is_anonymized = FALSE` shares the identical relation and partial predicate and is a strict leading-column prefix of `idx_telemetry_expiry_batch`.
   - Keeping both indexes creates unnecessary write amplification on `INSERT` and Stage 1 `UPDATE` plus redundant VACUUM/storage cost.
   - **Resolution (`000009`):** Created `idx_telemetry_expiry_batch (retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE` and dropped superseded `public.idx_telemetry_expiry`.
2. **`idx_telemetry_anonymized_purge`:**
   - Requested: `(anonymized_at, audit_log_id) WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL`.
   - Previously **missing** (`0` existing indexes covered `is_anonymized = TRUE`).
   - **Resolution (`000009`):** Created `idx_telemetry_anonymized_purge ON public.audit_log_telemetry (anonymized_at, audit_log_id) WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL`, directly accelerating Stage 2 selection inside `public.purge_eligible_audit_log_telemetry(INTEGER)`.
3. **`idx_telemetry_actor_email`:**
   - Existing `(actor_email) WHERE actor_email IS NOT NULL` (`000003`) serves non-overlapping GDPR actor-email lookups and is **preserved unchanged**.

### 2.2 Online vs. Transactional Migration Strategy
- Prisma Migrate (`prisma migrate deploy`) wraps every `migration.sql` inside an explicit transaction block, inside which PostgreSQL rejects `CREATE INDEX CONCURRENTLY` / `DROP INDEX CONCURRENTLY` (`SQLSTATE 25001`).
- Migration `000009` uses `CREATE INDEX IF NOT EXISTS ...` and `DROP INDEX IF EXISTS ...` under `migration_owner`:
  - **Ephemeral CI / Greenfield:** Executes cleanly inside `prisma migrate deploy` as non-superuser `migration_owner`.
  - **Live Production Maintenance (Large Existing Tables):** Operations can first run `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_telemetry_expiry_batch ...`, `CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_telemetry_anonymized_purge ...`, and `DROP INDEX CONCURRENTLY IF EXISTS public.idx_telemetry_expiry` outside a transaction as `migration_owner` (`DIRECT_URL`) with zero write locks against `admin_service_login`, then let `prisma migrate deploy` record `000009` cleanly without lock stalls.

---

## 3. Phase 3 — Legacy Backfill Readiness Assessment (Not Executed)

### 3.1 Evaluation of `LEAST(existing_retention_expires_at, audit_logs.timestamp + INTERVAL '90 days')`
- **Shrink-Only Safety:** Because `LEAST(a, b)` never returns a timestamp later than existing `retention_expires_at`, shortened/erasure expirations (`< 90d`) cannot be accidentally extended.
- **Anti-Premature Physical Deletion:** Shortening `retention_expires_at` only makes aged (`> 90d`) un-anonymized rows eligible for **Stage 1 PII anonymization** (`is_anonymized = TRUE, anonymized_at = NOW()`). Physical deletion stays doubly gated by `anonymized_at` + fail-closed `public.audit_telemetry_purge_policy` (`purge_enabled = FALSE, purge_grace_days = NULL`).
- **Cutover Floor Policy Dependency (Mandatory Operator Approval Before Execution):**
  - If existing un-anonymized telemetry already spans `90..365` days when backfill runs, shrinking `retention_expires_at` directly to `al."timestamp" + INTERVAL '90 days'` immediately puts that entire `>90d` cohort into `Stage 1` anonymization upon the first worker sweep.
  - Unless operations explicitly approves immediate Stage 1 anonymization after backup/WORM verification, the backfill formula must apply an approved cutover notice floor:
    ```sql
    LEAST(
        alt.retention_expires_at,
        GREATEST(
            al."timestamp" + INTERVAL '90 days',
            :cutover_floor_at::timestamptz
        )
    )
    ```
  - **Neither formula may be executed without explicit retention & cutover-floor policy approval.**

### 3.2 Read-Only Dry-Run & Cohort Stratification SQL

```sql
-- Execute strictly read-only as migration_owner (DIRECT_URL) or admin_service_login?
-- NOTE: admin_service_login holds SELECT on audit_logs and audit_log_telemetry;
-- migration_owner holds SELECT on both and is required for any future backfill write.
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
        WHERE alt.retention_expires_at IS NOT NULL
          AND al."timestamp" IS NOT NULL
          AND alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')
    ) AS differs_longer_than_90d_rows,
    COUNT(*) FILTER (
        WHERE alt.retention_expires_at IS NOT NULL
          AND al."timestamp" IS NOT NULL
          AND alt.retention_expires_at < (al."timestamp" + INTERVAL '90 days')
    ) AS differs_shorter_than_90d_rows,
    COUNT(*) FILTER (
        WHERE alt.is_anonymized = FALSE
          AND alt.retention_expires_at IS NOT NULL
          AND al."timestamp" IS NOT NULL
          AND alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')
    ) AS potentially_affected_backfill_rows,
    COUNT(*) FILTER (
        WHERE alt.is_anonymized = FALSE
          AND alt.retention_expires_at IS NOT NULL
          AND al."timestamp" IS NOT NULL
          AND alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')
          AND (al."timestamp" + INTERVAL '90 days') <= CURRENT_TIMESTAMP
    ) AS would_become_immediately_stage1_eligible_rows,
    COUNT(*) FILTER (
        WHERE (alt.is_anonymized = TRUE AND alt.anonymized_at IS NULL)
           OR (alt.retention_expires_at < al."timestamp")
           OR (alt.retention_expires_at > al."timestamp" + INTERVAL '365 days')
           OR (al."timestamp" > CURRENT_TIMESTAMP + INTERVAL '5 minutes')
    ) AS anomalous_rows
FROM public.audit_log_telemetry alt
JOIN public.audit_logs al ON al.id = alt.audit_log_id;
```

### 3.3 Exact Eligibility Rules, Null/Anomaly Handling, & Idempotence
- **Eligibility Predicate (Without Floor):**
  ```sql
  WHERE alt.is_anonymized = FALSE
    AND alt.retention_expires_at IS NOT NULL
    AND al."timestamp" IS NOT NULL
    AND alt.retention_expires_at >= al."timestamp"
    AND alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')
  ```
- **Why Explicit `NOT NULL` and `>= al."timestamp"` Guards Matter:**
  - In PostgreSQL, `LEAST(NULL, x)` returns `x` (silently filling nulls), while `NULL > x` returns `NULL` (skipping). Any `null_expiry_rows > 0` or `anomalous_rows > 0` in the dry-run query halts backfill execution for manual DBA audit before any row update.
- **Idempotence Proof:**
  - Setting `retention_expires_at = LEAST(alt.retention_expires_at, al."timestamp" + INTERVAL '90 days')` (where `> al."timestamp" + INTERVAL '90 days'`) ensures every updated row satisfies `retention_expires_at = al."timestamp" + INTERVAL '90 days'`, which fails `>` on any repeat execution (`0` rows touched on re-run).

### 3.4 Chunked Batch Execution, Timeouts & `migration_owner` Enforcement
- **`migration_owner` Execution Requirement:** Phase 7 (`000007`) permanently revoked `UPDATE(retention_expires_at)` from `audit_maintenance_role` (`42501`) and revoked `SELECT ON public.audit_logs`. Runtime pools (`app`, `auth`, `admin`) also hold zero `UPDATE ON audit_log_telemetry`. Therefore, the backfill **must execute strictly as non-superuser `migration_owner` via unpooled `DIRECT_URL`**.
- **Bounded Batch & Lock Strategy (Max 1,000 Rows/Tx):**
  ```sql
  SET LOCAL lock_timeout = '1000ms';
  SET LOCAL statement_timeout = '5000ms';

  WITH batch AS (
      SELECT
          alt.audit_log_id,
          LEAST(alt.retention_expires_at, al."timestamp" + INTERVAL '90 days') AS next_expires_at
      FROM public.audit_log_telemetry alt
      JOIN public.audit_logs al ON al.id = alt.audit_log_id
      WHERE alt.is_anonymized = FALSE
        AND alt.retention_expires_at IS NOT NULL
        AND al."timestamp" IS NOT NULL
        AND alt.retention_expires_at >= al."timestamp"
        AND alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')
      ORDER BY alt.audit_log_id ASC
      LIMIT 1000
      FOR UPDATE OF alt SKIP LOCKED
  )
  UPDATE public.audit_log_telemetry alt
  SET retention_expires_at = b.next_expires_at
  FROM batch b
  WHERE alt.audit_log_id = b.audit_log_id;
  ```
  - Loop in client script outside transaction with `50–100ms` inter-batch yield (`VACUUM` / `admin_service_login` write protection) and bounded retry on transient `55P03` (`lock_not_available`) or `40P01` (`deadlock_detected`) until updated row count = `0`.

### 3.5 Pre-Execution Backup & Rollback Requirements
1. **Mandatory Pre-Backfill Snapshot:** Before running any `UPDATE`, export `(audit_log_id, retention_expires_at)` for affected rows to an encrypted point-in-time staging snapshot / logical dump (`audit_log_telemetry_retention_backup_YYYYMMDD`) and verify full PostgreSQL PITR/snapshot availability.
2. **External WORM Verification:** Confirm any telemetry cohorts matching `would_become_immediately_stage1_eligible_rows` are already captured in WORM/cold archival backups if compliance requires offline copies prior to Stage 1 PII anonymization (`AMW-10`).
3. **Deterministic Rollback Procedure:** Should the retention adjustment need reversal before Stage 1 anonymization consumes those rows, `migration_owner` restores exact prior `retention_expires_at` values in `LIMIT 1000` batches joined against the exported pre-backfill `(audit_log_id, prior_retention_expires_at)` snapshot (`WHERE alt.is_anonymized = FALSE`).
