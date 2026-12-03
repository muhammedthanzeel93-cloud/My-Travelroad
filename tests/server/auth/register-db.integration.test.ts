/**
 * PostgreSQL Database Integration Tests for Tourist Account Registration
 * Tests the registration service and database transaction boundaries against live PostgreSQL.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { PrismaClient } from "@prisma/client";
import {
  createMultiRoleTestClients,
  disconnectMultiRoleTestClients,
  type MultiRoleTestClients,
} from "../../helpers/multi-role-pg.helper";
import { registerTouristAccount } from "../../../src/server/services/registration.service";
import { verifyPassword } from "../../../src/server/auth/password";
import { ConflictError } from "../../../src/server/errors/app-error";
import { ErrorCode } from "../../../src/server/errors/error-codes";

let clients: MultiRoleTestClients;
let testPrisma: PrismaClient;
let testAuthPrisma: PrismaClient;

describe("PostgreSQL Integration: Tourist Account Registration", () => {
  const createdAccountIds = new Set<string>();
  const createdEmails = new Set<string>();

  beforeAll(async () => {
    clients = await createMultiRoleTestClients();
    testPrisma = clients.bootstrap;
    testAuthPrisma = clients.auth;
  });

  afterEach(async () => {
    if (createdAccountIds.size > 0 || createdEmails.size > 0) {
      const ids = Array.from(createdAccountIds);
      const emails = Array.from(createdEmails);
      try {
        await testPrisma.account.deleteMany({
          where: {
            OR: [{ id: { in: ids } }, { email: { in: emails } }],
          },
        });
        // Clear tracked sets ONLY after successful deletion
        createdAccountIds.clear();
        createdEmails.clear();
      } catch (err) {
        // Do not clear the sets if deletion fails so identifiers remain available for diagnosis or afterAll
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `CLEANUP FAILURE: Failed to delete test accounts (${ids.length} IDs, ${emails.length} emails): ${msg}`
        );
      }
    }
  });

  afterAll(async () => {
    try {
      if (testPrisma && (createdAccountIds.size > 0 || createdEmails.size > 0)) {
        const ids = Array.from(createdAccountIds);
        const emails = Array.from(createdEmails);
        // Do NOT swallow cleanup failures in afterAll; let failures propagate
        await testPrisma.account.deleteMany({
          where: {
            OR: [{ id: { in: ids } }, { email: { in: emails } }],
          },
        });
        createdAccountIds.clear();
        createdEmails.clear();
      }
    } finally {
      await disconnectMultiRoleTestClients(clients);
    }
  });

  it("successfully creates all three records (Account, SecurityCredential, TouristProfile) in PostgreSQL", async () => {
    const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const email = `pg_success_${uniqueSuffix}@example.com`;
    const handle = `pg_succ_${uniqueSuffix}`;
    const password = "ValidPassword123!";
    createdEmails.add(email);

    const result = await registerTouristAccount(
      {
        email,
        password,
        displayName: "PostgreSQL Integration User",
        handle,
        preferredLanguage: "en",
      },
      testAuthPrisma
    );

    expect(result.account.id).toBeDefined();
    createdAccountIds.add(result.account.id);

    // 1. Verify Account record in PostgreSQL
    const dbAccount = await testPrisma.account.findUnique({
      where: { id: result.account.id },
    });
    expect(dbAccount).not.toBeNull();
    expect(dbAccount?.email).toBe(email);
    expect(dbAccount?.type).toBe("individual");
    expect(dbAccount?.role).toBe("traveler");
    expect(dbAccount?.status).toBe("pending_verification");
    expect(dbAccount?.emailVerified).toBe(false);
    expect(dbAccount?.phoneVerified).toBe(false);

    // 2. Verify AccountSecurityCredential record in PostgreSQL
    const dbCredentials = await testPrisma.accountSecurityCredential.findUnique({
      where: { accountId: result.account.id },
    });
    expect(dbCredentials).not.toBeNull();
    expect(dbCredentials?.passwordHash).toMatch(/^\$argon2id\$/);
    expect(dbCredentials?.mfaEnabled).toBe(false);
    expect(dbCredentials?.failedLoginAttempts).toBe(0);
    expect(await verifyPassword(password, dbCredentials!.passwordHash!)).toBe(true);

    // 3. Verify TouristProfile record in PostgreSQL
    const dbProfile = await testPrisma.touristProfile.findUnique({
      where: { accountId: result.account.id },
    });
    expect(dbProfile).not.toBeNull();
    expect(dbProfile?.displayName).toBe("PostgreSQL Integration User");
    expect(dbProfile?.handle).toBe(handle);
    expect(dbProfile?.preferredLanguage).toBe("en");
    expect(dbProfile?.travelPreferences).toEqual([]);
    expect(dbProfile?.isPublic).toBe(true);
  });

  it("rolls back the entire transaction if profile creation fails, leaving no orphaned account or credentials", async () => {
    const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const email = `pg_rollback_${uniqueSuffix}@example.com`;
    const handle = `pg_rb_fail_${uniqueSuffix}`;
    createdEmails.add(email);

    // Test-only failure injection: Proxy testAuthPrisma to simulate a profile-creation failure
    // inside the real PostgreSQL transaction, triggering Prisma's authoritative ROLLBACK
    // without creating or modifying ANY database triggers, functions, or schema objects.
    const failingPrismaClient = new Proxy(testAuthPrisma, {
      get(target, prop, receiver) {
        if (prop === "$transaction") {
          return async (fn: (tx: any) => Promise<any>) => {
            return target.$transaction(async (realTx: any) => {
              const failingTx = new Proxy(realTx, {
                get(tTarget, tProp) {
                  if (tProp === "touristProfile") {
                    return {
                      ...tTarget.touristProfile,
                      create: async () => {
                        throw new Error("TEST_INDUCED_PROFILE_INSERT_FAILURE");
                      },
                    };
                  }
                  return Reflect.get(tTarget, tProp);
                },
              });
              return fn(failingTx);
            });
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    let caughtError: unknown = null;
    try {
      await registerTouristAccount(
        {
          email,
          password: "ValidPassword123!",
          displayName: "Rollback User",
          handle,
          preferredLanguage: "en",
        },
        failingPrismaClient as unknown as PrismaClient
      );
    } catch (err) {
      caughtError = err;
    }

    // Must reject due to the transaction failure
    expect(caughtError).not.toBeNull();

    // Verify atomic rollback in PostgreSQL: real database records were not committed
    const orphanedAccount = await testPrisma.account.findUnique({
      where: { email },
    });
    expect(orphanedAccount).toBeNull();

    const orphanedCredential = await testPrisma.accountSecurityCredential.findFirst({
      where: { account: { email } },
    });
    expect(orphanedCredential).toBeNull();

    const orphanedProfile = await testPrisma.touristProfile.findFirst({
      where: { handle },
    });
    expect(orphanedProfile).toBeNull();
  });

  it("enforces PostgreSQL duplicate email constraint (uq_accounts_email) and returns 409 DUPLICATE_RESOURCE", async () => {
    const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const sharedEmail = `pg_dup_email_${uniqueSuffix}@example.com`;
    createdEmails.add(sharedEmail);

    // 1. First registration succeeds
    const firstRes = await registerTouristAccount(
      {
        email: sharedEmail,
        password: "ValidPassword123!",
        displayName: "First User",
        handle: `user_one_${uniqueSuffix}`,
        preferredLanguage: "en",
      },
      testAuthPrisma
    );
    createdAccountIds.add(firstRes.account.id);

    // 2. Second registration with the same email must be rejected by PostgreSQL constraint
    let conflictError: ConflictError | null = null;
    try {
      await registerTouristAccount(
        {
          email: sharedEmail,
          password: "ValidPassword123!",
          displayName: "Second User",
          handle: `user_two_${uniqueSuffix}`,
          preferredLanguage: "en",
        },
        testAuthPrisma
      );
    } catch (err) {
      if (err instanceof ConflictError) {
        conflictError = err;
      }
    }

    expect(conflictError).not.toBeNull();
    expect(conflictError?.statusCode).toBe(409);
    expect(conflictError?.code).toBe(ErrorCode.DUPLICATE_RESOURCE);
    expect(conflictError?.message).toBe("An account with the provided email or handle already exists.");

    // Confirm PostgreSQL only has exactly 1 account with this email
    const count = await testPrisma.account.count({
      where: { email: sharedEmail },
    });
    expect(count).toBe(1);
  });

  it("enforces PostgreSQL duplicate handle constraint (uq_profiles_handle) and returns 409 DUPLICATE_RESOURCE", async () => {
    const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const sharedHandle = `pg_dup_handle_${uniqueSuffix}`;
    const emailOne = `pg_handle_one_${uniqueSuffix}@example.com`;
    const emailTwo = `pg_handle_two_${uniqueSuffix}@example.com`;
    createdEmails.add(emailOne);
    createdEmails.add(emailTwo);

    // 1. First registration succeeds
    const firstRes = await registerTouristAccount(
      {
        email: emailOne,
        password: "ValidPassword123!",
        displayName: "First User",
        handle: sharedHandle,
        preferredLanguage: "en",
      },
      testAuthPrisma
    );
    createdAccountIds.add(firstRes.account.id);

    // 2. Second registration with the same handle must be rejected by PostgreSQL
    let conflictError: ConflictError | null = null;
    try {
      await registerTouristAccount(
        {
          email: emailTwo,
          password: "ValidPassword123!",
          displayName: "Second User",
          handle: sharedHandle,
          preferredLanguage: "en",
        },
        testAuthPrisma
      );
    } catch (err) {
      if (err instanceof ConflictError) {
        conflictError = err;
      }
    }

    expect(conflictError).not.toBeNull();
    expect(conflictError?.statusCode).toBe(409);
    expect(conflictError?.code).toBe(ErrorCode.DUPLICATE_RESOURCE);
    expect(conflictError?.message).toBe("An account with the provided email or handle already exists.");

    // Confirm PostgreSQL only has exactly 1 profile with this handle
    const count = await testPrisma.touristProfile.count({
      where: { handle: sharedHandle },
    });
    expect(count).toBe(1);
  });

  it("handles two concurrent registration attempts with identical email: exactly one succeeds and one returns 409", async () => {
    const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const sharedEmail = `pg_concurrent_email_${uniqueSuffix}@example.com`;
    createdEmails.add(sharedEmail);

    const payloadA = {
      email: sharedEmail,
      password: "PasswordA123!",
      displayName: "Concurrent User A",
      handle: `conc_a_${uniqueSuffix}`,
      preferredLanguage: "en" as const,
    };

    const payloadB = {
      email: sharedEmail,
      password: "PasswordB123!",
      displayName: "Concurrent User B",
      handle: `conc_b_${uniqueSuffix}`,
      preferredLanguage: "en" as const,
    };

    // Fire both registration requests concurrently into PostgreSQL
    const [resultA, resultB] = await Promise.allSettled([
      registerTouristAccount(payloadA, testAuthPrisma),
      registerTouristAccount(payloadB, testAuthPrisma),
    ]);

    const successes = [resultA, resultB].filter((r) => r.status === "fulfilled");
    const rejections = [resultA, resultB].filter((r) => r.status === "rejected");

    // Exactly one should succeed, and one should fail
    expect(successes.length).toBe(1);
    expect(rejections.length).toBe(1);

    // Track successful account for cleanup
    const fulfilledResult = successes[0] as PromiseFulfilledResult<any>;
    createdAccountIds.add(fulfilledResult.value.account.id);

    // Verify rejection error is 409 DUPLICATE_RESOURCE
    const rejectedResult = rejections[0] as PromiseRejectedResult;
    expect(rejectedResult.reason).toBeInstanceOf(ConflictError);
    expect(rejectedResult.reason.statusCode).toBe(409);
    expect(rejectedResult.reason.code).toBe(ErrorCode.DUPLICATE_RESOURCE);

    // Confirm only 1 account exists in PostgreSQL
    const accountCount = await testPrisma.account.count({
      where: { email: sharedEmail },
    });
    expect(accountCount).toBe(1);
  });

  it("handles two concurrent registration attempts with identical handle: exactly one succeeds and one returns 409", async () => {
    const uniqueSuffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const sharedHandle = `pg_conc_hnd_${uniqueSuffix}`;
    const emailA = `conc_user_a_${uniqueSuffix}@example.com`;
    const emailB = `conc_user_b_${uniqueSuffix}@example.com`;
    createdEmails.add(emailA);
    createdEmails.add(emailB);

    const payloadA = {
      email: emailA,
      password: "PasswordA123!",
      displayName: "Concurrent User A",
      handle: sharedHandle,
      preferredLanguage: "en" as const,
    };

    const payloadB = {
      email: emailB,
      password: "PasswordB123!",
      displayName: "Concurrent User B",
      handle: sharedHandle,
      preferredLanguage: "en" as const,
    };

    // Fire both registration requests concurrently into PostgreSQL
    const [resultA, resultB] = await Promise.allSettled([
      registerTouristAccount(payloadA, testAuthPrisma),
      registerTouristAccount(payloadB, testAuthPrisma),
    ]);

    const successes = [resultA, resultB].filter((r) => r.status === "fulfilled");
    const rejections = [resultA, resultB].filter((r) => r.status === "rejected");

    expect(successes.length).toBe(1);
    expect(rejections.length).toBe(1);

    const fulfilledResult = successes[0] as PromiseFulfilledResult<any>;
    createdAccountIds.add(fulfilledResult.value.account.id);

    const rejectedResult = rejections[0] as PromiseRejectedResult;
    expect(rejectedResult.reason).toBeInstanceOf(ConflictError);
    expect(rejectedResult.reason.statusCode).toBe(409);
    expect(rejectedResult.reason.code).toBe(ErrorCode.DUPLICATE_RESOURCE);

    // Confirm only 1 profile exists in PostgreSQL with this handle
    const profileCount = await testPrisma.touristProfile.count({
      where: { handle: sharedHandle },
    });
    expect(profileCount).toBe(1);
  });
});
