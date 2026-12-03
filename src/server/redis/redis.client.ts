/**
 * My Travelroad — Redis Client Factory & Lifecycle Management
 * Supports Standalone, Sentinel, Cluster, and TLS configurations.
 * References: docs/architecture/api-architecture.md Section 6.3
 */

import Redis, { Redis as RedisInstance, RedisOptions } from "ioredis";
import { env } from "../../config/env";
import { raceWithTimeout } from "../../lib/timeout";

export const DEFAULT_REDIS_DISCONNECT_TIMEOUT_MS = 2000;

export interface RedisDisconnectOptions {
  timeoutMs?: number;
}

let singletonRedisClient: RedisInstance | null = null;

/**
 * Creates a configured Redis client instance based on application environment settings.
 */
export function createRedisClient(overrides: Partial<RedisOptions> = {}): RedisInstance {
  const isTest = process.env.NODE_ENV === "test";

  // In automated test environments without explicit REDIS_URL or USE_REAL_REDIS,
  // utilize in-memory mock client to prevent ECONNREFUSED socket errors
  if (isTest && !process.env.REDIS_URL && !process.env.USE_REAL_REDIS) {
    try {
      const RedisMock = require("ioredis-mock");
      const mockClient = new RedisMock() as RedisInstance;
      return mockClient;
    } catch {
      // Fall through to standard Redis client if mock cannot be instantiated
    }
  }

  const sharedOptions: Partial<RedisOptions> = {
    maxRetriesPerRequest: 1,
    lazyConnect: true,
    ...(env.REDIS_KEY_PREFIX ? { keyPrefix: env.REDIS_KEY_PREFIX } : {}),
    retryStrategy(times) {
      if (times > 3) return null; // Stop retrying after 3 attempts; ensureConnection re-attempts on demand
      return Math.min(times * 100, 1000);
    },
  };

  let client: RedisInstance;

  // 1. Connection via explicit URL (e.g., in cloud or staging environments)
  if (env.REDIS_URL) {
    const useTls =
      env.REDIS_TLS_ENABLED || env.REDIS_URL.toLowerCase().startsWith("rediss://");
    client = new Redis(env.REDIS_URL, {
      ...sharedOptions,
      ...(useTls ? { tls: {} } : {}),
      ...overrides,
    });
  } else if (env.REDIS_SENTINEL_HOSTS && env.REDIS_SENTINEL_MASTER) {
    // 2. Redis Sentinel High-Availability Topology
    const sentinels = env.REDIS_SENTINEL_HOSTS.split(",").map((entry) => {
      const [host, portStr] = entry.trim().split(":");
      return { host, port: portStr ? parseInt(portStr, 10) : 26379 };
    });

    client = new Redis({
      sentinels,
      name: env.REDIS_SENTINEL_MASTER,
      password: env.REDIS_PASSWORD || undefined,
      ...(env.REDIS_TLS_ENABLED ? { tls: {}, sentinelTLS: {} } : {}),
      ...sharedOptions,
      ...overrides,
    });
  } else {
    // 3. Standalone Redis Instance
    const options: RedisOptions = {
      host: env.REDIS_HOST,
      port: env.REDIS_PORT,
      password: env.REDIS_PASSWORD || undefined,
      tls: env.REDIS_TLS_ENABLED ? {} : undefined,
      ...sharedOptions,
      ...overrides,
    };

    client = new Redis(options);
  }

  // Prevent unhandled error event crashes when connection drops or fails;
  // individual operations will reject and be caught by handleRedisError
  client.on("error", () => {});

  return client;
}

/**
 * Retrieves or initializes the shared singleton Redis client.
 */
export function getRedisClient(): RedisInstance {
  if (!singletonRedisClient) {
    singletonRedisClient = createRedisClient();
  }
  return singletonRedisClient;
}

/**
 * Returns the active singleton Redis client reference, if initialized.
 */
export function getActiveSingletonRedisClient(): RedisInstance | null {
  return singletonRedisClient;
}

/**
 * Closes a specific Redis client gracefully via bounded quit(), falling back
 * to disconnect() if quit() times out or rejects, while rethrowing any failure.
 */
export async function disconnectRedisClient(
  client: RedisInstance | null | undefined,
  options: RedisDisconnectOptions = {}
): Promise<void> {
  if (!client || client.status === "end") {
    return;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_REDIS_DISCONNECT_TIMEOUT_MS;

  if (client.status === "wait" && typeof client.disconnect === "function") {
    client.disconnect();
    return;
  }

  let gracefulError: unknown = null;
  if (typeof client.quit === "function") {
    try {
      await raceWithTimeout(
        () => Promise.resolve(client.quit()),
        timeoutMs,
        () => new Error(`Redis graceful quit timed out after ${timeoutMs}ms`)
      );
      return;
    } catch (err) {
      gracefulError = err;
    }
  }

  let fallbackError: unknown = null;
  if (typeof client.disconnect === "function") {
    try {
      client.disconnect();
    } catch (err) {
      fallbackError = err;
    }
  }

  if (gracefulError !== null) {
    throw gracefulError instanceof Error
      ? gracefulError
      : new Error(String(gracefulError));
  }
  if (fallbackError !== null) {
    throw fallbackError instanceof Error
      ? fallbackError
      : new Error(String(fallbackError));
  }
}

/**
 * Gracefully disconnects the shared singleton Redis client.
 */
export async function disconnectRedis(
  options: RedisDisconnectOptions = {}
): Promise<void> {
  const target = singletonRedisClient;
  singletonRedisClient = null;
  if (!target) {
    return;
  }
  await disconnectRedisClient(target, options);
}
