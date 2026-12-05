# TASK 02-B3-A — Audit Maintenance Worker Architecture & Security Design Audit

**Document Status:** Architecture & Security Design Audit (Read-Only Assessment — Worker Not Implemented)  
**Repository:** `muhammedthanzeel93-cloud/My-Travelroad`  
**Branch:** `feat/task-12-destination-verification`  
**Baseline Commit:** `bac6c5060eaaa2451252e78a3ccf182dd3f7fc7c`  
**Audit Roles:** Senior Backend Architect, Database Security Engineer, Independent QA Auditor  

---

> [!IMPORTANT]
> **Fact vs. Recommendation Separation Convention**
> - **Verified Fact:** Directly observed in inspected repository source code, Prisma schemas, committed SQL migrations, or SQL/CI test suites.
> - **Design Assumption:** Explicitly stated operational constraint inferred where runtime infrastructure or SLAs are not yet codified.
> - **Architecture Recommendation:** Proposed design or remediation for future implementation tasks (`TASK 02-B3-B+`), not yet implemented in code or database migrations.

---

## 1. Executive Summary

**Production-Readiness Verdict:** **NOT READY FOR PRODUCTION AUTONOMOUS AUDIT RETENTION** *(Database privilege foundation is **Strong / Verified**; runtime worker, configuration wiring, retention alignment, purge indexing, and GDPR erasure execution path are **Missing**)*.

### Summary Posture
My Travelroad's PostgreSQL schema and role hierarchy already implement an exemplary **Two-Table Immutable Audit Architecture** (`audit_logs` + `audit_log_telemetry` joined via `v_domain_audit_logs`), a database-enforced append-only statement trigger (`trg_audit_logs_immutable`), and an isolated database identity (`audit_maintenance_login` inheriting `audit_maintenance_role`) verified on live PostgreSQL 16 sessions in CI.

However, this database capability has **zero application-layer runtime wiring**:
- No `DATABASE_AUDIT_URL` environment variable or `auditPrisma` client exists in configuration or runtime startup validation.
- No worker process exists to anonymize expired PII in `audit_log_telemetry`, execute GDPR Right-to-Erasure telemetry scrubbing, or bound table growth.
- Architectural retention targets drift directly between documentation (**90-day** truncation) and code (**365-day** hardcoded expiration in `DestinationService.recordAuditLog()`).
- Several operational prerequisites—secondary post-anonymization purge indexes, deterministic keyset batching, dual-layer concurrency control safe under PgBouncer transaction pooling, poison-batch quarantine, and E4-R1-R1 fault-isolated logging/shutdown—must be completed in staged follow-up tasks before production launch.

### Severity Overview

| Severity | Count | Finding IDs | Summary Theme |
|---|---|---|---|
| **Critical** | **0** | — | Strong SQL role boundaries (`audit_maintenance_login` + `trg_audit_logs_immutable`) prevent casual runtime ledger tampering. |
| **High** | **4** | `AMW-01`, `AMW-02`, `AMW-03`, `AMW-04` | Missing `DATABASE_AUDIT_URL`/worker runtime; 90-day vs. 365-day retention mismatch; incomplete PII anonymization scope & unvalidated ingress IP cast crash; autonomous system actor provenance gap (`actor_role='super_admin'` vs. missing `accounts` access). |
| **Medium** | **4** | `AMW-05`, `AMW-06`, `AMW-07`, `AMW-08` | Missing Stage 2 purge / keyset batch indexes on `audit_log_telemetry`; unbatched lock/bloat & unbounded `audit_logs` growth; PgBouncer advisory-lock & pool-budget isolation risks; disconnected GDPR account erasure workflow. |
| **Low** | **2** | `AMW-09`, `AMW-10` | `audit.types.ts` taxonomy & `Unsupported("inet")` schema drift; undefined dead-letter / external WORM cold-archival contract and worker health metrics surface. |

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
| **`audit_maintenance_login`** | `audit_maintenance_role` | **`SELECT, INSERT` only** (sweep ledger provenance; `UPDATE`/`DELETE` denied by grant + trigger) | **`SELECT, UPDATE, DELETE` only** (`INSERT` intentionally denied `42501`) | **`SELECT`** | **DENIED (`42501`) on ALL non-audit tables** (`accounts`, `account_security_credentials`, `destinations`, `destination_locations`, etc.) and all DDL. |
| **`migration_owner`** | None (`NOINHERIT`, `rolsuper=false`) | Owner (DDL & schema changes via `DIRECT_URL` only) | Owner (DDL & schema changes via `DIRECT_URL` only) | Owner | Owner of all 15 application tables, 2 views, 4 functions, 6 triggers; barred from runtime URLs in `postgres-url.ts`. |

