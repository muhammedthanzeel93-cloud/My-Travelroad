# Destination Verification Architecture & Workflow Specification

**Document Version:** 1.0.0  
**Phase:** Stage A Production Core  
**Domain:** Destination Verification, Fact Auditing & Evidentiary Proof  
**Reference Schema:** `prisma/schema.prisma`, `docs/architecture/database-architecture.md`  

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
2. **Four-Eyes Principle (Anti-Self-Approval)**: Contributors and Curators who create, update, or submit evidence for a destination are strictly prohibited from verifying or certifying that destination's fields (`destination.created_by !== actor.account_id` and `evidence.submitted_by !== actor.account_id`).
3. **Preservation of Certified Facts**: Rejecting or disputing a new submission or update MUST NEVER overwrite or purge previously verified facts. Historical verifications remain permanently recorded in the append-only ledger.
4. **Cryptographic Drift Detection**: Whenever a destination field is modified via administrative updates, the system compares the SHA-256 hash of the canonical JSON field value against `verified_value_snapshot_hash`. Any mismatch automatically flags that field as `needs_update` while leaving other verified facts intact.
5. **Fail-Closed Evidence Privacy**: Evidentiary documents, gazette scans, GPS telemetry, and submitter accounts are confidential by default. Evidence is never exposed to public consumers or unauthenticated callers.
6. **Restricted Coordinate Protection**: Evidence supporting restricted destinations (e.g., GPS track logs of sensitive ecological sites) must strictly adhere to the 3-Tier Coordinate Privacy model and never expose unmasked coordinates.

---

## 2. Verification Database Architecture (Existing Stage A Schema)

The verification domain operates on three core tables provisioned in Stage A (`migration: 20261114000003_phase3_verification_audit`). Zero database schema modifications are required.

```
+-----------------------------+       1:1       +------------------------------------+
|        destinations         | ─────────────── |     destination_verifications      |
|-----------------------------|                 |------------------------------------|
| id (PK)                     |                 | id (PK)                            |
| slug                        |                 | destination_id (FK, Unique)        |
| title                       |                 | overall_status                     |
| publication_status          |                 | assigned_curator_id (FK)           |
| ...                         |                 | field_statuses (JSONB)             |
+-----------------------------+                 | curator_queue_notes                |
                                                | last_audited_at, next_audit_due_at |
                                                +------------------------------------+
                                                    │ 1:N                     │ 1:N
                                                    ▼                         ▼
                                       +-------------------------+ +-------------------------+
                                       |  verification_evidence  | |  verification_records   |
                                       |-------------------------| |-------------------------|
                                       | id (PK)                 | | id (PK)                 |
                                       | verification_id (FK)    | | verification_id (FK)    |
                                       | evidence_type           | | destination_id (FK)     |
                                       | document_url            | | field                   |
                                       | source_organization     | | status                  |
                                       | official_reference_code | | verified_by (FK)        |
                                       | submitted_by (FK)       | | evidence_id (FK)        |
                                       | submitted_at            | | verified_value_snapshot |
                                       +-------------------------+ | confidence_level        |
                                                                   | valid_until, timestamp  |
                                                                   +-------------------------+
```

### 2.1 `destination_verifications` (Verification Container)
- **Table Name**: `destination_verifications`
- **Relationship**: 1:1 with `destinations` via `destination_id` (Unique, Foreign Key with `ON DELETE CASCADE`).
- **Primary Columns**:
  - `id`: UUID Primary Key (`gen_random_uuid()`).
  - `destination_id`: UUID Unique foreign key to `destinations(id)`.
  - `overall_status`: VARCHAR(32) constrained by check constraint `ck_verifications_status`:
    `('unverified', 'in_review', 'needs_update', 'partially_verified', 'verified', 'flagged')`. Default `'unverified'`.
  - `assigned_curator_id`: UUID foreign key to `accounts(id)` (`ON DELETE SET NULL`). Allows curator queue assignment.
  - `field_statuses`: JSONB map of current fact-level statuses (e.g. `{"location_coordinates": "verified", "opening_hours": "needs_update"}`).
  - `last_audited_at`: TIMESTAMPTZ recording when the most recent field verification was performed.
  - `next_audit_due_at`: TIMESTAMPTZ defining the next mandatory drift/re-audit deadline.
  - `curator_queue_notes`: TEXT containing internal curator remarks for queue triage.
- **Indexes**:
  - `idx_verifications_status` on `(overall_status)`.
  - `idx_verifications_curator` on `(assigned_curator_id) WHERE assigned_curator_id IS NOT NULL`.
  - `idx_verifications_next_due` on `(next_audit_due_at) WHERE next_audit_due_at IS NOT NULL`.

