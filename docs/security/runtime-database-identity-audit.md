# My Travelroad — Application Runtime Database Identity & Least-Privilege Audit (TASK 02-B2-A)

- **Repository:** `muhammedthanzeel93-cloud/My-Travelroad`
- **Audited Branch:** `feat/task-12-destination-verification`
- **Audited Baseline Commit:** `91f7bac6ea12aae45f5664c2eeafc62ed99199e2` (`main` untouched at `99b117c7c6ee79b0c3778879bc32580d8dde00b8`)
- **Audit Mode:** Strictly read-only static source, SQL migration, configuration, and CI test inspection
- **Deliverable Path:** [`docs/security/runtime-database-identity-audit.md`](../../docs/security/runtime-database-identity-audit.md)

---

## 1. Executive Summary

PostgreSQL database hardening (Phases 4–6) established four non-login capability group roles (`app_user`, `auth_service_role`, `admin_service_role`, `audit_maintenance_role`), four runtime `LOGIN` identities (`app_user_login`, `auth_service_login`, `admin_service_login`, `audit_maintenance_login`), and one unpooled DDL/object owner (`migration_owner`). At the database catalog layer, SQL-level verification ([`tests/sql/roles/`](../../tests/sql/roles/role_app_user.sql)) confirms that each `LOGIN` role enforces its object and column boundaries in isolated `psql` sessions.

At the **Node.js / Express / Prisma application layer**, enforcement is **only partially complete (Conditional Pass in strictly valid `NODE_ENV=production` bootstrap; Fail / Untested across non-production fallbacks, router factory isolation, audit maintenance, and PG integration tests)**:

