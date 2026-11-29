# Destination Verification Architecture & Workflow Specification

**Document Version:** 1.9.0 (Task 12.1-R9 Canonical Algorithm Guard Alignment & Reachability Validation)
**Phase:** Stage A Production Core
**Domain:** Destination Verification, Fact Auditing & Evidentiary Proof
**Reference Schema:** `prisma/schema.prisma`, `prisma/migrations/20261114000003_phase3_verification_audit/migration.sql`

---

## 1. Executive Summary & Core Architectural Principles

The My Travelroad destination verification engine guarantees factual trustworthiness for tourist destinations across Kerala. The architecture enforces a fundamental separation between **editorial publication lifecycle** and **factual verification lifecycle**, ensuring that verifying or disputing individual facts operates independently of whether a destination is publicly visible.

```
+------------------------------------------------------------------------------------------------+
|                                    EDITORIAL DOMAIN                                            |
|   Destination (Title, Storytelling, Categories, Media Gallery)                                 |
|   Status: draft -> in_review -> published -> archived / suspended                              |
+------------------------------------------------------------------------------------------------+
                                                 ▲
                                                 │ 1:1 Decoupled Association
                                                 ▼
+------------------------------------------------------------------------------------------------+
|                                  FACTUAL VERIFICATION DOMAIN                                   |
|   DestinationVerification Container (Status: unverified -> in_review -> verified / etc.)       |
|   ├── VerificationEvidence (Official Gazettes, DTPC Circulars, GPS Tracks, Surveys)           |
|   └── VerificationRecord (Append-Only Historical Ledger per Factual Field with SHA-256 Hashes) |
+------------------------------------------------------------------------------------------------+
```

### 1.1 Core Architectural Invariants

1. **Fact-Level Decoupling**: Editorial publication of a destination does NOT imply that every fact is verified. Conversely, a destination with unverified or disputed fields may still be published in draft-verified mode as long as its basic editorial criteria are met.
2. **Four-Eyes Principle (Anti-Self-Approval)**: Contributors and Curators who submit evidence for a destination are strictly prohibited from certifying facts substantiated by that evidence (`actor.accountId !== evidence.submittedBy`). For destination authors, anti-self-verification represents an **unresolved schema dependency** (see Section 1.2).
3. **Preservation of Certified Facts**: Rejecting or disputing a new submission or update MUST NEVER overwrite or purge previously verified facts. Historical verifications remain permanently recorded in the append-only ledger `verification_records`.
4. **Cryptographic Drift Detection (Future Implementation Contract)**: When administrative PATCH updates (`requireRole("curator", "super_admin")`) modify destination fields, the future Task 12.2 implementation must atomically compare the SHA-256 hash of the canonical JSON field value against `verified_value_snapshot_hash`. Any mismatch automatically flags that field as `needs_update` while leaving other verified facts intact.
5. **Real-Time Expiration Evaluation**: Expired verifications (`valid_until IS NOT NULL AND valid_until < CURRENT_TIMESTAMP`) must not continue to be presented as verified if a background cron job has not executed. Applications evaluate validity dynamically on read.
6. **Fail-Closed Evidence Privacy**: Evidentiary documents, gazette scans, GPS telemetry, and submitter accounts are confidential by default. Evidence is never exposed to public consumers or unauthenticated callers.
7. **Restricted Coordinate Protection**: Evidence supporting restricted destinations (e.g., GPS track logs of sensitive ecological sites) must strictly adhere to the 3-Tier Coordinate Privacy model and never expose unmasked coordinates.

### 1.2 Unresolved Schema Dependency: Destination Authorship Tracking

> [!WARNING]
> **Schema Boundary Finding**: The existing `destinations` table in `prisma/schema.prisma` and Stage A database migrations (`20261114000002_phase2_destinations_spatial`) contains NO `created_by` or `author_id` column, nor an author foreign-key relationship to `accounts(id)`.
>
> While Task 11 records an immutable event in `audit_logs` (`action = 'destination.create'`, `actor_account_id = actor.id`), `audit_logs` is an operational security ledger governed by data retention lifecycles (`retention_expires_at` on `audit_log_telemetry`) and is NOT a permanent domain-level foreign-key relationship.
>
> **Architectural Policy**:
> 1. Native anti-self-approval IS immediately enforceable between evidence submitters (`verification_evidence.submitted_by`) and fact verifiers (`verification_records.verified_by`).
> 2. Enforcing anti-self-approval between *destination creators* and *fact verifiers* requires an explicit future schema migration adding `created_by UUID NOT NULL REFERENCES accounts(id)` to the `destinations` table. Until that migration is approved and applied, author-specific verification and dispute workflows remain an **unresolved schema dependency**.
> 3. In Stage A, dispute capabilities on `POST /admin/verification/:destinationId/dispute-field` are strictly administrative, restricted to `curator` and `super_admin` in exact accordance with `api-authorization-matrix.md` Module G.

### 1.3 Dual-Source Flag Model & Moderation Schema Dependency

The `flagged` container status can be triggered by two separate and independent sources:
1. **Verification-Originated Safety Dispute**:
   - Raised via `POST /admin/verification/:destinationId/dispute-field` (TR-08) when any certified fact (such as `safety_advisories`, `entry_fees`, or `location_coordinates`) is disputed.
   - Handled and resolved by curators / super administrators (`curator`, `super_admin`) via TR-13.
   - Stored at field level: `field_statuses[field] == 'disputed'` and recorded in `verification_records`.
2. **Moderation-Originated Safety Flag**:
   - Raised by moderators (`moderator` role) handling community safety reports, user complaints, regulatory injunctions, or emergency content takedowns in the moderation domain (TR-08).
   - Handled and resolved exclusively by moderators in the moderation domain (TR-14). Curators have **zero jurisdiction** over moderation-domain safety actions.

