/**
 * My Travelroad — Destination Verification Schema & Domain Unit Tests
 * Milestone 1: Verification Domain Foundation
 * tests/server/verification/verification-schema.unit.test.ts
 */

import { describe, it, expect } from "vitest";
import {
  CANONICAL_VERIFICATION_FIELDS,
  CORE_VERIFICATION_FIELDS,
  FIELD_STATUSES,
  OVERALL_VERIFICATION_STATUSES,
  RECORD_STATUSES,
  EVIDENCE_TYPES,
  CONFIDENCE_LEVELS,
  isCanonicalVerificationField,
  isCoreVerificationField,
  isFieldStatus,
  isOverallVerificationStatus,
  canonicalVerificationFieldSchema,
  coreVerificationFieldSchema,
  fieldStatusSchema,
  overallVerificationStatusSchema,
  recordStatusSchema,
  evidenceTypeSchema,
  confidenceLevelSchema,
  fieldStatusesSchema,
  destinationIdParamSchema,
  verificationQueueQuerySchema,
  assignCuratorSchema,
  submitEvidenceSchema,
  verifyFieldSchema,
  disputeFieldSchema,
  publicVerificationSummarySchema,
} from "../../../src/server/verification";
import { ErrorCode } from "../../../src/server/errors/error-codes";

