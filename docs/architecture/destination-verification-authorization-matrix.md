# Destination Verification Authorization & Security Matrix

**Document Version:** 1.0.0  
**Phase:** Stage A Production Core  
**Domain:** Security Engineering, Access Control & Authorization Boundaries  
**Reference Document:** `docs/architecture/api-authorization-matrix.md` (Module G)  

---

## 1. Executive Summary & Authorization Architecture

The Destination Verification subsystem enforces strict Role-Based Access Control (RBAC) and separation of duties to ensure that factual tourism data published on My Travelroad is accurate, independently audited, and uncompromised by conflicts of interest.

```
                                  AUTHORIZATION BOUNDARIES
                                  
   +───────────────────────────────────+             +───────────────────────────────────+
   |         EDITORIAL ROLES           |             |        VERIFICATION ROLES         |
   |                                   |             |                                   |
   |   contributor                     |             |   curator                         |
   |   - Draft destinations            |   STRICT    |   - Triage verification queue     |
   |   - Submit content updates        |  SEPARATION |   - Inspect documentary evidence  |
   |   - Suggest evidence artifacts    |  OF DUTIES  |   - Certify / dispute facts       |
   |   * CANNOT verify own work        | ──────────> |   * CANNOT self-verify own drafts |
   +───────────────────────────────────+             +───────────────────────────────────+
                     │                                                 │
                     ▼                                                 ▼
   +───────────────────────────────────+             +───────────────────────────────────+
   |         MODERATION ROLES          |             |        GOVERNANCE ROLES           |
   |                                   |             |                                   |
   |   moderator                       |             |   super_admin                     |
   |   - Review user reports           |             |   - Final escalation authority    |
   |   - Flag safety hazards           |             |   - Override queue assignments    |
   |   * CANNOT certify facts          |             |   - Full immutable audit logging  |
   +───────────────────────────────────+             +───────────────────────────────────+
```

### 1.1 Core Security Principles

1. **Discrete Non-Inheriting Roles**: Platform roles (`traveler`, `contributor`, `curator`, `moderator`, `super_admin`) are non-overlapping. Roles do not automatically inherit capabilities from other roles. A `moderator` has zero authority to certify facts or view confidential verification evidence, and a `curator` has zero authority to moderate accounts or manage suspensions.
2. **Four-Eyes Principle (Anti-Self-Approval)**: Under no circumstances may an actor verify, certify, or dispute a destination or evidence submission that they created, edited, or submitted. Even if an account holds the `curator` or `super_admin` role, if `actor.accountId === destination.createdBy` or `actor.accountId === evidence.submittedBy`, any attempt to certify that fact is blocked with HTTP `403 Forbidden` (`SELF_VERIFICATION_PROHIBITED`).
3. **Confidentiality by Default**: Evidentiary documents, field survey sheets, and official reference records are internal operational assets. They are completely inaccessible to public consumers (`traveler`, unauthenticated users) and general `contributor` accounts.
4. **Append-Only Non-Repudiation**: Verification decisions produce immutable audit records in `verification_records` and operational events in `audit_logs`. Once recorded, verification records cannot be updated or deleted by any user or administrator.

---

## 2. Role Definitions & Verification Capabilities

| Platform Role (`UserRole`) | Account Type | Verification Queue Access | Evidence Submission | Fact Certification (`verify-field`) | Dispute Fact (`dispute-field`) | Historical Audit Trail |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **Traveler** (`traveler`) | `individual` | ❌ Denied | ❌ Denied | ❌ Denied | ❌ Denied | ❌ Denied (Public summary only) |
| **Contributor** (`contributor`) | `individual` | ❌ Denied | Suggest only via draft | ❌ Denied (Separation of duties) | ❌ Denied | ❌ Denied |
| **Curator** (`curator`) | `individual` | ✅ Permitted (Assigned / Queue) | ✅ Permitted | ✅ Permitted (Except self-created) | ✅ Permitted | ✅ Permitted |
| **Moderator** (`moderator`) | `individual` | ❌ Denied | ❌ Denied | ❌ Denied | ❌ Denied (Safety flag only) | ❌ Denied |
| **Super Admin** (`super_admin`) | `individual` | ✅ Permitted (Global) | ✅ Permitted | ✅ Permitted (Except self-created) | ✅ Permitted | ✅ Permitted |
| **System Account** (`system`) | `system` | ❌ Blocked | ❌ Blocked | ❌ Blocked | ❌ Blocked | ❌ Blocked |