### Tamper Resistance & Security Boundary Evaluation
- **Immutability Strengths:** Under all 4 runtime `LOGIN` identities, `audit_logs` is doubly protected by PostgreSQL object grants (no `UPDATE`/`DELETE` grant) **and** the statement-level trigger `trg_audit_logs_immutable`. An attacker compromising `admin_service_login` or `audit_maintenance_login` cannot erase or rewrite historical `audit_logs` records (`42501` / `FATAL`).
- **Owner/Superuser Boundary Limitation (Documented in `database-architecture.md` & verified):** In PostgreSQL, the relation owner (`migration_owner`) and provider superusers (`postgres`, `rdsadmin`) can bypass triggers (`ALTER TABLE ... DISABLE TRIGGER`). Thus database immutability must be reinforced at infrastructure level with strict `DIRECT_URL` isolation, named bastion access, `pgaudit`, and streaming immutable engine/ledger logs externally (WORM/SIEM).
- **Telemetry Integrity Trade-Off (`admin_service_login` vs. `audit_maintenance_login`):** Because `audit_maintenance_login` holds `UPDATE, DELETE ON audit_log_telemetry`, a compromised audit worker could prematurely anonymize or delete forensic telemetry (`actor_email`, `ip_address`, JSONB snapshots) **without** altering `audit_logs`. Conversely, because `audit_maintenance_login` holds **zero `INSERT` on `audit_log_telemetry`**, it cannot fabricate fake telemetry payloads for administrative events.

### PII, Credentials, Tokens & Retention Compliance Assessment
1. **Stored PII Columns in `audit_log_telemetry`:**
   - `actor_email` (`VARCHAR(255)`): Explicit personal identifier (`PII`).
   - `ip_address` (`INET`): Explicit network identifier (`PII` under GDPR/India DPDP).
   - `user_agent` (`TEXT`): Fingerprinting / client metadata capable of identifying individuals when correlated (`database-architecture.md:856` explicitly requires nullifying `user_agent` alongside `ip_address`).
   - `previous_state_snapshot` / `new_state_snapshot` (`JSONB`) & `context_notes` (`TEXT`): Currently low-PII for Destination operations, **high PII/credential exposure risk** once future Account Administration / Moderation actions (`audit.types.ts:30-38`) serialize account records, appeal notes, or emails.
2. **Retention Drift (`90` days vs. `365` days):**
   - Architecture specification mandates 90-day operational telemetry truncation; current code sets `365` days hardcoded (`destination.service.ts:72`), holding PII `4x` longer than documented.
3. **Ingestion Fragility:**
   - `recordAuditLog()` inserts `reqContext.userAgent` raw without size cap or control-character stripping, and casts `sanitizedIp::inet` without prior syntax verification.

---

## 5. Threat Model (STRIDE)