> [!WARNING]
> **Stage A Schema Boundary & Resolution Invariant**:
> 1. In Stage A (`prisma/schema.prisma` and migration `20261114000003_phase3_verification_audit`), `destination_verifications` contains only a single `overall_status VARCHAR(32)` column. It has **no** `moderation_flag_active` boolean column, incident identifier, or moderation table foreign key.
> 2. Therefore, the Stage A database schema **cannot natively persist** separate flag origins. The distinction is an architectural and service-level integration contract. Distinguishing and persisting these states in the database requires an explicit future schema migration (adding `moderation_flag_active BOOLEAN NOT NULL DEFAULT FALSE` or provisioning a `destination_moderation_incidents` table).
> 3. **The TR-13 Resolution Guard & Two-Phase Semantics**: A curator resolving a verification-level factual dispute (TR-13) operates in two distinct phases:
>    - **Phase 1 (Target Field Resolution)**: The target field dispute successfully resolves (`field_statuses[targetField]` transitions to `'in_review'` or `'verified'`) without error upon valid curator submission.
>    - **Phase 2 (Container Status Evaluation)**: Following target field resolution, the container status is evaluated against `updatedFieldStatuses`. If `moderationFlagActive === true` or any field in `updatedFieldStatuses` remains disputed (`any(fieldStatus === 'disputed' for fieldStatus in updatedFieldStatuses)`), the container `overall_status` **MUST REMAIN `'flagged'`**.
>    - **Error-Code Separation**: The error code `409 ACTIVE_MODERATION_FLAG_EXISTS` is returned strictly if an operation attempts to bypass or clear an active moderation safety hold; it is **never** returned merely because another verification field remains disputed. Conversely, `409 VERIFICATION_CONFLICT` applies if an operation attempts an invalid container-level status override while verification fields remain disputed in `updatedFieldStatuses`. Normal curator dispute resolution succeeds (HTTP 200) and updates the field while the container remains `flagged`.
>    - Only when BOTH `moderationFlagActive === false` AND zero fields remain disputed in `updatedFieldStatuses` may the container exit `'flagged'` and transition to its recomputed aggregate status (`verified`, `partially_verified`, `needs_update`, or `in_review` via the ordered evaluation rules of `ComputeOverallVerificationStatus`).
> 4. **The TR-14 Moderation Release Guard**: A moderator releasing a moderation safety flag (TR-14) **MUST NOT** clear an active verification factual dispute. If ANY field remains disputed (`any(fieldStatus === 'disputed' for fieldStatus in fieldStatuses)`), the container `overall_status` **MUST REMAIN `'flagged'`**.
> 5. **Dual-Resolution Invariant**: A destination flagged exits `'flagged'` if and only if **both** independent safety hold conditions are cleared:
>    - `moderationFlagActive == FALSE` (TR-14), AND
>    - `count(fields where fieldStatus == 'disputed') == 0` (evaluated against `updatedFieldStatuses` in TR-13).

---

## 2. Verification Database Architecture (Existing Stage A Schema)

The verification domain operates on three core tables provisioned in Stage A (`migration: 20261114000003_phase3_verification_audit`). Zero database schema modifications are permitted.

```
+-----------------------------+       1:1 (CASCADE)       +------------------------------------+
|        destinations         | ────────────────────────> |     destination_verifications      |
|-----------------------------|                           |------------------------------------|
| id (PK)                     |                           | id (PK)                            |
| slug                        |                           | destination_id (FK, Unique)        |
| title                       |                           | overall_status                     |
| publication_status          |                           | assigned_curator_id (FK, SET NULL) |
| primary_category_id (FK)    |                           | field_statuses (JSONB)             |
| ...                         |                           | curator_queue_notes                |
| (NO created_by column)      |                           | last_audited_at, next_audit_due_at |
+-----------------------------+                           +------------------------------------+
       │                                                              │ 1:N (CASCADE)           │ 1:N (CASCADE)
       │ 1:N (CASCADE)                                                ▼                         ▼
       │                                                 +-------------------------+ +-------------------------+
       │                                                 |  verification_evidence  | |  verification_records   |
       │                                                 |-------------------------| |-------------------------|
       │                                                 | id (PK)                 | | id (PK)                 |
       │                                                 | verification_id (FK)    | | verification_id (FK)    |
       │                                                 | evidence_type           | | destination_id (FK)     |
       │                                                 | document_url            | | field                   |
       │                                                 | source_organization     | | status                  |
       │                                                 | official_reference_code | | verified_by (FK)        |
       │                                                 | notes                   | | evidence_id (FK,SETNULL)|
       │                                                 | submitted_by (FK)       | | verified_value_snapshot |
       │                                                 | submitted_at            | | confidence_level        |
       │                                                 +-------------------------+ | notes, valid_until      |
       │                                                                             | timestamp               |
       └────────────────────────────────────────────────────────────────────────────>+-------------------------+
```

### 2.1 `destination_verifications` (Verification Container)
- **Table Name**: `destination_verifications`
- **Relationship**: 1:1 with `destinations` via `destination_id` (Unique, Foreign Key with `ON DELETE CASCADE`).
- **Persisted Columns**:
  - `id`: UUID Primary Key (`gen_random_uuid()`).
  - `destination_id`: UUID Unique foreign key to `destinations(id)`.
  - `overall_status`: VARCHAR(32) constrained by check constraint `ck_verifications_status`:
    `('unverified', 'in_review', 'needs_update', 'partially_verified', 'verified', 'flagged')`. Default `'unverified'`.
  - `assigned_curator_id`: UUID foreign key to `accounts(id)` (`ON DELETE SET NULL`). Allows curator queue assignment.
  - `field_statuses`: JSONB map of current fact-level statuses (e.g. `{"location_coordinates": "verified", "opening_hours": "needs_update"}`).
  - `last_audited_at`: TIMESTAMPTZ recording when the most recent field verification was certified.
  - `next_audit_due_at`: TIMESTAMPTZ defining the next mandatory drift/re-audit deadline.
  - `curator_queue_notes`: TEXT containing internal curator remarks for queue triage.
- **Indexes**:
  - `idx_verifications_status` on `(overall_status)`.
  - `idx_verifications_curator` on `(assigned_curator_id) WHERE assigned_curator_id IS NOT NULL`.
  - `idx_verifications_next_due` on `(next_audit_due_at) WHERE next_audit_due_at IS NOT NULL`.

### 2.2 `verification_evidence` (Documentary Proof)
- **Table Name**: `verification_evidence`
- **Relationship**: 1:N child of `destination_verifications` via `verification_id` (`ON DELETE CASCADE`).
- **Persisted Columns**:
  - `id`: UUID Primary Key (`gen_random_uuid()`).
  - `verification_id`: UUID foreign key to `destination_verifications(id)`.
  - `evidence_type`: VARCHAR(50) constrained by `ck_evidence_type`:
    `('government_gazette', 'department_circular', 'official_website', 'on_site_gps_track', 'photographic_proof', 'curator_affidavit', 'field_survey_sheet')`.
  - `document_url`: TEXT storing private storage object URI. Presigned URLs are generated on demand.
  - `source_organization`: VARCHAR(150) specifying issuing authority (e.g. "Kerala Forest & Wildlife Department", "DTPC Wayanad").
  - `official_reference_code`: VARCHAR(100) nullable gazette reference code or circular serial number.
  - `notes`: TEXT explaining what facts this evidence substantiates.
  - `submitted_by`: UUID foreign key to `accounts(id)` (`ON DELETE RESTRICT`).
  - `submitted_at`: TIMESTAMPTZ default `CURRENT_TIMESTAMP`.
- **Indexes**:
  - `idx_evidence_verification_id` on `(verification_id)`.
  - `idx_evidence_type` on `(evidence_type)`.

> [!IMPORTANT]
> **Persisted vs. Storage-Provider Metadata Separation**:
> The `verification_evidence` database table persists **only** the 9 columns listed above.
>
> Storage-provider attributes (such as S3/R2 `VersionId`, `ETag`, `ChecksumSHA256`, `file_size_bytes`, `mime_type`, and `is_restricted`) are **not** persisted as database columns in the current Stage A schema. They are validated at ingestion time (via ephemeral upload tickets and S3 `HeadObject`). Storing them as native columns is a future schema migration requirement.

