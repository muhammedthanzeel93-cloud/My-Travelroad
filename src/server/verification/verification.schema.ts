/**
 * My Travelroad — Destination Verification Zod Validation Schemas
 * Module G: Administration — Destination Verification
 * Reference: docs/architecture/api-contracts.md (Endpoints 40–46)
 *            docs/architecture/destination-verification-workflow.md (v1.9.0)
 *            docs/architecture/destination-verification-authorization-matrix.md (v1.9.0)
 */

import { z } from "zod";
import {
  CANONICAL_VERIFICATION_FIELDS,
  CORE_VERIFICATION_FIELDS,
  FIELD_STATUSES,
  OVERALL_VERIFICATION_STATUSES,
  RECORD_STATUSES,
  EVIDENCE_TYPES,
  CONFIDENCE_LEVELS,
  isCanonicalVerificationField,
  CanonicalVerificationField,
  FieldStatus,
} from "./verification.types";

/**
 * Validates any of the 8 canonical verification fields.
 */
export const canonicalVerificationFieldSchema = z.enum(CANONICAL_VERIFICATION_FIELDS);

/**
 * Validates any of the 4 core verification fields.
 */
export const coreVerificationFieldSchema = z.enum(CORE_VERIFICATION_FIELDS);

/**
 * Validates granular field status.
 */
export const fieldStatusSchema = z.enum(FIELD_STATUSES);

/**
 * Validates overall container verification status.
 */
export const overallVerificationStatusSchema = z.enum(OVERALL_VERIFICATION_STATUSES);

/**
 * Validates historical record status.
 */
export const recordStatusSchema = z.enum(RECORD_STATUSES);

/**
 * Validates documentary or physical evidence type.
 */
export const evidenceTypeSchema = z.enum(EVIDENCE_TYPES);

/**
 * Validates curator confidence tier.
 */
export const confidenceLevelSchema = z.enum(CONFIDENCE_LEVELS);

/**
 * Validates field statuses map stored in JSONB or exchanged in DTOs.
 * Only validates keys that are present in the record; rejects non-canonical field keys.
 */
export const fieldStatusesSchema: z.ZodType<
  Partial<Record<CanonicalVerificationField, FieldStatus>>
> = z
  .record(z.string(), fieldStatusSchema)
  .refine(
    (map) => Object.keys(map).every((k) => isCanonicalVerificationField(k)),
    {
      message:
        "All keys in fieldStatuses must be canonical verification fields: " +
        CANONICAL_VERIFICATION_FIELDS.join(", "),
    }
  )
  .default({});

/**
 * Validates destination UUID parameter in URL path.
 */
export const destinationIdParamSchema = z.object({
  destinationId: z.string().uuid("Invalid destinationId: must be a valid UUID"),
});

/**
 * Endpoint 40: Query schema for GET /api/v1/admin/verification/queue
 */
export const verificationQueueQuerySchema = z.object({
  status: overallVerificationStatusSchema.optional(),
  assignedCuratorId: z
    .string()
    .uuid("Invalid assignedCuratorId: must be a valid UUID")
    .optional(),
  auditDue: z
    .preprocess((val) => {
      if (typeof val === "string") {
        if (val.toLowerCase() === "true") return true;
        if (val.toLowerCase() === "false") return false;
      }
      return val;
    }, z.boolean())
    .optional(),
  page: z.coerce
    .number()
    .int("Page must be an integer")
    .min(1, "Page must be greater than or equal to 1")
    .default(1),
  limit: z.coerce
    .number()
    .int("Limit must be an integer")
    .min(1, "Limit must be at least 1")
    .max(100, "Limit cannot exceed 100")
    .default(20),
});

/**
 * Endpoint 42: Schema for POST /api/v1/admin/verification/:destinationId/assign
 */
export const assignCuratorSchema = z.object({
  curatorAccountId: z
    .string()
    .uuid("Invalid curatorAccountId: must be a valid UUID"),
  queueNotes: z
    .string()
    .max(1000, "queueNotes cannot exceed 1000 characters")
    .nullable()
    .optional(),
});

/**
 * Endpoint 43: Schema for POST /api/v1/admin/verification/:destinationId/evidence
 */
export const submitEvidenceSchema = z.object({
  uploadTicketId: z
    .string()
    .min(1, "uploadTicketId is required")
    .max(128, "uploadTicketId cannot exceed 128 characters")
    .trim(),
  evidenceType: evidenceTypeSchema,
  sourceOrganization: z
    .string()
    .min(2, "sourceOrganization must be at least 2 characters")
    .max(150, "sourceOrganization cannot exceed 150 characters")
    .trim(),
  officialReferenceCode: z
    .string()
    .max(100, "officialReferenceCode cannot exceed 100 characters")
    .trim()
    .nullable()
    .optional(),
  notes: z
    .string()
    .max(2000, "notes cannot exceed 2000 characters")
    .nullable()
    .optional(),
});

/**
 * Endpoint 44: Schema for POST /api/v1/admin/verification/:destinationId/verify-field
 */
export const verifyFieldSchema = z.object({
  field: canonicalVerificationFieldSchema,
  confidenceLevel: confidenceLevelSchema,
  evidenceId: z
    .string()
    .uuid("Invalid evidenceId: must be a valid UUID")
    .nullable()
    .optional(),
  notes: z
    .string()
    .max(2000, "notes cannot exceed 2000 characters")
    .nullable()
    .optional(),
  validUntil: z
    .string()
    .datetime({ message: "validUntil must be a valid ISO 8601 datetime string" })
    .nullable()
    .optional(),
});

/**
 * Endpoint 45: Schema for POST /api/v1/admin/verification/:destinationId/dispute-field
 */
export const disputeFieldSchema = z.object({
  field: canonicalVerificationFieldSchema,
  notes: z
    .string()
    .min(5, "notes explaining dispute must be at least 5 characters")
    .max(2000, "notes cannot exceed 2000 characters")
    .trim(),
});

/**
 * Schema for public verification summary projection.
 */
export const publicVerificationSummarySchema = z.object({
  overallStatus: overallVerificationStatusSchema,
  lastAuditedAt: z.string().datetime().nullable().optional(),
  verifiedFields: z.array(canonicalVerificationFieldSchema).optional(),
});
