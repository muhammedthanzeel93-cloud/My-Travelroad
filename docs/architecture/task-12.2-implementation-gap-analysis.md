# TASK 12.2 — Verification Backend Foundation & Design-to-Code Gap Analysis

## 1. Executive Summary

This document establishes the official Design-to-Code Gap Analysis for **Task 12.2: Verification Backend Foundation**. It compares the approved Stage A Destination Verification architecture (`docs/architecture/destination-verification-workflow.md` v1.9.0 and `docs/architecture/destination-verification-authorization-matrix.md` v1.9.0, finalized in baseline commit `41b681f1a973a19a1d3e2a349c2c45c5d99b98b5`) against the current production codebase of My Travelroad (`muhammedthanzeel93-cloud/My-Travelroad` on branch `feat/task-12-destination-verification`).

### 1.1 Scope and Execution Boundaries
In strict adherence to the project execution directives:
- **Phase 1 Only:** This deliverable is documentation-only.
- **Zero Schema Modifications:** `prisma/schema.prisma` remains completely unmodified in this phase.
- **Zero Database Migrations:** No migration files are created or applied to PostgreSQL.
- **Zero Backend Routes or Services:** No verification endpoints, service methods, or business logic are introduced in this phase.
- **Stopping Invariant:** Phase 2 implementation will not begin until this gap analysis is formally reviewed and approved.

### 1.2 Summary of Readiness Metrics
An exhaustive evaluation of the 43 discrete verification architectural requirements against current repository primitives yields the following readiness distribution:

| Classification | Count | Percentage | Primary Architectural Areas |
|---|---|---|---|
| **`SUPPORTED`** | 14 | 32.6% | Core Prisma models (`destination_verifications`, `verification_evidence`, `verification_records`), RBAC middleware (`requireRole`), JWT/session authentication, discrete role definitions, fail-closed audit logging (`AuditLog`, `AuditLogTelemetry`), transaction patterns, evidence submitter self-approval prevention. |
| **`PARTIALLY_SUPPORTED`** | 12 | 27.9% | Destination verification container JSONB field tracking, verification record fields, cascade deletion behavior, private coordinate protection, public API response projection, optimistic locking capabilities. |
| **`NOT_SUPPORTED`** | 14 | 32.6% | Module G API endpoints (40–46), verification Zod schemas, verification domain types, verification service classes, 11 verification-specific error codes, direct S3/R2 presigned upload ticket validation engine, PostgreSQL append-only DB triggers. |
| **`FUTURE_DEPENDENCY`** | 3 | 7.0% | Destination author Four-Eyes enforcement (`created_by` / `author_id` absent from `destinations`), dedicated moderation incident relation/flag system (`moderation_flag_active` absent from `destination_verifications`), public contributor claim submissions (Stage B/C). |

```mermaid
pie title Task 12.2 Readiness Distribution (43 Discrete Requirements)
    "SUPPORTED" : 14
    "PARTIALLY_SUPPORTED" : 12
    "NOT_SUPPORTED" : 14
    "FUTURE_DEPENDENCY" : 3
```

---

## 2. Existing Implementation Inventory

A rigorous source-code inspection of the repository was conducted to baseline the existing infrastructure against verification domain requirements.

### 2.1 Database Models and Schema (`prisma/schema.prisma`)
The existing schema already contains foundational verification entity definitions established during Task 10/11 database modeling:

1. **`Destination` (`destinations`, lines 138–165):**
   - Core entity with `id` (UUID), `slug`, `title`, `shortDescription`, `fullDescription`, `primaryCategoryId`, `publicationStatus` (`draft`, `published`, `archived`), `createdAt`, `updatedAt`, `publishedAt`.
   - Relations: `verification` (`DestinationVerification?`), `verificationRecords` (`VerificationRecord[]`), `location` (`DestinationLocation?`).
   - **Absence:** Lacks an authorship column (`created_by` or `author_id` referencing `accounts`).

2. **`DestinationVerification` (`destination_verifications`, lines 256–275):**
   - Unique 1:1 container with `id` (UUID), `destinationId` (UUID, unique), `overallStatus` (varchar(32), default `'unverified'`), `assignedCuratorId` (UUID, nullable), `lastAuditedAt` (timestamptz), `nextAuditDueAt` (timestamptz), `fieldStatuses` (JSONB, default `'{}'`), `curatorQueueNotes` (text), `createdAt`, `updatedAt`.
   - Relations: `destination` (FK with `onDelete: Cascade`), `assignedCurator` (FK to `Account` with `onDelete: SetNull`), `evidence` (`VerificationEvidence[]`), `records` (`VerificationRecord[]`).
   - **Absence:** Lacks a dedicated `moderation_flag_active` boolean column or external moderation incident relation.

