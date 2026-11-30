# TASK 12.2 — Verification Backend Foundation & Design-to-Code Gap Analysis

## 1. Executive Summary

This document establishes the official Design-to-Code Gap Analysis for **Task 12.2: Verification Backend Foundation**. It systematically evaluates the approved Stage A Destination Verification architecture (`docs/architecture/destination-verification-workflow.md` v1.9.0 and `docs/architecture/destination-verification-authorization-matrix.md` v1.9.0, established in Task 12.1-R9 baseline commit `41b681f1a973a19a1d3e2a349c2c45c5d99b98b5`) against the current production codebase of My Travelroad (`muhammedthanzeel93-cloud/My-Travelroad` on branch `feat/task-12-destination-verification`).

### 1.1 Scope and Execution Boundaries
In strict adherence to the project execution directives:
- **Phase 1 Only:** This deliverable is documentation-only.
- **Zero Schema Modifications:** `prisma/schema.prisma` remains completely unmodified in this phase.
- **Zero Database Migrations:** No migration files or SQL DDL statements are created or applied to PostgreSQL.
- **Zero Backend Routes or Services:** No verification endpoints, service methods, or business logic are introduced in this phase.
- **Stopping Invariant:** Phase 2 implementation will not begin until this gap analysis is formally reviewed and approved.

### 1.2 Summary of Readiness Metrics
An exhaustive evaluation of the 45 discrete verification architectural requirements against current repository primitives yields the following readiness distribution:

| Classification | Count | Percentage | Primary Architectural Areas |
|---|---|---|---|
| **`SUPPORTED`** | 10 | 22.2% | Core relational models (`destination_verifications`, `verification_evidence`, `verification_records`), RBAC middleware (`requireRole`), JWT/session authentication, discrete role boundaries, fail-closed audit log schema (`AuditLog`, `AuditLogTelemetry`), interactive transaction patterns, private coordinate privacy projection. |
| **`PARTIALLY_SUPPORTED`** | 15 | 33.3% | Container JSONB field tracking, evidence submitter Four-Eyes check (schema-supported, runtime-unimplemented), verification record fields, cascade deletion behavior, assigned curator check, public API response projection, optimistic locking primitives (`updatedAt`), audit logging reuse (private method requiring extraction). |
| **`NOT_SUPPORTED`** | 16 | 35.6% | Module G API endpoints (40–46), verification Zod schemas, verification domain types, verification service classes, 11 verification-specific error codes, direct S3/R2 presigned upload ticket validation engine, atomic content-drift integration in `DestinationService`, read-time expiration query engine. |
| **`FUTURE_DEPENDENCY`** | 4 | 8.9% | Destination author Four-Eyes enforcement (`created_by` / `author_id` absent from `destinations`), moderation-originated safety flag system & interlock (external moderation domain), database-enforced append-only immutability vs. parent cascade deletion resolution, public contributor claim submissions (Stage B/C). |

```mermaid
pie title Task 12.2 Readiness Distribution (45 Discrete Requirements)
    "SUPPORTED" : 10
    "PARTIALLY_SUPPORTED" : 15
    "NOT_SUPPORTED" : 16
    "FUTURE_DEPENDENCY" : 4
```

---

## 2. Existing Implementation Inventory

A source-code inspection of the repository was conducted to baseline the existing infrastructure against verification domain requirements.

### 2.1 Database Models and Schema (`prisma/schema.prisma`)
The existing schema contains foundational verification entity definitions established during Task 10/11 database modeling:

1. **`Destination` (`destinations`, lines 138–165):**
   - Core entity with `id` (UUID), `slug`, `title`, `shortDescription`, `fullDescription`, `primaryCategoryId`, `publicationStatus` (`draft`, `published`, `archived`), `createdAt`, `updatedAt`, `publishedAt`.
   - Relations: `verification` (`DestinationVerification?`), `verificationRecords` (`VerificationRecord[]`), `location` (`DestinationLocation?`).
   - **Absence:** Lacks an authorship column (`created_by` or `author_id` referencing `accounts`).

2. **`DestinationVerification` (`destination_verifications`, lines 256–275):**
   - Unique 1:1 container with `id` (UUID), `destinationId` (UUID, unique), `overallStatus` (varchar(32), default `'unverified'`), `assignedCuratorId` (UUID, nullable), `lastAuditedAt` (timestamptz), `nextAuditDueAt` (timestamptz), `fieldStatuses` (JSONB, default `'{}'`), `curatorQueueNotes` (text), `createdAt`, `updatedAt`.
   - Relations: `destination` (FK with `onDelete: Cascade`), `assignedCurator` (FK to `Account` with `onDelete: SetNull`), `evidence` (`VerificationEvidence[]`), `records` (`VerificationRecord[]`).
   - **Absence:** Lacks dedicated moderation incident tracking.

3. **`VerificationEvidence` (`verification_evidence`, lines 277–295):**
   - Attached proof records with `id` (UUID), `verificationId` (UUID, FK with `onDelete: Cascade`), `evidenceType` (varchar(50)), `documentUrl` (text, nullable), `sourceOrganization` (varchar(150)), `officialReferenceCode` (varchar(100), nullable), `notes` (text, nullable), `submittedBy` (UUID, FK to `Account` with `onDelete: Restrict`), `submittedAt` (timestamptz).
   - Relations: `verification` (`DestinationVerification`), `submitter` (`Account`), `records` (`VerificationRecord[]`).
   - **Schema Capability:** `submittedBy` provides schema-level attribution of evidence ownership.
   - **Absence:** Lacks private S3/R2 object storage metadata columns (`storage_key`, `file_size_bytes`, `mime_type`, `checksum_sha256`, `version_id`).