- **What works cleanly in production bootstrap (`NODE_ENV=production`):** [`src/server/index.ts`](../../src/server/index.ts#L18-L45) calls `connectDatabase()`, validating [`validateProductionPostgresEnvironment`](../../src/config/postgres-url.ts#L262-L465) before injecting distinct `prisma`, `authPrisma`, and `adminPrisma` clients into `createApp()`. Runtime application code never opens a client using `DIRECT_URL` (`migration_owner`), Prisma query logging is suppressed via `PRISMA_LOG_CONFIG = ["error", "warn"]`, and public destination discovery queries ([`src/server/destinations/destination.service.ts`](../../src/server/destinations/destination.service.ts#L293-L788)) strictly project coordinates through `v_public_destination_locations`.
- **Where application enforcement breaks down or lacks proof:**
  1. **Silent fallback chains (`F-01`, High):** [`resolveRolePrismaClient`](../../src/lib/db.ts#L30-L51), [`createApiRouter`](../../src/server/routes/index.ts#L23-L64), [`createAuthRouter`](../../src/server/routes/auth.routes.ts#L50-L52), [`createAdminDestinationRouter`](../../src/server/destinations/admin-destination.routes.ts#L26-L33), [`createAuthenticateMiddleware`](../../src/server/middleware/authenticate.ts#L32-L34), the exported singleton `authenticate` ([`src/server/middleware/authenticate.ts`](../../src/server/middleware/authenticate.ts#L206)), and service defaults silently coalesce missing role clients onto `prisma` (`DATABASE_URL` = `app_user_login` or a test superuser client) rather than failing closed.
  2. **Broken admin authentication fallback (`F-02`, High):** Inside [`createAdminDestinationRouter`](../../src/server/destinations/admin-destination.routes.ts#L30-L33), `authDbClient = options.authPrismaClient ?? dbClient` falls back to `adminPrismaClient` (`admin_service_login`) when `authPrismaClient` is omitted. Because `authenticate` queries `account_security_credentials` ([`authenticate.ts`](../../src/server/middleware/authenticate.ts#L86-L101)) and `admin_service_role` has **zero grants** on `account_security_credentials`, direct callers hit PostgreSQL `42501` (`503 SERVICE_UNAVAILABLE`) while unit mocks hide the failure.
  3. **Zero live least-privilege application PG integration tests (`F-03`, High):** All five PostgreSQL integration suites inject only a single `testPrisma` connected via `TEST_DATABASE_URL` (`postgres` bootstrap superuser in CI) and omit `authPrismaClient` and `adminPrismaClient`. Runtime role compliance at the Express + Prisma layer is therefore **not proved by any executed test**.
  4. **Unwired audit maintenance identity (`F-04`, High):** `audit_maintenance_login` (`DATABASE_AUDIT_URL` / `auditPrisma`) and the scheduled `audit_log_telemetry` anonymization/retention job do not exist in `src/` yet, even though `DestinationService.recordAuditLog` actively inserts `retention_expires_at` timestamps into `audit_log_telemetry`.

### Methodology & Epistemic Boundaries

Every claim in this audit strictly separates:
- **Source-Verified (Static Code / SQL Catalog):** Behavior observed directly in `src/`, `prisma/`, `tests/`, and `.github/` files read during this audit.
- **SQL-Verified (Separate Harness):** Role boundaries proved only in standalone `psql` scripts (`tests/sql/roles/role_*.sql`) executed outside Express/Prisma.
- **Mock-Verified Only:** Behavior tested only with `vi.fn()` or proxy Prisma mocks (`tests/server/app.test.ts`, `authenticate.test.ts`, `destination-privacy-view.unit.test.ts`), which do **not** validate PostgreSQL role privileges.
- **Not Implemented / Untested:** Capabilities provisioned in SQL/docs whose application routes/services or multi-role PG integration tests do not yet exist.

---

## 2. Database Client Architecture Findings

### 2.1 Configuration & Environment Validation ([`src/config/env.ts`](../../src/config/env.ts), [`src/config/postgres-url.ts`](../../src/config/postgres-url.ts), [`.env.example`](../../.env.example))

- **Canonical identity enforcement (`NODE_ENV=production` only):** [`CANONICAL_CONNECTION_IDENTITIES`](../../src/config/postgres-url.ts#L26-L31) binds:
  - `DATABASE_URL` → `app_user_login`
  - `DATABASE_AUTH_URL` → `auth_service_login`
  - `DATABASE_ADMIN_URL` → `admin_service_login`
  - `DIRECT_URL` → `migration_owner`
- [`validateProductionPostgresEnvironment`](../../src/config/postgres-url.ts#L262-L465) strictly verifies URL presence, non-loopback hosts, TLS (`sslmode=require|verify-ca|verify-full`), exact username mapping (supporting optional validated `DB_USERNAME_PREFIX` and `DB_POOLER_TENANT_ID`), distinct roles per connection, matching target database name (`DATABASE_NAME`), rejection of `NOLOGIN` capability names, rejection of superusers (`postgres`, `supabase_admin`, `rdsadmin`, `cloudsqlsuperuser`, `azure_pg_admin`), rejection of `migration_owner` in runtime URLs, and unpooled `DIRECT_URL` (`!isPooledPostgresUrl`).
- **Critical Environment Validation Gaps:**
  - `DATABASE_AUTH_URL`, `DATABASE_ADMIN_URL`, and `DIRECT_URL` are optional in [`envSchema`](../../src/config/env.ts#L178-L192), and [`.superRefine`](../../src/config/env.ts#L335-L338) returns early whenever `NODE_ENV !== "production"`. Staging or misconfigured non-production deployments running with `NODE_ENV=development` or `NODE_ENV=test` receive **zero** role-isolation or TLS/identity checks.
  - [`getActiveEnv`](../../src/config/env.ts#L417-L429) injects a hardcoded `postgres:postgres` superuser fallback URL (`postgresql://postgres:postgres@localhost:5432/mytravelroad_test?schema=public`) when `NODE_ENV === "test"` and `DATABASE_URL` is unset (`L420-423`).
  - `DATABASE_AUDIT_URL` (`audit_maintenance_login`) does not exist in `CANONICAL_CONNECTION_IDENTITIES` or `envSchema`.
  - No validation checks `connection_limit` query parameters on pooled runtime URLs.

### 2.2 Prisma Client Lifecycle & Pooling ([`src/lib/db.ts`](../../src/lib/db.ts), [`src/server/index.ts`](../../src/server/index.ts))

- **Client instantiation:** [`src/lib/db.ts`](../../src/lib/db.ts#L23-L75) exports `prisma`, `authPrisma`, `adminPrisma`, and alias `db = prisma`, all using `PRISMA_LOG_CONFIG = ["error", "warn"]` (`L8`) to avoid query-parameter log exposure. `DIRECT_URL` is never passed to any `PrismaClient` constructor in `src/`.
- **Silent single-client aliasing:** [`resolveRolePrismaClient`](../../src/lib/db.ts#L30-L51) returns `fallbackClient` (`prisma`) if `DATABASE_AUTH_URL` or `DATABASE_ADMIN_URL` is unset, whitespace, or equal to `DATABASE_URL` (`L37-39`).
- **Lifecycle & shutdown:**
  - `bootstrap()` (`src/server/index.ts:20-29`) runs `connectDatabase()` (`src/lib/db.ts:112-115`), which calls `assertProductionRolePoolsConfigured(process.env)` (`L85-107`) and `$connect()` across `getUniqueActiveClients()`.
  - `SIGTERM` / `SIGINT` handlers (`src/server/index.ts:61-108`) close the HTTP listener, invoke `disconnectDatabase()` (`src/lib/db.ts:120-124`) to drain all unique active Prisma clients, disconnect Redis, and arm a 10-second force-exit timer.
  - **Uncaught crash path weakness:** `uncaughtException` (`L110-113`), `unhandledRejection` (`L115-118`), and `bootstrap().catch()` (`L123-126`) log raw `{ error }`, `{ reason }`, and `{ err }` objects **without** `sanitizeErrorForLog()` and exit via `process.exit(1)` **without** closing database pools.
- **Health probe blind spot:** [`checkDatabaseHealth`](../../src/lib/db.ts#L130-L137) and `GET /health/ready` ([`health.routes.ts`](../../src/server/routes/health.routes.ts#L73)) execute `SELECT 1` **only** on `prisma` (`app_user_login`). Auth (`authPrisma`) and Admin (`adminPrisma`) pools are never probed for readiness.

### 2.3 Next.js UI & Seeding Bypass Analysis

- **Frontend / Next.js App Router (`src/app/**`, `src/components/**`):** Search across all frontend modules confirms **zero** imports of `@prisma/client` or `src/lib/db.ts`; admin and site pages currently use static/sample UI state only.
- **Database seed script ([`prisma/seed.ts`](../../prisma/seed.ts#L3)):** Instantiates `const prisma = new PrismaClient()` directly. Because [`prisma/schema.prisma`](../../prisma/schema.prisma#L30-L35) configures `url = env("DATABASE_URL")` and `directUrl = env("DIRECT_URL")`—and Prisma Client always uses `url` (`DATABASE_URL`), reserving `directUrl` strictly for Prisma CLI migrate commands—running `npm run db:seed` (`prisma db seed`) executes as **`app_user_login`** rather than `migration_owner` unless `DATABASE_URL` is manually overridden in the invoking shell (contradicting [`.env.example`](../../.env.example#L28-L31) comments).

---

## 3. Complete Service-to-Client Mapping

> [!NOTE]
> Under **Actual identity**, each entry distinguishes:
> - **Prod:** Enforced runtime identity when started via `bootstrap()` under `NODE_ENV=production`.
> - **Non-Prod / Fallback:** Effective identity when `NODE_ENV !== "production"` (omitted role URLs) or factory/default exports are called without explicit role clients.
> - **CI PG Tests:** Effective identity observed inside existing `npm run test:integration:pg` Vitest suites.

| Service / operation | Prisma client | Expected PostgreSQL identity | Actual identity | Result |
|---|---|---|---|---|
| **Process Liveness** `GET /health` ([`health.routes.ts:46-61`](../../src/server/routes/health.routes.ts#L46-L61)) | None | N/A | N/A (in-memory uptime) | **PASS** |
| **DB Readiness Probe** `GET /health/ready` & `checkDatabaseHealth` ([`health.routes.ts:73`](../../src/server/routes/health.routes.ts#L73), [`db.ts:130-137`](../../src/lib/db.ts#L130-L137)) | `prisma` only (`defaultPrisma` fallback) | `app_user_login` (+ health visibility into `auth_service_login` & `admin_service_login`) | **Prod:** `app_user_login` (`authPrisma` & `adminPrisma` unchecked) · **Tests:** `postgres` | **PARTIAL / GAP** (`F-08`: auth/admin pools unprobed) |
| **Authentication Middleware** `createAuthenticateMiddleware` & `authenticate` ([`authenticate.ts:32-206`](../../src/server/middleware/authenticate.ts#L32-L206)) | Parameter `dbClient` (defaults to `prisma`); exported singleton `authenticate` hardbound to `prisma` (`L206`) | `auth_service_login` (`auth_service_role`) | **Via `/auth/me` (Prod):** `auth_service_login` · **Via `/admin/*` from `createApp()` (Prod):** `auth_service_login` · **Direct `createAdminDestinationRouter` w/o `authPrismaClient`:** `admin_service_login` (`42501 -> 503` on `account_security_credentials`) · **Default `authenticate` export / omitted options:** `app_user_login` (`42501 -> 503`) · **CI PG Tests:** `postgres` | **FAIL (Misconfiguration / Fallback Risk)** (`F-01`, `F-02`) |
| **Registration** `POST /api/v1/auth/register` → `registerTouristAccount` ([`auth.routes.ts:65-90`](../../src/server/routes/auth.routes.ts#L65-L90), [`registration.service.ts:44-105`](../../src/server/services/registration.service.ts#L44-L105)) | `authPrisma` via `options.authPrismaClient ?? options.prismaClient ?? defaultPrisma` | `auth_service_login` | **Prod (`bootstrap`):** `auth_service_login` · **Fallback / omitted options:** `app_user_login` (`42501`) · **CI PG Tests:** `postgres` | **CONDITIONAL PASS** (Prod enforced; unsafe fallback `F-01`; untested `F-03`) |
| **Login & Lockout** `POST /api/v1/auth/login` → `authenticateLogin`, `recordFailedLogin`, `recordSuccessfulLogin` ([`auth.routes.ts:97-139`](../../src/server/routes/auth.routes.ts#L97-L139), [`login.service.ts:135-389`](../../src/server/services/login.service.ts#L135-L389)) | `authPrisma` via `options.authPrismaClient ?? options.prismaClient ?? defaultPrisma` | `auth_service_login` | **Prod (`bootstrap`):** `auth_service_login` · **Fallback:** `app_user_login` · **CI PG Tests:** `postgres` | **CONDITIONAL PASS** (`F-01`, `F-03`) |
| **Refresh Token Rotation** `POST /api/v1/auth/refresh` → `SessionService.rotateRefreshSession` ([`auth.routes.ts:146-187`](../../src/server/routes/auth.routes.ts#L146-L187), [`session.service.ts:48-332`](../../src/server/services/session.service.ts#L48-L332)) | `authPrisma` via `createAuthRouter` (`dbClient`); method parameter `prismaClient` has no default | `auth_service_login` | **Prod (`bootstrap`):** `auth_service_login` · **Router Fallback:** `app_user_login` · **CI PG Tests:** `postgres` | **CONDITIONAL PASS** (`F-01`, `F-03`) |
| **Logout** `POST /api/v1/auth/logout` → `SessionService.logoutSession` ([`auth.routes.ts:194-249`](../../src/server/routes/auth.routes.ts#L194-L249), [`session.service.ts:343-405`](../../src/server/services/session.service.ts#L343-L405)) | None (Redis + JWT only) | N/A | N/A | **PASS** |
| **Current Account Profile** `GET /api/v1/auth/me` ([`auth.routes.ts:256-331`](../../src/server/routes/auth.routes.ts#L256-L331)) | `authPrisma` via `dbClient` (`auth_service_login` reads `accounts`, `account_security_credentials`, `tourist_profiles`) | `auth_service_login` | **Prod (`bootstrap`):** `auth_service_login` · **Router Fallback:** `app_user_login` · **CI PG Tests:** `postgres` | **CONDITIONAL PASS** (`F-01`, `F-03`; note `auth_service_role` holds `SELECT, INSERT` on `tourist_profiles`) |
| **Public Destination Discovery** (`listPublicDestinations`, `searchDestinations`, `getPublicDestinationBySlug`, `getPublicDestinationLocation`, `getPublicDestinationMedia`, `getPublicDestinationOpeningHours` — [`destination.routes.ts`](../../src/server/destinations/destination.routes.ts), [`destination.service.ts:293-788`](../../src/server/destinations/destination.service.ts#L293-L788)) | `prisma` via `DestinationService(dbClient)` | `app_user_login` | **Prod (`bootstrap`):** `app_user_login` · **Tests:** `postgres` (if misinjected w/ `adminPrisma`, escalates to `admin_service_login`) | **CONDITIONAL PASS** (Privacy view used cleanly; untested under `app_user_login` `F-03`; `app_user` DB grants too broad `F-06`) |
| **Destination Submission** `POST /api/v1/admin/destinations` → `createDestinationDraft` ([`admin-destination.routes.ts:74-90`](../../src/server/destinations/admin-destination.routes.ts#L74-L90), [`destination.service.ts:135-288`](../../src/server/destinations/destination.service.ts#L135-L288)) | `adminPrisma` (write) + `authPrisma` (auth check) | `admin_service_login` (data) / `auth_service_login` (auth) | **Prod (`bootstrap`):** `admin_service_login` / `auth_service_login` · **Router Fallback w/o `adminPrismaClient`:** `app_user_login` · **Router Fallback w/o `authPrismaClient`:** `admin_service_login` for auth · **CI PG Tests:** `postgres` | **CONDITIONAL PASS / GAP** (`F-01`, `F-02`, `F-03`; separate public `/submissions` route does not exist yet) |
| **Destination Verification Workflows** ([`src/server/verification/`](../../src/server/verification/index.ts)) | None implemented (types & Zod schemas only) | `admin_service_login` | **N/A — Not Implemented** (`NOT_SUPPORTED` per [`task-12.2-implementation-gap-analysis.md`](../architecture/task-12.2-implementation-gap-analysis.md)) | **NOT IMPLEMENTED** |
| **Administrative Destination Management** (`listAdminDestinations`, `getAdminDestinationById`, `updateDestination`, `publishDestination`, `archiveDestination`, `upsertOpeningHours` — [`admin-destination.routes.ts:51-209`](../../src/server/destinations/admin-destination.routes.ts#L51-L209), [`destination.service.ts:794-1393`](../../src/server/destinations/destination.service.ts#L794-L1393)) | `adminPrisma` (data) + `authPrisma` (auth middleware) | `admin_service_login` (data) / `auth_service_login` (auth) | **Prod (`bootstrap`):** `admin_service_login` / `auth_service_login` · **Direct Router Fallback w/o `authPrismaClient`:** `admin_service_login` for `authenticate` (broken!) · **CI PG Tests:** `postgres` | **FAIL ON FALLBACK / UNTESTED IN PG** (`F-01`, `F-02`, `F-03`, `F-11`) |
| **Transactional Audit Logging** `DestinationService.recordAuditLog` ([`destination.service.ts:40-129`](../../src/server/destinations/destination.service.ts#L40-L129)) | `tx` inherited from `DestinationService` (`adminPrisma`) | `admin_service_login` (`INSERT` on `audit_logs` & `audit_log_telemetry`) | **Prod (`bootstrap`):** `admin_service_login` · **CI PG Tests:** `postgres` | **CONDITIONAL PASS** (`F-03`; fail-closed & error sanitization verified) |
| **Audit Telemetry Retention & PII Anonymization** (writes `retention_expires_at` in `recordAuditLog`, L64-92; SQL role `audit_maintenance_role` provisioned in Phases 4–5) | **Missing** (`auditPrisma` does not exist) | `audit_maintenance_login` | **Not Implemented in `src/`** (no `DATABASE_AUDIT_URL`, no `auditPrisma`, no purge worker) | **FAIL / MISSING** (`F-04`) |
| **CLI / Seeding** [`prisma/seed.ts:1-168`](../../prisma/seed.ts#L1-L168) | Standalone `new PrismaClient()` (`L3`) | `migration_owner` (`DIRECT_URL` per [`.env.example:28-31`](../../.env.example#L28-L31)) | Reads `schema.prisma` `url = env("DATABASE_URL")` → executes as `app_user_login` unless shell overrides `DATABASE_URL` | **FAIL (Misaligned Config)** (`F-07`) |

---

## 4. Actual Versus Expected PostgreSQL Identity

Tracing live execution paths across the application shows four distinct identity-resolution modes:

1. **Production Entrypoint (`src/server/index.ts:21-44` under `NODE_ENV=production`):**
   - `bootstrap()` runs `connectDatabase()`, invoking `assertProductionRolePoolsConfigured(process.env)`. Startup aborts if any of `DATABASE_URL`, `DATABASE_AUTH_URL`, `DATABASE_ADMIN_URL`, or `DIRECT_URL` is missing, reuses an identity, uses `migration_owner`/superuser/`NOLOGIN`, mismatches DB names, uses insecure `sslmode`, or points `DIRECT_URL` to a pooler.
   - Because `DATABASE_AUTH_URL !== DATABASE_URL` and `DATABASE_ADMIN_URL !== DATABASE_URL` at startup, `resolveRolePrismaClient()` instantiates separate `authPrisma` (`auth_service_login`) and `adminPrisma` (`admin_service_login`) pools alongside `prisma` (`app_user_login`), and injects all three into `createApp()`.
2. **Non-Production Entrypoint (`NODE_ENV=development` or `NODE_ENV=test`):**
   - `validateProductionPostgresEnvironment()` is bypassed in both `env.ts:336-338` and `db.ts:88-90`.
   - Omitting `DATABASE_AUTH_URL` or `DATABASE_ADMIN_URL` causes `resolveRolePrismaClient()` (`src/lib/db.ts:37-39`) to alias `authPrisma === prisma` and `adminPrisma === prisma`. Even `NODE_ENV=test` without `DATABASE_URL` falls back to `postgresql://postgres:postgres@localhost:5432/mytravelroad_test?schema=public` (`src/config/env.ts:420-423`).
3. **Direct Router / Middleware / Service Instantiation:**
   - Calling `createApp({ prismaClient })`, `createApiRouter({ prismaClient })`, `createAuthRouter()`, `createAdminDestinationRouter({ prismaClient: adminPrisma })`, `authenticate` (`src/server/middleware/authenticate.ts:206`), `registerTouristAccount()`, `authenticateLogin()`, or `new DestinationService()` without passing explicit role clients silently falls back via `??` / default parameters (`src/server/routes/index.ts:40,58-59`, `auth.routes.ts:52`, `admin-destination.routes.ts:30-31`, `authenticate.ts:33`).
4. **Migration vs. Seed vs. Runtime Boundary:**
   - **Positive finding:** Zero runtime files in `src/` import or instantiate a `PrismaClient` using `process.env.DIRECT_URL`. `DIRECT_URL` is touched in `src/` strictly for configuration validation (`src/config/env.ts:188,344` and `src/config/postgres-url.ts:30,305`).
   - **Negative finding:** `prisma/seed.ts:3` uses `new PrismaClient()`, which resolves `env("DATABASE_URL")` rather than `env("DIRECT_URL")`.
   - **Missing identity:** `audit_maintenance_login` has no corresponding `DATABASE_AUDIT_URL` or `auditPrisma` anywhere in `src/`.

---

## 5. Least-Privilege Violations & Grant Alignment

Cross-checking Phase 4 ([`20261201000004_phase4_role_privacy_hardening`](../../prisma/migrations/20261201000004_phase4_role_privacy_hardening/migration.sql#L110-L237)), Phase 5 ([`20261201000005_phase5_role_login_separation`](../../prisma/migrations/20261201000005_phase5_role_login_separation/migration.sql#L414-L469)), Phase 3 triggers ([`20261114000003_phase3_verification_audit`](../../prisma/migrations/20261114000003_phase3_verification_audit/migration.sql#L151-L162)), and application code reveals:

1. **`admin_service_login` Executing Authentication Queries Without Privileges (`F-02`):**
   - `createAuthenticateMiddleware` (`src/server/middleware/authenticate.ts:86-101`) selects `account` joined with `securityCredentials { select: { passwordChangedAt: true } }` (`account_security_credentials`).
   - Phase 5 grants `admin_service_role` `SELECT ON accounts`, **not** `account_security_credentials` (`migration.sql:452-460`).
   - Yet [`createAdminDestinationRouter`](../../src/server/destinations/admin-destination.routes.ts#L30-L33) sets `const authDbClient = options.authPrismaClient ?? dbClient;`. Whenever `createAdminDestinationRouter` (or [`createApiRouter`](../../src/server/routes/index.ts#L55-L61)) is invoked without `authPrismaClient`, authentication on **all** `/api/v1/admin/destinations/*` routes runs under `admin_service_login` (or `app_user_login`), hitting PostgreSQL `insufficient_privilege (42501)` -> `503 Service Unavailable`.
2. **Exported `authenticate` Singleton Bound to Public `app_user_login` Client (`F-01`):**
   - [`src/server/middleware/authenticate.ts:206`](../../src/server/middleware/authenticate.ts#L206) exports `export const authenticate = createAuthenticateMiddleware(prisma);`. Because `app_user` has zero access to `accounts` and `account_security_credentials`, importing `authenticate` on any route guarantees runtime `503` failures against a hardened database.
3. **`app_user` Holds Direct `SELECT` on Draft Destinations and Verification Internals (`F-06`):**
   - Phase 4 & 5 grant `app_user` table-wide `SELECT` on `destinations`, `destination_verifications`, `verification_evidence`, and `verification_records` ([`000005/migration.sql:428-430`](../../prisma/migrations/20261201000005_phase5_role_login_separation/migration.sql#L428-L430)) with no PostgreSQL Row-Level Security (RLS) policy or published-only view.
   - Public discovery endpoints enforce `d.publication_status = 'published'` only in Node.js SQL `WHERE` clauses (`destination.service.ts:299, 446, 557, 618, 648, 684`) and only read `overall_status`/`last_audited_at` from `destination_verifications`. At the PostgreSQL role layer, a compromised/buggy query under `app_user_login` could read unpublished drafts/archived rows, curator UUIDs, internal review notes, and official reference codes in `verification_evidence` and `verification_records`.
   - `app_user` also holds `SELECT, INSERT, UPDATE, DELETE` on `saved_destinations` and `SELECT, INSERT, UPDATE` on `tourist_profiles` for endpoints not yet implemented in `src/server/`, while `GET /api/v1/auth/me` reads `tourist_profiles` using `auth_service_login`.
4. **Runtime DDL & Audit Ledger Immutability (Verified Enforced at SQL Layer, Untested via Prisma):**
   - SQL migrations revoke `CREATE ON SCHEMA public` from `PUBLIC` and all runtime roles, move all 15 tables, 2 views, and 4 trigger functions to `migration_owner`, enforce `audit_logs` append-only immutability via both `REVOKE UPDATE, DELETE` and `trg_audit_logs_immutable` (`000003/migration.sql:151-162`), and restrict `UPDATE`/`DELETE` on `audit_log_telemetry` strictly to `audit_maintenance_role`.
   - Note: `verification_records` lacks an immutability trigger in Phase 3 (`admin_service_role` currently holds `SELECT, INSERT, UPDATE` on `verification_evidence` and `verification_records`), consistent with `task-12.2-implementation-gap-analysis.md`.

---

## 6. Public Destination Privacy Findings

- **Source-Verified Projection Compliance (`src/server/destinations/destination.service.ts`):**
  - `listPublicDestinations` (`L343, L379`), `getPublicDestinationBySlug` (`L476`), `getPublicDestinationLocation` (`L586`), and `searchDestinations` (`L712, L726, L751, L755`) **exclusively** join/query `v_public_destination_locations`, never referencing the raw `destination_locations` table.
  - Phase 4 ([`20261201000004/migration.sql:11-43`](../../prisma/migrations/20261201000004_phase4_role_privacy_hardening/migration.sql#L11-L43)) defines `v_public_destination_locations` with `WITH (security_barrier = true)`, projecting `public_approximate_centroid` (or `NULL`), `public_approximate_display_name`, masked `postal_code = NULL`, `nearest_transit_hub = NULL`, and `formatted_address = NULL` whenever `is_restricted = TRUE`, and revokes `destination_locations` from `PUBLIC` and `app_user`.
- **Residual Privacy Risk Under Fallback / Miswiring:**
  - Because `DestinationService` accepts a single generic `PrismaClient` (`L34`) and exposes both public and administrative methods on the same class (`F-11`), passing `adminPrisma` or a superuser `testPrisma` cleanly executes unmasked queries if accidentally wired into public routes—removing the database-level `destination_locations` safety net (`F-01`, `F-03`).
  - Conversely, `getPublicDestinationBySlug` (`L434-498`) issues three non-transactional reads (`destination.findUnique`, `$queryRaw` on `v_public_destination_locations`, `destinationMedia.findMany`), creating a narrow snapshot-consistency window during concurrent archiving (`F-10`), though it does not expose restricted coordinates.

---

## 7. Existing Integration-Test Coverage

| Test Suite / Artifact | Connection Target & Role Used | What It Actually Verifies | Limitation for Runtime Least-Privilege Verification |
|---|---|---|---|
| [`tests/server/auth/auth-e2e.integration.test.ts`](../../tests/server/auth/auth-e2e.integration.test.ts#L102-L157) | `TEST_DATABASE_URL` (`postgres` in CI) passed as `prismaClient` only (`authPrismaClient` & `adminPrismaClient` omitted) | End-to-end HTTP registration, login, refresh, `/me`, logout, RBAC HTTP 401/403 against real PG & Redis | **Does NOT test least privilege:** runs entirely as `postgres` superuser (`F-03`); triggers silent fallback on `createApp` |
| [`tests/server/auth/login-db.integration.test.ts`](../../tests/server/auth/login-db.integration.test.ts#L54-L82) | `TEST_DATABASE_URL` (`postgres` in CI) | Real PG `authenticateLogin`, row-locking lockout, concurrent attempts | Runs as `postgres` superuser only (`F-03`) |
| [`tests/server/auth/register-db.integration.test.ts`](../../tests/server/auth/register-db.integration.test.ts#L53-L81) | `TEST_DATABASE_URL` (`postgres` in CI) | Real PG 3-table atomic signup + Proxy rollback failure injection | Runs as `postgres` superuser only (`F-03`) |
| [`tests/server/auth/refresh-db.integration.test.ts`](../../tests/server/auth/refresh-db.integration.test.ts#L50-L71) | `TEST_DATABASE_URL` (`postgres` in CI) + `ioredis-mock` | Real PG status/password-change invalidation on `rotateRefreshSession` | Runs as `postgres` superuser only (`F-03`) |
| [`tests/server/destinations/destination-management.integration.test.ts`](../../tests/server/destinations/destination-management.integration.test.ts#L117-L159) | `TEST_DATABASE_URL` (`postgres` in CI) passed as `prismaClient` only | Real PG/PostGIS CRUD, 3-tier privacy projection values, fail-closed `AUDIT_LOG_FAILURE` transaction rollback, spatial queries | Runs **both** public and admin endpoints as `postgres` superuser (`F-03`); hides `createAdminDestinationRouter` missing-`authPrismaClient` `42501` bug |
| [`tests/sql/run_verification.ts`](../../tests/sql/run_verification.ts) & [`tests/sql/roles/role_*.sql`](../../tests/sql/roles/role_app_user.sql) | 5 real PG `LOGIN` sessions (`app_user_login`, `auth_service_login`, `admin_service_login`, `audit_maintenance_login`, `migration_owner`) | Catalog ownership, grants/revocations, `v_public_destination_locations` masking, `42501` denials on cross-table/DDL/mutation attempts | Executed purely in SQL via `psql`, **outside** TypeScript / Express / Prisma query patterns |
| [`tests/server/app.test.ts`](../../tests/server/app.test.ts#L97-L265), [`db-lifecycle.test.ts`](../../tests/server/db-lifecycle.test.ts), [`authenticate.test.ts`](../../tests/server/middleware/authenticate.test.ts), [`destination-privacy-view.unit.test.ts`](../../tests/server/destinations/destination-privacy-view.unit.test.ts), [`session.integration.test.ts`](../../tests/server/auth/session.integration.test.ts) | Mocked Prisma (`vi.fn()`) / pure env string helpers | Express router delegation ordering, production URL validation strings, mocked query text assertions | **Mocked tests cannot validate real PostgreSQL privileges.** Notably, `app.test.ts:130-184` asserts fallback behavior using mocks that pass where real `admin_service_login` / `app_user_login` would fail with `42501` |

---

## 8. Missing Security Tests

Although [`.github/workflows/database-integration.yml`](../../.github/workflows/database-integration.yml#L203-L209) already generates `TEST_APP_DATABASE_URL` (`app_user_login`), `TEST_AUTH_DATABASE_URL` (`auth_service_login`), `TEST_ADMIN_DATABASE_URL` (`admin_service_login`), and `TEST_AUDIT_DATABASE_URL` (`audit_maintenance_login`), **all eight runtime application security test scenarios below are currently missing**:

1. **Incorrect Client Injection:** No test instantiates `createApp()`, `createApiRouter()`, or `createAdminDestinationRouter()` with omitted or swapped role clients (`authPrismaClient` omitted on admin router, `app_user_login` injected into auth/admin) against live PostgreSQL to assert fail-closed startup/wiring or controlled rejection.
2. **Runtime Identity Mismatch:** No integration test verifies `SELECT current_user` inside each injected app pool (`app_user_login`, `auth_service_login`, `admin_service_login`) or tests non-production detection when role URLs collapse onto a single identity.
3. **Unauthorized Cross-Service Database Access (App Layer):** No test runs `registerTouristAccount`, `authenticateLogin`, or `SessionService` with `prisma` (`app_user_login`) against PG, or runs `createAuthenticateMiddleware` with `adminPrisma` (`admin_service_login`) against PG to verify `42501` denial behavior and safe error handling.
4. **Public Access to Restricted Destination Fields Under `app_user_login`:** No live HTTP test executes `GET /api/v1/destinations/*` bound exclusively to `app_user_login` against PG (`destination-management.integration.test.ts` runs as `postgres`!) to prove End-to-End 3-tier coordinate privacy without elevated privileges.
5. **Administrative Operations Attempted Through Public Client (`app_user_login`):** No live test invokes `DestinationService` admin methods (`createDestinationDraft`, `listAdminDestinations`, `getAdminDestinationById`, `updateDestination`, `publishDestination`, `archiveDestination`, `upsertOpeningHours`) using `app_user_login` to assert PG rejection and zero unmasked leaks.
6. **Authentication Writes Attempted Through Public/Admin Clients:** No live PG test proves `app_user_login` and `admin_service_login` fail to execute `registerTouristAccount` or `authenticateLogin` writes to `accounts` and `account_security_credentials`.
7. **DDL Attempts by Runtime Identities via Prisma:** While `role_*.sql` checks DDL via `psql`, no application/Prisma integration suite verifies `$executeRaw` `CREATE TABLE` / `ALTER TABLE` / `CREATE ROLE` rejection for all runtime `PrismaClient` instances alongside app workload execution.
8. **Failure Behavior When a Required Role Client / Pool Is Unavailable:** No test validates `connectDatabase()`, `/health/ready`, or runtime behavior when `authPrisma` or `adminPrisma` is unreachable/revoked while `prisma` (`app_user_login`) stays healthy (currently `/health/ready` returns HTTP `200 OK` even if `auth_service_login` and `admin_service_login` are completely down!).

---

## 9. Critical, High, Medium, and Low Findings

**Severity Totals:** Critical: **0** · High: **4** · Medium: **5** · Low: **3** *(12 findings total)*

> [!NOTE]
> Zero **Critical** findings were observed under valid `NODE_ENV=production` `bootstrap()` execution because [`validateProductionPostgresEnvironment`](../../src/config/postgres-url.ts#L262-L465) enforces all four role URLs at startup in production. However, four **High** findings affect fallback wiring, non-bootstrap factory consumers, unimplemented audit retention, and missing PG role integration verification.

---

### High Severity Findings

#### `F-01` — Silent Role-Client Fallbacks Collapse Privilege Separation Outside Production `bootstrap()`
- **Finding ID:** `F-01`
- **Severity:** High
- **Affected file and function:**
  - [`src/lib/db.ts`](../../src/lib/db.ts#L30-L69) — `resolveRolePrismaClient`, `authPrisma`, `adminPrisma`
  - [`src/server/routes/index.ts`](../../src/server/routes/index.ts#L37-L61) — `createApiRouter`
  - [`src/server/routes/auth.routes.ts`](../../src/server/routes/auth.routes.ts#L50-L52) — `createAuthRouter`
  - [`src/server/destinations/admin-destination.routes.ts`](../../src/server/destinations/admin-destination.routes.ts#L26-L33) — `createAdminDestinationRouter`
  - [`src/server/middleware/authenticate.ts`](../../src/server/middleware/authenticate.ts#L32-L34,L206) — `createAuthenticateMiddleware`, exported `authenticate` singleton
  - [`src/server/services/registration.service.ts`](../../src/server/services/registration.service.ts#L44-L47), [`src/server/services/login.service.ts`](../../src/server/services/login.service.ts#L244-L246), [`src/server/destinations/destination.service.ts`](../../src/server/destinations/destination.service.ts#L34)
- **Evidence:**
  - `resolveRolePrismaClient()` returns `fallbackClient` (`prisma`) whenever `roleUrlRaw` is empty or equals `DATABASE_URL` (`L37-39`).
  - `createApiRouter` coalesces `options.authPrismaClient ?? options.prismaClient` (`L40`) and `options.adminPrismaClient ?? options.prismaClient` (`L58`); `createAuthRouter` (`L52`) and `createAdminDestinationRouter` (`L30-31`) fall back to `defaultPrisma` (`prisma`).
  - `src/server/middleware/authenticate.ts:206` exports `authenticate = createAuthenticateMiddleware(prisma)` bound to the public client (`app_user_login`).
- **Exploitation or operational impact:** Any entrypoint or future Next.js/CLI caller using `createApp()`, `createApiRouter()`, `createAdminDestinationRouter()`, or `authenticate` without explicit role clients—or running with `NODE_ENV !== "production"`—silently collapses role pools into one shared client. If shared with `app_user_login`, auth and admin routes fail with `503 SERVICE_UNAVAILABLE` on PG `42501`; if shared with an elevated client (`postgres`, `admin_service_login`), public discovery silently gains over-privileged database access, bypassing defense-in-depth isolation on `destination_locations` and `accounts`.
- **Recommended remediation:** Remove silent fallback from `authPrisma`/`adminPrisma` (require explicit configuration or throw explicit `ConfigurationError` when invoked in production-like/strict mode; disallow `authenticate` default export from binding to `prisma`, binding it to `authPrisma` or requiring explicit injection); make `authPrismaClient` / `adminPrismaClient` required parameters in `createApiRouter`, `createAuthRouter`, and `createAdminDestinationRouter` outside dedicated test overrides.
- **Required regression test:** Live PG integration test verifying `createApp` / `createAdminDestinationRouter` rejects missing role clients (or fails closed at startup/creation) and never silently degrades or escalates privileges onto `prismaClient`.

#### `F-02` — `createAdminDestinationRouter` Falls Back `authenticate` Onto `adminPrismaClient` When `authPrismaClient` Is Omitted
- **Finding ID:** `F-02`
- **Severity:** High
- **Affected file and function:** [`src/server/destinations/admin-destination.routes.ts`](../../src/server/destinations/admin-destination.routes.ts#L26-L33) (`createAdminDestinationRouter`) and [`src/server/middleware/authenticate.ts`](../../src/server/middleware/authenticate.ts#L86-L101) (`createAuthenticateMiddleware`)
- **Evidence:**
  - `admin-destination.routes.ts:30-31`: `const dbClient = options.prismaClient ?? defaultPrisma; const authDbClient = options.authPrismaClient ?? dbClient;`
  - `authenticate.ts:86-101`: queries `dbClient.account.findUnique` joining `securityCredentials: { select: { passwordChangedAt: true } }` (`account_security_credentials`).
  - `20261201000005/migration.sql:452-460`: `admin_service_role` holds `SELECT ON accounts`, **not** `account_security_credentials`.
  - `tests/server/app.test.ts:130-150`: explicitly tests calling `createApp({ prismaClient, adminPrismaClient })` omitting `authPrismaClient`, passing only because mocks return `securityCredentials` without checking PG grants.
- **Exploitation or operational impact:** Whenever `createAdminDestinationRouter` or `createApp({ prismaClient, adminPrismaClient })` is constructed without `authPrismaClient` against a real Phase 4/5/6 PostgreSQL instance, **every** authenticated request to `/api/v1/admin/destinations/*` attempts to read `account_security_credentials` as `admin_service_login`, throws PostgreSQL error `42501`, logs an auth error, and fails with HTTP `503 SERVICE_UNAVAILABLE`.
- **Recommended remediation:** Require `authPrismaClient` explicitly in `AdminDestinationRouterOptions` (or default `authDbClient` to `authPrisma`, failing closed if `authPrisma` is unconfigured rather than coalescing `options.authPrismaClient ?? dbClient`). Update `tests/server/app.test.ts` accordingly.
- **Required regression test:** Live PG integration test mounting `/api/v1/admin/destinations` with `admin_service_login` (`adminPrismaClient`) and `auth_service_login` (`authPrismaClient`) confirming 200 success when separate, and verifying `admin_service_login` cannot execute `authenticate`'s query on `account_security_credentials` (`42501`).

#### `F-03` — Zero PostgreSQL Integration Tests Exercise Least-Privilege Runtime `LOGIN` Identities at the Application Layer
- **Finding ID:** `F-03`
- **Severity:** High
- **Affected file and function:**
  - [`tests/server/auth/auth-e2e.integration.test.ts`](../../tests/server/auth/auth-e2e.integration.test.ts#L102-L158)
  - [`tests/server/auth/login-db.integration.test.ts`](../../tests/server/auth/login-db.integration.test.ts#L54-L82)
  - [`tests/server/auth/register-db.integration.test.ts`](../../tests/server/auth/register-db.integration.test.ts#L53-L81)
  - [`tests/server/auth/refresh-db.integration.test.ts`](../../tests/server/auth/refresh-db.integration.test.ts#L50-L71)
  - [`tests/server/destinations/destination-management.integration.test.ts`](../../tests/server/destinations/destination-management.integration.test.ts#L117-L159)
  - [`.github/workflows/database-integration.yml`](../../.github/workflows/database-integration.yml#L202-L209,L510-L516)
- **Evidence:** Although `.github/workflows/database-integration.yml:203-209` populates `TEST_APP_DATABASE_URL`, `TEST_AUTH_DATABASE_URL`, `TEST_ADMIN_DATABASE_URL`, and `TEST_AUDIT_DATABASE_URL` in CI, all five PG integration test suites instantiate a single `testPrisma` from `TEST_DATABASE_URL` (`postgres` superuser in CI), pass only `prismaClient: testPrisma` to `createApp()`, and never connect using `app_user_login`, `auth_service_login`, or `admin_service_login`.
- **Exploitation or operational impact:** Any regression introducing a missing SQL grant, cross-schema query, wrong `PrismaClient` parameter, or `destination_locations` leak on a public route goes completely undetected by `npm run test:integration:pg` because `postgres` bypasses all table, column, view, and schema permission boundaries.
- **Recommended remediation:** Keep `testPrisma` (`TEST_DATABASE_URL` / `postgres`) strictly for test fixture setup/cleanup/assertions, and instantiate dedicated `testAppPrisma` (`TEST_APP_DATABASE_URL`), `testAuthPrisma` (`TEST_AUTH_DATABASE_URL`), and `testAdminPrisma` (`TEST_ADMIN_DATABASE_URL`) clients for all `createApp()` and service calls in PG integration suites, plus add negative cross-role denial assertions.
- **Required regression test:** Multi-role PG Express + Prisma integration suite running `/destinations`, `/auth`, and `/admin/destinations` under `app_user_login`, `auth_service_login`, and `admin_service_login` in CI (`pg_suite`).

#### `F-04` — Unwired `audit_maintenance_login` Client & Missing Telemetry Retention Execution Path
- **Finding ID:** `F-04`
- **Severity:** High
- **Affected file and function:** [`src/lib/db.ts`](../../src/lib/db.ts#L1-L75), [`src/config/env.ts`](../../src/config/env.ts#L164-L192), [`src/config/postgres-url.ts`](../../src/config/postgres-url.ts#L26-L31), [`src/server/destinations/destination.service.ts`](../../src/server/destinations/destination.service.ts#L64-L92) (`recordAuditLog`)
- **Evidence:**
  - `DestinationService.recordAuditLog` inserts `actor_email`, `ip_address`, `user_agent`, and `retention_expires_at` (`now + 365 days`) into `audit_log_telemetry` (`L64-92`).
  - Phases 4–5 ([`000004/migration.sql:188-198`](../../prisma/migrations/20261201000004_phase4_role_privacy_hardening/migration.sql#L188-L198), [`000005/migration.sql:414-420`](../../prisma/migrations/20261201000005_phase5_role_login_separation/migration.sql#L414-L420)) created `audit_maintenance_role` / `audit_maintenance_login` specifically for telemetry PII anonymization and expiry deletion.
  - However, `src/config/postgres-url.ts`, `src/config/env.ts`, and `src/lib/db.ts` have **no** `DATABASE_AUDIT_URL` or `auditPrisma`, and `src/` contains **no** retention sweep service.
- **Exploitation or operational impact:** Personally identifiable telemetry (`actor_email`, `ip_address`, `user_agent`) written to `audit_log_telemetry` cannot expire automatically via an isolated application worker, risking GDPR/data-retention non-compliance—or tempting operators to grant `UPDATE`/`DELETE` on `audit_log_telemetry` to `admin_service_role` or `migration_owner` instead of implementing a dedicated `auditPrisma` pool.
- **Recommended remediation:** Add optional/scheduled `DATABASE_AUDIT_URL` validation mapping strictly to `audit_maintenance_login` in `postgres-url.ts` / `env.ts`, export `auditPrisma` (without fallback to `prisma` or `adminPrisma`) in `src/lib/db.ts`, and implement the scheduled anonymization/retention job using `auditPrisma`.
- **Required regression test:** PG integration test invoking the retention sweep under `audit_maintenance_login` (`TEST_AUDIT_DATABASE_URL`) verifying expired `audit_log_telemetry` anonymization/purge + sweep `audit_logs` insert, and rejecting `audit_maintenance_login` access to `accounts`, `destinations`, or `audit_log_telemetry INSERT`.

---

### Medium Severity Findings

#### `F-05` — Role/TLS/Identity Guards Skipped Outside `NODE_ENV=production` & Hardcoded `postgres` Default in Test Config
- **Finding ID:** `F-05`
- **Severity:** Medium
- **Affected file and function:** [`src/config/env.ts`](../../src/config/env.ts#L335-L355,L417-L429) (`envSchema.superRefine`, `getActiveEnv`) and [`src/lib/db.ts`](../../src/lib/db.ts#L85-L107) (`assertProductionRolePoolsConfigured`)
- **Evidence:** Both `envSchema.superRefine` (`L336-338`) and `assertProductionRolePoolsConfigured` (`L88-90`) immediately `return` whenever `NODE_ENV !== "production"`. Meanwhile `getActiveEnv` (`L420-423`) falls back to `postgresql://postgres:postgres@localhost:5432/mytravelroad_test?schema=public` when `NODE_ENV === "test"` and `DATABASE_URL` is omitted.
- **Exploitation or operational impact:** Deployed staging/preview instances running under `NODE_ENV=development` (or misconfigured `NODE_ENV`) silently accept superuser credentials (`postgres`), `migration_owner` as a runtime identity, missing TLS, mismatched DB targets, or missing role-separated URLs. In test mode, code importing `src/lib/db.ts` without `DATABASE_URL` gets a client pointed at `postgres:postgres`.
- **Recommended remediation:** Enforce non-superuser and non-`migration_owner` runtime checks on all non-loopback PostgreSQL URLs regardless of `NODE_ENV`; enforce explicit `DATABASE_AUTH_URL` / `DATABASE_ADMIN_URL` whenever `STRICT_DB_ROLE_ISOLATION=true` (staging opt-in); and replace the `postgres:postgres` test fallback in `getActiveEnv` with a non-privileged sentinel (`no_fallback`) for offline unit tests.
- **Required regression test:** Unit tests in [`tests/server/db-lifecycle.test.ts`](../../tests/server/db-lifecycle.test.ts) confirming non-loopback URLs reject `postgres` / `migration_owner` even when `NODE_ENV=development`, and `STRICT_DB_ROLE_ISOLATION=true` enforces full 4-URL validation.

#### `F-06` — Overly Broad `SELECT` Grants to `app_user` on `destinations` and Verification Internal Tables
- **Finding ID:** `F-06`
- **Severity:** Medium
- **Affected file and function:** [`prisma/migrations/20261201000004_phase4_role_privacy_hardening/migration.sql`](../../prisma/migrations/20261201000004_phase4_role_privacy_hardening/migration.sql#L121-L126) & [`20261201000005_phase5_role_login_separation/migration.sql`](../../prisma/migrations/20261201000005_phase5_role_login_separation/migration.sql#L428-L433); consumed by [`src/server/destinations/destination.service.ts`](../../src/server/destinations/destination.service.ts#L293-L788)
- **Evidence:** `app_user` holds direct `SELECT` on `destinations`, `destination_verifications`, `verification_evidence`, and `verification_records` with zero PostgreSQL Row-Level Security (RLS) policies or `published`-only views. In contrast, public queries in `destination.service.ts` rely on SQL `WHERE d.publication_status = 'published'` filters and read only `overall_status` and `last_audited_at` from `destination_verifications` (`L376, L442`).
- **Exploitation or operational impact:** If a future query regression or injection flaw occurs under `app_user_login`, the database role permits reading unpublished (`draft`) or `archived` destinations as well as internal `verification_evidence` (`notes`, `document_url`, `official_reference_code`, `submitted_by`) and `verification_records` auditor notes/UUIDs.
- **Recommended remediation:** Create `security_barrier` views exposing only `publication_status = 'published'` destination columns (`v_public_destinations`) and public aggregate verification summary fields (`v_public_destination_verifications`), and revoke raw `SELECT` on `destinations`, `destination_verifications`, `verification_evidence`, and `verification_records` from `app_user` (and audit `saved_destinations`/`tourist_profiles` grants when those endpoints are built).
- **Required regression test:** SQL role isolation check (`role_app_user.sql`) + PG public route test verifying `app_user_login` receives `42501` if querying `destinations` (`draft`/`archived`) or `verification_evidence` directly.

#### `F-07` — `prisma/seed.ts` Connects via `DATABASE_URL` (`app_user_login`) Instead of `DIRECT_URL` (`migration_owner`)
- **Finding ID:** `F-07`
- **Severity:** Medium
- **Affected file and function:** [`prisma/seed.ts`](../../prisma/seed.ts#L3-L155), [`prisma/schema.prisma`](../../prisma/schema.prisma#L30-L35), [`.env.example`](../../.env.example#L28-L31)
- **Evidence:** `prisma/seed.ts:3` initializes `new PrismaClient()`, which Prisma binds to `datasource db { url = env("DATABASE_URL") }` (`schema.prisma:32`). `.env.example:28-31` documents `DIRECT_URL` as *"for Prisma Migrate and db:seed"*, yet `seed.ts` writes to `accounts` and `destination_categories` and counts rows in `account_security_credentials`, `tourist_profiles`, and `saved_destinations` (`L12-155`), none of which `app_user_login` (`DATABASE_URL`) is permitted to access or mutate (`42501`).
- **Exploitation or operational impact:** Running `npm run db:seed` against an isolated/hardened environment using standard `.env` fails (`permission denied for table accounts`), or pushes engineers to temporarily overwrite `DATABASE_URL` with `migration_owner` / `postgres` credentials—risking credential leakage or running application processes under DDL owner rights.
- **Recommended remediation:** Update `prisma/seed.ts` (outside the read-only scope of this audit) to require `DIRECT_URL` explicitly via `new PrismaClient({ datasources: { db: { url: directUrl } } })` and reject runtime application usernames (`app_user_login`, `auth_service_login`, `admin_service_login`, `audit_maintenance_login`), plus remove `super_user` shortcuts.
- **Required regression test:** Seed verification script test confirming `prisma/seed.ts` runs idempotently using `TEST_MIGRATION_DATABASE_URL` (`migration_owner`) while `DATABASE_URL` points to an unreachable/non-privileged URL, and fails closed if handed `app_user_login`.

#### `F-08` — `/health/ready` Probes Only `prisma` (`app_user_login`) & Missing Multi-Pool Connection Sizing Validation
- **Finding ID:** `F-08`
- **Severity:** Medium
- **Affected file and function:** [`src/lib/db.ts`](../../src/lib/db.ts#L23-L75,L130-L137) (`createPrismaClient`, `checkDatabaseHealth`), [`src/server/routes/health.routes.ts`](../../src/server/routes/health.routes.ts#L68-L94) (`GET /ready`)
- **Evidence:** `checkDatabaseHealth()` (`src/lib/db.ts:132`) and `GET /health/ready` (`health.routes.ts:73`) execute `SELECT 1` strictly on `prisma` (`app_user_login`). Meanwhile, `src/lib/db.ts` spins up three independent `PrismaClient` connection pools (`prisma`, `authPrisma`, `adminPrisma`), and neither `validateProductionPostgresEnvironment()` nor `createPrismaClient()` checks for `connection_limit` parameters.
- **Exploitation or operational impact:** If `auth_service_login` or `admin_service_login` credentials expire, PgBouncer pool limits saturate, or role logins are locked, `/health/ready` continues reporting `200 OK` (`database: "connected"`) while all login, token refresh, authenticated requests, and admin endpoints fail with `503`. Simultaneously, running three un-capped Prisma pools per Node worker multiplies idle/max PostgreSQL connection consumption 3× (and 4× once `auditPrisma` is added).
- **Recommended remediation:** Add optional readiness checks across active unique clients (`getUniqueActiveClients()`) or report degraded pool availability securely without leaking role names publicly, and validate bounded `connection_limit` settings in production URLs via `postgres-url.ts`.
- **Required regression test:** Integration test simulating credential/pool failure specifically on `authPrismaClient` while `prismaClient` succeeds, asserting readiness/startup detection without exposing connection URLs.

#### `F-09` — Unsanitized Fatal Error Logging, Skipped Shutdown Drain on Crashes, and Partial Pino Redaction Keys
- **Finding ID:** `F-09`
- **Severity:** Medium
- **Affected file and function:** [`src/server/index.ts`](../../src/server/index.ts#L110-L127), [`src/config/logger.ts`](../../src/config/logger.ts#L11-L40), [`src/server/services/session.service.ts`](../../src/server/services/session.service.ts#L317-L328)
- **Evidence:**
  - `src/server/index.ts:110-127`: `uncaughtException` logs `{ error }` (`L111`), `unhandledRejection` logs `{ reason }` (`L116`), and `bootstrap().catch()` logs `{ err }` (`L124`) **without** `sanitizeErrorForLog()`, and exits immediately via `process.exit(1)` without calling `disconnectDatabase()` / `disconnectRedis()`.
  - `src/config/logger.ts:30-38`: Pino `redact.paths` covers `databaseUrl`, `directUrl`, `connectionString`, `redisUrl`, **omitting** `authUrl`, `adminUrl`, `databaseAuthUrl`, `databaseAdminUrl`, `auditUrl`, `databaseAuditUrl`.
  - `src/server/services/session.service.ts:317-328`: writes raw `console.error(JSON.stringify({ ..., error: err instanceof Error ? err.message : String(err) }))` bypassing `logger` and `sanitizeUrlSecrets()`.
- **Exploitation or operational impact:** An uncaught `PrismaClientInitializationError` containing a connection URI or role credential in an error message or nested object property can be emitted unsanitized to stdout/log collectors during crash paths, and active database pool connections terminate abruptly instead of closing cleanly. (Note: HTTP clients are protected because [`errorHandler`](../../src/server/middleware/error-handler.ts#L84-L100) and [`authenticate.ts`](../../src/server/middleware/authenticate.ts#L189-L198) return generic error envelopes and sanitize logged errors.)
- **Recommended remediation:** Wrap `error` / `reason` / `err` in `sanitizeErrorForLog()` in `src/server/index.ts:110-127`; attempt bounded `disconnectDatabase()` + `disconnectRedis()` drain on crash where safe; extend `logger.ts` `redact.paths` to include `*authUrl*`, `*adminUrl*`, `*auditUrl*`; and replace `console.error` in `session.service.ts:317` with `logger.error({ err: sanitizeErrorForLog(err), ... })`.
- **Required regression test:** Logging sanitization unit test passing simulated `PrismaClientInitializationError` containing embedded `auth_service_login` and `admin_service_login` URLs into `sanitizeErrorForLog` and Pino logger fields to verify `[REDACTED]` scrubbing.

---

### Low Severity Findings

#### `F-10` — Non-Transactional Pre-Checks & Multi-Query Reads in `DestinationService`
- **Finding ID:** `F-10`
- **Severity:** Low
- **Affected file and function:** [`src/server/destinations/destination.service.ts`](../../src/server/destinations/destination.service.ts#L141-L168,L434-L498) (`createDestinationDraft`, `getPublicDestinationBySlug`)
- **Evidence:**
  - `createDestinationDraft` validates `primaryCategory`, `secondaryCategories`, and `existingSlug` (`L141-168`) **outside** `this.prisma.$transaction()` (`L172-281`).
  - `getPublicDestinationBySlug` (`L434-498`) runs three separate queries (`destination.findUnique`, `$queryRaw` on `v_public_destination_locations`, `destinationMedia.findMany`) outside a read-consistent transaction.
- **Exploitation or operational impact:** Concurrent category deactivation during draft creation or concurrent destination archival during a public slug fetch can produce non-repeatable read state (e.g., draft referencing a category deactivated milliseconds earlier; no cross-role or restricted-coordinate exposure occurs).
- **Recommended remediation:** Move category validation inside `createDestinationDraft`'s `$transaction` with appropriate read/lock semantics; optionally wrap `getPublicDestinationBySlug` in a `READ COMMITTED` / `REPEATABLE READ` read transaction or single joined query.
- **Required regression test:** Concurrency test verifying category status invalidation and atomic public destination visibility consistency.

#### `F-11` — Shared `DestinationService` Class Conflates Public & Privileged Methods Under One Constructor Client
- **Finding ID:** `F-11`
- **Severity:** Low
- **Affected file and function:** [`src/server/destinations/destination.service.ts`](../../src/server/destinations/destination.service.ts#L33-L35,L135-L1393) (`DestinationService`)
- **Evidence:** `DestinationService` accepts a single `constructor(private readonly prisma: PrismaClient = defaultPrisma)` (`L34`) and exposes both public read-only view queries (`L293-788`) and privileged raw `destination_locations` / `audit_logs` write/read methods (`L135-288, L794-1393`).
- **Exploitation or operational impact:** TypeScript and runtime construction do not prevent accidentally calling `getAdminDestinationById()` on a `DestinationService(prisma)` instance (`42501` at runtime) or calling `listPublicDestinations()` on `DestinationService(adminPrisma)` (silent privilege over-allocation without PG blocking raw `destination_locations` queries).
- **Recommended remediation:** Split `DestinationService` into `PublicDestinationQueryService` (accepting public `prisma`, never importing/referencing admin mutations or raw `destination_locations`) and `AdminDestinationService` (requiring `adminPrisma`).
- **Required regression test:** Type-level / unit test + PG role test ensuring `PublicDestinationQueryService` rejects admin credentials or binds solely to `app_user_login`.

#### `F-12` — Non-Atomic PG & Redis Boundaries Across Login and Refresh Session Transitions
- **Finding ID:** `F-12`
- **Severity:** Low
- **Affected file and function:** [`src/server/services/login.service.ts`](../../src/server/services/login.service.ts#L341-L363) (`authenticateLogin`) and [`src/server/services/session.service.ts`](../../src/server/services/session.service.ts#L172-L305) (`rotateRefreshSession`)
- **Evidence:** `authenticateLogin` commits `recordSuccessfulLogin()` (`L342`, clearing `failedLoginAttempts` and setting `lastLoginAt` in PG) **before** calling `sessionStore.createInitialSession()` (`L352-359`) in Redis. `rotateRefreshSession` checks PG account lifecycle (`L172-249`) before executing the Redis Lua rotation (`L277-286`).
- **Exploitation or operational impact:** A transient Redis failure during login resets `failedLoginAttempts` in PG even though session issuance aborted with 500/503; during refresh, an account suspended in the millisecond window between step 7 (PG check) and step 10 (Redis Lua swap) may obtain one short-lived refresh rotation (immediately blocked on next API call by `authenticate` middleware checking PG `account.status`). Zero database role escalation occurs.
- **Recommended remediation:** Document two-phase behavior; optionally move `failedLoginAttempts` reset only on successful password check *after* checking Redis health/readiness, or retain as accepted PostgreSQL+Redis eventual boundary protected by `authenticate`'s authoritative PG check.
- **Required regression test:** Fault-injection integration test simulating Redis timeout during login and verifying lockout counters cannot be bypassed to reset brute-force throttling.

---

## 10. Recommended Remediation Sequence

Execute fixes in strict dependency order so tests expose real role behavior before refactoring production wiring:

1. **Phase A — Multi-Role PG Integration Test Infrastructure (`F-03`):**
   - Update all 5 Vitest PG integration tests to reserve `TEST_DATABASE_URL` (`postgres`) strictly for seeding/teardown and inject separate `testAppPrisma` (`TEST_APP_DATABASE_URL`), `testAuthPrisma` (`TEST_AUTH_DATABASE_URL`), and `testAdminPrisma` (`TEST_ADMIN_DATABASE_URL`) into `createApp()` and services.
   - Add all 8 missing negative/boundary test scenarios (Section 8) to CI `pg_suite`.
2. **Phase B — Fail-Closed Client Wiring & Admin Auth Fix (`F-01`, `F-02`, `F-11`):**
   - Fix `admin-destination.routes.ts` (`authDbClient`) to never fall back onto `adminPrismaClient`.
   - Remove default `prisma` fallback binding from `authenticate` singleton (`authenticate.ts:206`), `createAuthenticateMiddleware`, `createApiRouter`, `createAuthRouter`, `createAdminDestinationRouter`, and `resolveRolePrismaClient`.
   - Split `DestinationService` into `PublicDestinationQueryService` and `AdminDestinationService`.
3. **Phase C — Startup, Health, Logging & Shutdown Hardening (`F-05`, `F-08`, `F-09`):**
   - Extend non-production checks (`NODE_ENV !== "production"`) to forbid superuser/`migration_owner` on non-loopback runtime URLs and replace the `postgres:postgres` test fallback in `env.ts:420-423`.
   - Extend `/health/ready` (`checkDatabaseHealth`) and URL validation for multi-pool readiness and `connection_limit` bounds.
   - Sanitize `uncaughtException`/`unhandledRejection`/`bootstrap().catch()` in `src/server/index.ts`, extend `logger.ts` redaction paths, and eliminate raw `console.error` in `session.service.ts`.
4. **Phase D — Least-Privilege DB Views, `auditPrisma`, and `seed.ts` Alignment (`F-04`, `F-06`, `F-07`, `F-10`):**
   - Introduce `security_barrier` views (`v_public_destinations`, `v_public_destination_verifications`) and revoke raw table `SELECT` on `destinations` / verification internals from `app_user`.
   - Wire `DATABASE_AUDIT_URL` (`audit_maintenance_login`) -> `auditPrisma` cleanly and implement the scheduled `audit_log_telemetry` retention/anonymization worker.
   - Bind `prisma/seed.ts` explicitly to `DIRECT_URL` (`migration_owner`) and validate transaction scopes in `createDestinationDraft`.

---

## 11. Files and Functions Inspected

| File Path | Audited Functions / Symbols / Scope |
|---|---|
| [`prisma/schema.prisma`](../../prisma/schema.prisma#L1-L120) | Datasource config (`DATABASE_URL`, `DIRECT_URL` at `L30-35`) & models |
| [`prisma/seed.ts`](../../prisma/seed.ts#L1-L168) | Standalone `PrismaClient` (`L3`), `main()` (`L5-159`) |
| [`.env.example`](../../.env.example#L1-L59) | Documented PG role URLs, `DIRECT_URL` seed comment (`L28-31`) |
| [`src/config/postgres-url.ts`](../../src/config/postgres-url.ts#L1-L465) | `CANONICAL_CONNECTION_IDENTITIES`, `isPooledPostgresUrl`, `classifyIdentityMismatch`, `validateProductionPostgresEnvironment` |
| [`src/config/env.ts`](../../src/config/env.ts#L155-L431) | `envSchema`, `.superRefine` (`L335-389`), `validateEnv`, `getActiveEnv` (`L417-429`) |
| [`src/config/logger.ts`](../../src/config/logger.ts#L1-L79) | `logger` Pino redaction (`L9-47`), `sanitizeUrlSecrets` (`L52-56`), `sanitizeErrorForLog` (`L61-79`) |
| [`src/lib/db.ts`](../../src/lib/db.ts#L1-L312) | `PRISMA_LOG_CONFIG`, `createPrismaClient`, `resolveRolePrismaClient`, `prisma`, `authPrisma`, `adminPrisma`, `assertProductionRolePoolsConfigured`, `connectDatabase`, `disconnectDatabase`, `checkDatabaseHealth`, `checkPostgisHealth`, spatial query helpers |
| [`src/server/index.ts`](../../src/server/index.ts#L1-L129) | `bootstrap`, `gracefulShutdown`, signal & fatal exception handlers |
| [`src/server/app.ts`](../../src/server/app.ts#L1-L104) | `createApp` (`/health` & `/api/v1` wiring) |
| [`src/server/routes/index.ts`](../../src/server/routes/index.ts#L1-L64) | `createApiRouter` (`/health`, `/auth`, `/destinations`, `/admin/destinations`) |
| [`src/server/routes/health.routes.ts`](../../src/server/routes/health.routes.ts#L1-L153) | `createHealthRouter` (`GET /`, `GET /ready`) |
| [`src/server/routes/auth.routes.ts`](../../src/server/routes/auth.routes.ts#L1-L334) | `createAuthRouter` (`/register`, `/login`, `/refresh`, `/logout`, `/me`) |
| [`src/server/middleware/authenticate.ts`](../../src/server/middleware/authenticate.ts#L1-L206) | `createAuthenticateMiddleware`, `authenticate` singleton (`L206`) |
| [`src/server/middleware/authorize.ts`](../../src/server/middleware/authorize.ts#L1-L169) | `requireRole`, `requireEmailVerified`, `requireAccountStatus`, `requireActiveAccount` |
| [`src/server/middleware/error-handler.ts`](../../src/server/middleware/error-handler.ts#L1-L103) | `notFoundHandler`, `errorHandler` |
| [`src/server/services/registration.service.ts`](../../src/server/services/registration.service.ts#L1-L161) | `registerTouristAccount` |
| [`src/server/services/login.service.ts`](../../src/server/services/login.service.ts#L1-L389) | `recordFailedLogin`, `recordSuccessfulLogin`, `authenticateLogin` |
| [`src/server/services/session.service.ts`](../../src/server/services/session.service.ts#L1-L406) | `SessionService.rotateRefreshSession`, `SessionService.logoutSession` |
| [`src/server/destinations/destination.routes.ts`](../../src/server/destinations/destination.routes.ts#L1-L130) | `createDestinationRouter` (`GET /`, `/search`, `/:slug`, `/:slug/location`, `/:slug/media`, `/:slug/opening-hours`) |
| [`src/server/destinations/admin-destination.routes.ts`](../../src/server/destinations/admin-destination.routes.ts#L1-L212) | `createAdminDestinationRouter` (`GET /`, `POST /`, `GET /:id`, `PATCH /:id`, `POST /:id/publish`, `POST /:id/archive`, `PUT /:id/opening-hours`) |
| [`src/server/destinations/destination.service.ts`](../../src/server/destinations/destination.service.ts#L1-L1394) | `DestinationService` (`recordAuditLog` + all 13 public/admin service methods) |
| [`src/server/verification/`](../../src/server/verification/index.ts) | `index.ts`, `verification.types.ts` (confirmed schema/type-only; no runtime DB code) |
| [`src/app/**`, `src/components/**`](../../src/app/layout.tsx) | Pattern search confirming zero direct Prisma/DB imports or queries in Next.js UI |
| `prisma/migrations/20261114000003` – `20261202000006` | Audit triggers, `v_public_destination_locations` (`security_barrier = true`), role provisioning, `*_login` mapping, grants/revocations, `migration_owner` ownership |
| [`tests/server/`](../../tests/server/app.test.ts) & [`tests/sql/roles/`](../../tests/sql/roles/role_app_user.sql) & [`.github/workflows/database-integration.yml`](../../.github/workflows/database-integration.yml) | Existing PG integration suites, SQL multi-`LOGIN` verification scripts, unit/mock tests, and CI environment setup |

---

## 12. Explicit Environment & Read-Only Safety Attestation

I confirm that throughout **TASK 02-B2-A**:
1. **No hosted PostgreSQL database or hosted Redis instance was connected to, queried, or modified.**
2. **No `.env` or secret credentials were accessed, read, requested, or exposed.**
3. **No application source files (`src/**`), tests (`tests/**`), workflows (`.github/**`), Prisma schema (`prisma/schema.prisma`), Prisma migrations (`prisma/migrations/**`), or database roles/grants were modified.**
4. **Only [`docs/security/runtime-database-identity-audit.md`](../../docs/security/runtime-database-identity-audit.md) was created on branch `feat/task-12-destination-verification`, leaving `main` and all prior commit history untouched.**
