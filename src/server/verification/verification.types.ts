/**
 * My Travelroad — Destination Verification Types & Domain Constants
 * Module G: Administration — Destination Verification
 * Reference: docs/architecture/api-contracts.md (Endpoints 40–46)
 *            docs/architecture/destination-verification-workflow.md (v1.9.0)
 *            docs/architecture/destination-verification-authorization-matrix.md (v1.9.0)
 */

/**
 * All 8 discrete canonical verification fields subject to independent verification.
 * Evaluated per docs/architecture/destination-verification-workflow.md Section 3.
 */
export const CANONICAL_VERIFICATION_FIELDS = [
  "location_coordinates",
  "opening_hours",
  "entry_fees",
  "governing_authority",
  "safety_advisories",
  "accessibility",
  "contact_info",
  "historical_facts",
] as const;

export type CanonicalVerificationField =
  (typeof CANONICAL_VERIFICATION_FIELDS)[number];

/**
 * The 4 core verification fields required for aggregate 'verified' status threshold.
 * Reference: docs/architecture/destination-verification-workflow.md Section 3.3 line 250.
 */
export const CORE_VERIFICATION_FIELDS = [
  "location_coordinates",
  "opening_hours",
  "entry_fees",
  "governing_authority",
] as const;

export type CoreVerificationField =
  (typeof CORE_VERIFICATION_FIELDS)[number];

/**
 * Granular verification status of an individual fact field.
 * Permitted in destination_verifications.field_statuses JSONB map.
 */
export const FIELD_STATUSES = [
  "unverified",
  "in_review",
  "verified",
  "needs_update",
  "disputed",
] as const;

export type FieldStatus = (typeof FIELD_STATUSES)[number];

/**
 * High-level aggregate status of a destination verification container.
 * Constrained by database check constraint ck_verifications_status on destination_verifications.overall_status.
 */
export const OVERALL_VERIFICATION_STATUSES = [
  "unverified",
  "in_review",
  "partially_verified",
  "verified",
  "needs_update",
  "flagged",
] as const;

export type OverallVerificationStatus =
  (typeof OVERALL_VERIFICATION_STATUSES)[number];

/**
 * Historical record certification status.
 * Constrained by database check constraint ck_records_status on verification_records.status.
 * Note: Verification records represent certified decisions and never store 'in_review'.
 */
export const RECORD_STATUSES = [
  "verified",
  "disputed",
  "needs_update",
  "unverified",
] as const;

export type RecordStatus = (typeof RECORD_STATUSES)[number];

/**
 * Evidentiary classification of documentary or physical proof.
 */
export const EVIDENCE_TYPES = [
  "government_gazette",
  "department_circular",
  "official_website",
  "on_site_gps_track",
  "photographic_proof",
  "curator_affidavit",
  "field_survey_sheet",
] as const;

export type EvidenceType = (typeof EVIDENCE_TYPES)[number];

/**
 * Confidence tier supporting a verification certification.
 */
export const CONFIDENCE_LEVELS = [
  "official_authority",
  "on_site_inspection",
  "documentary_cross_reference",
  "community_consensus",
] as const;

export type ConfidenceLevel = (typeof CONFIDENCE_LEVELS)[number];

/**
 * Type guard for CanonicalVerificationField.
 */
export function isCanonicalVerificationField(
  val: unknown
): val is CanonicalVerificationField {
  return (
    typeof val === "string" &&
    (CANONICAL_VERIFICATION_FIELDS as readonly string[]).includes(val)
  );
}

/**
 * Type guard for CoreVerificationField.
 */
export function isCoreVerificationField(
  val: unknown
): val is CoreVerificationField {
  return (
    typeof val === "string" &&
    (CORE_VERIFICATION_FIELDS as readonly string[]).includes(val)
  );
}

/**
 * Type guard for FieldStatus.
 */
export function isFieldStatus(val: unknown): val is FieldStatus {
  return (
    typeof val === "string" &&
    (FIELD_STATUSES as readonly string[]).includes(val)
  );
}

/**
 * Type guard for OverallVerificationStatus.
 */
export function isOverallVerificationStatus(
  val: unknown
): val is OverallVerificationStatus {
  return (
    typeof val === "string" &&
    (OVERALL_VERIFICATION_STATUSES as readonly string[]).includes(val)
  );
}

// -----------------------------------------------------------------------------
// DTOs & API Contracts (Module G Endpoints 40–46)
// -----------------------------------------------------------------------------