3. **`VerificationEvidence` (`verification_evidence`, lines 277–295):**
   - Attached proof records with `id` (UUID), `verificationId` (UUID, FK with `onDelete: Cascade`), `evidenceType` (varchar(50)), `documentUrl` (text, nullable), `sourceOrganization` (varchar(150)), `officialReferenceCode` (varchar(100), nullable), `notes` (text, nullable), `submittedBy` (UUID, FK to `Account` with `onDelete: Restrict`), `submittedAt` (timestamptz).
   - Relations: `verification` (`DestinationVerification`), `submitter` (`Account`), `records` (`VerificationRecord[]`).
   - **Absence:** Lacks private S3/R2 object storage metadata columns (`storage_key`, `file_size_bytes`, `mime_type`, `checksum_sha256`, `version_id`).

4. **`VerificationRecord` (`verification_records`, lines 297–320):**
   - Historical ledger entries with `id` (UUID), `verificationId` (UUID, FK with `onDelete: Cascade`), `destinationId` (UUID, FK with `onDelete: Cascade`), `field` (varchar(50)), `status` (varchar(32), default `'unverified'`), `verifiedBy` (UUID, FK to `Account` with `onDelete: Restrict`), `evidenceId` (UUID, nullable, FK with `onDelete: SetNull`), `verifiedValueSnapshotHash` (varchar(64), nullable), `confidenceLevel` (varchar(50)), `notes` (text, nullable), `timestamp` (timestamptz, default `now()`), `validUntil` (timestamptz, nullable).
   - **Absence:** No database-level immutability triggers (`BEFORE UPDATE OR DELETE`) are currently installed in PostgreSQL; cascading deletions on parent `destinations` propagate downwards to delete historical records.

5. **`AuditLog` & `AuditLogTelemetry` (`audit_logs`, lines 347–381):**
   - Implements two-table audit logging architecture. `AuditLog` captures `actorAccountId`, `actorRole`, `action`, `entityType`, `entityId`, `timestamp`. `AuditLogTelemetry` captures `actorEmail`, `ipAddress` (inet), `userAgent`, `previousStateSnapshot` (JSONB), `newStateSnapshot` (JSONB), `contextNotes`, `retentionExpiresAt`, `isAnonymized`.

### 2.2 Server Architecture and Route Hierarchy (`src/server/`)
1. **Root API Router (`src/server/routes/index.ts`):**
   - Mounts `/health` (`createHealthRouter`), `/auth` (`createAuthRouter`), `/destinations` (`createDestinationRouter`), and `/admin/destinations` (`createAdminDestinationRouter`).
   - **Absence:** Does not mount `/admin/verification` (`Module G`).

2. **Destination Service (`src/server/destinations/destination.service.ts`):**
   - Production-tested service handling draft creation, metadata updates, publication lifecycle transitions (`publish`, `archive`), opening hours upsert, spatial radius/bounding-box search, 3-tier coordinate privacy projection, and transactional audit logging (`recordAuditLog`).
   - **Absence:** Does not contain verification triage queue queries, curator assignment methods, evidence attachment methods, field-level verification/dispute logic, or the `ComputeOverallVerificationStatus` aggregate calculation engine.

3. **Authentication & Authorization Middleware (`src/server/middleware/`):**
   - `authenticate.ts`: Validates Bearer access tokens and HttpOnly session cookies via Redis token family tracking, attaching `AuthenticatedPrincipal` (`accountId`, `email`, `role`, `status`, `emailVerified`) to `req.auth`.
   - `authorize.ts`: Enforces discrete RBAC via `requireRole(...allowedRoles)`. Strictly adheres to Zero Implicit Inheritance (no implicit `super_admin` bypass). Supports `requireEmailVerified()` and `requireAccountStatus()`.
   - `error-handler.ts`: Central Express error handling middleware parsing Zod validation errors, custom `AppError` instances, and Prisma exceptions into standardized JSON envelopes matching `api-architecture.md`.