### 2.3 `verification_records` (Append-Only Historical Ledger)
- **Table Name**: `verification_records`
- **Relationship**: 1:N child of `destination_verifications` and `destinations` (`ON DELETE CASCADE`).
- **Persisted Columns**:
  - `id`: UUID Primary Key (`gen_random_uuid()`).
  - `verification_id`: UUID foreign key to `destination_verifications(id)` (`ON DELETE CASCADE`).
  - `destination_id`: UUID foreign key to `destinations(id)` (`ON DELETE CASCADE`).
  - `field`: VARCHAR(50) constrained by `ck_records_field`:
    `('location_coordinates', 'opening_hours', 'entry_fees', 'safety_advisories', 'accessibility', 'contact_info', 'historical_facts', 'governing_authority')`.
  - `status`: VARCHAR(32) constrained by `ck_records_status`:
    `('verified', 'disputed', 'needs_update', 'unverified')`.
    *(Note: `in_review` is NOT a permitted status in `verification_records`. It exists only on the container and JSONB field map).*
  - `verified_by`: UUID foreign key to `accounts(id)` (`ON DELETE RESTRICT`). Verifier identity.
  - `evidence_id`: UUID foreign key to `verification_evidence(id)` (`ON DELETE SET NULL`).
  - `verified_value_snapshot_hash`: VARCHAR(64) SHA-256 hash of canonical JSON field value at certification time.
  - `confidence_level`: VARCHAR(50) constrained by `ck_records_confidence`:
    `('official_authority', 'on_site_inspection', 'documentary_cross_reference', 'community_consensus')`.
  - `notes`: TEXT containing curator audit rationale, field survey notes, or dispute justification.
  - `timestamp`: TIMESTAMPTZ default `CURRENT_TIMESTAMP`.
  - `valid_until`: TIMESTAMPTZ nullable expiration date for time-sensitive facts.
- **Indexes**:
  - `idx_records_dest_field` on `(destination_id, field)`.
  - `idx_records_verification_id` on `(verification_id)`.
  - `idx_records_timestamp` on `(timestamp DESC)`.

### 2.4 Cascade Deletion vs. Application-Level Immutability

> [!WARNING]
> **Database Immutability Finding**:
> In PostgreSQL, foreign keys `fk_records_destination`, `fk_records_verification`, and `fk_evidence_verification` are configured with `ON DELETE CASCADE`. If a `destination` is deleted, PostgreSQL cascades and physically deletes all associated `destination_verifications`, `verification_records`, and `verification_evidence` rows.
>
> Furthermore, unlike `audit_logs` (which is protected by database trigger `trg_prevent_audit_log_mutation`), `verification_records` has **no database-level anti-mutation or anti-deletion trigger**.
>
> **Architecture & Retention Guarantees**:
> 1. **Current Immutability Standard**: Strictly **application-level**. The API exposes no DELETE or UPDATE routes for `verification_records`. Records are exclusively inserted (`INSERT`).
> 2. **Future Retention-Safe Requirement**: To prevent physical deletion of audit history when destinations are decommissioned:
>    - The system must adopt soft-deletion (`deleted_at` tombstoning) for `destinations`.
>    - A future migration should alter foreign keys to `ON DELETE RESTRICT` or redirect deleted histories to an immutable archive table, backed by an anti-deletion trigger `trg_prevent_verification_record_mutation`.

---

## 3. Field-Level Verification Model & Canonical Attributes

My Travelroad audits 8 discrete, authoritative factual fields. Factual claims are evaluated independently.

| Canonical Field Identifier (`field`) | Underlying Target Data Model | Evidence Requirement | Mandatory / Recommended Validity TTL | Null `validUntil` Policy |
| :--- | :--- | :--- | :--- | :--- |
| `location_coordinates` | `destination_locations.coordinates`, altitude, accuracy | **Mandatory Evidence** (`on_site_gps_track`, `field_survey_sheet`, `official_website`) | Permanent (No mandatory expiry) | Permanent fact. NULL represents perpetual validity unless physically relocated. |
| `opening_hours` | `destination_opening_hours.weeklySchedule`, seasonal | **Discretionary** (Evidence preferred; on-site inspection permitted with notes) | **Recommended**: 12 Months | NULL permitted for perpetually open public sites (`always_open`). Otherwise 12m recommended. |
| `entry_fees` | `destination_opening_hours.feeStructure`, policy | **Mandatory Evidence** (`department_circular`, `government_gazette`, `official_website`) | **MANDATORY**: 12 Months (Fiscal tariff review) | Prohibited for paid sites. Must supply expiration <= 12m. NULL permitted only for `entryFeePolicy = 'free'`. |
| `safety_advisories` | `destination_opening_hours.advisoryNote`, restrictions | **Mandatory Evidence** (`department_circular`, `government_gazette`, `curator_affidavit`) | **MANDATORY**: 6 Months (Pre-monsoon hazard review) | Prohibited. Must supply seasonal expiration date <= 6m. Expired advisories force immediate re-audit. |
| `accessibility` | Physical accessibility, wheelchair/pathway info | **Discretionary** (On-site survey preferred; notes mandatory if evidence omitted) | **Recommended**: 24 Months | Permitted if certified as permanent terrain attribute. |
| `contact_info` | Official phone numbers, email, managing office | **Discretionary** (Direct telephone/in-person check permitted with notes) | **Recommended**: 12 Months | Permitted, but queue triage recommends annual verification check. |
| `historical_facts` | Heritage background, monuments, ASI status | **Mandatory Evidence** (`government_gazette`, `official_website`, `curator_affidavit`) | Permanent (No mandatory expiry) | Permanent fact. NULL represents perpetual validity. |
| `governing_authority` | Legal custodian (Forest Dept, DTPC, ASI, Panchayat) | **Mandatory Evidence** (`government_gazette`, `department_circular`) | Permanent (No mandatory expiry) | Permanent fact. NULL represents perpetual validity until legal gazette changes. |

### 3.1 Field Status vs. Record Status Domains

To eliminate state machine contradictions, statuses are strictly partitioned across three structural domains:

1. **Container Aggregate Status (`destination_verifications.overall_status`)**:
   - Persisted in DB column `overall_status`.
   - Constrained by `ck_verifications_status`: `('unverified', 'in_review', 'needs_update', 'partially_verified', 'verified', 'flagged')`.
2. **Field State Map (`destination_verifications.field_statuses` JSONB)**:
   - Dynamic map in JSONB: `Record<VerificationField, FieldStatus>`.
   - Permitted values: `'unverified'`, `'in_review'`, `'verified'`, `'disputed'`, `'needs_update'`.
3. **Historical Ledger Entry (`verification_records.status`)**:
   - Persisted in DB column `status`.
   - Constrained by `ck_records_status`: `('verified', 'disputed', 'needs_update', 'unverified')`.
   - *(Note: A record is only appended when a transition decision is certified. It NEVER stores `'in_review'`)*.

### 3.2 Real-Time Query Evaluation of Expiration
Expired facts must not appear verified if a background cron job has failed or experienced latency. All query interfaces (public and admin) must execute **real-time read-time status resolution**:

