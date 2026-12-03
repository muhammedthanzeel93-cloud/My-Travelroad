/**
 * My Travelroad — Bounded Readiness Probe Helpers
 * Side-effect-free probe execution primitives enforcing strict timeout bounds,
 * timer cleanup, late-rejection containment, and non-singleton runtime clients.
 */

import type { PrismaClient } from "@prisma/client";
import {
  DatabaseConfigurationError,
  assertNotDefaultSingleton,
  assertValidPrismaClient,
} from "./runtime-clients";

export const DEFAULT_READINESS_PROBE_TIMEOUT_MS = 3000;
export const MIN_READINESS_PROBE_TIMEOUT_MS = 100;
export const MAX_READINESS_PROBE_TIMEOUT_MS = 30_000;

/**
 * Error raised when a readiness probe exceeds its configured bounded execution budget.
 */
export class ReadinessProbeTimeoutError extends Error {
  public readonly code = "READINESS_PROBE_TIMEOUT";
  public readonly probeLabel: string;
  public readonly timeoutMs: number;

  constructor(probeLabel: string, timeoutMs: number) {
    super(`Readiness probe '${probeLabel}' timed out after ${timeoutMs}ms`);
    this.name = "ReadinessProbeTimeoutError";
    this.probeLabel = probeLabel;
    this.timeoutMs = timeoutMs;
  }
}

export interface ReadinessProbeOutcome {
  label: string;
  ok: boolean;
  timedOut: boolean;
  error?: unknown;
}

export interface ReadinessPingableStore {
  ping: () => Promise<boolean>;
}

/**
 * Validates and returns a bounded integer readiness timeout in milliseconds.
 */
export function parseReadinessTimeoutMs(
  value: unknown,
  fieldName = "readinessTimeoutMs"
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < MIN_READINESS_PROBE_TIMEOUT_MS ||
    value > MAX_READINESS_PROBE_TIMEOUT_MS
  ) {
    throw new DatabaseConfigurationError(
      `CONFIGURATION ERROR: '${fieldName}' must be an integer between ${MIN_READINESS_PROBE_TIMEOUT_MS} and ${MAX_READINESS_PROBE_TIMEOUT_MS} milliseconds.`
    );
  }
  return value;
}

/**
 * Executes an async operation with a strict upper bound, always clearing its timer
 * and swallowing post-timeout rejections so late failures never become unhandled rejections.
 */
export async function runWithBoundedTimeout<T>(
  probeLabel: string,
  timeoutMs: number,
  operation: () => Promise<T>
): Promise<T> {
  const boundedMs = parseReadinessTimeoutMs(timeoutMs, probeLabel);

  let operationPromise: Promise<T>;
  try {
    operationPromise = Promise.resolve(operation());
  } catch (syncError) {
    operationPromise = Promise.reject(syncError);
  }
  // Attach no-op catch handler before racing so late rejections after timeout expiry never go unhandled.
  operationPromise.catch(() => {});

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ReadinessProbeTimeoutError(probeLabel, boundedMs));
    }, boundedMs);
    timer.unref?.();
  });

  try {
    return await Promise.race([operationPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Executes a bounded read-only SELECT 1 probe against an explicit non-singleton PrismaClient.
 */
export async function probePostgresReadiness(
  client: PrismaClient,
  probeLabel: string,
  timeoutMs: number
): Promise<ReadinessProbeOutcome> {
  const validatedClient = assertValidPrismaClient(
    client,
    probeLabel,
    "database readiness probe"
  );
  assertNotDefaultSingleton(
    validatedClient,
    probeLabel,
    "database readiness probe"
  );

  try {
    await runWithBoundedTimeout(probeLabel, timeoutMs, () =>
      validatedClient.$queryRaw`SELECT 1`
    );
    return { label: probeLabel, ok: true, timedOut: false };
  } catch (error) {
    return {
      label: probeLabel,
      ok: false,
      timedOut: error instanceof ReadinessProbeTimeoutError,
      error,
    };
  }
}

/**
 * Executes a bounded PING probe against a Redis session store interface.
 */
export async function probeRedisReadiness(
  sessionStore: ReadinessPingableStore,
  timeoutMs: number
): Promise<ReadinessProbeOutcome> {
  if (!sessionStore || typeof sessionStore.ping !== "function") {
    throw new DatabaseConfigurationError(
      "CONFIGURATION ERROR: Redis readiness probe requires a valid sessionStore exposing ping()."
    );
  }

  try {
    const alive = await runWithBoundedTimeout("redis", timeoutMs, () =>
      sessionStore.ping()
    );
    if (!alive) {
      return {
        label: "redis",
        ok: false,
        timedOut: false,
        error: new Error("Redis readiness ping returned false"),
      };
    }
    return { label: "redis", ok: true, timedOut: false };
  } catch (error) {
    return {
      label: "redis",
      ok: false,
      timedOut: error instanceof ReadinessProbeTimeoutError,
      error,
    };
  }
}