4. **`VerificationRecord` (`verification_records`, lines 297–320):**
   - Historical ledger entries with `id` (UUID), `verificationId` (UUID, FK with `onDelete: Cascade`), `destinationId` (UUID, FK with `onDelete: Cascade`), `field` (varchar(50)), `status` (varchar(32), default `'unverified'`), `verifiedBy` (UUID, FK to `Account` with `onDelete: Restrict`), `evidenceId` (UUID, nullable, FK with `onDelete: SetNull`), `verifiedValueSnapshotHash` (varchar(64), nullable), `confidenceLevel` (varchar(50)), `notes` (text, nullable), `timestamp` (timestamptz, default `now()`), `validUntil` (timestamptz, nullable).
   - **Cascade Deletion Behavior:** Has `onDelete: Cascade` referencing both `destinations` and `destination_verifications`.

5. **`AuditLog` & `AuditLogTelemetry` (`audit_logs`, lines 347–381):**
   - Implements two-table audit logging architecture. `AuditLog` captures `actorAccountId`, `actorRole`, `action`, `entityType`, `entityId`, `timestamp`. `AuditLogTelemetry` captures `actorEmail`, `ipAddress` (inet), `userAgent`, `previousStateSnapshot` (JSONB), `newStateSnapshot` (JSONB), `contextNotes`, `retentionExpiresAt`, `isAnonymized`.

### 2.2 Server Architecture and Route Hierarchy (`src/server/`)
1. **Root API Router (`src/server/routes/index.ts`):**
   - Mounts `/health` (`createHealthRouter`), `/auth` (`createAuthRouter`), `/destinations` (`createDestinationRouter`), and `/admin/destinations` (`createAdminDestinationRouter`).
   - **Absence:** Does not mount `/admin/verification` (`Module G`).

2. **Destination Service (`src/server/destinations/destination.service.ts`):**
   - Production-tested service handling draft creation, metadata updates, publication lifecycle transitions (`publish`, `archive`), opening hours upsert, spatial radius/bounding-box search, 3-tier coordinate privacy projection, and transactional audit logging.
   - **Audit Logging Visibility:** Line 40 defines `private async recordAuditLog(...)`. Because this method is `private` to `DestinationService`, it **cannot be called directly** by an external verification service without refactoring into a shared abstraction.
   - **Content Drift Detection:** `updateDestination` (line 1058) and `upsertOpeningHours` (line 1335) update destination facts inside a transaction with pessimistic locking (`FOR UPDATE`), but **currently contain zero verification invalidation logic**. They do not query `destination_verifications`, do not compare snapshot hashes, and do not update `field_statuses`.

3. **Authentication & Authorization Middleware (`src/server/middleware/`):**
   - `authenticate.ts`: Validates Bearer access tokens and HttpOnly session cookies via Redis token family tracking, attaching `AuthenticatedPrincipal` (`accountId`, `email`, `role`, `status`, `emailVerified`) to `req.auth`.
   - `authorize.ts`: Enforces discrete RBAC via `requireRole(...allowedRoles)`. Adheres to Zero Implicit Inheritance. Supports `requireEmailVerified()` and `requireAccountStatus()`.
   - `error-handler.ts`: Central Express error handling middleware parsing Zod validation errors, custom `AppError` instances, and Prisma exceptions into standardized JSON envelopes matching `api-architecture.md`.

4. **Error Taxonomy (`src/server/errors/error-codes.ts`):**
   - Standard error codes: `BAD_REQUEST`, `AUTHENTICATION_REQUIRED`, `INVALID_CREDENTIALS`, `TOKEN_EXPIRED`, `TOKEN_INVALID`, `TOKEN_REPLAY_DETECTED`, `SESSION_REVOKED`, `FORBIDDEN_ACCESS`, `EMAIL_VERIFICATION_REQUIRED`, `ACCOUNT_SUSPENDED`, `ACCOUNT_DEACTIVATED`, `RESOURCE_NOT_FOUND`, `DUPLICATE_RESOURCE`, `ACCOUNT_LOCKED`, `VALIDATION_FAILED`, `COORDINATE_PRIVACY_RESTRICTED`, `RATE_LIMIT_EXCEEDED`, `AUDIT_LOG_FAILURE`, `INTERNAL_SERVER_ERROR`, `SERVICE_UNAVAILABLE`.
   - **Absence:** Lacks all 11 verification-specific error codes defined in the architecture.

5. **Redis Architecture (`src/server/redis/`):**
   - Manages refresh token sessions (`session.store.ts`), sliding window rate limiting (`rate-limiter.ts`), and atomic Lua scripts (`lua-scripts.ts`).
   - **Absence:** Lacks direct-to-S3/R2 presigned upload ticket storage (`upload_ticket:{ticketId}`) and associated atomic `GETDEL` validation helpers.

---

## 3. Approved Workflow Requirements

### 3.1 Complete Canonical Field Inventory (8 Facts vs. 4 Core Facts)
The approved architecture (`docs/architecture/destination-verification-workflow.md` Section 3) defines **eight discrete canonical verification fields**. Each field is evaluated independently:

| # | Canonical Field Identifier (`field`) | Underlying Target Data Model | Evidence Requirement | Mandatory / Recommended Validity TTL | Core vs. Non-Core Classification |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **1** | `location_coordinates` | `destination_locations.coordinates`, altitude, accuracy | **Mandatory Evidence** (`on_site_gps_track`, `field_survey_sheet`, `official_website`) | Permanent (No mandatory expiry; NULL `validUntil` permitted) | **Core Fact** (Required for aggregate `verified` status) |
| **2** | `opening_hours` | `destination_opening_hours.weeklySchedule`, seasonal | **Discretionary** (Evidence preferred; on-site inspection permitted) | **Recommended**: 12 Months (NULL permitted for `always_open`) | **Core Fact** (Required for aggregate `verified` status) |
| **3** | `entry_fees` | `destination_opening_hours.feeStructure`, policy | **Mandatory Evidence** (`department_circular`, `government_gazette`, `official_website`) | **MANDATORY**: 12 Months (Fiscal tariff review; NULL permitted only if `free`) | **Core Fact** (Required for aggregate `verified` status) |
| **4** | `governing_authority` | Legal custodian (Forest Dept, DTPC, ASI, Panchayat) | **Mandatory Evidence** (`government_gazette`, `department_circular`) | Permanent (No mandatory expiry; NULL `validUntil` permitted) | **Core Fact** (Required for aggregate `verified` status) |
| **5** | `safety_advisories` | `destination_opening_hours.advisoryNote`, restrictions | **Mandatory Evidence** (`department_circular`, `government_gazette`, `curator_affidavit`) | **MANDATORY**: 6 Months (Pre-monsoon hazard review; NULL prohibited) | **Non-Core Fact** (Seasonal advisory; does not block initial `verified`, but forces `needs_update` if expired) |
| **6** | `accessibility` | Physical accessibility, wheelchair/pathway info | **Discretionary** (On-site survey preferred; notes mandatory if omitted) | **Recommended**: 24 Months | **Non-Core Fact** (Optional fact) |
| **7** | `contact_info` | Official phone numbers, email, managing office | **Discretionary** (Direct telephone/in-person check permitted) | **Recommended**: 12 Months | **Non-Core Fact** (Optional fact) |
| **8** | `historical_facts` | Heritage background, monuments, ASI status | **Mandatory Evidence** (`government_gazette`, `official_website`, `curator_affidavit`) | Permanent (No mandatory expiry) | **Non-Core Fact** (Optional fact) |

#### Distinction Between Core Facts and Non-Core Facts
- **The Core Facts:** Exactly four fields constitute the core verification threshold:
  $$\text{coreFields} = [\text{'location\_coordinates'}, \text{'opening\_hours'}, \text{'entry\_fees'}, \text{'governing\_authority'}]$$
- **Aggregate Threshold Behavior:**
  - To attain the container-level aggregate status of `'verified'`, **all 4 core facts must be certified as `'verified'`** (`coreVerifiedCount == 4`), and zero certified facts may be expired (`needsUpdateCount == 0`).
  - Non-core facts (`safety_advisories`, `accessibility`, `contact_info`, `historical_facts`) are optional: if they remain `'unverified'`, they **do not prevent** the container from reaching `'verified'`.
  - However, if a non-core fact *has been verified* and subsequently expires (`validUntil < now()`), it transitions to `'needs_update'`, which **degrades the entire container** to `'needs_update'` (Step 9).
  - Furthermore, if any field (core or non-core) is flagged as `'disputed'`, it **locks the entire container** to `'flagged'` (Step 2).

### 3.2 Canonical Aggregate Status Algorithm (`ComputeOverallVerificationStatus`)
Container status on `destination_verifications.overall_status` must be computed deterministically using the approved Task 12.1-R9 ordered algorithm from `docs/architecture/destination-verification-workflow.md` Section 3.3:

```text
Algorithm: ComputeOverallVerificationStatus(fieldStatuses, validUntilMap, moderationFlagActive)
---------------------------------------------------------------------------------------------
1. If moderationFlagActive IS TRUE:
     RETURN 'flagged'   // Active moderation safety hold takes strict precedence

2. If ANY field in fieldStatuses == 'disputed':
     RETURN 'flagged'   // Active factual verification dispute locks container to 'flagged'

3. Let coreFields = ['location_coordinates', 'opening_hours', 'entry_fees', 'governing_authority']

4. For each field in fieldStatuses:
     If fieldStatuses[field] == 'verified'
        AND validUntilMap[field] IS NOT NULL
        AND validUntilMap[field] < CURRENT_TIMESTAMP:
       effectiveFieldStatus[field] = 'needs_update'
     Else:
       effectiveFieldStatus[field] = fieldStatuses[field]

5. Let verifiedCount = count(fields where effectiveFieldStatus == 'verified')
6. Let needsUpdateCount = count(fields where effectiveFieldStatus == 'needs_update')
7. Let coreVerifiedCount = count(coreFields where effectiveFieldStatus == 'verified')

8. If coreVerifiedCount == 4 AND needsUpdateCount == 0:
     RETURN 'verified'

9. If needsUpdateCount > 0:
     RETURN 'needs_update'

10. If verifiedCount > 0:
     RETURN 'partially_verified'

11. If ANY field in fieldStatuses == 'in_review':
     RETURN 'in_review'

12. RETURN 'unverified'
```

#### Precedence Invariants & Reachability Rules
1. **Strict Ordering:**
   - Active moderation flags (Step 1) and factual disputes (Step 2) take unconditional precedence over certified facts.
   - Core certification (Step 8: `coreVerifiedCount == 4 && needsUpdateCount == 0`) takes precedence over staleness (Step 9).
   - Staleness (Step 9: `needsUpdateCount > 0`) takes strict precedence over partial verification (Step 10: `verifiedCount > 0`).
   - Partial verification (Step 10: `verifiedCount > 0`) takes strict precedence over in-review status (Step 11).
2. **`verifiedCount` vs. `coreVerifiedCount`:**
   - `coreVerifiedCount` counts only the 4 core fields.
   - `verifiedCount` counts any of the 8 canonical fields. If non-core facts (e.g. `accessibility` or `safety_advisories`) are verified while only 2 core facts are verified, `coreVerifiedCount = 2` and `verifiedCount = 4`. The container evaluates to `'partially_verified'` (Step 10).