describe("Milestone 1 — Verification Domain Foundation Unit Tests", () => {
  describe("1. Canonical & Core Fields Invariants", () => {
    it("defines exactly 8 canonical verification fields", () => {
      expect(CANONICAL_VERIFICATION_FIELDS).toHaveLength(8);
      expect(CANONICAL_VERIFICATION_FIELDS).toEqual([
        "location_coordinates",
        "opening_hours",
        "entry_fees",
        "governing_authority",
        "safety_advisories",
        "accessibility",
        "contact_info",
        "historical_facts",
      ]);
    });

    it("defines exactly 4 core verification fields", () => {
      expect(CORE_VERIFICATION_FIELDS).toHaveLength(4);
      expect(CORE_VERIFICATION_FIELDS).toEqual([
        "location_coordinates",
        "opening_hours",
        "entry_fees",
        "governing_authority",
      ]);
    });

    it("verifies that all core fields are members of canonical fields", () => {
      for (const coreField of CORE_VERIFICATION_FIELDS) {
        expect(isCanonicalVerificationField(coreField)).toBe(true);
      }
    });

    it("type guards correctly distinguish canonical and core fields", () => {
      expect(isCanonicalVerificationField("location_coordinates")).toBe(true);
      expect(isCanonicalVerificationField("safety_advisories")).toBe(true);
      expect(isCanonicalVerificationField("invalid_field")).toBe(false);

      expect(isCoreVerificationField("location_coordinates")).toBe(true);
      expect(isCoreVerificationField("governing_authority")).toBe(true);
      expect(isCoreVerificationField("safety_advisories")).toBe(false);
      expect(isCoreVerificationField("invalid_field")).toBe(false);
    });
  });

  describe("2. Status Domains & State Machine Enums", () => {
    it("defines all 5 granular field statuses", () => {
      expect(FIELD_STATUSES).toEqual([
        "unverified",
        "in_review",
        "verified",
        "needs_update",
        "disputed",
      ]);
      expect(isFieldStatus("in_review")).toBe(true);
      expect(isFieldStatus("unknown_status")).toBe(false);
    });

    it("defines all 6 overall container statuses", () => {
      expect(OVERALL_VERIFICATION_STATUSES).toEqual([
        "unverified",
        "in_review",
        "partially_verified",
        "verified",
        "needs_update",
        "flagged",
      ]);
      expect(isOverallVerificationStatus("flagged")).toBe(true);
      expect(isOverallVerificationStatus("unknown_status")).toBe(false);
    });

    it("defines all 4 historical record statuses excluding in_review", () => {
      expect(RECORD_STATUSES).toEqual([
        "verified",
        "disputed",
        "needs_update",
        "unverified",
      ]);
      expect(RECORD_STATUSES.includes("in_review" as any)).toBe(false);
    });

    it("defines all approved evidence types", () => {
      expect(EVIDENCE_TYPES).toEqual([
        "government_gazette",
        "department_circular",
        "official_website",
        "on_site_gps_track",
        "photographic_proof",
        "curator_affidavit",
        "field_survey_sheet",
      ]);
    });

    it("defines all approved confidence levels", () => {
      expect(CONFIDENCE_LEVELS).toEqual([
        "official_authority",
        "on_site_inspection",
        "documentary_cross_reference",
        "community_consensus",
      ]);
    });
  });

  describe("3. Zod Schemas Validation", () => {
    describe("canonicalVerificationFieldSchema & coreVerificationFieldSchema", () => {
      it("accepts all canonical fields", () => {
        for (const field of CANONICAL_VERIFICATION_FIELDS) {
          expect(canonicalVerificationFieldSchema.parse(field)).toBe(field);
        }
      });

      it("rejects unknown field names", () => {
        expect(() =>
          canonicalVerificationFieldSchema.parse("unauthorized_field")
        ).toThrow();
      });

      it("accepts core fields and rejects non-core fields", () => {
        expect(coreVerificationFieldSchema.parse("location_coordinates")).toBe(
          "location_coordinates"
        );
        expect(() =>
          coreVerificationFieldSchema.parse("safety_advisories")
        ).toThrow();
      });
    });

    describe("fieldStatusesSchema", () => {
      it("parses valid field status map", () => {
        const payload = {
          location_coordinates: "verified",
          opening_hours: "in_review",
          entry_fees: "unverified",
          governing_authority: "verified",
        };
        const result = fieldStatusesSchema.parse(payload);
        expect(result.location_coordinates).toBe("verified");
        expect(result.opening_hours).toBe("in_review");
      });

      it("rejects invalid status values in map", () => {
        const payload = {
          location_coordinates: "non_existent_status",
        };
        expect(() => fieldStatusesSchema.parse(payload)).toThrow();
      });
    });

    describe("destinationIdParamSchema", () => {
      it("accepts valid UUID", () => {
        const validUuid = "550e8400-e29b-41d4-a716-446655440003";
        expect(
          destinationIdParamSchema.parse({ destinationId: validUuid })
        ).toEqual({ destinationId: validUuid });
      });

      it("rejects malformed UUID", () => {
        expect(() =>
          destinationIdParamSchema.parse({ destinationId: "not-a-uuid" })
        ).toThrow();
      });
    });

    describe("verificationQueueQuerySchema", () => {
      it("applies default pagination values", () => {
        const result = verificationQueueQuerySchema.parse({});
        expect(result.page).toBe(1);
        expect(result.limit).toBe(20);
        expect(result.status).toBeUndefined();
        expect(result.auditDue).toBeUndefined();
      });

      it("coerces string boolean for auditDue", () => {
        expect(verificationQueueQuerySchema.parse({ auditDue: "true" }).auditDue).toBe(true);
        expect(verificationQueueQuerySchema.parse({ auditDue: "false" }).auditDue).toBe(false);
      });

      it("parses valid status and curator filters", () => {
        const result = verificationQueueQuerySchema.parse({
          status: "in_review",
          assignedCuratorId: "11111111-1111-4000-a000-000000000001",
          page: "2",
          limit: "50",
        });
        expect(result.status).toBe("in_review");
        expect(result.assignedCuratorId).toBe("11111111-1111-4000-a000-000000000001");
        expect(result.page).toBe(2);
        expect(result.limit).toBe(50);
      });

      it("rejects invalid pagination bounds", () => {
        expect(() => verificationQueueQuerySchema.parse({ page: 0 })).toThrow();
        expect(() => verificationQueueQuerySchema.parse({ limit: 101 })).toThrow();
      });
    });

    describe("assignCuratorSchema", () => {
      it("accepts valid curator assignment payload", () => {
        const payload = {
          curatorAccountId: "11111111-1111-4000-a000-000000000001",
          queueNotes: "Assigned to regional auditor for field inspection.",
        };
        const result = assignCuratorSchema.parse(payload);
        expect(result.curatorAccountId).toBe(payload.curatorAccountId);
        expect(result.queueNotes).toBe(payload.queueNotes);
      });

      it("rejects invalid curator UUID", () => {
        expect(() =>
          assignCuratorSchema.parse({
            curatorAccountId: "invalid-uuid",
          })
        ).toThrow();
      });

      it("rejects notes exceeding 1000 characters", () => {
        expect(() =>
          assignCuratorSchema.parse({
            curatorAccountId: "11111111-1111-4000-a000-000000000001",
            queueNotes: "a".repeat(1001),
          })
        ).toThrow();
      });
    });

    describe("submitEvidenceSchema", () => {
      it("accepts valid evidence submission payload", () => {
        const payload = {
          uploadTicketId: "ticket-uuid-002",
          evidenceType: "government_gazette",
          sourceOrganization: "Kerala Forest & Wildlife Department",
          officialReferenceCode: "GO(Rt)No.412/2026/F&WLD",
          notes: "Official gazette notification confirming ecotourism hours.",
        };
        const result = submitEvidenceSchema.parse(payload);
        expect(result.uploadTicketId).toBe("ticket-uuid-002");
        expect(result.evidenceType).toBe("government_gazette");
        expect(result.sourceOrganization).toBe("Kerala Forest & Wildlife Department");
      });

      it("rejects sourceOrganization shorter than 2 characters", () => {
        expect(() =>
          submitEvidenceSchema.parse({
            uploadTicketId: "ticket-123",
            evidenceType: "official_website",
            sourceOrganization: "K",
          })
        ).toThrow();
      });

      it("rejects invalid evidenceType", () => {
        expect(() =>
          submitEvidenceSchema.parse({
            uploadTicketId: "ticket-123",
            evidenceType: "unsupported_proof_type",
            sourceOrganization: "Kerala Tourism",
          })
        ).toThrow();
      });
    });

    describe("verifyFieldSchema", () => {
      it("accepts valid field verification payload", () => {
        const payload = {
          field: "opening_hours",
          confidenceLevel: "official_authority",
          evidenceId: "22222222-2222-4000-a000-000000000002",
          notes: "Verified against Kerala Forest circular.",
          validUntil: "2027-11-15T00:00:00.000Z",
        };
        const result = verifyFieldSchema.parse(payload);
        expect(result.field).toBe("opening_hours");
        expect(result.confidenceLevel).toBe("official_authority");
        expect(result.validUntil).toBe("2027-11-15T00:00:00.000Z");
      });

      it("rejects invalid validUntil datetime format", () => {
        expect(() =>
          verifyFieldSchema.parse({
            field: "entry_fees",
            confidenceLevel: "official_authority",
            validUntil: "not-a-date",
          })
        ).toThrow();
      });

      it("rejects non-canonical field name", () => {
        expect(() =>
          verifyFieldSchema.parse({
            field: "random_field",
            confidenceLevel: "official_authority",
          })
        ).toThrow();
      });
    });

    describe("disputeFieldSchema", () => {
      it("accepts valid dispute payload with adequate notes", () => {
        const payload = {
          field: "entry_fees",
          notes: "Tariffs revised upwards from Rs 25 to Rs 40.",
        };
        const result = disputeFieldSchema.parse(payload);
        expect(result.field).toBe("entry_fees");
        expect(result.notes).toBe(payload.notes);
      });

      it("rejects dispute with notes shorter than 5 characters", () => {
        expect(() =>
          disputeFieldSchema.parse({
            field: "entry_fees",
            notes: "bad",
          })
        ).toThrow();
      });
    });

    describe("publicVerificationSummarySchema", () => {
      it("accepts valid public verification projection", () => {
        const payload = {
          overallStatus: "partially_verified",
          lastAuditedAt: "2026-11-14T10:00:00.000Z",
          verifiedFields: ["location_coordinates", "opening_hours"],
        };
        const result = publicVerificationSummarySchema.parse(payload);
        expect(result.overallStatus).toBe("partially_verified");
        expect(result.verifiedFields).toHaveLength(2);
      });
    });
  });

  describe("4. Error Code Taxonomy Invariants", () => {
    const requiredVerificationErrorCodes = [
      "VERIFICATION_RECORD_EXISTS",
      "VERIFICATION_CONFLICT",
      "VERIFICATION_FIELD_INVALID",
      "EVIDENCE_REQUIRED",
      "EVIDENCE_NOT_FOUND",
      "EVIDENCE_ACCESS_DENIED",
      "CURATOR_SELF_VERIFICATION_PROHIBITED",
      "CURATOR_NOT_ASSIGNED",
      "CONCURRENT_REVIEW_CONFLICT",
      "ACTIVE_MODERATION_FLAG_EXISTS",
      "TRANSITION_PRECONDITION_FAILED",
    ] as const;

    it("contains all 11 verification error codes matching architecture specs", () => {
      for (const code of requiredVerificationErrorCodes) {
        expect(ErrorCode[code]).toBe(code);
      }
    });

    it("verifies all verification error codes have unique distinct string values", () => {
      const values = requiredVerificationErrorCodes.map((c) => ErrorCode[c]);
      const uniqueValues = new Set(values);
      expect(uniqueValues.size).toBe(requiredVerificationErrorCodes.length);
    });
  });
});
