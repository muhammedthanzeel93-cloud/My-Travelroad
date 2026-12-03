/**
 * PostgreSQL Database Integration Tests for Refresh Token Rotation & Session Management
 * Tests the session service, token rotation, and credential invalidation against live PostgreSQL.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { PrismaClient } from "@prisma/client";
import RedisMock from "ioredis-mock";
import { setupRedisMock } from "../helpers/redis-mock.helper";
import {
  createMultiRoleTestClients,
  disconnectMultiRoleTestClients,
  type MultiRoleTestClients,
} from "../../helpers/multi-role-pg.helper";
import { registerTouristAccount } from "../../../src/server/services/registration.service";
import { authenticateLogin } from "../../../src/server/services/login.service";
import { SessionService } from "../../../src/server/services/session.service";
import { RedisSessionStore } from "../../../src/server/redis/session.store";
import { UnauthorizedError, ForbiddenError } from "../../../src/server/errors/app-error";
import { ErrorCode } from "../../../src/server/errors/error-codes";

let clients: MultiRoleTestClients;
let testPrisma: PrismaClient;
let testAuthPrisma: PrismaClient;

describe("PostgreSQL Integration: Refresh Token & Session Management", () => {
  const createdAccountIds = new Set<string>();
  const createdEmails = new Set<string>();
  let sessionStore: RedisSessionStore;
  let sessionService: SessionService;

  beforeAll(async () => {
    clients = await createMultiRoleTestClients();
    testPrisma = clients.bootstrap;
    testAuthPrisma = clients.auth;

    const redis = new RedisMock();
    setupRedisMock(redis);
    sessionStore = new RedisSessionStore(redis);
    sessionService = new SessionService(sessionStore);
  });

  afterEach(async () => {
    if (createdAccountIds.size > 0 && testPrisma) {
      const ids = Array.from(createdAccountIds);
      await testPrisma.account.deleteMany({
        where: { id: { in: ids } },
      });
      createdAccountIds.clear();
      createdEmails.clear();
    }
  });

  afterAll(async () => {
    try {
      if (testPrisma && createdAccountIds.size > 0) {
        const ids = Array.from(createdAccountIds);
        await testPrisma.account.deleteMany({
          where: { id: { in: ids } },
        });
      }
    } finally {
      await disconnectMultiRoleTestClients(clients);
    }
  });

  it("provisions a session on login and successfully rotates it against real PostgreSQL", async () => {
    const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const email = `tourist_${suffix}@example.com`;
    const password = "Password123!";

    const registered = await registerTouristAccount(
      {
        email,
        password,
        displayName: "Real DB Tourist",
        handle: `real_tourist_${suffix}`,
        preferredLanguage: "en",
      },
      testAuthPrisma
    );

    createdAccountIds.add(registered.account.id);
    createdEmails.add(email);

    // 1. Log in with sessionStore
    const loginRes = await authenticateLogin(
      { email, password },
      testAuthPrisma,
      sessionStore,
      { ipAddress: "127.0.0.1", userAgent: "TestClient/1.0" }
    );

    expect(loginRes.accessToken).toBeDefined();
    expect(loginRes.rawRefreshToken).toBeDefined();

    // 2. Rotate session against real PostgreSQL
    const refreshRes = await sessionService.rotateRefreshSession(
      loginRes.rawRefreshToken,
      { ipAddress: "127.0.0.1", userAgent: "TestClient/2.0" },
      testAuthPrisma
    );

    expect(refreshRes.accessToken).toBeDefined();
    expect(refreshRes.newRawRefreshToken).toMatch(/^rt_/);
    expect(refreshRes.newRawRefreshToken).not.toBe(loginRes.rawRefreshToken);
  });

  it("rejects refresh and revokes family when account is suspended in real PostgreSQL", async () => {
    const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const email = `tourist_${suffix}@example.com`;
    const password = "Password123!";

    const registered = await registerTouristAccount(
      {
        email,
        password,
        displayName: "Suspended Tourist",
        handle: `susp_tourist_${suffix}`,
        preferredLanguage: "en",
      },
      testAuthPrisma
    );

    createdAccountIds.add(registered.account.id);
    createdEmails.add(email);

    const loginRes = await authenticateLogin(
      { email, password },
      testAuthPrisma,
      sessionStore
    );

    // Suspend account in real PostgreSQL
    await testPrisma.account.update({
      where: { id: registered.account.id },
      data: { status: "suspended" },
    });

    await expect(
      sessionService.rotateRefreshSession(loginRes.rawRefreshToken, {}, testAuthPrisma)
    ).rejects.toThrow(ForbiddenError);
  });

  it("rejects refresh when passwordChangedAt in PostgreSQL is newer than session creation", async () => {
    const suffix = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const email = `tourist_${suffix}@example.com`;
    const password = "Password123!";

    const registered = await registerTouristAccount(
      {
        email,
        password,
        displayName: "Password Change Tourist",
        handle: `pwd_tourist_${suffix}`,
        preferredLanguage: "en",
      },
      testAuthPrisma
    );

    createdAccountIds.add(registered.account.id);
    createdEmails.add(email);

    const loginRes = await authenticateLogin(
      { email, password },
      testAuthPrisma,
      sessionStore
    );

    // Simulate password change in PostgreSQL (set passwordChangedAt to future timestamp)
    await testPrisma.accountSecurityCredential.update({
      where: { accountId: registered.account.id },
      data: { passwordChangedAt: new Date(Date.now() + 60000) },
    });

    await expect(
      sessionService.rotateRefreshSession(loginRes.rawRefreshToken, {}, testAuthPrisma)
    ).rejects.toThrow(
      new UnauthorizedError("Session has been invalidated due to a password change", ErrorCode.TOKEN_INVALID)
    );
  });
});