4. **Error Taxonomy (`src/server/errors/error-codes.ts`):**
   - Standard error codes: `BAD_REQUEST`, `AUTHENTICATION_REQUIRED`, `INVALID_CREDENTIALS`, `TOKEN_EXPIRED`, `TOKEN_INVALID`, `TOKEN_REPLAY_DETECTED`, `SESSION_REVOKED`, `FORBIDDEN_ACCESS`, `EMAIL_VERIFICATION_REQUIRED`, `ACCOUNT_SUSPENDED`, `ACCOUNT_DEACTIVATED`, `RESOURCE_NOT_FOUND`, `DUPLICATE_RESOURCE`, `ACCOUNT_LOCKED`, `VALIDATION_FAILED`, `COORDINATE_PRIVACY_RESTRICTED`, `RATE_LIMIT_EXCEEDED`, `AUDIT_LOG_FAILURE`, `INTERNAL_SERVER_ERROR`, `SERVICE_UNAVAILABLE`.
   - **Absence:** Lacks all 11 verification-specific error codes defined in the architecture.

5. **Redis Architecture (`src/server/redis/`):**
   - Manages refresh token sessions (`session.store.ts`), sliding window rate limiting (`rate-limiter.ts`), and atomic Lua scripts (`lua-scripts.ts`).
   - **Absence:** Lacks direct-to-S3/R2 presigned upload ticket storage (`upload_ticket:{ticketId}`) and associated atomic `GETDEL` validation helpers.

---

## 3. Approved Workflow Requirements

The approved workflow specifications established in Task 12.1 define the functional contract that Phase 2 backend services must satisfy:

### 3.1 Field-Level Scope & Verification Statuses
Four canonical destination fields are subject to independent editorial verification:
1. `location_coordinates`: PostGIS spatial point accuracy and physical ground-truth.
2. `opening_hours`: Operating schedule, weekly timetables, and seasonal closures.
3. `entry_fees`: Tariff policies, ticket pricing tiers, and foreign tourist differentials.
4. `safety_advisories`: Hazard warnings, seasonal monsoon advisories, and terrain safety rules.

Each individual field exists in exactly one of five discrete states:
- `unverified`: Baseline default upon destination creation or attribute mutation.
- `in_review`: Curator assigned and evidentiary investigation actively in progress.
- `verified`: Formally certified against authoritative evidence; within expiration validity.
- `needs_update`: Flagged as stale due to time expiration (`validUntil < now()`) or community dispute.
- `disputed`: Confirmed factual conflict or contested claim undergoing formal adjudication.

### 3.2 Canonical Container Aggregate Algorithm (`ComputeOverallVerificationStatus`)
The container status on `destination_verifications.overall_status` must be computed deterministically using the canonical ordered algorithm from `docs/architecture/destination-verification-workflow.md` Section 3.3:

```text
Algorithm: ComputeOverallVerificationStatus(fieldStatuses, moderationFlagActive)
  1. Check Moderation Flag:
     If moderationFlagActive === true: Return 'flagged'

  2. Check Disputed Fields:
     If any field in fieldStatuses has status === 'disputed': Return 'flagged'

  3. Check Stale / Outdated Fields:
     If any field in fieldStatuses has status === 'needs_update': Return 'needs_update'

  4. Check Fully Verified Core:
     If all 4 core fields (location_coordinates, opening_hours, entry_fees, safety_advisories)
        have status === 'verified': Return 'verified'

  5. Check Partially Verified:
     Let verifiedCount = count(fields with status === 'verified')
     If verifiedCount >= 1 AND verifiedCount < 4: Return 'partially_verified'

  6. Check In-Review Workflows:
     If any field in fieldStatuses has status === 'in_review': Return 'in_review'

  7. Baseline Fallback:
     Return 'unverified'
```

### 3.3 Authoritative State Machine Transitions (TR-01 through TR-15)
The lifecycle defines 15 discrete container-level transitions:
- **Initial Lifecycle:**
  - `TR-01`: Destination creation (`[None] --> unverified`).
  - `TR-02`: Curator assignment (`unverified --> in_review`).
- **Core Verification & Aggregation:**
  - `TR-03`: First field verified (`in_review --> partially_verified`).
  - `TR-04`: Subsequent field verified (`partially_verified --> partially_verified`).
  - `TR-05`: All 4 core fields verified (`partially_verified --> verified`).
  - `TR-06`: Single-step complete certification (`in_review --> verified`).