| ID | Category | Threat Scenario | Existing Mitigation | Residual Gap / Target Control Needed |
|---|---|---|---|---|
| **T-01** | **Spoofing / Privilege Escalation** | Attacker runs worker with `admin_service_login` or `migration_owner` / `postgres` credentials, exposing `accounts` credentials/coordinates or disabling `trg_audit_logs_immutable`. | Phase 5 SQL split denies `accounts`/`destination_locations` to `audit_maintenance_login`; `postgres-url.ts` rejects `migration_owner` & superusers for app runtime URLs. | Add dedicated `DATABASE_AUDIT_URL` strict validator asserting exact `audit_maintenance_login` server identity (`verifyConnectedRuntimeRoleIdentity`), rejecting `admin_service_login`/`app_user_login`/`auth_service_login`/`migration_owner`/superusers fail-closed. |
| **T-02** | **Tampering / Ledger Repudiation** | Compromised worker attempts to `DELETE`/`UPDATE audit_logs` or forge `audit_log_telemetry` snapshots for past admin events. | `audit_maintenance_login` lacks `UPDATE`/`DELETE ON audit_logs`, lacks `INSERT ON audit_log_telemetry`, and triggers raise `FATAL`. | Keep privileges minimal; never grant `INSERT ON audit_log_telemetry` or `UPDATE/DELETE ON audit_logs` to worker; stream sweep ledger summaries to external WORM logs if non-repudiation against worker compromise is required. |
| **T-03** | **Race Condition / Split-Brain Execution** | Two Kubernetes replicas or overlapping cron invocations execute retention sweeps simultaneously, racing telemetry rows, deadlocking (`40P01`), or writing duplicate `audit_logs` sweep entries. | None implemented (worker does not exist). | Dual concurrency barrier: distributed Redis fencing lease + PostgreSQL bounded batch selection using `FOR UPDATE SKIP LOCKED` inside transaction-scoped lock (`pg_try_advisory_xact_lock`). |
| **T-04** | **Denial of Service (Ingress Cast Crash)** | Malformed client/proxy IP reaches `DestinationService.recordAuditLog()` (`sanitizedIp::inet`) and fails admin requests with `500 AUDIT_LOG_FAILURE` due to PostgreSQL `22P02` syntax error. | `TRUST_PROXY` defaults `false`, mitigating client spoofing; `req.ip` fallback exists. | Validate `net.isIP(trimmedIp)` before `::inet` cast; normalize/redact invalid values cleanly into safe telemetry note rather than crashing valid admin mutations. |
| **T-05** | **Denial of Service (Lock Contention & Bloat)** | Worker runs an unbatched `UPDATE audit_log_telemetry ... WHERE retention_expires_at < NOW()`, locking pages against concurrent `admin_service_login` inserts and causing autovacuum spikes. | None implemented. | Strictly bounded keyset/CTID/`SKIP LOCKED` micro-batches (`LIMIT 500–1000`), per-batch `SET LOCAL statement_timeout` & `lock_timeout`, inter-batch yield sleep, and partial purge index. |
| **T-06** | **Information Disclosure (Log / Fallback Secrets)** | Worker exception logs or PostgreSQL errors leak `DATABASE_AUDIT_URL`, `REDIS_URL`, `actor_email`, or `ip_address` in logs or stderr fallback. | `logger.ts` (`sanitizeUrlSecrets`, `sanitizeErrorForLog`, Pino `redact`) + `E4-R1-R1` fallback isolation already exist. | Reuse `E4-R1-R1` logger/fallback isolation in worker; **never** log row-level `actor_email`, `ip_address`, `user_agent`, or JSONB snapshots in worker logs/DLQ—log only UUIDs (`auditLogId`), counts, and SQLSTATEs. |
| **T-07** | **Compliance Violation (GDPR Erasure Latency)** | Account erased via tombstone pattern in `accounts` keeps `actor_email` and `ip_address` in `audit_log_telemetry` until expiry (up to 365 days). | `idx_telemetry_actor_email` partial index exists in schema; `audit_logs` FK `ON DELETE RESTRICT` prevents accidental orphan delete. | Add explicit GDPR erasure scrub job triggered synchronously via queue/outbox or bounded tombstone reconciler targeting `actor_email` / `audit_logs.actor_account_id` before TTL expiration. |

---

## 6. Audit Findings (Classified by Severity)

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

