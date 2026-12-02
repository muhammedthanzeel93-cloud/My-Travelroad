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
        DATABASE_URL: "postgresql://app_user_login:secret@db.example.com:6543/prod?sslmode=verify-full",
        DIRECT_URL: "postgresql://migration_owner:secret@db.example.com:5432/prod?sslmode=verify-full",
      })
    ).toThrowError(/PRODUCTION DATABASE CONFIGURATION ERROR/);
  });

  it("throws in production when two runtime pools share the exact URL or role username", () => {
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://app_user_login:secret@db.example.com:6543/prod?sslmode=verify-full",
        DATABASE_AUTH_URL: "postgresql://app_user_login:secret@db.example.com:6543/prod?sslmode=require",
        DATABASE_ADMIN_URL: "postgresql://admin_service_login:secret@db.example.com:6543/prod?sslmode=verify-full",
        DIRECT_URL: "postgresql://migration_owner:secret@db.example.com:5432/prod?sslmode=verify-full",
      })
    ).toThrowError(/distinct database roles/);
  });

  it("rejects incorrect mappings, swapped roles, reused identities, NOLOGIN names, superusers, missing DBs, and pooler DIRECT_URL in production without leaking secrets", () => {
    const secret = "SuperSecretLifecyclePass_987";

    // Runtime pool reusing migration_owner identity
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://migration_owner:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DIRECT_URL: `postgresql://migration_owner:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/must not use migration_owner/);

    // Runtime pool authenticating with bare NOLOGIN group role name
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://app_user:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DIRECT_URL: `postgresql://migration_owner:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/NOLOGIN capability group role/);

    // Swapped runtime identities (auth_service_login in DATABASE_URL, app_user_login in DATABASE_AUTH_URL)
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://auth_service_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DATABASE_AUTH_URL: `postgresql://app_user_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DIRECT_URL: `postgresql://migration_owner:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/distinct database roles/);

    // DIRECT_URL using runtime identity or superuser
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://app_user_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DIRECT_URL: `postgresql://app_user_login:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/must not use a runtime application identity/);

    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://app_user_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DIRECT_URL: `postgresql://postgres:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/superuser role/);

    // Missing username, mismatched database target, and pooler DIRECT_URL
    let caughtError = "";
    try {
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://db.example.com:6543/prod?sslmode=verify-full`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${secret}@db.example.com:6543/other_db?sslmode=verify-full`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
        DIRECT_URL: `postgresql://migration_owner:${secret}@db.example.com:6543/prod?sslmode=verify-full`,
      });
    } catch (e) {
      caughtError = (e as Error).message;
    }
    expect(caughtError).toContain("explicit database login identity");
    expect(caughtError).toContain("same PostgreSQL database");
    expect(caughtError).toContain("bypass PgBouncer");
    expect(caughtError).not.toContain(secret);
  });

  it("enforces explicit DB_USERNAME_PREFIX and DB_POOLER_TENANT_ID rules in production", () => {
    const secret = "SuperSecretLifecyclePass_987";

    // Rejects arbitrary unconfigured dot-suffix on runtime pooled user
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: `postgresql://app_user_login.projref123:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full`,
        DATABASE_AUTH_URL: `postgresql://auth_service_login:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full`,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full`,
        DIRECT_URL: `postgresql://migration_owner:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/required production PostgreSQL login identity/);

    // Accepts explicit DB_USERNAME_PREFIX + DB_POOLER_TENANT_ID when matching
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DB_USERNAME_PREFIX: "proj1_",
        DB_POOLER_TENANT_ID: "projref123",
        DATABASE_URL: `postgresql://proj1_app_user_login.projref123:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full`,
        DATABASE_AUTH_URL: `postgresql://proj1_auth_service_login.projref123:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full`,
        DATABASE_ADMIN_URL: `postgresql://proj1_admin_service_login.projref123:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full`,
        DIRECT_URL: `postgresql://proj1_migration_owner:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).not.toThrow();

    // Rejects tenant suffix on unpooled DIRECT_URL even when DB_POOLER_TENANT_ID is set
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DB_USERNAME_PREFIX: "proj1_",
        DB_POOLER_TENANT_ID: "projref123",
        DATABASE_URL: `postgresql://proj1_app_user_login.projref123:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full`,
        DATABASE_AUTH_URL: `postgresql://proj1_auth_service_login:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full`,
        DATABASE_ADMIN_URL: `postgresql://proj1_admin_service_login:${secret}@pooler.example.com:6543/prod?pgbouncer=true&sslmode=verify-full`,
        DIRECT_URL: `postgresql://proj1_migration_owner.projref123:${secret}@db.example.com:5432/prod?sslmode=verify-full`,
      })
    ).toThrowError(/required production PostgreSQL login identity/);
  });

  it("passes in production when all role URLs, database users, target DB, and TLS are distinct and valid", () => {
    expect(() =>
      assertProductionRolePoolsConfigured({
        NODE_ENV: "production",
        DATABASE_URL: "postgresql://app_user_login:secret@db.example.com:6543/prod?sslmode=verify-full",
        DATABASE_AUTH_URL: "postgresql://auth_service_login:secret@db.example.com:6543/prod?sslmode=verify-full",
        DATABASE_ADMIN_URL: "postgresql://admin_service_login:secret@db.example.com:6543/prod?sslmode=verify-full",
        DIRECT_URL: "postgresql://migration_owner:secret@db.example.com:5432/prod?sslmode=verify-full",
        DATABASE_NAME: "prod",
      })
    ).not.toThrow();
  });
});
