import { PrismaClient, Prisma } from "@prisma/client";

/**
 * Explicit Prisma Client log levels.
 * Restricts logging strictly to errors and warnings to prevent sensitive query parameters from leaking.
 */
export const PRISMA_LOG_CONFIG: Prisma.LogLevel[] = ["error", "warn"];

declare global {
  // eslint-disable-next-line no-var
  var prisma: PrismaClient | undefined;
  // eslint-disable-next-line no-var
  var authPrisma: PrismaClient | undefined;
  // eslint-disable-next-line no-var
  var adminPrisma: PrismaClient | undefined;
}

/**
 * Instantiates a PrismaClient bound to an optional role-specific datasource URL
 * while inheriting centralized PRISMA_LOG_CONFIG.
 */
export function createPrismaClient(datasourceUrl?: string): PrismaClient {
  return new PrismaClient({
    log: PRISMA_LOG_CONFIG,
    ...(datasourceUrl ? { datasources: { db: { url: datasourceUrl } } } : {}),
  });
}

function resolveRolePrismaClient(
  roleUrlRaw: string | undefined,
  globalKey: "authPrisma" | "adminPrisma",
  fallbackClient: PrismaClient
): PrismaClient {
  const trimmedRoleUrl = roleUrlRaw?.trim();
  const baseUrl = process.env.DATABASE_URL?.trim();
  if (!trimmedRoleUrl || trimmedRoleUrl === baseUrl) {
    return fallbackClient;
  }

  const existing = globalThis[globalKey];
  if (existing) {
    return existing;
  }

  const client = createPrismaClient(trimmedRoleUrl);
  if (process.env.NODE_ENV !== "production") {
    globalThis[globalKey] = client;
  }
  return client;
}

export const prisma = globalThis.prisma ?? createPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalThis.prisma = prisma;
}

export const authPrisma = resolveRolePrismaClient(
  process.env.DATABASE_AUTH_URL,
  "authPrisma",
  prisma
);

export const adminPrisma = resolveRolePrismaClient(
  process.env.DATABASE_ADMIN_URL,
  "adminPrisma",
  prisma
);

export const db = prisma;

function getUniqueActiveClients(): PrismaClient[] {
  return Array.from(new Set([prisma, authPrisma, adminPrisma]));
}

/**
 * Database Lifecycle Management Helpers
 */

function parseDbUser(urlStr: string): string {
  try {
    return new URL(urlStr).username || "";
  } catch {
    return "";
  }
}

/**
 * Enforces fail-closed role pool separation when running in production.
 * Retains single-URL fallback in development and test environments.
 */
export function assertProductionRolePoolsConfigured(
  sourceEnv: Record<string, string | undefined> = process.env
): void {
  if (sourceEnv.NODE_ENV !== "production") {
    return;
  }

  const baseUrl = sourceEnv.DATABASE_URL?.trim();
  const authUrl = sourceEnv.DATABASE_AUTH_URL?.trim();
  const adminUrl = sourceEnv.DATABASE_ADMIN_URL?.trim();
  const directUrl = sourceEnv.DIRECT_URL?.trim();

  if (!baseUrl || !authUrl || !adminUrl || !directUrl) {
    throw new Error(
      "PRODUCTION DATABASE CONFIGURATION ERROR: DATABASE_URL, DATABASE_AUTH_URL, DATABASE_ADMIN_URL, and DIRECT_URL must all be explicitly configured in production."
    );
  }

  if (authUrl === baseUrl || adminUrl === baseUrl || adminUrl === authUrl) {
    throw new Error(
      "PRODUCTION DATABASE CONFIGURATION ERROR: Role-specific connection URLs (DATABASE_URL, DATABASE_AUTH_URL, DATABASE_ADMIN_URL) must be distinct in production."
    );
  }

  const baseUser = parseDbUser(baseUrl);
  const authUser = parseDbUser(authUrl);
  const adminUser = parseDbUser(adminUrl);
  if (
    (baseUser && authUser && baseUser === authUser) ||
    (baseUser && adminUser && baseUser === adminUser) ||
    (authUser && adminUser && authUser === adminUser)
  ) {
    throw new Error(
      "PRODUCTION DATABASE CONFIGURATION ERROR: DATABASE_URL, DATABASE_AUTH_URL, and DATABASE_ADMIN_URL must authenticate as distinct database roles in production."
    );
  }
}

/**
 * Explicitly connects all active role-separated Prisma Clients to the database.
 */
export async function connectDatabase(): Promise<void> {
  assertProductionRolePoolsConfigured(process.env);
  await Promise.all(getUniqueActiveClients().map((client) => client.$connect()));
}

/**
 * Gracefully disconnects all active role-separated Prisma Clients and closes pools.
 */
export async function disconnectDatabase(): Promise<void> {
  await Promise.all(
    getUniqueActiveClients().map((client) => client.$disconnect())
  );
}

/**
 * Executes a lightweight readiness probe (SELECT 1) against PostgreSQL.
 * Returns true if connected, false otherwise.
 */
export async function checkDatabaseHealth(): Promise<boolean> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

/**
 * Probes PostGIS extension availability on the active PostgreSQL connection.
 */
export async function checkPostgisHealth(
  client: PrismaClient = prisma
): Promise<{ available: boolean; version?: string }> {
  try {
    const rows = await client.$queryRaw<Array<{ version: string }>>`
      SELECT PostGIS_Version() AS version
    `;
    return {
      available: Boolean(rows[0]?.version),
      version: rows[0]?.version,
    };
  } catch {
    return { available: false };
  }
}

/**
 * Spatial Types & Coordinate Interfaces
 */