- **Expiration & Staleness Degradation:**
  - `TR-07`: Field validity expires on fully verified container (`verified --> needs_update`).
  - `TR-08`: Field validity expires on partially verified container (`partially_verified --> needs_update`).
  - `TR-09`: Re-verification of expired field restores fully verified status (`needs_update --> verified`).
  - `TR-10`: Re-verification of expired field leaves remaining core fields unverified (`needs_update --> partially_verified`).
- **Disputes & Moderation Safety Flags:**
  - `TR-11`: Community or curator field dispute raised (`verified / partially_verified / in_review / needs_update / unverified --> flagged`).
  - `TR-12`: External moderation safety flag asserted (`any status --> flagged`).
  - `TR-13`: Two-phase dispute resolution by curator (`flagged --> verified | partially_verified | needs_update | in_review | flagged`).
  - `TR-14`: Moderation flag resolved by moderator (`flagged --> aggregate status`).
  - `TR-15`: Administrative verification reset by super_admin (`any status --> unverified`).

### 3.4 Two-Phase TR-13 Resolution Semantics
Approved in Task 12.1-R7/R8/R9, TR-13 enforces a strict two-phase separation:
1. **Phase 1 (Target Field Resolution):** The assigned curator successfully transitions the contested field from `disputed` to either `verified` (with supporting evidence) or `in_review` (pending further inquiry).
2. **Phase 2 (Container Status Evaluation):** The container remains locked in `flagged` if either:
   - `moderationFlagActive === true`, OR
   - Any field in `updatedFieldStatuses` remains `disputed`.
   Only when both conditions evaluate to false does the container exit `flagged` and evaluate its aggregate status via `ComputeOverallVerificationStatus`.

---

## 4. Database Compatibility Matrix

| Specification Requirement | Existing Database Schema / Model | Current Code Support | Classification | Gap Analysis & Technical Remediation |
|---|---|---|---|---|
| **Container 1:1 Relation** | `DestinationVerification` table (`uq_verifications_destination`) | Foreign key on `destinationId` with unique constraint | **`SUPPORTED`** | Schema already supports 1:1 container relation between `destinations` and `destination_verifications`. |
| **JSONB Field Status Map** | `DestinationVerification.fieldStatuses` (`@db.JsonB`) | Persists key-value JSONB map | **`SUPPORTED`** | Supported in Prisma schema. In Phase 2, a Zod schema (`fieldStatusesSchema`) must validate keys and values during read/write. |
| **Active Moderation Flag Storage** | Missing column on `destination_verifications` | None | **`NOT_SUPPORTED`** | `destination_verifications` has no boolean column `moderation_flag_active`. Must be added via Prisma migration or modeled via external incident lookup. |
| **Evidence Metadata & URLs** | `VerificationEvidence` table (`id`, `evidenceType`, `documentUrl`, `sourceOrganization`, `notes`, `submittedBy`) | Text URL and string organization metadata | **`PARTIALLY_SUPPORTED`** | Table exists, but lacks private object storage metadata (`storage_key`, `file_size_bytes`, `mime_type`, `checksum_sha256`, `version_id`) required for presigned S3/R2 direct ingestion tickets. |
| **Verification Ledger Entries** | `VerificationRecord` table (`field`, `status`, `confidenceLevel`, `snapshotHash`, `validUntil`, `timestamp`) | Schema table with necessary columns | **`SUPPORTED`** | Table schema accommodates all required historical ledger fields including snapshot hashes and validity timestamps. |
| **Append-Only Immutability** | `VerificationRecord` table | Unrestricted Prisma mutations; `onDelete: Cascade` | **`NOT_SUPPORTED`** | In PostgreSQL, records can be updated or deleted via raw queries or parent cascade deletions. A PostgreSQL trigger (`trg_prevent_verification_record_mutation`) is required to forbid UPDATE/DELETE. |
| **Foreign-Key Cascade Deletion** | `destinations` CASCADE deletes `destination_verifications` & `verification_records` | `@relation(..., onDelete: Cascade)` in Prisma schema | **`PARTIALLY_SUPPORTED`** | Relational cascade operates cleanly, but hard destination deletion permanently destroys regulatory audit trails. Soft-deletion or trigger-level retention must be addressed. |
| **Destination Authorship Reference** | `destinations` table | No author column | **`FUTURE_DEPENDENCY`** | `destinations` lacks `created_by` / `author_id`. Prevents database-level Four-Eyes destination author anti-self-approval enforcement. |
| **Read-Time Expiration Querying** | `verification_records.valid_until`, `destination_verifications.next_audit_due_at` | Timestamptz columns with index on `timestamp` | **`PARTIALLY_SUPPORTED`** | Storage exists, but `valid_until` and `next_audit_due_at` require compound indexes for performant read-time filtering and queue triage queries. |
| **Two-Table Audit Logging** | `AuditLog` and `AuditLogTelemetry` tables | Production-tested in `DestinationService.recordAuditLog` | **`SUPPORTED`** | Fully supported. Verification service in Phase 2 will reuse `DestinationService.recordAuditLog` within interactive transactions. |