### 2.2 `verification_evidence` (Documentary Proof)
- **Table Name**: `verification_evidence`
- **Relationship**: 1:N child of `destination_verifications` via `verification_id`.
- **Primary Columns**:
  - `id`: UUID Primary Key (`gen_random_uuid()`).
  - `verification_id`: UUID foreign key to `destination_verifications(id)` (`ON DELETE CASCADE`).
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

### 2.3 `verification_records` (Immutable Audit Ledger)
- **Table Name**: `verification_records`
- **Relationship**: 1:N child of `destination_verifications` and `destinations`. Append-only audit trail.
- **Primary Columns**:
  - `id`: UUID Primary Key (`gen_random_uuid()`).
  - `verification_id`: UUID foreign key to `destination_verifications(id)` (`ON DELETE CASCADE`).
  - `destination_id`: UUID foreign key to `destinations(id)` (`ON DELETE CASCADE`).
  - `field`: VARCHAR(50) constrained by `ck_records_field`:
    `('location_coordinates', 'opening_hours', 'entry_fees', 'safety_advisories', 'accessibility', 'contact_info', 'historical_facts', 'governing_authority')`.
  - `status`: VARCHAR(32) constrained by `ck_records_status`:
    `('verified', 'disputed', 'needs_update', 'unverified')`.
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

---

## 3. Field-Level Verification Model & Canonical Attributes

Rather than reducing a destination to a single binary "verified" status, My Travelroad audits 8 discrete, authoritative factual fields.

| Canonical Field Identifier | Scope & Underlying Target Entity / Column | Required Evidence Types | Recommended Validity TTL |
| :--- | :--- | :--- | :--- |
| `location_coordinates` | `destination_locations.coordinates`, altitude, accuracy | `on_site_gps_track`, `field_survey_sheet`, `official_website` | Permanent (unless physically altered) |
| `opening_hours` | `destination_opening_hours.weeklySchedule`, seasonal | `official_website`, `department_circular`, `photographic_proof` | 12 Months |
| `entry_fees` | `destination_opening_hours.feeStructure`, policy | `department_circular`, `government_gazette`, `official_website` | 12 Months (Annual fiscal tariff check) |
| `safety_advisories` | `destination_opening_hours.advisoryNote`, restrictions | `department_circular`, `government_gazette`, `curator_affidavit` | 6 Months (Mandatory pre-monsoon re-audit) |
| `accessibility` | Physical accessibility, wheelchair/pathway info | `field_survey_sheet`, `photographic_proof`, `curator_affidavit` | 24 Months |
| `contact_info` | Official phone numbers, email, managing office | `official_website`, `department_circular`, `curator_affidavit` | 12 Months |
| `historical_facts` | Heritage background, monuments, ASI status | `government_gazette`, `official_website`, `curator_affidavit` | Permanent |
| `governing_authority` | Legal custodian (Forest Dept, DTPC, ASI, Panchayat) | `government_gazette`, `department_circular` | Permanent (unless re-gazetted) |

### 3.1 Field Status Definitions
- `unverified`: Default initial state. Field data has been submitted by an author/contributor but has not been audited against documentary proof.
- `in_review`: A curator is actively cross-referencing evidence and inspecting field data.
- `verified`: A curator has certified the accuracy of the field against verified evidence. A `VerificationRecord` is created and a snapshot hash is recorded.
- `disputed`: Discrepancy discovered between submitted data and authoritative evidence, or conflicting reports from field authorities. Requires correction.
- `needs_update`: The field was previously certified, but its validity period has expired (`valid_until < CURRENT_TIMESTAMP`) or an editor updated the destination field causing a snapshot hash mismatch.

### 3.2 Aggregate Status Computation Algorithm
The container-level `overall_status` on `destination_verifications` is computed deterministically from `field_statuses`:

```
Algorithm: ComputeOverallVerificationStatus(fieldStatuses)
-----------------------------------------------------------
1. If ANY fieldStatus == 'disputed' with critical severity OR flagged by moderator:
     RETURN 'flagged'

2. Let coreFields = ['location_coordinates', 'opening_hours', 'entry_fees', 'governing_authority']
3. Let verifiedCount = count(fields where status == 'verified')
4. Let needsUpdateCount = count(fields where status == 'needs_update')

5. If ALL coreFields are 'verified' AND needsUpdateCount == 0:
     RETURN 'verified'

6. If verifiedCount > 0 AND needsUpdateCount == 0:
     RETURN 'partially_verified'

7. If needsUpdateCount > 0:
     RETURN 'needs_update'

8. If ANY fieldStatus == 'in_review':
     RETURN 'in_review'

9. RETURN 'unverified'
```