export interface Coordinates {
  longitude: number;
  latitude: number;
}

export interface BoundingBox {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

/**
 * Validates WGS 84 (EPSG:4326) coordinate bounds.
 * Longitude: [-180, 180]
 * Latitude: [-90, 90]
 * Explicitly rejects NaN, Infinity, -Infinity, and non-number types.
 */
export function validateCoordinates(lon: number, lat: number): boolean {
  if (typeof lon !== "number" || typeof lat !== "number") return false;
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return false;
  return lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90;
}

/**
 * Validates BoundingBox boundaries.
 * All coordinates must be finite numbers within standard geographic limits:
 * - minLat and maxLat must be in [-90, 90], and minLat <= maxLat.
 * - minLon and maxLon must be in [-180, 180].
 * Note: If minLon > maxLon, the box crosses the antimeridian (-180Â° / 180Â°).
 */
export function validateBoundingBox(box: BoundingBox): boolean {
  if (!box || typeof box !== "object") return false;
  const { minLon, minLat, maxLon, maxLat } = box;

  if (
    typeof minLon !== "number" ||
    typeof minLat !== "number" ||
    typeof maxLon !== "number" ||
    typeof maxLat !== "number"
  ) {
    return false;
  }

  if (
    !Number.isFinite(minLon) ||
    !Number.isFinite(minLat) ||
    !Number.isFinite(maxLon) ||
    !Number.isFinite(maxLat)
  ) {
    return false;
  }

  if (minLat < -90 || maxLat > 90 || minLat > maxLat) {
    return false;
  }

  if (minLon < -180 || minLon > 180 || maxLon < -180 || maxLon > 180) {
    return false;
  }

  return true;
}

/**
 * Formats longitude and latitude into a PostGIS Well-Known Text (WKT) POINT representation.
 * Standard PostGIS axis order is POINT(longitude latitude).
 */
export function toPointWkt(lon: number, lat: number): string {
  if (!validateCoordinates(lon, lat)) {
    throw new Error(
      `Invalid WGS 84 coordinates: lon=${lon}, lat=${lat}. Longitude must be in [-180, 180], latitude in [-90, 90], and both must be finite numbers.`
    );
  }
  return `POINT(${lon} ${lat})`;
}

/**
 * Checks whether a bounding box crosses the International Date Line (antimeridian).
 * When minLon > maxLon, the bounding box crosses 180Â° / -180Â°.
 */
export function crossesAntimeridian(box: BoundingBox): boolean {
  if (!validateBoundingBox(box)) {
    throw new Error(
      `Invalid bounding box provided to crossesAntimeridian: [${box?.minLon}, ${box?.minLat}, ${box?.maxLon}, ${box?.maxLat}]`
    );
  }
  return box.minLon > box.maxLon;
}

/**
 * Generates bounding box envelope coordinates for spatial queries.
 * If box crosses the antimeridian (minLon > maxLon), it splits into two envelopes:
 * 1. [minLon, minLat, 180, maxLat] (Eastern hemisphere segment)
 * 2. [-180, minLat, maxLon, maxLat] (Western hemisphere segment)
 */
export function getBoundingBoxEnvelopes(box: BoundingBox): BoundingBox[] {
  if (!validateBoundingBox(box)) {
    throw new Error(
      `Invalid bounding box coordinates: minLon=${box?.minLon}, minLat=${box?.minLat}, maxLon=${box?.maxLon}, maxLat=${box?.maxLat}. Latitudes must be in [-90, 90] with minLat <= maxLat, and longitudes in [-180, 180].`
    );
  }

  if (crossesAntimeridian(box)) {
    return [
      { minLon: box.minLon, minLat: box.minLat, maxLon: 180, maxLat: box.maxLat },
      { minLon: -180, minLat: box.minLat, maxLon: box.maxLon, maxLat: box.maxLat },
    ];
  }

  return [box];
}

/**
 * Safe Parameterized Spatial Query Builders using Prisma.sql
 * Prevents SQL injection by using parameterized templates.
 */

/**
 * Generates a parameterized PostGIS ST_SetSRID(ST_MakePoint(lon, lat), 4326)::geography expression.
 */
export function createPointGeographySql(lon: number, lat: number): Prisma.Sql {
  if (!validateCoordinates(lon, lat)) {
    throw new Error(`Invalid WGS 84 coordinates: lon=${lon}, lat=${lat}`);
  }
  return Prisma.sql`ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326)::geography`;
}

/**
 * Generates a parameterized PostGIS spatial bounding box condition using ST_MakeEnvelope.
 * Handles single or antimeridian-split envelopes safely using Prisma.join and Prisma.sql.
 */
export function createBoundingBoxWhereClause(
  box: BoundingBox,
  columnExpression: Prisma.Sql = Prisma.sql`dl.public_coordinates`
): Prisma.Sql {
  const envelopes = getBoundingBoxEnvelopes(box);

  if (envelopes.length === 1) {
    const env = envelopes[0];
    return Prisma.sql`ST_Intersects(${columnExpression}, ST_MakeEnvelope(${env.minLon}, ${env.minLat}, ${env.maxLon}, ${env.maxLat}, 4326)::geography)`;
  }

  // Antimeridian crossing: OR condition across both envelopes
  const conditions = envelopes.map(
    (env) =>
      Prisma.sql`ST_Intersects(${columnExpression}, ST_MakeEnvelope(${env.minLon}, ${env.minLat}, ${env.maxLon}, ${env.maxLat}, 4326)::geography)`
  );

  return Prisma.sql`(${Prisma.join(conditions, " OR ")})`;
}