/**
 * Endpoint 40: Query parameters for listing verification triage queue.
 * GET /api/v1/admin/verification/queue
 */
export interface VerificationQueueQueryDto {
  status?: OverallVerificationStatus;
  assignedCuratorId?: string;
  auditDue?: boolean;
  page?: number;
  limit?: number;
}

/**
 * Queue item in triage list.
 */
export interface VerificationQueueItemDto {
  verificationId: string;
  destinationId: string;
  destinationTitle: string;
  overallStatus: OverallVerificationStatus;
  assignedCuratorId?: string | null;
  lastAuditedAt?: string | null;
  nextAuditDueAt?: string | null;
  curatorQueueNotes?: string | null;
}

/**
 * Attached evidence summary item.
 */
export interface VerificationEvidenceSummaryDto {
  id: string;
  evidenceType: EvidenceType;
  documentUrl?: string | null;
  sourceOrganization: string;
  officialReferenceCode?: string | null;
  notes?: string | null;
  submittedBy: string;
  submittedAt: string;
}

/**
 * Endpoint 41: Verification details response data.
 * GET /api/v1/admin/verification/:destinationId
 */
export interface VerificationDetailDto {
  id: string;
  destinationId: string;
  overallStatus: OverallVerificationStatus;
  assignedCuratorId?: string | null;
  fieldStatuses: Record<CanonicalVerificationField, FieldStatus>;
  evidence: VerificationEvidenceSummaryDto[];
  lastAuditedAt?: string | null;
  nextAuditDueAt?: string | null;
  curatorQueueNotes?: string | null;
  updatedAt: string;
}

/**
 * Endpoint 42: Assign or reassign curator input payload.
 * POST /api/v1/admin/verification/:destinationId/assign
 */
export interface AssignCuratorInputDto {
  curatorAccountId: string;
  queueNotes?: string | null;
}

export interface AssignCuratorResponseDto {
  destinationId: string;
  assignedCuratorId: string;
  curatorQueueNotes?: string | null;
  updatedAt: string;
}

/**
 * Endpoint 43: Submit verification evidence input payload.
 * POST /api/v1/admin/verification/:destinationId/evidence
 */
export interface SubmitEvidenceInputDto {
  uploadTicketId: string;
  evidenceType: EvidenceType;
  sourceOrganization: string;
  officialReferenceCode?: string | null;
  notes?: string | null;
}

export interface SubmitEvidenceResponseDto {
  id: string;
  verificationId: string;
  evidenceType: EvidenceType;
  sourceOrganization: string;
  submittedAt: string;
}

/**
 * Endpoint 44: Certify individual field verification input payload.
 * POST /api/v1/admin/verification/:destinationId/verify-field
 */
export interface VerifyFieldInputDto {
  field: CanonicalVerificationField;
  confidenceLevel: ConfidenceLevel;
  evidenceId?: string | null;
  notes?: string | null;
  validUntil?: string | null;
}

export interface VerifyFieldResponseDto {
  recordId: string;
  destinationId: string;
  field: CanonicalVerificationField;
  status: FieldStatus;
  confidenceLevel: ConfidenceLevel;
  verifiedBy: string;
  timestamp: string;
  validUntil?: string | null;
}

/**
 * Endpoint 45: Dispute or request field update input payload.
 * POST /api/v1/admin/verification/:destinationId/dispute-field
 */
export interface DisputeFieldInputDto {
  field: CanonicalVerificationField;
  notes: string;
}

export interface DisputeFieldResponseDto {
  recordId: string;
  destinationId: string;
  field: CanonicalVerificationField;
  status: FieldStatus;
  timestamp: string;
}

/**
 * Endpoint 46: Item in historical verification ledger.
 * GET /api/v1/admin/verification/:destinationId/history
 */
export interface VerificationHistoryRecordDto {
  id: string;
  field: CanonicalVerificationField;
  status: RecordStatus;
  confidenceLevel: ConfidenceLevel;
  verifiedBy: string;
  notes?: string | null;
  timestamp: string;
  validUntil?: string | null;
  evidenceId?: string | null;
}

/**
 * Public destination verification summary projection.
 * Embedded in public destination details (GET /api/v1/destinations/:slugOrId).
 */
export interface PublicVerificationSummaryDto {
  overallStatus: OverallVerificationStatus;
  lastAuditedAt?: string | null;
  verifiedFields?: CanonicalVerificationField[];
}