3. **TR-13 Two-Phase Resolution Exit Reachability:**
   - In a TR-13 curator resolution, the target disputed field is transitioned to either `'verified'` or `'in_review'`.
   - If `moderationFlagActive == TRUE` or another field in `updatedFieldStatuses` remains `'disputed'`, the container remains `'flagged'`.
   - When both holds are clear, the container exits `'flagged'` into one of four reachable states: `'verified'`, `'partially_verified'`, `'needs_update'`, or `'in_review'`.
   - Step 12 (`'unverified'`) is unreachable following TR-13 exit because `updatedFieldStatuses` is guaranteed to contain at least one field in `'verified'` or `'in_review'`, but Step 12 is preserved as the foundational fallback for initial draft containers (TR-01).

---

## 4. Moderation Domain Ownership & Safety Separation

A key architectural finding of this gap analysis is the necessity of maintaining strict domain separation between **factual verification** and **moderation safety**:

### 4.1 Domain Separation Architectural Principles
- **Verification Domain (Curators):** Curators investigate factual claims against documentary evidence. They have jurisdiction over verification fields and verification disputes.
- **Moderation Domain (Moderators):** Moderators investigate user safety reports, community guidelines violations, abusive content, and legal injunctions.
- **Jurisdiction Boundary:** Curators have **zero jurisdiction** over moderation flags and **zero access** to moderation incident workflows. Moderators have **zero access** to administrative verification routes (`/api/v1/admin/verification/*`).

### 4.2 Current Schema Capability vs. Proposed Integration
- **Current Schema:** Neither `destinations` nor `destination_verifications` contains a column or relation representing active moderation incidents.
- **Analysis of Proposed Schema Mutation:** Adding `moderation_flag_active BOOLEAN` to `destination_verifications` is **not an approved Stage A architecture decision**. Doing so would conflate moderation incident state into the verification container.
- **Architectural Requirement:** Verification status aggregation must consume moderation state via an external interface or lookup service:
  $$\text{moderationFlagActive} = \text{await moderationService.isDestinationFlagged}(destinationId)$$
  Until a dedicated moderation incidents subsystem is designed and implemented, this remains an external **`FUTURE_DEPENDENCY`**.

### 4.3 Dual-Resolution Invariant and Error Disentanglement
When a destination is flagged, it can only exit `'flagged'` if both independent authorities clear their respective flags:
1. `moderationFlagActive === false` (cleared by a moderator via the moderation domain).
2. Zero fields remain `'disputed'` in `updatedFieldStatuses` (cleared by a curator via TR-13).

#### Error Code Separation:
- `409 ACTIVE_MODERATION_FLAG_EXISTS`: Emitted strictly if an API operation attempts to clear a container hold while a moderation safety flag remains active.
- `409 VERIFICATION_CONFLICT`: Emitted strictly if an API operation attempts an invalid container transition while verification fields remain disputed.
- Resolving a field while another field remains disputed is a valid partial resolution: the field is updated, the container remains `'flagged'`, and the request succeeds with `200 OK` (no error code emitted).

---

## 5. Audit Logging Architecture & Reuse Analysis

### 5.1 Inspection of Existing Implementation
Inspection of `src/server/destinations/destination.service.ts` line 40 reveals:
```typescript
private async recordAuditLog(
  tx: Prisma.TransactionClient,
  params: {
    actor: AuthenticatedPrincipal;
    action: string;
    entityType: string;
    entityId: string;
    previousState?: Record<string, unknown> | null;
    newState?: Record<string, unknown> | null;
    contextNotes?: string | null;
    reqContext?: RequestAuditContext;
  }
): Promise<void>
```

### 5.2 Reuse Gap Analysis
- **Visibility Restriction:** `recordAuditLog` is marked `private` within `DestinationService`. It cannot be imported or called by an external `VerificationService`.
- **Classification:** `PARTIALLY_SUPPORTED`. The underlying schema models (`AuditLog`, `AuditLogTelemetry`) and SQL insert logic exist and are robust, but the implementation is coupled to `DestinationService`.

### 5.3 Recommended Architecture for Phase 2
To support verification mutations without code duplication or security compromises:
1. **Extraction of Shared Audit Service:** Extract the audit logging logic into a shared service or persistence helper (e.g. `src/server/audit/audit.service.ts` or `src/lib/audit.ts`).
2. **Transactional Participation Invariant:** The shared method must accept `tx: Prisma.TransactionClient` to ensure that audit writes execute within the **same interactive database transaction** as the associated verification state change.
3. **Fail-Closed Semantics:** If audit log persistence fails for any reason (e.g. database error), the transaction must roll back entirely and throw `500 AUDIT_LOG_FAILURE`.

---

## 6. Append-Only Records vs. Cascade Deletion Conflict

### 6.1 Relational Architecture in `prisma/schema.prisma`
Lines 311–312 define the relations for `VerificationRecord`:
```prisma
model VerificationRecord {
  ...
  verification DestinationVerification @relation(fields: [verificationId], references: [id], onDelete: Cascade, onUpdate: Cascade, map: "fk_records_verification")
  destination  Destination             @relation(fields: [destinationId], references: [id], onDelete: Cascade, onUpdate: Cascade, map: "fk_records_destination")
  ...
}
```

