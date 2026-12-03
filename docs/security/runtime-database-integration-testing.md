# My Travelroad — Multi-Role Runtime Database Integration Testing Guide

- **Status:** Active (TASK 02-B2-B)
- **Audit Baseline:** [`docs/security/runtime-database-identity-audit.md`](./runtime-database-identity-audit.md)
- **Primary Test Harness:** [`tests/helpers/multi-role-pg.helper.ts`](../../tests/helpers/multi-role-pg.helper.ts)
- **CI Workflow:** [`.github/workflows/database-integration.yml`](../../.github/workflows/database-integration.yml)

---

## 1. Architecture Overview: Three Least-Privilege Runtime Clients + One Bootstrap Fixture Client

All PostgreSQL Vitest integration suites now enforce the exact production runtime identity separation established in database hardening Phases 4–6, eliminating the prior single-superuser (`postgres`) integration blind spot (`F-03`):

| Test Client Variable | Environment Variable | Expected PG Identity | Superuser (`rolsuper`) | Permitted Responsibilities in Tests |
|---|---|---|---|---|
| `testAppPrisma` (`clients.app`) | `TEST_APP_DATABASE_URL` | `app_user_login` (`app_user`) | `false` | Public readiness (`GET /health/ready`), public destination discovery/search (`GET /api/v1/destinations/*`) |
| `testAuthPrisma` (`clients.auth`) | `TEST_AUTH_DATABASE_URL` | `auth_service_login` (`auth_service_role`) | `false` | Registration, login, lockout counters, refresh-token validation, `/me`, and `authenticate` middleware across protected endpoints |
| `testAdminPrisma` (`clients.admin`) | `TEST_ADMIN_DATABASE_URL` | `admin_service_login` (`admin_service_role`) | `false` | Privileged destination reads/writes, publication/archival lifecycle, opening-hours upsert, append-only `audit_logs` & `audit_log_telemetry` writes |
| `testPrisma` (`clients.bootstrap`) | `TEST_DATABASE_URL` | `postgres` (local/CI bootstrap) | Exempt (fixture only) | Pre-test account/category/destination fixture seeding, direct authoritative DB state assertions, surgical teardown. **Never injected into `createApp()` or application services.** |

`createIsolatedTestApp(clients, options)` enforces `assertNoBootstrapClientInAppOptions()` at runtime, throwing immediately if `clients.bootstrap` is passed to any client slot or if two role slots share the same `PrismaClient` instance.

---

## 2. Server-Side PostgreSQL Identity Verification

URL string validation (`resolveMultiRoleTestConfig`) rejects missing environment variables, `DATABASE_URL` / `TEST_DATABASE_URL` fallbacks, superuser usernames, `migration_owner`, `NOLOGIN` group role names, cloud hostnames, and mismatched hosts/databases without printing connection secrets.

Because URI inspection alone cannot prove effective server identity (for example under pooled connections or role proxy mapping), `createMultiRoleTestClients()` executes the following live PostgreSQL query through each runtime client before any test executes:

```sql
SELECT
  current_user::text AS current_user,
  session_user::text AS session_user,
  rolsuper
FROM pg_roles
WHERE rolname = current_user;
```

Every runtime client must satisfy:
- `current_user === session_user === <expected canonical login role>`
- `rolsuper === false`

Additionally, [`tests/server/db/multi-role-identity.integration.test.ts`](../../tests/server/db/multi-role-identity.integration.test.ts) wraps all four clients via `createTrackedRoleClients()` (a test-only ES6 `Proxy` observer) to verify route-to-client dispatch per HTTP request without adding identity disclosures to production responses.

---

## 3. Updated PostgreSQL Integration Suites

| Suite | Wiring Model |
|---|---|
| [`auth-e2e.integration.test.ts`](../../tests/server/auth/auth-e2e.integration.test.ts) | Express app via `createIsolatedTestApp(clients, ...)`; `testRoleApp` bound to `clients.auth`; Redis on isolated DB `1..15`; `clients.bootstrap` restricted to test fixture manipulation & surgical cleanup |
| [`login-db.integration.test.ts`](../../tests/server/auth/login-db.integration.test.ts) | `registerTouristAccount` & `authenticateLogin` execute strictly via `clients.auth` (`auth_service_login`); `clients.bootstrap` reserved for verification assertions, state setup, and cleanup |
| [`register-db.integration.test.ts`](../../tests/server/auth/register-db.integration.test.ts) | `registerTouristAccount` & transaction-failure `Proxy` run on `clients.auth` (`auth_service_login`); `clients.bootstrap` performs post-rollback counts and cleanup |
| [`refresh-db.integration.test.ts`](../../tests/server/auth/refresh-db.integration.test.ts) | `registerTouristAccount`, `authenticateLogin`, and `SessionService.rotateRefreshSession` execute via `clients.auth` (`auth_service_login`); preserves `ioredis-mock`; `clients.bootstrap` performs lifecycle updates/cleanup |
| [`destination-management.integration.test.ts`](../../tests/server/destinations/destination-management.integration.test.ts) | Express app via `createIsolatedTestApp(clients, ...)` (`app` public, `auth` admin middleware, `admin` destination CRUD & audit telemetry); `$transaction` rollback spies bound to `clients.admin`; Redis on isolated DB `1..15` |
| [`multi-role-identity.integration.test.ts`](../../tests/server/db/multi-role-identity.integration.test.ts) | Proves live PG server identities, route dispatch separation, zero bootstrap/sentinel fallback, `42501` denial on cross-role operations, `audit_logs`/`audit_log_telemetry` immutability, and runtime DDL/role-creation rejection |