$$\text{EffectiveStatus}(field) = \begin{cases}
\text{'needs\_update'} & \text{if } status = \text{'verified'} \land validUntil \ne \text{null} \land validUntil < \text{CURRENT\_TIMESTAMP} \\
status & \text{otherwise}
\end{cases}$$

- **NULL `valid_until` Policy**: When `valid_until` IS NULL, no time-based expiration is evaluated. The field remains in its certified status indefinitely unless modified or explicitly disputed.
- **Background Cron Role**: A background job may periodically sweep expired fields and append a historical `needs_update` record, but immediate consumer read correctness does NOT depend on cron execution.

### 3.3 Authoritative Aggregate Status Computation Algorithm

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

> [!NOTE]
> **Post-Resolution Evaluation, Canonical Precedence & Reachability Validation**:
> Following a TR-13 curator field resolution, `ComputeOverallVerificationStatus` is evaluated with `updatedFieldStatuses` (the map after target field resolution).
> - If Step 1 returns `'flagged'` (because `moderationFlagActive == TRUE`), or Step 2 returns `'flagged'` (because another field in `updatedFieldStatuses` is `'disputed'`), leaving the container in `'flagged'` is the **expected deterministic aggregate result**, not an application error. The field resolution operation completes successfully (HTTP 200).
> - When zero fields are disputed and the moderation flag is inactive, the container exits `'flagged'` into its recomputed aggregate status, strictly following the ordered precedence of the algorithm:
>   1. **Step 8 (`'verified'`)**: `coreVerifiedCount == 4 && needsUpdateCount == 0`
>   2. **Step 9 (`'needs_update'`)**: `needsUpdateCount > 0` (takes precedence over partial verification)
>   3. **Step 10 (`'partially_verified'`)**: `verifiedCount > 0 && coreVerifiedCount < 4 && needsUpdateCount == 0`
>   4. **Step 11 (`'in_review'`)**: `needsUpdateCount == 0 && verifiedCount == 0 && inReviewCount > 0`
> - **Reachability of the Four Exit States & Step 12 Fallback Invariant**:
>   - The canonical algorithm concludes with Step 12: `RETURN 'unverified'`. Step 12 is preserved unconditionally as the foundational fallback for initial draft containers (e.g. TR-01) where all fields are `'unverified'`.
>   - However, under TR-13, an authorized curator resolves a previously disputed field by transitioning it to either `'verified'` or `'in_review'`. Consequently, `updatedFieldStatuses` is guaranteed to contain at least one field that is either `'verified'` (matching Step 8, 9, or 10) or `'in_review'` (matching Step 9, 10, or 11).
>   - Because at least one field in `updatedFieldStatuses` is guaranteed to be `'verified'` or `'in_review'`, Step 12 (`unverified`) cannot be reached following TR-13 exit. The container exits `flagged` exclusively into one of the four reachable aggregate states: `verified`, `partially_verified`, `needs_update`, or `in_review`.
> - Explicit error codes (`409 ACTIVE_MODERATION_FLAG_EXISTS` or `409 VERIFICATION_CONFLICT`) are emitted only if an API request explicitly attempts an invalid container-level transition or attempts to clear a hold that the caller lacks jurisdiction to modify.

---

## 4. Authoritative Lifecycle & State Machine Transitions

### 4.1 Master State Transition Table

The following table is the single authoritative specification governing all lifecycle state transitions across containers, fields, and records, strictly matching `docs/architecture/api-authorization-matrix.md` Module G and Module F:

| # | Current State | Target State | Scope | Trigger / Endpoint | Authorized Actor | Preconditions & Guard Checks | Emitted Audit Action | Historical Record Behavior |
| :-: | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **TR-01** | `[*] / None` | `unverified` | Container | `destination.create` (`POST /admin/destinations`) | `contributor`, `curator`, `super_admin` | Destination draft created. Initial container inserted. | `destination.create` | No `VerificationRecord` appended. |
| **TR-02** | `unverified` | `in_review` | Container | `POST /admin/verification/:id/assign` | `curator`, `super_admin` | Destination exists; curator account is active. | `verification.assign` | No `VerificationRecord` appended. |
| **TR-03** | `unverified` | `in_review` | Field (JSONB) | `POST /admin/verification/:id/assign` | `curator`, `super_admin` | Container transitions to `in_review`. | `verification.assign` | No `VerificationRecord` appended. |
| **TR-04** | `in_review` | `verified` | Field & Record | `POST /admin/verification/:id/verify-field` | `curator`, `super_admin` | Evidence attached if mandatory; Four-eyes check (`actor.id !== evidence.submittedBy`); Snapshot hash computed. | `verification.field_verify` | **Appends `VerificationRecord`** (`status: 'verified'`, `hash`, `valid_until`). |
| **TR-05** | `in_review` | `partially_verified` | Container | `POST /admin/verification/:id/verify-field` | `curator`, `super_admin` | At least 1 field certified `verified`; core fields < 4; 0 fields `disputed`. | `verification.field_verify` | Driven by field certifications. |
| **TR-06** | `in_review` / `partially_verified` | `verified` | Container | `POST /admin/verification/:id/verify-field` | `curator`, `super_admin` | All 4 core fields certified `verified`; 0 fields `needs_update` or `disputed`. | `verification.field_verify` | Driven by field certifications. |
| **TR-07** | `in_review` / `verified` | `disputed` | Field & Record | `POST /admin/verification/:id/dispute-field` | `curator`, `super_admin` | Dispute justification notes provided (min 10 chars). Curators/Admins only per Module G. | `verification.field_dispute` | **Appends `VerificationRecord`** (`status: 'disputed'`). Prior verified records preserved. |
| **TR-08** | Any | `flagged` | Container | `POST /admin/verification/:id/dispute-field` (Safety field) OR External Moderation Flag | `curator`, `super_admin` (Verification) / Moderation Domain Event | Dual Triggers: Safety advisory disputed (Verification) OR active moderation safety flag (Moderation). Moderators do NOT call Module G. | `verification.flagged` / `moderation.flagged` | Container marked `flagged`. Public safety warning activated. |
| **TR-09** | `verified` | `needs_update` | Field & Record | Automated Content Drift on `PATCH /admin/destinations/:id` | Task 12.2 Service Trigger (Triggered by `curator`, `super_admin` update) | Administrative destination update modifies certified field; SHA-256 hash mismatch detected. | `destination.field_drift` | **Appends `VerificationRecord`** (`status: 'needs_update'`). Previous records preserved. |
| **TR-10** | `verified` / `partially_verified` | `needs_update` | Container | Automated Content Drift on `PATCH /admin/destinations/:id` | Task 12.2 Service Trigger | At least one certified field downgraded to `needs_update` due to administrative update hash drift. | `destination.field_drift` | Driven by field drift. |
| **TR-11** | `verified` | `needs_update` | Field (Query-Time / Cron) | Expiration Trigger | Automated Read / Cron | `valid_until IS NOT NULL` AND `valid_until < CURRENT_TIMESTAMP`. | `verification.field_expired` | Dynamic read evaluation; cron appends record on maintenance cycle. |
| **TR-12** | `disputed` / `needs_update` | `in_review` | Field (JSONB) | Fresh Evidence / Curator Re-Audit Assignment | `curator`, `super_admin` | Fresh evidence attached or queue item reassigned for re-audit. | `verification.reopened` | No record appended; status reset to `in_review` in JSONB map. |
| **TR-13** | `flagged` | `in_review` / `verified` / `partially_verified` / `needs_update` (computed) | Field (JSONB) & Container | Verification Dispute Resolution (`curator`, `super_admin`) | `curator`, `super_admin` | **Two-Phase Operation**: 1) Target field dispute successfully resolved by authorized curator; field updates in JSONB map (`field_statuses[targetField]` transitions to `'in_review'` or `'verified'`). 2) Container re-evaluated against `updatedFieldStatuses`: remains `flagged` if `moderationFlagActive === true` or any field in `updatedFieldStatuses` remains disputed. **Error Mapping**: `409 ACTIVE_MODERATION_FLAG_EXISTS` returned only if an operation attempts to clear a moderation-originated flag; `409 VERIFICATION_CONFLICT` returned only if an operation attempts an invalid container-level status override while verification disputes remain. Exits `flagged` if and only if moderation flag is inactive AND zero fields remain disputed in `updatedFieldStatuses`, transitioning strictly via canonical ordered precedence: Step 8 `'verified'` (`coreVerifiedCount == 4 && needsUpdateCount == 0`), Step 9 `'needs_update'` (`needsUpdateCount > 0`), Step 10 `'partially_verified'` (`verifiedCount > 0 && coreVerifiedCount < 4 && needsUpdateCount == 0`), or Step 11 `'in_review'` (`needsUpdateCount == 0 && verifiedCount == 0 && inReviewCount > 0`). Step 12 (`unverified`) is unreachable under TR-13. | `verification.dispute_resolved` | Field updated in JSONB map. Container re-evaluated via aggregate algorithm; exits `flagged` into recomputed status (`verified`, `partially_verified`, `needs_update`, or `in_review`) only if moderation flag is inactive AND zero fields remain disputed after resolution. |
| **TR-14** | `flagged` | `in_review` / computed | Container (Moderation Lock) | Moderation Safety Flag Release (Moderation Domain Event / Interlock) | `moderator` (Moderation Domain Event; NOT Module G) | Moderation incident/ticket resolved in moderation subsystem. **Dual-Flag Guard**: If any field in `field_statuses` is `disputed` (`any(fieldStatus === 'disputed' for fieldStatus in fieldStatuses)`), container MUST REMAIN `flagged` until curator resolves dispute via TR-13. | `moderation.flag_released` | Moderation safety lock released. Container re-evaluated via algorithm; exits `flagged` only if zero fields remain disputed. |