### 6.2 The Immutability Trigger Conflict
- **The Proposal:** Install a PostgreSQL trigger function (`trg_prevent_verification_record_mutation`) that raises an exception on `BEFORE UPDATE OR DELETE ON verification_records`.
- **The Conflict:** If a parent `Destination` is deleted, PostgreSQL propagates foreign-key cascade deletions to `destination_verifications` and `verification_records`.
- When PostgreSQL executes the cascading `DELETE` on `verification_records`, the `BEFORE DELETE` trigger fires and raises an exception.
- **Consequence:** The entire transaction aborts with an integrity constraint violation. **Parent destination deletion is completely blocked from succeeding.**

### 6.3 Lifecycle & Retention Analysis
To resolve this architectural conflict, three layers must be distinguished:

| Layer | Definition | Implementation in My Travelroad |
|---|---|---|
| **Application-Level Append-Only Enforcement** | Service layer never exposes `update` or `delete` operations for `verification_records`. It only issues `create` operations. | **Mandatory for Phase 2:** `VerificationService` exposes only append methods. |
| **Database-Enforced Immutability** | Database triggers or table privileges forbid mutations. | **Requires Resolution:** Cannot install a blanket `BEFORE DELETE` trigger without breaking parent cascading deletes. |
| **Retention and Deletion Policy** | Regulatory retention requirements mandate preserving compliance history even if a destination is removed. | **Recommended Lifecycle Strategy:** Enforce **soft deletion** on `destinations` (e.g. `publication_status = 'archived'`). If hard deletion is ever permitted, change foreign-key cascade to `onDelete: Restrict` so child audit trails must be explicitly archived or detached by a privileged compliance routine. |

> [!NOTE]
> No database migration or trigger implementation is authorized in this task. This analysis establishes the design requirements for Phase 2 migration planning.

---

## 7. Atomic Content-Drift Integration Analysis (Task 11 Integration)

The approved Task 12.1 architecture mandates that whenever a destination's canonical facts are updated via Task 11 administrative endpoints, affected verification fields must be evaluated for **content drift**:

### 7.1 Field Mapping Matrix
The table below maps administrative mutation inputs from `DestinationService` to the corresponding canonical verification fields:

| Destination Mutation Endpoint / Method | Mutated Data Fields | Affected Canonical Verification Field |
|---|---|---|
| `PATCH /api/v1/admin/destinations/:id` (`updateDestination`) | `destination_locations.coordinates`, `altitude_meters`, `accuracy_meters`, `formatted_address` | `location_coordinates` |
| `PUT /api/v1/admin/destinations/:id/opening-hours` (`upsertOpeningHours`) | `destination_opening_hours.weekly_schedule`, `seasonal_notes`, `type` | `opening_hours` |
| `PUT /api/v1/admin/destinations/:id/opening-hours` (`upsertOpeningHours`) | `destination_opening_hours.entry_fee_policy`, `fee_structure` | `entry_fees` |
| `PUT /api/v1/admin/destinations/:id/opening-hours` (`upsertOpeningHours`) | `destination_opening_hours.advisory_note` | `safety_advisories` |

### 7.2 Atomic Content-Drift Workflow
When an authorized curator or super admin mutates destination facts, the update must execute under an **atomic content drift contract**:

```mermaid
flowchart TD
    Update["Curator/Admin calls updateDestination() or upsertOpeningHours()"] --> TxStart["BEGIN tx = prisma.$transaction()"]
    TxStart --> LockRow["Pessimistic Row Lock: SELECT ... FOR UPDATE on destination_verifications"]
    LockRow --> ApplyMutation["Execute Destination Mutation (destinations / locations / hours)"]
    ApplyMutation --> HashCompute["Compute Canonical SHA-256 Hash of Mutated Field Data"]
    HashCompute --> FetchLatest["Fetch latest active VerificationRecord for field"]
    FetchLatest --> CheckActive{"Was field previously 'verified'?"}
    CheckActive -- No --> TxCommit["Commit Transaction & Return"]
    CheckActive -- Yes --> CompareHash{"Does New Hash == verified_value_snapshot_hash?"}
    CompareHash -- Yes --> TxCommit
    CompareHash -- No --> Invalidate["Update field_statuses[field] = 'needs_update'"]
    Invalidate --> AppendRecord["Append VerificationRecord(status: 'needs_update', snapshot_hash: newHash)"]
    AppendRecord --> Recompute["Recompute overall_status via ComputeOverallVerificationStatus()"]
    Recompute --> WriteAudit["Record AuditLog('destination.field_drift')"]
    WriteAudit --> TxCommit
```

### 7.3 Concurrency, Locking & Failure Invariants
1. **Transaction Boundary:** Destination updates and verification invalidations must execute inside the **same interactive transaction** (`tx: Prisma.TransactionClient`).
2. **Pessimistic Row Locking:** `destination_verifications` must be locked via `SELECT ... FOR UPDATE` alongside the destination record to prevent concurrent review race conditions.
3. **Fail-Closed Invariant:** If verification invalidation or audit log write fails, the entire transaction rolls back. A destination mutation must never succeed if its corresponding verification invalidation fails.
4. **Current Status in Codebase:** **`NOT_SUPPORTED`**. Existing implementations of `updateDestination` (line 1058) and `upsertOpeningHours` (line 1335) perform no verification lookups, hash computations, or field status updates.

---

## 8. Database Compatibility Matrix

