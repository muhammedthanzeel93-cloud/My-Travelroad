# Audit Maintenance Worker Architecture & Operations (`TASK 02-B3-D1` & `D2`)

- **Document Status:** Worker Foundation + Append-Only Run Ledger Implemented (**Maintenance Execution Disabled**)
- **Repository:** `muhammedthanzeel93-cloud/My-Travelroad`
- **Branch:** `feat/task-12-destination-verification`
- **Foundational Tasks Integrated:**
  - `TASK 02-B3-A` & `R1` ([Architecture & Security Design Audit](../audits/TASK-02-B3-A-audit-maintenance-worker-architecture-audit.md))
  - `TASK 02-B3-B` & `R1`–`R4` (`DATABASE_AUDIT_URL`, `connectAuditDatabase`, failed-client lifecycle guards)
  - `TASK 02-B3-C1` & `R1` (`public.audit_maintenance_runs`, `purge_eligible_audit_log_telemetry`, `DELETE` revocation)
  - `TASK 02-B3-C2` & `R1`–`R2` (`idx_telemetry_expiry_batch`, `idx_telemetry_anonymized_purge`, provenance-safe backfill readiness)
  - `TASK 02-B3-D1` & `R1` (worker foundation, timeout cancellation & late-completion cleanup)
  - `TASK 02-B3-D2` (append-only run lifecycle ledger & worker ledger integration)

---

> [!IMPORTANT]
> **Execution-Disabled Foundation Guarantee (`TASK 02-B3-D1`)**
> - **No Automatic Maintenance Loops:** Starting the worker does not start timers, cron loops, anonymization sweeps, retention backfills, or telemetry purges (`batchesProcessed = 0`).
> - **Fail-Closed Execution Gate:** `AUDIT_WORKER_EXECUTION_MODE` defaults to `"disabled"`, any non-disabled mode is rejected during configuration validation, and future operation boundaries (`runDryRun`, `runAnonymizationBatch`, `runPurgeBatch`, `runErasureBatch`, `runMaintenanceCycle`) throw `AuditWorkerExecutionDisabledError`.
> - **Purge Policy Untouched:** `public.audit_telemetry_purge_policy` stays fail-closed (`purge_enabled = FALSE, purge_grace_days = NULL`).

---

## 1. Standalone Worker Entry Point & Server Isolation

- **Module Layout:**
  - [`src/workers/audit-maintenance/worker.config.ts`](../../src/workers/audit-maintenance/worker.config.ts) — Strict fail-closed configuration validation & bounds
  - [`src/workers/audit-maintenance/worker.lifecycle.ts`](../../src/workers/audit-maintenance/worker.lifecycle.ts) — Startup/shutdown controller, privilege checks, signal handling, ledger operation tracking & shutdown drain, and foundation-only execution barriers
  - [`src/workers/audit-maintenance/run-ledger.ts`](../../src/workers/audit-maintenance/run-ledger.ts) — Append-only `started -> completed | failed` run ledger client wrapper & closed-schema validator
  - [`src/workers/audit-maintenance/worker.entry.ts`](../../src/workers/audit-maintenance/worker.entry.ts) — Dedicated CLI entry point (`npm run worker:audit`) guarded by `require.main === module`
  - [`src/workers/audit-maintenance/index.ts`](../../src/workers/audit-maintenance/index.ts) — Public exports
- **Process Separation:**
  - The Express HTTP server ([`src/server/index.ts`](../../src/server/index.ts), [`src/server/app.ts`](../../src/server/app.ts)) does **not** import, spawn, or health-couple the audit worker.
  - Setting `AUDIT_WORKER_ENABLED="true"` or `DATABASE_AUDIT_URL` in web API processes never launches background audit maintenance inside HTTP replicas.
- **No Undocumented Global Prisma Client:** The worker uses explicit dependency injection (`connectAuditFn`, `disconnectAuditFn`, `privilegeVerifier`) backed by `connectAuditDatabase()` and `disconnectAuditDatabase()` in [`src/lib/db.ts`](../../src/lib/db.ts), never exposing a module-level or `globalThis` `auditPrisma` singleton.

---

## 2. Configuration Validation & Bounded Parameters

`validateAuditWorkerConfig()` validates all environment settings before any database socket is opened:

| Variable | Requirement & Bounds | Default | Security / Policy Rule |
|---|---|---|---|
| `AUDIT_WORKER_ENABLED` | `'true'` or `'false'` | `false` | Fail-closed: worker refuses startup unless `'true'`. |
| `AUDIT_WORKER_EXECUTION_MODE` | `'disabled'` only in `D1` | `'disabled'` | Any active/unknown mode rejects fail-closed until `D2+`. |
| `DATABASE_AUDIT_URL` | Valid PostgreSQL URL matching `audit_maintenance_login` | *(none)* | **Mandatory**; zero fallback to `DATABASE_URL`, `DATABASE_AUTH_URL`, `DATABASE_ADMIN_URL`, or `DIRECT_URL`; enforces TLS, `connection_limit` `1..2`, timeouts, PgBouncer compatibility, and non-overlap with sibling URLs. |
| `AUDIT_WORKER_INSTANCE_ID` | `^[A-Za-z0-9._:-]{1,128}$` | `audit-worker-${pid}` | Safe non-empty operational instance ID. |
| `AUDIT_WORKER_BATCH_SIZE` | Integer `1..1000` | `500` | Upper bound matches DB function `purge_eligible_audit_log_telemetry(1..1000)`. |
| `AUDIT_WORKER_CONNECT_TIMEOUT_MS` | Integer `100..30000` ms | `5000` | Bounds `connectAuditDatabase()` startup wait. |
| `AUDIT_WORKER_STATEMENT_TIMEOUT_MS` | Integer `100..30000` ms | `5000` | Bounds DB privilege/catalog verification. |
| `AUDIT_WORKER_LOCK_TIMEOUT_MS` | Integer `50..10000` ms | `1000` | Bounded lock acquisition setting carried forward for `D2+`. |
| `AUDIT_WORKER_DB_DISCONNECT_TIMEOUT_MS` | Integer `100..30000` ms | `3000` | Bounds `disconnectAuditDatabase()` teardown. |
| `AUDIT_WORKER_SHUTDOWN_TIMEOUT_MS` | Integer `500..60000` ms (`>= dbDisconnectTimeoutMs`) | `10000` | Bounds graceful `SIGTERM`/`SIGINT` process exit. |
| `AUDIT_TELEMETRY_RETENTION_DAYS` | Integer `1..365` | `90` | Validated cleanly if supplied; **no purge grace policy invented** (`audit_telemetry_purge_policy` stays DB-governed). |

All errors and config summaries are scrubbed with `sanitizeUrlSecrets()` so URLs, passwords, and tokens never enter thrown messages or logs.

---

## 3. Database Identity & Privilege Verification

After `connectAuditDatabase()` verifies server-side `current_user === expectedAuditRole` (`audit_maintenance_login`), `current_user === session_user`, `rolsuper === false`, non-`migration_owner`, and distinct client instance guarantees, `verifyAuditWorkerPrivileges()` queries live PostgreSQL ACLs:
- `has_table_privilege(current_user, 'public.audit_log_telemetry', 'DELETE')` **must be `false`**
- `has_table_privilege(current_user, 'public.audit_logs', 'INSERT')` **must be `false`**
- `has_column_privilege(current_user, 'public.audit_log_telemetry', 'retention_expires_at', 'UPDATE')` **must be `false`**

If any boundary check fails or times out, startup disconnects `auditPrisma` immediately and throws `AuditWorkerPrivilegeError`.

---

## 4. Lifecycle Management & Failure Guarantees

- **Single-Flight Startup:** `isAuditWorkerRunning()` and `isAuditWorkerStarting()` reject duplicate sequential or concurrent `startAuditMaintenanceWorker()` attempts immediately without disturbing the active worker.
- **Connection Timeout Cancellation & Late-Completion Safety (`TASK 02-B3-D1-R1`):** When `AUDIT_WORKER_CONNECT_TIMEOUT_MS` expires while `connectAuditDatabase()` (either `$connect()` or identity verification) is pending, startup marks `cancelled = true`, invokes coalesced `disconnectAuditDatabase()` (`runStartupDisconnectOnce`) to trigger `inFlightAuditConnect` cancellation, prevents late resolution from registering `activeAuditClient`, intercepts any late mock connection cleanly, suppresses post-timeout unhandled rejections, and executes `$disconnect()` strictly at most once.
- **Partial-Startup Cancellation:** Calling `stopAuditMaintenanceWorker()` (or triggering `SIGTERM`/`SIGINT`/`AbortSignal`) while connection or privilege verification is pending cancels startup cleanly, coalesces with any active timeout cleanup, awaits bounded settlement, and emits zero unhandled promise rejections.
- **Original Error Preservation:** If DB cleanup (`disconnectAuditDatabase()`) fails or exceeds `dbDisconnectTimeoutMs` while rolling back a startup failure or connection timeout, the worker logs the sanitized cleanup error via fault-isolated logging and **rethrows the original primary startup/timeout error intact**, while allowing a fresh client to recover once underlying teardown settles.
- **Idempotent Bounded Shutdown:** Repeated or concurrent `worker.close()` calls coalesce onto a single shutdown promise, detach process handlers cleanly, disconnect PostgreSQL at most once within `dbDisconnectTimeoutMs`, and return `{ ok, exitCode, abortedPartialStartup, databaseClosed, errors }`.

---

## 5. Fault-Isolated Observability

