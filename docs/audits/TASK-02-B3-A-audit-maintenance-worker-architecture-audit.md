# TASK 02-B3-A — Audit Maintenance Worker Architecture & Security Design Audit

- **Document Status:** Architecture & Security Design Audit (Read-Only Assessment & Red-Team Remediated — Worker Not Implemented)
- **Repository:** `muhammedthanzeel93-cloud/My-Travelroad`
- **Branch:** `feat/task-12-destination-verification`
- **Baseline Commit (`TASK 02-B3-A`):** `c704a0f2f25894e8a5adc0abfb72716cdd4e626e` *(inspecting commit `bac6c5060eaaa2451252e78a3ccf182dd3f7fc7c`)*
- **Revision Scope:** `TASK 02-B3-A-R1` — Independent Red-Team Findings Remediation (`F1`, `F2`, `F3`)
- **Audit Roles:** Senior Backend Architect, Database Security Engineer, Independent QA Auditor

---

> [!IMPORTANT]
> **Fact vs. Recommendation Separation Convention**
> - **Verified Fact:** Directly observed in inspected repository source code, Prisma schemas, committed SQL migrations, or SQL/CI test suites.
> - **Design Assumption:** Explicitly stated operational constraint inferred where runtime infrastructure or SLAs are not yet codified.
> - **Architecture Recommendation:** Proposed design or remediation for future implementation tasks (`TASK 02-B3-B+`), not yet implemented in code or database migrations.

---

## 1. Executive Summary

**Production-Readiness Verdict:** **NOT READY FOR PRODUCTION AUTONOMOUS AUDIT RETENTION** *(Update/delete immutability and non-audit domain table isolation are **Strong / Verified**, but a **Critical** `audit_logs` write-boundary flaw grants `audit_maintenance_role` unrestricted `INSERT ON public.audit_logs`, and runtime worker wiring, legacy retention backfill, purge indexing, and GDPR erasure execution remain **Missing**)*.

### Summary Posture
My Travelroad's PostgreSQL schema and role hierarchy implement a **Two-Table Immutable Audit Architecture** (`audit_logs` + `audit_log_telemetry` joined via `v_domain_audit_logs`), a statement trigger (`trg_audit_logs_immutable`) blocking `UPDATE`/`DELETE` mutations, and an isolated maintenance identity (`audit_maintenance_login` inheriting `audit_maintenance_role`) tested on PostgreSQL 16 in CI.

However, red-team verification (`TASK 02-B3-A-R1`) and architectural inspection identify critical security and runtime gaps before worker rollout:
- **Unrestricted `INSERT ON audit_logs` Privilege (`AMW-11` / Finding F1 — Critical):** `audit_maintenance_role` holds direct `INSERT ON public.audit_logs`, enabling a compromised worker to inject permanently immutable (`trg_audit_logs_immutable` blocks subsequent `UPDATE`/`DELETE`) forged events attributed to root account `...0001` (`actor_role = 'super_admin'`) or harvested human admin UUIDs (`destination.publish`).
- **Missing Runtime Wiring:** No `DATABASE_AUDIT_URL` environment variable, `auditPrisma` client, or telemetry anonymization/purge worker exists yet.
- **Retention Policy Drift & Legacy Data Backfill Gap (`AMW-02` / Finding F2):** Architecture docs specify **90-day** truncation whereas `DestinationService.recordAuditLog()` persists `retention_expires_at` at `+365` days. Updating the code default only governs **future inserts**, leaving historical telemetry pinned at `+365` days unless safely backfilled via `migration_owner`.
- **PostgreSQL Foreign-Key Clarification (`AMW-04` / Finding F3):** PostgreSQL RI triggers validate `fk_audit_actor REFERENCES accounts(id)` internally without requiring caller `SELECT ON accounts`; denying `SELECT ON accounts` to `audit_maintenance_role` (`42501`) is sound and must remain strictly enforced.
- **Operational Prerequisites:** Secondary Stage 2 purge indexes, keyset batching, PgBouncer-safe transaction locking, poison-batch quarantine, and `E4-R1-R1` fault-isolated logging/shutdown must be implemented across staged tasks `TASK 02-B3-B` through `TASK 02-B3-E`.

### Severity Overview

| Severity | Count | Finding IDs | Summary Theme |
|---|---|---|---|
| **Critical** | **1** | `AMW-11` *(F1)* | Unrestricted `INSERT ON public.audit_logs` granted to `audit_maintenance_role` permits permanent ledger fabrication & `actor_role = 'super_admin'` provenance spoofing despite append-only `UPDATE`/`DELETE` triggers. |
| **High** | **3** | `AMW-01`, `AMW-02` *(F2)*, `AMW-03` | Missing `DATABASE_AUDIT_URL`/worker runtime; 90-day vs. 365-day retention conflict plus un-backfilled legacy persisted `retention_expires_at` rows; incomplete PII anonymization scope & unvalidated ingress `::inet` cast crash. |
| **Medium** | **4** | `AMW-05`, `AMW-06`, `AMW-07`, `AMW-08` | Missing Stage 2 purge / keyset batch indexes on `audit_log_telemetry`; unbatched lock/bloat & unbounded `audit_logs` growth; PgBouncer advisory-lock & pool-budget isolation risks; disconnected GDPR account erasure workflow. |
| **Low** | **3** | `AMW-04` *(F3)*, `AMW-09`, `AMW-10` | Bootstrap dependency on seeded root UUID `...0001` (with PostgreSQL FK validation verified clean without `SELECT ON accounts`); `audit.types.ts` taxonomy & `Unsupported("inet")` schema drift; undefined dead-letter / external WORM cold-archival contract. |

---

## 2. Existing Implementation Analysis

### Verified Artifacts & File Inventory