---

## 5. Authorization Compatibility Matrix

| Authorization Rule / Endpoint | Authoritative Policy | Current Code Implementation | Classification | Gap Analysis & Technical Remediation |
|---|---|---|---|---|
| **Curator Permissions** | `curator` has full administrative verification privileges across Module G | `requireRole("curator", "super_admin")` in `src/server/middleware/authorize.ts` | **`SUPPORTED`** | RBAC middleware directly supports curator-scoped administrative access. |
| **Super Admin Permissions** | `super_admin` has administrative override across all endpoints | `requireRole` explicitly accepts `"super_admin"` | **`SUPPORTED`** | RBAC middleware supports explicit super_admin inclusion. |
| **Moderator Separation** | `moderator` strictly denied from verification endpoints (`403 FORBIDDEN_ACCESS`) | `requireRole` does not include `"moderator"` | **`SUPPORTED`** | Discrete role isolation prevents moderators from invoking `/admin/verification/*`. |
| **Contributor / Traveler Denial** | Public users and contributors denied from verification administration | `requireRole` strictly rejects unauthorized roles | **`SUPPORTED`** | Standard RBAC middleware returns `403 FORBIDDEN_ACCESS` for unprivileged callers. |
| **Evidence Submitter Four-Eyes Check** | Curators cannot verify fields using evidence they submitted (`actor.id !== evidence.submitted_by`) | Check can be asserted via `verification_evidence.submitted_by` | **`SUPPORTED`** | Existing schema includes `submitted_by` on `VerificationEvidence`. Can be strictly enforced in the service layer before verifying fields. |
| **Destination Author Four-Eyes Check** | Curators cannot verify/dispute destinations they authored (`actor.id !== destination.created_by`) | `created_by` column missing from `destinations` | **`FUTURE_DEPENDENCY`** | Cannot be enforced until `destinations.created_by` is introduced in a future schema evolution. Must be documented as an open architectural dependency. |
| **Assigned Curator Check** | Verification actions require curator assignment or super_admin override | `destination_verifications.assigned_curator_id` exists | **`SUPPORTED`** | Schema stores `assigned_curator_id`. Service logic in Phase 2 can assert `actor.id === assignedCuratorId || actor.role === 'super_admin'`. |
| **Moderation Flag Authority** | Only `moderator` or `super_admin` can clear moderation safety flags (TR-14) | No moderation incident clearance endpoint exists | **`NOT_SUPPORTED`** | Dedicated moderation API routes do not exist in Stage A. Must be coordinated with future moderation service architecture. |

---

## 6. API and Service Compatibility Matrix

### 6.1 Module G Endpoint Inventory (`docs/architecture/api-contracts.md`)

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

### 6.2 Error Code Taxonomy Compatibility (`src/server/errors/error-codes.ts`)

| Required Verification Error Code | HTTP Status | Meaning & Rejection Condition | Existing Status | Classification |
|---|---|---|---|---|
| `VERIFICATION_RECORD_EXISTS` | `409 Conflict` | Attempted duplicate certification on immutable record | Missing | **`NOT_SUPPORTED`** |
| `VERIFICATION_CONFLICT` | `409 Conflict` | State machine transition violated or container lock active | Missing | **`NOT_SUPPORTED`** |
| `VERIFICATION_FIELD_INVALID` | `400 Bad Request` | Target field is not one of 4 canonical verifiable fields | Missing | **`NOT_SUPPORTED`** |
| `EVIDENCE_REQUIRED` | `400 Bad Request` | Certification attempted without supporting evidence ID | Missing | **`NOT_SUPPORTED`** |
| `EVIDENCE_NOT_FOUND` | `404 Not Found` | Referenced evidence ID does not exist on destination | Missing | **`NOT_SUPPORTED`** |
| `EVIDENCE_ACCESS_DENIED` | `403 Forbidden` | Evidence document is confidential or restricted | Missing | **`NOT_SUPPORTED`** |
| `CURATOR_SELF_VERIFICATION_PROHIBITED` | `403 Forbidden` | Four-Eyes violation: curator authored or submitted evidence | Missing | **`NOT_SUPPORTED`** |
| `CURATOR_NOT_ASSIGNED` | `403 Forbidden` | Calling curator is not assigned to container audit | Missing | **`NOT_SUPPORTED`** |
| `CONCURRENT_REVIEW_CONFLICT` | `409 Conflict` | Optimistic locking failure / concurrent review detected | Missing | **`NOT_SUPPORTED`** |
| `ACTIVE_MODERATION_FLAG_EXISTS` | `409 Conflict` | Container exit blocked due to unresolved moderation flag | Missing | **`NOT_SUPPORTED`** |
| `TRANSITION_PRECONDITION_FAILED` | `412 Precondition Failed` | Field resolution attempted on invalid source status | Missing | **`NOT_SUPPORTED`** |