All worker logs flow through shared `safeLifecycleLog()` ([`src/lib/lifecycle-log.ts`](../../src/lib/lifecycle-log.ts), inheriting `E4-R1-R1` protections):
- Throwing or revoked-Proxy logger implementations fall back safely to secret-scrubbed single-line JSON on `stderr` (`event: "audit_worker_logger_failure"`) without interrupting startup rollback or shutdown.
- Emitted lifecycle events: `worker.startup.initiated`, `worker.config.validated`, `worker.config.failed`, `worker.identity.verified`, `worker.startup.ready`, `worker.startup.cleanup_failed`, `worker.startup.failed`, `worker.shutdown.initiated`, `worker.shutdown.completed`, `worker.shutdown.failed`, `worker.shutdown.timeout`, `worker.fatal`, and `worker.execution.blocked`.

---

## 6. Deferred Functionality & Future Integration Boundaries (`TASK 02-B3-D2+`)

Intentionally **not implemented** in `TASK 02-B3-D1`:
1. Distributed Redis fencing lease & PgBouncer-safe `pg_try_advisory_xact_lock` + `FOR UPDATE SKIP LOCKED` locking.
2. Telemetry read-only dry-run stratification (`runDryRun()`).
3. Stage 1 bounded PII anonymization batches (`runAnonymizationBatch()`).
4. Stage 2 `purge_eligible_audit_log_telemetry(INTEGER)` calls (`runPurgeBatch()`) and purge grace policy configuration.
5. Explicit GDPR right-to-erasure batch handlers (`runErasureBatch()`).
6. Recursive poison-batch bisection, DLQ recording, and Stage 1/Stage 2 batch counters on `complete_audit_maintenance_run`.
7. Cron/daemon scheduling loops (`runMaintenanceCycle()`).

---

## 5. Run Ledger Architecture & Lifecycle Guarantees (`TASK 02-B3-D2`)

- **Database Migration:** `20261207000010_phase10_audit_maintenance_run_lifecycle` extends `public.audit_maintenance_runs` (without weakening `trg_audit_maintenance_runs_immutable` or changing `audit_logs` denials) with `run_id UUID NOT NULL`, nullable `completed_at`, partial unique indexes (`uq_audit_maint_runs_one_started`, `uq_audit_maint_runs_one_terminal`), CHECK constraints (`ck_audit_maint_runs_status`, `ck_audit_maint_runs_worker_id_safe`, `ck_audit_maint_runs_lifecycle_timestamps`, `ck_audit_maint_runs_error_code_safe`), and `BEFORE INSERT` trigger `trg_enforce_audit_maintenance_run_lifecycle`.
- **SECURITY DEFINER Privilege Boundary:** Three `migration_owner`-owned `SECURITY DEFINER` functions (`SET search_path = pg_catalog, public`) handle run persistence:
  - `public.start_audit_maintenance_run(event_type, worker_instance_id, operational_metadata, run_id)`
  - `public.complete_audit_maintenance_run(run_id, batches_processed, rows_scanned, rows_anonymized, rows_purged, poison_rows_skipped, watermark_audit_log_id, operational_metadata)`
  - `public.fail_audit_maintenance_run(run_id, error_code, ...)`
  `EXECUTE` is revoked from `PUBLIC`, `app_user_login`, `auth_service_login`, `admin_service_login`, and direct trigger function invocation is denied (`42501`); only `audit_maintenance_role` (`audit_maintenance_login`) holds `EXECUTE` on the three lifecycle functions.
- **Input Validation & Fail-Closed Guarantees:**
  - `run-ledger.ts` enforces exact lowercase `event_type` allowlists, exact 1-to-1 closed metadata validation matching DB `public.is_valid_audit_maintenance_metadata(jsonb)` (rejecting unknown, nested, oversized, or credential-bearing keys without silently stripping fields), and explicit rejection of arbitrary actor/role attribution fields.
  - `worker.recordLedgerOperation()` uses strictly the dedicated `auditPrisma` client, allows only `audit.maintenance_heartbeat` while `executionMode === "disabled"`, rejects anonymization/purge/erasure/cycle operations with `AuditWorkerExecutionDisabledError`, and drains active ledger operations cleanly on `close()`.
  - `classifyAuditWorkerErrorCode()` maps operational failures into strictly bounded `^[A-Z0-9_.:-]{1,64}$` codes (never persisting raw connection strings, credentials, or PII), and `executeLedgerRecordedOperation()` preserves primary operational errors intact if terminal `fail_audit_maintenance_run` persistence also fails.
- **Operational Limitations:** Scheduled maintenance sweeps remain disabled (`AUDIT_WORKER_EXECUTION_MODE="disabled"`); historical `000007`/`000008` single-row summary inserts (`succeeded`/`partial_failure`/`skipped_locked`) remain supported only when 0 prior lifecycle rows share `run_id`.
