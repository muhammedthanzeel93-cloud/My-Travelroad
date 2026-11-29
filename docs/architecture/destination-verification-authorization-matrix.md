# Destination Verification Authorization & Security Matrix

**Document Version:** 1.9.0 (Task 12.1-R9 Canonical Algorithm Guard Alignment & Reachability Validation)
**Phase:** Stage A Production Core
**Domain:** Security Engineering, Access Control & Authorization Boundaries
**Reference Document:** `docs/architecture/api-authorization-matrix.md` (Module G & Module F)

---

## 1. Executive Summary & Authorization Architecture

The Destination Verification subsystem enforces strict Role-Based Access Control (RBAC), separation of duties, and non-repudiation across factual certification workflows in Kerala tourism data.

```
                                  AUTHORIZATION BOUNDARIES

   +───────────────────────────────────+             +───────────────────────────────────+
   |         EDITORIAL ROLES           |             |        VERIFICATION ROLES         |
   |                                   |             |                                   |
   |   contributor                     |             |   curator                         |
   |   - Draft destinations (POST)     |   STRICT    |   - Triage verification queue     |
   |   - Draft media submission        |  SEPARATION |   - Inspect documentary evidence  |
   |   * CANNOT mutate destinations    |  OF DUTIES  |   - Certify / dispute facts       |
   |   * CANNOT verify / dispute facts | ──────────> |   * CANNOT self-verify evidence   |
   +───────────────────────────────────+             +───────────────────────────────────+
                     │                                                 │
                     ▼                                                 ▼
   +───────────────────────────────────+             +───────────────────────────────────+
   |         MODERATION ROLES          |             |        GOVERNANCE ROLES           |
   |                                   |             |                                   |
   |   moderator                       |             |   super_admin                     |
   |   - Review user safety reports    |             |   - Final escalation authority    |
   |   - Flag critical safety hazards  |             |   - Override queue assignments    |
   |   * CANNOT access Module G        |             |   - Full immutable audit logging  |
   |   * CANNOT certify / dispute      |             |                                   |
   +───────────────────────────────────+             +───────────────────────────────────+
```

### 1.1 Core Security Principles

1. **Discrete Non-Inheriting Roles**: Platform roles (`traveler`, `contributor`, `curator`, `moderator`, `super_admin`) are discrete and non-overlapping. Roles do not automatically inherit permissions from other roles:
   - A `moderator` cannot verify facts, triage verification queues, view confidential evidence, or resolve verification disputes. All Module G administrative routes strictly deny moderators.
   - A `curator` cannot moderate accounts, process user reports, or manage account suspensions.
   - A `contributor` cannot mutate destinations via PATCH, access curator queues, certify verification records, or invoke administrative dispute endpoints.
2. **Four-Eyes Principle (Anti-Self-Approval)**:
   - An evidence submitter MUST NOT certify a factual claim using their own submitted evidence (`actor.accountId !== evidence.submittedBy`).
   - For destination authors, anti-self-approval represents an **unresolved schema dependency** (see Section 1.2).
3. **Confidentiality by Default**: Evidentiary documents, field survey sheets, and official reference records are internal operational assets. They are completely inaccessible to public consumers (`traveler`, unauthenticated users), `contributor`, and `moderator` accounts.
4. **Append-Only Non-Repudiation**: Verification decisions produce immutable audit records in `verification_records` and operational events in `audit_logs`. The API exposes no UPDATE or DELETE routes for `verification_records`.

### 1.2 Unresolved Schema Dependency: Destination Authorship Tracking

> [!WARNING]
> **Schema Boundary Finding**: The existing `destinations` table in `prisma/schema.prisma` contains no `created_by` or `author_id` column.
>
> **Security Implication & Enforcement**:
> - Native anti-self-approval IS immediately enforceable between evidence submitters (`verification_evidence.submitted_by`) and fact verifiers (`verification_records.verified_by`).
> - Restricting destination authors from self-verifying, as well as providing author-specific dispute workflows, cannot be enforced via permanent foreign keys in Stage A because the schema lacks an author relation.
> - While `audit_logs` records `destination.create`, audit telemetry is subject to retention expiration and cannot replace a database relation.
> - Adding `created_by UUID NOT NULL REFERENCES accounts(id)` is documented as an **unresolved schema dependency** for a future schema migration.
> - In Stage A, dispute permissions on `POST /admin/verification/:destinationId/dispute-field` remain strictly administrative, reserved for `curator` and `super_admin` in exact conformity with `docs/architecture/api-authorization-matrix.md` Module G.