---

## 4. Test Isolation, Cleanup & Redis Safety

- **Guaranteed Teardown (`finally`):** Every updated PG integration suite disconnects all four Prisma clients (`disconnectMultiRoleTestClients(clients)`) and quits live Redis connections inside `finally` blocks so test failures cannot leak pooled sockets.
- **Immutable `audit_logs` Preservation:** `audit_logs` carries an immutable trigger (`trg_audit_logs_immutable`) and FK `ON DELETE RESTRICT` on `actor_account_id`. [`cleanupNonAuditedTestAccounts`](../../tests/helpers/multi-role-pg.helper.ts) deletes only accounts with `executedAuditLogs: { none: {} }`, preventing cleanup collisions while keeping audit trails intact. All test fixtures use unique timestamp/random suffixes.
- **Redis DB `15` Isolation:** [`createIsolatedTestRedisClient`](../../tests/helpers/multi-role-pg.helper.ts) requires `USE_REAL_REDIS=true` and `TEST_REDIS_DB` in `1..15` (CI sets `TEST_REDIS_DB=15` for both `pg_suite` and `redis_suite`), explicitly forbidding Redis DB `0` and never issuing `FLUSHALL`. Live E2E PG suites use surgical per-key `DEL` cleanup only (`cleanupTestRedisData`).

---

## 5. CI Environment Variables & Running Suites Safely

### Required CI / Local Isolated Variables
- `NODE_ENV=test`
- `ALLOW_DESTRUCTIVE_DB_TESTS=true`
- `USE_REAL_REDIS=true`
- `TEST_REDIS_DB=15`
- `DATABASE_URL=postgresql://no_fallback:unused@127.0.0.1:59999/no_fallback_test` *(unreachable sentinel preventing silent runtime fallback)*
- `DIRECT_URL=postgresql://no_fallback:unused@127.0.0.1:59999/no_fallback_test`
- `TEST_DATABASE_URL` *(bootstrap postgres URL against local/container `*_test` database)*
- `TEST_APP_DATABASE_URL` *(`app_user_login`)*
- `TEST_AUTH_DATABASE_URL` *(`auth_service_login`)*
- `TEST_ADMIN_DATABASE_URL` *(`admin_service_login`)*
- `JWT_SECRET` *(32+ char test secret)*

All target databases MUST satisfy [`assertTestDatabaseSafety`](../../tests/helpers/db-safety.helper.ts): approved loopback/container host, database name containing `test` (not `prod`), and never targeting hosted databases.

### Execution Commands
```bash
# Offline unit checks (no PG/Redis required)
npx prisma validate
npx tsc --noEmit --incremental false
npm run lint
npm run test:db
npx vitest run tests/server/db/multi-role-test-harness.unit.test.ts tests/server/auth/db-safety.test.ts

# Multi-role PG/PostGIS + isolated Redis integration suite (isolated CI/local test services only)
npm run test:integration:pg

# SQL catalog & 5-LOGIN role isolation suite
npm run test:sql

# Isolated Redis Lua session suite (DB 15)
npm run test:integration:redis
```

---

## 6. Fail-Closed Runtime Wiring Status & Remaining Remediation Backlog

- **Closed in TASK 02-B2-C (`F-01`, `F-02`, `F-05` Startup, `F-09` Crash Logs):**
  - [`createApp`](../../src/server/app.ts), [`createApiRouter`](../../src/server/routes/index.ts), [`createAuthRouter`](../../src/server/routes/auth.routes.ts), [`createDestinationRouter`](../../src/server/destinations/destination.routes.ts), [`createAdminDestinationRouter`](../../src/server/destinations/admin-destination.routes.ts), [`createHealthRouter`](../../src/server/routes/health.routes.ts), [`createAuthenticateMiddleware`](../../src/server/middleware/authenticate.ts), and services now fail closed synchronously via [`src/lib/runtime-clients.ts`](../../src/lib/runtime-clients.ts) whenever role clients are missing, substituted from `prisma` default singleton, or reused across boundaries. The unsafe `authenticate` singleton export has been removed.
  - [`connectDatabase`](../../src/lib/db.ts) & [`bootstrap`](../../src/server/index.ts) enforce all three distinct runtime roles (`DATABASE_URL`, `DATABASE_AUTH_URL`, `DATABASE_ADMIN_URL`) and verify non-superuser PostgreSQL `pg_roles` identities server-side before binding HTTP listeners, with sanitized crash logging in [`src/config/logger.ts`](../../src/config/logger.ts).
  - [`multi-role-identity.integration.test.ts`](../../tests/server/db/multi-role-identity.integration.test.ts) (Tests 5, 8, and 10) and [`production-client-wiring.unit.test.ts`](../../tests/server/db/production-client-wiring.unit.test.ts) regress these guarantees offline and against live PostgreSQL 16 + Redis 7.
- **Remaining Remediation Backlog (`TASK 02-B2-A`):**
  - `F-04`: Wire `audit_maintenance_login` (`DATABASE_AUDIT_URL` -> `auditPrisma`) and scheduled telemetry anonymization/retention cleanup.
  - `F-06`, `F-07`, `F-10`–`F-12`: Published-only `app_user` DB views (`destinations` / verifications), `prisma/seed.ts` `DIRECT_URL` alignment, multi-pool `/health/ready` / `connection_limit` validation, splitting `DestinationService` into public vs. admin classes, and transactional category validation.