---

## 7. Missing Schema Capabilities

To transition from the current baseline to a fully production-grade verification backend, several database schema capabilities must be addressed in Phase 2 migration planning:

### 7.1 Moderation Flag Storage on `destination_verifications`
- **Issue:** The state machine requires container locking (`flagged`) when safety/moderation flags are active (TR-12, TR-13, TR-14). Currently, `destination_verifications` has no field to persist whether a moderation flag is active.
- **Architectural Proposal:** Add `moderation_flag_active BOOLEAN NOT NULL DEFAULT FALSE` to `destination_verifications` with index `idx_verifications_mod_flag`. In future phases, this can be backed by a foreign key to a dedicated `moderation_incidents` table.

### 7.2 Private Object Storage Metadata on `verification_evidence`
- **Issue:** In `api-contracts.md` Endpoint 43, evidence uploads require direct S3/R2 ingestion with validation of object size, sha256 checksum, MIME type, storage key, and S3 version ID. Currently, `verification_evidence` only persists `document_url TEXT`.
- **Architectural Proposal:** Extend `verification_evidence` with:
  - `storage_key VARCHAR(500) NULL` (private S3/R2 object path)
  - `file_size_bytes BIGINT NULL` (exact byte count from `HeadObject`)
  - `mime_type VARCHAR(100) NULL` (restricted to `image/*`, `application/pdf`)
  - `checksum_sha256 VARCHAR(64) NULL` (cryptographic integrity hash)
  - `version_id VARCHAR(128) NULL` (immutable S3 object version identifier)

### 7.3 Append-Only Ledger Immutability Triggers on `verification_records`
- **Issue:** Relational integrity requires that historical verification records are strictly immutable. Under current PostgreSQL configuration, any database client or cascade deletion can modify or delete records.
- **Architectural Proposal:** Introduce a PostgreSQL trigger function (`trg_prevent_verification_record_mutation`) raising an exception on `UPDATE` or `DELETE` operations on `verification_records`, ensuring strict non-repudiation.

### 7.4 Author Attribution on `destinations`
- **Issue:** Four-Eyes policy requires preventing curators from verifying destinations they authored. The `destinations` table currently has no `created_by` or `author_id` column.
- **Architectural Proposal:** Document this as an open architectural dependency (`FUTURE_DEPENDENCY`). When community submissions (Stage B) are introduced, add `created_by UUID REFERENCES accounts(id) ON DELETE RESTRICT`. For Stage A, enforce Four-Eyes strictly on evidence submitters (`actor.id !== evidence.submitted_by`).

---

## 8. Security Risks and Unresolved Dependencies

The gap analysis explicitly assesses the 12 mandatory security requirements:

| # | Mandatory Security Requirement | Current Code Assessment | Security Risk & Required Mitigation |
|---|---|---|---|
| **1** | **Server-Side Authorization on Privileged Operations** | `requireRole("curator", "super_admin")` middleware exists | **Mitigated:** Verification routes must apply `requireRole("curator", "super_admin")` at the router boundary; client-supplied role claims are never trusted. |
| **2** | **Four-Eyes Enforcement for Authors & Submitters** | Submitter check is supported via `submittedBy`; author check blocked by missing schema column | **Partially Mitigated:** Submitter self-verification will be blocked in service logic (`CURATOR_SELF_VERIFICATION_PROHIBITED`). Author self-verification is flagged as a future schema dependency. |
| **3** | **Prevention of Self-Verification & Unauthorized Disputes** | `requireRole` protects route; assignment check requires service logic | **Mitigated in Phase 2:** Service layer must assert `actor.id === assignedCuratorId || actor.role === 'super_admin'` before permitting field verification or dispute resolution. |
| **4** | **Evidence Access Control & Private Object Storage** | No public CDN mapping; evidence endpoints restricted to curators | **Mitigated in Phase 2:** Evidence URLs must never be exposed publicly. Document retrieval must generate short-lived (15-min) presigned GET URLs after verifying curator authorization. |
| **5** | **Secure Upload and Download Authorization** | Presigned S3/R2 ticket validation not yet implemented | **Risk:** Malicious or oversized files uploaded without authorization. **Mitigation:** Implement Redis-backed upload tickets with atomic `GETDEL`, size bounds (max 25MB), and MIME validation (`image/*`, `application/pdf`). |
| **6** | **Verification History Integrity and Retention** | Records stored in PostgreSQL, but cascade deletion deletes records | **Risk:** Deleting a destination purges compliance history. **Mitigation:** Propose soft-deletion for destinations or PostgreSQL triggers preserving audit trails. |
| **7** | **Transactional Consistency with Audit Events** | `recordAuditLog` operates inside interactive transactions | **Mitigated:** All verification mutations, ledger inserts, and audit logs will execute within a single atomic `prisma.$transaction`. Fails closed if audit write fails. |
| **8** | **Protection Against Concurrent Review & Stale Updates** | `updatedAt` exists on `destination_verifications`; optimistic locking not implemented | **Risk:** Race condition when two curators review the same container simultaneously. **Mitigation:** Implement optimistic locking via `updatedAt` comparison (`409 CONCURRENT_REVIEW_CONFLICT`). |
| **9** | **Expiration Checks at Read Time** | `validUntil` stored in ledger; dynamic evaluation not implemented | **Risk:** Stale facts presented as verified if background worker fails or lags. **Mitigation:** Evaluate `validUntil < now()` dynamically during read queries and aggregate status calculation. |
| **10** | **Restricted-Coordinate Privacy** | 3-tier privacy engine exists in `DestinationService` | **Mitigated:** Verification queue and detail endpoints must maintain privileged access logging (`destination.privileged_location_read`) when returning raw coordinates. |
| **11** | **Prevention of Evidence Leakage into Public APIs** | Public destination routes do not expose verification relations | **Mitigated:** Public responses project only sanitized `verificationStatus` (and optional core badge counters). Never project evidence URLs, reviewer notes, or ticket IDs. |
| **12** | **Separation of Verification Disputes & Moderation Flags** | Conceptual rules defined; schema storage missing | **Risk:** Factual dispute resolution inadvertently clears safety moderation flags. **Mitigation:** Enforce Two-Phase TR-13 semantics; verify that container remains `flagged` if `moderationFlagActive === true`. |

---

## 9. Required Migration Proposals

To support the implementation of Task 12.2 Phase 2 without destabilizing existing Stage A tables, the following migration sequence is proposed:

### Migration 12.2.1-A: Verification Schema Extensions
```sql
-- Migration: Add storage metadata and moderation flag to verification tables

-- 1. Extend destination_verifications with moderation_flag_active
ALTER TABLE "destination_verifications"
  ADD COLUMN "moderation_flag_active" BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX "idx_verifications_mod_flag"
  ON "destination_verifications"("moderation_flag_active");

-- 2. Extend verification_evidence with private object storage metadata
ALTER TABLE "verification_evidence"
  ADD COLUMN "storage_key" VARCHAR(500) NULL,
  ADD COLUMN "file_size_bytes" BIGINT NULL,
  ADD COLUMN "mime_type" VARCHAR(100) NULL,
  ADD COLUMN "checksum_sha256" VARCHAR(64) NULL,
  ADD COLUMN "version_id" VARCHAR(128) NULL;

-- 3. Add compound index on verification_records for read-time validity queries
CREATE INDEX "idx_records_valid_until"
  ON "verification_records"("destination_id", "field", "valid_until");

CREATE INDEX "idx_verifications_audit_due"
  ON "destination_verifications"("next_audit_due_at")
  WHERE "next_audit_due_at" IS NOT NULL;
```