---

## 3. Comprehensive Endpoint-Level Authorization Matrix

Every verification endpoint requires an authenticated Bearer JWT token issued to an active individual account. System accounts (`type = 'system'`) and pending-verification accounts (`status = 'pending_verification'`) are strictly rejected.

| Method & Endpoint | Public | Traveler | Contributor | Curator | Moderator | Super Admin | Ownership & Guard Checks | Input Validation & Preconditions | Rejection Codes |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- | :--- | :--- |
| `GET /api/v1/admin/verification/queue` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | Filter by `assignedCuratorId` or unassigned items. | Query params: `status`, `assignedCuratorId`, `page`, `limit`. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS` |
| `GET /api/v1/admin/verification/:destinationId` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | None. Read-only access to verification container. | `destinationId` must be a valid UUID. Destination must exist. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS`<br/>`404 NOT_FOUND` |
| `POST /api/v1/admin/verification/:destinationId/assign` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | Self-assignment or reassignment. Curators cannot assign self to self-created drafts. | Body: `{ "curatorId": UUID }`. Target curator must have active `curator` or `super_admin` role. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS`<br/>`404 NOT_FOUND` |
| `POST /api/v1/admin/verification/:destinationId/evidence` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | Direct-to-storage upload ticket validation (`ticket.accountId === actor.accountId`). | Validated upload ticket; allowed MIME types; valid `evidenceType` enum. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS`<br/>`400 BAD_REQUEST`<br/>`422 UNPROCESSABLE_ENTITY` |
| `POST /api/v1/admin/verification/:destinationId/verify-field` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | **Anti-Self-Approval**: Assert `actor.accountId !== destination.createdBy` and `actor.accountId !== evidence.submittedBy`. | Body: `field`, `confidenceLevel`, `evidenceId` (optional), `validUntil` (optional), `notes`. Valid field enum. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS`<br/>`400 BAD_REQUEST`<br/>`404 NOT_FOUND`<br/>`409 CONFLICT` |
| `POST /api/v1/admin/verification/:destinationId/dispute-field` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | Permitted for all authorized curators to flag discrepancies. | Body: `field`, `notes` (mandatory, min 10 chars). Valid field enum. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS`<br/>`400 BAD_REQUEST`<br/>`404 NOT_FOUND` |
| `GET /api/v1/admin/verification/:destinationId/history` | ❌ | ❌ | ❌ | ✅ | ❌ | ✅ | Complete historical audit log of all `VerificationRecord` entries. | `destinationId` must be a valid UUID. | `401 UNAUTHORIZED`<br/>`403 FORBIDDEN_ACCESS`<br/>`404 NOT_FOUND` |

---

## 4. State Transition Authorization Matrix

Every state transition on the verification container (`destination_verifications`) and individual factual fields (`field_statuses`) is governed by an explicit authorization rule, invariant checks, and side effects.

### 4.1 Container-Level State Transitions (`overall_status`)

| Transition | From State | To State | Trigger Event | Permitted Roles | Preconditions & Guard Checks | Side Effects & Audit Emitted |
| :---: | :--- | :--- | :--- | :--- | :--- | :--- |
| **T-1** | `unverified` | `in_review` | `POST /assign` | `curator`, `super_admin` | Destination exists; assigned curator is an active `curator` or `super_admin`. | Sets `assigned_curator_id`; records `audit_log('verification.assign')`. |
| **T-2** | `in_review` | `partially_verified` | `POST /verify-field` | `curator`, `super_admin` | At least 1 field certified as `verified`; zero fields `disputed`. | Updates `last_audited_at`; records `audit_log('verification.field_verify')`. |
| **T-3** | `in_review` | `verified` | `POST /verify-field` | `curator`, `super_admin` | All 4 core fields (`location_coordinates`, `opening_hours`, `entry_fees`, `governing_authority`) certified `verified`. | Sets `last_audited_at`; sets `next_audit_due_at` (minimum of field `valid_until` values). |
| **T-4** | Any | `flagged` | Safety Dispute / Moderation Flag | `moderator`, `super_admin` | Critical safety advisory disputed or formal moderation notice recorded. | Emits `audit_log('verification.flagged')`; surfaces public safety alert banner. |
| **T-5** | `verified` | `needs_update` | Content Drift on PATCH | Automated Service Trigger | Editor updated destination field; SHA-256 snapshot hash mismatch detected. | Downgrades field to `needs_update`; recomputes `overall_status`; logs `audit_log('destination.field_drift')`. |
| **T-6** | `verified` | `needs_update` | Scheduled Expiry | Background Audit Cron | Field `valid_until < CURRENT_TIMESTAMP`. | Downgrades field to `needs_update`; updates queue triage priority. |
| **T-7** | `needs_update` | `in_review` | `POST /assign` or Re-Review | `curator`, `super_admin` | Updated evidence or field correction submitted for review. | Reopens queue item; preserves prior historical audit records. |