### 1.3 Dual-Source Safety Flag Separation & Moderation Schema Dependency

Container-level `flagged` status originates from two discrete domains:
1. **Verification-Originated Safety Dispute**: Raised via `POST /admin/verification/:id/dispute-field` (TR-08) by `curator` or `super_admin` when a certified fact is contested. Resolved via TR-13 by curators.
2. **Moderation-Originated Safety Flag**: Raised by `moderator` handling community safety reports or legal injunctions in the moderation domain (TR-08). Released via TR-14 exclusively by moderators in the moderation domain.

> [!WARNING]
> **Stage A Schema Boundary & Resolution Guard**:
> - The Stage A schema (`destination_verifications`) contains only a single `overall_status VARCHAR(32)` column with no native `moderation_flag_active BOOLEAN` flag. Tracking separate flag origins natively is an **unresolved schema dependency** requiring a future schema migration.
> - **TR-13 Guard & Error Disentanglement**: Curators resolving verification-level disputes (TR-13) operate in two phases: target field dispute resolves successfully in `field_statuses` (Phase 1); container status is evaluated against `updatedFieldStatuses` (Phase 2). If `moderationFlagActive === true` or any field in `updatedFieldStatuses` remains disputed, the container **MUST REMAIN `'flagged'`**. The error code `409 ACTIVE_MODERATION_FLAG_EXISTS` applies strictly to attempts to clear moderation flags; `409 VERIFICATION_CONFLICT` applies strictly to invalid container-level status overrides when verification disputes remain. An active moderation flag error is **never** reported merely because another verification field remains disputed. Only when the moderation flag is inactive AND zero fields remain disputed in `updatedFieldStatuses` may the container exit `'flagged'` into its recomputed aggregate status (`verified`, `partially_verified`, `needs_update`, or `in_review` via the ordered evaluation rules of `ComputeOverallVerificationStatus`).
> - **TR-14 Guard**: Moderation domain flag release (TR-14) **MUST NOT** clear active verification disputes. If any field in `field_statuses` is disputed (`any(fieldStatus === 'disputed' for fieldStatus in fieldStatuses)`), the container **MUST REMAIN `'flagged'`**.
> - **Dual-Resolution Invariant**: A flagged container exits `'flagged'` only after **both** independent safety hold conditions are cleared:
>   1. `moderationFlagActive == FALSE` (TR-14), AND
>   2. `count(fields where fieldStatus == 'disputed') == 0` (evaluated against `updatedFieldStatuses` in TR-13).

---

## 2. Role Definitions & Verification Capabilities

| Platform Role (`UserRole`) | Account Type | Verification Queue Access | Evidence Submission | Fact Certification (`verify-field`) | Dispute Fact (`dispute-field`) | Read Evidence Artifacts |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **Traveler** (`traveler`) | `individual` | ❌ Denied | ❌ Denied | ❌ Denied | ❌ Denied | ❌ Denied (Public summary only) |
| **Contributor** (`contributor`) | `individual` | ❌ Denied | Suggest only via draft | ❌ Denied (Separation of duties) | ❌ Denied (Module G denied) | ❌ Denied |
| **Curator** (`curator`) | `individual` | ✅ Permitted (Queue / Assigned) | ✅ Permitted | ✅ Permitted (Except self-submitted evidence) | ✅ Permitted | ✅ Permitted (15m Presigned URL) |
| **Moderator** (`moderator`) | `individual` | ❌ Denied | ❌ Denied | ❌ Denied | ❌ Denied (Module G denied) | ❌ Denied |
| **Super Admin** (`super_admin`) | `individual` | ✅ Permitted (Global) | ✅ Permitted | ✅ Permitted (Except self-submitted evidence) | ✅ Permitted | ✅ Permitted (15m Presigned URL) |
| **System Account** (`system`) | `system` | ❌ Blocked | ❌ Blocked | ❌ Blocked | ❌ Blocked | ❌ Blocked |