#### `AMW-02` — Retention Policy Conflict Between Architecture Specification (90 Days) and Service Code (365 Days)
- **Severity:** High
- **Verified Evidence:**
  - [`docs/architecture/database-architecture.md`](../../docs/architecture/database-architecture.md#L811,L856) explicitly mandates **90-day** telemetry truncation (`"90-day telemetry truncation... When operational telemetry expires after 90 days"`).
  - [`src/server/destinations/destination.service.ts`](../../src/server/destinations/destination.service.ts#L72) hardcodes `new Date(Date.now() + 365 * 24 * 60 * 60 * 1000)` (`1-year retention`).
- **Impact:** Every audit telemetry record retains `actor_email`, `ip_address`, `user_agent`, and snapshots 275 days longer than specified by platform privacy architecture.
- **Risk:** Silent retention policy violation across production audit events and inconsistency when configuring retention SLAs and purge horizons.
- **Recommended Action:** Replace the hardcoded `365`-day constant with an explicit, bounded env configuration (`AUDIT_TELEMETRY_RETENTION_DAYS`, recommended default `90` days aligned to architecture spec, plus separate `AUDIT_TELEMETRY_PURGE_AFTER_DAYS` for Stage 2 cleanup), retaining explicit operator configurability.

#### `AMW-03` — Incomplete Anonymization Field Scope & Unvalidated `reqContext` Metadata Ingestion
- **Severity:** High
- **Verified Evidence:**
  - [`tests/sql/roles/role_audit_maintenance.sql`](../../tests/sql/roles/role_audit_maintenance.sql#L48-L53) anonymizes only `actor_email = NULL` and `ip_address = NULL`, leaving `user_agent`, `context_notes`, `previous_state_snapshot`, and `new_state_snapshot` untouched — contradicting [`database-architecture.md`](../../docs/architecture/database-architecture.md#L856), which requires `user_agent` (and privacy-sensitive snapshots) to evaluate to `NULL`/scrubbed state after expiration.
  - [`DestinationService.recordAuditLog()`](../../src/server/destinations/destination.service.ts#L74-L98) passes `reqContext.userAgent` raw without truncation or control-char stripping and executes `${sanitizedIp}::inet` without prior IP syntax validation (`net.isIP()`), directly inside a fail-closed transaction.
- **Impact:** (a) Expired telemetry retains browser-fingerprinting `user_agent` and potential future PII in `context_notes` / JSONB snapshots; (b) if an upstream proxy or header anomaly sets a non-INET `req.ip` string (e.g., `10.0.0.1:443` or zone-suffixed IPv6), PostgreSQL rejects `::inet` with `22P02` and triggers `500 AUDIT_LOG_FAILURE` on valid admin mutations.
- **Risk:** Residual PII retention violating erasure obligations, plus functional DoS on admin destination operations.
- **Recommended Action:** Anonymize `actor_email = NULL`, `ip_address = NULL`, `user_agent = NULL`, and redact `context_notes` + PII/secret JSONB fields (`email`, `phone`, `token`, `ipAddress`, `userAgent`) during Stage 1 anonymization; harden `recordAuditLog()` with `net.isIP()` validation + bounded UTF-8 control-char sanitization on `userAgent` before persistence.

#### `AMW-04` — Autonomous Worker Sweep Provenance & Missing Root-Account Verification Path
- **Severity:** High
- **Verified Evidence:**
  - [`audit_logs`](../../prisma/migrations/20261114000003_phase3_verification_audit/migration.sql#L133-L144) enforces `actor_account_id UUID NOT NULL` with `CONSTRAINT fk_audit_actor REFERENCES accounts(id) ON DELETE RESTRICT`.
  - [`audit_maintenance_role`](../../prisma/migrations/20261201000005_phase5_role_login_separation/migration.sql#L414-L420) holds **zero `SELECT` privilege on `accounts`** (verified by `42501` in `role_audit_maintenance.sql:93`).
  - [`tests/sql/roles/role_audit_maintenance.sql`](../../tests/sql/roles/role_audit_maintenance.sql#L17,L72) and [`tests/sql/verification_tests.sql`](../../tests/sql/verification_tests.sql#L259-L260) record sweep rows using `00000000-0000-4000-8000-000000000001` with `actor_role = 'super_admin'`.
- **Impact:** Because `audit_maintenance_login` cannot query `accounts`, the worker relies unconditionally on the Phase 1 seeded root system UUID existing untouched, and labeling `actor_role = 'super_admin'` conflates autonomous worker ticks with human super-admin actions if queries filter only by `actor_role`.
- **Risk:** If the root UUID is missing in an improperly bootstrapped DB, every maintenance ledger write fails FK validation (`23503`), potentially failing or masking sweeps if error handling isn't explicit; human vs. automated audit filtering loses clarity.
- **Recommended Action:** Keep `audit_logs.actor_account_id = '00000000-0000-4000-8000-000000000001'` (`actor_role = 'system'` or dedicated maintenance constant—noting `audit_logs.actor_role` is `VARCHAR(32)` without a `CHECK` constraint blocking `'system'`!—or `'super_admin'` paired with strict `action` namespacing `audit.telemetry_*`), verify system-account FK startup integrity cleanly without granting `SELECT ON accounts` (e.g., startup dry-run/health ledger or explicit FK `23503` fatal alert), and preserve `accounts` isolation.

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
        API["Express API Server"] -->|"adminPrisma (INSERT only)"| T_LEDGER[("audit_logs (Immutable)")]
        API -->|"adminPrisma (INSERT only)"| T_TELE[("audit_log_telemetry")]
    end

    subgraph "Dedicated Worker Runtime (Out-of-Band Process / CronJob)"
        W["Audit Maintenance Worker (src/workers/audit-maintenance)"]
        W -->|"1. Validate Env + Config"| ENV["Strict Audit Startup Guard (no app/auth/admin/direct URLs)"]
        W -->|"2. Acquire Lease (TTL + fencing token)"| REDIS[("Redis Lock Key (Cluster/Sentinel Safe)")]
        W -->|"3. auditPrisma (connection_limit=1..2, pg_try_advisory_xact_lock + SKIP LOCKED)"| T_TELE
        W -->|"4. Append Batch Provenance (only when >=1 row processed)"| T_LEDGER
        W -->|"5. E4-R1-R1 Safe Logging / Scrubbed Stderr Fallback"| LOGS["Pino Sanitized Logs / Metrics / DLQ"]
    end
```

### Design Specifications (Areas C & D)

1. **Worker Responsibilities & Strict Boundaries:**
   - **Included:**
     - **Stage 1 — Expired Telemetry PII Anonymization:** Select batches where `is_anonymized = FALSE AND retention_expires_at <= NOW()`; set `actor_email = NULL`, `ip_address = NULL`, `user_agent = NULL`, `context_notes = NULL`, `is_anonymized = TRUE`, `anonymized_at = NOW()`, and scrub configured PII keys from `previous_state_snapshot` / `new_state_snapshot` (preserving structural diff audit metadata where non-PII).
     - **Stage 2 — Post-Grace Anonymized Telemetry Purge (Optional / Flag-Gated):** Once `is_anonymized = TRUE AND anonymized_at <= NOW() - purgeGraceInterval` (and archival prerequisite met if enabled), delete expired extension shells from `audit_log_telemetry` without touching `audit_logs`.
     - **Explicit GDPR Erasure Anonymization:** Consume bounded erasure targets (when wired) to scrub matching `audit_log_telemetry` rows immediately ahead of natural TTL expiration.
     - **Sweep Provenance Recording:** Insert bounded summary entries into `audit_logs` (`entity_type = 'audit_telemetry_batch'`, `action = 'audit.telemetry_anonymize_batch' | 'audit.telemetry_purge_batch' | 'audit.erasure_anonymize'`, `actor_account_id = '00000000-0000-4000-8000-000000000001'`), **strictly only when work was performed** (preventing empty-poll log bloat every tick).
   - **Explicitly Excluded:** Zero HTTP request serving, zero mutation/deletion of `audit_logs`, zero reads of `accounts` / `credentials` / `destinations`, zero DDL execution, zero fallback onto module singletons (`src/lib/db.ts` `prisma` / `authPrisma` / `adminPrisma`).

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
   - Ledger entry written inside the **same transaction** as the mutated batch (or summarizing committed `auditLogId` counts/min-max range per run without writing `actor_email`/`ip_address` into `audit_logs`!): if the batch rolls back, no false ledger entry commits; if it commits, ledger + telemetry update commit atomically.

---

## 8. Database Permission Requirements

### Verification Against Existing Phase 4–6 Grants

No broad permission expansion is required or advisable for Stage 1 & Stage 2 core sweeps:

| Relation / Privilege | Current Grant on `audit_maintenance_login` (via `audit_maintenance_role`) | Required by Worker? | Justification & Security Boundary |
|---|---|---|---|
| `audit_logs` (`SELECT`, `INSERT`) | **YES** (Verified `000005:L418`) | **YES** | Appends sweep execution provenance ledger entries; reads recent cursor/stats if needed. |
| `audit_logs` (`UPDATE`, `DELETE`) | **NO** (`42501` + `trg_audit_logs_immutable`) | **NO — MUST STAY DENIED** | Immutability guarantees forensic history cannot be altered even upon worker compromise. |
| `audit_log_telemetry` (`SELECT`, `UPDATE`, `DELETE`) | **YES** (Verified `000005:L419`) | **YES** | Selects expired batch IDs, nulls PII columns on anonymization, deletes post-grace purged rows. |
| `audit_log_telemetry` (`INSERT`) | **NO** (`42501` verified) | **NO — MUST STAY DENIED** | Worker must never fabricate raw audit telemetry events. |
| `v_domain_audit_logs` (`SELECT`) | **YES** (Verified `000005:L420`) | **Optional** | Enables safe composite verification queries in tests/audits without reading core domain tables. |
| `accounts`, `account_security_credentials`, `destinations`, `destination_locations` | **NO** (`42501` verified) | **NO — MUST STAY DENIED** | Total blast-radius containment: worker never sees passwords, PII on active `accounts`, or restricted coordinates. |
| Schema `public` `CREATE` / DDL | **NO** (`42501` verified) | **NO — MUST STAY DENIED** | All future schema/index additions (e.g., purge index, JSONB scrub checkpoint or optional batch cursor table) **must** deploy solely via `migration_owner` (`DIRECT_URL`). |
| `pg_try_advisory_xact_lock` / `hashtext` | Default `PUBLIC` execution in `pg_catalog` | **YES** | Built-in lock function needs zero elevated privileges and releases safely at transaction end. |

> [!NOTE]
> **Future Optional Column-Level Tightening (Low Priority Enhancement):** Currently `audit_maintenance_role` holds table-wide `UPDATE` on `audit_log_telemetry`. A future defense-in-depth hardening migration (`migration_owner`) may narrow `UPDATE` specifically to columns `(actor_email, ip_address, user_agent, previous_state_snapshot, new_state_snapshot, context_notes, is_anonymized, anonymized_at)` so `retention_expires_at` cannot be rewritten forward even under worker compromise.

---

## 9. Failure Recovery, Retry, Dead-Letter & Observability Design

### Retry, Backoff & Failure Containment

```mermaid
flowchart TD
    B["Start Micro-Batch (max 500 rows)"] --> EX["Execute TX: SKIP LOCKED + Anonymize/Purge + Ledger"]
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
   - **Non-Retryable Fatal Configuration / Auth Errors:** Missing/invalid `DATABASE_AUDIT_URL`, invalid role identity (`verifyConnectedRuntimeRoleIdentity`), permission denied (`42501`), FK missing system actor (`23503`). Fail fast immediately (`exit 1`) without retry storms.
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
| **2. Authorization & Privilege Boundaries** | Live PG 16 (`TEST_AUDIT_DATABASE_URL` = `audit_maintenance_login` & `TEST_ADMIN_DATABASE_URL`) | Run real worker repository methods connected as `audit_maintenance_login`: verify Stage 1 anonymization `UPDATE`, Stage 2 `DELETE`, and sweep ledger `audit_logs INSERT` succeed; assert **`42501`** denial if worker attempts `audit_log_telemetry INSERT`, `audit_logs UPDATE/DELETE`, or reading `accounts`, `account_security_credentials`, `destinations`, or `destination_locations`; assert server identity `current_user = 'audit_maintenance_login'`, `rolsuper = false`. |
| **3. Concurrent Worker Execution & Locking** | Live PG 16 + Live Redis (`TEST_REDIS_DB=15`) | Spawn 2–4 parallel worker invocations (`Promise.all` against overlapping expired telemetry rows): verify Redis lease (`SET NX PX` + Lua token check) grants execution to strictly 1 leader and skips others gracefully; verify DB `pg_try_advisory_xact_lock` + `FOR UPDATE SKIP LOCKED` prevents double-anonymization/deadlock (`40P01`) even when Redis lease is bypassed or disabled (`NOOP`/partition test). |
| **4. Duplicate Processing & Idempotency** | Live PG 16 | Execute worker twice consecutively on identical dataset: Run 1 anonymizes `N` expired rows and logs `audit.telemetry_anonymize_batch`; Run 2 processes `0` rows, leaves `anonymized_at` untouched on already-anonymized rows, emits **no** redundant sweep ledger entry, and exits cleanly. |
| **5. Retention Window & Archival/Purge Correctness** | Live PG 16 | Seed 4 telemetry cohorts (unexpired `< 90d`, expired un-anonymized `>= 90d`, anonymized inside purge grace window, anonymized past purge grace window): assert ONLY cohort 2 transitions `is_anonymized = TRUE` (nulling `actor_email`, `ip_address`, `user_agent`, `context_notes`, PII snapshot keys); ONLY cohort 4 deletes from `audit_log_telemetry`; **all 4 rows remain intact in `audit_logs`** and readable cleanly via `v_domain_audit_logs`. |
| **6. GDPR Erasure Anonymization Correctness** | Live PG 16 | Invoke explicit erasure handler for `actor_email` / target actor before 90-day expiration: verify immediate scrubbing across all matching non-expired telemetry rows without affecting unrelated accounts or mutating `audit_logs`. |
| **7. Retry, Backoff & Partial Batch / Poison Recovery** | Unit + Fault-Injected PG/Redis Integration | Inject transient `40P01` / `55P03` / `ECONNRESET` failing twice before succeeding on attempt 3 -> verify exponential backoff with jitter & clean completion; inject single poison row inside a 10-row batch -> verify batch bisection isolates poison `auditLogId`, healthy 9 rows commit, cycle proceeds cleanly, and exit/alert flags report partial-failure quarantine accurately. |
| **8. Sensitive-Data Redaction & E4-R1-R1 Log Isolation** | Unit + Fault-Injection | Seed telemetry with sensitive canary emails (`CanaryEmail_999`), IPs (`203.0.113.77`), User-Agents (`CanaryUA_888`), DB URLs, Redis URLs, and inject throwing/revoked-Proxy `logger.error`/`logger.fatal` during worker failure -> assert **zero** PII, credentials, URLs, or tokens appear in Pino logs, DLQ records, or `process.stderr` fallback, and primary errors remain preserved. |
| **9. Graceful Startup Rollback & Shutdown Drain** | Unit + Integration | Trigger `SIGTERM`/`SIGINT` mid-cycle during an active micro-batch -> assert in-flight batch completes/commits cleanly (no half-updated batch without ledger), next batch is not started, Redis lease is released atomically via token Lua script, `auditPrisma` + Redis close within bounded timeouts, and process exits cleanly without `unhandledRejection` or orphaned connections. |
| **10. Ingress Metadata Validation (`DestinationService`)** | Unit + PG Integration | Pass malformed `ipAddress` (`"bad-ip:999"`, `"unknown"`, `""`) and control-char `userAgent` into `recordAuditLog()` -> confirm `net.isIP()` guards prevent `22P02` `::inet` failures from falsely crashing valid admin requests while recording scrubbed/valid IP & sanitized User-Agent cleanly. |

---

## 11. Staged Implementation Roadmap

Execute subsequent implementation tasks cleanly in dependency order without weakening existing runtime guarantees:

1. **Stage 1 (`TASK 02-B3-B`) — Config, Env Validation, Pool Budget & Ingestion Safety:**
   - Add optional `DATABASE_AUDIT_URL` + `AUDIT_TELEMETRY_RETENTION_DAYS` (default `90`) + `AUDIT_TELEMETRY_PURGE_GRACE_DAYS` in `src/config/postgres-url.ts` and `src/config/env.ts` (strictly keeping `DATABASE_AUDIT_URL` optional for web API nodes so existing web deployments don't break unless configured as worker).
   - Implement strict `validateAuditWorkerPostgresEnvironment()` requiring canonical `audit_maintenance_login`, TLS, bounded `connection_limit` (`1..2`), and rejecting `app`/`auth`/`admin`/`migration_owner`/superusers.
   - Update `DestinationService.recordAuditLog()` (`destination.service.ts:72-100`) to read configurable `AUDIT_TELEMETRY_RETENTION_DAYS`, validate `net.isIP()` prior to `::inet`, sanitize `userAgent`, and align `src/types/domain/audit.types.ts`.

2. **Stage 2 (`TASK 02-B3-C`) — Schema Index & Optional Column-Grant Hardening Migration (Strictly via `migration_owner` / `DIRECT_URL`):**
   - Replace/add `idx_telemetry_expiry_batch (retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE` and add `idx_telemetry_anonymized_purge (anonymized_at, audit_log_id) WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL`.
   - Evaluate narrowing `audit_maintenance_role` `UPDATE` grant to explicit privacy columns only (preventing extension of `retention_expires_at`), and validate via `test:sql:migrations -- --phase=verify` + `test:sql`.

3. **Stage 3 (`TASK 02-B3-D`) — Core Audit Maintenance Worker & Coordination Implementation:**
   - Create isolated worker module under `src/workers/audit-maintenance/` (lifecycle controller inheriting `E4-R1-R1` logger isolation & graceful `SIGTERM` drain, repository layer using `auditPrisma` + `verifyConnectedRuntimeRoleIdentity(..., "audit", ...)`, Redis fencing lease Lua scripts reusing existing `src/server/redis/`, Stage 1 anonymization + Stage 2 purge + GDPR erasure handler, exponential backoff + batch bisection DLQ).
   - Add `worker:audit` script entrypoint without coupling worker boot into web `src/server/index.ts`.

4. **Stage 4 (`TASK 02-B3-E`) — Full Multi-Role CI Integration Tests & Operational Runbook:**
   - Implement live PostgreSQL + Redis worker integration suite (`TEST_AUDIT_DATABASE_URL` + `TEST_REDIS_DB=15`) covering concurrency races, idempotency, poison-row recovery, `42501` isolation, PII/secret redaction, and shutdown drain; integrate into `.github/workflows/database-integration.yml` and update `docs/architecture/database-setup.md` runbook.

---

## 12. Production-Readiness Assessment & Mandatory Restrictions Attestation

### Explicit Production-Readiness Gate Checklist
| Gate Requirement | Current Status | Blocking Task |
|---|---|---|
| Dedicated least-privilege SQL identity (`audit_maintenance_login`) & immutable ledger triggers | **PASS** (Phase 4–6 Verified) | Done |
| Live SQL role tests verifying `42501` isolation across all 5 `LOGIN` roles in CI | **PASS** | Done |
| Environment & strict role identity validation for `DATABASE_AUDIT_URL` (`auditPrisma`) | **MISSING** | `TASK 02-B3-B` |
| Alignment of 90-day retention policy & safe `::inet` / `user_agent` ingestion validation | **MISSING** | `TASK 02-B3-B` |
| Partial batch keyset & anonymized-purge indexes on `audit_log_telemetry` | **MISSING** | `TASK 02-B3-C` |
| Bounded-batch, PgBouncer-safe concurrency locking & idempotent worker implementation | **MISSING** | `TASK 02-B3-D` |
| Poison-batch bisection, DLQ telemetry & PII/secret-free observability + shutdown drain | **MISSING** | `TASK 02-B3-D` |
| Automated Vitest PG + Redis integration & chaos concurrency suite in CI | **MISSING** | `TASK 02-B3-E` |

**Overall Production Verdict:** Keep `audit_maintenance_login` provisioned and isolated in SQL migrations, **do not enable autonomous retention scheduling in production** until Gates 3–8 (`TASK 02-B3-B` through `TASK 02-B3-E`) pass verification in CI.

### Read-Only Audit Compliance Attestation
Verified for **TASK 02-B3-A**:
1. **No database schemas or Prisma migrations** (`prisma/schema.prisma`, `prisma/migrations/**`) were modified.
2. **No database roles, grants, triggers, views, or ownership rules** were created or altered.
3. **No hosted PostgreSQL or Redis instances** were accessed, queried, or modified.
4. **No application source code (`src/**`), tests (`tests/**`), production configs, or `.env` secrets** were modified or exposed.
5. **Only [`docs/audits/TASK-02-B3-A-audit-maintenance-worker-architecture-audit.md`](./TASK-02-B3-A-audit-maintenance-worker-architecture-audit.md)** was created on branch `feat/task-12-destination-verification`, leaving `main` untouched.
