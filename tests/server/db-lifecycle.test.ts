/**
 * Unit Tests for Production Role Pool Isolation Guard in src/lib/db.ts
 */

import { describe, it, expect } from "vitest";
import { assertProductionRolePoolsConfigured } from "../../src/lib/db";

describe("Production Database Role Pool Isolation Guard", () => {
  it("allows single-URL fallback in development and test modes", () => {
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "development",
        DATABASE_URL: "postgresql://postgres:pass@localhost:5432/mytravelroad",
      })
    ).not.toThrow();

    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://postgres:pass@localhost:5432/mytravelroad_test",
      })
    ).not.toThrow();
  });

  it("throws in production when DATABASE_AUTH_URL, DATABASE_ADMIN_URL, or DIRECT_URL is missing", () => {
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://app_user:secret@db.example.com:6543/prod?sslmode=verify-full",
        DIRECT_URL: "postgresql://migration_owner:secret@db.example.com:5432/prod?sslmode=verify-full",
      })
    ).toThrowError(/PRODUCTION DATABASE CONFIGURATION ERROR/);
  });

  it("throws in production when two runtime pools share the exact URL or role username", () => {
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://app_user:secret@db.example.com:6543/prod?sslmode=verify-full",
        DATABASE_AUTH_URL: "postgresql://app_user:secret@db.example.com:6543/prod?sslmode=require",
        DATABASE_ADMIN_URL: "postgresql://admin_role:secret@db.example.com:6543/prod?sslmode=verify-full",
        DIRECT_URL: "postgresql://migration_owner:secret@db.example.com:5432/prod?sslmode=verify-full",
      })
    ).toThrowError(/distinct database roles/);
  });

  it("passes in production when all role URLs and database users are distinct", () => {
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://app_user:secret@db.example.com:6543/prod?sslmode=verify-full",
        DATABASE_AUTH_URL: "postgresql://auth_role:secret@db.example.com:6543/prod?sslmode=verify-full",
        DATABASE_ADMIN_URL: "postgresql://admin_role:secret@db.example.com:6543/prod?sslmode=verify-full",
        DIRECT_URL: "postgresql://migration_owner:secret@db.example.com:5432/prod?sslmode=verify-full",
      })
    ).not.toThrow();
  });
});