| Specification Requirement | Existing Database Schema / Model | Current Code Support | Classification | Gap Analysis & Technical Remediation |
|---|---|---|---|---|
| **Container 1:1 Relation** | `DestinationVerification` table (`uq_verifications_destination`) | Foreign key on `destinationId` with unique constraint | **`SUPPORTED`** | Schema supports 1:1 container relation between `destinations` and `destination_verifications`. |
| **JSONB Field Status Map** | `DestinationVerification.fieldStatuses` (`@db.JsonB`) | Persists key-value JSONB map | **`PARTIALLY_SUPPORTED`** | Column exists, but lacks runtime Zod validation schema (`fieldStatusesSchema`) for the 8 canonical fields. |
| **Moderation Flag Tracking** | External moderation domain | None in verification tables | **`FUTURE_DEPENDENCY`** | Moderation flags belong to the moderation domain. Verification aggregation must consume moderation state via service lookups. |
| **Evidence Metadata & URLs** | `VerificationEvidence` table (`id`, `evidenceType`, `documentUrl`, `sourceOrganization`, `notes`, `submittedBy`) | Text URL and string organization metadata | **`PARTIALLY_SUPPORTED`** | Table exists, but lacks private object storage metadata (`storage_key`, `file_size_bytes`, `mime_type`, `checksum_sha256`, `version_id`). |
| **Verification Ledger Entries** | `VerificationRecord` table (`field`, `status`, `confidenceLevel`, `snapshotHash`, `validUntil`, `timestamp`) | Schema table with necessary columns | **`SUPPORTED`** | Table schema accommodates all required historical ledger fields including snapshot hashes and validity timestamps. |
| **Append-Only Immutability vs. Cascade Delete** | `VerificationRecord` table with `onDelete: Cascade` | Unrestricted Prisma mutations | **`FUTURE_DEPENDENCY`** | Installing a blocking trigger breaks parent cascade delete. Must resolve lifecycle policy (soft deletion vs. restricted delete) before adding DB triggers. |
| **Destination Authorship Reference** | `destinations` table | No author column | **`FUTURE_DEPENDENCY`** | `destinations` lacks `created_by` / `author_id`. Prevents database-level Four-Eyes author anti-self-approval enforcement. |
| **Read-Time Expiration Querying** | `verification_records.valid_until`, `destination_verifications.next_audit_due_at` | Timestamptz columns with index on `timestamp` | **`NOT_SUPPORTED`** | Dynamic evaluation logic (`validUntil < now()`) is not implemented in any query service. |
| **Two-Table Audit Logging** | `AuditLog` and `AuditLogTelemetry` tables | Private method in `DestinationService` | **`PARTIALLY_SUPPORTED`** | Schema models exist; method is private and must be extracted into a shared service participating in interactive transactions. |

---

## 9. Authorization Compatibility Matrix

| Authorization Rule / Endpoint | Authoritative Policy | Current Code Implementation | Classification | Gap Analysis & Technical Remediation |
|---|---|---|---|---|
| **Curator Permissions** | `curator` has full administrative verification privileges across Module G | `requireRole("curator", "super_admin")` in `src/server/middleware/authorize.ts` | **`SUPPORTED`** | RBAC middleware directly supports curator-scoped administrative access. |
| **Super Admin Permissions** | `super_admin` has administrative override across all endpoints | `requireRole` explicitly accepts `"super_admin"` | **`SUPPORTED`** | RBAC middleware supports explicit super_admin inclusion. |
| **Moderator Separation** | `moderator` strictly denied from verification endpoints (`403 FORBIDDEN_ACCESS`) | `requireRole` does not include `"moderator"` | **`SUPPORTED`** | Discrete role isolation prevents moderators from invoking `/admin/verification/*`. |
| **Contributor / Traveler Denial** | Public users and contributors denied from verification administration | `requireRole` strictly rejects unauthorized roles | **`SUPPORTED`** | Standard RBAC middleware returns `403 FORBIDDEN_ACCESS` for unprivileged callers. |
| **Evidence Submitter Four-Eyes Check** | Curators cannot verify fields using evidence they submitted (`actor.id !== evidence.submitted_by`) | `verification_evidence.submitted_by` exists in schema | **`PARTIALLY_SUPPORTED`** | **Schema supported, runtime unimplemented:** Schema stores `submitted_by`, but service-level check and test coverage must be written in Phase 2. |
| **Destination Author Four-Eyes Check** | Curators cannot verify/dispute destinations they authored (`actor.id !== destination.created_by`) | `created_by` column missing from `destinations` | **`FUTURE_DEPENDENCY`** | Cannot be enforced until `destinations.created_by` is introduced in a future schema evolution. |
| **Assigned Curator Check** | Verification actions require curator assignment or super_admin override | `destination_verifications.assigned_curator_id` exists | **`PARTIALLY_SUPPORTED`** | **Schema supported, runtime unimplemented:** Schema stores `assigned_curator_id`. Service-level enforcement logic must be written in Phase 2. |
| **Moderation Flag Authority** | Only `moderator` or `super_admin` can clear moderation safety flags (TR-14) | No moderation incident clearance endpoint exists | **`FUTURE_DEPENDENCY`** | Belongs to separate moderation domain architecture. |

---

## 10. API and Service Compatibility Matrix

### 10.1 Module G Endpoint Inventory (`docs/architecture/api-contracts.md`)

