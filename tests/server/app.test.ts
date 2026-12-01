/**
 * Tests for Express Application Factory (src/server/app.ts)
 */

import { describe, it, expect, vi } from "vitest";
import request from "supertest";
import { PrismaClient } from "@prisma/client";
import { createApp } from "../../src/server/app";
import { signAccessToken } from "../../src/server/auth/jwt";
import { getClientIp } from "../../src/server/middleware/rate-limiter";

describe("Express Application Factory", () => {
  it("initializes Express application with Helmet security headers", async () => {
    const app = createApp();

    const response = await request(app).get("/health");

    expect(response.status).toBe(200);
    // Helmet headers
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["x-dns-prefetch-control"]).toBe("off");
    expect(response.headers["x-download-options"]).toBe("noopen");
    expect(response.headers["x-permitted-cross-domain-policies"]).toBe("none");
  });

  it("permits allowed CORS origins and sets access-control headers", async () => {
    const app = createApp({
      corsOrigins: ["http://localhost:3000", "https://mytravelroad.com"],
    });

    const response = await request(app)
      .get("/health")
      .set("Origin", "http://localhost:3000");

    expect(response.status).toBe(200);
    expect(response.headers["access-control-allow-origin"]).toBe("http://localhost:3000");
    expect(response.headers["access-control-allow-credentials"]).toBe("true");
  });

  it("blocks unauthorized CORS origins with generic 403 FORBIDDEN_ACCESS without reflecting attacker input", async () => {
    const app = createApp({
      corsOrigins: ["http://localhost:3000"],
    });

    const maliciousOrigin = "http://unauthorized-attacker.example.com/<script>alert(1)</script>";
    const response = await request(app)
      .get("/health")
      .set("Origin", maliciousOrigin);

    expect(response.status).toBe(403);
    expect(response.body).toEqual({
      success: false,
      error: {
        code: "FORBIDDEN_ACCESS",
        message: "Cross-origin request forbidden by CORS policy",
        requestId: expect.any(String),
        timestamp: expect.any(String),
      },
    });

    // Explicitly verify zero reflection of attacker-controlled Origin input
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain("unauthorized-attacker");
    expect(serialized).not.toContain("<script>");
    expect(serialized).not.toContain("alert(1)");
  });

  it("enforces 100kb payload size limit on JSON bodies", async () => {
    const app = createApp();

    // Create a payload larger than 100kb (~120kb)
    const largeData = {
      content: "x".repeat(120 * 1024),
    };

    const response = await request(app)
      .post("/health")
      .send(largeData);

    // Express body-parser rejects payloads > limit with 413 or 400
    expect([400, 413]).toContain(response.status);
    expect(response.body.success).toBe(false);
  });

  it("sets strict API CSP headers and defaults trust proxy to false unless explicitly enabled", async () => {
    const defaultApp = createApp();
    expect(defaultApp.get("trust proxy")).toBe(false);

    const healthResponse = await request(defaultApp).get("/health");
    expect(healthResponse.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(healthResponse.headers["content-security-policy"]).toContain("frame-ancestors 'none'");

    const proxiedApp = createApp({ trustProxy: 1 });
    expect(proxiedApp.get("trust proxy")).toBe(1);
  });

  it("routes /api/v1/admin/destinations requests through adminPrismaClient when provided", async () => {
    const accountId = "550e8400-e29b-41d4-a716-446655440010";
    const token = await signAccessToken({
      sub: accountId,
      email: "traveler@example.com",
      role: "traveler",
      emailVerified: true,
      type: "individual",
      status: "active",
      gen: 1,
    });

    const publicFindUnique = vi.fn().mockResolvedValue({
      id: accountId,
      email: "traveler@example.com",
      emailVerified: true,
      status: "active",
      type: "individual",
      role: "traveler",
      createdAt: new Date("2026-11-18T12:00:00.000Z"),
      securityCredentials: { passwordChangedAt: null },
      touristProfile: null,
    });
    const adminFindUnique = vi.fn().mockResolvedValue({
      id: accountId,
      email: "traveler@example.com",
      emailVerified: true,
      status: "active",
      type: "individual",
      role: "traveler",
      securityCredentials: { passwordChangedAt: null },
    });

    const app = createApp({
      prismaClient: { account: { findUnique: publicFindUnique } } as unknown as PrismaClient,
      adminPrismaClient: { account: { findUnique: adminFindUnique } } as unknown as PrismaClient,
    });

    const adminResponse = await request(app)
      .get("/api/v1/admin/destinations")
      .set("Authorization", `Bearer ${token}`);

    expect(adminResponse.status).toBe(403);
    expect(adminFindUnique).toHaveBeenCalledTimes(1);
    expect(publicFindUnique).not.toHaveBeenCalled();

    const authMeResponse = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${token}`);

    expect(authMeResponse.status).toBe(200);
    expect(publicFindUnique).toHaveBeenCalledTimes(2);
    expect(adminFindUnique).toHaveBeenCalledTimes(1);
  });

  it("falls back to prismaClient on admin routes when adminPrismaClient is omitted", async () => {
    const accountId = "550e8400-e29b-41d4-a716-446655440011";
    const token = await signAccessToken({
      sub: accountId,
      email: "fallback@example.com",
      role: "traveler",
      emailVerified: true,
      type: "individual",
      status: "active",
      gen: 1,
    });

    const sharedFindUnique = vi.fn().mockResolvedValue({
      id: accountId,
      email: "fallback@example.com",
      emailVerified: true,
      status: "active",
      type: "individual",
      role: "traveler",
      securityCredentials: { passwordChangedAt: null },
    });

    const app = createApp({
      prismaClient: { account: { findUnique: sharedFindUnique } } as unknown as PrismaClient,
    });

    const response = await request(app)
      .get("/api/v1/admin/destinations")
      .set("Authorization", `Bearer ${token}`);

    expect(response.status).toBe(403);
    expect(sharedFindUnique).toHaveBeenCalledTimes(1);
  });

  it("ignores X-Forwarded-For when trust proxy is false and honors it when trustProxy is enabled", async () => {
    const capturedIps: string[] = [];
    const spyRateLimiter = (req: any, _res: any, next: any) => {
      capturedIps.push(getClientIp(req));
      next();
    };

    const untrustedApp = createApp({ rateLimiter: spyRateLimiter });
    const untrustedRes = await request(untrustedApp)
      .post("/api/v1/auth/register")
      .set("X-Forwarded-For", "203.0.113.50")
      .send({});

    expect(untrustedRes.status).toBe(422);
    expect(capturedIps[0]).not.toBe("203.0.113.50");

    const trustedApp = createApp({ trustProxy: 1, rateLimiter: spyRateLimiter });
    const trustedRes = await request(trustedApp)
      .post("/api/v1/auth/register")
      .set("X-Forwarded-For", "203.0.113.50")
      .send({});

    expect(trustedRes.status).toBe(422);
    expect(capturedIps[1]).toBe("203.0.113.50");
  });

  it("routes /api/v1/auth/* and admin authenticate checks through authPrismaClient when provided", async () => {
    const accountId = "550e8400-e29b-41d4-a716-446655440012";
    const token = await signAccessToken({
      sub: accountId,
      email: "curator@example.com",
      role: "curator",
      emailVerified: true,
      type: "individual",
      status: "active",
      gen: 1,
    });

    const publicFindUnique = vi.fn();
    const authFindUnique = vi.fn().mockResolvedValue({
      id: accountId,
      email: "curator@example.com",
      emailVerified: true,
      status: "active",
      type: "individual",
      role: "curator",
      createdAt: new Date("2026-11-18T12:00:00.000Z"),
      securityCredentials: { passwordChangedAt: null },
      touristProfile: null,
    });
    const adminFindUnique = vi.fn();
    const adminQueryRaw = vi
      .fn()
      .mockResolvedValueOnce([{ count: BigInt(0) }])
      .mockResolvedValueOnce([]);

    const app = createApp({
      prismaClient: { account: { findUnique: publicFindUnique } } as unknown as PrismaClient,
      authPrismaClient: { account: { findUnique: authFindUnique } } as unknown as PrismaClient,
      adminPrismaClient: {
        account: { findUnique: adminFindUnique },
        $queryRaw: adminQueryRaw,
      } as unknown as PrismaClient,
    });

    const authMeRes = await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${token}`);
    expect(authMeRes.status).toBe(200);
    expect(authFindUnique).toHaveBeenCalledTimes(2);
    expect(publicFindUnique).not.toHaveBeenCalled();

    const adminListRes = await request(app)
      .get("/api/v1/admin/destinations")
      .set("Authorization", `Bearer ${token}`);
    expect(adminListRes.status).toBe(200);
    expect(authFindUnique).toHaveBeenCalledTimes(3);
    expect(adminFindUnique).not.toHaveBeenCalled();
    expect(adminQueryRaw).toHaveBeenCalledTimes(2);
  });
});