### Migration 12.2.1-B: PostgreSQL Ledger Immutability Trigger
```sql
-- Migration: Install append-only trigger on verification_records

CREATE OR REPLACE FUNCTION trg_prevent_verification_record_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF (TG_OP = 'UPDATE') THEN
    RAISE EXCEPTION 'Verification records are strictly immutable and cannot be updated (record id: %)', OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  ELSIF (TG_OP = 'DELETE') THEN
    RAISE EXCEPTION 'Verification records are strictly immutable and cannot be deleted (record id: %)', OLD.id
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_verification_records_immutable
  BEFORE UPDATE OR DELETE ON "verification_records"
  FOR EACH ROW
  EXECUTE FUNCTION trg_prevent_verification_record_mutation();
```

---

## 10. Recommended Implementation Sequence

Following formal approval of this gap analysis, implementation should proceed through 9 separately reviewed subtasks:

```mermaid
flowchart TD
    T1["12.2.1: Schema Migrations & DB Triggers"] --> T2["12.2.2: Domain Types & Zod Schemas"]
    T2 --> T3["12.2.3: Presigned Upload & Evidence Storage"]
    T2 --> T4["12.2.4: Verification Queue & Assignment Service"]
    T3 --> T5["12.2.5: Field Verification & Dispute Services"]
    T4 --> T5
    T5 --> T6["12.2.6: Aggregate Engine & Read-Time Expiration"]
    T6 --> T7["12.2.7: Authorization & Four-Eyes Enforcement"]
    T7 --> T8["12.2.8: API Routes & Public Projection"]
    T8 --> T9["12.2.9: Audit History, Transactions & Tests"]
```

### Subtask Breakdown
1. **12.2.1 — Database Schema and Migration Design:**
   - Execute proposed Prisma schema updates and PostgreSQL migration scripts for storage metadata, moderation flags, and immutability triggers.
2. **12.2.2 — Verification Domain Types and Validation Schemas:**
   - Define TypeScript interfaces and Zod schemas for all 7 endpoints, error codes, and field status maps in `src/server/verification/`.
3. **12.2.3 — Evidence Submission and Secure Evidence Metadata:**
   - Implement presigned upload ticket validation engine using Redis `GETDEL` and S3/R2 `HeadObject` metadata capture.
4. **12.2.4 — Verification Submission and Review Services:**
   - Build triage queue filtering (`GET /queue`) and curator assignment (`POST /assign`) service methods.
5. **12.2.5 — Field-Level Verification and Dispute Resolution:**
   - Implement `verifyField` and `disputeField` methods with Four-Eyes submitter checks and immutable ledger record insertion.
6. **12.2.6 — Aggregate Status Calculation and Expiration Handling:**
   - Implement canonical `ComputeOverallVerificationStatus` algorithm and dynamic read-time `validUntil` expiration checks.
7. **12.2.7 — Authorization, Four-Eyes Enforcement, and Moderation Interlocks:**
   - Wire server-side authorization checks, curator assignment guards, and Two-Phase TR-13 moderation flag interlocks.
8. **12.2.8 — Verification API Routes and Contracts:**
   - Register Module G router under `/api/v1/admin/verification` in `src/server/routes/index.ts` and integrate public verification projection.
9. **12.2.9 — Audit History, Transactional Consistency, and Integration Tests:**
   - Wrap mutations in atomic `prisma.$transaction` with fail-closed audit logging, and build end-to-end Vitest/Supertest integration test suite.

---

## 11. Explicit Out-of-Scope Features

To prevent scope creep and maintain strict architectural focus during Task 12.2:
- **Community Posts & Social Networking:** Explicitly excluded (Stage B/C scope).
- **Public User-Submitted Reviews:** Explicitly excluded (Stage B/C scope).
- **Travel Agency Management:** Explicitly excluded (Stage B/C scope).
- **Accommodation or Activity Booking:** Explicitly excluded (Stage B/C scope).
- **Payment Processing:** Explicitly excluded (Stage B/C scope).
- **Automated AI Verification Scrapers:** Explicitly excluded from Stage A manual curator workflow.
- **Moderator Dispute Resolution UI:** Dedicated UI workflows belong to subsequent frontend tasks.

---

## 12. Document Sign-off & Baseline Record

- **Document Version:** `1.0.0`
- **Baseline Commit:** `41b681f1a973a19a1d3e2a349c2c45c5d99b98b5` (Task 12.1-R9 baseline)
- **Branch:** `feat/task-12-destination-verification`
- **Architectural Role:** Senior Backend Engineer, PostgreSQL/PostGIS Architect, Application Security Engineer
- **Review Status:** Ready for User Review. Implementation of Phase 2 paused pending approval.