### 4.2 State Machine Diagram (Unified Container & Field Flow)

```mermaid
stateDiagram-v2
    [*] --> unverified : Destination Created

    unverified --> in_review : Curator Assigned (TR-02)

    in_review --> partially_verified : 1+ Facts Verified (TR-05)
    in_review --> verified : All Core Facts Verified (TR-06)
    in_review --> disputed : Discrepancy Found (TR-07)

    partially_verified --> verified : All Core Facts Verified (TR-06)
    partially_verified --> needs_update : Drift (TR-09) or Expiry (TR-11)
    partially_verified --> disputed : Fact Contradicted (TR-07)

    verified --> needs_update : Drift (TR-09) or Expiry (TR-11)
    verified --> disputed : Fact Contradicted (TR-07)

    disputed --> in_review : Re-Audit Assigned (TR-12)
    needs_update --> in_review : Fresh Evidence / Re-Audit (TR-12)

    state "Safety / Injunction Flag (Dual-Source)" as FlaggedGroup {
        disputed --> flagged : Critical Safety Dispute (TR-08)
        verified --> flagged : Moderation Safety Action (Future Integration TR-08)
        partially_verified --> flagged : Moderation Safety Action (Future Integration TR-08)
        flagged --> flagged : Target Field Resolved (TR-13 Field Scope)\n[Field status updated in JSONB; container remains flagged if Moderation Flag Active OR Other Field Disputed]
        flagged --> verified : All Core Facts Certified (TR-13 Container Exit)\n[Condition: Moderation Inactive, Zero Disputed, coreVerifiedCount == 4, needsUpdateCount == 0]
        flagged --> partially_verified : Partial Facts Certified (TR-13 Container Exit)\n[Condition: Moderation Inactive, Zero Disputed, verifiedCount > 0, coreVerifiedCount < 4, needsUpdateCount == 0]
        flagged --> needs_update : Stale or Drifted Facts (TR-13 Container Exit)\n[Condition: Moderation Inactive, Zero Disputed, needsUpdateCount > 0]
        flagged --> in_review : Pending Verification Audit (TR-13 Container Exit)\n[Condition: Moderation Inactive, Zero Disputed, needsUpdateCount == 0, verifiedCount == 0, inReviewCount > 0]
        flagged --> in_review : Moderation Flag Release (TR-14)\n[Guard: Blocked if Any Field Disputed]
    }
```

**Two-Phase Semantics of TR-13 in `flagged` State:**
1. **Target Field Resolution (Field Scope)**: When a curator resolves a factual dispute on a destination currently in `flagged` status, the specific field status in `field_statuses` successfully transitions from `'disputed'` to `'in_review'` or `'verified'`. This field-level operation succeeds unconditionally for authorized curators (represented by the self-transition `flagged --> flagged`).
2. **Container Status Recomputation (Container Scope)**: Following target field resolution, the container status is evaluated against `updatedFieldStatuses` via `ComputeOverallVerificationStatus`:
   - **Holds Active (Container Remains `flagged`)**: If `moderationFlagActive === true` or any other field in `updatedFieldStatuses` remains `'disputed'`, the container **remains in `'flagged'`** (represented by the self-transition `flagged --> flagged`).
   - **All Holds Cleared (Container Exits `'flagged'`)**: If `moderationFlagActive === false` AND zero fields remain disputed in `updatedFieldStatuses`, the container exits `'flagged'` strictly in accordance with the ordered evaluation rules of `ComputeOverallVerificationStatus`:
     - `flagged --> verified` (Step 8): When all 4 core fields are certified `'verified'` and zero certified fields have expired or drifted (`coreVerifiedCount == 4 && needsUpdateCount == 0`).
     - `flagged --> needs_update` (Step 9): When at least one certified field has expired or drifted (`needsUpdateCount > 0`), taking precedence over partial verification.
     - `flagged --> partially_verified` (Step 10): When `needsUpdateCount == 0`, at least 1 field is verified, and fewer than 4 core fields are verified (`verifiedCount > 0 && coreVerifiedCount < 4 && needsUpdateCount == 0`).
     - `flagged --> in_review` (Step 11): When `needsUpdateCount == 0`, `verifiedCount == 0`, and at least one field has status `'in_review'` (`inReviewCount > 0`). Earlier conditions (`needs_update` and `partially_verified`) take precedence; `in_review` is reached only when zero verified and zero expired facts exist.
   - **Reachability Validation & The `unverified` Fallback**:
     - The canonical algorithm concludes with Step 12: `RETURN 'unverified'`. Step 12 is preserved unconditionally as the foundational fallback for initial draft containers (e.g. TR-01) where all fields are `'unverified'`.
     - However, under TR-13, an authorized curator resolves a previously disputed field by transitioning it to either `'verified'` or `'in_review'`. Consequently, `updatedFieldStatuses` is guaranteed to contain at least one field that is either `'verified'` (matching Step 8, 9, or 10) or `'in_review'` (matching Step 9, 10, or 11).
     - Because at least one field in `updatedFieldStatuses` is guaranteed to be `'verified'` or `'in_review'`, Step 12 (`unverified`) cannot be reached following TR-13 exit. The container exits `flagged` exclusively into one of the four reachable aggregate states: `verified`, `partially_verified`, `needs_update`, or `in_review`.