| Component | Verified File & Lines | Current State (Verified Facts) |
|---|---|---|
| **Prisma Data Model** | [`prisma/schema.prisma`](../../prisma/schema.prisma#L30-L35,L347-L381) | Defines `AuditLog` (`audit_logs`) and `AuditLogTelemetry` (`audit_log_telemetry`, `ipAddress Unsupported("inet")?`). Datasource configures only `DATABASE_URL` and `DIRECT_URL`; no `DATABASE_AUDIT_URL`. |
| **Root System Identity** | [`20261114000001_phase1_core_foundation/migration.sql`](../../prisma/migrations/20261114000001_phase1_core_foundation/migration.sql#L36-L217) | Idempotently inserts root system account UUID `00000000-0000-4000-8000-000000000001` (`email='system-internal@mytravelroad.local'`, `type='system'`, `role='super_admin'`, `status='active'`) protected by `trg_protect_system_account` / `trg_guard_system_account`. |
| **Audit Tables, Triggers & View** | [`20261114000003_phase3_verification_audit/migration.sql`](../../prisma/migrations/20261114000003_phase3_verification_audit/migration.sql#L132-L276) | Creates `audit_logs`, `trg_prevent_audit_log_mutation()` + `trg_audit_logs_immutable`, `audit_log_telemetry`, partial indexes `idx_telemetry_expiry` & `idx_telemetry_actor_email`, and view `v_domain_audit_logs`. |
| **Role Privacy Hardening** | [`20261201000004_phase4_role_privacy_hardening/migration.sql`](../../prisma/migrations/20261201000004_phase4_role_privacy_hardening/migration.sql#L46-L198) | Revokes `PUBLIC` access from `audit_logs`, `audit_log_telemetry`, `v_domain_audit_logs`. Restricts `admin_service_role` to `SELECT, INSERT` (removes accidental Phase 3 `UPDATE` on `audit_log_telemetry`). Grants `audit_maintenance_role` `SELECT, INSERT ON audit_logs`, `SELECT, UPDATE, DELETE ON audit_log_telemetry`, and `SELECT ON v_domain_audit_logs`. |
| **Role / `LOGIN` Split** | [`20261201000005_phase5_role_login_separation/migration.sql`](../../prisma/migrations/20261201000005_phase5_role_login_separation/migration.sql#L361-L597) | Splits `audit_maintenance_role` (`NOLOGIN`, `NOINHERIT`) and `audit_maintenance_login` (`LOGIN`, `INHERIT`), revokes direct table grants on `*_login`, denies `CREATE ON SCHEMA public`, and asserts `42501` boundaries at migration time. |
| **Object Ownership** | [`20261202000006_phase6_migration_ownership_hardening/migration.sql`](../../prisma/migrations/20261202000006_phase6_migration_ownership_hardening/migration.sql#L77-L392) | Transfers ownership of `audit_logs`, `audit_log_telemetry`, `v_domain_audit_logs`, and `trg_prevent_audit_log_mutation()` strictly to non-superuser `migration_owner`. |
| **Audit Write Path** | [`src/server/destinations/destination.service.ts`](../../src/server/destinations/destination.service.ts#L48-L137,L267,L989,L1221,L1274,L1314,L1377) | Private method `DestinationService.recordAuditLog(tx, params)` is the **sole runtime audit writer** in the codebase. Writes `audit_logs` via Prisma (`tx.auditLog.create`) + `audit_log_telemetry` via raw SQL (`tx.$executeRaw`) inside `$transaction`. |
| **Request Metadata Source** | [`src/server/destinations/admin-destination.routes.ts`](../../src/server/destinations/admin-destination.routes.ts#L77-L82) | `getAuditContext(req)` passes `{ ipAddress: req.ip || req.socket?.remoteAddress, userAgent: req.headers["user-agent"] }` to all 6 audited admin operations. |
| **Pool Budget & URL Policy** | [`src/config/postgres-url.ts`](../../src/config/postgres-url.ts#L110-L139,L960-L1052) | Defines `CANONICAL_CONNECTION_IDENTITIES` (`DATABASE_URL`, `DATABASE_AUTH_URL`, `DATABASE_ADMIN_URL`, `DIRECT_URL` — omits `DATABASE_AUDIT_URL`), classifies `audit_maintenance_login` in `RUNTIME_LOGIN_ROLES`, and includes `auditMaintenanceConnections` reserve in `calculateDeploymentPoolBudget()`. |
| **Env Validation & Logger** | [`src/config/env.ts`](../../src/config/env.ts#L173-L207), [`src/config/logger.ts`](../../src/config/logger.ts#L36-L43,L65-L159) | `envSchema` omits `DATABASE_AUDIT_URL`; `logger.ts` already includes `auditUrl`, `*.auditUrl`, `databaseAuditUrl`, `*.databaseAuditUrl` in Pino `redact.paths` and provides non-throwing `sanitizeUrlSecrets()`, `extractSafeErrorMessage()`, and `sanitizeErrorForLog()`. |
| **DB Lifecycle & Server Bootstrap** | [`src/lib/db.ts`](../../src/lib/db.ts#L61-L190,L371-L420), [`src/server/index.ts`](../../src/server/index.ts#L208-L558) | Manages `appPrisma`, `authPrisma`, `adminPrisma` (no `auditPrisma`), plus `safeLifecycleLog()` non-recursive stderr fallback and bounded cleanup/drain helpers (`E4-R1-R1`). |
| **Redis Client & Locks** | [`src/server/redis/redis.client.ts`](../../src/server/redis/redis.client.ts#L22-L177), [`src/server/redis/session.store.ts`](../../src/server/redis/session.store.ts#L44-L78) | Supports Standalone, Sentinel, Cluster, TLS, `keyPrefix`, bounded `quit()`/`disconnect()`, and atomic Lua scripts, but currently has no worker lock helpers. |
| **Domain Types & Seed** | [`src/types/domain/audit.types.ts`](../../src/types/domain/audit.types.ts#L12-L92), [`prisma/seed.ts`](../../prisma/seed.ts#L8-L65) | `AdminAction` union lacks read/opening-hours/maintenance actions; `seed.ts` asserts invariants on root system UUID `00000000-0000-4000-8000-000000000001`. |
| **SQL Role & CI Tests** | [`tests/sql/roles/role_audit_maintenance.sql`](../../tests/sql/roles/role_audit_maintenance.sql), [`tests/sql/verification_tests.sql`](../../tests/sql/verification_tests.sql#L239-L285), [`.github/workflows/database-integration.yml`](../../.github/workflows/database-integration.yml#L207,L312) | Verifies live `audit_maintenance_login` grants/denials (`42501`) inside transaction-rolled-back SQL scripts in CI using `TEST_AUDIT_DATABASE_URL`, with **no** application-level TypeScript/Vitest integration tests yet. |

---

## 3. Current Audit-Log Data Flow

### Current Synchronous Request-Scoped Flow & Maintenance Dead-End

```mermaid
sequenceDiagram
    autonumber
    participant Client as Admin / Curator HTTP Client
    participant Router as admin-destination.routes.ts
    participant AuthMW as authenticate middleware (authPrisma)
    participant Service as DestinationService (adminPrisma)
    participant DB_Ledger as public.audit_logs (admin_service_login)
    participant DB_Tele as public.audit_log_telemetry
    participant Worker as Audit Maintenance Worker [MISSING]

    Client->>Router: POST/GET/PATCH/PUT /api/v1/admin/destinations/*
    Router->>AuthMW: Verify JWT & active account (auth_service_login)
    Router->>Service: Call destination method + getAuditContext(req)
    Note over Service: Inside single Prisma $transaction (admin_service_login)
    Service->>DB_Ledger: 1. INSERT INTO audit_logs (UUID, actor_account_id, actor_role, action, entity_type, entity_id)
    Service->>DB_Tele: 2. INSERT INTO audit_log_telemetry (email, ip::inet, user_agent, JSONB snapshots, expires=now+365d)
    alt Any audit insert error (e.g., invalid ::inet cast or DB fault)
        Service-->>Client: Rollback transaction -> 500 AUDIT_LOG_FAILURE (Fail-Closed)
    else Audit + domain mutation commit
        Service-->>Client: 200/201 Success
    end
    Note over DB_Tele,Worker: MISSING RUNTIME LINK: Retention expires -> PII remains indefinitely un-anonymized and un-purged
```

### Detailed Write, Read, and Lifecycle Trace (Verified Facts)

1. **Ingress & Authentication Boundary:**
   - Administrative endpoints in [`admin-destination.routes.ts`](../../src/server/destinations/admin-destination.routes.ts#L85-L250) authenticate via `createAuthenticateMiddleware(authDbClient)` (`auth_service_login`) and authorize roles (`contributor`, `curator`, `super_admin`) via `requireRole()`.
   - Public routes ([`destination.routes.ts`](../../src/server/destinations/destination.routes.ts)) and authentication services ([`login.service.ts`](../../src/server/services/login.service.ts), [`registration.service.ts`](../../src/server/services/registration.service.ts), [`session.service.ts`](../../src/server/services/session.service.ts)) emit structured Pino HTTP/app logs only; they do **not** write to `audit_logs` or `audit_log_telemetry`.
2. **Authoritative Application Write Paths (All 6 Inside `DestinationService`):**
   - `createDestinationDraft()` → `destination.create` (`newState`: id, slug, title, primaryCategoryId, publicationStatus).
   - `getAdminDestinationById()` → `destination.privileged_location_read` (`newState`: destinationId, slug, isRestricted; exact coordinates intentionally omitted).
   - `updateDestination()` → `destination.update` (`previousState` / `newState`: title, shortDescription, featuredRank, primaryCategoryId).
   - `publishDestination()` → `destination.publish` (`previousState` / `newState`: publicationStatus, publishedAt).
   - `archiveDestination()` → `destination.archive` (`previousState` / `newState`: publicationStatus).
   - `upsertOpeningHours()` → `destination.opening_hours_update` (`newState`: type, entryFeePolicy).
3. **Fail-Closed Transactional Invariant:**
   - Every audited call runs inside `this.prisma.$transaction(...)`; any error caught by `recordAuditLog()` logs sanitized metadata (`AUDIT_LOG_PERSISTENCE_FAILED`) and throws `AppError(500, ErrorCode.AUDIT_LOG_FAILURE)`, rolling back domain mutations and suppressing unmasked coordinates on privileged reads.
4. **Current Read Paths:**
   - **Zero** application routes or services currently query `audit_logs`, `audit_log_telemetry`, or `v_domain_audit_logs`. Only SQL verification tests (`role_audit_maintenance.sql`, `verification_tests.sql`) query `v_domain_audit_logs` and `audit_log_telemetry`.

---

## 4. Security & Privilege Assessment

### Current Database Identity Separation Matrix (Verified Facts)

| Database `LOGIN` Identity | Inherited Role (`NOLOGIN`) | `audit_logs` | `audit_log_telemetry` | `v_domain_audit_logs` | Core Domain Tables (`accounts`, `credentials`, `destinations`, `destination_locations`) |
|---|---|---|---|---|---|
| **`app_user_login`** | `app_user` | **DENIED (`ALL` revoked)** | **DENIED (`ALL` revoked)** | **DENIED (`ALL` revoked)** | `SELECT` public destination tables + `v_public_destination_locations`; `saved_destinations` / `tourist_profiles` CRUD; no `accounts` or `credentials`. |
| **`auth_service_login`** | `auth_service_role` | **DENIED** | **DENIED** | **DENIED** | Scoped auth read/write on `accounts`, `account_security_credentials`, `tourist_profiles` only. |
| **`admin_service_login`** | `admin_service_role` | **`SELECT, INSERT` only** (`UPDATE`/`DELETE` blocked by grant + trigger) | **`SELECT, INSERT` only** (`UPDATE`/`DELETE` explicitly denied) | **`SELECT`** | Full CRUD on destination/verification/location tables; `SELECT` + `(role,status,updated_at)` `UPDATE` on `accounts`; denied `account_security_credentials`. |
| **`audit_maintenance_login`** | `audit_maintenance_role` | **`SELECT, INSERT` (`F1` Critical Gap)** — `UPDATE`/`DELETE` denied by grant + trigger, but unconstrained `INSERT` permits ledger forgery (future `REVOKE INSERT` in `TASK 02-B3-C`) | **`SELECT, UPDATE, DELETE` only** (`INSERT` intentionally denied `42501`) | **`SELECT`** | **DENIED (`42501`) on ALL non-audit tables** (`accounts`, `account_security_credentials`, `destinations`, `destination_locations`, etc.) and all DDL; PostgreSQL RI triggers still enforce `fk_audit_actor` without caller `SELECT ON accounts` (`F3`). |
| **`migration_owner`** | None (`NOINHERIT`, `rolsuper=false`) | Owner (DDL & schema changes via `DIRECT_URL` only) | Owner (DDL & schema changes via `DIRECT_URL` only) | Owner | Owner of all 15 application tables, 2 views, 4 functions, 6 triggers; barred from runtime URLs in `postgres-url.ts`. |

### Tamper Resistance & Security Boundary Evaluation
- **Update/Delete Immutability vs. Fraudulent Insertion Exposure (`F1` Critical Gap):** Under all 4 runtime `LOGIN` identities, `audit_logs` blocks retroactive `UPDATE` and `DELETE` via SQL grants and `trg_audit_logs_immutable` (`BEFORE UPDATE OR DELETE`, raising `FATAL`). However, **`trg_audit_logs_immutable` imposes zero `BEFORE INSERT` restrictions**. Because `audit_maintenance_login` inherits both `SELECT` and unconstrained `INSERT ON public.audit_logs` (`000004:L193`, `000005:L418`), a compromised worker or leaked `DATABASE_AUDIT_URL` credential can harvest valid admin `actor_account_id` UUIDs and entity IDs, then inject permanently immutable fabricated events (either as root UUID `...0001` with `actor_role = 'super_admin'` or spoofing human admins executing `destination.publish`) that normal administrators cannot subsequently remove.
- **Owner/Superuser Boundary Limitation (Documented in `database-architecture.md` & verified):** In PostgreSQL, the relation owner (`migration_owner`) and provider superusers (`postgres`, `rdsadmin`) can bypass triggers (`ALTER TABLE ... DISABLE TRIGGER`). Thus database immutability must be reinforced at infrastructure level with strict `DIRECT_URL` isolation, named bastion access, `pgaudit`, and streaming immutable engine/ledger logs externally (WORM/SIEM).
- **Telemetry Integrity Trade-Off (`admin_service_login` vs. `audit_maintenance_login`):** Because `audit_maintenance_login` holds `UPDATE, DELETE ON audit_log_telemetry`, a compromised audit worker could prematurely anonymize or delete forensic telemetry (`actor_email`, `ip_address`, JSONB snapshots) **without** altering `audit_logs`. Conversely, because `audit_maintenance_login` holds **zero `INSERT` on `audit_log_telemetry`**, it cannot fabricate raw client telemetry headers (`ip_address`, `user_agent`)—though its current `INSERT ON audit_logs` grant undermines top-level ledger provenance until revoked (`AMW-11`).

### PII, Credentials, Tokens & Retention Compliance Assessment
1. **Stored PII Columns in `audit_log_telemetry`:**
   - `actor_email` (`VARCHAR(255)`): Explicit personal identifier (`PII`).
   - `ip_address` (`INET`): Explicit network identifier (`PII` under GDPR/India DPDP).
   - `user_agent` (`TEXT`): Fingerprinting / client metadata capable of identifying individuals when correlated (`database-architecture.md:856` explicitly requires nullifying `user_agent` alongside `ip_address`).
   - `previous_state_snapshot` / `new_state_snapshot` (`JSONB`) & `context_notes` (`TEXT`): Currently low-PII for Destination operations, **high PII/credential exposure risk** once future Account Administration / Moderation actions (`audit.types.ts:30-38`) serialize account records, appeal notes, or emails.
2. **Retention Drift (`90` days vs. `365` days) & Persisted Legacy Deadlines (`F2`):**
   - Architecture specification mandates 90-day operational telemetry truncation; current code persists `retention_expires_at = NOW() + 365 days` into PostgreSQL at write time (`destination.service.ts:72`), holding PII `4x` longer than documented. Updating the application default governs **only new rows**—pre-existing rows retain persisted `+365d` expiries until recalculated by a safe `migration_owner` backfill (`AMW-02`).
3. **Ingestion Fragility:**
   - `recordAuditLog()` inserts `reqContext.userAgent` raw without size cap or control-character stripping, and casts `sanitizedIp::inet` without prior syntax verification.

---

## 5. Threat Model (STRIDE)

| ID | Category | Threat Scenario | Existing Mitigation | Residual Gap / Target Control Needed |
|---|---|---|---|---|
| **T-01** | **Spoofing / Privilege Escalation** | Attacker runs worker with `admin_service_login` or `migration_owner` / `postgres` credentials, exposing `accounts` credentials/coordinates or disabling `trg_audit_logs_immutable`. | Phase 5 SQL split denies `accounts`/`destination_locations` to `audit_maintenance_login`; `postgres-url.ts` rejects `migration_owner` & superusers for app runtime URLs. | Add dedicated `DATABASE_AUDIT_URL` strict validator asserting exact `audit_maintenance_login` server identity (`verifyConnectedRuntimeRoleIdentity`), rejecting `admin_service_login`/`app_user_login`/`auth_service_login`/`migration_owner`/superusers fail-closed. |
| **T-02** | **Tampering / Ledger Fabrication & Provenance Spoofing (`Critical` — F1)** | Compromised worker uses `audit_maintenance_role`'s unconstrained `INSERT ON public.audit_logs` to fabricate immutable events under root UUID `...0001` (`actor_role = 'super_admin'`) or harvested human admin UUIDs (`destination.publish`); `trg_audit_logs_immutable` locks forged records permanently. | `UPDATE`/`DELETE ON audit_logs` and `INSERT ON audit_log_telemetry` are blocked (`42501`), **but `INSERT ON audit_logs` is currently permitted**. | **Revoke `INSERT ON public.audit_logs`** (and evaluate revoking `SELECT`) from `audit_maintenance_role` in `TASK 02-B3-C`; move worker provenance to dedicated append-only `public.audit_maintenance_runs` (Option A — recommended) or strictly allowlisted `SECURITY DEFINER` function (Option B), plus external WORM streaming. |
| **T-03** | **Race Condition / Split-Brain Execution** | Two Kubernetes replicas or overlapping cron invocations execute retention sweeps simultaneously, racing telemetry rows, deadlocking (`40P01`), or writing duplicate sweep execution records. | None implemented (worker does not exist). | Dual concurrency barrier: distributed Redis fencing lease + PostgreSQL bounded batch selection using `FOR UPDATE SKIP LOCKED` inside transaction-scoped lock (`pg_try_advisory_xact_lock`). |
| **T-04** | **Denial of Service (Ingress Cast Crash)** | Malformed client/proxy IP reaches `DestinationService.recordAuditLog()` (`sanitizedIp::inet`) and fails admin requests with `500 AUDIT_LOG_FAILURE` due to PostgreSQL `22P02` syntax error. | `TRUST_PROXY` defaults `false`, mitigating client spoofing; `req.ip` fallback exists. | Validate `net.isIP(trimmedIp)` before `::inet` cast; normalize/redact invalid values cleanly into safe telemetry note rather than crashing valid admin mutations. |
| **T-05** | **Denial of Service (Lock Contention & Bloat)** | Worker runs an unbatched `UPDATE audit_log_telemetry ... WHERE retention_expires_at < NOW()`, locking pages against concurrent `admin_service_login` inserts and causing autovacuum spikes. | None implemented. | Strictly bounded keyset/CTID/`SKIP LOCKED` micro-batches (`LIMIT 500–1000`), per-batch `SET LOCAL statement_timeout` & `lock_timeout`, inter-batch yield sleep, and partial purge index. |
| **T-06** | **Information Disclosure (Log / Fallback Secrets)** | Worker exception logs or PostgreSQL errors leak `DATABASE_AUDIT_URL`, `REDIS_URL`, `actor_email`, or `ip_address` in logs or stderr fallback. | `logger.ts` (`sanitizeUrlSecrets`, `sanitizeErrorForLog`, Pino `redact`) + `E4-R1-R1` fallback isolation already exist. | Reuse `E4-R1-R1` logger/fallback isolation in worker; **never** log row-level `actor_email`, `ip_address`, `user_agent`, or JSONB snapshots in worker logs/DLQ—log only UUIDs (`auditLogId`), counts, and SQLSTATEs. |
| **T-07** | **Compliance Violation (GDPR Erasure Latency)** | Account erased via tombstone pattern in `accounts` keeps `actor_email` and `ip_address` in `audit_log_telemetry` until expiry (up to 365 days). | `idx_telemetry_actor_email` partial index exists in schema; `audit_logs` FK `ON DELETE RESTRICT` prevents accidental orphan delete. | Add explicit GDPR erasure scrub job triggered synchronously via queue/outbox or bounded tombstone reconciler targeting `actor_email` / `audit_logs.actor_account_id` before TTL expiration. |
| **T-08** | **Compliance / Operational Hazard (Legacy 365d→90d Migration — F2)** | Changing app default to `90` days leaves pre-existing rows pinned to `+365d` in DB; conversely, a naive backfill/delete risks lock storms or premature deletion before backup/cutover review. | `anonymized_at` tracks Stage 1 timing independently of creation timestamp. | Execute bounded `migration_owner` backfill using `LEAST(alt.retention_expires_at, al."timestamp" + INTERVAL '90 days')` after dry-run counts & backup verification, strictly preserving Stage 2 `anonymized_at` grace window (`AMW-02`). |

---

## 6. Audit Findings (Classified by Severity)

### Critical Severity Findings

#### `AMW-11` — Core Audit Ledger Integrity: Unrestricted `INSERT ON audit_logs` & `super_admin` Forgery Exposure *(Finding F1)*
- **Severity:** **Critical**
- **Verified Evidence:**
  - [`20261114000003/migration.sql`](../../prisma/migrations/20261114000003_phase3_verification_audit/migration.sql#L133-L168) defines `actor_role VARCHAR(32) NOT NULL`, `action VARCHAR(80) NOT NULL`, and attaches `trg_audit_logs_immutable` exclusively `BEFORE UPDATE OR DELETE` — imposing **zero `BEFORE INSERT` constraints**.
  - [`20261201000004/migration.sql`](../../prisma/migrations/20261201000004_phase4_role_privacy_hardening/migration.sql#L188-L198) and [`20261201000005/migration.sql`](../../prisma/migrations/20261201000005_phase5_role_login_separation/migration.sql#L414-L420) grant **`SELECT, INSERT ON public.audit_logs TO audit_maintenance_role`** (inherited by `audit_maintenance_login`).
  - [`tests/sql/roles/role_audit_maintenance.sql`](../../tests/sql/roles/role_audit_maintenance.sql#L17-L19,L69-L73) and [`tests/sql/verification_tests.sql`](../../tests/sql/verification_tests.sql#L259-L260) demonstrate `audit_maintenance_login` directly executing `INSERT INTO public.audit_logs` with `actor_account_id = '00000000-0000-4000-8000-000000000001'` and `actor_role = 'super_admin'`.
- **Security Impact & Abuse Mechanics:**
  1. **Arbitrary Event Fabrication:** Because PostgreSQL SQL grants apply at table level (`INSERT ON public.audit_logs`) with no role-to-action or role-to-actor binding, a compromised worker or exposed `DATABASE_AUDIT_URL` can fabricate any domain or administrative event (`destination.publish`, `destination.archive`, `account.role_change`, or synthetic security events). Combined with its `SELECT ON public.audit_logs` / `v_domain_audit_logs` grant, an attacker can harvest valid human administrator UUIDs (`actor_account_id`) and real destination `entity_id` values to forge plausible attribution.
  2. **Why Append-Only Protection Compounds Damage Instead of Stopping Fraud:** `trg_audit_logs_immutable` enforces `BEFORE UPDATE OR DELETE`, not `BEFORE INSERT`. Append-only immutability therefore locks forged `INSERT` records permanently into the authoritative compliance ledger—preventing normal runtime and admin roles from deleting or correcting falsified forensic history once committed.
  3. **Why Automated Maintenance Must Be Distinguishable From Human Admin Actions:** Incident response, compliance audits, and SIEM anomaly rules track `actor_role = 'super_admin'` and `audit_logs` write events as authoritative human/admin governance actions. Emitting worker maintenance records with `actor_role = 'super_admin'` blurs human admin accountability with scheduled background jobs and lets malicious entries hide inside automated sweep noise.
- **Architectural Trade-Off — Separate Ledger vs. Scoped `SECURITY DEFINER` Procedure:**
  - **Option A (Primary Recommendation — Separate Append-Only Maintenance Execution Ledger `public.audit_maintenance_runs`):**
    - Revoke `INSERT` (and evaluate revoking `SELECT`, since telemetry `UPDATE`/`DELETE` needs zero `audit_logs` reads) on `public.audit_logs` from `audit_maintenance_role`.
    - Create `public.audit_maintenance_runs` protected by its own `BEFORE UPDATE OR DELETE` immutability trigger (`migration_owner`), granting `SELECT, INSERT ON audit_maintenance_runs` to `audit_maintenance_role` and `SELECT` to `admin_service_role`.
    - *Why Safer:* Enforces hard SQL boundary (`42501`) barring compromised worker credentials from writing a single row to `audit_logs`, eliminates runtime coupling to seeded root UUID `...0001`, introduces zero `SECURITY DEFINER` escalation paths, and eliminates `audit_logs` log-flooding DoS risk.
  - **Option B (Evaluated Alternative — Narrowly Scoped `migration_owner` `SECURITY DEFINER` Procedure):**
    - Revoke direct `INSERT ON public.audit_logs`, grant `EXECUTE` exclusively on a `migration_owner`-owned `SECURITY DEFINER` function (`SET search_path = pg_catalog, public`) that hardcodes `actor_account_id := '00000000-0000-4000-8000-000000000001'`, enforces dedicated `actor_role := 'audit_maintenance_worker'` (forbidding `'super_admin'`), and validates a strict `action` allowlist (`audit.telemetry_anonymize_batch`, `audit.telemetry_purge_batch`, `audit.erasure_anonymize`).
    - *Why Secondary:* Preserves single-table ledger queries if strictly required by external consumers, but increases privilege-escalation audit surface (`SECURITY DEFINER` body/owner context) and permits ledger volume flooding into `audit_logs` upon worker compromise.
- **Recommended Action & Required Negative SQL Controls (Future `TASK 02-B3-C`):** Adopt **Option A (`public.audit_maintenance_runs`)**, revoke `INSERT ON public.audit_logs` from `audit_maintenance_role`, and add mandatory negative SQL integration assertions proving `audit_maintenance_login` raises `42501` when attempting direct `INSERT INTO public.audit_logs` (with root UUID + `actor_role = 'super_admin'` or spoofed human curator UUIDs).

---

### High Severity Findings

#### `AMW-01` — Unwired `DATABASE_AUDIT_URL` Client & Absent Maintenance Worker Runtime
- **Severity:** High
- **Verified Evidence:**
  - `CANONICAL_CONNECTION_IDENTITIES` in [`src/config/postgres-url.ts`](../../src/config/postgres-url.ts#L110-L115) defines `DATABASE_URL`, `DATABASE_AUTH_URL`, `DATABASE_ADMIN_URL`, and `DIRECT_URL`, omitting `DATABASE_AUDIT_URL`.
  - [`src/config/env.ts`](../../src/config/env.ts#L179-L207) and [`prisma/schema.prisma`](../../prisma/schema.prisma#L30-L35) define no `DATABASE_AUDIT_URL`.
  - [`src/lib/db.ts`](../../src/lib/db.ts#L174-L190) defines `RuntimeRolePoolKey = "app" | "auth" | "admin"` and exports no `auditPrisma` or `connectAuditDatabase()`.
  - `src/` ([`src/server/index.ts`](../../src/server/index.ts)) contains zero retention, anonymization, or purge worker code, while [`.github/workflows/database-integration.yml`](../../.github/workflows/database-integration.yml#L207,L312) tests only SQL role permissions via [`role_audit_maintenance.sql`](../../tests/sql/roles/role_audit_maintenance.sql).
- **Impact:** Expired PII telemetry accumulates indefinitely in `audit_log_telemetry`, violating retention limits and forcing operators toward manual DBA scripts or unsafe shared credentials.
- **Risk:** Regulatory non-compliance (GDPR / DPDP data-minimization failure) and operational pressure to grant `audit_log_telemetry UPDATE/DELETE` to higher-privilege roles.
- **Recommended Action:** Introduce strict `DATABASE_AUDIT_URL` validation (mapping exclusively to `audit_maintenance_login`, reusing existing `postgres-url.ts` TLS/pool/timeout bounds), an isolated worker connection helper (`connectAuditWorkerDatabase()`), and a standalone Audit Maintenance Worker implementation in phased follow-up tasks.

#### `AMW-02` — Retention Policy Conflict (90 Days vs. 365 Days) & Legacy Persisted Expiry Backfill Gap *(Expanded for Finding F2)*
- **Severity:** High
- **Verified Evidence:**
  - [`docs/architecture/database-architecture.md`](../../docs/architecture/database-architecture.md#L811,L856) explicitly mandates **90-day** telemetry truncation (`"90-day telemetry truncation... When operational telemetry expires after 90 days"`).
  - [`src/server/destinations/destination.service.ts`](../../src/server/destinations/destination.service.ts#L72) hardcodes `new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)` (`1-year retention`), persisting that computed `TIMESTAMPTZ` into `audit_log_telemetry.retention_expires_at` at write time.
- **Impact:**
  1. Every existing audit telemetry record retains `actor_email`, `ip_address`, `user_agent`, and state snapshots 275 days longer than specified by platform privacy architecture.
  2. **Why Changing App Default Alone Is Insufficient (`F2`):** Updating `DestinationService.recordAuditLog()` to `90` days applies **strictly to newly inserted rows**. All pre-existing historical rows persist immutable-in-practice `retention_expires_at` values at `timestamp + 365 days` and will evade anonymization for up to ~275 extra days unless explicitly migrated.
- **Risk:** Ongoing privacy policy non-compliance on pre-existing records—or, conversely, accidental lock exhaustion or premature data loss if a poorly ordered manual backfill runs concurrently with live deletion.
- **Recommended Action (Two-Part Application + Migration Strategy):**
  1. **Application Alignment (`TASK 02-B3-B`):** Replace the hardcoded `365`-day constant with configurable `AUDIT_TELEMETRY_RETENTION_DAYS` (default `90`) plus separate `AUDIT_TELEMETRY_PURGE_GRACE_DAYS`, deploying this change **before or atomically with** the backfill so zero new `+365d` rows leak behind the cursor.
  2. **Safe Legacy Backfill Strategy (`TASK 02-B3-C` via `migration_owner` / `DIRECT_URL`):**
     - Join `audit_log_telemetry alt` against immutable authoritative `public.audit_logs al ON al.id = alt.audit_log_id` (`al."timestamp"` is the canonical event creation timestamp).
     - Recalculate deterministically using **shrink-only bounds**:
       ```sql
       retention_expires_at = LEAST(
         alt.retention_expires_at,
         al."timestamp" + INTERVAL '90 days'
       )
       ```
       (`GREATEST(..., cutover_effective_at + INTERVAL '<notice_days> days')` if operations mandates an explicit transition notice buffer before anonymizing aged legacy rows). Using `LEAST(...)` guarantees shorter/erasure-targeted expirations are **never extended**.
     - **Anti-Premature-Deletion Guarantee:** Require (a) pre-flight read-only dry-run cohort `COUNT(*)` checks across `<90d`, `90d..180d`, `>180d`, (b) WORM/cold backup verification covering `>90d` historical records, and (c) strict two-stage gating where Stage 2 physical `DELETE` triggers solely on `is_anonymized = TRUE AND anonymized_at IS NOT NULL AND anonymized_at <= NOW() - AUDIT_TELEMETRY_PURGE_GRACE_DAYS`. Because legacy rows carry `anonymized_at IS NULL`, shortening `retention_expires_at` to `90d` schedules **Stage 1 PII anonymization only** (stamping `anonymized_at = NOW()`) and **never** deletes telemetry shells prematurely.
     - Execute in idempotent chunked micro-batches (`LIMIT 1000` where `is_anonymized = FALSE AND retention_expires_at > al."timestamp" + INTERVAL '90 days'`, bounded `lock_timeout`/`statement_timeout`) under `migration_owner`.

#### `AMW-03` — Incomplete Anonymization Field Scope & Unvalidated `reqContext` Metadata Ingestion
- **Severity:** High
- **Verified Evidence:**
  - [`tests/sql/roles/role_audit_maintenance.sql`](../../tests/sql/roles/role_audit_maintenance.sql#L48-L53) anonymizes only `actor_email = NULL` and `ip_address = NULL`, leaving `user_agent`, `context_notes`, `previous_state_snapshot`, and `new_state_snapshot` untouched — contradicting [`database-architecture.md`](../../docs/architecture/database-architecture.md#L856), which requires `user_agent` (and privacy-sensitive snapshots) to evaluate to `NULL`/scrubbed state after expiration.
  - [`DestinationService.recordAuditLog()`](../../src/server/destinations/destination.service.ts#L74-L98) passes `reqContext.userAgent` raw without truncation or control-char stripping and executes `${sanitizedIp}::inet` without prior IP syntax validation (`net.isIP()`), directly inside a fail-closed transaction.
- **Impact:** (a) Expired telemetry retains browser-fingerprinting `user_agent` and potential future PII in `context_notes` / JSONB snapshots; (b) if an upstream proxy or header anomaly sets a non-INET `req.ip` string (e.g., `10.0.0.1:443` or zone-suffixed IPv6), PostgreSQL rejects `::inet` with `22P02` and triggers `500 AUDIT_LOG_FAILURE` on valid admin mutations.
- **Risk:** Residual PII retention violating erasure obligations, plus functional DoS on admin destination operations.
- **Recommended Action:** Anonymize `actor_email = NULL`, `ip_address = NULL`, `user_agent = NULL`, and redact `context_notes` + PII/secret JSONB fields (`email`, `phone`, `token`, `ipAddress`, `userAgent`) during Stage 1 anonymization; harden `recordAuditLog()` with `net.isIP()` validation + bounded UTF-8 control-char sanitization on `userAgent` before persistence.

---

### Medium Severity Findings

#### `AMW-05` — Missing Stage 2 Purge & Deterministic Batch Keyset Indexes on `audit_log_telemetry`
- **Severity:** Medium
- **Verified Evidence:**
  - [`20261114000003/migration.sql`](../../prisma/migrations/20261114000003_phase3_verification_audit/migration.sql#L181-L182) creates ONLY:
    - `idx_telemetry_expiry ON audit_log_telemetry (retention_expires_at) WHERE is_anonymized = FALSE`
    - `idx_telemetry_actor_email ON audit_log_telemetry (actor_email) WHERE actor_email IS NOT NULL`
- **Impact:** Once records become `is_anonymized = TRUE` (`Stage 1`), `idx_telemetry_expiry` drops them from the partial index. Stage 2 queries deleting/archiving aged anonymized shells (`WHERE is_anonymized = TRUE AND anonymized_at <= $cutoff`) force full sequential scans on `audit_log_telemetry`. Furthermore, `idx_telemetry_expiry` lacks `audit_log_id` tie-breaking if keyset pagination is used over ties in `retention_expires_at`.
- **Risk:** Elevated I/O, buffer-cache eviction, and degraded admin write latency as `audit_log_telemetry` scales.
- **Recommended Action:** Schedule a future `migration_owner` migration adding `(retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE` (or replacing `idx_telemetry_expiry`) and a partial purge index `idx_telemetry_anonymized_purge ON audit_log_telemetry (anonymized_at, audit_log_id) WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL`.

#### `AMW-06` — Unbatched Sweep Contention Risks & Unbounded Long-Term Growth of Immutable `audit_logs`
- **Severity:** Medium
- **Verified Evidence:**
  - [`trg_audit_logs_immutable`](../../prisma/migrations/20261114000003_phase3_verification_audit/migration.sql#L159-L162) blocks every `DELETE` and `UPDATE` on `audit_logs` unconditionally, and `audit_logs` is a single unpartitioned heap table.
  - No batching policy or transaction duration cap exists yet.
- **Impact:** (a) Large unbatched retention deletes/updates in `audit_log_telemetry` cause heavy WAL generation, dead-tuple bloat, and lock contention against live `DestinationService.recordAuditLog()` transactions; (b) `audit_logs` grows forever without cold-tier archival or partition detachment strategy (especially once high-frequency `auth.*` events begin writing to `audit_logs`).
- **Risk:** Database bloat, rising `SELECT`/`INSERT` tail latency on `audit_logs`, and eventual storage exhaustion over multi-year operation.
- **Recommended Action:** Enforce strict `LIMIT`-bounded micro-batches (`<= 500–1000` rows/tx) with explicit `statement_timeout` and `lock_timeout` in worker design, avoid sweeping sweep-metadata ledger rows on zero-op empty ticks (write sweep audit entries only when rows mutated or periodic heartbeat checkpoint), and plan annual/monthly declarative range partitioning + cold WORM archival of `audit_logs` in Stage 3+ roadmap.

#### `AMW-07` — Concurrency Lock Compatibility Under PgBouncer Transaction Pooling & Pool Budget Isolation
- **Severity:** Medium
- **Verified Evidence:**
  - [`src/config/postgres-url.ts`](../../src/config/postgres-url.ts#L180-L188,L960-L1052) documents PgBouncer `transaction`/`statement` pooling modes (`pgbouncer=true`, port `6543`) alongside a separate `auditMaintenanceConnections` reserve in `calculateDeploymentPoolBudget()`, explicitly documenting that `DB_MAX_POOL_CONNECTIONS` bounds a **single HTTP instance** only.
  - [`checkDatabaseHealth()`](../../src/lib/db.ts#L569-L586) / [`createHealthRouter()`](../../src/server/routes/health.routes.ts#L55-L100) govern HTTP traffic readiness across `app`/`auth`/`admin` pools.
- **Impact:** Session-level PostgreSQL advisory locks (`pg_try_advisory_lock`) break silently or leak across backend servers if run over transaction-pooled PgBouncer (`6543`); coupling worker health into HTTP `/health/ready` would take down public web discovery replicas whenever maintenance credentials rotate or telemetry sweeps pause.
- **Risk:** Split-brain concurrent workers corrupting metrics/duplicate sweeps under PgBouncer, or unnecessary HTTP API downtime.
- **Recommended Action:** Size `DATABASE_AUDIT_URL` strictly to `connection_limit=1..2` (subtracted from cluster capacity via `auditMaintenanceConnections`), use Redis distributed fencing lease + **transaction-scoped** PostgreSQL lock (`pg_try_advisory_xact_lock` or row `FOR UPDATE SKIP LOCKED` which never relies on cross-transaction session state), and expose worker health strictly out-of-band from Express HTTP `/health/ready`.

#### `AMW-08` — Disconnected GDPR Right-to-Erasure Workflow vs. `audit_log_telemetry`
- **Severity:** Medium
- **Verified Evidence:**
  - Schema creates `idx_telemetry_actor_email ON audit_log_telemetry (actor_email) WHERE actor_email IS NOT NULL` ([`000003/migration.sql:182`](../../prisma/migrations/20261114000003_phase3_verification_audit/migration.sql#L182)) specifically anticipating actor-email anonymization lookups.
  - Docs describe Tombstone Account Anonymization (`database-architecture.md:1912-1914`), yet no application erasure service, outbox trigger/table, or Redis job triggers `audit_maintenance_login` to anonymize telemetry rows ahead of TTL expiry, nor does `audit_maintenance_login` hold `SELECT ON accounts` to detect tombstoned accounts independently.
- **Impact:** Deleted/erased user accounts retain historical `actor_email` and `ip_address` in `audit_log_telemetry` until natural expiration (90–365 days).
- **Risk:** SLA miss on GDPR/DPDP erasure requests (~30-day statutory window) when entries have longer retention windows.
- **Recommended Action:** Design an explicit erasure interface (Redis stream/work queue item carrying `{ requestId, targetEmailHash/accountId }` or dedicated minimal erasure-request table writable by `auth_service_role`/`admin_service_role` and consumable by `audit_maintenance_role`, preserving `accounts` non-readability). *(Explicit assumption noted: `audit_logs.actor_account_id` remains anonymized via tombstone in `accounts` while `audit_log_telemetry` scrubs matching PII.)*

---

### Low Severity Findings

#### `AMW-04` — Bootstrap Root-Account Coupling & Actor-Provenance Technical Correction *(Corrected & Reclassified — Finding F3)*
- **Severity:** **Low** *(Downgraded from **High**; serious `INSERT` / `actor_role = 'super_admin'` forgery risks separated into **Critical `AMW-11`**)*
- **Verified Evidence:**
  - [`audit_logs`](../../prisma/migrations/20261114000003_phase3_verification_audit/migration.sql#L133-L144) enforces `actor_account_id UUID NOT NULL` with `CONSTRAINT fk_audit_actor REFERENCES accounts(id) ON DELETE RESTRICT`.
  - [`20261114000001_phase1_core_foundation/migration.sql`](../../prisma/migrations/20261114000001_phase1_core_foundation/migration.sql#L36-L217) idempotently seeds root system account `00000000-0000-4000-8000-000000000001` (`system-internal@mytravelroad.local`, `type = 'system'`, `role = 'super_admin'`).
  - [`tests/sql/roles/role_audit_maintenance.sql`](../../tests/sql/roles/role_audit_maintenance.sql#L69-L73,L93) proves inside the **same live PostgreSQL 16 session** that `audit_maintenance_login` executes `INSERT INTO public.audit_logs` referencing `'00000000-0000-4000-8000-000000000001'` without foreign-key error while `SELECT 1 FROM public.accounts LIMIT 1` immediately fails with **`42501` (`insufficient_privilege`)**.
- **PostgreSQL Engine Distinction (Retracting Baseline Technical Error):**
  - The baseline `TASK 02-B3-A` finding erroneously claimed that lacking `SELECT ON public.accounts` prevented verification or created runtime foreign-key friction.
  - **PostgreSQL Internals:** Declarative `FOREIGN KEY` constraints (`fk_audit_actor`) are validated inside PostgreSQL by internal engine C referential-integrity triggers (`RI_FKey_check_ins`) running with table/engine privilege context, **completely independent of the caller's SQL `SELECT` ACL on `accounts`**. Lacking `SELECT ON accounts` does **not** weaken FK enforcement, impede valid `INSERT`s, or require `SELECT` grants on `accounts`.
- **Separated Provenance & Remaining Operational Impact:**
  - **Privilege Boundary (`MUST STAY DENIED`):** `SELECT ON public.accounts` must **never** be granted to `audit_maintenance_role`.
  - **Actor-Provenance Concern (`actor_role = 'super_admin'`):** The genuine security/forensic hazard—using `INSERT ON audit_logs` with `actor_role = 'super_admin'` or spoofed human UUIDs—belongs under **`AMW-11` (`Critical`)** and is eliminated cleanly when worker sweep logs move to `public.audit_maintenance_runs` (`Option A`).
  - **Residual Scope (`Low`):** Remaining operational coupling solely reflects whether a target design (if fallback Option B `SECURITY DEFINER` were ever chosen over Option A) relies on Phase 1's idempotently seeded root UUID `...0001` existing in empty scratch environments. Under recommended **Option A (`public.audit_maintenance_runs`)**, even that bootstrap dependency disappears entirely.
- **Recommended Action:** Preserve **zero `accounts` access (`42501`)** on `audit_maintenance_role`, track `actor_role = 'super_admin'` elimination and `INSERT ON audit_logs` revocation under **`AMW-11` (`Critical`)**, and adopt **`public.audit_maintenance_runs`** (`Option A`) so routine maintenance has zero runtime FK reliance on `accounts`.

#### `AMW-09` — TypeScript Domain Contract & Prisma Client Schema Drift
- **Severity:** Low
- **Verified Evidence:**
  - [`src/types/domain/audit.types.ts`](../../src/types/domain/audit.types.ts#L12-L38) defines `AdminAction` without `"destination.privileged_location_read"`, `"destination.opening_hours_update"`, or worker maintenance actions (`"audit.telemetry_anonymize_batch"`).
  - [`prisma/schema.prisma`](../../prisma/schema.prisma#L369) models `ipAddress` as `Unsupported("inet")?`, preventing typed Prisma mutations that construct/project telemetry rows without raw SQL (`$executeRaw` / `$queryRaw`).
- **Impact:** Future worker or admin viewer code using `AdminAction` faces type mismatches or resorts to string casts and duplicated raw SQL fragments.
- **Risk:** Maintainability friction and risk of unparameterized SQL regressions if new raw queries omit strict Prisma parameterization.
- **Recommended Action:** Update `audit.types.ts` cleanly alongside worker/viewer implementation and encapsulate all raw `$queryRaw` / `$executeRaw` telemetry batch SQL inside a dedicated parameterized repository module (`AuditTelemetryRepository`) reusing safe SQL patterns.

#### `AMW-10` — Unspecified External Archival / Dead-Letter Contract Prior to Telemetry Purge
- **Severity:** Low
- **Verified Evidence:**
  - `audit_log_telemetry` holds forensic state diffs (`previous_state_snapshot`, `new_state_snapshot`) with **no** `archived_at` column or external export checkpoint, while `role_audit_maintenance.sql:60-61` demonstrates immediate `DELETE FROM audit_log_telemetry` following anonymization.
- **Impact:** Deleting telemetry rows immediately eliminates change diffs even if compliance policy requires preserving anonymized structural diffs (`previous_state_snapshot` / `new_state_snapshot`) longer than PII (`actor_email` / `ip_address`).
- **Risk:** Premature destruction of forensic state-change history vs. unnecessary DB growth.
- **Recommended Action:** Distinguish **Stage 1 (PII Anonymization at `retention_expires_at`, e.g., 90 days)** — clearing `actor_email`, `ip_address`, `user_agent`, and `context_notes` while keeping sanitized state snapshots until a configurable **Stage 2 Purge Window** (e.g., `anonymized_at + 275 days` or post-WORM export confirmation) — explicitly verified before destructive `DELETE`.

---

## 7. Proposed Audit Maintenance Worker Architecture

### High-Level Topology & Isolation Model

```mermaid
flowchart LR
    subgraph "Web / API Replicas (app / auth / admin pools)"
        API["Express API Server"] -->|"adminPrisma (INSERT only)"| T_LEDGER[("audit_logs (Domain Immutable — Worker INSERT Revoked)")]
        API -->|"adminPrisma (INSERT only)"| T_TELE[("audit_log_telemetry")]
    end

    subgraph "Dedicated Worker Runtime (Out-of-Band Process / CronJob)"
        W["Audit Maintenance Worker (src/workers/audit-maintenance)"]
        W -->|"1. Validate Env + Config"| ENV["Strict Audit Startup Guard (no app/auth/admin/direct URLs)"]
        W -->|"2. Acquire Lease (TTL + fencing token)"| REDIS[("Redis Lock Key (Cluster/Sentinel Safe)")]
        W -->|"3. auditPrisma (connection_limit=1..2, pg_try_advisory_xact_lock + SKIP LOCKED)"| T_TELE
        W -->|"4. Append Sweep Run Record (only when >=1 row processed — Option A)"| T_RUNS[("audit_maintenance_runs (Append-Only Ledger)")]
        W -->|"5. E4-R1-R1 Safe Logging / Scrubbed Stderr Fallback"| LOGS["Pino Sanitized Logs / Metrics / DLQ"]
    end
```

### Design Specifications (Areas C & D)

1. **Worker Responsibilities & Strict Boundaries:**
   - **Included:**
     - **Stage 1 — Expired Telemetry PII Anonymization:** Select batches where `is_anonymized = FALSE AND retention_expires_at <= NOW()`; set `actor_email = NULL`, `ip_address = NULL`, `user_agent = NULL`, `context_notes = NULL`, `is_anonymized = TRUE`, `anonymized_at = NOW()`, and scrub configured PII keys from `previous_state_snapshot` / `new_state_snapshot` (preserving structural diff audit metadata where non-PII).
     - **Stage 2 — Post-Grace Anonymized Telemetry Purge (Optional / Flag-Gated):** Once `is_anonymized = TRUE AND anonymized_at <= NOW() - purgeGraceInterval` (and archival prerequisite met if enabled), delete expired extension shells from `audit_log_telemetry` without touching `audit_logs`.
     - **Explicit GDPR Erasure Anonymization:** Consume bounded erasure targets (when wired) to scrub matching `audit_log_telemetry` rows immediately ahead of natural TTL expiration.
     - **Sweep Provenance Recording (`F1` Remediated Target — Option A Primary):** Insert bounded execution summaries into dedicated append-only **`public.audit_maintenance_runs`** (`run_id`, `worker_instance_id`, `run_type`, `rows_affected`, `status`, `watermark_audit_log_id`), **strictly only when work was performed** (preventing empty-poll log bloat). *(If single-table `audit_logs` reporting is strictly mandated by external compliance tools, Option B routes inserts strictly through a `migration_owner`-owned `SECURITY DEFINER` procedure hardcoding `actor_account_id = '...0001'`, `actor_role = 'audit_maintenance_worker'`, and an explicit `audit.telemetry_*` action allowlist — never direct `INSERT ON audit_logs` or `actor_role = 'super_admin'`.)*
   - **Explicitly Excluded:** Zero HTTP request serving, **zero direct `INSERT` / `UPDATE` / `DELETE` on `audit_logs`** (following `TASK 02-B3-C` revocation), zero reads of `accounts` / `credentials` / `destinations` (`SELECT ON accounts` remains strictly denied), zero DDL execution, and zero fallback onto module singletons (`src/lib/db.ts` `prisma` / `authPrisma` / `adminPrisma`).

2. **Dedicated Identity & Connection Pool Configuration:**
   - **Environment Variable:** `DATABASE_AUDIT_URL` (strictly optional for web API nodes; **mandatory** when booting the Audit Worker process).
   - **Startup Validation Guard (fail-closed before starting loops):**
     - Reuses `postgres-url.ts` validation pipeline: rejects missing `DATABASE_AUDIT_URL`, rejects superusers (`postgres`, `rdsadmin`, etc.), rejects `migration_owner`, rejects `app_user_login` / `auth_service_login` / `admin_service_login`, and requires canonical `audit_maintenance_login` (with optional `DB_USERNAME_PREFIX` / `DB_POOLER_TENANT_ID` matching production policy).
     - Enforces remote non-local host + strict TLS (`sslmode=verify-full` / `require`) when `NODE_ENV === "production"`, matching existing production security standards.
     - **Strict Pool Bounds:** Recommends `connection_limit=1` (hard ceiling `2`), `connect_timeout=5..10s`, `pool_timeout=10s`, `socket_timeout=30s`.
     - Explicitly excluded from `DB_MAX_POOL_CONNECTIONS` (which bounds a single HTTP replica) and accounted inside `auditMaintenanceConnections` reserve in [`calculateDeploymentPoolBudget()`](../../src/config/postgres-url.ts#L964-L1025) (`total <= databaseMaxConnections`).
     - Executes live server identity check (`verifyConnectedRuntimeRoleIdentity` extended for `"audit"` asserting `current_user === session_user === expectedAuditLogin && rolsuper === false`) at worker startup before acquiring any lock.

3. **Scheduling & Execution Strategy:**
   - **Recommended Production Scheduling:** Execute as an idempotent **Kubernetes `CronJob`** (`concurrencyPolicy: Forbid`, e.g., every 15 minutes during off-peak/continuous micro-sweeps with `--run-once` flag) OR a single supervised long-lived worker process executing time-boxed `runSweepCycle()` ticks with jitter (`AUDIT_SWEEP_INTERVAL_MS`, default 15m) + max batches per run (`AUDIT_MAX_BATCHES_PER_RUN`, e.g., 20 × 500 rows = 10,000 rows max per cycle).
   - Supporting `--once` (run single bounded pass, drain, disconnect DB/Redis cleanly, exit `0`/`1`) keeps serverless/cron deployments trivial, while daemon mode reuses the same `executeSweepCycle()` controller with graceful `SIGTERM`/`SIGINT` handling.

4. **Concurrency Control & Distributed Locking:**
   - **Why Two Layers?** Single-layer PostgreSQL session advisory locks (`pg_try_advisory_lock`) are unsafe under PgBouncer transaction pooling (`6543`), whereas Redis alone cannot serialize a stray manual run if Redis restarts or is temporarily partitioned.
   - **Layer 1 (Optional/Recommended Fast-Fail Coordination — Redis Lease):**
     - Acquire `${REDIS_KEY_PREFIX}worker:audit_maintenance:lease` (`SET key token PX leaseMs NX`) with atomic Lua renew/release scripts checking ownership `token` (preventing expired instance A from deleting instance B's lease).
     - If Redis is configured and lock is held, worker skips cleanly (`skippedLocked = true`, exit `0`).
   - **Layer 2 (Database Authoritative Serialization — PgBouncer Transaction-Safe):**
     - Each micro-batch runs inside its own short `$transaction` with:
       - `SET LOCAL statement_timeout = '5000ms'` and `SET LOCAL lock_timeout = '1000ms'`.
       - `SELECT pg_try_advisory_xact_lock(hashtext('mytravelroad_audit_maintenance_sweep'))` (transaction-scoped lock — **100% compatible** with both direct PostgreSQL and transaction-mode PgBouncer because it releases deterministically on commit/rollback!).
       - Batch selection via CTE + **`ORDER BY retention_expires_at ASC, audit_log_id ASC LIMIT $batchSize FOR UPDATE OF alt SKIP LOCKED`** — ensuring even if a concurrent transaction touches a specific telemetry row, healthy rows progress without blocking or deadlocking!

5. **Database Traffic Isolation & Long-Running Transaction Avoidance:**
   - Strict micro-batch size (`default: 500`, max `1000`).
   - Explicit inter-batch yield (`50–100ms` delay) allowing PostgreSQL autovacuum and checkpoint I/O breathing room so live `admin_service_login` inserts (`recordAuditLog`) never experience lock queues or I/O starvation.
   - Zero full-table `UPDATE`/`DELETE` queries permitted.

6. **Idempotent Processing & Batch Provenance:**
   - Stage 1 predicate explicitly filters `WHERE is_anonymized = FALSE AND retention_expires_at <= $sweepCutoff` — re-running over already-anonymized rows selects zero rows (`0` updates, no duplicate work).
   - Stage 2 predicate filters `WHERE is_anonymized = TRUE AND anonymized_at <= $purgeCutoff` — deleting is inherently idempotent.
   - Execution summary record written into `public.audit_maintenance_runs` (`Option A` — or via guarded `SECURITY DEFINER` procedure if `Option B` is selected) inside the **same micro-batch transaction** as the mutated telemetry rows (recording counts and watermark `auditLogId` only, with zero `actor_email`/`ip_address`): if the batch rolls back, no false run record commits; if it commits, run log and telemetry updates commit atomically.

---

## 8. Database Permission Requirements

### Verification Against Existing Phase 4–6 Grants & Required Hardening (`F1`, `F2`, `F3`)

While no access to core domain tables (`accounts`, `credentials`, `destinations`) is needed, **`audit_maintenance_role`'s current `INSERT ON public.audit_logs` grant (`000005:L418`) violates least privilege (`AMW-11` / Finding F1)** and **must be revoked** in `TASK 02-B3-C`:

| Relation / Privilege | Current Grant on `audit_maintenance_login` (via `audit_maintenance_role`) | Required by Worker Target (`TASK 02-B3-C+`) | Justification & Security Boundary |
|---|---|---|---|
| `audit_logs` (`INSERT`) | **YES** (Verified `000005:L418` — **Excessive / Critical F1**) | **NO — REVOKE IN `TASK 02-B3-C`** | Eliminates worker ability to forge domain/admin events or spoof `actor_role = 'super_admin'`. Direct inserts must raise `42501`. |
| `audit_logs` (`SELECT`) | **YES** (Verified `000005:L418`) | **NO / Evaluate Revoking** | Telemetry Stage 1/Stage 2 scans (`is_anonymized`, `retention_expires_at`, `anonymized_at`) need zero `audit_logs` reads; optional legacy backfill runs strictly as `migration_owner`. Revoking minimizes metadata/admin-UUID harvesting. |
| `audit_logs` (`UPDATE`, `DELETE`) | **NO** (`42501` + `trg_audit_logs_immutable`) | **NO — MUST STAY DENIED** | Immutability guarantees legal domain history cannot be altered even upon worker compromise. |
| **`audit_maintenance_runs` (`SELECT`, `INSERT`)** *[Option A Target]* | **NOT YET CREATED** | **YES (Primary Design — `TASK 02-B3-C`)** | Dedicated append-only sweep execution ledger (`UPDATE`/`DELETE` blocked by grant + trigger); `admin_service_role` gets `SELECT` only. Zero path into `audit_logs`. |
| `log_audit_maintenance_event(...)` (`EXECUTE`) *[Option B Alt]* | **NOT PRESENT** | **Conditional Alt Only** | If unified `audit_logs` reporting is strictly mandated, replace direct `INSERT ON audit_logs` with `migration_owner` `SECURITY DEFINER` function (`SET search_path = pg_catalog, public`, `actor_role = 'audit_maintenance_worker'`, strict `action` allowlist). |
| `audit_log_telemetry` (`SELECT`, `UPDATE`, `DELETE`) | **YES** (Verified `000005:L419`) | **YES (Privacy-Column Narrowing Recommended)** | Selects expired batch IDs, nulls PII columns on anonymization, deletes post-grace purged rows. Narrowing `UPDATE` prevents forwarding `retention_expires_at` (`F2` legacy backfill executes strictly as `migration_owner`). |
| `audit_log_telemetry` (`INSERT`) | **NO** (`42501` verified) | **NO — MUST STAY DENIED** | Worker must never fabricate raw audit telemetry events. |
| `v_domain_audit_logs` (`SELECT`) | **YES** (Verified `000005:L420`) | **Optional / Evaluate Revoking** | Helpful in integration test verification; telemetry anonymization/purge needs zero access to view rows. |
| `accounts`, `account_security_credentials`, `destinations`, `destination_locations` | **NO** (`42501` verified) | **NO — MUST STAY DENIED (`F3`)** | Total blast-radius containment. PostgreSQL RI triggers enforce `fk_audit_actor` natively without `SELECT ON accounts` (`F3`). |
| Schema `public` `CREATE` / DDL | **NO** (`42501` verified) | **NO — MUST STAY DENIED** | All future schema/index/ledger/backfill migrations (`audit_maintenance_runs`, purge indexes, F2 retention backfill) **must** deploy solely via `migration_owner` (`DIRECT_URL`). |
| `pg_try_advisory_xact_lock` / `hashtext` | Default `PUBLIC` execution in `pg_catalog` | **YES** | Built-in lock function needs zero elevated privileges and releases safely at transaction end. |

> [!NOTE]
> **Column-Level Tightening & Legacy Retention Backfill Isolation (`F2`):** Currently `audit_maintenance_role` holds table-wide `UPDATE` on `audit_log_telemetry`. In `TASK 02-B3-C`, narrowing `UPDATE` explicitly to privacy columns (`actor_email`, `ip_address`, `user_agent`, `previous_state_snapshot`, `new_state_snapshot`, `context_notes`, `is_anonymized`, `anonymized_at`, excluding `retention_expires_at` from routine daemon updates—or gating erasure strictly via safe flags) prevents a compromised worker from extending PII retention, while the one-time 365d→90d legacy `retention_expires_at` backfill runs under `migration_owner` (`DIRECT_URL`).

---

## 9. Failure Recovery, Retry, Dead-Letter & Observability Design

### Retry, Backoff & Failure Containment

```mermaid
flowchart TD
    B["Start Micro-Batch (max 500 rows)"] --> EX["Execute TX: SKIP LOCKED + Anonymize/Purge + audit_maintenance_runs"]
    EX -->|"Success"| CHECK{"Batch == limit?"}
    EX -->|"Transient SQL / Redis Error (40P01, 55P03, ECONNRESET)"| RB["Auto-Rollback TX cleanly"]
    RB --> RETRY{"Attempt < maxRetries (3)?"}
    RETRY -->|"Yes"| BACKOFF["Exponential Backoff + Full Jitter (100ms, 400ms, 1600ms)"] --> EX
    RETRY -->|"No / Persistent Batch Data Error (e.g. corrupt JSONB)"| SPLIT{"Batch size > 1?"}
    SPLIT -->|"Yes"| BISECT["Bisect batch (N -> N/2) to isolate poison row cleanly"] --> EX
    SPLIT -->|"No (Single Poison auditLogId)"| DLQ["Record quarantined UUID + SQLSTATE (zero PII) & skip to continue cycle"]
    CHECK -->|"Yes & within cycle budget"| YIELD["Yield 50ms & loop"] --> B
    CHECK -->|"No (Queue Drained)"| DONE["Clean cycle exit & disconnect"]
    DLQ --> DONE
```

1. **Error Classification & Bounded Retry Policy:**
   - **Retryable Transient Errors:** PostgreSQL deadlock (`40P01`), lock timeout (`55P03`), connection reset/pool timeout (`P1001`, `P1008`, `ECONNRESET`, `ETIMEDOUT`), transient Redis network timeout. Retry max `3` attempts with bounded exponential backoff + full jitter (`min(capMs, baseMs * 2^attempt) * random()`), aborted early on shutdown signal!
   - **Non-Retryable Fatal Configuration / Auth Errors:** Missing/invalid `DATABASE_AUDIT_URL`, invalid role identity (`verifyConnectedRuntimeRoleIdentity`), permission denied (`42501`), or FK/missing prerequisite (`23503`, only applicable if Option B `SECURITY DEFINER` fallback referencing `...0001` is ever chosen). Fail fast immediately (`exit 1`) without retry storms.
2. **Poison-Batch Isolation & Dead-Letter Handling:**
   - If a batch fails with a row-specific data/constraint error (e.g., corrupted JSONB payload or malformed constraint) after rollback, recursive batch bisection (`N -> N/2`) isolates the single offending `auditLogId` so healthy rows in the remaining `N-1` entries commit cleanly rather than blocking GDPR compliance across the entire table.
   - Failing `auditLogId` records are emitted to structured `logger.error` (or persisted if a future `audit_maintenance_dlq` ledger is added) logging **strictly non-PII fields**: `{ auditLogId, phase, errorCode, attemptCount }` — **zero** `actor_email`, `ip_address`, `user_agent`, snapshots, or DB URLs.
   - Unprocessed poison `auditLogId`s are excluded from subsequent batches within the same cycle (`AND alt.audit_log_id != ALL($poisonIds::uuid[])`) to guarantee forward progress and bounded termination.
3. **Graceful Startup, Rollback & Shutdown (Inheriting E4-R1-R1 Guarantees):**
   - Worker startup validates env -> connects `auditPrisma` (+ optional Redis lease client) -> verifies `current_user === 'audit_maintenance_login'` -> installs signal handlers (`SIGTERM`, `SIGINT`, `uncaughtException`, `unhandledRejection`).
   - Startup failures invoke `rollbackBootstrapFailure` / safe disconnect patterns (`E4-R1-R1`: non-recursive `safeLifecycleLog()`, revoked-Proxy/error-safe `sanitizeErrorForLog()`, secret-scrubbed stderr fallback, bounded disconnect timeouts).
   - On `SIGTERM` during an active micro-batch, worker sets `isShuttingDown = true`, allows the **in-flight micro-batch transaction** (`<= 5s`) to finish/rollback cleanly without starting a next batch, releases Redis lock token cleanly if held, disconnects `auditPrisma` + Redis with bounded timeouts, logs final summary, and exits `0` (or `1` if shutting down from fatal/partial error).
4. **Health Checks & Observability:**
   - **Out-of-Band Health:** Do **not** couple worker health to Express HTTP `/health/ready` (`checkDatabaseHealth`).
   - **Cron Mode:** Success metric derived from structured completion event (`batchesProcessed`, `rowsAnonymized`, `rowsPurged`, `poisonRowsSkipped`, `durationMs`, `exitCode`).
   - **Daemon Mode:** Optional localhost/internal metrics endpoint (`127.0.0.1` or internal cluster probe port) reporting `{ status, lastCycleAt, lastSuccessAt, consecutiveFailures, lockAcquired }` + freshness threshold watchdog (alerts if `lastSuccessAt > 2 * sweepInterval`), plus scrubbed Pino metrics counters.

---

## 10. Detailed Testing Strategy (Area E — Specification for Implementation Tasks)

Future implementation tasks (`TASK 02-B3-B` through `E`) must pass all of the following test suites before production rollout:

| Test Category | Target Environment | Required Scenarios & Explicit Assertions |
|---|---|---|
| **1. Startup Config & Fail-Closed Pool Wiring** | Offline Unit (Vitest) | Reject missing `DATABASE_AUDIT_URL` in worker startup; reject `postgres`, `migration_owner`, `app_user_login`, `auth_service_login`, `admin_service_login` on `DATABASE_AUDIT_URL`; enforce TLS/bounded `connection_limit=1..2`, `connect_timeout`, `pool_timeout`, and `pgbouncer` mode rules; prove `auditPrisma` fails closed if pointed at web singletons (`assertNotDefaultSingleton`); prove HTTP `bootstrap()` remains functional without `DATABASE_AUDIT_URL`. |
| **2. Authorization & Negative Ledger Integrity (`F1`, `F3`)** | Live PG 16 (`TEST_AUDIT_DATABASE_URL` = `audit_maintenance_login` & `TEST_ADMIN_DATABASE_URL`) | Run real worker repository methods connected as `audit_maintenance_login`: verify Stage 1 anonymization `UPDATE`, Stage 2 `DELETE`, and Option A **`audit_maintenance_runs INSERT`** succeed; assert **`42501` (`insufficient_privilege`)** if worker attempts **direct `INSERT INTO public.audit_logs`** (including with root UUID `...0001` + `actor_role = 'super_admin'`, or spoofed human admin UUID + `destination.publish`); *(if Option B `SECURITY DEFINER` procedure exists, assert arbitrary `action` / `super_admin` raises exception)*; assert **`42501`** on `audit_log_telemetry INSERT`, `audit_logs`/`audit_maintenance_runs UPDATE/DELETE`, and `SELECT 1 FROM accounts` while verifying telemetry sweeps function normally without `SELECT ON accounts` (`F3`); assert `current_user = 'audit_maintenance_login'`, `rolsuper = false`. |
| **3. Concurrent Worker Execution & Locking** | Live PG 16 + Live Redis (`TEST_REDIS_DB=15`) | Spawn 2–4 parallel worker invocations (`Promise.all` against overlapping expired telemetry rows): verify Redis lease (`SET NX PX` + Lua token check) grants execution to strictly 1 leader and skips others gracefully; verify DB `pg_try_advisory_xact_lock` + `FOR UPDATE SKIP LOCKED` prevents double-anonymization/deadlock (`40P01`) even when Redis lease is bypassed or disabled (`NOOP`/partition test). |
| **4. Duplicate Processing & Idempotency** | Live PG 16 | Execute worker twice consecutively on identical dataset: Run 1 anonymizes `N` expired rows and records one execution summary in `audit_maintenance_runs`; Run 2 processes `0` rows, leaves `anonymized_at` untouched on already-anonymized rows, emits **no** redundant run entry, and exits cleanly. |
| **5. Retention Window & Archival/Purge Correctness** | Live PG 16 | Seed 4 telemetry cohorts (unexpired `< 90d`, expired un-anonymized `>= 90d`, anonymized inside purge grace window, anonymized past purge grace window): assert ONLY cohort 2 transitions `is_anonymized = TRUE` (nulling `actor_email`, `ip_address`, `user_agent`, `context_notes`, PII snapshot keys); ONLY cohort 4 deletes from `audit_log_telemetry`; **all 4 rows remain intact in `audit_logs`** and readable cleanly via `v_domain_audit_logs`. |
| **6. GDPR Erasure Anonymization Correctness** | Live PG 16 | Invoke explicit erasure handler for `actor_email` / target actor before 90-day expiration: verify immediate scrubbing across all matching non-expired telemetry rows without affecting unrelated accounts or mutating `audit_logs`. |
| **7. Retry, Backoff & Partial Batch / Poison Recovery** | Unit + Fault-Injected PG/Redis Integration | Inject transient `40P01` / `55P03` / `ECONNRESET` failing twice before succeeding on attempt 3 -> verify exponential backoff with jitter & clean completion; inject single poison row inside a 10-row batch -> verify batch bisection isolates poison `auditLogId`, healthy 9 rows commit, cycle proceeds cleanly, and exit/alert flags report partial-failure quarantine accurately. |
| **8. Sensitive-Data Redaction & E4-R1-R1 Log Isolation** | Unit + Fault-Injection | Seed telemetry with sensitive canary emails (`CanaryEmail_999`), IPs (`203.0.113.77`), User-Agents (`CanaryUA_888`), DB URLs, Redis URLs, and inject throwing/revoked-Proxy `logger.error`/`logger.fatal` during worker failure -> assert **zero** PII, credentials, URLs, or tokens appear in Pino logs, DLQ records, or `process.stderr` fallback, and primary errors remain preserved. |
| **9. Graceful Startup Rollback & Shutdown Drain** | Unit + Integration | Trigger `SIGTERM`/`SIGINT` mid-cycle during an active micro-batch -> assert in-flight batch completes/commits cleanly (no half-updated batch without run record), next batch is not started, Redis lease is released atomically via token Lua script, `auditPrisma` + Redis close within bounded timeouts, and process exits cleanly without `unhandledRejection` or orphaned connections. |
| **10. Ingress Metadata Validation (`DestinationService`)** | Unit + PG Integration | Pass malformed `ipAddress` (`"bad-ip:999"`, `"unknown"`, `""`) and control-char `userAgent` into `recordAuditLog()` -> confirm `net.isIP()` guards prevent `22P02` `::inet` failures from falsely crashing valid admin requests while recording scrubbed/valid IP & sanitized User-Agent cleanly. |
| **11. Legacy Retention Backfill & Cutover Safety (`F2`)** | Live PG 16 (`migration_owner` + `audit_maintenance_login`) | Seed legacy rows carrying `+365d` expiries (`timestamp` 20d, 95d, and 200d ago), one explicit short-expiry row (`5d` ago, `+10d` expiry), and one already-anonymized row (`is_anonymized = TRUE`): run pre-flight dry-run count check -> run chunked `migration_owner` backfill (`LEAST(alt.retention_expires_at, al."timestamp" + INTERVAL '90 days')`, optional cutover floor) -> assert `20d`/`95d`/`200d` rows shrink to `+90d`, short-expiry & anonymized rows stay untouched (`LEAST`), **zero rows are deleted**, re-running backfill modifies `0` rows (idempotent), and executing worker anonymizes (`Stage 1`, `anonymized_at = NOW()`) aged legacy rows without triggering premature Stage 2 physical deletion before `AUDIT_TELEMETRY_PURGE_GRACE_DAYS` elapses. |

---

## 11. Staged Implementation Roadmap

Execute subsequent implementation tasks cleanly in dependency order without weakening existing runtime guarantees:

1. **Stage 1 (`TASK 02-B3-B`) — Config, Env Validation, Pool Budget & Ingestion Safety:**
   - Add optional `DATABASE_AUDIT_URL` + `AUDIT_TELEMETRY_RETENTION_DAYS` (default `90`) + `AUDIT_TELEMETRY_PURGE_GRACE_DAYS` in `src/config/postgres-url.ts` and `src/config/env.ts` (strictly keeping `DATABASE_AUDIT_URL` optional for web API nodes so existing web deployments don't break unless configured as worker).
   - Implement strict `validateAuditWorkerPostgresEnvironment()` requiring canonical `audit_maintenance_login`, TLS, bounded `connection_limit` (`1..2`), and rejecting `app`/`auth`/`admin`/`migration_owner`/superusers.
   - Update `DestinationService.recordAuditLog()` (`destination.service.ts:72-100`) to read configurable `AUDIT_TELEMETRY_RETENTION_DAYS`, validate `net.isIP()` prior to `::inet`, sanitize `userAgent`, and align `src/types/domain/audit.types.ts` — deployed **before or atomically with Stage 2 backfill** (`F2`) so new `+365d` rows stop entering production.

2. **Stage 2 (`TASK 02-B3-C`) — Core Ledger Privilege Revocation (`F1`), Indexes & Legacy Retention Backfill (`F2`) (Strictly via `migration_owner` / `DIRECT_URL`):**
   - **F1 Privilege Hardening:** `REVOKE INSERT ON public.audit_logs FROM audit_maintenance_role` (and evaluate revoking `SELECT ON audit_logs` / `v_domain_audit_logs`), create append-only `public.audit_maintenance_runs` (`migration_owner`-owned + immutability trigger, `SELECT, INSERT` for `audit_maintenance_role`, `SELECT` for `admin_service_role`), and update `tests/sql/roles/role_audit_maintenance.sql` & `tests/sql/verification_tests.sql` to assert `42501` denial on direct `audit_logs INSERT`.
   - **Index & Privacy-Column Tightening:** Add/replace `idx_telemetry_expiry_batch (retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE` and `idx_telemetry_anonymized_purge (anonymized_at, audit_log_id) WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL`, and narrow `audit_maintenance_role` `UPDATE` on `audit_log_telemetry` strictly to privacy/anonymization columns.
   - **F2 Safe Legacy `retention_expires_at` Backfill:** Execute dry-run cohort stratification, confirm external backup/WORM coverage, and run chunked idempotent `migration_owner` recalculation (`LEAST(alt.retention_expires_at, al."timestamp" + INTERVAL '90 days')` with optional cutover notice floor), validating via `test:sql:migrations -- --phase=verify` + `test:sql`.

3. **Stage 3 (`TASK 02-B3-D`) — Core Audit Maintenance Worker & Coordination Implementation:**
   - Create isolated worker module under `src/workers/audit-maintenance/` (lifecycle controller inheriting `E4-R1-R1` logger isolation & graceful `SIGTERM` drain, repository layer using `auditPrisma` + `verifyConnectedRuntimeRoleIdentity(..., "audit", ...)` recording runs into `audit_maintenance_runs`, Redis fencing lease Lua scripts reusing existing `src/server/redis/`, Stage 1 anonymization + Stage 2 purge + GDPR erasure handler, exponential backoff + batch bisection DLQ).
   - Add `worker:audit` script entrypoint without coupling worker boot into web `src/server/index.ts`.

4. **Stage 4 (`TASK 02-B3-E`) — Full Multi-Role CI Integration Tests & Operational Runbook:**
   - Implement live PostgreSQL + Redis worker integration suite (`TEST_AUDIT_DATABASE_URL` + `TEST_REDIS_DB=15`) covering negative `42501` `audit_logs INSERT` / `accounts SELECT` assertions (`F1`/`F3`), F2 backfill + Stage 1/2 cohort execution, concurrency races, idempotency, poison-row recovery, PII/secret redaction, and shutdown drain; integrate into `.github/workflows/database-integration.yml` and update `docs/architecture/database-setup.md` runbook.

---

## 12. Independent Red-Team Remediation Record (`TASK 02-B3-A-R1`)

This section records the authoritative corrections applied against parent audit commit `c704a0f2f25894e8a5adc0abfb72716cdd4e626e` following independent red-team review (`TASK 02-B3-A-R1`). No database grants, migrations, application code, or tests were modified during this documentation remediation.

| Finding ID | Mapped Audit Finding | Baseline Assessment | Corrected Severity | Core Remediation Summary |
|---|---|---|---|---|
| **F1** | `AMW-11` *(New)* | `0 Critical`; worker writes sweeps via `INSERT ON audit_logs` | **Critical** | Revoke `INSERT ON audit_logs`; adopt separate `audit_maintenance_runs` ledger (`Option A`) or strict `SECURITY DEFINER` (`Option B`) + negative `42501` tests. |
| **F2** | `AMW-02` *(Expanded)* | Code default change (`365d -> 90d`) without legacy data plan | **High** | Add safe chunked `migration_owner` backfill (`LEAST` formula + dry-run + Stage-2 `anonymized_at` grace protection) & legacy cohort tests. |
| **F3** | `AMW-04` *(Corrected)* | **High**; blamed missing `SELECT ON accounts` for FK/provenance | **Low** | Retract false FK/SELECT claim; separate PG internal RI trigger validation from caller `SELECT`; elevate `super_admin` forgery into `AMW-11`; keep `accounts` denied. |

---

### 12.1 Finding F1 — Core Audit Ledger Integrity (`AMW-11`)

- **Original Finding:** Baseline `TASK 02-B3-A` reported `0 Critical` findings, credited SQL roles + `trg_audit_logs_immutable` with strong ledger tamper resistance (Sections 1 & 4), and designed the future Audit Maintenance Worker to execute `INSERT INTO public.audit_logs` directly as `audit_maintenance_login` (Sections 7, 8 & 10).
- **Independent Reviewer Finding:** Granting `audit_maintenance_role` direct `INSERT ON public.audit_logs` creates a critical audit-integrity flaw. Because `role_audit_maintenance.sql` proves the maintenance role can insert events attributed to root account `00000000-0000-4000-8000-000000000001` with `actor_role = 'super_admin'`, a compromised worker could fabricate arbitrary domain/admin events; append-only `UPDATE`/`DELETE` protection does not prevent fraudulent inserts (and instead locks bogus records permanently), automated maintenance must remain distinct from human admin actions, and direct table `INSERT` must be replaced by a safer privilege boundary.
- **Corrected Severity:** **Critical** (`AMW-11`).
- **Evidence:**
  - [`20261114000003_phase3_verification_audit/migration.sql`](../../prisma/migrations/20261114000003_phase3_verification_audit/migration.sql#L133-L168): `trg_audit_logs_immutable` attaches solely `BEFORE UPDATE OR DELETE`; `actor_role VARCHAR(32)` and `action VARCHAR(80)` have no role/action check constraints on `INSERT`.
  - [`20261201000004_phase4_role_privacy_hardening/migration.sql`](../../prisma/migrations/20261201000004_phase4_role_privacy_hardening/migration.sql#L188-L198) and [`20261201000005_phase5_role_login_separation/migration.sql`](../../prisma/migrations/20261201000005_phase5_role_login_separation/migration.sql#L414-L420): Grant `SELECT, INSERT ON public.audit_logs TO audit_maintenance_role`.
  - [`tests/sql/roles/role_audit_maintenance.sql`](../../tests/sql/roles/role_audit_maintenance.sql#L17-L19,L69-L73) & [`tests/sql/verification_tests.sql`](../../tests/sql/verification_tests.sql#L259-L260): Execute real `INSERT INTO public.audit_logs` with `actor_account_id = '00000000-0000-4000-8000-000000000001'` and `actor_role = 'super_admin'`.
- **Revised Architecture Recommendation:**
  1. **Primary Design — Separate Maintenance Execution Ledger (`public.audit_maintenance_runs`):** In `TASK 02-B3-C`, `REVOKE INSERT` (and evaluate `REVOKE SELECT`) on `public.audit_logs` from `audit_maintenance_role`. Record worker executions solely in dedicated append-only `public.audit_maintenance_runs` (`SELECT, INSERT` for `audit_maintenance_role`; `SELECT` for `admin_service_role`; `UPDATE`/`DELETE` blocked by grant + immutability trigger).
  2. **Why Option A Is Safer Than a Scoped `SECURITY DEFINER` Procedure (`Option B`):** While a `migration_owner`-owned `SECURITY DEFINER` procedure (`SET search_path = pg_catalog, public`, hardcoded `actor_account_id = '...0001'`, `actor_role = 'audit_maintenance_worker'`, strict `audit.telemetry_*` allowlist) stops `super_admin` and human-event spoofing when single-table querying is mandated, Option A provides stronger zero-trust containment by eliminating all direct/indirect write paths into `audit_logs`, removing `SECURITY DEFINER` escalation surface, decoupling runtime dependency on root UUID `...0001`, and preventing worker-compromise log flooding on `audit_logs`.
- **Required Future Implementation Tests:**
  - Live SQL & Vitest negative tests as `audit_maintenance_login` asserting **`42501` (`insufficient_privilege`)** on direct `INSERT INTO public.audit_logs` (testing both `'00000000-0000-4000-8000-000000000001'` + `'super_admin'` and spoofed human admin UUIDs + `'destination.publish'`).
  - Verify `INSERT`/`SELECT` on `audit_maintenance_runs` succeeds and `UPDATE`/`DELETE` fails (`42501` / trigger).
  - *(If Option B were selected instead)* Verify `SECURITY DEFINER` wrapper rejects disallowed actions / `'super_admin'` roles and cannot bypass `search_path`.
- **Outstanding Risks:**
  - Until `TASK 02-B3-C` migration executes, `audit_maintenance_role` in committed migrations **still holds `SELECT, INSERT ON public.audit_logs`**. Autonomous worker deployment remains blocked (`Gate 1 = PARTIAL — HARDENING REQUIRED`).

---

### 12.2 Finding F2 — Existing Retention Data Migration (`AMW-02`)

- **Original Finding:** `AMW-02` identified the conflict between architecture docs (`90` days) and `DestinationService.recordAuditLog()` (`365` days) and recommended switching the application code configuration to `90` days (`AUDIT_TELEMETRY_RETENTION_DAYS`), omitting legacy persisted rows.
- **Independent Reviewer Finding:** Because `retention_expires_at` is persisted on each `audit_log_telemetry` row at creation time, updating the application default modifies **newly created rows only**. Pre-existing records continue retaining un-anonymized PII under `+365d` calculations unless safely backfilled without triggering lock contention or premature deletions.
- **Corrected Severity:** **High** (`AMW-02` — scope expanded to cover persisted legacy records and cutover safety).
- **Evidence:**
  - [`src/server/destinations/destination.service.ts`](../../src/server/destinations/destination.service.ts#L72): Computes `retentionExpiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)` at insert time inside `$transaction`.
  - [`docs/architecture/database-architecture.md`](../../docs/architecture/database-architecture.md#L811,L856): Requires `90`-day operational telemetry truncation.
  - [`20261114000003_phase3_verification_audit/migration.sql`](../../prisma/migrations/20261114000003_phase3_verification_audit/migration.sql#L172-L182): Stores concrete `retention_expires_at TIMESTAMPTZ NOT NULL` indexed by `idx_telemetry_expiry`.
- **Revised Architecture Recommendation:**
  1. Deploy configurable `AUDIT_TELEMETRY_RETENTION_DAYS=90` (`TASK 02-B3-B`) **before or atomically with** the legacy backfill migration (`TASK 02-B3-C`) so no new `+365d` rows are created behind the backfill cursor.
  2. Execute a `migration_owner` (`DIRECT_URL`) backfill joining immutable `audit_logs.timestamp`:
     - Set `retention_expires_at = LEAST(alt.retention_expires_at, al."timestamp" + INTERVAL '90 days')` (plus optional notice guard `GREATEST(..., cutover_effective_at + INTERVAL '<notice_days> days')` if transition notice SLA applies).
  3. **Premature-Deletion Protections:** Run pre-flight dry-run cohort `COUNT(*)` verification and WORM/external backup checks first; rely on PostgreSQL two-stage gating where shortening `retention_expires_at` enables **Stage 1 anonymization only** while `Stage 2 DELETE` remains gated on freshly stamped `anonymized_at <= NOW() - AUDIT_TELEMETRY_PURGE_GRACE_DAYS`; batch updates in `LIMIT 1000` chunks with bounded `lock_timeout`/`statement_timeout`.
- **Required Future Implementation Tests:**
  - Multi-cohort PG 16 migration & integration test (`Category 11`): pre-flight dry-run accuracy, shrinkage of legacy `+365d` cohorts (`20d`/`95d`/`200d`), preservation of shorter/erasure expiries (`LEAST`), immutability of already-anonymized rows, zero premature `DELETE` during or right after backfill, and idempotent `0`-row second run.
- **Outstanding Risks:**
  - Existing production/staging rows (if any exist prior to `TASK 02-B3-B/C`) continue expiring at `+365d` until `TASK 02-B3-C` runs; archival/WORM verification must be confirmed operationally before running legacy Stage 1/2 sweeps on `> 90d` historical cohorts.

---

### 12.3 Finding F3 — Corrected `AMW-04` Assessment (`FK Enforcement vs. SELECT ON accounts` & Actor Provenance)

- **Original Finding:** Baseline `AMW-04` (`High`) claimed that because `audit_maintenance_login` lacks `SELECT ON public.accounts`, the worker faces FK / root-account verification risk on `fk_audit_actor REFERENCES accounts(id)`, and mixed that claim with `actor_role = 'super_admin'` sweep labeling.
- **Independent Reviewer Finding:** `AMW-04` mischaracterized PostgreSQL foreign-key mechanics. In PostgreSQL, foreign-key validation does **not** require the inserting role to hold `SELECT` privilege on the referenced parent table (`accounts`). The technical explanation and severity must be corrected without granting `SELECT ON accounts`, while separately addressing `actor_role = 'super_admin'` actor provenance.
- **Corrected Severity:** **Low** (`AMW-04` downgraded from `High`; `INSERT` & `actor_role = 'super_admin'` forgery risks relocated to **Critical `AMW-11`**).
- **Evidence:**
  - [`tests/sql/roles/role_audit_maintenance.sql`](../../tests/sql/roles/role_audit_maintenance.sql#L69-L73,L93): Within the **identical** `audit_maintenance_login` test transaction, `INSERT INTO public.audit_logs` referencing `'00000000-0000-4000-8000-000000000001'` succeeds cleanly against `fk_audit_actor`, immediately after/alongside `SELECT 1 FROM public.accounts LIMIT 1` raising `42501` (`insufficient_privilege`).
  - [`20261114000001_phase1_core_foundation/migration.sql`](../../prisma/migrations/20261114000001_phase1_core_foundation/migration.sql#L36-L217): Guarantees seeded system account `...0001` via migration bootstrap.
- **Revised Architecture Recommendation:**
  - **PostgreSQL Engine Distinction:** Document explicitly that `fk_audit_actor` runs via internal C engine RI triggers independent of SQL `SELECT` ACLs—**zero `SELECT ON public.accounts` permission is required or permitted (`MUST STAY DENIED`)**.
  - **Split Concern Resolution:** Eliminate routine worker dependence on `accounts` and `actor_role = 'super_admin'` entirely via **`AMW-11` Option A (`public.audit_maintenance_runs`)**, reducing residual `AMW-04` strictly to a minor bootstrap invariant documentation note.
- **Required Future Implementation Tests:**
  - Continue asserting **`42501`** on `SELECT 1 FROM public.accounts` for `audit_maintenance_login` while testing full worker Stage 1, Stage 2, and `audit_maintenance_runs` lifecycle (`Category 2`), plus negative checks blocking `actor_role = 'super_admin'` worker inserts into `audit_logs`.
- **Outstanding Risks:**
  - Any interim test script or Option B fallback relying on `...0001` in unseeded scratch databases would still fail `23503` if Phase 1 migrations were bypassed; migrating to Option A (`audit_maintenance_runs`) removes this runtime FK coupling completely.

---

## 13. Production-Readiness Assessment & Mandatory Restrictions Attestation

### Explicit Production-Readiness Gate Checklist
| Gate Requirement | Current Status | Blocking Task |
|---|---|---|
| Dedicated least-privilege SQL identity (`audit_maintenance_login`), immutable triggers & `audit_logs` write separation (`F1`) | **PARTIAL — HARDENING REQUIRED** *(update/delete & `accounts` `42501` pass; direct `INSERT ON audit_logs` still granted)* | `TASK 02-B3-C` |
| Live SQL role tests verifying `42501` isolation across all 5 `LOGIN` roles in CI *(update `audit_logs INSERT` assertion in C)* | **PASS (Current Baseline) — UPDATE REQUIRED** | `TASK 02-B3-C` |
| Environment & strict role identity validation for `DATABASE_AUDIT_URL` (`auditPrisma`) | **MISSING** | `TASK 02-B3-B` |
| Alignment of 90-day retention policy & safe `::inet` / `user_agent` ingestion validation | **MISSING** | `TASK 02-B3-B` |
| Partial batch keyset & anonymized-purge indexes + safe legacy `retention_expires_at` (`365d->90d`) backfill (`F2`) | **MISSING** | `TASK 02-B3-C` |
| Bounded-batch, PgBouncer-safe concurrency locking & idempotent worker writing `audit_maintenance_runs` | **MISSING** | `TASK 02-B3-D` |
| Poison-batch bisection, DLQ telemetry & PII/secret-free observability + shutdown drain | **MISSING** | `TASK 02-B3-D` |
| Automated Vitest PG + Redis integration & chaos concurrency suite in CI *(Categories 1–11)* | **MISSING** | `TASK 02-B3-E` |

**Overall Production Verdict:** Keep `audit_maintenance_login` provisioned in SQL migrations, **do not enable autonomous retention scheduling or treat current `audit_maintenance_role` grants as production-final** until Gates 1–8 (`TASK 02-B3-B` through `TASK 02-B3-E`) including `F1` (`INSERT ON audit_logs` revocation) and `F2` (legacy retention backfill) pass verification in CI.

### Read-Only Audit Compliance Attestation
Verified for both **TASK 02-B3-A** and **TASK 02-B3-A-R1**:
1. **No database schemas or Prisma migrations** (`prisma/schema.prisma`, `prisma/migrations/**`) were modified.
2. **No database roles, grants, triggers, views, or ownership rules** were created, revoked, or altered.
3. **No backfill or data mutation** was executed, and **no hosted PostgreSQL or Redis instances** were accessed, queried, or modified.
4. **No application source code (`src/**`), worker code, tests (`tests/**`), production configs, or `.env` secrets** were modified or exposed.
5. **Only [`docs/audits/TASK-02-B3-A-audit-maintenance-worker-architecture-audit.md`](./TASK-02-B3-A-audit-maintenance-worker-architecture-audit.md)** was modified on branch `feat/task-12-destination-verification` (building on parent commit `c704a0f2f25894e8a5adc0abfb72716cdd4e626e`), leaving `main` untouched.

---

## 14. Post-Audit Hardening Implementation Record (`TASK 02-B3-C1`)

> [!NOTE]
> Sections 1–13 preserve the historical pre-implementation `TASK 02-B3-A` + `R1` audit record. This addendum records the schema and PostgreSQL privilege remediations implemented in **`TASK 02-B3-C1`** (`20261206000007_phase7_audit_ledger_hardening`, deployed strictly as `migration_owner`).

### 14.1 Why Direct `audit_logs` Access Was Revoked
- `audit_logs` is the platform's authoritative governance & security ledger (`actor_account_id`, `actor_role`, domain `action`). Leaving `INSERT ON public.audit_logs` on `audit_maintenance_role` allowed a compromised worker credential to inject permanently immutable (`trg_audit_logs_immutable`) events attributed to root account `...0001` (`super_admin`) or harvested human administrator UUIDs.
- Furthermore, leaving `SELECT ON public.audit_logs` and `SELECT ON public.v_domain_audit_logs` on `audit_maintenance_role` exposed administrator UUIDs and operational governance timelines despite Stage 1 anonymization and Stage 2 deletion operating solely on `public.audit_log_telemetry`.
- `TASK 02-B3-C1` therefore revokes **ALL** privileges (`SELECT, INSERT, UPDATE, DELETE`) on `public.audit_logs` and `public.v_domain_audit_logs` from `audit_maintenance_role` and `audit_maintenance_login` (`SQLSTATE 42501`).

### 14.2 Purpose, Distinction & Immutability of `public.audit_maintenance_runs`
- **Operational Worker Ledger vs. Domain Governance Ledger:** `public.audit_logs` + `public.audit_log_telemetry` remain strictly for **authoritative API/admin governance events** (`admin_service_role`), whereas `public.audit_maintenance_runs` isolates **background maintenance execution telemetry** (`audit.telemetry_anonymize_batch`, `audit.telemetry_purge_batch`, `audit.telemetry_erasure_batch`, `audit.maintenance_cycle`, `audit.maintenance_heartbeat`). `audit_maintenance_runs` contains zero `actor_account_id`, `actor_role`, or `accounts` foreign keys.
- **Immutability & Structure Guarantees:**
  - Owned by non-superuser `migration_owner`.
  - Statement-level trigger `trg_audit_maintenance_runs_immutable` (`BEFORE UPDATE OR DELETE`, calling `trg_prevent_audit_maintenance_runs_mutation()` with `EXECUTE` revoked from `PUBLIC` and runtime roles) enforces strict append-only immutability.
  - CHECK constraints enforce bounded `event_type` and `execution_status` allowlists, non-empty `worker_instance_id`, chronological `completed_at >= started_at`, non-negative counts, and JSON-object `operational_metadata` `<= 8192` bytes.

### 14.3 Hardened Before / After Privilege Matrix (`audit_maintenance_role` / `audit_maintenance_login`)

| Relation / Object | Before (`000004`–`000006`) | After (`000007` — `TASK 02-B3-C1`) |
|---|---|---|
| `public.audit_logs` | `SELECT, INSERT` (`UPDATE`/`DELETE` denied) | **DENIED (`ALL` revoked — `42501`)** |
| `public.v_domain_audit_logs` | `SELECT` | **DENIED (`ALL` revoked — `42501`)** |
| `public.audit_log_telemetry` | `SELECT`, table-wide `UPDATE`, `DELETE` | **`SELECT` and column-level `UPDATE` exclusively on** `(actor_email, ip_address, user_agent, previous_state_snapshot, new_state_snapshot, context_notes, is_anonymized, anonymized_at)` (`retention_expires_at`, `audit_log_id`, `INSERT`, and direct `DELETE` denied `42501`); bounded Stage 2 purge permitted solely via `public.purge_eligible_audit_log_telemetry(INTEGER)` (`SECURITY DEFINER`, fail-closed until `purge_enabled = TRUE` & approved grace window) |
| `public.audit_maintenance_runs` | *(did not exist)* | **`SELECT, INSERT`** for `audit_maintenance_role`; **`SELECT` only** for `admin_service_role`; **`UPDATE`/`DELETE` denied (`42501` + trigger)**; `operational_metadata` restricted to strict scalar allowlist via `ck_audit_maint_runs_metadata_safe`; **NONE** for `PUBLIC`, `app_user`, `auth_service_role` |
| `public.audit_telemetry_purge_policy` | *(did not exist)* | Singleton `migration_owner` gate (`purge_enabled = FALSE, purge_grace_days = NULL` fail-closed default); **`SELECT` only** for `admin_service_role`; **NONE** for `audit_maintenance_role`, `app_user`, `auth_service_role`, `PUBLIC` |
| `public.accounts` & domain tables | **DENIED (`42501`)** | **DENIED (`42501`)** |

### 14.4 Phase 8 Red-Team Remediation (`TASK 02-B3-C1-R1`, `000008`)
- **F1 — Purge Eligibility & Unresolved `AUDIT_TELEMETRY_PURGE_GRACE_DAYS` Policy:** Revoked direct `DELETE ON public.audit_log_telemetry` from `audit_maintenance_role` (`42501`), introduced `public.audit_telemetry_purge_policy` (seeded fail-closed `purge_enabled = FALSE, purge_grace_days = NULL` because no approved grace duration exists yet), and restricted physical deletion to `migration_owner`-owned `SECURITY DEFINER` function `public.purge_eligible_audit_log_telemetry(INTEGER)` (`SET search_path = pg_catalog, public`, bounded `1..1000`, verifying `is_anonymized = TRUE`, `anonymized_at IS NOT NULL`, `retention_expires_at <= CURRENT_TIMESTAMP`, and `anonymized_at <= CURRENT_TIMESTAMP - make_interval(days => purge_grace_days)`, without modifying `public.audit_logs`).
- **F2 — Operational Metadata Allowlist & Future Worker Sanitization:** Added `ck_audit_maint_runs_metadata_safe` (`public.is_valid_audit_maintenance_metadata(JSONB)`) allowing only `{}` or strictly typed scalar operational fields (`mode`, `phase`, `lockBackend`, `sqlState`, `batchLimit`, `batchIndex`, `durationMs`, `exitCode`, `attemptCount`, `skippedLocked`, `dryRun`, `lockAcquired`) and rejecting (`23514`) nested objects/arrays, mixed-case/separator variations, secret/PII strings, non-object JSON, and `> 8192` bytes without silently stripping invalid fields. Future worker code (`TASK 02-B3-D`) must validate and sanitize `operational_metadata` prior to database persistence as defense-in-depth, and unresolved metadata contracts (`AMW-10` archival export manifests, free-text DLQ payloads) remain excluded until explicitly designed.

### 14.5 Phase 9 Retention Indexes, Provenance Safety & Exact Index Verification (`TASK 02-B3-C2, R1 & R2`, `000009`)
- Implemented Stage 1 partial batch keyset index `idx_telemetry_expiry_batch ON public.audit_log_telemetry (retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE` (verifying `pg_index.indisvalid = TRUE`, `indisready = TRUE`, and exact catalog structure before dropping superseded single-column `idx_telemetry_expiry`) and missing Stage 2 partial purge index `idx_telemetry_anonymized_purge ON public.audit_log_telemetry (anonymized_at, audit_log_id) WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL`, preserving `idx_telemetry_actor_email`.
- Red-team remediations (`R1` & `R2`) prevent misclassifying intentional post-`4c95869` custom `AUDIT_TELEMETRY_RETENTION_DAYS` (`91..365d`) rows as legacy `+365d` rows (unproven `>90d` records stay classified as `unresolved_provenance_excluded`) and replace regex substring index checks in `000009`, `Test 3B`, and PG integration tests with exact PostgreSQL system catalog checks (`pg_am.amname = 'btree'`, `indisvalid`, `indisready`, `indisunique = FALSE`, exact `indnatts`/`indnkeyatts` ordered `indkey` columns & `ASC NULLS LAST` properties, and exact `pg_get_expr(indpred, indrelid)` predicates across all three telemetry partial indexes including `idx_telemetry_actor_email`). Full dry-run SQL, cohort taxonomy, chunked `migration_owner` execution spec, and invalid-index rejection rules are recorded in [`TASK-02-B3-C2-telemetry-retention-backfill-readiness.md`](./TASK-02-B3-C2-telemetry-retention-backfill-readiness.md).

### 14.6 Run Ledger Implementation (`TASK 02-B3-D1`, `R1`, & `TASK 02-B3-D2`)
- **`TASK 02-B3-D1` & `R1` *(Completed — Foundation + Timeout Cancellation)*:** Added standalone worker entry point (`npm run worker:audit` / `src/workers/audit-maintenance/`), strict config/bounds validation (`DATABASE_AUDIT_URL` mandatory, zero fallback), PostgreSQL privilege boundary checks (`DELETE` on `audit_log_telemetry` and `INSERT` on `audit_logs` verified denied), bounded startup timeout cancellation, idempotent `SIGTERM`/`SIGINT` shutdown, shared `E4-R1-R1` fault-isolated logging (`src/lib/lifecycle-log.ts`), and fail-closed `AuditWorkerExecutionDisabledError` operation gates. Documented in [`audit-maintenance-worker.md`](../architecture/audit-maintenance-worker.md).
- **`TASK 02-B3-D2` *(Completed — Append-Only Run Ledger & Worker Integration)*:** Migration `20261207000010_phase10_audit_maintenance_run_lifecycle` adds `run_id UUID NOT NULL`, nullable `completed_at`, partial unique indexes (`uq_audit_maint_runs_one_started`, `uq_audit_maint_runs_one_terminal`), `BEFORE INSERT` transition trigger `trg_enforce_audit_maintenance_run_lifecycle`, and three `migration_owner`-owned `SECURITY DEFINER` lifecycle functions (`start_audit_maintenance_run`, `complete_audit_maintenance_run`, `fail_audit_maintenance_run`) executable solely by `audit_maintenance_role`. Worker service [`run-ledger.ts`](../../src/workers/audit-maintenance/run-ledger.ts) enforces closed-schema metadata, sanitized error codes, single-transition concurrency safety, primary-error preservation, and ledger-only `audit.maintenance_heartbeat` recording while keeping active anonymize/purge/backfill execution disabled.

### 14.7 Remaining Follow-Up Work (`D3`+ / Backfill Execution Deferred)
- **Legacy Retention Backfill Execution (Policy-Gated):** Execute bounded `<= 1,000`-row `migration_owner` (`DIRECT_URL`) backfill (`LEAST(alt.retention_expires_at, al."timestamp" + INTERVAL '90 days')`, subject to approved cutover floor) only for verified pre-`:legacy_writer_cutoff_at` `+365d` rows after dry-run & encrypted snapshot/WORM backup verification.
- **Stage 1/Stage 2 Execution & Scheduling (`TASK 02-B3-D3+` / `E`):** Stage 1 anonymization sweeps, Stage 2 purge execution (after formal `audit_telemetry_purge_policy` approval), poison-batch DLQ handling, and chaos/CI verification remain deferred to subsequent tasks.
- **`TASK 02-B3-D2+` (Maintenance Execution, Locking & Batching):** Implement Redis lease + PgBouncer-safe `pg_try_advisory_xact_lock` + `FOR UPDATE SKIP LOCKED`, bounded micro-batch anonymization/purge/erasure, `audit_maintenance_runs` persistence, and retry/bisection DLQ behind the `D1` worker boundary.
- **`TASK 02-B3-E` (End-to-End Integration & Runbook):** Full multi-role PG + Redis worker integration/chaos tests (concurrency, idempotency, cohorts, poison bisection, redaction, graceful shutdown) and operations runbook finalization.