| Endpoint # | HTTP Method & Path | Contract Purpose | Current Code Status | Classification | Required Phase 2 Remediation |
|---|---|---|---|---|---|
| **40** | `GET /api/v1/admin/verification/queue` | List destinations awaiting initial verification or periodic re-audit | Unimplemented | **`NOT_SUPPORTED`** | Create `listVerificationQueue` service method, query schema, and route handler. |
| **41** | `GET /api/v1/admin/verification/:destinationId` | Retrieve full verification container, field status map, evidence, and records | Unimplemented | **`NOT_SUPPORTED`** | Create `getVerificationDetails` service method with privileged audit logging and route handler. |
| **42** | `POST /api/v1/admin/verification/:destinationId/assign` | Assign or reassign editorial curator to verification container | Unimplemented | **`NOT_SUPPORTED`** | Create `assignCurator` service method, assignment input schema, and route handler. |
| **43** | `POST /api/v1/admin/verification/:destinationId/evidence` | Attach documentary proof via validated S3/R2 upload ticket | Unimplemented | **`NOT_SUPPORTED`** | Create `submitEvidence` service method, upload ticket validation engine, and route handler. |
| **44** | `POST /api/v1/admin/verification/:destinationId/verify-field` | Certify individual fact field, append ledger record, recompute aggregate | Unimplemented | **`NOT_SUPPORTED`** | Create `verifyField` service method with Four-Eyes check, ledger append, and transaction wrapper. |
| **45** | `POST /api/v1/admin/verification/:destinationId/dispute-field` | Flag fact field as outdated/disputed, append ledger record, lock container | Unimplemented | **`NOT_SUPPORTED`** | Create `disputeField` service method, ledger append, and container locking logic. |
| **46** | `GET /api/v1/admin/verification/:destinationId/history` | Retrieve full immutable historical audit trail of verification records | Unimplemented | **`NOT_SUPPORTED`** | Create `getVerificationHistory` service method returning chronological ledger records. |
| **Public** | `GET /api/v1/destinations/:slugOrId` | Public projection of verification badge; suppression when `flagged` | Endpoint exists; verification projection absent | **`PARTIALLY_SUPPORTED`** | Extend `getDestinationBySlugOrId` in `DestinationService` to project sanitized `verificationSummary`. |

### 10.2 Error Code Taxonomy Compatibility (`src/server/errors/error-codes.ts`)

| Required Verification Error Code | HTTP Status | Meaning & Rejection Condition | Existing Status | Classification |
|---|---|---|---|---|
| `VERIFICATION_RECORD_EXISTS` | `409 Conflict` | Attempted duplicate certification on immutable record | Missing | **`NOT_SUPPORTED`** |
| `VERIFICATION_CONFLICT` | `409 Conflict` | State machine transition violated or container lock active | Missing | **`NOT_SUPPORTED`** |
| `VERIFICATION_FIELD_INVALID` | `400 Bad Request` | Target field is not one of 8 canonical verifiable fields | Missing | **`NOT_SUPPORTED`** |
| `EVIDENCE_REQUIRED` | `400 Bad Request` | Certification attempted without supporting evidence ID | Missing | **`NOT_SUPPORTED`** |
| `EVIDENCE_NOT_FOUND` | `404 Not Found` | Referenced evidence ID does not exist on destination | Missing | **`NOT_SUPPORTED`** |
| `EVIDENCE_ACCESS_DENIED` | `403 Forbidden` | Evidence document is confidential or restricted | Missing | **`NOT_SUPPORTED`** |
| `CURATOR_SELF_VERIFICATION_PROHIBITED` | `403 Forbidden` | Four-Eyes violation: curator authored or submitted evidence | Missing | **`NOT_SUPPORTED`** |
| `CURATOR_NOT_ASSIGNED` | `403 Forbidden` | Calling curator is not assigned to container audit | Missing | **`NOT_SUPPORTED`** |
| `CONCURRENT_REVIEW_CONFLICT` | `409 Conflict` | Optimistic locking failure / concurrent review detected | Missing | **`NOT_SUPPORTED`** |
| `ACTIVE_MODERATION_FLAG_EXISTS` | `409 Conflict` | Container exit blocked due to unresolved moderation flag | Missing | **`NOT_SUPPORTED`** |
| `TRANSITION_PRECONDITION_FAILED` | `412 Precondition Failed` | Field resolution attempted on invalid source status | Missing | **`NOT_SUPPORTED`** |

---

## 11. Security Risks and Unresolved Dependencies

The gap analysis explicitly assesses the 12 mandatory security requirements:

| # | Mandatory Security Requirement | Current Code Assessment | Security Risk & Required Mitigation |
|---|---|---|---|
| **1** | **Server-Side Authorization on Privileged Operations** | `requireRole("curator", "super_admin")` middleware exists | **Mitigated:** Verification routes must apply `requireRole("curator", "super_admin")` at router boundary; client-supplied role claims are never trusted. |
| **2** | **Four-Eyes Enforcement for Authors & Submitters** | Submitter check is schema-supported; author check blocked by missing schema column | **Partially Mitigated:** Submitter self-verification will be blocked in service logic (`CURATOR_SELF_VERIFICATION_PROHIBITED`). Author self-verification is flagged as a future schema dependency. |
| **3** | **Prevention of Self-Verification & Unauthorized Disputes** | `requireRole` protects route; assignment check requires runtime service logic | **Mitigated in Phase 2:** Service layer must assert `actor.id === assignedCuratorId || actor.role === 'super_admin'` before permitting field verification or dispute resolution. |
| **4** | **Evidence Access Control & Private Object Storage** | No public CDN mapping; evidence endpoints restricted to curators | **Mitigated in Phase 2:** Evidence URLs must never be exposed publicly. Document retrieval must generate short-lived (15-min) presigned GET URLs after verifying curator authorization. |
| **5** | **Secure Upload and Download Authorization** | Presigned S3/R2 ticket validation not yet implemented | **Risk:** Malicious or oversized files uploaded without authorization. **Mitigation:** Implement Redis-backed upload tickets with atomic `GETDEL`, size bounds (max 25MB), and MIME validation (`image/*`, `application/pdf`). |
| **6** | **Verification History Integrity and Retention** | Records stored in PostgreSQL, but cascade deletion deletes records | **Risk:** Hard destination deletion purges compliance history. **Mitigation:** Propose soft-deletion for destinations or restricted parent deletion (`onDelete: Restrict`). |
| **7** | **Transactional Consistency with Audit Events** | `recordAuditLog` is private in `DestinationService` | **Mitigated in Phase 2:** Extract shared audit service participating in interactive transactions. Fails closed if audit write fails. |
| **8** | **Protection Against Concurrent Review & Stale Updates** | `updatedAt` exists on `destination_verifications`; optimistic locking not implemented | **Risk:** Race condition when two curators review the same container simultaneously. **Mitigation:** Implement optimistic locking via `updatedAt` comparison (`409 CONCURRENT_REVIEW_CONFLICT`). |
| **9** | **Expiration Checks at Read Time** | `validUntil` stored in ledger; dynamic evaluation not implemented | **Risk:** Stale facts presented as verified if background worker lags. **Mitigation:** Evaluate `validUntil < now()` dynamically during read queries and aggregate status calculation. |
| **10** | **Restricted-Coordinate Privacy** | 3-tier privacy engine exists in `DestinationService` | **Mitigated:** Verification queue and detail endpoints must maintain privileged access logging (`destination.privileged_location_read`) when returning raw coordinates. |
| **11** | **Prevention of Evidence Leakage into Public APIs** | Public destination routes do not expose verification relations | **Mitigated:** Public responses project only sanitized `verificationStatus` (and optional core badge counters). Never project evidence URLs, reviewer notes, or ticket IDs. |
| **12** | **Separation of Verification Disputes & Moderation Flags** | Conceptual rules defined; moderation domain separate | **Mitigated:** Enforce Two-Phase TR-13 semantics; verify that container remains `flagged` if `moderationFlagActive === true`. |

