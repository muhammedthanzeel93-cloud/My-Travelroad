/**
 * Unit Tests verifying Public Destination Detail Isolation
 * Ensures getPublicDestinationBySlug reads solely from v_public_destination_locations
 * and never queries raw destination_locations directly.
 */

import { describe, it, expect, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { DestinationService } from "../../../src/server/destinations/destination.service";

describe("DestinationService Public Location Isolation", () => {
  it("queries v_public_destination_locations without joining destination_locations on public slug lookup", async () => {
    const queryRawSpy = vi.fn().mockResolvedValue([
      {
        is_restricted: true,
        restriction_reason: "wildlife_protection",
        longitude: null,
        latitude: null,
        public_locality_name: "Eco Buffer Zone",
        formatted_address: null,
        taluk_or_subdivision: "Nilambur",
        district: "Malappuram",
        state_or_province: "Kerala",
        country_code: "IN",
        postal_code: null,
      },
    ]);

    const mockPrisma = {
      destination: {
        findUnique: vi.fn().mockResolvedValue({
          id: "11111111-1111-4111-8111-111111111111",
          slug: "silent-sanctuary",
          title: "Silent Sanctuary",
          shortDescription: "Protected site",
          fullDescription: "Full protected site description",
          publicationStatus: "published",
          publishedAt: new Date("2026-11-20T00:00:00.000Z"),
          primaryCategory: { id: "cat-1", slug: "nature-wildlife", name: "Nature & Wildlife" },
          secondaryCategories: [],
          openingHours: null,
          verification: { overallStatus: "verified", lastAuditedAt: null },
        }),
      },
      destinationMedia: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      $queryRaw: queryRawSpy,
    } as unknown as PrismaClient;

    const service = new DestinationService(mockPrisma);
    const result = await service.getPublicDestinationBySlug("silent-sanctuary");

    expect(queryRawSpy).toHaveBeenCalledTimes(1);
    const firstCallArg = queryRawSpy.mock.calls[0][0];
    const sqlText = Array.isArray(firstCallArg)
      ? firstCallArg.join(" ")
      : String(firstCallArg?.strings?.join(" ") ?? "");

    expect(sqlText).toContain("FROM v_public_destination_locations");
    expect(sqlText).not.toMatch(/JOIN\s+destination_locations/i);
    expect(result.locationSummary?.formattedAddress).toBe(
      "Eco Buffer Zone, Malappuram, Kerala, IN"
    );
    expect(result.locationSummary?.isRestricted).toBe(true);
  });
});