---

## 4. State Machines & Lifecycle Transitions

### 4.1 Verification Container State Machine

```mermaid
stateDiagram-v2
    [*] --> unverified : Destination Created
    
    unverified --> in_review : Curator Assigned / Review Started
    in_review --> partially_verified : At Least One Fact Verified
    in_review --> verified : All Core Facts Verified
    in_review --> flagged : Discrepancy / Inaccurate Data
    
    partially_verified --> verified : Remaining Core Facts Verified
    partially_verified --> needs_update : Field Expiration / Hash Mismatch
    partially_verified --> flagged : Critical Fact Disputed
    
    verified --> needs_update : Annual Expiration / Edit Hash Mismatch
    verified --> flagged : Safety Hazard / Data Dispute Reported
    
    needs_update --> in_review : Evidence Submitted / Re-Audit Assigned
    flagged --> in_review : Correction Submitted for Re-Review
    
    flagged --> [*] : Destination Suspended / Decommissioned
```

### 4.2 Fact-Level Verification State Machine

```mermaid
stateDiagram-v2
    [*] --> unverified : Contributor Submits Draft
    
    unverified --> in_review : Assigned Curator Reviews Evidence
    
    in_review --> verified : Evidence Certified (Record Appended)
    in_review --> disputed : Contradicted by Evidence
    
    verified --> needs_update : Edit Drift (Hash Mismatch)
    verified --> needs_update : Validity Expired (valid_until < now)
    
    disputed --> in_review : Contributor Corrects Data & Resubmits
    needs_update --> in_review : Curator Reviews Updated Evidence
```

### 4.3 Detailed Transition Rules & Invariants

| From State | To State | Trigger Event | Authorized Actor | Preconditions & Guard Checks | Side Effects & Invariants |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `unverified` | `in_review` | `POST /assign` | `curator`, `super_admin` | Destination exists; curator account is active. | `assigned_curator_id` set; `audit_log` recorded. |
| `in_review` | `verified` | `POST /verify-field` | `curator`, `super_admin` | Four-eyes check (`actor.id !== destination.created_by`); Valid evidence attached. | Snapshot SHA-256 computed; `VerificationRecord` appended; `field_statuses[field] = 'verified'`. |
| `in_review` | `disputed` | `POST /dispute-field` | `curator`, `super_admin` | Dispute rationale provided in notes; actor authorized. | `VerificationRecord` appended with status `disputed`; prior verified records preserved. |
| `verified` | `needs_update` | Automated Edit Drift | System Trigger / Service | Destination field payload changed (`PATCH /destinations/:id`); SHA-256 hash mismatch. | `field_statuses[field] = 'needs_update'`; other verified fields untouched; `overall_status` recomputed. |
| `verified` | `needs_update` | Scheduled Expiry | Automated Cron Job | `valid_until` is non-null and `valid_until < CURRENT_TIMESTAMP`. | `field_statuses[field] = 'needs_update'`; audit schedule logged; notification dispatched. |
| `disputed` | `in_review` | Contributor Edit | `contributor`, `curator` | Author updates field data and submits updated notes. | Field reset to `in_review` for re-audit; previous dispute record remains in history. |
| Any | `flagged` | Safety Flag | `moderator`, `super_admin` | Safety dispute, seasonal hazard, or legal injunction reported. | `overall_status = 'flagged'`; public alert badge displayed; immediate audit required. |

---

## 5. Evidentiary Standards, Pipeline & Privacy

### 5.1 Evidence Types & Required Metadata

| Evidence Type (`evidence_type`) | Acceptable Artifact Formats | Verification Standard | Example Primary Authority |
| :--- | :--- | :--- | :--- |
| `government_gazette` | Official PDF Gazette extract | Signed government notification with gazette volume & number | Kerala Government Gazette, ASI Notifications |
| `department_circular` | Official Department Order / Circular PDF | Administrative sanction order with circular reference code | Kerala Forest & Wildlife Dept, Tourism Dept |
| `official_website` | Archived URL snapshot, verified domain | Official `.gov.in` or `.org` authority portal | `keralatourism.org`, `dtpckerala.com` |
| `on_site_gps_track` | GPX / GeoJSON track log with altitude/HDOP | Minimum 4 satellites, HDOP < 2.0, collected on-site | Certified Curator Field GPS, DTPC surveyor |
| `photographic_proof` | Geotagged high-res photograph with EXIF | EXIF coordinates matching destination centroid +/- 50m | Official signpost, tariff board, safety notice board |
| `curator_affidavit` | Signed digital affidavit statement | Formally attested verification statement by staff curator | Senior Lead Curator, Regional Tourism Officer |
| `field_survey_sheet` | Standardized inspection checklist PDF | Completed field survey signed by accredited inspector | DTPC Field Survey Team, Accredited Guide |

