/**
 * My Travelroad — Multi-Role PostgreSQL Identity & Least-Privilege Regression Suite (TASK 02-B2-B)
 *
 * Proves against live PostgreSQL 16 + PostGIS + Redis (DB 15) that:
 * 1. Direct server-side identities for app_user_login, auth_service_login, and admin_service_login
 *    match exact non-superuser roles (rolsuper = false).
 * 2. Express routes and services dispatch queries through their exact dedicated runtime client,
 *    never through the bootstrap client (TEST_DATABASE_URL) or DATABASE_URL fallback.
 * 3. Cross-role operations, missing client injection, credential lookups via non-auth clients,
 *    audit tampering, and schema DDL / role admin attempts fail with PostgreSQL 42501 denials.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import type Redis from "ioredis";
import { Prisma, PrismaClient } from "@prisma/client";
import { env } from "../../../src/config/env";
import {
  checkDatabaseHealth,
  checkPostgisHealth,
  prisma as defaultPublicSingleton,
} from "../../../src/lib/db";
import { DatabaseConfigurationError } from "../../../src/lib/runtime-clients";
import { bootstrap } from "../../../src/server/index";
import { createApp } from "../../../src/server/app";
import { createApiRouter } from "../../../src/server/routes";
import { createAuthRouter } from "../../../src/server/routes/auth.routes";
import { createHealthRouter } from "../../../src/server/routes/health.routes";
import { createDestinationRouter } from "../../../src/server/destinations/destination.routes";
import { createAdminDestinationRouter } from "../../../src/server/destinations/admin-destination.routes";
import { DestinationService } from "../../../src/server/destinations/destination.service";
import { createAuthenticateMiddleware } from "../../../src/server/middleware/authenticate";
import { errorHandler } from "../../../src/server/middleware/error-handler";
import { hasActiveAuditClient } from "../../../src/lib/db";
import {
  AuditWorkerExecutionDisabledError,
  AuditWorkerLedgerTransitionError,
  isAuditWorkerRunning,
  startAuditMaintenanceWorker,
  startTrackedAuditMaintenanceRun,
  stopAuditMaintenanceWorker,
} from "../../../src/workers/audit-maintenance";
import { loginRateLimiter, registrationRateLimiter } from "../../../src/server/middleware/rate-limiter";
import { RedisSessionStore } from "../../../src/server/redis/session.store";
import { signAccessToken } from "../../../src/server/auth/jwt";
import { authenticateLogin } from "../../../src/server/services/login.service";
import {
  AUDIT_TEST_ROLE_IDENTITY,
  assertNoBootstrapClientInAppOptions,
  CANONICAL_TEST_ROLE_IDENTITIES,
  cleanupNonAuditedTestAccounts,
  cleanupTestRedisData,
  createAuditMaintenanceTestClient,
  createIsolatedTestApp,
  createIsolatedTestRedisClient,
  createMultiRoleTestClients,
  createTrackedRoleClients,
  defaultRoleIdentityExecutor,
  disconnectMultiRoleTestClients,
  verifyClientPostgresIdentity,
  type MultiRoleTestClients,
  type TrackedRoleClients,
} from "../../helpers/multi-role-pg.helper";

async function expectPostgresPermissionDenied(
  operation: Promise<unknown>,
  label: string
): Promise<void> {
  let caught: unknown = null;
  try {
    await operation;
  } catch (err) {
    caught = err;
  }

  expect(caught, `Expected PostgreSQL 42501 denial for ${label}, but query succeeded`).not.toBeNull();
  const metaCode =
    typeof caught === "object" &&
    caught !== null &&
    "meta" in caught &&
    typeof (caught as { meta?: { code?: unknown } }).meta?.code === "string"
      ? (caught as { meta: { code: string } }).meta.code
      : "";
  const message = caught instanceof Error ? caught.message : String(caught);
  const isDenied =
    metaCode === "42501" ||
    /permission denied|insufficient_privilege|must be owner|42501/i.test(message);

  expect(
    isDenied,
    `Expected PostgreSQL SQLSTATE 42501 permission denial for ${label}, got: ${message}`
  ).toBe(true);
}

describe("Multi-Role PostgreSQL Identity & Least-Privilege Regression Suite (TASK 02-B2-B)", () => {
  let clients: MultiRoleTestClients;
  let auditClient: PrismaClient;
  let tracked: TrackedRoleClients;
  let realRedis: Redis;
  let sessionStore: RedisSessionStore;
  let app: ReturnType<typeof createApp>;

  const createdAccountIds = new Set<string>();
  const createdEmails = new Set<string>();
  const createdCategoryIds = new Set<string>();
  const createdDestinationIds = new Set<string>();
  const createdFamilyIds = new Set<string>();

  let contributor: { id: string; email: string; token: string };
  let curator: { id: string; email: string; token: string };
  let superAdmin: { id: string; email: string; token: string };
  let primaryCategory: { id: string; slug: string };
  let restrictedSlug: string;
  let restrictedDestId: string;

  beforeAll(async () => {
    clients = await createMultiRoleTestClients();
    const auditSetup = await createAuditMaintenanceTestClient();
    auditClient = auditSetup.audit;
    const redisSetup = await createIsolatedTestRedisClient();
    realRedis = redisSetup.redis;
    sessionStore = new RedisSessionStore(realRedis);

    tracked = createTrackedRoleClients(clients);
    app = createIsolatedTestApp(tracked, {
      sessionStore,
      corsOrigins: ["http://localhost:3000"],
    });

    async function seedTestActor(role: "contributor" | "curator" | "super_admin") {
      const id = crypto.randomUUID();
      const email = `b2b-${role}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}@example.com`;
      await clients.bootstrap.account.create({
        data: {
          id,
          email,
          role,
          type: "individual",
          status: "active",
          emailVerified: true,
        },
      });
      createdAccountIds.add(id);
      createdEmails.add(email);

      const token = await signAccessToken({
        sub: id,
        email,
        role,
        type: "individual",
        status: "active",
        emailVerified: true,
        gen: 1,
      });
      return { id, email, token };
    }

    contributor = await seedTestActor("contributor");
    curator = await seedTestActor("curator");
    superAdmin = await seedTestActor("super_admin");

    const catId = crypto.randomUUID();
    const catSlug = `b2b-cat-${Date.now()}`;
    await clients.bootstrap.destinationCategory.create({
      data: {
        id: catId,
        slug: catSlug,
        name: "B2B Audit Category",
        shortLabel: "B2BAudit",
        description: "Multi-role PG verification fixture category",
        iconKey: "shield",
        status: "active",
        displayOrder: 99,
      },
    });
    createdCategoryIds.add(catId);
    primaryCategory = { id: catId, slug: catSlug };

    // Seed a published restricted destination using bootstrap fixture client
    restrictedDestId = crypto.randomUUID();
    restrictedSlug = `b2b-restricted-${Date.now()}`;
    await clients.bootstrap.destination.create({
      data: {
        id: restrictedDestId,
        slug: restrictedSlug,
        title: "B2B Protected Reserve",
        shortDescription: "Restricted fixture for multi-role verification",
        fullDescription: "Full fixture description for multi-role public view privacy check.",
        primaryCategoryId: primaryCategory.id,
        publicationStatus: "published",
        publishedAt: new Date(),
      },
    });
    createdDestinationIds.add(restrictedDestId);

    await clients.bootstrap.$executeRaw`
      INSERT INTO destination_locations (
        destination_id,
        coordinates,
        is_restricted,
        restriction_reason,
        public_approximate_centroid,
        public_approximate_display_name,
        formatted_address,
        locality,
        taluk_or_subdivision,
        district,
        state_or_province,
        country_code,
        postal_code,
        nearest_transit_hub
      ) VALUES (
        ${restrictedDestId}::uuid,
        ST_SetSRID(ST_MakePoint(76.25, 11.29), 4326)::geography,
        true,
        'wildlife_protection',
        ST_SetSRID(ST_MakePoint(76.20, 11.25), 4326)::geography,
        'Protected Nilambur Buffer',
        'Secret Hamlet Lane 9',
        'Secret Hamlet',
        'Nilambur',
        'Malappuram',
        'Kerala',
        'IN',
        '679329',
        '{"name":"Hidden Forest Station","distanceKm":4.2}'::jsonb
      )
    `;
  });

  beforeEach(() => {
    loginRateLimiter.reset();
    registrationRateLimiter.reset();
  });

  afterAll(async () => {
    try {
      if (clients?.bootstrap) {
        const destIds = Array.from(createdDestinationIds);
        const catIds = Array.from(createdCategoryIds);

        if (destIds.length > 0) {
          await clients.bootstrap.destinationOpeningHour.deleteMany({
            where: { destinationId: { in: destIds } },
          });
          await clients.bootstrap.destinationMedia.deleteMany({
            where: { destinationId: { in: destIds } },
          });
          await clients.bootstrap.destinationSecondaryCategory.deleteMany({
            where: { destinationId: { in: destIds } },
          });
          await clients.bootstrap.destinationLocation.deleteMany({
            where: { destinationId: { in: destIds } },
          });
          await clients.bootstrap.destination.deleteMany({
            where: { id: { in: destIds } },
          });
        }

        if (catIds.length > 0) {
          await clients.bootstrap.destinationCategory.deleteMany({
            where: { id: { in: catIds } },
          });
        }

        await cleanupNonAuditedTestAccounts(clients.bootstrap, createdAccountIds, createdEmails);
      }

      if (realRedis) {
        await cleanupTestRedisData(realRedis, createdFamilyIds, createdAccountIds);
      }
    } finally {
      await disconnectMultiRoleTestClients(clients);
      if (auditClient) {
        await auditClient.$disconnect().catch(() => {});
      }
      if (realRedis) {
        await realRedis.quit().catch(() => realRedis.disconnect());
      }
    }
  });

  it("1. proves server-side PostgreSQL identities for app, auth, and admin clients with rolsuper=false", async () => {
    const appId = await verifyClientPostgresIdentity(
      clients.app,
      CANONICAL_TEST_ROLE_IDENTITIES.app,
      "testAppPrisma",
      defaultRoleIdentityExecutor,
      "app"
    );
    const authId = await verifyClientPostgresIdentity(
      clients.auth,
      CANONICAL_TEST_ROLE_IDENTITIES.auth,
      "testAuthPrisma",
      defaultRoleIdentityExecutor,
      "auth"
    );
    const adminId = await verifyClientPostgresIdentity(
      clients.admin,
      CANONICAL_TEST_ROLE_IDENTITIES.admin,
      "testAdminPrisma",
      defaultRoleIdentityExecutor,
      "admin"
    );

    expect(appId).toEqual({
      currentUser: "app_user_login",
      sessionUser: "app_user_login",
      rolsuper: false,
    });
    expect(authId).toEqual({
      currentUser: "auth_service_login",
      sessionUser: "auth_service_login",
      rolsuper: false,
    });
    expect(adminId).toEqual({
      currentUser: "admin_service_login",
      sessionUser: "admin_service_login",
      rolsuper: false,
    });

    // Assert bootstrap client is distinct and privileged only in test setup context
    const bootMeta = await clients.bootstrap.$queryRaw<
      Array<{ current_user: string; rolsuper: boolean }>
    >`SELECT current_user::text AS current_user, rolsuper FROM pg_roles WHERE rolname = current_user`;
    expect(bootMeta[0]?.current_user).not.toBe("app_user_login");
    expect(bootMeta[0]?.current_user).not.toBe("auth_service_login");
    expect(bootMeta[0]?.current_user).not.toBe("admin_service_login");
  });

  it("2. proves multi-pool readiness probes all 3 runtime roles and public destination discovery executes strictly through app_user_login", async () => {
    tracked.clear();

    const readyRes = await request(app).get("/health/ready").expect(200);
    expect(readyRes.body.data.database).toBe("connected");
    const v1ReadyRes = await request(app).get("/api/v1/health/ready").expect(200);
    expect(v1ReadyRes.body.data.database).toBe("connected");

    expect(tracked.getCalls("app").length).toBeGreaterThan(0);
    expect(tracked.getCalls("auth").length).toBeGreaterThan(0);
    expect(tracked.getCalls("admin").length).toBeGreaterThan(0);
    expect(tracked.getCalls("bootstrap")).toHaveLength(0);

    // Clear readiness probe counts before asserting public destination routes dispatch strictly via app_user_login
    tracked.clear();

    const listRes = await request(app).get("/api/v1/destinations").expect(200);
    expect(Array.isArray(listRes.body.data)).toBe(true);

    const detailRes = await request(app)
      .get(`/api/v1/destinations/${restrictedSlug}`)
      .expect(200);
    expect(detailRes.body.data.locationSummary.formattedAddress).not.toContain("Secret Hamlet Lane 9");

    const locRes = await request(app)
      .get(`/api/v1/destinations/${restrictedSlug}/location`)
      .expect(200);
    expect(locRes.body.data.isRestricted).toBe(true);
    expect(locRes.body.data.publicCoordinates).toEqual([76.2, 11.25]);
    expect(locRes.body.data.nearestTransitHub).toBeNull();

    const searchRes = await request(app)
      .get("/api/v1/destinations/search?near=76.20,11.25&radiusKm=10")
      .expect(200);
    expect(searchRes.body.data.some((d: { slug: string }) => d.slug === restrictedSlug)).toBe(true);

    expect(tracked.getCalls("app").length).toBeGreaterThan(0);
    expect(tracked.getCalls("auth")).toHaveLength(0);
    expect(tracked.getCalls("admin")).toHaveLength(0);
    expect(tracked.getCalls("bootstrap")).toHaveLength(0);
  });

  it("3. proves authentication routes (/register, /login, /me, /refresh) execute strictly through auth_service_login", async () => {
    const suffix = crypto.randomBytes(4).toString("hex");
    const email = `b2b-auth-flow-${suffix}@example.com`;
    const password = "StrongPassword123!";
    createdEmails.add(email);

    tracked.clear();
    const regRes = await request(app)
      .post("/api/v1/auth/register")
      .send({
        email,
        password,
        displayName: "B2B Auth Tracker",
        handle: `b2b_auth_${suffix}`,
      })
      .expect(201);
    const accountId = regRes.body.data.account.id as string;
    createdAccountIds.add(accountId);

    expect(tracked.getCalls("auth").length).toBeGreaterThan(0);
    expect(tracked.getCalls("app")).toHaveLength(0);
    expect(tracked.getCalls("admin")).toHaveLength(0);
    expect(tracked.getCalls("bootstrap")).toHaveLength(0);

    // Bootstrap client activates account out-of-band before login/refresh/me checks
    await clients.bootstrap.account.update({
      where: { id: accountId },
      data: { status: "active", emailVerified: true },
    });

    tracked.clear();
    const loginRes = await request(app)
      .post("/api/v1/auth/login")
      .send({ email, password })
      .expect(200);
    const accessToken = loginRes.body.data.accessToken as string;
    const setCookie = loginRes.headers["set-cookie"] as unknown as string[] | undefined;
    const refreshCookie = setCookie?.find((c) => c.startsWith("refreshToken="))?.split(";")[0];
    expect(refreshCookie).toBeTruthy();

    const rawRefreshValue = refreshCookie!.slice("refreshToken=".length);
    const parts = rawRefreshValue.split(".");
    if (parts.length >= 2) {
      createdFamilyIds.add(parts[0].replace(/^rt_/, ""));
    }

    await request(app)
      .get("/api/v1/auth/me")
      .set("Authorization", `Bearer ${accessToken}`)
      .expect(200);

    await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", refreshCookie!)
      .set("X-Requested-With", "XMLHttpRequest")
      .expect(200);

    expect(tracked.getCalls("auth").length).toBeGreaterThan(0);
    expect(tracked.getCalls("app")).toHaveLength(0);
    expect(tracked.getCalls("admin")).toHaveLength(0);
    expect(tracked.getCalls("bootstrap")).toHaveLength(0);
  });

  it("4. proves admin destination operations use auth_service_login for authentication and admin_service_login for privileged writes/audit", async () => {
    tracked.clear();
    const draftSlug = `b2b-admin-draft-${Date.now()}`;

    const createRes = await request(app)
      .post("/api/v1/admin/destinations")
      .set("Authorization", `Bearer ${contributor.token}`)
      .send({
        title: "B2B Admin Created Site",
        slug: draftSlug,
        shortDescription: "Created strictly via admin_service_login role.",
        fullDescription: "Detailed description proving admin_service_login persistence and audit logging.",
        primaryCategoryId: primaryCategory.id,
        location: {
          coordinates: [76.31, 11.31],
          formattedAddress: "Admin View Street 10, Nilambur",
          talukOrSubdivision: "Nilambur",
          district: "Malappuram",
        },
      })
      .expect(201);
    const destId = createRes.body.data.id as string;
    createdDestinationIds.add(destId);

    const detailRes = await request(app)
      .get(`/api/v1/admin/destinations/${destId}`)
      .set("Authorization", `Bearer ${curator.token}`)
      .expect(200);
    expect(detailRes.body.data.location.coordinates).toEqual([76.31, 11.31]);

    await request(app)
      .post(`/api/v1/admin/destinations/${destId}/publish`)
      .set("Authorization", `Bearer ${superAdmin.token}`)
      .expect(200);

    expect(tracked.getCalls("auth").length).toBeGreaterThan(0);
    expect(tracked.getCalls("admin").length).toBeGreaterThan(0);
    expect(tracked.getCalls("app")).toHaveLength(0);
    expect(tracked.getCalls("bootstrap")).toHaveLength(0);
  });

  it("5. proves missing role clients, client reuse, and default-singleton substitution fail closed synchronously at wiring time", async () => {
    // Harness guard refuses injecting bootstrap client
    expect(() =>
      assertNoBootstrapClientInAppOptions(clients, {
        prismaClient: clients.bootstrap,
        authPrismaClient: clients.auth,
        adminPrismaClient: clients.admin,
      })
    ).toThrow(/Bootstrap fixture client.*must NEVER be injected/i);

    // Production app/router factories reject missing role clients instead of falling back onto app_user_login
    expect(() =>
      createApp({
        prismaClient: tracked.app,
        sessionStore,
      } as any)
    ).toThrow(DatabaseConfigurationError);

    expect(() =>
      createApiRouter({
        prismaClient: tracked.app,
        authPrismaClient: tracked.auth,
      } as any)
    ).toThrow(/adminPrismaClient/);

    expect(() =>
      createAuthRouter({
        prismaClient: tracked.app,
      } as any)
    ).toThrow(/cannot substitute 'prismaClient'/);

    expect(() => createDestinationRouter({} as any)).toThrow(/prismaClient/);
    expect(() => createHealthRouter({} as any)).toThrow(/prismaClient/);
    expect(() =>
      createHealthRouter({
        prismaClient: tracked.app,
        authPrismaClient: tracked.auth,
      } as any)
    ).toThrow(/adminPrismaClient/);
    expect(() =>
      createHealthRouter({
        prismaClient: defaultPublicSingleton,
        authPrismaClient: tracked.auth,
        adminPrismaClient: tracked.admin,
      })
    ).toThrow(/Default public Prisma singleton/);

    // Reject client reuse across privilege boundaries
    expect(() =>
      createApp({
        prismaClient: clients.app,
        authPrismaClient: clients.app,
        adminPrismaClient: clients.admin,
        sessionStore,
      })
    ).toThrow(/distinct PrismaClient instances/);

    // Reject manual default public singleton substitution into auth/admin boundaries
    expect(() => createAuthenticateMiddleware(defaultPublicSingleton)).toThrow(
      /Default public Prisma singleton/
    );
  });

  it("6. proves app_user_login cannot perform admin destination writes or read raw destination_locations", async () => {
    const miswiredAdminApp = express();
    miswiredAdminApp.use(express.json());
    miswiredAdminApp.use(
      "/api/v1/admin/destinations",
      createAdminDestinationRouter({
        adminPrismaClient: clients.app,
        authPrismaClient: clients.auth,
      })
    );
    miswiredAdminApp.use(errorHandler);

    const writeRes = await request(miswiredAdminApp)
      .post("/api/v1/admin/destinations")
      .set("Authorization", `Bearer ${contributor.token}`)
      .send({
        title: "Forbidden App User Write",
        slug: `b2b-forbidden-app-${Date.now()}`,
        shortDescription: "Must fail at PostgreSQL privilege check.",
        fullDescription: "Must be rejected by PostgreSQL 42501 when executed as app_user_login.",
        primaryCategoryId: primaryCategory.id,
        location: {
          coordinates: [76.22, 11.22],
          formattedAddress: "Denied Lane",
          talukOrSubdivision: "Nilambur",
          district: "Malappuram",
        },
      });
    expect(writeRes.status).toBe(500);

    await expectPostgresPermissionDenied(
      clients.app.$queryRaw`SELECT 1 FROM public.destination_locations LIMIT 1`,
      "app_user_login SELECT destination_locations"
    );
    await expectPostgresPermissionDenied(
      clients.app.$queryRaw`SELECT 1 FROM public.accounts LIMIT 1`,
      "app_user_login SELECT accounts"
    );
    await expectPostgresPermissionDenied(
      clients.app.$queryRaw`SELECT 1 FROM public.audit_logs LIMIT 1`,
      "app_user_login SELECT audit_logs"
    );
  });

  it("7. proves auth_service_login cannot perform administrative destination operations or role escalation", async () => {
    const authDestService = new DestinationService(clients.auth);

    await expectPostgresPermissionDenied(
      authDestService.createDestinationDraft(
        {
          accountId: contributor.id as any,
          email: contributor.email,
          role: "contributor",
          accountType: "individual",
          accountStatus: "active",
          emailVerified: true,
        },
        {
          title: "Auth Service Unauthorized Draft",
          slug: `b2b-auth-denied-${Date.now()}`,
          shortDescription: "Must fail under auth_service_login.",
          fullDescription: "Must fail under auth_service_login with 42501.",
          primaryCategoryId: primaryCategory.id,
          location: {
            coordinates: [76.1, 11.1],
            formattedAddress: "Denied Auth Street",
            talukOrSubdivision: "Nilambur",
            district: "Malappuram",
          },
        }
      ),
      "auth_service_login DestinationService.createDestinationDraft"
    );

    await expectPostgresPermissionDenied(
      authDestService.getAdminDestinationById(
        {
          accountId: curator.id as any,
          email: curator.email,
          role: "curator",
          accountType: "individual",
          accountStatus: "active",
          emailVerified: true,
        },
        restrictedDestId
      ),
      "auth_service_login DestinationService.getAdminDestinationById"
    );

    await expectPostgresPermissionDenied(
      clients.auth.$queryRaw`SELECT 1 FROM public.destination_locations LIMIT 1`,
      "auth_service_login SELECT destination_locations"
    );
    await expectPostgresPermissionDenied(
      clients.auth.$executeRaw`UPDATE public.accounts SET role = 'super_admin' WHERE id = ${contributor.id}::uuid`,
      "auth_service_login UPDATE accounts.role"
    );
  });

  it("8. proves createAdminDestinationRouter fails closed without explicit authPrismaClient and admin_service_login hits PG 42501 on auth/audit tampering", async () => {
    // Closed F-02 at router wiring time: admin router cannot omit authPrismaClient or substitute prismaClient
    expect(() =>
      createAdminDestinationRouter({
        adminPrismaClient: clients.admin,
      } as any)
    ).toThrow(/authPrismaClient/);

    expect(() =>
      createAdminDestinationRouter({
        prismaClient: clients.admin,
        authPrismaClient: clients.auth,
      } as any)
    ).toThrow(/cannot substitute 'prismaClient'/);

    expect(() =>
      createAdminDestinationRouter({
        adminPrismaClient: clients.admin,
        authPrismaClient: clients.admin,
      })
    ).toThrow(/distinct 'adminPrismaClient' and 'authPrismaClient'/);

    // Direct PostgreSQL least-privilege defense-in-depth remains enforced if admin client attempts credential or audit mutations
    await expectPostgresPermissionDenied(
      clients.admin.accountSecurityCredential.findFirst(),
      "admin_service_login SELECT account_security_credentials"
    );

    await expectPostgresPermissionDenied(
      authenticateLogin(
        { email: curator.email, password: "AnyPassword123!" },
        clients.admin
      ),
      "admin_service_login authenticateLogin"
    );

    await expectPostgresPermissionDenied(
      clients.admin.$executeRaw`UPDATE public.audit_logs SET action = 'TAMPERED' WHERE false`,
      "admin_service_login UPDATE audit_logs"
    );
    await expectPostgresPermissionDenied(
      clients.admin.$executeRaw`DELETE FROM public.audit_log_telemetry WHERE false`,
      "admin_service_login DELETE audit_log_telemetry"
    );
  });

  it("9. proves all three runtime identities cannot execute DDL or role administration", async () => {
    const runtimeTargets: Array<{ label: string; client: PrismaClient }> = [
      { label: "app_user_login", client: clients.app },
      { label: "auth_service_login", client: clients.auth },
      { label: "admin_service_login", client: clients.admin },
    ];

    for (const { label, client } of runtimeTargets) {
      await expectPostgresPermissionDenied(
        client.$executeRawUnsafe(`CREATE TABLE public._b2b_unauth_ddl_${label} (id INT)`),
        `${label} CREATE TABLE`
      );
      await expectPostgresPermissionDenied(
        client.$executeRawUnsafe(`ALTER TABLE public.destinations ADD COLUMN _b2b_${label} INT`),
        `${label} ALTER TABLE`
      );
      await expectPostgresPermissionDenied(
        client.$executeRawUnsafe(`CREATE ROLE _b2b_unauth_role_${label}`),
        `${label} CREATE ROLE`
      );
    }
  });

  it("10. proves bootstrap() validates live PG identities before accepting HTTP requests and rejects incomplete/superuser/migration_owner startup configs", async () => {
    const validBootEnv = {
      NODE_ENV: "test",
      PORT: "4000",
      JWT_SECRET: env.JWT_SECRET,
      CORS_ALLOWED_ORIGINS: "http://localhost:3000",
      DATABASE_URL: clients.config.app.url,
      DATABASE_AUTH_URL: clients.config.auth.url,
      DATABASE_ADMIN_URL: clients.config.admin.url,
    };

    // Missing auth URL rejects before opening HTTP port
    const { DATABASE_AUTH_URL: _omitAuth, ...missingAuthEnv } = validBootEnv;
    await expect(
      bootstrap({
        env: missingAuthEnv,
        sessionStore,
        port: 0,
        exitOnFailure: false,
        registerSignalHandlers: false,
      })
    ).rejects.toThrow(/DATABASE_AUTH_URL is required/);

    // Bootstrap superuser URL on runtime pool rejects cleanly without exposing secrets
    const bootstrapPassword = new URL(clients.config.bootstrap.url).password;
    let bootSuperErr = "";
    try {
      await bootstrap({
        env: {
          ...validBootEnv,
          DATABASE_AUTH_URL: clients.config.bootstrap.url,
        },
        sessionStore,
        port: 0,
        exitOnFailure: false,
        registerSignalHandlers: false,
      });
    } catch (e) {
      bootSuperErr = (e as Error).message;
    }
    expect(bootSuperErr).toMatch(/superuser role/);
    if (bootstrapPassword) {
      expect(bootSuperErr).not.toContain(decodeURIComponent(bootstrapPassword));
    }

    // migration_owner URL on runtime pool rejects cleanly when configured in CI
    if (process.env.TEST_MIGRATION_DATABASE_URL) {
      await expect(
        bootstrap({
          env: {
            ...validBootEnv,
            DATABASE_ADMIN_URL: process.env.TEST_MIGRATION_DATABASE_URL,
          },
          sessionStore,
          port: 0,
          exitOnFailure: false,
          registerSignalHandlers: false,
        })
      ).rejects.toThrow(/must not use migration_owner/);
    }

    // Valid multi-role startup verifies live non-superuser identities and serves public/auth/admin routes strictly
    const bootedRedisSetup = await createIsolatedTestRedisClient();
    const bootedSessionStore = new RedisSessionStore(bootedRedisSetup.redis);
    const booted = await bootstrap({
      env: validBootEnv,
      sessionStore: bootedSessionStore,
      port: 0,
      exitOnFailure: false,
      registerSignalHandlers: false,
    });

    try {
      expect(booted.runtimeClients.identities).toEqual({
        app: { currentUser: "app_user_login", sessionUser: "app_user_login", rolsuper: false },
        auth: {
          currentUser: "auth_service_login",
          sessionUser: "auth_service_login",
          rolsuper: false,
        },
        admin: {
          currentUser: "admin_service_login",
          sessionUser: "admin_service_login",
          rolsuper: false,
        },
      });

      const readyRes = await request(booted.server).get("/health/ready").expect(200);
      const readyJson = JSON.stringify(readyRes.body);
      expect(readyRes.body.data.status).toBe("ready");
      expect(readyJson).not.toContain("app_user_login");
      expect(readyJson).not.toContain("auth_service_login");
      expect(readyJson).not.toContain("admin_service_login");

      const pubRes = await request(booted.server)
        .get(`/api/v1/destinations/${restrictedSlug}/location`)
        .expect(200);
      expect(pubRes.body.data.isRestricted).toBe(true);
      expect(pubRes.body.data.publicCoordinates).toEqual([76.2, 11.25]);

      await request(booted.server)
        .get("/api/v1/auth/me")
        .set("Authorization", `Bearer ${curator.token}`)
        .expect(200);

      const adminRes = await request(booted.server)
        .get(`/api/v1/admin/destinations/${restrictedDestId}`)
        .set("Authorization", `Bearer ${curator.token}`)
        .expect(200);
      expect(adminRes.body.data.location.coordinates).toEqual([76.25, 11.29]);

      // Live explicit multi-role DB health helper check succeeds
      expect(await checkDatabaseHealth(booted.runtimeClients)).toBe(true);
      const postgisStatus = await checkPostgisHealth(booted.runtimeClients.appPrisma);
      expect(postgisStatus.available).toBe(true);
      expect(typeof postgisStatus.version).toBe("string");
    } finally {
      const closeRes = await booted.close();
      expect(closeRes.ok).toBe(true);
      expect(closeRes.exitCode).toBe(0);
      expect(closeRes.httpClosed).toBe(true);
      expect(closeRes.databaseClosed).toBe(true);
      expect(closeRes.redisClosed).toBe(true);
      await bootedRedisSetup.redis.quit().catch(() => bootedRedisSetup.redis.disconnect());
    }

    // Live bootstrapped server with isolated Redis DB 15 checks all 3 PG pools + Redis on both health endpoints
    // and proves booted.close() cleanly closes PG + injected Redis client with repeated close() idempotency
    const isolatedRedisSetup = await createIsolatedTestRedisClient();
    const isolatedSessionStore = new RedisSessionStore(isolatedRedisSetup.redis);
    const redisBooted = await bootstrap({
      env: validBootEnv,
      sessionStore: isolatedSessionStore,
      includeRedisReadinessProbe: true,
      port: 0,
      exitOnFailure: false,
      registerSignalHandlers: false,
    });
    try {
      for (const path of ["/health/ready", "/api/v1/health/ready"]) {
        const res = await request(redisBooted.server).get(path).expect(200);
        expect(res.body.data).toMatchObject({
          status: "ready",
          database: "connected",
          redis: "connected",
        });
      }
    } finally {
      const [close1, close2] = await Promise.all([
        redisBooted.close(),
        redisBooted.close(),
      ]);
      expect(close1).toEqual(close2);
      expect(close1).toMatchObject({
        ok: true,
        exitCode: 0,
        httpClosed: true,
        httpForced: false,
        databaseClosed: true,
        redisClosed: true,
        errors: [],
      });
      await isolatedRedisSetup.redis.quit().catch(() => isolatedRedisSetup.redis.disconnect());
    }

    // Degraded live PostgreSQL auth or admin pool must return 503 even when app_user_login is healthy
    const unreachableAuthClient = new PrismaClient({
      datasources: {
        db: { url: "postgresql://auth_service_login:unused@127.0.0.1:59998/no_fallback_test" },
      },
      log: ["error"],
    });
    const unreachableAdminClient = new PrismaClient({
      datasources: {
        db: { url: "postgresql://admin_service_login:unused@127.0.0.1:59997/no_fallback_test" },
      },
      log: ["error"],
    });
    try {
      const degradedAuthApp = createIsolatedTestApp(clients, {
        authPrismaClient: unreachableAuthClient,
        readinessTimeoutMs: 250,
      });
      const degradedAdminApp = createIsolatedTestApp(clients, {
        adminPrismaClient: unreachableAdminClient,
        readinessTimeoutMs: 250,
      });

      for (const degradedTargetApp of [degradedAuthApp, degradedAdminApp]) {
        for (const path of ["/health/ready", "/api/v1/health/ready"]) {
          const degradedRes = await request(degradedTargetApp).get(path).expect(503);
          expect(degradedRes.body.error.code).toBe("SERVICE_UNAVAILABLE");
          expect(degradedRes.body.error.message).toBe("Database readiness check failed");
          expect(JSON.stringify(degradedRes.body)).not.toContain("auth_service_login");
          expect(JSON.stringify(degradedRes.body)).not.toContain("admin_service_login");
        }
      }

      // Healthy live app continues returning 200 OK cleanly
      await request(app).get("/health/ready").expect(200);
      await request(app).get("/api/v1/health/ready").expect(200);
    } finally {
      await Promise.allSettled([
        unreachableAuthClient.$disconnect(),
        unreachableAdminClient.$disconnect(),
      ]);
    }
  });

  it("11. enforces hardened audit_logs revocation, narrowed telemetry updates, and append-only audit_maintenance_runs isolation under real audit_maintenance_login & runtime LOGIN identities (TASK 02-B3-C1)", async () => {
    const auditIdentity = await verifyClientPostgresIdentity(
      auditClient,
      AUDIT_TEST_ROLE_IDENTITY,
      "testAuditPrisma",
      defaultRoleIdentityExecutor,
      "audit"
    );
    expect(auditIdentity).toEqual({
      currentUser: "audit_maintenance_login",
      sessionUser: "audit_maintenance_login",
      rolsuper: false,
    });

    // 1. Existing application audit logging via admin_service_login remains fully functional
    const adminDestService = new DestinationService(clients.admin);
    const createdDraft = await adminDestService.createDestinationDraft(
      {
        accountId: curator.id as any,
        email: curator.email,
        role: "curator",
        accountType: "individual",
        accountStatus: "active",
        emailVerified: true,
      },
      {
        title: "C1 Audit Hardening Verification Place",
        slug: `c1-audit-verify-${Date.now()}`,
        shortDescription: "Verify application audit logging stays functional alongside worker hardening.",
        fullDescription:
          "Integration probe confirming admin_service_login writes audit_logs + audit_log_telemetry while audit_maintenance_login is isolated.",
        primaryCategoryId: primaryCategory.id,
        location: {
          coordinates: [76.24, 11.28],
          formattedAddress: "Canary Admin Lane 10",
          talukOrSubdivision: "Nilambur",
          district: "Malappuram",
        },
      },
      {
        ipAddress: "203.0.113.44",
        userAgent: "C1IntegrationTestAgent/1.0",
      }
    );
    createdDestinationIds.add(createdDraft.id);

    const writtenAuditRows = await clients.bootstrap.$queryRaw<
      Array<{ id: string; actor_account_id: string }>
    >`
      SELECT id::text AS id, actor_account_id::text AS actor_account_id
      FROM public.audit_logs
      WHERE entity_type = 'destination'
        AND entity_id = ${createdDraft.id}
      ORDER BY timestamp DESC
      LIMIT 1
    `;
    expect(writtenAuditRows).toHaveLength(1);
    const createdAuditLogId = writtenAuditRows[0].id;

    // 2. Mandatory negative 42501 tests on real audit_maintenance_login connection
    await expectPostgresPermissionDenied(
      auditClient.$executeRaw`
        INSERT INTO public.audit_logs (
          id, actor_account_id, actor_role, action, entity_type, entity_id
        ) VALUES (
          ${crypto.randomUUID()}::uuid,
          '00000000-0000-4000-8000-000000000001'::uuid,
          'super_admin',
          'C1_FORGED_ROOT_EVENT',
          'telemetry',
          'forged'
        )
      `,
      "audit_maintenance_login INSERT root super_admin into audit_logs"
    );

    await expectPostgresPermissionDenied(
      auditClient.$executeRaw`
        INSERT INTO public.audit_logs (
          id, actor_account_id, actor_role, action, entity_type, entity_id
        ) VALUES (
          ${crypto.randomUUID()}::uuid,
          ${superAdmin.id}::uuid,
          'super_admin',
          'destination.publish',
          'destination',
          ${createdDraft.id}
        )
      `,
      "audit_maintenance_login INSERT human super_admin into audit_logs"
    );

    await expectPostgresPermissionDenied(
      auditClient.$queryRaw`SELECT 1 FROM public.audit_logs LIMIT 1`,
      "audit_maintenance_login SELECT audit_logs"
    );
    await expectPostgresPermissionDenied(
      auditClient.$queryRaw`SELECT 1 FROM public.v_domain_audit_logs LIMIT 1`,
      "audit_maintenance_login SELECT v_domain_audit_logs"
    );
    await expectPostgresPermissionDenied(
      auditClient.$queryRaw`SELECT 1 FROM public.accounts LIMIT 1`,
      "audit_maintenance_login SELECT accounts"
    );

    // 3. Narrowed telemetry UPDATE boundaries: modifying retention_expires_at or audit_log_id must fail with 42501
    await expectPostgresPermissionDenied(
      auditClient.$executeRaw`
        UPDATE public.audit_log_telemetry
        SET retention_expires_at = CURRENT_TIMESTAMP + INTERVAL '365 days'
        WHERE audit_log_id = ${createdAuditLogId}::uuid
      `,
      "audit_maintenance_login UPDATE audit_log_telemetry.retention_expires_at"
    );
    await expectPostgresPermissionDenied(
      auditClient.$executeRaw`
        UPDATE public.audit_log_telemetry
        SET audit_log_id = ${crypto.randomUUID()}::uuid
        WHERE audit_log_id = ${createdAuditLogId}::uuid
      `,
      "audit_maintenance_login UPDATE audit_log_telemetry.audit_log_id"
    );

    // 4. Approved Stage 1 anonymization UPDATE succeeds; direct DELETE is denied (42501) and default purge fails closed
    const anonymizedCount = await auditClient.$executeRaw`
      UPDATE public.audit_log_telemetry
      SET is_anonymized = TRUE,
          actor_email = NULL,
          ip_address = NULL,
          user_agent = NULL,
          previous_state_snapshot = NULL,
          new_state_snapshot = NULL,
          context_notes = NULL,
          anonymized_at = CURRENT_TIMESTAMP
      WHERE audit_log_id = ${createdAuditLogId}::uuid
    `;
    expect(anonymizedCount).toBe(1);

    await expectPostgresPermissionDenied(
      auditClient.$executeRaw`
        DELETE FROM public.audit_log_telemetry
        WHERE audit_log_id = ${createdAuditLogId}::uuid
      `,
      "audit_maintenance_login direct DELETE audit_log_telemetry"
    );

    await expect(
      auditClient.$queryRaw`SELECT public.purge_eligible_audit_log_telemetry(100) AS purged`
    ).rejects.toThrow(/PURGE_POLICY_DISABLED|P0001/i);

    await expectPostgresPermissionDenied(
      auditClient.$queryRaw`SELECT 1 FROM public.audit_telemetry_purge_policy LIMIT 1`,
      "audit_maintenance_login SELECT audit_telemetry_purge_policy"
    );

    // Record bounded maintenance execution summary in append-only audit_maintenance_runs
    const startedAt = new Date(Date.now() - 1000);
    const createdRun = await auditClient.auditMaintenanceRun.create({
      data: {
        eventType: "audit.telemetry_anonymize_batch",
        executionStatus: "succeeded",
        workerInstanceId: "c1-pg-integration-worker",
        startedAt,
        completedAt: new Date(),
        batchesProcessed: 1,
        rowsScanned: 1,
        rowsAnonymized: 1,
        rowsPurged: 0,
        poisonRowsSkipped: 0,
        watermarkAuditLogId: createdAuditLogId,
        operationalMetadata: { mode: "integration_test", batchLimit: 500 },
      },
    });
    expect(createdRun.eventType).toBe("audit.telemetry_anonymize_batch");
    expect(createdRun.executionStatus).toBe("succeeded");

    const fetchedByAudit = await auditClient.auditMaintenanceRun.findUnique({
      where: { id: createdRun.id },
    });
    expect(fetchedByAudit?.id).toBe(createdRun.id);

    // Anonymized telemetry shell and immutable parent audit_logs entry both remain preserved
    const parentStillPresent = await clients.bootstrap.$queryRaw<Array<{ id: string }>>`
      SELECT id::text AS id FROM public.audit_logs WHERE id = ${createdAuditLogId}::uuid
    `;
    expect(parentStillPresent).toHaveLength(1);
    const telemetryStillPresent = await clients.bootstrap.$queryRaw<Array<{ audit_log_id: string }>>`
      SELECT audit_log_id::text AS audit_log_id
      FROM public.audit_log_telemetry
      WHERE audit_log_id = ${createdAuditLogId}::uuid
    `;
    expect(telemetryStillPresent).toHaveLength(1);

    // 5. Immutability & unauthorized runtime role boundaries on audit_maintenance_runs
    await expectPostgresPermissionDenied(
      auditClient.$executeRaw`
        UPDATE public.audit_maintenance_runs SET execution_status = 'failed' WHERE id = ${createdRun.id}::uuid
      `,
      "audit_maintenance_login UPDATE audit_maintenance_runs"
    );
    await expectPostgresPermissionDenied(
      auditClient.$executeRaw`
        DELETE FROM public.audit_maintenance_runs WHERE id = ${createdRun.id}::uuid
      `,
      "audit_maintenance_login DELETE audit_maintenance_runs"
    );

    // Bounded CHECK constraint rejects forged domain action on audit_maintenance_runs
    await expect(
      auditClient.auditMaintenanceRun.create({
        data: {
          eventType: "destination.publish",
          executionStatus: "succeeded",
          workerInstanceId: "c1-spoof-worker",
          startedAt,
        },
      })
    ).rejects.toThrow(/ck_audit_maint_runs_event_type|23514|check constraint/i);

    // admin_service_login can SELECT from audit_maintenance_runs, but cannot INSERT/UPDATE/DELETE
    const fetchedByAdmin = await clients.admin.auditMaintenanceRun.findUnique({
      where: { id: createdRun.id },
    });
    expect(fetchedByAdmin?.id).toBe(createdRun.id);

    await expectPostgresPermissionDenied(
      clients.admin.$executeRaw`
        INSERT INTO public.audit_maintenance_runs (
          event_type, execution_status, worker_instance_id, started_at
        ) VALUES (
          'audit.maintenance_heartbeat', 'succeeded', 'unauth-admin', CURRENT_TIMESTAMP
        )
      `,
      "admin_service_login INSERT audit_maintenance_runs"
    );
    await expectPostgresPermissionDenied(
      clients.admin.$executeRaw`
        UPDATE public.audit_maintenance_runs SET execution_status = 'failed' WHERE id = ${createdRun.id}::uuid
      `,
      "admin_service_login UPDATE audit_maintenance_runs"
    );

    // app_user_login and auth_service_login cannot access audit_maintenance_runs at all
    await expectPostgresPermissionDenied(
      clients.app.auditMaintenanceRun.findFirst(),
      "app_user_login SELECT audit_maintenance_runs"
    );
    await expectPostgresPermissionDenied(
      clients.auth.auditMaintenanceRun.findFirst(),
      "auth_service_login SELECT audit_maintenance_runs"
    );
  });

  it("12. enforces database-level telemetry purge eligibility & maintenance operational_metadata safety (TASK 02-B3-C1-R1)", async () => {
    expect(auditClient).toBeDefined();
    if (!auditClient) {
      throw new Error("Expected TEST_AUDIT_DATABASE_URL client to be initialized.");
    }

    // F1: Other runtime roles cannot invoke purge function or mutate purge policy
    await expectPostgresPermissionDenied(
      clients.app.$queryRaw`SELECT public.purge_eligible_audit_log_telemetry(10)`,
      "app_user_login EXECUTE purge_eligible_audit_log_telemetry"
    );
    await expectPostgresPermissionDenied(
      clients.auth.$queryRaw`SELECT public.purge_eligible_audit_log_telemetry(10)`,
      "auth_service_login EXECUTE purge_eligible_audit_log_telemetry"
    );
    await expectPostgresPermissionDenied(
      clients.admin.$queryRaw`SELECT public.purge_eligible_audit_log_telemetry(10)`,
      "admin_service_login EXECUTE purge_eligible_audit_log_telemetry"
    );
    await expectPostgresPermissionDenied(
      clients.admin.$executeRaw`UPDATE public.audit_telemetry_purge_policy SET purge_enabled = TRUE WHERE id = 1`,
      "admin_service_login UPDATE audit_telemetry_purge_policy"
    );
    await expectPostgresPermissionDenied(
      auditClient.$executeRaw`UPDATE public.audit_telemetry_purge_policy SET purge_enabled = TRUE WHERE id = 1`,
      "audit_maintenance_login UPDATE audit_telemetry_purge_policy"
    );

    // Invalid batch_limit arguments reject with 22023
    for (const invalidLimit of [0, -1, 1001]) {
      await expect(
        auditClient.$queryRaw`SELECT public.purge_eligible_audit_log_telemetry(${invalidLimit}::integer)`
      ).rejects.toThrow(/INVALID_BATCH_LIMIT|22023/i);
    }

    const c1NotAnon = crypto.randomUUID();
    const c2NullAnonAt = crypto.randomUUID();
    const c3InGrace = crypto.randomUUID();
    const c4PolicyUnexpired = crypto.randomUUID();
    const c5Eligible = crypto.randomUUID();
    const cohortIds = [c1NotAnon, c2NullAnonAt, c3InGrace, c4PolicyUnexpired, c5Eligible];

    try {
      for (const id of cohortIds) {
        await clients.bootstrap.$executeRaw`
          INSERT INTO public.audit_logs (
            id, actor_account_id, actor_role, action, entity_type, entity_id
          ) VALUES (
            ${id}::uuid,
            '00000000-0000-4000-8000-000000000001'::uuid,
            'super_admin',
            'C1R1_PURGE_COHORT_TEST',
            'telemetry',
            ${id}
          )
        `;
      }

      // 1. is_anonymized = FALSE
      await clients.bootstrap.$executeRaw`
        INSERT INTO public.audit_log_telemetry (audit_log_id, retention_expires_at, is_anonymized, anonymized_at)
        VALUES (${c1NotAnon}::uuid, CURRENT_TIMESTAMP - INTERVAL '40 days', FALSE, NULL)
      `;
      // 2. is_anonymized = TRUE but anonymized_at IS NULL
      await clients.bootstrap.$executeRaw`
        INSERT INTO public.audit_log_telemetry (audit_log_id, retention_expires_at, is_anonymized, anonymized_at)
        VALUES (${c2NullAnonAt}::uuid, CURRENT_TIMESTAMP - INTERVAL '40 days', TRUE, NULL)
      `;
      // 3. anonymized_at within 30-day test grace period
      await clients.bootstrap.$executeRaw`
        INSERT INTO public.audit_log_telemetry (audit_log_id, retention_expires_at, is_anonymized, anonymized_at)
        VALUES (${c3InGrace}::uuid, CURRENT_TIMESTAMP - INTERVAL '40 days', TRUE, CURRENT_TIMESTAMP - INTERVAL '5 days')
      `;
      // 4. retention policy does not permit purge (future retention_expires_at)
      await clients.bootstrap.$executeRaw`
        INSERT INTO public.audit_log_telemetry (audit_log_id, retention_expires_at, is_anonymized, anonymized_at)
        VALUES (${c4PolicyUnexpired}::uuid, CURRENT_TIMESTAMP + INTERVAL '10 days', TRUE, CURRENT_TIMESTAMP - INTERVAL '40 days')
      `;
      // 5. eligible: anonymized, non-null anonymized_at, retention expired, past 30-day test grace period
      await clients.bootstrap.$executeRaw`
        INSERT INTO public.audit_log_telemetry (audit_log_id, retention_expires_at, is_anonymized, anonymized_at)
        VALUES (${c5Eligible}::uuid, CURRENT_TIMESTAMP - INTERVAL '40 days', TRUE, CURRENT_TIMESTAMP - INTERVAL '40 days')
      `;

      // Default unconfigured policy remains fail-closed even with eligible cohort row seeded
      await expect(
        auditClient.$queryRaw`SELECT public.purge_eligible_audit_log_telemetry(100) AS purged`
      ).rejects.toThrow(/PURGE_POLICY_DISABLED|P0001/i);

      // Enable isolated test purge policy cleanly inside try/finally
      await clients.bootstrap.$executeRaw`
        UPDATE public.audit_telemetry_purge_policy
        SET purge_enabled = TRUE, purge_grace_days = 30
        WHERE id = 1
      `;

      const purgeResult = await auditClient.$queryRaw<Array<{ purged: number }>>`
        SELECT public.purge_eligible_audit_log_telemetry(100) AS purged
      `;
      expect(purgeResult[0]?.purged).toBe(1);

      const remainingTelemetry = await clients.bootstrap.$queryRaw<Array<{ audit_log_id: string }>>`
        SELECT audit_log_id::text AS audit_log_id
        FROM public.audit_log_telemetry
        WHERE audit_log_id IN (
          ${c1NotAnon}::uuid,
          ${c2NullAnonAt}::uuid,
          ${c3InGrace}::uuid,
          ${c4PolicyUnexpired}::uuid,
          ${c5Eligible}::uuid
        )
      `;
      const remainingSet = new Set(remainingTelemetry.map((row) => row.audit_log_id));
      expect(remainingSet.has(c1NotAnon)).toBe(true);
      expect(remainingSet.has(c2NullAnonAt)).toBe(true);
      expect(remainingSet.has(c3InGrace)).toBe(true);
      expect(remainingSet.has(c4PolicyUnexpired)).toBe(true);
      expect(remainingSet.has(c5Eligible)).toBe(false);

      // Parent audit_logs rows must remain completely intact and immutable
      const parentLogs = await clients.bootstrap.$queryRaw<Array<{ id: string }>>`
        SELECT id::text AS id
        FROM public.audit_logs
        WHERE id IN (
          ${c1NotAnon}::uuid,
          ${c2NullAnonAt}::uuid,
          ${c3InGrace}::uuid,
          ${c4PolicyUnexpired}::uuid,
          ${c5Eligible}::uuid
        )
      `;
      expect(parentLogs).toHaveLength(5);

      // Second invocation finds zero eligible rows and leaves all 4 ineligible cohorts untouched
      const secondPurge = await auditClient.$queryRaw<Array<{ purged: number }>>`
        SELECT public.purge_eligible_audit_log_telemetry(100) AS purged
      `;
      expect(secondPurge[0]?.purged).toBe(0);
    } finally {
      await clients.bootstrap.$executeRaw`
        UPDATE public.audit_telemetry_purge_policy
        SET purge_enabled = FALSE, purge_grace_days = NULL
        WHERE id = 1
      `;
      await clients.bootstrap.$executeRaw`
        DELETE FROM public.audit_log_telemetry
        WHERE audit_log_id IN (
          ${c1NotAnon}::uuid,
          ${c2NullAnonAt}::uuid,
          ${c3InGrace}::uuid,
          ${c4PolicyUnexpired}::uuid,
          ${c5Eligible}::uuid
        )
      `;
    }

    // F2: Valid operational metadata (full allowlist + empty {}) succeeds
    const startedAt = new Date(Date.now() - 1000);
    const validMeta = {
      mode: "once",
      phase: "purge",
      lockBackend: "redis_and_pg_xact",
      sqlState: "40P01",
      batchLimit: 500,
      batchIndex: 2,
      durationMs: 42,
      exitCode: 0,
      attemptCount: 1,
      skippedLocked: false,
      dryRun: false,
      lockAcquired: true,
    };
    const runWithFullMeta = await auditClient.auditMaintenanceRun.create({
      data: {
        eventType: "audit.telemetry_purge_batch",
        executionStatus: "succeeded",
        workerInstanceId: "c1r1-meta-valid-worker",
        startedAt,
        completedAt: new Date(),
        batchesProcessed: 1,
        rowsScanned: 1,
        rowsAnonymized: 0,
        rowsPurged: 1,
        poisonRowsSkipped: 0,
        operationalMetadata: validMeta,
      },
    });
    expect(runWithFullMeta.operationalMetadata).toEqual(validMeta);

    const runWithEmptyMeta = await auditClient.auditMaintenanceRun.create({
      data: {
        eventType: "audit.maintenance_heartbeat",
        executionStatus: "succeeded",
        workerInstanceId: "c1r1-meta-empty-worker",
        startedAt,
        operationalMetadata: {},
      },
    });
    expect(runWithEmptyMeta.operationalMetadata).toEqual({});

    // F2: Negative operational_metadata matrix must fail loudly (23514) without silent stripping
    const rejectedPayloads: unknown[] = [
      { mode: { password: "SecretPassword123" } },
      { details: { api_key: "sk_live_secret_123" } },
      { api_key: "sk_live_123" },
      { "Api-Key": "sk_live_123" },
      { client_secret: "secret_xyz" },
      { "Client-Secret": "secret_xyz" },
      { access_token: "tok_abc" },
      { "Access-Token": "tok_abc" },
      { refresh_token: "ref_abc" },
      { passwordHash: "hash_val" },
      { database_url: "postgres://user:pw@host:5432/db" },
      { REDIS_URL: "rediss://:pw@redis:6380" },
      { "Set-Cookie": "sid=secret" },
      { actor_email: "admin@mytravelroad.local" },
      { ip_address: "192.0.2.50" },
      { Batch_Limit: 500 },
      { mode: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig" },
      { sqlState: "postgres://u:p@h/d" },
      { mode: "admin@mytravelroad.local" },
      { phase: "192.0.2.50" },
      { batchLimit: "500" },
      { batchLimit: 1.5 },
      { durationMs: -1 },
      [],
      "raw-string",
      123,
    ];

    for (const payload of rejectedPayloads) {
      await expect(
        auditClient.$executeRaw`
          INSERT INTO public.audit_maintenance_runs (
            event_type, execution_status, worker_instance_id, started_at, operational_metadata
          ) VALUES (
            'audit.maintenance_cycle',
            'succeeded',
            'c1r1-meta-reject-worker',
            CURRENT_TIMESTAMP,
            ${JSON.stringify(payload)}::jsonb
          )
        `
      ).rejects.toThrow(/ck_audit_maint_runs_metadata_safe|ck_audit_maint_runs_metadata_object_bounded|23514|check constraint/i);
    }

    // Explicit JSON null and > 8192 byte payloads must reject cleanly
    await expect(
      auditClient.$executeRaw`
        INSERT INTO public.audit_maintenance_runs (
          event_type, execution_status, worker_instance_id, started_at, operational_metadata
        ) VALUES (
          'audit.maintenance_cycle', 'succeeded', 'c1r1-meta-null-worker', CURRENT_TIMESTAMP, 'null'::jsonb
        )
      `
    ).rejects.toThrow(/ck_audit_maint_runs_metadata_safe|ck_audit_maint_runs_metadata_object_bounded|23514|check constraint/i);

    await expect(
      auditClient.$executeRaw`
        INSERT INTO public.audit_maintenance_runs (
          event_type, execution_status, worker_instance_id, started_at, operational_metadata
        ) VALUES (
          'audit.maintenance_cycle',
          'succeeded',
          'c1r1-meta-oversized-worker',
          CURRENT_TIMESTAMP,
          jsonb_build_object('oversizedNote', repeat('X', 9000))
        )
      `
    ).rejects.toThrow(/ck_audit_maint_runs_metadata_safe|ck_audit_maint_runs_metadata_object_bounded|23514|check constraint/i);
  });

  it("13. verifies retention partial index pg_index validity/readiness, planner usability, and provenance-guarded dry-run cohorts (TASK 02-B3-C2 & R1)", async () => {
    expect(auditClient).toBeDefined();
    if (!auditClient) {
      throw new Error("Expected TEST_AUDIT_DATABASE_URL client to be initialized.");
    }

    // 1. Inspect PostgreSQL system catalogs for exact structural equivalence, validity, & readiness
    const catalogIndexes = await clients.bootstrap.$queryRaw<
      Array<{
        indexname: string;
        schema_name: string;
        table_name: string;
        amname: string;
        indisvalid: boolean;
        indisready: boolean;
        indislive: boolean;
        indisunique: boolean;
        has_exprs: boolean;
        indnatts: number;
        indnkeyatts: number;
        key_cols: string[];
        key_asc_flags: boolean[];
        key_nulls_first_flags: boolean[];
        pred_expr: string | null;
      }>
    >`
      SELECT
        ic.relname::text AS indexname,
        ns.nspname::text AS schema_name,
        tbl.relname::text AS table_name,
        am.amname::text AS amname,
        idx.indisvalid,
        idx.indisready,
        idx.indislive,
        idx.indisunique,
        (idx.indexprs IS NOT NULL) AS has_exprs,
        idx.indnatts::integer AS indnatts,
        idx.indnkeyatts::integer AS indnkeyatts,
        ARRAY(
          SELECT a.attname::text
          FROM unnest(idx.indkey) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_catalog.pg_attribute a
            ON a.attrelid = idx.indrelid
           AND a.attnum = k.attnum
           AND NOT a.attisdropped
          WHERE k.ord <= idx.indnkeyatts
          ORDER BY k.ord ASC
        ) AS key_cols,
        ARRAY(
          SELECT pg_catalog.pg_index_column_has_property(idx.indexrelid, k.ord::integer, 'asc')
          FROM unnest(idx.indkey) WITH ORDINALITY AS k(attnum, ord)
          WHERE k.ord <= idx.indnkeyatts
          ORDER BY k.ord ASC
        ) AS key_asc_flags,
        ARRAY(
          SELECT pg_catalog.pg_index_column_has_property(idx.indexrelid, k.ord::integer, 'nulls_first')
          FROM unnest(idx.indkey) WITH ORDINALITY AS k(attnum, ord)
          WHERE k.ord <= idx.indnkeyatts
          ORDER BY k.ord ASC
        ) AS key_nulls_first_flags,
        pg_catalog.pg_get_expr(idx.indpred, idx.indrelid)::text AS pred_expr
      FROM pg_catalog.pg_index idx
      JOIN pg_catalog.pg_class ic ON ic.oid = idx.indexrelid
      JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
      JOIN pg_catalog.pg_am am ON am.oid = ic.relam
      JOIN pg_catalog.pg_class tbl ON tbl.oid = idx.indrelid
      JOIN pg_catalog.pg_namespace tblns ON tblns.oid = tbl.relnamespace
      WHERE ns.nspname = 'public'
        AND tblns.nspname = 'public'
        AND tbl.relname = 'audit_log_telemetry'
        AND ic.relkind = 'i'
      ORDER BY ic.relname ASC
    `;
    const indexByName = new Map(catalogIndexes.map((idx) => [idx.indexname, idx]));

    expect(indexByName.has("idx_telemetry_expiry")).toBe(false);

    expect(indexByName.get("idx_telemetry_expiry_batch")).toEqual({
      indexname: "idx_telemetry_expiry_batch",
      schema_name: "public",
      table_name: "audit_log_telemetry",
      amname: "btree",
      indisvalid: true,
      indisready: true,
      indislive: true,
      indisunique: false,
      has_exprs: false,
      indnatts: 2,
      indnkeyatts: 2,
      key_cols: ["retention_expires_at", "audit_log_id"],
      key_asc_flags: [true, true],
      key_nulls_first_flags: [false, false],
      pred_expr: "(is_anonymized = false)",
    });

    expect(indexByName.get("idx_telemetry_anonymized_purge")).toEqual({
      indexname: "idx_telemetry_anonymized_purge",
      schema_name: "public",
      table_name: "audit_log_telemetry",
      amname: "btree",
      indisvalid: true,
      indisready: true,
      indislive: true,
      indisunique: false,
      has_exprs: false,
      indnatts: 2,
      indnkeyatts: 2,
      key_cols: ["anonymized_at", "audit_log_id"],
      key_asc_flags: [true, true],
      key_nulls_first_flags: [false, false],
      pred_expr: "((is_anonymized = true) AND (anonymized_at IS NOT NULL))",
    });

    expect(indexByName.get("idx_telemetry_actor_email")).toEqual({
      indexname: "idx_telemetry_actor_email",
      schema_name: "public",
      table_name: "audit_log_telemetry",
      amname: "btree",
      indisvalid: true,
      indisready: true,
      indislive: true,
      indisunique: false,
      has_exprs: false,
      indnatts: 1,
      indnkeyatts: 1,
      key_cols: ["actor_email"],
      key_asc_flags: [true],
      key_nulls_first_flags: [false],
      pred_expr: "(actor_email IS NOT NULL)",
    });

    // Confirm purge policy remains fail-closed
    const policyRows = await clients.bootstrap.$queryRaw<
      Array<{ purge_enabled: boolean; purge_grace_days: number | null }>
    >`
      SELECT purge_enabled, purge_grace_days
      FROM public.audit_telemetry_purge_policy
      WHERE id = 1
    `;
    expect(policyRows).toEqual([{ purge_enabled: false, purge_grace_days: null }]);

    // 2. Verify PostgreSQL planner resolves both partial indexes for Stage 1 & Stage 2 batch queries
    const stage1PlanText = await auditClient.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
      const planRows = await tx.$queryRaw<Array<Record<string, unknown>>>`
        EXPLAIN (FORMAT TEXT)
        SELECT audit_log_id
        FROM public.audit_log_telemetry
        WHERE is_anonymized = FALSE
          AND retention_expires_at <= CURRENT_TIMESTAMP
        ORDER BY retention_expires_at ASC, audit_log_id ASC
        LIMIT 100
      `;
      return JSON.stringify(planRows);
    });
    expect(stage1PlanText).toContain("idx_telemetry_expiry_batch");

    const stage2PlanText = await clients.bootstrap.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
      const planRows = await tx.$queryRaw<Array<Record<string, unknown>>>`
        EXPLAIN (FORMAT TEXT)
        SELECT audit_log_id
        FROM public.audit_log_telemetry
        WHERE is_anonymized = TRUE
          AND anonymized_at IS NOT NULL
          AND anonymized_at <= CURRENT_TIMESTAMP - INTERVAL '30 days'
        ORDER BY anonymized_at ASC, audit_log_id ASC
        LIMIT 100
      `;
      return JSON.stringify(planRows);
    });
    expect(stage2PlanText).toContain("idx_telemetry_anonymized_purge");

    // 3. Provenance-guarded read-only dry-run stratification over 7 isolated cohorts (ZERO UPDATE/backfill)
    const confirmedLegacyId = crypto.randomUUID(); // 120d ago, +364d (before 30d cutoff)
    const preCutoffCustom180dId = crypto.randomUUID(); // 120d ago, +180d (ambiguous span -> unresolved)
    const postCutoffCustom365dId = crypto.randomUUID(); // 10d ago, +364d (post-cutoff intentional custom 365d!)
    const shortCustomId = crypto.randomUUID(); // 10d ago, +15d (< 90d preserved)
    const alreadyExpiredId = crypto.randomUUID(); // 100d ago, +85d (expired -15d)
    const alreadyAnonymizedId = crypto.randomUUID(); // 110d ago, is_anonymized = TRUE, anonymized -2d
    const anomalousNullAnonAtId = crypto.randomUUID(); // 100d ago, is_anonymized = TRUE, anonymized_at = NULL

    try {
      const insertParent = async (id: string, daysAgo: number) => {
        await clients.bootstrap.$executeRaw`
          INSERT INTO public.audit_logs (
            id, actor_account_id, actor_role, action, entity_type, entity_id, timestamp
          ) VALUES (
            ${id}::uuid,
            '00000000-0000-4000-8000-000000000001'::uuid,
            'super_admin',
            'C2R1_DRYRUN_COHORT',
            'telemetry',
            ${id},
            CURRENT_TIMESTAMP - (${daysAgo}::integer * INTERVAL '1 day')
          )
        `;
      };

      await insertParent(confirmedLegacyId, 120);
      await insertParent(preCutoffCustom180dId, 120);
      await insertParent(postCutoffCustom365dId, 10);
      await insertParent(shortCustomId, 10);
      await insertParent(alreadyExpiredId, 100);
      await insertParent(alreadyAnonymizedId, 110);
      await insertParent(anomalousNullAnonAtId, 100);

      await clients.bootstrap.$executeRaw`
        INSERT INTO public.audit_log_telemetry (
          audit_log_id, retention_expires_at, is_anonymized, anonymized_at
        ) VALUES
          (${confirmedLegacyId}::uuid, CURRENT_TIMESTAMP + INTERVAL '244 days', FALSE, NULL),
          (${preCutoffCustom180dId}::uuid, CURRENT_TIMESTAMP + INTERVAL '60 days', FALSE, NULL),
          (${postCutoffCustom365dId}::uuid, CURRENT_TIMESTAMP + INTERVAL '354 days', FALSE, NULL),
          (${shortCustomId}::uuid, CURRENT_TIMESTAMP + INTERVAL '5 days', FALSE, NULL),
          (${alreadyExpiredId}::uuid, CURRENT_TIMESTAMP - INTERVAL '15 days', FALSE, NULL),
          (${alreadyAnonymizedId}::uuid, CURRENT_TIMESTAMP - INTERVAL '25 days', TRUE, CURRENT_TIMESTAMP - INTERVAL '2 days'),
          (${anomalousNullAnonAtId}::uuid, CURRENT_TIMESTAMP - INTERVAL '15 days', TRUE, NULL)
      `;

      type DryRunReportRow = {
        total_rows: bigint;
        null_expiry_rows: bigint;
        already_anonymized_rows: bigint;
        already_expired_unanonymized_rows: bigint;
        already_shortened_or_default_preserved_rows: bigint;
        confirmed_legacy_365d_eligible_rows: bigint;
        post_cutoff_custom_retention_excluded_rows: bigint;
        unresolved_provenance_excluded_rows: bigint;
        anomalous_rows: bigint;
      };

      const runDryRunQuery = (cutoffExprSql: Prisma.Sql) =>
        clients.bootstrap.$queryRaw<Array<DryRunReportRow>>`
          WITH params AS (
            SELECT ${cutoffExprSql} AS legacy_writer_cutoff_at
          )
          SELECT
            COUNT(*) AS total_rows,
            COUNT(*) FILTER (WHERE alt.retention_expires_at IS NULL) AS null_expiry_rows,
            COUNT(*) FILTER (WHERE alt.is_anonymized = TRUE) AS already_anonymized_rows,
            COUNT(*) FILTER (
              WHERE alt.is_anonymized = FALSE
                AND alt.retention_expires_at <= CURRENT_TIMESTAMP
            ) AS already_expired_unanonymized_rows,
            COUNT(*) FILTER (
              WHERE alt.is_anonymized = FALSE
                AND alt.retention_expires_at IS NOT NULL
                AND al."timestamp" IS NOT NULL
                AND alt.retention_expires_at <= (al."timestamp" + INTERVAL '90 days')
            ) AS already_shortened_or_default_preserved_rows,
            COUNT(*) FILTER (
              WHERE p.legacy_writer_cutoff_at IS NOT NULL
                AND alt.is_anonymized = FALSE
                AND alt.retention_expires_at IS NOT NULL
                AND al."timestamp" IS NOT NULL
                AND al."timestamp" < p.legacy_writer_cutoff_at
                AND alt.retention_expires_at >= (al."timestamp" + INTERVAL '364 days')
                AND alt.retention_expires_at <= (al."timestamp" + INTERVAL '366 days')
                AND alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')
            ) AS confirmed_legacy_365d_eligible_rows,
            COUNT(*) FILTER (
              WHERE p.legacy_writer_cutoff_at IS NOT NULL
                AND alt.is_anonymized = FALSE
                AND alt.retention_expires_at IS NOT NULL
                AND al."timestamp" IS NOT NULL
                AND al."timestamp" >= p.legacy_writer_cutoff_at
                AND alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')
            ) AS post_cutoff_custom_retention_excluded_rows,
            COUNT(*) FILTER (
              WHERE alt.is_anonymized = FALSE
                AND alt.retention_expires_at IS NOT NULL
                AND al."timestamp" IS NOT NULL
                AND alt.retention_expires_at > (al."timestamp" + INTERVAL '90 days')
                AND (
                  p.legacy_writer_cutoff_at IS NULL
                  OR (
                    al."timestamp" < p.legacy_writer_cutoff_at
                    AND NOT (
                      alt.retention_expires_at >= (al."timestamp" + INTERVAL '364 days')
                      AND alt.retention_expires_at <= (al."timestamp" + INTERVAL '366 days')
                    )
                  )
                )
            ) AS unresolved_provenance_excluded_rows,
            COUNT(*) FILTER (
              WHERE (alt.is_anonymized = TRUE AND alt.anonymized_at IS NULL)
                 OR (alt.retention_expires_at < al."timestamp")
                 OR (alt.retention_expires_at > al."timestamp" + INTERVAL '366 days')
                 OR (al."timestamp" > CURRENT_TIMESTAMP + INTERVAL '5 minutes')
            ) AS anomalous_rows
          FROM public.audit_log_telemetry alt
          JOIN public.audit_logs al ON al.id = alt.audit_log_id
          CROSS JOIN params p
          WHERE alt.audit_log_id IN (
            ${confirmedLegacyId}::uuid,
            ${preCutoffCustom180dId}::uuid,
            ${postCutoffCustom365dId}::uuid,
            ${shortCustomId}::uuid,
            ${alreadyExpiredId}::uuid,
            ${alreadyAnonymizedId}::uuid,
            ${anomalousNullAnonAtId}::uuid
          )
        `;

      // Case A: Without external deployment cutoff (NULL), ZERO >90d rows may be classified legacy/eligible
      const noCutoffReport = (await runDryRunQuery(Prisma.sql`NULL::timestamptz`))[0];
      expect(Number(noCutoffReport.total_rows)).toBe(7);
      expect(Number(noCutoffReport.null_expiry_rows)).toBe(0);
      expect(Number(noCutoffReport.already_anonymized_rows)).toBe(2);
      expect(Number(noCutoffReport.already_expired_unanonymized_rows)).toBe(1);
      expect(Number(noCutoffReport.already_shortened_or_default_preserved_rows)).toBe(2);
      expect(Number(noCutoffReport.confirmed_legacy_365d_eligible_rows)).toBe(0);
      expect(Number(noCutoffReport.post_cutoff_custom_retention_excluded_rows)).toBe(0);
      expect(Number(noCutoffReport.unresolved_provenance_excluded_rows)).toBe(3);
      expect(Number(noCutoffReport.anomalous_rows)).toBe(1);

      // Case B: With verified external cutoff (30 days ago), ONLY confirmed pre-cutoff +365d row is eligible;
      // intentional post-cutoff 365d custom retention & pre-cutoff 180d ambiguous row remain strictly excluded.
      const withCutoffReport = (
        await runDryRunQuery(Prisma.sql`CURRENT_TIMESTAMP - INTERVAL '30 days'`)
      )[0];
      expect(Number(withCutoffReport.confirmed_legacy_365d_eligible_rows)).toBe(1);
      expect(Number(withCutoffReport.post_cutoff_custom_retention_excluded_rows)).toBe(1);
      expect(Number(withCutoffReport.unresolved_provenance_excluded_rows)).toBe(1);
      expect(Number(withCutoffReport.already_shortened_or_default_preserved_rows)).toBe(2);
      expect(Number(withCutoffReport.anomalous_rows)).toBe(1);
    } finally {
      await clients.bootstrap.$executeRaw`
        DELETE FROM public.audit_log_telemetry
        WHERE audit_log_id IN (
          ${confirmedLegacyId}::uuid,
          ${preCutoffCustom180dId}::uuid,
          ${postCutoffCustom365dId}::uuid,
          ${shortCustomId}::uuid,
          ${alreadyExpiredId}::uuid,
          ${alreadyAnonymizedId}::uuid,
          ${anomalousNullAnonAtId}::uuid
        )
      `;
    }
  });

  it("14. proves failed concurrent index build leaves an invalid index that IF NOT EXISTS skips yet 000009 pg_index verification rejects (TASK 02-B3-C2-R1)", async () => {
    const probeTable = "_r1_invalid_concurrent_idx_probe";
    const probeIndex = "idx_r1_invalid_probe";

    try {
      await clients.bootstrap.$executeRawUnsafe(
        `DROP TABLE IF EXISTS public.${probeTable}`
      );
      await clients.bootstrap.$executeRawUnsafe(
        `CREATE TABLE public.${probeTable} (id INTEGER NOT NULL)`
      );
      await clients.bootstrap.$executeRawUnsafe(
        `INSERT INTO public.${probeTable} (id) VALUES (1), (1)`
      );

      // A failed concurrent unique index build leaves an INVALID index registered in pg_class/pg_index
      await expect(
        clients.bootstrap.$executeRawUnsafe(
          `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ${probeIndex} ON public.${probeTable} (id)`
        )
      ).rejects.toThrow(/23505|could not create unique index|duplicate key/i);

      // Running CREATE INDEX IF NOT EXISTS again silently skips the invalid index without rebuilding it
      await clients.bootstrap.$executeRawUnsafe(
        `CREATE INDEX IF NOT EXISTS ${probeIndex} ON public.${probeTable} (id)`
      );

      const probeCatalog = await clients.bootstrap.$queryRaw<
        Array<{ indisvalid: boolean; indisready: boolean }>
      >`
        SELECT idx.indisvalid, idx.indisready
        FROM pg_catalog.pg_index idx
        JOIN pg_catalog.pg_class ic ON ic.oid = idx.indexrelid
        JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
        JOIN pg_catalog.pg_class tbl ON tbl.oid = idx.indrelid
        WHERE ns.nspname = 'public'
          AND tbl.relname = ${probeTable}
          AND ic.relname = ${probeIndex}
      `;
      expect(probeCatalog).toHaveLength(1);
      expect(probeCatalog[0].indisvalid).toBe(false);

      // The 000009 pg_index verification block rejects any index with indisvalid = false or indisready = false
      await expect(
        clients.bootstrap.$executeRawUnsafe(`
          DO $$
          DECLARE
            v_valid BOOLEAN;
            v_ready BOOLEAN;
          BEGIN
            SELECT idx.indisvalid, idx.indisready
            INTO v_valid, v_ready
            FROM pg_catalog.pg_index idx
            JOIN pg_catalog.pg_class ic ON ic.oid = idx.indexrelid
            JOIN pg_catalog.pg_namespace ns ON ns.oid = ic.relnamespace
            JOIN pg_catalog.pg_class tbl ON tbl.oid = idx.indrelid
            WHERE ns.nspname = 'public'
              AND tbl.relname = '${probeTable}'
              AND ic.relname = '${probeIndex}';

            IF NOT FOUND OR v_valid IS NOT TRUE OR v_ready IS NOT TRUE THEN
              RAISE EXCEPTION 'MIGRATION FAILED [Phase 9]: % invalid or unready (valid=%, ready=%)',
                '${probeIndex}', v_valid, v_ready;
            END IF;
          END;
          $$;
        `)
      ).rejects.toThrow(/MIGRATION FAILED \[Phase 9\]: .*invalid or unready/i);
    } finally {
      await clients.bootstrap.$executeRawUnsafe(
        `DROP TABLE IF EXISTS public.${probeTable}`
      );
    }
  });

  it("15. rejects malformed same-name telemetry indexes across predicates, columns, order, access method & table in isolated schema while accepting exact definitions (TASK 02-B3-C2-R2)", async () => {
    const repoRoot = path.resolve(__dirname, "../../..");
    const migrationPath = path.join(
      repoRoot,
      "prisma/migrations/20261206000009_phase9_telemetry_retention_indexes/migration.sql"
    );
    const catalogChecksPath = path.join(
      repoRoot,
      "tests/sql/partials/catalog_and_invariant_checks.sql"
    );

    const migrationSqlRaw = fs.readFileSync(migrationPath, "utf8");
    const catalogChecksRaw = fs.readFileSync(catalogChecksPath, "utf8");

    const extractTargetSql = (raw: string, beginMarker: string, endMarker: string, schema: string): string => {
      const start = raw.indexOf(beginMarker);
      const end = raw.indexOf(endMarker);
      if (start === -1 || end === -1 || end <= start) {
        throw new Error(`Missing SQL verifier markers ${beginMarker}..${endMarker}`);
      }
      const block = raw.slice(start + beginMarker.length, end).trim();
      expect(block).not.toMatch(/!~/);
      return block.replace(
        "v_target_schema CONSTANT TEXT := 'public';",
        `v_target_schema CONSTANT TEXT := '${schema}';`
      );
    };

    // Assert neither Phase 9 nor Test 3B relies on regex substring checks for index definitions
    expect(migrationSqlRaw).not.toMatch(/!~\*?.*WHERE|!~\*?.*retention_expires_at|!~\*?.*anonymized_at/);

    const probeSchema = "_r2_idx_probe";
    const phase9CheckSql = extractTargetSql(
      migrationSqlRaw,
      "-- BEGIN_PHASE9_INDEX_CATALOG_VERIFICATION",
      "-- END_PHASE9_INDEX_CATALOG_VERIFICATION",
      probeSchema
    );
    const test3bCheckSql = extractTargetSql(
      catalogChecksRaw,
      "-- BEGIN_TEST_3B_INDEX_CATALOG_VERIFICATION",
      "-- END_TEST_3B_INDEX_CATALOG_VERIFICATION",
      probeSchema
    );

    const createValidBatch = `CREATE INDEX idx_telemetry_expiry_batch ON ${probeSchema}.audit_log_telemetry (retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE`;
    const createValidPurge = `CREATE INDEX idx_telemetry_anonymized_purge ON ${probeSchema}.audit_log_telemetry (anonymized_at, audit_log_id) WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL`;
    const createValidEmail = `CREATE INDEX idx_telemetry_actor_email ON ${probeSchema}.audit_log_telemetry (actor_email) WHERE actor_email IS NOT NULL`;

    try {
      await clients.bootstrap.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${probeSchema} CASCADE`);
      await clients.bootstrap.$executeRawUnsafe(`CREATE SCHEMA ${probeSchema}`);
      await clients.bootstrap.$executeRawUnsafe(`
        CREATE TABLE ${probeSchema}.audit_log_telemetry (
          audit_log_id UUID PRIMARY KEY,
          actor_email VARCHAR(255) NULL,
          retention_expires_at TIMESTAMPTZ NOT NULL,
          is_anonymized BOOLEAN NOT NULL DEFAULT FALSE,
          anonymized_at TIMESTAMPTZ NULL
        )
      `);
      await clients.bootstrap.$executeRawUnsafe(`
        CREATE TABLE ${probeSchema}.audit_log_telemetry_other (
          audit_log_id UUID PRIMARY KEY,
          actor_email VARCHAR(255) NULL,
          retention_expires_at TIMESTAMPTZ NOT NULL,
          is_anonymized BOOLEAN NOT NULL DEFAULT FALSE,
          anonymized_at TIMESTAMPTZ NULL
        )
      `);

      await clients.bootstrap.$executeRawUnsafe(createValidBatch);
      await clients.bootstrap.$executeRawUnsafe(createValidPurge);
      await clients.bootstrap.$executeRawUnsafe(createValidEmail);

      // Baseline valid same-name indexes must pass both exact catalog verifiers
      await clients.bootstrap.$executeRawUnsafe(phase9CheckSql);
      await clients.bootstrap.$executeRawUnsafe(test3bCheckSql);

      const negativeCases: Array<{
        label: string;
        indexName: string;
        badCreateSql: string;
        restoreSql: string;
      }> = [
        {
          label: "additional restrictive predicate on idx_telemetry_expiry_batch",
          indexName: "idx_telemetry_expiry_batch",
          badCreateSql: `CREATE INDEX idx_telemetry_expiry_batch ON ${probeSchema}.audit_log_telemetry (retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE AND actor_email IS NULL`,
          restoreSql: createValidBatch,
        },
        {
          label: "incomplete predicate on idx_telemetry_anonymized_purge",
          indexName: "idx_telemetry_anonymized_purge",
          badCreateSql: `CREATE INDEX idx_telemetry_anonymized_purge ON ${probeSchema}.audit_log_telemetry (anonymized_at, audit_log_id) WHERE is_anonymized = TRUE`,
          restoreSql: createValidPurge,
        },
        {
          label: "additional restrictive predicate on idx_telemetry_actor_email",
          indexName: "idx_telemetry_actor_email",
          badCreateSql: `CREATE INDEX idx_telemetry_actor_email ON ${probeSchema}.audit_log_telemetry (actor_email) WHERE actor_email IS NOT NULL AND is_anonymized = FALSE`,
          restoreSql: createValidEmail,
        },
        {
          label: "unexpected additional key column on idx_telemetry_expiry_batch",
          indexName: "idx_telemetry_expiry_batch",
          badCreateSql: `CREATE INDEX idx_telemetry_expiry_batch ON ${probeSchema}.audit_log_telemetry (retention_expires_at, audit_log_id, actor_email) WHERE is_anonymized = FALSE`,
          restoreSql: createValidBatch,
        },
        {
          label: "unexpected INCLUDE non-key column on idx_telemetry_expiry_batch",
          indexName: "idx_telemetry_expiry_batch",
          badCreateSql: `CREATE INDEX idx_telemetry_expiry_batch ON ${probeSchema}.audit_log_telemetry (retention_expires_at, audit_log_id) INCLUDE (actor_email) WHERE is_anonymized = FALSE`,
          restoreSql: createValidBatch,
        },
        {
          label: "incorrect key-column order on idx_telemetry_expiry_batch",
          indexName: "idx_telemetry_expiry_batch",
          badCreateSql: `CREATE INDEX idx_telemetry_expiry_batch ON ${probeSchema}.audit_log_telemetry (audit_log_id, retention_expires_at) WHERE is_anonymized = FALSE`,
          restoreSql: createValidBatch,
        },
        {
          label: "incorrect key-column order on idx_telemetry_anonymized_purge",
          indexName: "idx_telemetry_anonymized_purge",
          badCreateSql: `CREATE INDEX idx_telemetry_anonymized_purge ON ${probeSchema}.audit_log_telemetry (audit_log_id, anonymized_at) WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL`,
          restoreSql: createValidPurge,
        },
        {
          label: "DESC key ordering on idx_telemetry_expiry_batch",
          indexName: "idx_telemetry_expiry_batch",
          badCreateSql: `CREATE INDEX idx_telemetry_expiry_batch ON ${probeSchema}.audit_log_telemetry (retention_expires_at DESC, audit_log_id) WHERE is_anonymized = FALSE`,
          restoreSql: createValidBatch,
        },
        {
          label: "incompatible access method (brin) on idx_telemetry_expiry_batch",
          indexName: "idx_telemetry_expiry_batch",
          badCreateSql: `CREATE INDEX idx_telemetry_expiry_batch ON ${probeSchema}.audit_log_telemetry USING brin (retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE`,
          restoreSql: createValidBatch,
        },
        {
          label: "incompatible access method (hash) on idx_telemetry_actor_email",
          indexName: "idx_telemetry_actor_email",
          badCreateSql: `CREATE INDEX idx_telemetry_actor_email ON ${probeSchema}.audit_log_telemetry USING hash (actor_email) WHERE actor_email IS NOT NULL`,
          restoreSql: createValidEmail,
        },
        {
          label: "unexpected UNIQUE property on idx_telemetry_actor_email",
          indexName: "idx_telemetry_actor_email",
          badCreateSql: `CREATE UNIQUE INDEX idx_telemetry_actor_email ON ${probeSchema}.audit_log_telemetry (actor_email) WHERE actor_email IS NOT NULL`,
          restoreSql: createValidEmail,
        },
        {
          label: "wrong target table for idx_telemetry_expiry_batch",
          indexName: "idx_telemetry_expiry_batch",
          badCreateSql: `CREATE INDEX idx_telemetry_expiry_batch ON ${probeSchema}.audit_log_telemetry_other (retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE`,
          restoreSql: createValidBatch,
        },
      ];

      for (const tc of negativeCases) {
        try {
          await clients.bootstrap.$executeRawUnsafe(
            `DROP INDEX IF EXISTS ${probeSchema}.${tc.indexName}`
          );
          await clients.bootstrap.$executeRawUnsafe(tc.badCreateSql);

          await expect(
            clients.bootstrap.$executeRawUnsafe(phase9CheckSql),
            `Expected 000009 verifier to reject: ${tc.label}`
          ).rejects.toThrow(/MIGRATION FAILED \[Phase 9\]:/i);

          await expect(
            clients.bootstrap.$executeRawUnsafe(test3bCheckSql),
            `Expected Test 3B verifier to reject: ${tc.label}`
          ).rejects.toThrow(/TEST 3B FAILED:/i);
        } finally {
          await clients.bootstrap.$executeRawUnsafe(
            `DROP INDEX IF EXISTS ${probeSchema}.${tc.indexName}`
          );
          await clients.bootstrap.$executeRawUnsafe(tc.restoreSql);
        }
      }

      // Restored exact same-name indexes must pass cleanly again
      await clients.bootstrap.$executeRawUnsafe(phase9CheckSql);
      await clients.bootstrap.$executeRawUnsafe(test3bCheckSql);
    } finally {
      await clients.bootstrap.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${probeSchema} CASCADE`);
    }
  });

  it("16. starts Audit Maintenance Worker foundation cleanly against live PG 16, verifies privileges & 42501 telemetry DELETE denial, and shuts down idempotently (TASK 02-B3-D1)", async () => {
    expect(auditClient).toBeDefined();
    expect(process.env.TEST_AUDIT_DATABASE_URL).toBeDefined();

    try {
      const worker = await startAuditMaintenanceWorker({
        env: {
          NODE_ENV: "test",
          AUDIT_WORKER_ENABLED: "true",
          AUDIT_WORKER_INSTANCE_ID: "ci-pg-worker-d1-test",
          DATABASE_AUDIT_URL: process.env.TEST_AUDIT_DATABASE_URL,
          DATABASE_URL: process.env.TEST_APP_DATABASE_URL,
          DATABASE_AUTH_URL: process.env.TEST_AUTH_DATABASE_URL,
          DATABASE_ADMIN_URL: process.env.TEST_ADMIN_DATABASE_URL,
          DIRECT_URL: process.env.TEST_MIGRATION_DATABASE_URL,
        },
      });

      expect(isAuditWorkerRunning()).toBe(true);
      expect(hasActiveAuditClient()).toBe(true);
      expect(worker.identity).toEqual({
        currentUser: "audit_maintenance_login",
        sessionUser: "audit_maintenance_login",
        rolsuper: false,
      });
      expect(worker.privileges).toEqual({
        canDeleteTelemetry: false,
        canInsertAuditLogs: false,
        canUpdateRetentionExpiry: false,
      });
      expect(worker.getStatus()).toMatchObject({
        running: true,
        executionMode: "disabled",
        foundationOnly: true,
        batchesProcessed: 0,
        rowsAnonymized: 0,
        rowsPurged: 0,
        workerInstanceId: "ci-pg-worker-d1-test",
      });

      await expect(worker.runDryRun()).rejects.toThrow(AuditWorkerExecutionDisabledError);
      await expect(worker.runMaintenanceCycle()).rejects.toThrow(
        AuditWorkerExecutionDisabledError
      );

      // Prove direct physical DELETE on public.audit_log_telemetry rejects with PostgreSQL 42501
      await expectPostgresPermissionDenied(
        auditClient.$executeRaw`
          DELETE FROM public.audit_log_telemetry
          WHERE audit_log_id = '00000000-0000-4000-8000-000000000099'::uuid
        `,
        "audit_maintenance_login direct DELETE public.audit_log_telemetry"
      );

      const shutdown = await worker.close({ signal: "SIGTERM" });
      const repeatShutdown = await worker.close();
      expect(shutdown.ok).toBe(true);
      expect(shutdown.exitCode).toBe(0);
      expect(shutdown.databaseClosed).toBe(true);
      expect(repeatShutdown).toEqual(shutdown);
      expect(isAuditWorkerRunning()).toBe(false);
      expect(hasActiveAuditClient()).toBe(false);
    } finally {
      await stopAuditMaintenanceWorker();
    }
  });

  it("17. persists real PG 16 run lifecycle (started->completed, started->failed), rejects concurrent duplicate completions, and blocks non-audit role EXECUTE with 42501 (TASK 02-B3-D2)", async () => {
    expect(auditClient).toBeDefined();
    expect(process.env.TEST_AUDIT_DATABASE_URL).toBeDefined();

    try {
      const worker = await startAuditMaintenanceWorker({
        env: {
          NODE_ENV: "test",
          AUDIT_WORKER_ENABLED: "true",
          AUDIT_WORKER_INSTANCE_ID: "ci-pg-worker-d2-test",
          DATABASE_AUDIT_URL: process.env.TEST_AUDIT_DATABASE_URL,
        },
      });

      const okOutcome = await worker.recordLedgerOperation({
        startMetadata: { mode: "integration_test", phase: "heartbeat" },
        completionMetadata: { exitCode: 0, durationMs: 11 },
      });

      const okRows = await auditClient.$queryRaw<
        Array<{
          run_id: string;
          execution_status: string;
          completed_at: Date | null;
          error_code: string | null;
        }>
      >`
        SELECT run_id::text AS run_id, execution_status, completed_at, error_code
        FROM public.audit_maintenance_runs
        WHERE run_id = ${okOutcome.runId}::uuid
        ORDER BY created_at ASC, id ASC
      `;
      expect(okRows).toHaveLength(2);
      expect(okRows[0]).toMatchObject({
        run_id: okOutcome.runId,
        execution_status: "started",
        completed_at: null,
        error_code: null,
      });
      expect(okRows[1]).toMatchObject({
        run_id: okOutcome.runId,
        execution_status: "completed",
        error_code: null,
      });
      expect(okRows[1].completed_at).toBeInstanceOf(Date);

      // Failed heartbeat run preserves original operational error while writing sanitized error_code
      const primaryErr = Object.assign(
        new Error("Simulated failure for postgresql://audit:SuperSecretPass@db.internal/prod"),
        { code: "57P01" }
      );
      let recordedFailRunId: string | undefined;
      await expect(
        worker.recordLedgerOperation({
          startMetadata: { mode: "integration_test", phase: "heartbeat" },
          failureMetadata: { exitCode: 1 },
          operation: async ({ runId }) => {
            recordedFailRunId = runId;
            throw primaryErr;
          },
        })
      ).rejects.toBe(primaryErr);

      expect(recordedFailRunId).toBeDefined();
      const failRows = await auditClient.$queryRaw<
        Array<{
          execution_status: string;
          error_code: string | null;
        }>
      >`
        SELECT execution_status, error_code
        FROM public.audit_maintenance_runs
        WHERE run_id = ${recordedFailRunId}::uuid
        ORDER BY created_at ASC, id ASC
      `;
      expect(failRows).toEqual([
        { execution_status: "started", error_code: null },
        { execution_status: "failed", error_code: "SQLSTATE_57P01" },
      ]);

      // Real PG concurrent completion race: both handle-level & raw SQL concurrent calls allow strictly 1 terminal row
      const raceHandle = await startTrackedAuditMaintenanceRun(auditClient, {
        eventType: "audit.maintenance_heartbeat",
        workerInstanceId: "ci-pg-worker-d2-test",
        metadata: { mode: "integration_test", phase: "heartbeat" },
      });
      const handleRaceResults = await Promise.allSettled([
        raceHandle.complete({ rowsScanned: 2 }, { exitCode: 0 }),
        raceHandle.complete({ rowsScanned: 2 }, { exitCode: 0 }),
      ]);
      expect(handleRaceResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejectedHandleRace = handleRaceResults.find((r) => r.status === "rejected");
      expect(rejectedHandleRace?.status).toBe("rejected");
      if (rejectedHandleRace?.status === "rejected") {
        expect(rejectedHandleRace.reason).toBeInstanceOf(AuditWorkerLedgerTransitionError);
      }

      const rawRaceRunRows = await auditClient.$queryRaw<Array<{ run_id: string }>>`
        SELECT run_id::text AS run_id
        FROM public.start_audit_maintenance_run(
          'audit.maintenance_heartbeat'::varchar,
          'ci-pg-worker-d2-race'::varchar,
          '{"mode":"integration_test"}'::jsonb,
          NULL::uuid
        )
      `;
      const rawRaceRunId = rawRaceRunRows[0].run_id;
      const sqlRaceResults = await Promise.allSettled([
        auditClient.$queryRaw`
          SELECT * FROM public.complete_audit_maintenance_run(
            ${rawRaceRunId}::uuid, 0, 0, 0, 0, 0, NULL::uuid, '{}'::jsonb
          )
        `,
        auditClient.$queryRaw`
          SELECT * FROM public.complete_audit_maintenance_run(
            ${rawRaceRunId}::uuid, 0, 0, 0, 0, 0, NULL::uuid, '{}'::jsonb
          )
        `,
      ]);
      expect(sqlRaceResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(sqlRaceResults.filter((r) => r.status === "rejected")).toHaveLength(1);

      const terminalCountRows = await auditClient.$queryRaw<Array<{ cnt: bigint }>>`
        SELECT count(*)::bigint AS cnt
        FROM public.audit_maintenance_runs
        WHERE run_id = ${rawRaceRunId}::uuid AND execution_status <> 'started'
      `;
      expect(Number(terminalCountRows[0].cnt)).toBe(1);

      // Append-only & AMW-11 boundaries remain strictly enforced
      await expectPostgresPermissionDenied(
        auditClient.$executeRaw`
          UPDATE public.audit_maintenance_runs
          SET error_code = 'FORGED'
          WHERE run_id = ${okOutcome.runId}::uuid
        `,
        "audit_maintenance_login direct UPDATE public.audit_maintenance_runs"
      );
      await expectPostgresPermissionDenied(
        auditClient.$executeRaw`
          DELETE FROM public.audit_maintenance_runs
          WHERE run_id = ${okOutcome.runId}::uuid
        `,
        "audit_maintenance_login direct DELETE public.audit_maintenance_runs"
      );
      await expectPostgresPermissionDenied(
        auditClient.$executeRaw`
          INSERT INTO public.audit_logs (id, actor_role, action, entity_type, entity_id)
          VALUES (gen_random_uuid(), 'super_admin', 'spoof', 'telemetry', '1')
        `,
        "audit_maintenance_login direct INSERT public.audit_logs"
      );

      // Non-audit runtime roles (app, auth, admin) must be denied EXECUTE on Phase 10 ledger functions (42501)
      for (const [roleName, roleClient] of [
        ["app_user_login", clients.app],
        ["auth_service_login", clients.auth],
        ["admin_service_login", clients.admin],
      ] as const) {
        await expectPostgresPermissionDenied(
          roleClient.$queryRaw`
            SELECT * FROM public.start_audit_maintenance_run(
              'audit.maintenance_heartbeat'::varchar,
              'spoof-worker'::varchar,
              '{}'::jsonb,
              NULL::uuid
            )
          `,
          `${roleName} start_audit_maintenance_run`
        );
        await expectPostgresPermissionDenied(
          roleClient.$queryRaw`
            SELECT * FROM public.complete_audit_maintenance_run(
              ${okOutcome.runId}::uuid, 0, 0, 0, 0, 0, NULL::uuid, '{}'::jsonb
            )
          `,
          `${roleName} complete_audit_maintenance_run`
        );
        await expectPostgresPermissionDenied(
          roleClient.$queryRaw`
            SELECT * FROM public.fail_audit_maintenance_run(
              ${okOutcome.runId}::uuid, 'FORGED'::varchar, 0, 0, 0, 0, 0, NULL::uuid, '{}'::jsonb
            )
          `,
          `${roleName} fail_audit_maintenance_run`
        );
      }

      const shutdown = await worker.close({ signal: "SIGTERM" });
      expect(shutdown.ok).toBe(true);
    } finally {
      await stopAuditMaintenanceWorker();
    }
  });

  it("18. verifies Phase 10 migration deploy and rollback safety in isolated temporary PostgreSQL schema (TASK 02-B3-D2)", async () => {
    const probeSchema = `d2_rollback_probe_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const seededRowId = "99999999-9999-4999-8999-999999999901";

    await clients.bootstrap.$executeRawUnsafe(`CREATE SCHEMA ${probeSchema}`);
    try {
      // Simulate pre-Phase-10 audit_maintenance_runs table + historical succeeded record
      const prePhase10Stmts = [
        `
        CREATE TABLE ${probeSchema}.audit_maintenance_runs (
          id UUID NOT NULL DEFAULT gen_random_uuid(),
          event_type VARCHAR(64) NOT NULL,
          execution_status VARCHAR(32) NOT NULL,
          worker_instance_id VARCHAR(128) NOT NULL,
          started_at TIMESTAMPTZ(6) NOT NULL,
          completed_at TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          batches_processed INTEGER NOT NULL DEFAULT 0,
          rows_scanned INTEGER NOT NULL DEFAULT 0,
          rows_anonymized INTEGER NOT NULL DEFAULT 0,
          rows_purged INTEGER NOT NULL DEFAULT 0,
          poison_rows_skipped INTEGER NOT NULL DEFAULT 0,
          watermark_audit_log_id UUID,
          error_code VARCHAR(64),
          operational_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT ${probeSchema}_pk PRIMARY KEY (id),
          CONSTRAINT ck_audit_maint_runs_status CHECK (execution_status IN ('succeeded', 'partial_failure', 'skipped_locked')),
          CONSTRAINT ck_audit_maint_runs_completed_after_started CHECK (completed_at >= started_at)
        )
        `,
        `
        INSERT INTO ${probeSchema}.audit_maintenance_runs (
          id, event_type, execution_status, worker_instance_id, started_at, completed_at
        ) VALUES (
          '${seededRowId}'::uuid,
          'audit.maintenance_heartbeat',
          'succeeded',
          'legacy-worker-01',
          CURRENT_TIMESTAMP - INTERVAL '1 hour',
          CURRENT_TIMESTAMP - INTERVAL '59 minutes'
        )
        `,
      ];
      for (const stmt of prePhase10Stmts) {
        await clients.bootstrap.$executeRawUnsafe(stmt);
      }

      // Forward migration DDL applied cleanly to non-empty probe table
      const forwardStmts = [
        `
        ALTER TABLE ${probeSchema}.audit_maintenance_runs
          ADD COLUMN run_id UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
          ALTER COLUMN completed_at DROP NOT NULL,
          ALTER COLUMN completed_at DROP DEFAULT
        `,
        `
        CREATE UNIQUE INDEX uq_probe_one_started
          ON ${probeSchema}.audit_maintenance_runs (run_id)
          WHERE execution_status = 'started'
        `,
        `
        CREATE UNIQUE INDEX uq_probe_one_terminal
          ON ${probeSchema}.audit_maintenance_runs (run_id)
          WHERE execution_status IN ('completed', 'failed', 'succeeded', 'partial_failure', 'skipped_locked')
        `,
        `
        ALTER TABLE ${probeSchema}.audit_maintenance_runs
          DROP CONSTRAINT ck_audit_maint_runs_status,
          DROP CONSTRAINT ck_audit_maint_runs_completed_after_started
        `,
        `
        ALTER TABLE ${probeSchema}.audit_maintenance_runs
          ADD CONSTRAINT ck_audit_maint_runs_status CHECK (execution_status IN ('started', 'completed', 'failed', 'succeeded', 'partial_failure', 'skipped_locked')),
          ADD CONSTRAINT ck_audit_maint_runs_lifecycle_timestamps CHECK (
            (execution_status = 'started' AND completed_at IS NULL)
            OR (execution_status IN ('completed', 'failed', 'succeeded', 'partial_failure', 'skipped_locked') AND completed_at IS NOT NULL AND completed_at >= started_at)
          )
        `,
      ];
      for (const stmt of forwardStmts) {
        await clients.bootstrap.$executeRawUnsafe(stmt);
      }

      // Verify seeded row received non-null run_id & preserved status
      const forwardRows = await clients.bootstrap.$queryRawUnsafe<
        Array<{ run_id: string | null; execution_status: string }>
      >(
        `SELECT run_id::text AS run_id, execution_status FROM ${probeSchema}.audit_maintenance_runs WHERE id = '${seededRowId}'::uuid`
      );
      expect(forwardRows).toHaveLength(1);
      expect(forwardRows[0].run_id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(forwardRows[0].execution_status).toBe("succeeded");

      // Rollback DDL cleanly restores pre-Phase-10 schema when returning from Phase 10
      const rollbackStmts = [
        `DELETE FROM ${probeSchema}.audit_maintenance_runs WHERE execution_status = 'started'`,
        `DROP INDEX IF EXISTS ${probeSchema}.uq_probe_one_started`,
        `DROP INDEX IF EXISTS ${probeSchema}.uq_probe_one_terminal`,
        `
        ALTER TABLE ${probeSchema}.audit_maintenance_runs
          DROP CONSTRAINT IF EXISTS ck_audit_maint_runs_status,
          DROP CONSTRAINT IF EXISTS ck_audit_maint_runs_lifecycle_timestamps
        `,
        `
        ALTER TABLE ${probeSchema}.audit_maintenance_runs
          DROP COLUMN run_id,
          ALTER COLUMN completed_at SET DEFAULT CURRENT_TIMESTAMP,
          ALTER COLUMN completed_at SET NOT NULL,
          ADD CONSTRAINT ck_audit_maint_runs_status CHECK (execution_status IN ('succeeded', 'partial_failure', 'skipped_locked')),
          ADD CONSTRAINT ck_audit_maint_runs_completed_after_started CHECK (completed_at >= started_at)
        `,
      ];
      for (const stmt of rollbackStmts) {
        await clients.bootstrap.$executeRawUnsafe(stmt);
      }

      const rolledBackRows = await clients.bootstrap.$queryRawUnsafe<
        Array<{ id: string; execution_status: string }>
      >(
        `SELECT id::text AS id, execution_status FROM ${probeSchema}.audit_maintenance_runs WHERE id = '${seededRowId}'::uuid`
      );
      expect(rolledBackRows).toEqual([{ id: seededRowId, execution_status: "succeeded" }]);
    } finally {
      await clients.bootstrap.$executeRawUnsafe(`DROP SCHEMA IF EXISTS ${probeSchema} CASCADE`);
    }
  });
});
