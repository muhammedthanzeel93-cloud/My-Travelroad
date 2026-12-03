# My Travelroad — Runtime Database Pool Lifecycle, Readiness & Shutdown Red-Team Audit

- **Task:** TASK 02-B2-D — Runtime Database Pool Lifecycle, Readiness & Shutdown Red-Team Audit
- **Repository:** `muhammedthanzeel93-cloud/My-Travelroad`
- **Branch Audited:** `feat/task-12-destination-verification`
- **Baseline Commit Audited:** `86438666d849110643a81d6559ffd5b03767aa9a` (post-TASK 02-B2-C)
- **Prior Baseline Audit:** [`docs/security/runtime-database-identity-audit.md`](./runtime-database-identity-audit.md)
- **Audit Mode:** Strictly read-only code & test review (zero production code, schema, role, migration, workflow, or hosted database modifications)
- **Overall Verdict:** **Conditional NO-GO for unattended hosted production deployment** (identity isolation in TASK 02-B2-C is verified sound, but High-severity readiness blind spots, startup/shutdown resource leaks, and missing pool-parameter enforcement must be remediated first; **GO** for isolated CI/dev iteration)

---

## 1. Executive Summary

TASK 02-B2-C successfully eliminated silent runtime client fallbacks (`F-01`, `F-02`, startup `F-05`, crash-log `F-09`) by enforcing explicit, distinct `PrismaClient` bindings across `app_user_login`, `auth_service_login`, and `admin_service_login`, backed by live `pg_roles` identity checks before binding HTTP traffic.

A subsequent red-team reliability and lifecycle audit of that implementation exposes serious **operational, pooling, readiness, and teardown weaknesses**:

1. **Duplicate / Dormant Pool Proliferation Risk:** Importing [`src/lib/db.ts`](../../src/lib/db.ts#L69-L88) instantiates up to three module-level `PrismaClient` singletons (`prisma`/`db`, `authPrisma`, `adminPrisma`), while [`connectDatabase()`](../../src/lib/db.ts#L306-L308) creates **three separate runtime clients** (`appPrisma`, `authClient`, `adminClient`), leaving up to **6 `PrismaClient` objects** in memory. Any call to `checkDatabaseHealth()` (`L391-L400`) or `checkPostgisHealth()` (`L405-L419`) with default parameters queries the dormant module-level `prisma` singleton alongside `activeRuntimeClients.appPrisma`, activating a **4th live connection pool**.
2. **Startup Cleanup Leak on HTTP Bind Failure (`LFC-02`, High):** In [`src/server/index.ts`](../../src/server/index.ts#L97-L101), `app.listen()` has no error cleanup handler. A port conflict (`EADDRINUSE`) or OS socket error leaves all three connected PostgreSQL pools open, leaves `activeRuntimeClients` populated, and bypasses `exitOnFailure`.
3. **Readiness Blind Spot Across Privileged Pools (`LFC-01`, High):** `GET /health/ready` ([`src/server/routes/health.routes.ts`](../../src/server/routes/health.routes.ts#L72-L154)) probes **only `prismaClient` (`app_user_login`)**. Neither [`createApp()`](../../src/server/app.ts#L83-L90) nor [`createApiRouter()`](../../src/server/routes/index.ts#L35-L42) passes `authPrismaClient` or `adminPrismaClient` to the health router, and multi-pool `checkDatabaseHealth()` is unwired dead code. Authentication or administrative database outages return `200 OK` on `/health/ready` while `/auth/*` and `/admin/*` fail.
4. **Incomplete & Asymmetric Shutdown Pipeline (`LFC-03`, High):** `closeRuntimeResources()` ([`src/server/index.ts`](../../src/server/index.ts#L112-L125)) runs PG `$disconnect()` *after* awaiting `server.close()` (skipping DB/Redis teardown on `server.close` error or `10s` force-exit timeout), omits `disconnectRedis()` from `booted.close()`, duplicates `$disconnect()` calls via `disconnectDatabase()`, ignores injected `sessionStore` connections, and exits `0` even when Redis disconnect fails.
5. **Unvalidated Connection Pool Limits, Timeouts & PgBouncer Mode (`LFC-04`, High):** No code enforces or bounds `connection_limit`, `pool_timeout`, `connect_timeout`, `statement_timeout`, or `idle_in_transaction_session_timeout` across three simultaneous pools, nor does runtime URL validation require `?pgbouncer=true` when port `6543` or `-pooler.` hostnames are detected (`isPooledPostgresUrl()`).
6. **Zero Shutdown & Multi-Pool Readiness Test Coverage (`LFC-07`, Medium):** Zero automated tests cover `SIGTERM`/`SIGINT`, `booted.close()`, `app.listen()` failure cleanup, `createApp()` failure cleanup in `bootstrap()`, `checkDatabaseHealth()`, or `auth`/`admin` pool readiness degradation and recovery.

### Finding Severity Distribution

| Severity | Count | Finding IDs | Summary |
|---|---|---|---|
| **Critical** | **0** | — | Role privilege separation & fail-closed client guards remain intact |
| **High** | **4** | `LFC-01`, `LFC-02`, `LFC-03`, `LFC-04` | Multi-pool readiness blind spot; `app.listen` leak; shutdown leak & Redis skip; missing pool limits & `?pgbouncer=true` check |
| **Medium** | **3** | `LFC-05`, `LFC-06`, `LFC-07` | Module singleton duplication & stale `activeRuntimeClients`; unbounded probe timeouts & Redis lazy startup; lifecycle test gaps |
| **Low** | **1** | `LFC-08` | `prisma/seed.ts` standalone `PrismaClient` bound to `DATABASE_URL` instead of `DIRECT_URL` |
| **Informational** | **1** | `LFC-09` | Module-load env capture timing & rate-limiter interval lifecycle |
| **Total** | **9** | `LFC-01` – `LFC-09` | — |

---

## 2. Architecture & Connection Lifecycle Diagrams

### 2.1 Module-Load vs. Bootstrap Pool Architecture

```mermaid
flowchart TD
    MOD["Module Import: src/lib/db.ts"] --> S1["Singleton prisma / db (L69, L88)"]
    MOD --> S2["Optional Singleton authPrisma (L76)"]
    MOD --> S3["Optional Singleton adminPrisma (L82)"]
    MOD --> REG["registerDefaultPublicPrismaSingleton(prisma)"]
    REG -.->|"Blocks use in auth/admin slots"| RC["src/lib/runtime-clients.ts"]

    BOOT["bootstrap() in src/server/index.ts"] --> CDB["connectDatabase() in src/lib/db.ts (L298)"]
    CDB --> STATIC["assertRuntimeRolePoolsConfigured()"]
    STATIC --> P1["New appPrisma Pool (DATABASE_URL)"]
    STATIC --> P2["New authClient Pool (DATABASE_AUTH_URL)"]
    STATIC --> P3["New adminClient Pool (DATABASE_ADMIN_URL)"]
    P1 --> PGQ["$connect() + SELECT pg_roles Identity Check"]
    P2 --> PGQ
    P3 --> PGQ

    PGQ -->|"Success -> Sets activeRuntimeClients"| APP["createApp() (L72)"]
    APP --> HEALTH["GET /health/ready -> Probes ONLY appPrisma (+ optional Redis)"]
    APP --> AUTH["/api/v1/auth/* -> Uses authClient + RedisSessionStore"]
    APP --> PUB["/api/v1/destinations/* -> Uses appPrisma"]
    APP --> ADMIN["/api/v1/admin/destinations/* -> authClient (auth) + adminClient (CRUD/audit)"]

    HEALTHCD["Unused checkDatabaseHealth() / checkPostgisHealth()"] -.->|"Mixes module singleton prisma (L98, L406)"| S1
```

### 2.2 Startup Failure & Shutdown Sequence (Current Gaps Highlighted)

```mermaid
sequenceDiagram
    participant Main as bootstrap()
    participant DB as connectDatabase() / PG (3 Pools)
    participant App as createApp()
    participant HTTP as http.Server.listen()
    participant Redis as Redis (singleton / sessionStore)

    Main->>DB: 1. connectDatabase(sourceEnv)
    alt Connect or pg_roles identity fails
        DB->>DB: Promise.allSettled([3x $disconnect()]) + activeRuntimeClients = null
        DB-->>Main: Throws sanitized DatabaseConfigurationError
    end

    Main->>Redis: 2. new RedisSessionStore() [lazyConnect: true, unverified]
    Main->>App: createApp(runtimeClients, sessionStore)
    alt createApp() throws
        Main->>DB: Disconnects 3 runtimeClients directly (skips disconnectDatabase(); Redis untouched)
        Main-->>Main: exitOnFailure ? exit(1) : throw
    end

    Main->>HTTP: 3. app.listen(port) [NO try/catch!]
    alt app.listen() errors (e.g. EADDRINUSE)
        HTTP-->>Main: Rejects promise — 3 PG pools & activeRuntimeClients LEAKED
    end

    Note over Main,Redis: Runtime Shutdown Paths
    alt booted.close()
        Main->>HTTP: server.close()
        Note right of HTTP: If server.close() throws or hangs -> skips PG $disconnect()
        Main->>DB: 2x parallel $disconnect() + disconnectDatabase() (Redis NOT closed)
    else SIGTERM / SIGINT (gracefulShutdown)
        Main->>HTTP: Arm 10s exit(1) timer -> await closeRuntimeResources()
        Note right of HTTP: If 10s fires first -> process.exit(1) skips DB & Redis teardown
        Main->>Redis: disconnectRedis() [singleton only; ignores custom sessionStore & quit errors]
        Main-->>Main: process.exit(serverCloseFailed ? 1 : 0)
    end
```

---

## 3. Prisma Client & Connection Asset Inventory

Exhaustive inventory verified across `src/`, `prisma/`, and `tests/` (`git grep` for `new PrismaClient`, `PrismaClient`, `pg`, and `RedisSessionStore`):

| Asset / Symbol | File Path & Lines | Creation Trigger | Target Connection / Role | Production Runtime Usage | Test Usage | Lifecycle Owner & Disconnection Path |
|---|---|---|---|---|---|---|
| `createPrismaClient()` | [`src/lib/db.ts#L35-L40`](../../src/lib/db.ts#L35-L40) | Factory helper | Caller `datasourceUrl` or `env("DATABASE_URL")` | Invoked at `L62`, `L69`, `L306-L308` | Imported via `db.ts` | Caller-owned |
| `prisma` / `db` | [`src/lib/db.ts#L69-L74, L88`](../../src/lib/db.ts#L69-L74) | Synchronous module load | `env("DATABASE_URL")` | **0 route/service callers** (blocked by `runtime-clients.ts`); default param in `getUniqueActiveClients()` (`L98`) & `checkPostgisHealth()` (`L406`) | Imported in `logging.test.ts`, `multi-role-identity.integration.test.ts`, `production-client-wiring.unit.test.ts` (negative test only) | Only disconnected if `disconnectDatabase()` runs (`L98-L101, L381-L385`) |
| `authPrisma` | [`src/lib/db.ts#L76-L80`](../../src/lib/db.ts#L76-L80) | Synchronous module load (when `DATABASE_AUTH_URL` != `DATABASE_URL`) | `process.env.DATABASE_AUTH_URL` | **0 production callers** (`dormant` duplicate) | **0 test callers** | Disconnected only if `disconnectDatabase()` runs before `activeRuntimeClients` is set |
| `adminPrisma` | [`src/lib/db.ts#L82-L86`](../../src/lib/db.ts#L82-L86) | Synchronous module load (when `DATABASE_ADMIN_URL` != `DATABASE_URL`) | `process.env.DATABASE_ADMIN_URL` | **0 production callers** (`dormant` duplicate) | **0 test callers** | Disconnected only if `disconnectDatabase()` runs before `activeRuntimeClients` is set |
| `runtimeClients.appPrisma` | [`src/lib/db.ts#L306`](../../src/lib/db.ts#L306) | `connectDatabase()` during `bootstrap()` | `sourceEnv.DATABASE_URL` (`app_user_login`) | Public `/health`, `/health/ready`, `/api/v1/destinations/*` | `production-client-wiring.unit.test.ts`, `multi-role-identity.integration.test.ts` Test 10 | `bootstrap()` `closeRuntimeResources()` / `disconnectDatabase()` |
| `runtimeClients.authPrisma` | [`src/lib/db.ts#L307`](../../src/lib/db.ts#L307) | `connectDatabase()` during `bootstrap()` | `sourceEnv.DATABASE_AUTH_URL` (`auth_service_login`) | `/api/v1/auth/*` and admin `createAuthenticateMiddleware()` | Same as above | Same as above |
| `runtimeClients.adminPrisma` | [`src/lib/db.ts#L308`](../../src/lib/db.ts#L308) | `connectDatabase()` during `bootstrap()` | `sourceEnv.DATABASE_ADMIN_URL` (`admin_service_login`) | `/api/v1/admin/destinations/*` (`DestinationService`) | Same as above | Same as above |
| `prisma` (`seed.ts`) | [`prisma/seed.ts#L3, L161-L168`](../../prisma/seed.ts#L3) | CLI `npm run db:seed` | `env("DATABASE_URL")` (misaligned vs `DIRECT_URL`) | CLI seed script only (omits `PRISMA_LOG_CONFIG`) | Not invoked in Vitest | `main().finally(() => prisma.$disconnect())` |
| Multi-role test clients (`bootstrap`, `app`, `auth`, `admin`) | [`tests/helpers/multi-role-pg.helper.ts#L360-L372`](../../tests/helpers/multi-role-pg.helper.ts#L360-L372) | Test suite `beforeAll` | `TEST_*_DATABASE_URL` | Never imported in `src/` | All 6 `*.integration.test.ts` PG suites | `disconnectMultiRoleTestClients()` in `finally` |
| `singletonRedisClient` | [`src/server/redis/redis.client.ts#L10, L90-L110`](../../src/server/redis/redis.client.ts#L10) | Lazy (`getRedisClient()` in `new RedisSessionStore()`) | `REDIS_URL` / Sentinel / `REDIS_HOST:REDIS_PORT` | Login/refresh/logout session store & `/health/ready` (`includeRedisProbe`) | Unit tests mock/inject | `disconnectRedis()` in `gracefulShutdown` ONLY (skipped by `booted.close()` and custom `sessionStore`) |
| `registrationRateLimiter` / `loginRateLimiter` timers | [`src/server/middleware/rate-limiter.ts#L65-L77, L129-L143`](../../src/server/middleware/rate-limiter.ts#L65-L77) | Module load of `middleware/rate-limiter.ts` | In-memory `Map` (`300_000ms` cleanup `setInterval`) | `/auth/register`, `/auth/login`, `/auth/refresh` | `app.test.ts`, auth routes | `cleanupInterval.unref()` prevents event-loop hang; no `stop()` method |

- **External Drivers Check:** Zero occurrences of `from 'pg'`, `new Pool`, or Next.js App Router API routes (`src/app/**/route*`) exist anywhere in the repository.

---

## 4. Startup & Shutdown Lifecycle Analysis

### 4.1 Startup Path (`connectDatabase` & `bootstrap`)

| Stage | Location | Behavior | Cleanup on Failure | Red-Team Weakness |
|---|---|---|---|---|
| **Module Load** | [`src/lib/db.ts#L69-L88`](../../src/lib/db.ts#L69-L88), [`src/server/index.ts#L9`](../../src/server/index.ts#L9) | Evaluates `env` from `process.env`; creates `prisma`, optional `authPrisma`/`adminPrisma` singletons | N/A | Eagerly allocates up to 3 `PrismaClient` objects from `process.env` before `bootstrap(options)` inspects `options.env` (`LFC-05`, `LFC-09`). |
| **Step 1: DB Config + Connect + Identity** | [`src/lib/db.ts#L298-L376`](../../src/lib/db.ts#L298-L376), [`src/server/index.ts#L49-L62`](../../src/server/index.ts#L49-L62) | Validates URLs -> builds 3 fresh `PrismaClient`s -> `Object.is` check -> `Promise.all` `$connect()` -> `Promise.all` `pg_roles` identity query -> stores `activeRuntimeClients` | Good: runs `Promise.allSettled` `$disconnect()` across all 3 created clients (`L315-L319`, `L363-L367`) & resets `activeRuntimeClients = null` (`L362`) | 1. No timeout around `$connect()` or `pg_roles` query (`LFC-06`).<br>2. Second `connectDatabase()` overwrites `activeRuntimeClients` (`L359`) without closing prior active pools (`LFC-05`). |
| **Step 2: Redis + `createApp()`** | [`src/server/index.ts#L65-L94`](../../src/server/index.ts#L65-L94) | Instantiates `RedisSessionStore` (`lazyConnect: true`) -> validates/wires routers via `createApp()` | Partial: calls `runtimeClients.{app,auth,admin}Prisma.$disconnect()` (`L81-L85`) | 1. **Skips `disconnectDatabase()`**, leaving stale disconnected clients inside module-level `activeRuntimeClients` (`LFC-05`).<br>2. Does not verify Redis reachability at startup (`LFC-05`).<br>3. Does not close Redis on failure. |
| **Step 3: HTTP Listen** | [`src/server/index.ts#L97-L101`](../../src/server/index.ts#L97-L101) | Awaits `app.listen(listenPort)` promise | **NONE** | **No `try/catch` cleanup (`LFC-02`):** `EADDRINUSE` / `EACCES` rejects out of `bootstrap()` leaving all 3 connected PG pools open (`activeRuntimeClients` non-null) and ignoring `exitOnFailure`. |

### 4.2 Shutdown Path (`closeRuntimeResources`, `gracefulShutdown`, `disconnectRedis`)

Inspecting [`src/server/index.ts#L112-L190`](../../src/server/index.ts#L112-L190), [`src/lib/db.ts#L381-L385`](../../src/lib/db.ts#L381-L385), and [`src/server/redis/redis.client.ts#L100-L110`](../../src/server/redis/redis.client.ts#L100-L110):

1. **Signal Trap Coverage (`L170-L183`):**
   - `SIGTERM` and `SIGINT` route to `gracefulShutdown(signal)`, guarded by `let isShuttingDown = false` (`L128-L132`) to ignore duplicate signals within one server lifecycle.
   - `uncaughtException` and `unhandledRejection` (`L174-L182`) log sanitized errors and call `process.exit(1)` **immediately without closing HTTP listeners, PostgreSQL pools, or Redis**.
   - Listeners registered on `process` are never removed (`process.off`) when `booted.close()` runs.
2. **HTTP Server Close & In-Flight Handling (`L112-L118`, `L137-L141`):**
   - `closeRuntimeResources()` invokes `server.close()` (stopping new TCP accepts while waiting for active HTTP requests/open connections) under a 10-second `forceExitTimer.unref()` inside `gracefulShutdown`.
   - **Critical ordering bug:** DB `$disconnect()` (`L119-L124`) executes *only after* `server.close()` resolves cleanly. If `server.close()` rejects (e.g., `ERR_SERVER_NOT_RUNNING` on duplicate `booted.close()`) **or** stalls past 10 seconds due to a slow client/keep-alive socket, `forceExitTimer` executes `process.exit(1)` **before any database pool or Redis disconnect starts**.
   - No `http.Server` timeout hardening (`keepAliveTimeout`, `headersTimeout`, `requestTimeout`) or `server.closeIdleConnections()` fallback is configured.
3. **PostgreSQL Disconnection (`L119-L124`, `src/lib/db.ts#L381-L385`):**
   - `closeRuntimeResources()` runs `Promise.allSettled([runtimeClients.appPrisma.$disconnect(), runtimeClients.authPrisma.$disconnect(), runtimeClients.adminPrisma.$disconnect(), disconnectDatabase()])`.
   - Because `disconnectDatabase()` also fetches `getUniqueActiveClients()` (`[appPrisma, authPrisma, adminPrisma, prisma]`), every runtime client is `$disconnect()`ed **twice concurrently** alongside module-level `prisma`, and any rejection inside `Promise.allSettled` is silently discarded (leaving `serverCloseFailed = false`).
4. **Redis Disconnection (`L155-L163`, `redis.client.ts#L100-L110`, `session.store.ts#L584`):**
   - `booted.close()` (`L189`) exposes `closeRuntimeResources`, which **never disconnects Redis** (`disconnectRedis()` is called only inside `gracefulShutdown` at `L156`).
   - `disconnectRedis()` targets only module-level `singletonRedisClient`, completely missing custom Redis clients injected via `options.sessionStore` (`RedisSessionStore` defines no `quit()` / `disconnect()` method).
   - `disconnectRedis()` invokes `await singletonRedisClient.quit()` without a timeout wrapper (falling back to `.disconnect()` only if `quit()` throws, not if `quit()` hangs on a half-open socket).
   - If `disconnectRedis()` throws, `gracefulShutdown` logs the error (`L159-L162`) but leaves `serverCloseFailed = false`, logs `"Graceful shutdown concluded successfully"`, and exits with code **`0`** (`L166-L167`).

---

## 5. Readiness Assessment

Inspecting [`src/server/routes/health.routes.ts`](../../src/server/routes/health.routes.ts), [`src/server/app.ts#L83-L90`](../../src/server/app.ts#L83-L90), [`src/server/routes/index.ts#L35-L42`](../../src/server/routes/index.ts#L35-L42), and [`src/lib/db.ts#L92-L102, L391-L419`](../../src/lib/db.ts#L391-L419):

| Probe / Function | Pools Validated | Singleton Usage | Timeout Guard | Drain Gate | Current Wiring Status |
|---|---|---|---|---|---|
| `GET /health` & `GET /api/v1/health` (`health.routes.ts#L50-L65`) | None (process uptime) | None | N/A | None | Active (liveness only) |
| `GET /health/ready` & `GET /api/v1/health/ready` (`health.routes.ts#L72-L154`) | **`prismaClient` (`app_user_login`) ONLY** + conditional `sessionStore.ping()` | Protected via `assertValidPrismaClient(prismaClient)` | **None** (`$queryRaw` & `ping()` unbounded) | **None** (stays `200 OK` during `isShuttingDown`) | Active, **blind to `authPrismaClient` & `adminPrismaClient`** |
| `checkDatabaseHealth()` (`src/lib/db.ts#L391-L400`) | Default `getUniqueActiveClients()` (`[appPrisma, authPrisma, adminPrisma, prisma]`) | **YES** — includes module `prisma` (`L98, L100`) | None | N/A | **Dead code** (0 callers in `src/` or `tests/`) |
| `checkPostgisHealth()` (`src/lib/db.ts#L405-L419`) | Default `client = prisma` | **YES** — defaults to module `prisma` (`L406`) | None | N/A | **Dead code** (0 callers in `src/` or `tests/`) |

### Key Readiness Gaps

1. **False-Positive Readiness on Privileged Pool Outage (`LFC-01`):** Load balancers and Kubernetes/container probes receive `200 OK` (`{ status: "ready", database: "connected" }`) even when `auth_service_login` or `admin_service_login` credentials fail, poolers drop those role channels, or auth/admin pools saturate—leaving `POST /auth/login`, `POST /auth/register`, `POST /auth/refresh`, `GET /auth/me`, and `/admin/destinations/*` broken while traffic continues arriving.
2. **Phantom 4th Pool Danger in Dormant `checkDatabaseHealth()`:** If any future code wires `checkDatabaseHealth()` with default parameters, `getUniqueActiveClients()` ([`src/lib/db.ts#L92-L102`](../../src/lib/db.ts#L92-L102)) includes the orphaned module-level `prisma` singleton alongside `activeRuntimeClients.appPrisma`, creating an extra live pool.
3. **Conditional Redis Probe Blind Spot (`src/server/index.ts#L66-L68`):** `includeRedisReadinessProbe` is `Boolean(activeEnv.REDIS_URL || activeEnv.REDIS_SENTINEL_HOSTS || activeEnv.NODE_ENV === "production")`. Non-production deployments configured via standalone `REDIS_HOST` + `REDIS_PORT` skip Redis readiness checks even though `/auth/login` and `/auth/refresh` fail closed with `503` when Redis is down.
4. **No Response Secret Leakage Observed:** Positive/negative check: [`health.routes.ts#L78-L98`](../../src/server/routes/health.routes.ts#L78-L98) logs errors via `sanitizeErrorForLog(err)` and returns a generic `503 SERVICE_UNAVAILABLE` envelope (`"Database readiness check failed"` / `"Redis readiness check failed"`) with zero role names, URLs, or passwords.

---

## 6. Connection-Pool Configuration Findings

Inspection of [`src/lib/db.ts#L35-L40`](../../src/lib/db.ts#L35-L40), [`src/config/postgres-url.ts#L123-L142, L316-L534`](../../src/config/postgres-url.ts#L316-L534), [`.env.example#L20-L26`](../../.env.example#L20-L26), [`docs/architecture/database-setup.md#L202`](../../docs/architecture/database-setup.md#L202), and [`.github/workflows/database-integration.yml#L203-L208`](../../.github/workflows/database-integration.yml#L203-L208) confirms the **exact configured vs. missing parameters**:

| Setting / Parameter | Enforced in Code (`postgres-url.ts` / `db.ts`)? | Documented Value (`.env.example`) | Missing Behavior / Operational Risk |
|---|---|---|---|
| `connection_limit` | **No** (never parsed or validated) | `10` (app), `5` (auth), `5` (admin) = `20`/replica | When omitted, Prisma 5.22 defaults each engine pool to `num_physical_cpus * 2 + 1` **per `PrismaClient`** across **3 runtime pools** (`3 * (2c + 1)`), plus another `2c + 1` if dormant `prisma` singleton is queried. Even 4 replicas on 4-core nodes without `connection_limit` allocate `4 * 3 * 9 = 108` DB slots. |
| `pool_timeout` | **No** | Not documented | Falls back to Prisma default (`10s`); unconfigured waiting time under pool saturation. |
| `connect_timeout` | **No** | Not documented | Relies on OS/libpq TCP handshake defaults; network blackholes stall `connectDatabase()` startup and requests. |
| `statement_timeout` / `idle_in_transaction_session_timeout` | **No** (`tests/sql` test-only `PGOPTIONS` only) | Not documented | Long-running spatial or lock-contended queries can hold pool connections indefinitely across worker pools. |
| `pgbouncer=true` on pooled URLs | **Partial / Asymmetric** (`isPooledPostgresUrl()` only checks port `6543` / `-pooler.` / `pgbouncer=true` to block `DIRECT_URL` & gate `DB_POOLER_TENANT_ID`) | Shown on lines `24`, `26` | **Gap:** A pooled runtime URL using port `6543` or `-pooler.`/`pooler.` hostname **without `?pgbouncer=true`** passes `validateProductionPostgresEnvironment()`, causing Prisma prepared-statement collisions (`42P05`) under PgBouncer transaction pooling. |
| `ioredis` timeouts (`redis.client.ts#L30-L38`) | Partial (`maxRetriesPerRequest: 1`, `retryStrategy` <= 3) | Not documented | `connectTimeout` / `commandTimeout` omitted (defaults to ioredis `10000ms` connect, unbounded command hang). |

---

## 7. Failure Scenarios & Recovery Behavior

| Failure Scenario | Current Code Behavior | Actual Outcome / Residual State | Assessment |
|---|---|---|---|
| **1. `DATABASE_AUTH_URL` missing or superuser/`migration_owner` at startup** | `connectDatabase()` -> `assertRuntimeRolePoolsConfigured()` throws before instantiating clients (`db.ts:302`) | Clean abort before `$connect()` or `app.listen()`; errors sanitized | **PASS** |
| **2. Live `pg_roles` identity mismatch or `rolsuper = true` after `$connect()`** | `connectDatabase()` `catch` nulls `activeRuntimeClients` (`L362`) and awaits `Promise.allSettled` on all 3 `$disconnect()` calls (`L363-L367`) | All 3 PG pools disconnected; clean error thrown | **PASS** (unbounded if `$connect` hangs without `connect_timeout`) |
| **3. `createApp()` throws during `bootstrap()`** | `bootstrap()` Step 2 `catch` disconnects `runtimeClients.{app,auth,admin}Prisma` (`index.ts:81-85`) | PG TCP closed, **but `activeRuntimeClients` stays non-null (stale)** & Redis client is never closed | **PARTIAL FAIL** (`LFC-05`) |
| **4. `app.listen()` fails (`EADDRINUSE` / `EACCES`)** | Promise rejects at `index.ts:98-101` with zero `try/catch` | **3 connected PG pools leak**, `activeRuntimeClients` stays populated, `exitOnFailure` ignored | **FAIL** (`LFC-02`) |
| **5. Redis unreachable during `bootstrap()`** | `createRedisClient()` uses `lazyConnect: true` (`redis.client.ts:32`); no startup `ping()` | Server binds port and logs ready even with dead Redis (`503` deferred to runtime traffic) | **PARTIAL FAIL** (`LFC-05`) |
| **6. Post-startup `auth_service_login` or `admin_service_login` pool failure** | `health.routes.ts#L77` checks only `prismaClient.$queryRaw('SELECT 1')` | `/health/ready` keeps returning **`200 OK`** while `/auth/*` and `/admin/*` fail | **FAIL** (`LFC-01`) |
| **7. Hung DB / Redis socket during `/health/ready`** | Awaits `$queryRaw` (`L77`) and `sessionStore.ping()` (`L101`) with no timeout wrapper | Health endpoint stalls until external LB probe timeout | **PARTIAL FAIL** (`LFC-06`) |
| **8. `SIGTERM`/`SIGINT` with slow request or `server.close()` stalling > 10s** | `forceExitTimer` (`index.ts:137-140`) fires `process.exit(1)` while `await server.close()` is pending (`L113-L118`) | **DB pools and Redis are never disconnected**; duplicate signals ignored (`isShuttingDown`) | **FAIL** (`LFC-03`) |
| **9. Programmatic `booted.close()`** | Closes HTTP & PG (twice concurrently via `disconnectDatabase()`), **skips `disconnectRedis()`**, lacks idempotency | **Singleton Redis stays connected**; 2nd `booted.close()` throws `ERR_SERVER_NOT_RUNNING` | **FAIL** (`LFC-03`) |
| **10. `disconnectRedis()` throws during `SIGTERM` shutdown** | Logged at `index.ts:159-162`; `serverCloseFailed` untouched | Exits cleanly with code **`0`** (`L167`) despite incomplete cleanup | **FAIL** (`LFC-03`) |

---

## 8. Test Coverage Assessment

Mapping of all 8 audit coverage dimensions against existing tests ([`tests/server/db/production-client-wiring.unit.test.ts`](../../tests/server/db/production-client-wiring.unit.test.ts), [`tests/server/db-lifecycle.test.ts`](../../tests/server/db-lifecycle.test.ts), [`tests/server/health.test.ts`](../../tests/server/health.test.ts), [`tests/server/db/multi-role-identity.integration.test.ts`](../../tests/server/db/multi-role-identity.integration.test.ts)):

| Test Scenario Category | Current State | Evidence / Missing Assertions |
|---|---|---|
| **1. Failed identity verification & mismatch cleanup** | **Covered (Mock + Live)** | `production-client-wiring.unit.test.ts:253-346` mocks `rolsuper`, `migration_owner`, and role swap (`3` disconnects); `multi-role-identity.integration.test.ts:666-725` tests live `bootstrap()` rejections (`DATABASE_AUTH_URL` missing, `postgres`, `migration_owner`). |
| **2. Partial client initialization (`$connect` failure / `$disconnect` error)** | **Missing** | Zero tests where Pool 1 & Pool 2 `$connect()` succeed while Pool 3 `$connect()` throws or hangs, or where one `$disconnect()` inside rollback rejects. |
| **3. Redis initialization failure** | **Missing** | Zero tests verifying `bootstrap()` or startup readiness when Redis is unreachable/misconfigured (`lazyConnect: true` silently defers failure). |
| **4. Application construction (`createApp`) failure inside `bootstrap()`** | **Missing** | Zero tests triggering an exception inside Step 2 (`createApp`) of `bootstrap()` to assert PG disconnect, `activeRuntimeClients` reset, and Redis cleanup. |
| **5. HTTP server startup (`app.listen`) failure** | **Missing** | Zero tests triggering `EADDRINUSE` during `bootstrap({ port })` to verify DB/Redis teardown (would currently fail and prove `LFC-02`). |
| **6. Readiness degradation & recovery (multi-pool & timeouts)** | **Minimal / Missing Multi-Pool** | `health.test.ts:68-131` probes single `prismaClient` 503 + mocked `sessionStore.ping()`. Zero tests for `authPrismaClient` / `adminPrismaClient` failure, `checkDatabaseHealth()`, `checkPostgisHealth()`, `503 -> 200` recovery, or query timeouts. |
| **7. Repeated shutdown signals & duplicate `close()`** | **Missing** | **Zero tests** cover `SIGTERM`, `SIGINT`, repeated termination signals (`isShuttingDown`), repeated `booted.close()`, listener cleanup, or in-flight request draining. |
| **8. Shutdown cleanup failures & force-exit timer** | **Missing** | **Zero tests** cover `server.close()` error, `$disconnect()` rejection, `disconnectRedis()` failure exit code, custom `sessionStore` teardown, or `10s` force-exit behavior. |

---

## 9. Detailed Findings

### Critical Findings

*None.*

---

### High Findings

#### `LFC-01` — `/health/ready` Readiness Blind Spot Across `authPrismaClient` and `adminPrismaClient` + Dead Singleton-Coupled `checkDatabaseHealth`
- **Severity:** High
- **Affected Files & Symbols:** [`src/server/routes/health.routes.ts#L14-L18, L72-L154`](../../src/server/routes/health.routes.ts#L14-L18) (`createHealthRouter`), [`src/server/app.ts#L83-L90`](../../src/server/app.ts#L83-L90) (`createApp`), [`src/server/routes/index.ts#L35-L42`](../../src/server/routes/index.ts#L35-L42) (`createApiRouter`), [`src/lib/db.ts#L92-L102, L391-L400`](../../src/lib/db.ts#L391-L400) (`checkDatabaseHealth`, `getUniqueActiveClients`).
- **Evidence:** `HealthRouterOptions` accepts only `prismaClient`. Both `/health` (`createApp`) and `/api/v1/health` (`createApiRouter`) pass `{ prismaClient, sessionStore, includeRedisProbe }` and omit `authPrismaClient` and `adminPrismaClient`. `GET /health/ready` queries only `prismaClient.$queryRaw('SELECT 1')`. Meanwhile `checkDatabaseHealth()` in `src/lib/db.ts` has 0 callers and defaults to `getUniqueActiveClients()`, which unconditionally includes module-level `prisma`.
- **Exploitation / Operational Impact:** If `auth_service_login` or `admin_service_login` credentials are rotated incorrectly, locked, or blocked on a pooler tier while `app_user_login` remains healthy, readiness probes keep returning `200 OK`. Orchestrators route live traffic to broken instances, causing silent `500`/`503` outages on authentication and administration endpoints. Conversely, wiring `checkDatabaseHealth()` directly without removing `prisma` from `getUniqueActiveClients()` would open an unintended 4th connection pool.
- **Recommended Fix:** Require all three runtime clients (`prismaClient`, `authPrismaClient`, `adminPrismaClient`) in `HealthRouterOptions` (preserving distinct non-singleton checks via `assertExplicitRuntimeClients()`), probe all three pools inside `/health/ready` with bounded timeouts and a unified non-leaky `503` response on any pool failure, remove module `prisma` from `getUniqueActiveClients()`, and wire a shutdown drain flag so `/health/ready` returns `503` once shutdown starts.
- **Required Regression Test:** Unit + live PG integration tests failing each individual pool (`app`, `auth`, `admin`) independently and asserting `/health/ready` transitions `200 -> 503 -> 200` cleanly without leaking role names or URLs.

#### `LFC-02` — HTTP Listener Startup Failure (`app.listen`) Leaks All 3 Connected PostgreSQL Pools
- **Severity:** High
- **Affected Files & Symbols:** [`src/server/index.ts#L97-L101, L49-L94`](../../src/server/index.ts#L97-L101) (`bootstrap`).
- **Evidence:** Steps 1 (`connectFn`, `L50-L62`) and 2 (`createApp`, `L71-L94`) catch errors, run cleanup (partially), and honor `exitOnFailure`. Step 3 (`new Promise` around `app.listen(listenPort)` at `L98-L101`) has no `try/catch` wrapper and performs no cleanup of `runtimeClients.{appPrisma,authPrisma,adminPrisma}`, `activeRuntimeClients`, or Redis.
- **Exploitation / Operational Impact:** On `EADDRINUSE` or `EACCES`, programmatic callers (`exitOnFailure: false` or restart managers) retain three open Prisma connection pools and stale `activeRuntimeClients`; CLI runs (`require.main === module`) call `process.exit(1)` abruptly in `.catch()` (`L195-L198`) without sending PG `Terminate` packets.
- **Recommended Fix:** Wrap Step 3 in `try/catch` that disconnects all runtime DB pools (`disconnectDatabase()` / `runtimeClients`), closes any initialized Redis client, logs sanitized failure via `logger.fatal({ err: sanitizeErrorForLog(err) }, ...)`, and respects `exitOnFailure`.
- **Required Regression Test:** Bind an ephemeral TCP port (`net.createServer()` or first `bootstrap()`), run a second `bootstrap({ port, exitOnFailure: false })` expecting `EADDRINUSE`, and assert all 3 created Prisma mock/real clients disconnected cleanly and `server.close` is not leaked.

#### `LFC-03` — Graceful Shutdown (`closeRuntimeResources` / `gracefulShutdown`) Leaks Pools on Close Errors or Timeouts and Omits Complete Redis Teardown
- **Severity:** High
- **Affected Files & Symbols:** [`src/server/index.ts#L112-L190`](../../src/server/index.ts#L112-L190) (`closeRuntimeResources`, `gracefulShutdown`, signal/fatal handlers), [`src/lib/db.ts#L381-L385`](../../src/lib/db.ts#L381-L385) (`disconnectDatabase`), [`src/server/redis/redis.client.ts#L100-L110`](../../src/server/redis/redis.client.ts#L100-L110) (`disconnectRedis`), [`src/server/redis/session.store.ts#L67-L72`](../../src/server/redis/session.store.ts#L67-L72) (`RedisSessionStore`).
- **Evidence:**
  1. `closeRuntimeResources()` awaits `server.close()` *before* PG `$disconnect()` (`L113-L124`): any `server.close` rejection or 10-second `forceExitTimer` timeout exits before closing any PostgreSQL pool or Redis connection.
  2. `booted.close()` (`L189`) runs `closeRuntimeResources`, which omits `disconnectRedis()` completely, lacks idempotency (`ERR_SERVER_NOT_RUNNING` on 2nd call), and double-calls `$disconnect()` on active pools alongside `disconnectDatabase()`.
  3. Custom `options.sessionStore` Redis clients are ignored by `disconnectRedis()` (which only touches `singletonRedisClient`).
  4. `Promise.allSettled` (`L119`) and `disconnectRedis()` `catch` (`L158-L163`) swallow teardown failures (`process.exit(0)` on Redis disconnect failure), and `singletonRedisClient.quit()` (`redis.client.ts:103`) has no timeout.
  5. `uncaughtException` / `unhandledRejection` (`L174-L182`) exit immediately without draining DB/Redis, and signal listeners are never detached on `close()`.
- **Exploitation / Operational Impact:** Under container rollouts (`SIGTERM` during active keep-alive traffic or Redis slowdowns), Postgres/PgBouncer connections leak until idle timeout, programmatic callers (`booted.close()`) retain open Redis sockets and cannot call `close()` idempotently, and failed resource teardown exits `0`.
- **Recommended Fix:** Make `closeRuntimeResources()` idempotent (shared promise + mark draining for `/health/ready`), run `server.close()` with bounded drain + `closeIdleConnections()` fallback, always execute PG `$disconnect()` and `sessionStore`/Redis teardown inside a `finally`-style best-effort sequence even when `server.close()` rejects, bound `quit()` with a short timeout before `.disconnect()`, eliminate duplicate `$disconnect()` calls, track failures in shutdown exit status, and detach registered process listeners on `close()`.
- **Required Regression Test:** Full unit + integration shutdown matrix covering `SIGTERM`, `SIGINT`, repeated signals, repeated `booted.close()`, in-flight slow HTTP drain, `server.close()` rejection, DB `$disconnect()` failure, custom `sessionStore` + `disconnectRedis()` failure, and timeout fallback.

#### `LFC-04` — Unvalidated Pool Limits, Connection/Query Timeouts, and Missing `?pgbouncer=true` Enforcement on Pooled Runtime URLs
- **Severity:** High
- **Affected Files & Symbols:** [`src/lib/db.ts#L35-L40`](../../src/lib/db.ts#L35-L40) (`createPrismaClient`), [`src/config/postgres-url.ts#L123-L142, L316-L534`](../../src/config/postgres-url.ts#L123-L142) (`isPooledPostgresUrl`, `validateRuntimeStartupPostgresEnvironment`), [`.env.example#L20-L26`](../../.env.example#L20-L26).
- **Evidence:** No production validation parses or bounds `connection_limit`, `pool_timeout`, `connect_timeout`, `statement_timeout`, or `idle_in_transaction_session_timeout`. Each runtime process opens three distinct `PrismaClient` pools (potentially defaulting to `3 * (num_physical_cpus * 2 + 1)` connections if `connection_limit` is omitted vs. the `10 + 5 + 5 = 20` heuristic documented in `.env.example`). Moreover, `isPooledPostgresUrl()` classifies port `6543` and `-pooler.` / `.pooler.` hostnames as pooled, yet `validateRuntimeStartupPostgresEnvironment()` does not require `?pgbouncer=true` on detected pooled runtime URLs.
- **Exploitation / Operational Impact:** Multi-replica deployments risk exceeding PostgreSQL/PgBouncer `max_connections`, stalling indefinitely during TCP blackholes (`connect_timeout` absent), or hitting Prisma prepared-statement errors (`42P05`) against transaction-mode PgBouncer when `?pgbouncer=true` is omitted.
- **Recommended Fix:** Extend `postgres-url.ts` validation to require bounded integer `connection_limit` and `pool_timeout` (and `connect_timeout`) on production runtime URLs (or apply safe, explicitly documented defaults), require `pgbouncer=true` whenever `isPooledPostgresUrl()` matches a runtime URL in production, and document per-replica PostgreSQL connection budgets.
- **Required Regression Test:** Unit tests in `tests/server/db-lifecycle.test.ts` verifying rejection of unbounded/zero/negative `connection_limit`, invalid `pool_timeout`, and pooled port `6543` / `-pooler.` URLs missing `pgbouncer=true` in production mode.

---

### Medium Findings

#### `LFC-05` — Eager Module-Level `PrismaClient` Singletons Cause Duplicate Allocation Risk, Stale `activeRuntimeClients`, and Unverified Redis Startup
- **Severity:** Medium
- **Affected Files & Symbols:** [`src/lib/db.ts#L69-L102, L306-L308, L359, L405-L406`](../../src/lib/db.ts#L69-L102), [`src/server/index.ts#L65-L94`](../../src/server/index.ts#L65-L94), [`src/server/redis/redis.client.ts#L32`](../../src/server/redis/redis.client.ts#L32).
- **Evidence:** `src/lib/db.ts` constructs up to three module-level `PrismaClient` objects (`prisma`/`db`, `authPrisma`, `adminPrisma`) upon import, while `connectDatabase()` builds three fresh `PrismaClient` objects (`appPrisma`, `authClient`, `adminClient`). Meanwhile:
  - Calling `connectDatabase()` twice overwrites `activeRuntimeClients` (`L359`) without disconnecting the prior set.
  - When `createApp()` fails in `bootstrap()` (`L80-L94`), `disconnectDatabase()` is skipped, leaving stale disconnected clients referenced by `activeRuntimeClients`.
  - Default parameters in `getUniqueActiveClients()` (`L98`) and `checkPostgisHealth()` (`L406`) point at the unused `prisma` singleton.
  - `createRedisClient()` uses `lazyConnect: true`, so `bootstrap()` never checks Redis connectivity at startup.
- **Exploitation / Operational Impact:** Up to 6 `PrismaClient` instances coexist in memory, any accidental call to `checkDatabaseHealth()` / `checkPostgisHealth()` spins up a 4th live pool, repeated `connectDatabase()` calls leak prior active pools, and Redis outages remain invisible at startup when `includeRedisReadinessProbe` is false.
- **Recommended Fix:** Remove unused module-level `authPrisma`/`adminPrisma`/`db` exports (or make factory creation strictly explicit via `connectDatabase()`), disconnect or reject an already-active `activeRuntimeClients` before reconnecting, reset `activeRuntimeClients` in `createApp()` error cleanup, and perform an explicit Redis `ping()` check during `bootstrap()` when Redis is configured.
- **Required Regression Test:** Unit + integration tests verifying `connectDatabase()` disconnect-before-reconnect or double-connect guard, `createApp()` failure cleanup clearing `activeRuntimeClients`, and Redis unreachable detection at `bootstrap()`.

#### `LFC-06` — Unbounded Database & Redis Readiness Query Timeouts
- **Severity:** Medium
- **Affected Files & Symbols:** [`src/server/routes/health.routes.ts#L77, L101`](../../src/server/routes/health.routes.ts#L77), [`src/lib/db.ts#L326-L336`](../../src/lib/db.ts#L326-L336), [`src/server/redis/session.store.ts#L584-L592`](../../src/server/redis/session.store.ts#L584-L592).
- **Evidence:** Neither `/health/ready` (`$queryRaw('SELECT 1')`, `sessionStore.ping()`) nor `connectDatabase()` (`$connect()`, `queryPostgresRoleIdentity()`) wraps IO in a bounded timeout promise (`AbortController` / timer race) or `ioredis` `connectTimeout`/`commandTimeout`.
- **Exploitation / Operational Impact:** Half-open TCP connections or pool starvation hang `/health/ready` responses past load-balancer probe deadlines rather than failing fast with `503`.
- **Recommended Fix:** Apply a bounded probe timeout (e.g., `2000–3000ms`) across `/health/ready` pool checks and Redis `ping()`, plus bounded startup/disconnect timeouts in `connectDatabase()` and `disconnectRedis()`.
- **Required Regression Test:** Unit test with never-resolving mock `$queryRaw` / `ping()` verifying `/health/ready` fails closed with sanitized `503 SERVICE_UNAVAILABLE` within the configured timeout window.

#### `LFC-07` — Missing Lifecycle, Readiness Degradation, and Shutdown Test Coverage
- **Severity:** Medium
- **Affected Files & Symbols:** [`tests/server/db/production-client-wiring.unit.test.ts`](../../tests/server/db/production-client-wiring.unit.test.ts), [`tests/server/db-lifecycle.test.ts`](../../tests/server/db-lifecycle.test.ts), [`tests/server/health.test.ts`](../../tests/server/health.test.ts), [`tests/server/db/multi-role-identity.integration.test.ts`](../../tests/server/db/multi-role-identity.integration.test.ts).
- **Evidence:** Section 8 shows 0% automated test coverage across `app.listen()` failure cleanup, `createApp()` throw cleanup in `bootstrap()`, partial `$connect()` / `$disconnect()` failures, `auth`/`admin` `/health/ready` failures, `checkDatabaseHealth()`, and all graceful/error shutdown behaviors (`SIGTERM`, `SIGINT`, duplicate signals, `booted.close()`, in-flight draining, `server.close()` errors, Redis quit hang/failure, force-exit timer).
- **Exploitation / Operational Impact:** Lifecycle regressions ship undetected to staging/production despite 446 unit and 83 live PG integration tests passing.
- **Recommended Fix:** Add dedicated unit and live PG/Redis integration fault-injection suites covering every scenario in Section 8.
- **Required Regression Test:** Executed as mandatory CI gates in Step 9 and Step 16 (`test:integration:pg`) of `.github/workflows/database-integration.yml`.

---

### Low Findings

#### `LFC-08` — `prisma/seed.ts` Standalone `PrismaClient` Uses Implicit `DATABASE_URL` and Default Logging
- **Severity:** Low
- **Affected Files & Symbols:** [`prisma/seed.ts#L3`](../../prisma/seed.ts#L3), [`prisma/schema.prisma#L30-L35`](../../prisma/schema.prisma#L30-L35).
- **Evidence:** `const prisma = new PrismaClient()` (without `PRISMA_LOG_CONFIG` or `datasources.db.url`) binds to `DATABASE_URL` (`app_user_login`) unless overridden in the shell, rather than `DIRECT_URL` (`migration_owner`), consistent with prior audit finding `F-07`.
- **Exploitation / Operational Impact:** Running `npm run db:seed` in a clean environment populated per `.env.example` fails with `42501` instead of seeding under `migration_owner`.
- **Recommended Fix:** Construct `prisma/seed.ts`'s client with explicit `DIRECT_URL` validation (rejecting runtime/superuser roles) and `PRISMA_LOG_CONFIG`.
- **Required Regression Test:** Unit test for `seed.ts` client URL validation rejecting `app_user_login` and requiring `migration_owner` (`DIRECT_URL`).

---

### Informational Findings

#### `LFC-09` — Module-Load Env Capture Timing & Rate-Limiter Cleanup Interval Ownership
- **Severity:** Informational
- **Affected Files & Symbols:** [`src/server/index.ts#L9, L43`](../../src/server/index.ts#L9), [`src/config/env.ts#L417-L431`](../../src/config/env.ts#L417-L431), [`src/lib/db.ts#L69-L86`](../../src/lib/db.ts#L69-L86), [`src/server/middleware/rate-limiter.ts#L65-L77, L118-L123`](../../src/server/middleware/rate-limiter.ts#L65-L77).
- **Evidence:** Importing `src/server/index.ts` evaluates `env` from `process.env` and imports `src/lib/db.ts` (capturing `process.env` into dormant singletons) before `bootstrap({ env })` evaluates `options.env`. Separately, `createRateLimiter()` calls `cleanupInterval.unref()` (safe against blocking Node exit), though `RateLimiterInstance` exposes `reset()` without a `stop()` method to clear timers explicitly during programmatic teardown.
- **Recommended Fix:** Defer singleton client allocation out of `db.ts` top-level evaluation (`LFC-05`) and expose an optional `stop()` helper on `RateLimiterInstance`.

---

## 10. Traceable Evidence Matrix

| File Path | Line References Inspected | Audit Scope Covered |
|---|---|---|
| [`src/lib/db.ts`](../../src/lib/db.ts) | `L1-L575` (esp. `L35-L102, L298-L419`) | Singletons `prisma`/`db`/`authPrisma`/`adminPrisma`, `connectDatabase()`, `activeRuntimeClients`, `disconnectDatabase()`, `checkDatabaseHealth()`, `checkPostgisHealth()` |
| [`src/lib/runtime-clients.ts`](../../src/lib/runtime-clients.ts) | `L1-L115` | `DatabaseConfigurationError`, singleton blocking, `assertExplicitRuntimeClients()` |
| [`src/server/index.ts`](../../src/server/index.ts) | `L1-L201` | `bootstrap()` Stages 1–3, `closeRuntimeResources()`, `gracefulShutdown()`, `10s` timeout, signal/fatal traps |
| [`src/server/routes/health.routes.ts`](../../src/server/routes/health.routes.ts) | `L1-L157` | `GET /health`, `GET /health/ready` single-pool query, Redis probe, error sanitization |
| [`src/server/app.ts`](../../src/server/app.ts) | `L1-L112` | `createApp()` health mount (`L83-L90`) & API router mount |
| [`src/server/routes/index.ts`](../../src/server/routes/index.ts) | `L1-L72` | `createApiRouter()` health mount (`L35-L42`) & role router mounts |
| [`src/server/routes/auth.routes.ts`](../../src/server/routes/auth.routes.ts) | `L1-L358` | `authPrismaClient` wiring & `RedisSessionStore` fallback instantiation |
| [`src/server/destinations/destination.routes.ts`](../../src/server/destinations/destination.routes.ts) | `L1-L120` | Public destination `prismaClient` validation |
| [`src/server/destinations/admin-destination.routes.ts`](../../src/server/destinations/admin-destination.routes.ts) | `L1-L200` | Admin `adminPrismaClient` & `authPrismaClient` strict separation |
| [`src/server/destinations/destination.service.ts`](../../src/server/destinations/destination.service.ts) | `L1-L75` | Constructor client guard |
| [`src/server/middleware/authenticate.ts`](../../src/server/middleware/authenticate.ts) | `L1-L80, L175-L216` | Non-singleton `dbClient` check & removal of module singleton `authenticate` |
| [`src/server/middleware/error-handler.ts`](../../src/server/middleware/error-handler.ts) | `L1-L103` | Error sanitization (`sanitizeErrorForLog`) |
| [`src/server/middleware/rate-limiter.ts`](../../src/server/middleware/rate-limiter.ts) | `L1-L143` | `300s` cleanup `setInterval` & `.unref()` |
| [`src/server/services/registration.service.ts`](../../src/server/services/registration.service.ts), [`login.service.ts`](../../src/server/services/login.service.ts), [`session.service.ts`](../../src/server/services/session.service.ts) | Verified entrypoints | Fail-closed `assertValidPrismaClient` & `assertNotDefaultSingleton` |
| [`src/server/redis/redis.client.ts`](../../src/server/redis/redis.client.ts) | `L1-L110` | `lazyConnect: true`, `singletonRedisClient`, `disconnectRedis()` |
| [`src/server/redis/session.store.ts`](../../src/server/redis/session.store.ts) | `L1-L150, L450-L593` | `RedisSessionStore` methods, `ensureConnection()`, `ping()`, absence of `close`/`quit` method |
| [`src/config/postgres-url.ts`](../../src/config/postgres-url.ts) | `L1-L534` | `isPooledPostgresUrl()`, URL validation, absence of pool size/timeout/`?pgbouncer=true` enforcement |
| [`src/config/env.ts`](../../src/config/env.ts), [`src/config/logger.ts`](../../src/config/logger.ts) | `L1-L431`, `L1-L91` | Env validation, test sentinel, Pino log redaction & `sanitizeUrlSecrets()` |
| [`prisma/schema.prisma`](../../prisma/schema.prisma), [`prisma/seed.ts`](../../prisma/seed.ts), [`.env.example`](../../.env.example), [`.github/workflows/database-integration.yml`](../../.github/workflows/database-integration.yml) | Inspected relevant configs & CI env URLs (`L150-L360`) | Pool parameter documentation vs. actual CI/runtime behavior |
| `tests/server/...`, `tests/helpers/multi-role-pg.helper.ts`, `tests/unit/db.test.ts` | Lifecycle, health, wiring & multi-role suites | Test coverage audit & verification of zero unguarded runtime test pools |

---

## 11. Prioritized Remediation Plan (Recommended TASK 02-B2-E)

| Priority | Action Item | Closes |
|---|---|---|
| **P0 (Pre-Production Blocker)** | Refactor `bootstrap()` & `closeRuntimeResources()` / `gracefulShutdown()` in `src/server/index.ts` and `disconnectRedis()` in `src/server/redis/redis.client.ts`: add Step 3 (`app.listen`) cleanup, fix `createApp` cleanup to reset `activeRuntimeClients`, decouple PG/Redis disconnect from `server.close()` success/timeout, add idempotency & drain state, disconnect injected `sessionStore` clients cleanly inside `booted.close()` and `gracefulShutdown()`, bound `quit()` with a timeout fallback, return non-zero exit code on teardown error, and drain on fatal unhandled errors. | `LFC-02`, `LFC-03` |
| **P0 (Pre-Production Blocker)** | Wire `authPrismaClient` and `adminPrismaClient` into `createHealthRouter()` (`src/server/app.ts`, `src/server/routes/index.ts`, `src/server/routes/health.routes.ts`) so `GET /health/ready` checks all three runtime pools + Redis (with bounded query/ping timeouts and shutdown drain `503`), and remove module-level `prisma` from `getUniqueActiveClients()` / `checkDatabaseHealth()`. | `LFC-01`, `LFC-06` |
| **P1 (Operational Safety)** | Validate `connection_limit`, `pool_timeout`, `connect_timeout`, and mandatory `?pgbouncer=true` (when `isPooledPostgresUrl()` is true in production) inside `src/config/postgres-url.ts`. Remove unused module-level `authPrisma`/`adminPrisma`/`db`/`prisma` singletons (or disallow direct construction outside `connectDatabase()`), prevent overlapping `connectDatabase()` leaks, and optionally verify Redis connectivity cleanly at startup when configured. | `LFC-04`, `LFC-05` |
| **P1 (Verification Gate)** | Implement the missing unit and live PG/Redis fault-injection regression tests covering startup `EADDRINUSE` / `createApp` failure cleanup, partial `$connect`/`$disconnect`, multi-pool readiness degradation/recovery + timeouts, repeated `SIGTERM`/`SIGINT`/`booted.close()`, and teardown error paths. | `LFC-07` |
| **P2 (Backlog Alignment)** | Align `prisma/seed.ts` explicitly with `DIRECT_URL` (`migration_owner`) and `PRISMA_LOG_CONFIG` (`LFC-08` / prior `F-07`) and add explicit `stop()` cleanup to `RateLimiterInstance` (`LFC-09`). | `LFC-08`, `LFC-09` |

---

## 12. Final GO / NO-GO Recommendation & Read-Only Safety Attestation

### Recommendation: **Conditional NO-GO for Unattended Hosted Production Promotion**

- **Security Boundary Status (`TASK 02-B2-C`):** **PASS** — Runtime least-privilege separation (`app_user_login`, `auth_service_login`, `admin_service_login`) and server-side `pg_roles` checks work cleanly and fail closed.
- **Production Reliability & Lifecycle Status (`TASK 02-B2-D`):** **NO-GO until P0 & P1 items (`LFC-01`–`LFC-07`) are resolved.** Specifically, deploying unmodified carries unacceptable risks of silent partial outages behind green `/health/ready` checks (`LFC-01`), leaked database connections during startup bind or shutdown timeouts (`LFC-02`, `LFC-03`), and PgBouncer/pool exhaustion failures under load (`LFC-04`).
- **Development & CI Continuation Status:** **GO** to proceed with feature development and isolated CI verification while prioritizing `TASK 02-B2-E` remediation before staging/production cutover.

### Read-Only & Branch Integrity Attestation

Throughout **TASK 02-B2-D**:
1. Zero application files (`src/**`), test files (`tests/**`), CI workflows (`.github/**`), Prisma schemas (`prisma/schema.prisma`), Prisma migrations (`prisma/migrations/**`), or database roles/grants were altered.
2. Zero hosted PostgreSQL databases or hosted Redis instances were accessed or modified.
3. No `.env` files, real connection credentials, or secrets were read, logged, or embedded in this report.
4. Only `docs/security/runtime-database-pool-lifecycle-audit.md` was added on branch `feat/task-12-destination-verification`, leaving `main` (`99b117c7c6ee79b0c3778879bc32580d8dde00b8`) untouched.