### 5.2 Secure Evidence Ingestion Pipeline
1. **Presigned Upload Ticket**: Curator/Super Admin requests an upload ticket via private endpoint specifying `fileSizeBytes` and MIME type (`image/*`, `application/pdf`, `application/gpx+xml`).
2. **Direct-to-Private-Storage**: Artifact is uploaded directly to isolated private object storage (AWS S3 / Cloudflare R2 bucket without public CDN mapping).
3. **Atomic Verification**: The verification service executes `GETDEL` on the ticket, verifies object size, captures S3 `VersionId`, `ETag`, and `ChecksumSHA256`, and creates the `verification_evidence` row.
4. **Confidentiality & Access Control**:
   - Evidence URLs are NEVER stored as public web links.
   - Presigned download URLs (TTL <= 15 minutes) are generated dynamically and exclusively for authenticated `curator` and `super_admin` principals.
   - If evidence contains raw GPS telemetry for an ecologically restricted destination (`is_restricted = true`), the raw coordinates are NEVER returned on public endpoints.

---

## 6. End-to-End Verification Workflow Sequence

```mermaid
sequenceDiagram
    autonumber
    actor Contributor as Contributor / Author
    actor Curator as Assigned Curator
    participant API as Admin Verification API
    participant Service as Verification Service
    participant Storage as Private S3 Storage
    participant DB as PostgreSQL 16
    participant Audit as Immutable Audit Ledger

    Contributor->>API: POST /api/v1/admin/destinations (Draft Created)
    API->>DB: INSERT INTO destinations & destination_verifications (unverified)
    
    Curator->>API: GET /api/v1/admin/verification/queue
    API->>DB: SELECT * FROM destination_verifications WHERE overall_status = 'unverified'
    API-->>Curator: Triage Queue Items
    
    Curator->>API: POST /api/v1/admin/verification/:id/assign
    API->>Service: assignCurator(destinationId, curatorId)
    Service->>DB: UPDATE destination_verifications SET assigned_curator_id = curatorId, overall_status = 'in_review'
    Service->>Audit: recordAuditLog('verification.assign')
    
    Curator->>API: POST /api/v1/admin/verification/:id/evidence (Ticket + Metadata)
    API->>Service: submitVerificationEvidence(...)
    Service->>Storage: HeadObject & Verify S3 VersionId & Checksum
    Service->>DB: INSERT INTO verification_evidence (...)
    Service->>Audit: recordAuditLog('verification.evidence_attach')
    
    Curator->>API: POST /api/v1/admin/verification/:id/verify-field (field, evidenceId, validUntil)
    API->>Service: verifyField(actor, destinationId, field, evidenceId)
    Note over Service: Assert Four-Eyes Rule: actor.id != destination.created_by
    Service->>Service: Compute Canonical SHA-256 Hash of Field Data
    Service->>DB: BEGIN Transaction
    Service->>DB: INSERT INTO verification_records (status: verified, hash, valid_until)
    Service->>DB: UPDATE destination_verifications SET field_statuses[field] = 'verified'
    Service->>DB: Recompute overall_status ('partially_verified' or 'verified')
    Service->>Audit: recordAuditLog('verification.field_verify')
    Service->>DB: COMMIT Transaction
    API-->>Curator: 200 OK (Field Certified & Recorded)
```

---

## 7. Rejection, Resubmission, Expiration & Content Drift

### 7.1 Preserving Historical Verifications on Rejection / Dispute
When a curator disputes a submitted fact:
1. The curator issues `POST /api/v1/admin/verification/:destinationId/dispute-field` with mandatory dispute notes.
2. The system appends a new `verification_records` entry with `status = 'disputed'`, `verified_by = curator.id`, and `notes`.
3. The previous verified records in the history are **preserved completely intact**.
4. The destination's editorial publication status is NOT automatically unpublished unless the dispute involves a critical safety violation (in which case a moderator flags the destination).

### 7.2 Content Drift Detection Flowchart

