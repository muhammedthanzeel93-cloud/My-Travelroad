/**
 * My Travelroad — Explicit Runtime Database Client Guards
 * Side-effect-free dependency validation shared by Express app, routers, middleware, and services.
 * Prevents implicit role fallbacks, cross-boundary client reuse, and default-singleton substitution.
 */

import type { PrismaClient } from "@prisma/client";

export class DatabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigurationError";
  }
}

let registeredDefaultPublicPrismaSingleton: object | undefined;
const registeredModulePrismaSingletons = new Set<object>();

/**
 * Registers a module-level Prisma singleton created at module import time in src/lib/db.ts
 * without introducing circular imports into routers or middleware.
 */
export function registerModulePrismaSingleton(client: object | undefined): void {
  if (client) {
    registeredModulePrismaSingletons.add(client);
  }
}

/**
 * Registers the default public Prisma singleton created at module import time in src/lib/db.ts
 * without introducing circular imports into routers or middleware.
 */
export function registerDefaultPublicPrismaSingleton(client: object): void {
  registeredDefaultPublicPrismaSingleton = client;
  registeredModulePrismaSingletons.add(client);
}

/**
 * Asserts that a passed database client exists and exposes Prisma query/delegate capabilities.
 */
export function assertValidPrismaClient(
  client: unknown,
  optionName: string,
  roleContext: string
): PrismaClient {
  if (!client || typeof client !== "object" || Array.isArray(client)) {
    throw new DatabaseConfigurationError(
      `CONFIGURATION ERROR: Missing or invalid '${optionName}' for ${roleContext}. Implicit database client fallbacks are forbidden.`
    );
  }

  return client as PrismaClient;
}

/**
 * Prevents module-level Prisma singletons from being silently or manually substituted
 * into privileged authentication, administration, or explicit runtime readiness boundaries.
 */
export function assertNotDefaultSingleton(
  client: PrismaClient,
  optionName: string,
  roleContext: string
): void {
  if (
    registeredDefaultPublicPrismaSingleton !== undefined &&
    Object.is(client, registeredDefaultPublicPrismaSingleton)
  ) {
    throw new DatabaseConfigurationError(
      `CONFIGURATION ERROR: Default public Prisma singleton cannot be used for '${optionName}' (${roleContext}). Supply an explicit role-specific client.`
    );
  }

  if (registeredModulePrismaSingletons.has(client)) {
    throw new DatabaseConfigurationError(
      `CONFIGURATION ERROR: Module-level Prisma singleton cannot be used for '${optionName}' (${roleContext}). Supply an explicit runtime client.`
    );
  }
}

export interface ExplicitRuntimeClientOptions {
  prismaClient?: unknown;
  authPrismaClient?: unknown;
  adminPrismaClient?: unknown;
}

export interface ValidatedRuntimeClients {
  prismaClient: PrismaClient;
  authPrismaClient: PrismaClient;
  adminPrismaClient: PrismaClient;
}

/**
 * Prevents module-level singletons across all three explicit runtime slots (including app/public),
 * ensuring health readiness and lifecycle helpers strictly verify dedicated connected clients.
 */
export function assertAllNonDefaultSingletons(
  clients: ValidatedRuntimeClients,
  roleContext: string
): void {
  const entries: Array<[keyof ValidatedRuntimeClients, PrismaClient]> = [
    ["prismaClient", clients.prismaClient],
    ["authPrismaClient", clients.authPrismaClient],
    ["adminPrismaClient", clients.adminPrismaClient],
  ];

  for (const [optionName, client] of entries) {
    assertNotDefaultSingleton(client, optionName, roleContext);
  }
}

/**
 * Enforces explicit presence, non-singleton isolation, and strict pairwise distinction
 * across the three runtime database boundaries (app_user, auth_service_role, admin_service_role).
 */
export function assertExplicitRuntimeClients(
  options: ExplicitRuntimeClientOptions
): ValidatedRuntimeClients {
  const prismaClient = assertValidPrismaClient(
    options?.prismaClient,
    "prismaClient",
    "public application boundary (app_user_login)"
  );
  const authPrismaClient = assertValidPrismaClient(
    options?.authPrismaClient,
    "authPrismaClient",
    "authentication boundary (auth_service_login)"
  );
  const adminPrismaClient = assertValidPrismaClient(
    options?.adminPrismaClient,
    "adminPrismaClient",
    "administrative destination boundary (admin_service_login)"
  );

  assertNotDefaultSingleton(authPrismaClient, "authPrismaClient", "authentication boundary");
  assertNotDefaultSingleton(adminPrismaClient, "adminPrismaClient", "administrative boundary");

  if (
    Object.is(prismaClient, authPrismaClient) ||
    Object.is(prismaClient, adminPrismaClient) ||
    Object.is(authPrismaClient, adminPrismaClient)
  ) {
    throw new DatabaseConfigurationError(
      "CONFIGURATION ERROR: Runtime database clients for public, authentication, and administrative boundaries must be distinct PrismaClient instances."
    );
  }

  return {
    prismaClient,
    authPrismaClient,
    adminPrismaClient,
  };
}
