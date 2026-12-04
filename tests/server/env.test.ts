/**
 * Tests for Environment Configuration & Zod Validation (src/config/env.ts)
 */

import { describe, it, expect } from "vitest";
import { validateEnv, envSchema, isValidHttpOrigin } from "../../src/config/env";

describe("Environment Configuration & Validation", () => {
  const validSecret = "test-secret-at-least-32-characters-long!";

  it("successfully parses valid environment variables with defaults", () => {
    const raw = {
      DATABASE_URL: "postgresql://postgres:secret@localhost:5432/testdb?schema=public",
      JWT_SECRET: validSecret,
    };

    const parsed = validateEnv(raw);
    expect(parsed.NODE_ENV).toBe("development");
    expect(parsed.PORT).toBe(4000);
    expect(parsed.DATABASE_URL).toBe(raw.DATABASE_URL);
    expect(parsed.CORS_ALLOWED_ORIGINS).toEqual(["http://localhost:3000"]);
    expect(parsed.LOG_LEVEL).toBe("info");
    expect(parsed.JWT_SECRET).toBe(validSecret);
    expect(parsed.JWT_ISSUER).toBe("https://mytravelroad.com");
    expect(parsed.JWT_AUDIENCE).toBe("https://mytravelroad.com");
    expect(parsed.READINESS_PROBE_TIMEOUT_MS).toBe(3000);
  });

  it("validates optional READINESS_PROBE_TIMEOUT_MS within bounded integer limits", () => {
    const base = {
      DATABASE_URL: "postgresql://localhost:5432/db",
      JWT_SECRET: validSecret,
    };

    expect(validateEnv({ ...base, READINESS_PROBE_TIMEOUT_MS: "" }).READINESS_PROBE_TIMEOUT_MS).toBe(
      3000
    );
    expect(
      validateEnv({ ...base, READINESS_PROBE_TIMEOUT_MS: "100" }).READINESS_PROBE_TIMEOUT_MS
    ).toBe(100);
    expect(
      validateEnv({ ...base, READINESS_PROBE_TIMEOUT_MS: "30000" }).READINESS_PROBE_TIMEOUT_MS
    ).toBe(30000);

    for (const invalidTimeout of ["0", "-50", "99", "30001", "150.5", "100ms", "abc"]) {
      expect(() =>
        validateEnv({ ...base, READINESS_PROBE_TIMEOUT_MS: invalidTimeout })
      ).toThrowError(/READINESS_PROBE_TIMEOUT_MS must be an integer between 100 and 30000/);
    }
  });

  it("coerces PORT string to integer", () => {
    const raw = {
      DATABASE_URL: "postgresql://localhost:5432/db",
      JWT_SECRET: validSecret,
      PORT: "8080",
    };

    const parsed = validateEnv(raw);
    expect(parsed.PORT).toBe(8080);
  });

  it("splits comma-separated CORS_ALLOWED_ORIGINS into an array and normalizes trailing slashes", () => {
    const raw = {
      DATABASE_URL: "postgresql://localhost:5432/db",
      JWT_SECRET: validSecret,
      CORS_ALLOWED_ORIGINS: "http://localhost:3000, https://admin.mytravelroad.com/, http://127.0.0.1:3000",
    };

    const parsed = validateEnv(raw);
    expect(parsed.CORS_ALLOWED_ORIGINS).toEqual([
      "http://localhost:3000",
      "https://admin.mytravelroad.com",
      "http://127.0.0.1:3000",
    ]);
  });

  it("validates RFC 6454 HTTP(S) origins via isValidHttpOrigin", () => {
    // Valid origins
    expect(isValidHttpOrigin("http://localhost:3000")).toBe(true);
    expect(isValidHttpOrigin("https://mytravelroad.com")).toBe(true);
    expect(isValidHttpOrigin("https://admin.mytravelroad.com:8443")).toBe(true);
    expect(isValidHttpOrigin("http://127.0.0.1:4000")).toBe(true);
    expect(isValidHttpOrigin("https://example.com/")).toBe(true);

    // Invalid: wildcards
    expect(isValidHttpOrigin("*")).toBe(false);
    expect(isValidHttpOrigin("https://*.example.com")).toBe(false);

    // Invalid: userinfo / credentials
    expect(isValidHttpOrigin("https://user:pass@example.com")).toBe(false);

    // Invalid: URL paths
    expect(isValidHttpOrigin("https://example.com/api")).toBe(false);
    expect(isValidHttpOrigin("http://localhost:3000/app/v1")).toBe(false);

    // Invalid: query strings and fragments
    expect(isValidHttpOrigin("http://localhost:3000?debug=true")).toBe(false);
    expect(isValidHttpOrigin("http://localhost:3000#section")).toBe(false);

    // Invalid: non-http(s) protocols
    expect(isValidHttpOrigin("ftp://example.com")).toBe(false);
    expect(isValidHttpOrigin("javascript:alert(1)")).toBe(false);

    // Invalid: malformed strings
    expect(isValidHttpOrigin("localhost:3000")).toBe(false);
    expect(isValidHttpOrigin("")).toBe(false);
  });

  it("rejects invalid CORS origins during environment validation", () => {
    const base = {
      DATABASE_URL: "postgresql://localhost:5432/db",
      JWT_SECRET: validSecret,
    };

    // Wildcard
    expect(() =>
      validateEnv({ ...base, CORS_ALLOWED_ORIGINS: "*" })
    ).toThrowError(/CORS_ALLOWED_ORIGINS contains an invalid HTTP\(S\) origin entry/);
    expect(() =>
      validateEnv({ ...base, CORS_ALLOWED_ORIGINS: "http://localhost:3000, *" })
    ).toThrowError(/CORS_ALLOWED_ORIGINS contains an invalid HTTP\(S\) origin entry/);

    // Path
    expect(() =>
      validateEnv({ ...base, CORS_ALLOWED_ORIGINS: "https://example.com/api" })
    ).toThrowError(/CORS_ALLOWED_ORIGINS contains an invalid HTTP\(S\) origin entry/);

    // Credentials
    expect(() =>
      validateEnv({
        ...base,
        CORS_ALLOWED_ORIGINS: "https://admin:secret@domain.com",
      })
    ).toThrowError(/CORS_ALLOWED_ORIGINS contains an invalid HTTP\(S\) origin entry/);

    // Query string
    expect(() =>
      validateEnv({
        ...base,
        CORS_ALLOWED_ORIGINS: "http://localhost:3000?token=123",
      })
    ).toThrowError(/CORS_ALLOWED_ORIGINS contains an invalid HTTP\(S\) origin entry/);

    // Fragment
    expect(() =>
      validateEnv({
        ...base,
        CORS_ALLOWED_ORIGINS: "http://localhost:3000#admin",
      })
    ).toThrowError(/CORS_ALLOWED_ORIGINS contains an invalid HTTP\(S\) origin entry/);

    // Malformed
    expect(() =>
      validateEnv({ ...base, CORS_ALLOWED_ORIGINS: "example.com" })
    ).toThrowError(/CORS_ALLOWED_ORIGINS contains an invalid HTTP\(S\) origin entry/);
  });

  it("prevents secret leakage in CORS configuration validation errors", () => {
    const base = {
      DATABASE_URL: "postgresql://localhost:5432/db",
      JWT_SECRET: validSecret,
    };
    const secretValue = "SUPER_SECRET_ADMIN_TOKEN_999888";

    let thrownError: Error | null = null;
    try {
      validateEnv({
        ...base,
        CORS_ALLOWED_ORIGINS: `https://admin:${secretValue}@example.com`,
      });
    } catch (err) {
      thrownError = err as Error;
    }

    expect(thrownError).not.toBeNull();
    expect(thrownError?.message).toContain(
      "CORS_ALLOWED_ORIGINS contains an invalid HTTP(S) origin entry."
    );
    // Explicitly assert that the credential/secret value is NEVER leaked in the error message
    expect(thrownError?.message).not.toContain(secretValue);
    expect(thrownError?.message).not.toContain("admin:");
    expect(thrownError?.message).not.toContain("example.com");
  });

  it("rejects empty entries in comma-separated CORS configuration", () => {
    const base = {
      DATABASE_URL: "postgresql://localhost:5432/db",
      JWT_SECRET: validSecret,
    };

    // Trailing comma
    expect(() =>
      validateEnv({
        ...base,
        CORS_ALLOWED_ORIGINS: "http://localhost:3000,",
      })
    ).toThrowError(/CORS_ALLOWED_ORIGINS contains an empty origin entry/);

    // Consecutive commas
    expect(() =>
      validateEnv({
        ...base,
        CORS_ALLOWED_ORIGINS: "http://localhost:3000,,https://example.com",
      })
    ).toThrowError(/CORS_ALLOWED_ORIGINS contains an empty origin entry/);

    // Leading comma
    expect(() =>
      validateEnv({
        ...base,
        CORS_ALLOWED_ORIGINS: ",http://localhost:3000",
      })
    ).toThrowError(/CORS_ALLOWED_ORIGINS contains an empty origin entry/);

    // Whitespace comma
    expect(() =>
      validateEnv({
        ...base,
        CORS_ALLOWED_ORIGINS: "http://localhost:3000,   ,https://example.com",
      })
    ).toThrowError(/CORS_ALLOWED_ORIGINS contains an empty origin entry/);

    // Empty string
    expect(() =>
      validateEnv({
        ...base,
        CORS_ALLOWED_ORIGINS: "",
      })
    ).toThrowError(/CORS_ALLOWED_ORIGINS must contain at least one valid HTTP\(S\) origin/);
  });

  it("rejects invalid NODE_ENV values", () => {
    const raw = {
      DATABASE_URL: "postgresql://localhost:5432/db",
      JWT_SECRET: validSecret,
      NODE_ENV: "invalid_env" as any,
    };

    expect(() => validateEnv(raw)).toThrowError(/Invalid environment configuration/);
  });

  it("rejects out-of-range PORT values (< 1 or > 65535)", () => {
    expect(() =>
      validateEnv({
        DATABASE_URL: "postgresql://localhost:5432/db",
        JWT_SECRET: validSecret,
        PORT: "-1",
      })
    ).toThrowError();

    expect(() =>
      validateEnv({
        DATABASE_URL: "postgresql://localhost:5432/db",
        JWT_SECRET: validSecret,
        PORT: "70000",
      })
    ).toThrowError();
  });

  it("rejects missing DATABASE_URL", () => {
    expect(() =>
      validateEnv({
        JWT_SECRET: validSecret,
      })
    ).toThrowError(/DATABASE_URL/);
  });

  it("rejects invalid LOG_LEVEL", () => {
    expect(() =>
      validateEnv({
        DATABASE_URL: "postgresql://localhost:5432/db",
        JWT_SECRET: validSecret,
        LOG_LEVEL: "super_verbose" as any,
      })
    ).toThrowError();
  });

  it("rejects missing JWT_SECRET", () => {
    expect(() =>
      validateEnv({
        DATABASE_URL: "postgresql://localhost:5432/db",
      })
    ).toThrowError(/JWT_SECRET/);
  });

  it("rejects JWT_SECRET shorter than 32 characters", () => {
    expect(() =>
      validateEnv({
        DATABASE_URL: "postgresql://localhost:5432/db",
        JWT_SECRET: "short-key-less-than-32-chars",
      })
    ).toThrowError(/JWT_SECRET must be at least 32 characters long/);
  });

  it("accepts custom JWT_ISSUER and JWT_AUDIENCE", () => {
    const raw = {
      DATABASE_URL: "postgresql://localhost:5432/db",
      JWT_SECRET: validSecret,
      JWT_ISSUER: "https://custom-issuer.com",
      JWT_AUDIENCE: "https://custom-audience.com",
    };

    const parsed = validateEnv(raw);
    expect(parsed.JWT_ISSUER).toBe("https://custom-issuer.com");
    expect(parsed.JWT_AUDIENCE).toBe("https://custom-audience.com");
  });

  it("parses optional TRUST_PROXY booleans, hop counts, and subnet strings safely", () => {
    const base = {
      DATABASE_URL: "postgresql://localhost:5432/db",
      JWT_SECRET: validSecret,
    };

    expect(validateEnv(base).TRUST_PROXY).toBeUndefined();
    expect(validateEnv({ ...base, TRUST_PROXY: "" }).TRUST_PROXY).toBeUndefined();
    expect(validateEnv({ ...base, TRUST_PROXY: "true" }).TRUST_PROXY).toBe(true);
    expect(validateEnv({ ...base, TRUST_PROXY: "false" }).TRUST_PROXY).toBe(false);
    expect(validateEnv({ ...base, TRUST_PROXY: "0" }).TRUST_PROXY).toBe(0);
    expect(validateEnv({ ...base, TRUST_PROXY: "1" }).TRUST_PROXY).toBe(1);
    expect(validateEnv({ ...base, TRUST_PROXY: "loopback" }).TRUST_PROXY).toBe("loopback");
    expect(validateEnv({ ...base, TRUST_PROXY: "10.0.0.0/8" }).TRUST_PROXY).toBe("10.0.0.0/8");
    expect(validateEnv({ ...base, TRUST_PROXY: "::1/128" }).TRUST_PROXY).toBe("::1/128");
    expect(validateEnv({ ...base, TRUST_PROXY: "loopback, 127.0.0.1" }).TRUST_PROXY).toBe(
      "loopback, 127.0.0.1"
    );

    expect(() =>
      validateEnv({ ...base, TRUST_PROXY: "-1" })
    ).toThrowError(/TRUST_PROXY/);
    expect(() =>
      validateEnv({ ...base, TRUST_PROXY: "33" })
    ).toThrowError(/TRUST_PROXY/);
    expect(() =>
      validateEnv({ ...base, TRUST_PROXY: "invalid-proxy" })
    ).toThrowError(/TRUST_PROXY/);
    expect(() =>
      validateEnv({ ...base, TRUST_PROXY: "1.5" })
    ).toThrowError(/TRUST_PROXY/);
    expect(() =>
      validateEnv({ ...base, TRUST_PROXY: "10.0.0.1," })
    ).toThrowError(/TRUST_PROXY/);
    expect(() =>
      validateEnv({ ...base, TRUST_PROXY: "10.0.0.1/" })
    ).toThrowError(/TRUST_PROXY/);
    expect(() =>
      validateEnv({ ...base, TRUST_PROXY: "10.0.0.0/99" })
    ).toThrowError(/TRUST_PROXY/);
    expect(() =>
      validateEnv({ ...base, TRUST_PROXY: "10.0.0.1/0" })
    ).toThrowError(/TRUST_PROXY/);
    expect(() =>
      validateEnv({ ...base, TRUST_PROXY: "::1/129" })
    ).toThrowError(/TRUST_PROXY/);
    expect(() =>
      validateEnv({ ...base, TRUST_PROXY: "LOOPBACK" })
    ).toThrowError(/TRUST_PROXY/);
  });

  it("validates hosted PostgreSQL role URLs, DIRECT_URL, TLS, and Redis requirements in production without leaking secrets", () => {
    const secretDbPassword = "UltraSecretDbPassword_999";
    const validProd = {
      NODE_ENV: "production",
      DATABASE_URL: `postgresql://app_user_login:${secretDbPassword}@pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
      DATABASE_AUTH_URL: `postgresql://auth_service_login:${secretDbPassword}@pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=require&connection_limit=5&connect_timeout=5&pool_timeout=10`,
      DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secretDbPassword}@pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
      DIRECT_URL: `postgresql://migration_owner:${secretDbPassword}@db.example.com:5432/mytravelroad?schema=public&sslmode=verify-full`,
      DATABASE_NAME: "mytravelroad",
      REDIS_URL: "rediss://default:RedisSecret_888@cache.example.com:6380",
      JWT_SECRET: validSecret,
    };

    const parsedProd = validateEnv(validProd);
    expect(parsedProd.NODE_ENV).toBe("production");
    expect(parsedProd.DATABASE_AUTH_URL).toBe(validProd.DATABASE_AUTH_URL);
    expect(parsedProd.DATABASE_ADMIN_URL).toBe(validProd.DATABASE_ADMIN_URL);
    expect(parsedProd.DIRECT_URL).toBe(validProd.DIRECT_URL);
    expect(parsedProd.DATABASE_NAME).toBe("mytravelroad");
    expect(parsedProd.DB_MAX_POOL_CONNECTIONS).toBe(20);
    expect(parsedProd.REDIS_URL).toBe(validProd.REDIS_URL);

    // Reject arbitrary unconfigured dot-suffix, while permitting explicitly configured DB_POOLER_TENANT_ID + DB_USERNAME_PREFIX
    expect(() =>
      validateEnv({
        ...validProd,
        DATABASE_URL: `postgresql://app_user_login.projref123:${secretDbPassword}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=require&connection_limit=10&connect_timeout=5&pool_timeout=10`,
      })
    ).toThrowError(/required production PostgreSQL login identity/);

    expect(() =>
      validateEnv({
        ...validProd,
        DB_POOLER_TENANT_ID: "projref123",
        DATABASE_URL: `postgresql://app_user_login.projref123:${secretDbPassword}@aws-0-ap-south-1.pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=require&connection_limit=10&connect_timeout=5&pool_timeout=10`,
      })
    ).not.toThrow();

    expect(() =>
      validateEnv({
        ...validProd,
        DB_USERNAME_PREFIX: "acme_",
        DATABASE_URL: `postgresql://acme_app_user_login:${secretDbPassword}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
        DATABASE_AUTH_URL: `postgresql://acme_auth_service_login:${secretDbPassword}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=require&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DATABASE_ADMIN_URL: `postgresql://acme_admin_service_login:${secretDbPassword}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10`,
        DIRECT_URL: `postgresql://acme_migration_owner:${secretDbPassword}@db.example.com:5432/mytravelroad?sslmode=verify-full`,
      })
    ).not.toThrow();

    // Validate DB_MAX_POOL_CONNECTIONS within approved [3, 30] budget range
    expect(() =>
      validateEnv({
        ...validProd,
        DB_MAX_POOL_CONNECTIONS: "25",
        DATABASE_URL: `postgresql://app_user_login:${secretDbPassword}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full&connection_limit=15&connect_timeout=5&pool_timeout=10`,
      })
    ).not.toThrow();

    for (const invalidBudget of ["0", "2", "-5", "31", "20.5", "abc"]) {
      expect(() =>
        validateEnv({
          ...validProd,
          DB_MAX_POOL_CONNECTIONS: invalidBudget,
        })
      ).toThrowError(/DB_MAX_POOL_CONNECTIONS must be an integer between 3 and 30/);
    }

    // Separate DB_PGBOUNCER_MODE metadata validation & rejection of unsupported URL pool_mode
    expect(
      validateEnv({
        ...validProd,
        DB_PGBOUNCER_MODE: "transaction",
      }).DB_PGBOUNCER_MODE
    ).toBe("transaction");

    // DB_PGBOUNCER_MODE="session" allows *.pooler.*:5432 without pgbouncer=true, and also allows pgbouncer=true unless statement_cache_size > 0
    expect(
      validateEnv({
        ...validProd,
        DB_PGBOUNCER_MODE: "session",
        DATABASE_URL: `postgresql://app_user_login:${secretDbPassword}@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
      }).DB_PGBOUNCER_MODE
    ).toBe("session");

    expect(() =>
      validateEnv({
        ...validProd,
        DB_PGBOUNCER_MODE: "session",
        DATABASE_URL: `postgresql://app_user_login:${secretDbPassword}@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?pgbouncer=true&statement_cache_size=100&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
      })
    ).toThrowError(/statement_cache_size/);

    expect(() =>
      validateEnv({
        ...validProd,
        DB_PGBOUNCER_MODE: "bad_mode",
      })
    ).toThrowError(/DB_PGBOUNCER_MODE/);

    expect(() =>
      validateEnv({
        ...validProd,
        DATABASE_URL: `postgresql://app_user_login:${secretDbPassword}@pooler.example.com:6543/mytravelroad?pgbouncer=true&pool_mode=transaction&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10`,
      })
    ).toThrowError(/pool_mode/);

    expect(() =>
      validateEnv({
        ...validProd,
        DB_USERNAME_PREFIX: "INVALID-PREFIX",
      })
    ).toThrowError(/DB_USERNAME_PREFIX/);

    expect(() =>
      validateEnv({
        ...validProd,
        DB_POOLER_TENANT_ID: "bad.tenant!",
      })
    ).toThrowError(/DB_POOLER_TENANT_ID/);

    // Reject missing DIRECT_URL in production
    const { DIRECT_URL: _omitDirect, ...missingDirect } = validProd;
    expect(() => validateEnv(missingDirect)).toThrowError(/DIRECT_URL/);

    // Reject missing DATABASE_AUTH_URL or DATABASE_ADMIN_URL in production
    const { DATABASE_AUTH_URL: _omitAuth, ...missingAuth } = validProd;
    expect(() => validateEnv(missingAuth)).toThrowError(/DATABASE_AUTH_URL/);

    const { DATABASE_ADMIN_URL: _omitAdmin, ...missingAdmin } = validProd;
    expect(() => validateEnv(missingAdmin)).toThrowError(/DATABASE_ADMIN_URL/);

    // Reject swapped or shared database role usernames (including percent-encoded lookalikes)
    expect(() =>
      validateEnv({
        ...validProd,
        DATABASE_AUTH_URL: `postgresql://app_user_login:${secretDbPassword}@pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=require`,
      })
    ).toThrowError(/distinct database roles/);

    expect(() =>
      validateEnv({
        ...validProd,
        DATABASE_URL: `postgresql://auth_service_login:${secretDbPassword}@pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full`,
        DATABASE_AUTH_URL: `postgresql://app_user_login:${secretDbPassword}@pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=require`,
      })
    ).toThrowError(/distinct database roles/);

    expect(() =>
      validateEnv({
        ...validProd,
        DATABASE_AUTH_URL: `postgresql://app%5Fuser%5Flogin:${secretDbPassword}@pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=require`,
      })
    ).toThrowError(/distinct database roles/);

    // Reject arbitrary custom usernames, DIRECT_URL runtime identities, runtime migration_owner, NOLOGIN names, and superusers
    expect(() =>
      validateEnv({
        ...validProd,
        DIRECT_URL: `postgresql://custom_migrator:${secretDbPassword}@db.example.com:5432/mytravelroad?sslmode=verify-full`,
      })
    ).toThrowError(/required production PostgreSQL login identity/);

    expect(() =>
      validateEnv({
        ...validProd,
        DIRECT_URL: `postgresql://admin_service_login:${secretDbPassword}@db.example.com:5432/mytravelroad?sslmode=verify-full`,
      })
    ).toThrowError(/must not use a runtime application identity/);

    expect(() =>
      validateEnv({
        ...validProd,
        DATABASE_ADMIN_URL: `postgresql://migration_owner:${secretDbPassword}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full`,
      })
    ).toThrowError(/must not use migration_owner/);

    expect(() =>
      validateEnv({
        ...validProd,
        DATABASE_URL: `postgresql://postgres:${secretDbPassword}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full`,
      })
    ).toThrowError(/superuser role/);

    expect(() =>
      validateEnv({
        ...validProd,
        DATABASE_URL: `postgresql://app_user:${secretDbPassword}@pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=verify-full`,
      })
    ).toThrowError(/NOLOGIN capability group role/);

    // Reject omitted username on any production URL
    expect(() =>
      validateEnv({
        ...validProd,
        DATABASE_AUTH_URL: `postgresql://pooler.example.com:6543/mytravelroad?pgbouncer=true&sslmode=require`,
      })
    ).toThrowError(/explicit database login identity/);

    // Reject missing target DB name, mismatched DB names, or DATABASE_NAME mismatch
    expect(() =>
      validateEnv({
        ...validProd,
        DIRECT_URL: `postgresql://migration_owner:${secretDbPassword}@db.example.com:5432?sslmode=verify-full`,
      })
    ).toThrowError(/explicit target PostgreSQL database name/);

    expect(() =>
      validateEnv({
        ...validProd,
        DATABASE_ADMIN_URL: `postgresql://admin_service_login:${secretDbPassword}@pooler.example.com:6543/wrong_db?pgbouncer=true&sslmode=verify-full`,
      })
    ).toThrowError(/DATABASE_NAME/);

    // Reject local loopback DB hosts and transaction pooling on DIRECT_URL in production
    expect(() =>
      validateEnv({
        ...validProd,
        DATABASE_URL: `postgresql://app_user_login:${secretDbPassword}@localhost:5432/mytravelroad?schema=public`,
      })
    ).toThrowError(/local loopback/);

    expect(() =>
      validateEnv({
        ...validProd,
        DIRECT_URL: `postgresql://migration_owner:${secretDbPassword}@db.example.com:5432/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full`,
      })
    ).toThrowError(/bypass PgBouncer/);

    expect(() =>
      validateEnv({
        ...validProd,
        DIRECT_URL: `postgresql://migration_owner:${secretDbPassword}@ep-demo-pooler.us-east-1.example.com:5432/mytravelroad?sslmode=verify-full`,
      })
    ).toThrowError(/bypass PgBouncer/);

    // Reject sslmode=prefer or missing sslmode on non-local host in production without leaking password
    let tlsErr: Error | null = null;
    try {
      validateEnv({
        ...validProd,
        DATABASE_URL: `postgresql://app_user_login:${secretDbPassword}@pooler.example.com:6543/mytravelroad?schema=public&sslmode=prefer`,
      });
    } catch (e) {
      tlsErr = e as Error;
    }
    expect(tlsErr).not.toBeNull();
    expect(tlsErr?.message).toContain("must enforce TLS");
    expect(tlsErr?.message).not.toContain(secretDbPassword);

    // Reject non-TLS REDIS_URL on non-local host in production
    expect(() =>
      validateEnv({
        ...validProd,
        REDIS_URL: "redis://default:RedisSecret@cache.example.com:6379",
      })
    ).toThrowError(/REDIS_URL/);

    // Reject invalid non-postgresql URL schemes without leaking secrets
    let schemeErr: Error | null = null;
    try {
      validateEnv({
        DATABASE_URL: `mysql://user:${secretDbPassword}@db.example.com/db`,
        JWT_SECRET: validSecret,
      });
    } catch (e) {
      schemeErr = e as Error;
    }
    expect(schemeErr).not.toBeNull();
    expect(schemeErr?.message).toContain("postgresql://");
    expect(schemeErr?.message).not.toContain(secretDbPassword);
  });
});