---

## 5. Separation-of-Duties & Four-Eyes Policy

To protect platform integrity and prevent conflicts of interest, My Travelroad enforces the following explicit rules:

### 5.1 Authorship, Evidence Submitter & Dispute Rules
- **Stage A Current Capabilities**:
  - `POST /admin/verification/:destinationId/dispute-field` is strictly an administrative endpoint reserved for `curator` and `super_admin`.
  - Evidence submitters are natively barred from certifying facts citing their own evidence (`actor.accountId !== evidence.submittedBy`).
  - `PATCH /admin/destinations/:id` is strictly an administrative route reserved for `curator` and `super_admin`. Contributors CANNOT edit or revise destinations after draft submission.
- **Future Capabilities Requiring Schema Migration**:
  - Adding `created_by UUID REFERENCES accounts(id)` to `destinations` will enable native author tracking, enabling:
    1. Author anti-self-certification enforcement.
    2. Author-specific self-dispute workflows.
- **Non-Administrative Contributor Reporting**:
  - In Stage A, contributors cannot update destinations or invoke verification dispute endpoints.
  - General community and contributor error reporting will be implemented as a separate non-administrative public endpoint (e.g. `POST /api/v1/destinations/:id/reports` in Stage B), NEVER as an administrative verification route.

### 5.2 Super Admin Governance & Break-Glass Policy
- Super Admins are bound by the Four-Eyes Principle during routine operations.
- **Break-Glass Override**: If an urgent public safety hazard requires immediate verification override by a single super administrator (e.g. disaster closure), the request must supply an explicit `breakGlassOverride: true` parameter accompanied by mandatory `breakGlassRationale` (minimum 50 characters). The action emits a high-priority `SECURITY_ALERT` audit log entry.

---

## 6. Evidentiary Standards, Direct Storage & Ingestion Pipeline

### 6.1 The 7 Canonical Evidence Types

| Evidence Type (`evidence_type`) | Acceptable Formats | Primary Authority / Example |
| :--- | :--- | :--- |
| `government_gazette` | Signed Official PDF Gazette extract | Kerala Government Gazette, ASI Notifications |
| `department_circular` | Administrative Order / Circular PDF | Kerala Forest & Wildlife Dept, Tourism Dept |
| `official_website` | Archived URL snapshot, verified authority portal | `keralatourism.org`, `dtpckerala.com` |
| `on_site_gps_track` | GPX / GeoJSON track log (HDOP < 2.0, 4+ satellites) | Certified Curator Field GPS, DTPC surveyor |
| `photographic_proof` | Geotagged photograph (+/- 50m of centroid) | Official signpost, tariff board, safety board |
| `curator_affidavit` | Signed digital affidavit statement | Senior Lead Curator, Regional Tourism Officer |
| `field_survey_sheet` | Standardized inspection checklist PDF | DTPC Field Survey Team, Accredited Guide |

### 6.2 Ingestion Architecture & Confidential Storage

```mermaid
sequenceDiagram
    autonumber
    actor Curator
    participant API as Admin Verification API
    participant Redis as Redis Ticket Store
    participant Storage as Private S3 Bucket (No CDN)
    participant DB as PostgreSQL 16
    participant Audit as Audit Log Ledger

    Curator->>API: POST /api/v1/admin/verification/evidence-ticket
    API->>Redis: SET upload_ticket:{id} (actor, destId, sizeLimit, mimeTypes) TTL=15m
    API-->>Curator: Presigned S3 Upload URL + ticketId

    Curator->>Storage: PUT document to private bucket (Object Lock / Versioning)
    Storage-->>Curator: 200 OK (Upload Succeeded)

    Curator->>API: POST /api/v1/admin/verification/:id/evidence (ticketId, evidenceType, metadata)
    API->>Redis: GETDEL upload_ticket:{id} (Atomic Single-Use Check)
    API->>Storage: HeadObject (Validate size <= 25MB, MIME, capture ETag & VersionId)
    API->>DB: INSERT INTO verification_evidence (9 persisted columns)
    API->>Audit: recordAuditLog('verification.evidence_attach')
    API-->>Curator: 201 Created (Evidence Record Attached)
```

- **Storage Security**: Storage buckets are isolated with Object Versioning enabled. No public CDN or direct URL mapping exists.
- **Presigned Access**: Download URLs have a maximum TTL of 15 minutes and require authenticated `curator` or `super_admin` tokens.

---

## 7. Destination Content Drift (Task 12.2 Implementation Contract)

In Task 11, destination mutations (`PATCH /api/v1/admin/destinations/:id`) update descriptions, categories, and locations, restricted strictly to `curator` and `super_admin`.

In the upcoming Task 12.2 implementation, authorized administrative destination mutations will enforce an **atomic content drift contract**:

```mermaid
flowchart TD
    Update["Authorized Curator or Super Admin Submits PATCH /api/v1/admin/destinations/:id"] --> Trans["BEGIN Database Transaction ($transaction)"]
    Trans --> Mutate["Execute Destination Mutation"]
    Mutate --> CheckFields{"Did any verifiable fact field change?"}
    CheckFields -- No --> Commit["Commit Transaction & Exit"]
    CheckFields -- Yes --> Hash["Compute Canonical SHA-256 Hash of New Field Data"]
    Hash --> Fetch["Fetch verified_value_snapshot_hash from latest VerificationRecord"]
    Fetch --> Match{"Does Hash Match Snapshot?"}
    Match -- Yes --> Commit
    Match -- No --> Downgrade["Update destination_verifications.field_statuses[field] = 'needs_update'"]
    Downgrade --> Append["Append VerificationRecord(status: 'needs_update', snapshot_hash: newHash)"]
    Append --> Recompute["Recompute overall_status via Algorithm"]
    Recompute --> Audit["Record audit_log('destination.field_drift')"]
    Audit --> Commit
```

This guarantees that:
1. No unverified modification can silently retain a verified badge.
2. Historical verification records are permanently preserved.
3. Destination update and verification invalidation are 100% transactional and atomic.
4. Drift detection is triggered strictly by authorized administrative edits, with zero contributor permissions implied.

---

## 8. Moderation Separation & Public Projection