```mermaid
flowchart TD
    Start["Editor Submits PATCH /api/v1/admin/destinations/:id"] --> CheckField{"Did any auditable fact field change?"}
    CheckField -- No --> NormalUpdate["Update destination metadata; verification unchanged"]
    CheckField -- Yes --> ComputeNewHash["Compute Canonical SHA-256 Hash of new field value"]
    ComputeNewHash --> FetchLastHash["Fetch verified_value_snapshot_hash from latest VerificationRecord"]
    FetchLastHash --> Compare{"Does New Hash == Verified Snapshot Hash?"}
    Compare -- Yes --> RetainStatus["Field status remains 'verified' (identical content)"]
    Compare -- No --> Downgrade["Automatically set field_statuses[field] = 'needs_update'"]
    Downgrade --> RecordDrift["Append VerificationRecord(status: 'needs_update', notes: 'Automated drift detection')"]
    RecordDrift --> Recompute["Recompute destination_verifications.overall_status"]
    Recompute --> AuditLog["Record audit_log('destination.field_drift_detected')"]
    AuditLog --> Notify["Queue destination for curator re-audit triage"]
```

---

## 8. Public Exposure, Consumer Protection & Privacy Guarantees

Public consumers (travelers) require clear, unambiguous signals regarding factual accuracy without exposing administrative operational details or sensitive coordinates.

### 8.1 Public Verification Projections
Public responses (e.g. `GET /api/v1/destinations` and `GET /api/v1/destinations/:slug`) receive a sanitized `verificationSummary`:

```json
{
  "verificationSummary": {
    "overallStatus": "verified",
    "lastAuditedAt": "2026-11-15T16:10:00.000Z",
    "verifiedBadges": [
      {
        "field": "location_coordinates",
        "label": "Verified GPS Coordinates",
        "confidenceLevel": "on_site_inspection"
      },
      {
        "field": "opening_hours",
        "label": "Verified Timings",
        "confidenceLevel": "official_authority"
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

### 8.2 Strict Information Suppression Rules
- **Confidential Evidence**: `document_url`, evidence file IDs, and evidence upload tickets are NEVER exposed in public API responses.
- **Internal Operational Metadata**: `curator_queue_notes`, internal queue assignments (`assigned_curator_id`), and verifier staff account IDs are NEVER exposed to public consumers.
- **Restricted Coordinate Protection**: For destinations flagged `is_restricted = true`, verified coordinate badges indicate that coordinates have been officially verified by authorities, but public endpoints CONTINUE to return masked centroids or NULL coordinates in accordance with the 3-Tier Coordinate Privacy model.

---

## 9. Threat Analysis & Abuse Countermeasures

| Threat Scenario | Vector / Exploit | Architectural Countermeasure | Enforcement Layer |
| :--- | :--- | :--- | :--- |
| **Self-Approval / Conflict of Interest** | A contributor with curator privileges creates a destination and certifies their own submission without independent audit. | **Four-Eyes Principle**: `verifyField()` asserts `actor.accountId !== destination.createdBy` and `actor.accountId !== evidence.submittedBy`. Self-verification is rejected with `403 FORBIDDEN_ACCESS`. | Service / API Layer |
| **Silent Overwrite of Verified Facts** | A rogue editor alters admission fees or coordinates, inheriting the existing "verified" badge. | **Cryptographic Snapshot Hashing**: Destination PATCH compares SHA-256 canonical JSON hash. Any change immediately resets field to `needs_update`. | Database / Service Layer |
| **Sensitive Coordinate Leakage** | An attacker uploads a GPX track evidence file containing high-resolution coordinates of an ecologically restricted tiger reserve or nesting site. | **Confidential Evidence Barrier**: Evidence files are stored in private storage without CDN. Presigned URLs require authenticated `curator` or `super_admin` role. | Storage / Middleware Layer |
| **Stale Verification Misrepresentation** | A seasonal monsoon waterfall closes or entry tariffs change, but the platform continues showing "verified". | **Automated Expiry (`valid_until`)**: Time-sensitive fields carry mandatory TTLs. Expired timestamps trigger automated fallback to `needs_update`. | Background Worker / View Layer |
| **Evidence Tampering / Forgery** | An attacker uploads a malicious or replaced document after verification. | **Version-Pinned Immutability**: Evidence records store object `VersionId`, `ETag`, and `ChecksumSHA256`. Private S3 storage utilizes Object Lock / Versioning. | Storage / Database Layer |
| **Audit Ledger Repudiation** | A curator disputes an audit decision or deletes their historical verification actions. | **Append-Only Immutability**: `verification_records` has no UPDATE or DELETE API. Database triggers and foreign key `RESTRICT` prevent deletion of auditor identities. | PostgreSQL Triggers / Schema |

---

## 10. Summary & Sign-off

This architectural workflow establishes a robust, auditable, and secure foundation for destination verification in My Travelroad. It fulfills all functional, governance, and security requirements without requiring any database migrations or schema alterations.