---

## 3. Comprehensive Endpoint-Level Authorization Matrix

Every verification endpoint requires an authenticated Bearer JWT token issued to an active individual account (`status = 'active'`). System accounts (`type = 'system'`) and pending-verification accounts (`status = 'pending_verification'`) are strictly rejected.

This matrix strictly matches `docs/architecture/api-authorization-matrix.md` Module G:

| Method & Endpoint | Public | Traveler | Contributor | Curator | Moderator | Super Admin | Ownership & Guard Checks | Input Validation & Preconditions | Rejection Codes |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- | :--- | :--- |
| `GET /api/v1/admin/verification/queue` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | Filter by `assignedCuratorId` or unassigned items. | Query params: `status`, `assignedCuratorId`, `page`, `limit`. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS` |
| `GET /api/v1/admin/verification/:destinationId` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | None. Read-only access to verification container. | `destinationId` must be a valid UUID. Destination must exist. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS`<br/>`404 NOT_FOUND` |
| `POST /api/v1/admin/verification/:destinationId/assign` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | Self-assignment or reassignment. Curators cannot assign self to self-authored drafts (future dependency). | Body: `{ "curatorId": UUID }`. Target curator must have active `curator` or `super_admin` role. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS`<br/>`404 NOT_FOUND` |
| `POST /api/v1/admin/verification/:destinationId/evidence` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | Upload ticket validation (`ticket.accountId === actor.accountId`). | Validated upload ticket; allowed MIME types; valid `evidenceType` enum. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS`<br/>`400 BAD_REQUEST`<br/>`422 UNPROCESSABLE_ENTITY` |
| `POST /api/v1/admin/verification/:destinationId/verify-field` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | **Anti-Self-Approval**: Assert `actor.accountId !== evidence.submittedBy`. Assert evidence attached if field is mandatory. | Body: `field`, `confidenceLevel`, `evidenceId` (optional per schema, mandatory per policy for 5 fields), `validUntil`, `notes`. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS`<br/>`400 BAD_REQUEST`<br/>`404 NOT_FOUND`<br/>`409 CONFLICT` |
| `POST /api/v1/admin/verification/:destinationId/dispute-field` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | None. Restricted to authorized curators and super admins per Module G. | Body: `field`, `notes` (mandatory, min 10 chars). Valid field enum. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS`<br/>`400 BAD_REQUEST`<br/>`404 NOT_FOUND` |
| `GET /api/v1/admin/verification/:destinationId/history` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | Full historical audit log of all `VerificationRecord` entries. | `destinationId` must be a valid UUID. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS`<br/>`404 NOT_FOUND` |

---

## 4. Master State Transition Authorization Matrix

The following authoritative transition table defines every permissible transition across the verification container, in-memory/JSONB field statuses, and database `verification_records`, strictly matching `docs/architecture/api-authorization-matrix.md` Module G and Module F:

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

---

## 5. Separation-of-Duties & Four-Eyes Policy

### 5.1 Enforced Separation Rules

1. **Rule 1 — Evidence Submitter Certification Prohibition (Natively Enforced)**:
   `actor.accountId !== evidence.submittedBy`
   A curator who uploaded an evidence document (e.g. surveyor GPS track, gazette scan, or self-signed affidavit) CANNOT certify a factual claim substantiated by that evidence. Violation returns `403 Forbidden` (`SELF_VERIFICATION_PROHIBITED`).
2. **Rule 2 — Administrative Dispute Boundary (Module G Alignment)**:
   `POST /admin/verification/:destinationId/dispute-field` is strictly an administrative endpoint reserved for `curator` and `super_admin`. Contributors and moderators are denied access (`403 FORBIDDEN_ACCESS`).
3. **Rule 3 — Administrative Destination Mutation Boundary (Module F Alignment)**:
   `PATCH /admin/destinations/:id` is strictly an administrative route reserved for `curator` and `super_admin` (`requireRole("curator", "super_admin")`). Contributors cannot edit or revise destination records after initial draft creation.
4. **Rule 4 — Moderator Domain Separation & Resolution Authority**:
   - Moderators resolve safety reports and account flags in the moderation subsystem, but have zero access to administrative verification routes (`/admin/verification/*`). Moderation-driven safety flags updating verification state represent an external future integration dependency.
   - **Resolution Authority Guard & Error Code Separation**: The moderation domain is authoritative for the lifecycle of its own safety flags. Curators executing TR-13 **CANNOT** clear an active moderation safety flag (`409 ACTIVE_MODERATION_FLAG_EXISTS`). After resolving the target field, if `moderationFlagActive === true` or any field in `updatedFieldStatuses` remains disputed, the container **MUST REMAIN `'flagged'`**:
     - `409 ACTIVE_MODERATION_FLAG_EXISTS` is emitted strictly if an operation attempts to clear or bypass a moderation-originated safety flag. It is **never** reported merely because another verification field remains disputed.
     - `409 VERIFICATION_CONFLICT` is emitted strictly if an operation attempts an invalid container-level status override while verification fields remain disputed in `updatedFieldStatuses`.
     - Normal field dispute resolution succeeds (HTTP 200) for authorized curators even if other holds keep the container `flagged`.
     - When all safety holds are cleared (`moderationFlagActive == FALSE` and zero disputed fields), the container evaluates `ComputeOverallVerificationStatus`, transitioning strictly via canonical ordered precedence: Step 8 `'verified'` (`coreVerifiedCount == 4 && needsUpdateCount == 0`), Step 9 `'needs_update'` (`needsUpdateCount > 0`), Step 10 `'partially_verified'` (`verifiedCount > 0 && coreVerifiedCount < 4 && needsUpdateCount == 0`), or Step 11 `'in_review'` (`needsUpdateCount == 0 && verifiedCount == 0 && inReviewCount > 0`). Step 12 (`'unverified'`) is unreachable under TR-13.
     - Conversely, moderators releasing a safety flag (TR-14) **CANNOT** clear an active verification factual dispute if any field remains disputed (`any(fieldStatus === 'disputed' for fieldStatus in fieldStatuses)`).
   - **Dual-Resolution Invariant**: When safety holds exist, the destination remains `flagged` until both independent authorities have resolved their respective flags:
     1. `moderationFlagActive == FALSE` (TR-14), AND
     2. `count(fields where fieldStatus == 'disputed') == 0` (evaluated against `updatedFieldStatuses` in TR-13).
5. **Rule 5 — Author Self-Certification (Future Schema Dependency)**:
   A destination author MUST NOT certify facts on their own destination. Because `destinations` in Stage A lacks a `created_by` column:
   - Neither author anti-self-verification nor author self-dispute can be enforced authoritatively in Stage A.
   - Adding `created_by UUID NOT NULL REFERENCES accounts(id)` is an explicit future schema migration dependency.
   - Any contributor/community error-reporting capability will be designed as a separate non-administrative public endpoint (e.g. `POST /api/v1/destinations/:id/reports` in Stage B), never as an administrative verification route.
6. **Rule 6 — Super Admin Governance & Break-Glass**:
   Super Admins are bound by the Four-Eyes Principle during routine operations. Emergency override requires passing `breakGlassOverride: true` and `breakGlassRationale` (minimum 50 characters), which emits a high-priority `SECURITY_ALERT` audit log.

---

## 6. Evidence Privacy & Storage Access Control

Evidentiary assets are classified as **Confidential Verification Artifacts**.

```
+--------------------------------------------------------------------------------------------------+
|                                    STORAGE SECURITY MATRIX                                       |
+--------------------------+-----------------------+-----------------------+-----------------------+
| Actor Role               | Upload Presigned URL  | Private S3 Access     | Direct CDN Access     |
+--------------------------+-----------------------+-----------------------+-----------------------+
| Public / Unauthenticated | ❌ Prohibited         | ❌ Prohibited         | ❌ No CDN Mapping     |
| Traveler                 | ❌ Prohibited         | ❌ Prohibited         | ❌ No CDN Mapping     |
| Contributor              | ❌ Prohibited         | ❌ Prohibited         | ❌ No CDN Mapping     |
| Curator                  | ✅ Upload Ticket Gated| ✅ Presigned 15m Link | ❌ No CDN Mapping     |
| Moderator                | ❌ Prohibited         | ❌ Prohibited         | ❌ No CDN Mapping     |
| Super Admin              | ✅ Upload Ticket Gated| ✅ Presigned 15m Link | ❌ No CDN Mapping     |
+--------------------------+-----------------------+-----------------------+-----------------------+
```

### 6.1 Upload & Ingestion Controls
1. **Presigned Ticket Authentication**:
   - Tickets are stored ephemeral in Redis (`upload_ticket:{id}`) with 15-minute TTL.
   - Bound to `actor.accountId`, `destinationId`, expected file size (max 25MB), and permitted MIME types (`image/*`, `application/pdf`, `application/gpx+xml`).
2. **Atomic Single-Use Check**:
   - Ingestion API executes `GETDEL upload_ticket:{id}`.
   - S3 `HeadObject` validates object size, MIME type, and captures `ETag` and `VersionId`.
   - Inserts 9 persisted fields into `verification_evidence` in PostgreSQL.

### 6.2 Restricted Destination Coordinate Sequestration
- Evidence files (e.g. raw GPX tracks) for ecologically restricted destinations (`is_restricted = true`) are strictly internal.
- Presigned download URLs are restricted exclusively to `curator` and `super_admin`.
- Public APIs never expose evidence URLs, document IDs, or unmasked coordinates.

---

## 7. Mandatory Evidence Strictness Policy

While `verification_records.evidence_id` is defined as nullable (`evidence_id UUID NULL`) in PostgreSQL to support offline inspections, the application policy enforces strict evidence requirements:

| Canonical Field | Evidence Policy | Allowed Exceptions & Requirements |
| :--- | :--- | :--- |
| `location_coordinates` | **MANDATORY** | No exceptions. Must cite `on_site_gps_track`, `field_survey_sheet`, or `official_website`. |
| `entry_fees` | **MANDATORY** | No exceptions for paid sites. Must cite `department_circular`, `government_gazette`, or `official_website`. |
| `governing_authority` | **MANDATORY** | No exceptions. Must cite `government_gazette` or `department_circular`. |
| `safety_advisories` | **MANDATORY** | No exceptions. Must cite `department_circular`, `government_gazette`, or `curator_affidavit`. |
| `historical_facts` | **MANDATORY** | No exceptions. Must cite `government_gazette`, `official_website`, or `curator_affidavit`. |
| `opening_hours` | **Discretionary** | On-site physical audit permitted without evidence file only if `notes` contains detailed on-site audit rationale (min 30 chars). |
| `accessibility` | **Discretionary** | On-site terrain inspection permitted without evidence file only if `notes` contains detailed inspection observations (min 30 chars). |
| `contact_info` | **Discretionary** | Direct telephone/in-person verification permitted without evidence file only if `notes` records contact timestamp and official officer name (min 30 chars). |

---

## 8. Immutable Audit Trail & Non-Repudiation Architecture

Every verification action produces an immutable audit record in PostgreSQL.

### 8.1 Mandatory Audit Log Mapping

| Operational Action | Emitted `audit_logs.action` | Entity Type | Telemetry Snapshot Scope |
| :--- | :--- | :--- | :--- |
| Assign Curator | `verification.assign` | `verification` | `previousCuratorId`, `newCuratorId`, `destinationId` |
| Attach Evidence | `verification.evidence_attach` | `verification` | `evidenceId`, `evidenceType`, `sourceOrganization`, `officialReferenceCode` |
| Verify Field | `verification.field_verify` | `verification` | `field`, `confidenceLevel`, `evidenceId`, `snapshotHash`, `validUntil` |
| Dispute Field | `verification.field_dispute` | `verification` | `field`, `disputeNotes`, `previousStatus` |
| Content Drift Invalidation | `destination.field_drift` | `destination` | `field`, `previousHash`, `newHash`, `statusChange` |
| Expiration Downgrade | `verification.field_expired` | `verification` | `field`, `expiredAt`, `scheduledReauditDue` |

### 8.2 Database Transaction & Fail-Closed Guarantee
All verification mutations are wrapped in database transactions (`$transaction`):
1. Insert into `verification_records`.
2. Update JSONB `field_statuses` and `overall_status` on `destination_verifications`.
3. Insert into `audit_logs` and `audit_log_telemetry`.
4. **Fail-Closed Security**: If any step (including audit logging) fails, the entire transaction rolls back fail-closed.

---

## 9. Error Codes & Rejection Taxonomy

| Error Code | HTTP Status | Description & Security Context |
| :--- | :---: | :--- |
| `AUTHENTICATION_REQUIRED` | `401` | Missing, expired, or invalid Bearer access token. |
| `FORBIDDEN_ACCESS` | `403` | Caller role lacks permission for the verification endpoint (denied to traveler, contributor, moderator). |
| `SELF_VERIFICATION_PROHIBITED` | `403` | Four-Eyes Principle violation. Submitter attempted to certify fact citing own evidence. |
| `EMAIL_VERIFICATION_REQUIRED` | `403` | Account is in `pending_verification` state. Mutations are barred. |
| `RESOURCE_NOT_FOUND` | `404` | Destination or verification container does not exist. |
| `EVIDENCE_NOT_FOUND` | `404` | Referenced `evidenceId` does not exist or does not belong to this destination. |
| `EVIDENCE_REQUIRED` | `400` | Mandatory evidence missing for field requiring documentary proof. |
| `INVALID_FIELD_SELECTION` | `400` | Target field is not one of the 8 canonical fields defined in `ck_records_field`. |
| `DISPUTE_NOTES_REQUIRED` | `400` | Attempted to dispute a field without providing minimum required justification notes. |
| `ACTIVE_MODERATION_FLAG_EXISTS` | `409` | Attempted to unflag container verification state while an external moderation safety flag remains active in the moderation domain. Never returned merely because verification fields remain disputed. |
| `VERIFICATION_CONFLICT` | `409` | Concurrent verification conflict, state machine transition violation, or attempted invalid container transition (e.g. attempting to force container out of `flagged` while verification fields remain disputed in `updatedFieldStatuses`). |
| `AUDIT_LOG_FAILURE` | `500` | Mandatory audit record insertion failed. Transaction rolled back fail-closed. |

---

## 10. Verification & Compliance Sign-off

This authorization matrix strictly enforces least privilege matching `api-authorization-matrix.md` Module G and Module F, isolates moderation from verification, identifies the destination authorship and moderation flag schema dependencies, and defines comprehensive controls for Task 12.1-R9:
1. Complete separation of verification-originated safety disputes from external moderation-originated safety flags.
2. Two-phase TR-13 semantics separating target field resolution (succeeding unconditionally for authorized curators) from container aggregate status evaluation against `updatedFieldStatuses`, strictly aligned with canonical algorithm precedence across all four aggregate exit states (`'verified'`, `'partially_verified'`, `'needs_update'`, `'in_review'`) with mathematically validated reachability (Step 12 `'unverified'` preserved as draft creation fallback).
3. Dedicated TR-14 moderation release transition with generalized dual-resolution guards across all 8 canonical fields (`any(fieldStatus === 'disputed' for fieldStatus in fieldStatuses)`).
4. Disentangled error mapping between `ACTIVE_MODERATION_FLAG_EXISTS` (moderation hold bypass) and `VERIFICATION_CONFLICT` (invalid container transition with remaining disputes).
5. Alignment of all 4 dual-resolution invariant scenarios, including the multi-field dispute resolution case (`entry_fees` and `opening_hours`).
6. Total suppression of public verified badges whenever `overall_status == 'flagged'`.