### 8.1 Moderator vs. Curator Domain Separation
- **Moderator Scope**: Moderators resolve user safety reports, abuse complaints, and legal takedowns (`moderator` role). They do NOT certify factual accuracy, triage verification queues, or inspect documentary gazettes.
- **Curator Scope**: Curators verify factual claims against evidence (`curator` role). They do NOT moderate accounts or manage suspensions.
- **Moderation Safety Interlock (Future Integration Dependency)**:
  - Moderators have **zero access** to Module G endpoints (`/api/v1/admin/verification/*`).
  - When a moderator resolves an emergency safety report or flags a destination in the moderation domain, the interlock updating `destination_verifications.overall_status = 'flagged'` represents a **future moderation-subsystem integration dependency**.
  - No existing Stage A moderation endpoint or automatic interlock exists today. It must not be represented as an administrative verification route.
  - The Stage A schema persists only a single `overall_status VARCHAR(32)` column and lacks native flag-source tracking (`moderation_flag_active BOOLEAN`). Natively tracking dual flag origins requires an explicit future schema migration.
- **Authoritative Resolution Guard & Dual-Resolution Invariant**:
  - The moderation domain remains solely authoritative for its own flag lifecycle. A curator cannot unflag a destination flagged by moderation.
  - **TR-13 Guard & Error Disentanglement**: Curators executing TR-13 resolve verification-level factual disputes (transitioning `field_statuses[targetField]` from `'disputed'` to `'in_review'` or `'verified'`). The target field resolution succeeds without error (HTTP 200).
    - If `moderationFlagActive === true` or any field in `updatedFieldStatuses` remains `'disputed'`, the container `overall_status` **MUST REMAIN `'flagged'`**.
    - **Error-Code Invariant**:
      - `409 ACTIVE_MODERATION_FLAG_EXISTS` is emitted strictly if an operation attempts to clear or bypass a moderation-originated safety flag.
      - `409 VERIFICATION_CONFLICT` is emitted strictly if an operation attempts an invalid container-level transition while verification fields in `updatedFieldStatuses` remain disputed.
      - An active moderation flag error is **never** reported merely because another verification field remains disputed.
    - Only when `moderationFlagActive === false` AND zero fields remain disputed in `updatedFieldStatuses` may the container exit `'flagged'`.
  - **TR-14 Guard**: Moderation domain flag release (TR-14) releases the moderation safety lock, but **MUST NOT** clear an active verification dispute. If ANY field in `field_statuses` remains `'disputed'` (`any(fieldStatus === 'disputed' for fieldStatus in fieldStatuses)`), the container `overall_status` **MUST REMAIN `'flagged'`**.
  - **Dual-Resolution Invariant**: A destination flagged exits `'flagged'` if and only if **both** independent authorities have explicitly resolved their respective flags:
    1. No moderation-originated safety flag remains active (`moderationFlagActive == FALSE`).
    2. No field has status `'disputed'` in `updatedFieldStatuses` (`count(fields where fieldStatus == 'disputed') == 0`).
    After both conditions are satisfied, recompute the aggregate status using the existing field-status and expiration rules.

#### Multi-Dispute Partial Resolution Example:
Consider a destination where both `entry_fees` and `opening_hours` are disputed:
1. **Initial State**: `field_statuses.entry_fees == 'disputed'`, `field_statuses.opening_hours == 'disputed'`, `moderationFlagActive == false`, and container `overall_status == 'flagged'`.
2. **Curator Action**: A curator resolves `entry_fees` via `POST /admin/verification/:destinationId/dispute-field` (attaching verified tariff proof).
3. **Field Resolution (Phase 1)**: The `entry_fees` field successfully transitions to `'verified'` (or `'in_review'`) in `updatedFieldStatuses`.
4. **Container Evaluation (Phase 2)**: The system evaluates `ComputeOverallVerificationStatus(updatedFieldStatuses, validUntilMap, moderationFlagActive)`:
   - `moderationFlagActive` is false.
   - Step 2 detects that `opening_hours` is still `'disputed'` in `updatedFieldStatuses`.
   - The container **remains in `'flagged'`** status.
5. **Error Reporting Invariant**: The curator's resolution request completes successfully (HTTP 200). Absolutely **no active moderation flag error (`ACTIVE_MODERATION_FLAG_EXISTS`)** is reported, because the moderation flag is inactive and `opening_hours` is a verification dispute. If an operation explicitly attempts an invalid container-level status override, it receives `409 VERIFICATION_CONFLICT`, never `ACTIVE_MODERATION_FLAG_EXISTS`.

#### Dual-Resolution Invariant Scenarios & Examples

| Situation | Active Moderation Flag | Active Field Verification Disputes | Expected Overall Status | Resolution Behavior & Error Mapping |
| :--- | :---: | :---: | :---: | :--- |
| **Verification dispute active, moderation flag inactive** | ❌ Inactive (`false`) | ⚠️ `entry_fees` is `'disputed'` | `flagged` | Moderation flag is inactive, but verification dispute persists. Step 2 of `ComputeOverallVerificationStatus` keeps container `flagged`. Normal field resolution succeeds. `VERIFICATION_CONFLICT` applies only if an invalid container transition is attempted; never reports `ACTIVE_MODERATION_FLAG_EXISTS`. |
| **Moderation flag active, verification disputes clear** | ⚠️ Active (`true`) | ❌ None (zero disputed fields) | `flagged` | Factual verifications are clear, but active moderation safety hold persists. Step 1 of `ComputeOverallVerificationStatus` locks container to `flagged`. Any attempt to clear the container via verification routes is rejected with `ACTIVE_MODERATION_FLAG_EXISTS`. |
| **Both moderation flag and verification dispute active** | ⚠️ Active (`true`) | ⚠️ `safety_advisories` is `'disputed'` | `flagged` | Both safety holds active; distinct reasons preserved. Curator resolves target field successfully, but container remains `flagged` due to both holds. Attempting to clear the moderation hold returns `ACTIVE_MODERATION_FLAG_EXISTS`. |
| **Two fields disputed; curator resolves one; another remains disputed; moderation flag is inactive** | ❌ Inactive (`false`) | ⚠️ 1 resolved, 1 disputed (e.g. `entry_fees` resolved, `opening_hours` disputed) | `flagged` | Curator resolves `entry_fees` successfully (HTTP 200). Check against `updatedFieldStatuses` detects `opening_hours` remains disputed. Container remains `flagged`. No active moderation flag error reported. Invalid container override rejected with `VERIFICATION_CONFLICT`. |
| **Both moderation flag released and all verification disputes resolved** | ❌ Inactive (`false`) | ❌ None (zero disputed fields in `updatedFieldStatuses`) | **Recomputed Aggregate Status** (`verified`, `partially_verified`, `needs_update`, or `in_review`) | Both independent safety holds are cleared (`moderationFlagActive == FALSE` and zero disputed fields). Container exits `flagged` and evaluates aggregate status via canonical ordered rules of `ComputeOverallVerificationStatus`: Step 8 `'verified'` (`coreVerifiedCount == 4 && needsUpdateCount == 0`), Step 9 `'needs_update'` (`needsUpdateCount > 0`), Step 10 `'partially_verified'` (`verifiedCount > 0 && coreVerifiedCount < 4 && needsUpdateCount == 0`), or Step 11 `'in_review'` (`needsUpdateCount == 0 && verifiedCount == 0 && inReviewCount > 0`). Step 12 (`'unverified'`) is unreachable under TR-13. |