### 4.2 Field-Level State Transitions (`field_statuses[field]`)

| Transition | From State | To State | Permitted Roles | Guard Conditions | Invariant Guarantees |
| :---: | :--- | :--- | :--- | :--- | :--- |
| **F-1** | `unverified` | `in_review` | `curator`, `super_admin` | Destination container is `in_review`. | Field status updated to `in_review`. |
| **F-2** | `in_review` | `verified` | `curator`, `super_admin` | **Four-Eyes Guard**: `actor.id !== destination.created_by` AND `actor.id !== evidence.submitted_by`. | Appends `VerificationRecord`; captures SHA-256 canonical snapshot hash; sets `valid_until`. |
| **F-3** | `in_review` | `disputed` | `curator`, `super_admin` | Mandatory dispute justification note (minimum 10 characters). | Appends `VerificationRecord` with `status: 'disputed'`; prior verified records preserved. |
| **F-4** | `verified` | `needs_update` | Automated System | Target field in `destinations`, `destination_locations`, or `destination_opening_hours` changed. | Hash comparison mismatch; field status reset to `needs_update`; other fields untouched. |
| **F-5** | `disputed` | `in_review` | `contributor`, `curator` | Contributor submits revised data or supporting documentation. | Prior dispute preserved in audit history; field status reset to `in_review`. |

---

## 5. Anti-Self-Approval Enforcement (Four-Eyes Principle)

To eliminate collusion, self-promotion, and unchecked errors, My Travelroad enforces the **Four-Eyes Principle**:

```
                                ANTI-SELF-APPROVAL RULE
                                
   Contributor / Curator A creates draft destination (A is Author)
   ───────────────────────────────────────────────────────────────
   Curator A attempts to call POST /admin/verification/:id/verify-field
   
   EVALUATION:
   IF (actor.accountId === destination.createdBy) THEN
       REJECT with 403 Forbidden (Code: SELF_VERIFICATION_PROHIBITED)
       Message: "Curators cannot verify or certify destinations they authored."
   END IF
   
   RESULT:
   Must be audited and certified by independent Curator B or Super Admin C.
```

### 5.1 Enforced Separation Rules

1. **Rule 1 — Author Verification Prohibition**:
   `actor.accountId !== destination.createdBy`  
   An author (contributor or curator) who created the destination record is permanently prohibited from certifying any of its fields.
2. **Rule 2 — Submitter Evidence Certification Prohibition**:
   `actor.accountId !== evidence.submittedBy`  
   A curator who uploaded an evidence document (e.g. self-signed affidavit or surveyor track) cannot be the sole certifying authority for a fact substantiated by that evidence.
3. **Rule 3 — Assignment Neutrality**:
   A curator cannot assign themselves (`curatorId = actor.accountId`) to a destination that they authored. The API rejects self-assignment with `403 FORBIDDEN_ACCESS`.