---

## 12. Recommended Implementation Sequence

Following formal approval of this gap analysis, Phase 2 implementation should proceed through 9 separately reviewed subtasks:

```mermaid
flowchart TD
    T1["12.2.1: Evidence Storage Schema Migration"] --> T2["12.2.2: Domain Types & Zod Schemas"]
    T2 --> T3["12.2.3: Presigned Upload & Evidence Storage"]
    T2 --> T4["12.2.4: Verification Queue & Assignment Service"]
    T3 --> T5["12.2.5: Field Verification & Dispute Services"]
    T4 --> T5
    T5 --> T6["12.2.6: Aggregate Engine & Read-Time Expiration"]
    T6 --> T7["12.2.7: Authorization & Four-Eyes Enforcement"]
    T7 --> T8["12.2.8: API Routes & Public Projection"]
    T8 --> T9["12.2.9: Content Drift, Audit History & Tests"]
```

### Subtask Breakdown
1. **12.2.1 — Database Schema and Migration Design (Evidence Storage Metadata):**
   - Execute Prisma schema updates for private object storage metadata on `verification_evidence` (`storage_key`, `file_size_bytes`, `mime_type`, `checksum_sha256`, `version_id`) and compound read-time indexes.
2. **12.2.2 — Verification Domain Types and Validation Schemas:**
   - Define TypeScript interfaces and Zod schemas for all 8 canonical fields, 7 endpoints, 11 error codes, and field status maps in `src/server/verification/`.
3. **12.2.3 — Evidence Submission and Secure Evidence Metadata:**
   - Implement presigned upload ticket validation engine using Redis `GETDEL` and S3/R2 `HeadObject` metadata capture.
4. **12.2.4 — Verification Submission and Review Services:**
   - Build triage queue filtering (`GET /queue`) and curator assignment (`POST /assign`) service methods.
5. **12.2.5 — Field-Level Verification and Dispute Resolution:**
   - Implement `verifyField` and `disputeField` methods with Four-Eyes submitter checks and immutable ledger record insertion.
6. **12.2.6 — Aggregate Status Calculation and Expiration Handling:**
   - Implement canonical `ComputeOverallVerificationStatus` algorithm (8-step precedence) and dynamic read-time `validUntil` expiration checks.
7. **12.2.7 — Authorization, Four-Eyes Enforcement, and Moderation Interlocks:**
   - Wire server-side authorization checks, curator assignment guards, and Two-Phase TR-13 moderation flag interlocks.
8. **12.2.8 — Verification API Routes and Contracts:**
   - Register Module G router under `/api/v1/admin/verification` in `src/server/routes/index.ts` and integrate public verification projection.
9. **12.2.9 — Content Drift Integration, Audit Extraction & Integration Tests:**
   - Integrate atomic content-drift detection into `DestinationService` (`updateDestination`, `upsertOpeningHours`), extract shared audit logging participating in interactive transactions, and build end-to-end Vitest/Supertest integration test suite.

---

## 13. Explicit Out-of-Scope Features

To prevent scope creep and maintain strict architectural focus during Task 12.2:
- **Community Posts & Social Networking:** Explicitly excluded (Stage B/C scope).
- **Public User-Submitted Reviews:** Explicitly excluded (Stage B/C scope).
- **Travel Agency Management:** Explicitly excluded (Stage B/C scope).
- **Accommodation or Activity Booking:** Explicitly excluded (Stage B/C scope).
- **Payment Processing:** Explicitly excluded (Stage B/C scope).
- **Automated AI Verification Scrapers:** Explicitly excluded from Stage A manual curator workflow.
- **Moderator Dispute Resolution UI:** Dedicated UI workflows belong to subsequent frontend tasks.

---

## 14. Document Sign-off & Baseline Record

- **Document Version:** `2.0.0 (Corrected per Task 12.2-R2 Architecture Review)`
- **Baseline Commit:** `41b681f1a973a19a1d3e2a349c2c45c5d99b98b5` (Task 12.1-R9 baseline)
- **Branch:** `feat/task-12-destination-verification`
- **Architectural Role:** Senior Software Architect, Backend Engineer, Red-Team Security Reviewer
- **Review Status:** Ready for User Review. Implementation of Phase 2 paused pending approval.