### 8.2 Public Verification Response Projection
When `overall_status == 'flagged'` (originating from a verification dispute, moderation safety flag, or both), public consumers receive a sanitized summary with all verified badges suppressed:

```json
{
  "verificationSummary": {
    "overallStatus": "flagged",
    "lastAuditedAt": "2026-11-15T16:10:00.000Z",
    "safetyAdvisoryWarning": true,
    "verifiedBadges": []
  }
}
```

When no safety flags are active, public consumers receive the standard verified badges:

```json
{
  "verificationSummary": {
    "overallStatus": "verified",
    "lastAuditedAt": "2026-11-15T16:10:00.000Z",
    "safetyAdvisoryWarning": false,
    "verifiedBadges": [
      {
        "field": "location_coordinates",
        "label": "Verified GPS Coordinates",
        "confidenceLevel": "on_site_inspection"
      },
      {
        "field": "entry_fees",
        "label": "Verified Admission Tariff",
        "confidenceLevel": "official_authority"
      }
    ]
  }
}
```

### 8.3 Public Suppression & Masking Invariants
- **Evidence Documents**: `document_url`, evidence file IDs, and upload tickets are strictly suppressed.
- **Operational Notes**: `curator_queue_notes`, dispute justifications, and auditor account IDs are suppressed.
- **Safety Flags & Badge Suppression**: Whenever `overall_status == 'flagged'`, `verifiedBadges` is projected as an empty array `[]`. Absolutely zero public verified badges may be rendered while any safety flag remains active.
- **Disputed / Expired Facts**: Disputed or expired facts (`needs_update`) are stripped from `verifiedBadges` and may display a cautionary note.
- **Restricted Coordinates**: For restricted destinations (`is_restricted = true`), public endpoints return only masked centroids or NULL coordinates, regardless of whether coordinates are verified.

---

## 9. Threat Model & Abuse Countermeasures

| Threat Scenario | Vector / Exploit | Architectural Countermeasure | Enforcement Layer |
| :--- | :--- | :--- | :--- |
| **Self-Approval / Collusion** | Evidence submitter certifies their own evidence. | Four-Eyes Rule: `actor.id !== evidence.submitted_by` enforced on `POST /verify-field`. | Service / API Layer |
| **Author Anti-Self-Verification** | Author certifies own destination draft. | Documented as an **unresolved schema dependency** requiring `created_by` column in a future schema migration. | Future Migration / Service |
| **Silent Overwrite on Mutation** | Administrative editor alters admission fees or coordinates, inheriting existing verified status. | Cryptographic Snapshot Hashing: Task 12.2 atomic transaction detects drift and downgrades field to `needs_update`. | Service `$transaction` |
| **Contributor Mutation Exploitation** | Contributor attempts to modify destination records directly or bypass verification. | Strict RBAC: `PATCH /admin/destinations/:id` protected by `requireRole("curator", "super_admin")`. Contributors denied with `403`. | Middleware RBAC |
| **Moderator Verification Overreach** | Moderator attempts to verify or resolve factual verification disputes. | Strict Module G Denial: All `/admin/verification/*` endpoints deny `moderator` with `403 FORBIDDEN_ACCESS`. | Middleware RBAC |
| **Curator Moderation Flag Bypass** | Curator attempts to unflag container while active moderation safety report exists. | TR-13 Guard: System evaluates `moderationFlagActive`. If true, unflagging blocked with `409 ACTIVE_MODERATION_FLAG_EXISTS`. Never emitted for verification disputes. | Service / API Layer |
| **Premature Container Transition with Remaining Disputes** | Client or curator attempts invalid container status override while other fields in `updatedFieldStatuses` remain disputed. | State Machine / Aggregate Guard: Target field dispute resolves, but container remains `flagged`. Explicit invalid transition rejected with `409 VERIFICATION_CONFLICT` (does NOT report `ACTIVE_MODERATION_FLAG_EXISTS`). | Service / API Layer |
| **Sensitive Coordinate Leakage** | GPX track logs of ecologically restricted tiger reserve or nesting site uploaded as evidence. | Confidential Evidence Barrier: Private storage, no CDN, presigned URLs require `curator`/`super_admin`. Public location view masks coordinates. | Storage / Middleware / SQL View |
| **Stale Verification Exposure** | Seasonal monsoon waterfall closed or fees increased, but background cron hasn't executed. | Query-Time Real-Time Evaluation: Dynamic read resolution converts expired verifications to `needs_update` immediately. | Service Read Layer |
| **Evidence Tampering / Forgery** | Uploaded document swapped or tampered post-verification. | Private Storage Object Lock & S3 Versioning: VersionId and ETag captured on ingestion. | Storage Provider Layer |
| **Audit Ledger Repudiation** | Curator disputes past certification or deletes historical verification record. | Append-Only Design: No UPDATE/DELETE routes. Historical records permanent. Documented future anti-deletion DB trigger. | Application API / Future Trigger |
| **Cascade Deletion Data Loss** | Destination deletion cascade-purges verification history. | Documented schema behavior (`ON DELETE CASCADE`). Future requirement: soft deletes and `ON DELETE RESTRICT`. | Future Schema Evolution |

---

## 10. Summary & Sign-off

This architectural workflow directly aligns with the actual Stage A database schema, eliminates all unsupported schema and route assumptions, establishes one authoritative lifecycle state machine, and specifies complete security boundaries for Task 12.1-R9:
1. Distinct separation between verification-originated safety disputes and moderation-originated safety flags.
2. Two-phase TR-13 semantics separating target field resolution (which succeeds unconditionally for authorized curators) from container aggregate status evaluation.
3. Updated Mermaid state machine diagram with exact guard conditions matching the canonical ordered algorithm for `partially_verified` (`verifiedCount > 0, coreVerifiedCount < 4, needsUpdateCount == 0`) and `in_review` (`needsUpdateCount == 0, verifiedCount == 0, inReviewCount > 0`).
4. Mathematically verified reachability of the four aggregate exit states (`verified`, `partially_verified`, `needs_update`, `in_review`) and preservation of Step 12 (`unverified`) as the draft creation fallback.
5. Dedicated TR-14 moderation release event with generalized dual-resolution guards across all 8 canonical fields (`any(fieldStatus === 'disputed' for fieldStatus in fieldStatuses)`).
6. Disentangled error-code mapping between `ACTIVE_MODERATION_FLAG_EXISTS` (moderation hold bypass) and `VERIFICATION_CONFLICT` (invalid container transition with remaining disputes).
7. Comprehensive documentation of multi-field dispute partial resolution (`entry_fees` and `opening_hours`).
8. Complete public badge suppression whenever `overall_status == 'flagged'`.
9. Explicit documentation of the unresolved schema dependency for native moderation flag tracking.