4. **Rule 4 — Super Admin Policy**:
   Super Admins have platform-wide oversight, but the four-eyes rule remains binding: if a Super Admin created a destination draft, another Super Admin or independent Curator must execute the certification.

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
| Super Admin              | ✅ Upload Ticket Gated| ✅ Presigned 15m Link | ❌ No CDN Mapping     |
+--------------------------+-----------------------+-----------------------+-----------------------+
```

### 6.1 Upload & Ingestion Controls
1. **Presigned Ticket Authentication**:
   - Callers invoke an authenticated ticket generation endpoint. The ticket is bound to `actor.accountId`, `destinationId`, expected file size, and permitted MIME types (`image/jpeg`, `image/png`, `image/webp`, `application/pdf`, `application/gpx+xml`).
   - S3/R2 direct uploads write to an isolated `verification-evidence/` prefix with Object Lock / Versioning enabled.
2. **Atomic Ingestion**:
   - The API verifies that `actualObjectSize === ticket.fileSizeBytes` and `actualObjectSize <= 25MB`.
   - The S3 `VersionId`, `ETag`, and `ChecksumSHA256` are permanently bound to the `verification_evidence` row.

### 6.2 Coordinate Leakage Prevention on Restricted Destinations
- If an evidentiary file (e.g. GPX track or field survey sheet) contains raw coordinates for a destination flagged `is_restricted = true`:
  - The evidence record is marked `isRestricted = true`.
  - Evidence files are strictly excluded from all public API endpoints.
  - Public location endpoints (`GET /api/v1/destinations/:slug/location`) continue to project only masked centroids or NULL coordinates via the database view `v_public_destination_locations`.

---

## 7. Immutable Audit Trail & Non-Repudiation Architecture

Every verification action produces an immutable audit record in PostgreSQL.

### 7.1 Mandatory Audit Log Mapping

| Operational Action | Emitted `audit_logs.action` | Entity Type | Telemetry Snapshot Scope |
| :--- | :--- | :--- | :--- |
| Assign Curator | `verification.assign` | `verification` | `previousCuratorId`, `newCuratorId`, `destinationId` |
| Attach Evidence | `verification.evidence_attach` | `verification` | `evidenceId`, `evidenceType`, `sourceOrganization`, `documentRef` |
| Verify Field | `verification.field_verify` | `verification` | `field`, `confidenceLevel`, `evidenceId`, `snapshotHash`, `validUntil` |
| Dispute Field | `verification.field_dispute` | `verification` | `field`, `disputeNotes`, `previousStatus` |
| Automated Drift Detected | `destination.field_drift` | `destination` | `field`, `previousHash`, `newHash`, `statusChange` |
| Scheduled Expiry Flagged | `verification.field_expired` | `verification` | `field`, `expiredAt`, `scheduledReauditDue` |

### 7.2 Database Transaction & Fail-Closed Guarantee
All verification mutations are wrapped in database transactions (`$transaction`):
1. Insert into `verification_records`.
2. Update JSONB `field_statuses` and `overall_status` on `destination_verifications`.
3. Insert into `audit_logs` and `audit_log_telemetry`.
4. **Fail-Closed Security**: If any step (including audit logging) fails, the entire transaction rolls back. No unrecorded verification or un-audited state change can persist in PostgreSQL.

---

## 8. Error Codes & Rejection Taxonomy

| Error Code | HTTP Status | Description & Security Context |
| :--- | :---: | :--- |
| `AUTHENTICATION_REQUIRED` | `401` | Missing, expired, or invalid Bearer access token. |
| `FORBIDDEN_ACCESS` | `403` | Caller role lacks permission for the verification endpoint (e.g. traveler or contributor attempting to access curator queue). |
| `SELF_VERIFICATION_PROHIBITED` | `403` | Violation of the Four-Eyes Principle. Author or evidence submitter attempted to verify own submission. |
| `EMAIL_VERIFICATION_REQUIRED` | `403` | Account is in `pending_verification` state. Mutations are barred. |
| `RESOURCE_NOT_FOUND` | `404` | Destination or verification container does not exist. |
| `EVIDENCE_NOT_FOUND` | `404` | Referenced `evidenceId` does not exist or does not belong to this destination. |
| `INVALID_FIELD_SELECTION` | `400` | Target field is not one of the 8 canonical fields defined in `ck_records_field`. |
| `DISPUTE_NOTES_REQUIRED` | `400` | Attempted to dispute a field without providing minimum required justification notes. |
| `VERIFICATION_CONFLICT` | `409` | Concurrent verification conflict or state machine transition violation. |
| `AUDIT_LOG_FAILURE` | `500` | Mandatory audit record insertion failed. Transaction rolled back fail-closed. |

---

## 9. Verification & Compliance Sign-off

This authorization matrix strictly enforces the principle of least privilege, eliminates single-operator collusion risks via the four-eyes rule, protects confidential evidentiary documents, and guarantees non-repudiation across all factual certification workflows in My Travelroad.
