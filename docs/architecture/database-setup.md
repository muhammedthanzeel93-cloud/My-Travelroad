# Database Setup & Operations Runbook

## 1. Overview

**My Travelroad** utilizes **PostgreSQL 16** with the **PostGIS 3.4** spatial extension as its primary relational and geospatial datastore. The database layer strictly implements the Stage A domain model and database architecture approved in [`docs/architecture/database-architecture.md`](./database-architecture.md) and [`docs/architecture/domain-model.md`](./domain-model.md).

### Stage A + Audit Ledger Hardening Schema Scope (17 Tables)
1. `accounts` — Central identity registry decoupled from public profiles.
2. `account_security_credentials` — Isolated 1:1 authentication secrets and security lockouts.
3. `tourist_profiles` — Public and private user profile attributes and travel preferences.
4. `destination_categories` — Hierarchical taxonomy classification with self-referencing subcategories.
5. `destinations` — Core tourism destination storytelling entity.
6. `destination_locations` — PostGIS spherical location data (`GEOGRAPHY(Point, 4326)`), administrative hierarchy, and coordinate sensitivity flags.
7. `destination_media` — High-resolution media, licensing, and single-cover partial index.
8. `destination_opening_hours` — Operating patterns, weekly schedule intervals, seasonal notes, and fee structures.
9. `destination_verifications` — Overall verification container aggregating fact-level verifications and curator audit dates.
10. `verification_evidence` — Physical or documentary evidence (gazettes, circulars, GPS tracks, photos) supporting fact claims.
11. `verification_records` — Granular historical fact audit stamps per field (`location_coordinates`, `opening_hours`, etc.).
12. `saved_destinations` — Traveler bookmarks and trip staging (strictly one bookmark per account/destination).
13. `audit_logs` — Strictly append-only, immutable regulatory and administrative event ledger (writable by `admin_service_role` only; revoked from `audit_maintenance_role`).
14. `audit_log_telemetry` — Auxiliary privacy-protected audit telemetry (actor email, IP address, user agent, state snapshots; `SELECT` + column-scoped anonymization `UPDATE` for `audit_maintenance_role` excluding `retention_expires_at` and `audit_log_id`; direct `DELETE` revoked `42501`, physical purge permitted solely via `purge_eligible_audit_log_telemetry(INTEGER)`).
15. `destination_secondary_categories` — Many-to-many junction table supporting secondary cross-cutting category tags.
16. `audit_maintenance_runs` — Strictly append-only operational execution ledger for automated maintenance runs (`SELECT, INSERT` for `audit_maintenance_role`, `SELECT` for `admin_service_role`; `operational_metadata` validated by `ck_audit_maint_runs_metadata_safe`).
17. `audit_telemetry_purge_policy` — Singleton `migration_owner`-controlled Stage 2 purge policy gate (`purge_enabled = FALSE, purge_grace_days = NULL` fail-closed default until `AUDIT_TELEMETRY_PURGE_GRACE_DAYS` is approved).

---

## 2. Public Coordinate Privacy Architecture

### The 3-Tier Coordinate Publication Hierarchy
To prevent life-safety hazards (e.g. tourists navigating into hazardous terrain, active quarries, or river gorges) and eliminate mathematical triangulation attacks, **algorithmic pseudo-random Gaussian jitter is explicitly rejected**. Instead, coordinate privacy is governed by the database engine via a **3-Tier Publication Hierarchy**:

1. **Priority 1: Approved Official Public Visitor Access Point**
   - Curated visitor gateway: Forest Department checkpost, ticket counter, official parking area, boat jetty.
   - Safe and legally accessible outside the protected ecological or tribal boundary.
   - Projected via `public_approximate_centroid`.
2. **Priority 2: Reviewed Safe Administrative-Area Centroid**
   - Verified administrative buffer: Taluk headquarters, panchayat center, or designated buffer zone.
   - Human-reviewed by a curator during verification.
   - Projected via `public_approximate_centroid` with `public_approximate_display_name` (e.g. *"Nilambur Eco-Zone Buffer Area"*).
3. **Priority 3: Complete Coordinate Suppression (No Map Pin)**
   - When no safe gateway or reviewed centroid exists, `public_approximate_centroid` is `NULL`.
   - The public projection view `v_public_destination_locations` projects `NULL` for `public_coordinates`.
   - **Crucial Invariant**: Suppressed destinations **never fall back to exact coordinates**.

### Public Projection View: `v_public_destination_locations`
```sql
CREATE OR REPLACE VIEW v_public_destination_locations AS
SELECT
    dl.destination_id,
    dl.is_restricted,
    dl.restriction_reason,
    -- Projected coordinate: returns centroid if restricted, exact if public, or NULL if suppressed (Tier 3)
    CASE
        WHEN dl.is_restricted THEN dl.public_approximate_centroid
        ELSE dl.coordinates
    END AS public_coordinates,
    CASE
        WHEN dl.is_restricted THEN dl.public_approximate_display_name
        ELSE dl.locality
    END AS public_locality_name,
    dl.taluk_or_subdivision,
    dl.district,
    dl.state_or_province,
    dl.country_code,
    dl.postal_code,
    dl.nearest_transit_hub,
    dl.created_at,
    dl.updated_at
FROM destination_locations dl;
```

### Database-Level Access Control
- Raw `destination_locations` table access is revoked from the standard application role:
  ```sql
  REVOKE ALL ON destination_locations FROM app_user;
  GRANT SELECT ON v_public_destination_locations TO app_user;
  ```
- Ordinary application queries cannot bypass the view to inspect raw coordinates of restricted destinations.

---

## 3. Prisma Schema & SQL Migration Constraint Mapping

Every unique constraint, composite unique constraint, and foreign key relationship is explicitly mapped in [`prisma/schema.prisma`](../../prisma/schema.prisma) to eliminate schema drift:

| Table | SQL Migration Constraint Name | Prisma Declaration |
| :--- | :--- | :--- |
| `accounts` | `uq_accounts_email` | `email @unique(map: "uq_accounts_email")` |
| `accounts` | `uq_accounts_phone` | `phone @unique(map: "uq_accounts_phone")` |
| `account_security_credentials` | `fk_security_account` | `@relation(..., map: "fk_security_account")` |
| `tourist_profiles` | `uq_profiles_account_id` | `accountId @unique(map: "uq_profiles_account_id")` |
| `tourist_profiles` | `uq_profiles_handle` | `handle @unique(map: "uq_profiles_handle")` |
| `tourist_profiles` | `fk_profiles_account` | `@relation(..., map: "fk_profiles_account")` |
| `destination_categories` | `uq_categories_slug` | `slug @unique(map: "uq_categories_slug")` |
| `destination_categories` | `fk_categories_parent` | `@relation(..., map: "fk_categories_parent")` |
| `destinations` | `uq_destinations_slug` | `slug @unique(map: "uq_destinations_slug")` |
| `destinations` | `fk_destinations_primary_category` | `@relation(..., map: "fk_destinations_primary_category")` |
| `destination_secondary_categories` | `fk_sec_cat_destination` | `@relation(..., map: "fk_sec_cat_destination")` |
| `destination_secondary_categories` | `fk_sec_cat_category` | `@relation(..., map: "fk_sec_cat_category")` |
| `destination_locations` | `uq_locations_destination_id` | `destinationId @unique(map: "uq_locations_destination_id")` |
| `destination_locations` | `fk_locations_destination` | `@relation(..., map: "fk_locations_destination")` |
| `destination_media` | `fk_media_destination` | `@relation(..., map: "fk_media_destination")` |
| `destination_opening_hours` | `uq_opening_hours_destination` | `destinationId @unique(map: "uq_opening_hours_destination")` |
| `destination_opening_hours` | `fk_opening_hours_destination` | `@relation(..., map: "fk_opening_hours_destination")` |
| `destination_verifications` | `uq_verifications_destination` | `destinationId @unique(map: "uq_verifications_destination")` |
| `destination_verifications` | `fk_verifications_destination` | `@relation(..., map: "fk_verifications_destination")` |
| `destination_verifications` | `fk_verifications_curator` | `@relation(..., map: "fk_verifications_curator")` |
| `verification_evidence` | `fk_evidence_verification` | `@relation(..., map: "fk_evidence_verification")` |
| `verification_evidence` | `fk_evidence_submitter` | `@relation(..., map: "fk_evidence_submitter")` |
| `verification_records` | `fk_records_verification` | `@relation(..., map: "fk_records_verification")` |
| `verification_records` | `fk_records_destination` | `@relation(..., map: "fk_records_destination")` |
| `verification_records` | `fk_records_verifier` | `@relation(..., map: "fk_records_verifier")` |
| `verification_records` | `fk_records_evidence` | `@relation(..., map: "fk_records_evidence")` |
| `saved_destinations` | `uq_saved_destinations_account_dest` | `@@unique([accountId, destinationId], map: "uq_saved_destinations_account_dest")` |
| `saved_destinations` | `fk_saved_account` | `@relation(..., map: "fk_saved_account")` |
| `saved_destinations` | `fk_saved_destination` | `@relation(..., map: "fk_saved_destination")` |
| `audit_logs` | `fk_audit_actor` | `@relation(..., map: "fk_audit_actor")` |
| `audit_log_telemetry` | `fk_telemetry_audit` | `@relation(..., map: "fk_telemetry_audit")` |

---

## 4. Catalog of Intentionally SQL-Only Database Objects

| Object Name | Type | Purpose / Invariant Enforced |
| :--- | :--- | :--- |
| `uuid-ossp`, `pgcrypto`, `postgis` | Extensions | UUID generation and native spherical geodetic calculations |
| `idx_locations_coordinates` | GiST Index | Spatial index on raw coordinates (`coordinates`) |
| `idx_locations_public_centroid` | GiST Index (Partial) | Spatial index on `public_approximate_centroid WHERE public_approximate_centroid IS NOT NULL` |
| `idx_locations_public_coord_expr` | GiST Index (Functional) | Expression index on `(CASE WHEN is_restricted THEN public_approximate_centroid ELSE coordinates END)` for view inlining pushdown |
| `idx_media_single_cover` | B-Tree (Partial Unique) | Enforces only one cover media item per destination (`WHERE is_cover = TRUE`) |
| `idx_security_locked_until` | B-Tree (Partial) | B-tree index on `(locked_until) WHERE locked_until IS NOT NULL` |
| `idx_telemetry_expiry_batch` | B-Tree (Partial, Composite) | Stage 1 batch keyset index on `(retention_expires_at, audit_log_id) WHERE is_anonymized = FALSE` (replaces redundant `idx_telemetry_expiry`, `000009`) |
| `idx_telemetry_anonymized_purge` | B-Tree (Partial, Composite) | Stage 2 anonymized purge index on `(anonymized_at, audit_log_id) WHERE is_anonymized = TRUE AND anonymized_at IS NOT NULL` (`000009`) |
| `idx_telemetry_actor_email` | B-Tree (Partial) | B-tree index on `(actor_email) WHERE actor_email IS NOT NULL` |
| `ck_accounts_email_format` | CHECK Constraint | Regex validation for RFC-compliant email formatting |
| `ck_locations_coord_range` | CHECK Constraint | Restricts longitude to `[-180.0, 180.0]` and latitude to `[-90.0, 90.0]` |
| `ck_locations_coord_valid` | CHECK Constraint | Validates OGC Simple Features point geometry (`ST_IsValid`) |
| `ck_locations_restricted_centroid` | CHECK Constraint | Enforces that restricted destinations must carry an approved `public_approximate_display_name` |
| `ck_security_no_system_account` | CHECK Constraint | Prevents root system account from acquiring security credentials |
| `ck_profiles_no_system_account` | CHECK Constraint | Prevents root system account from acquiring tourist profiles |
| `ck_saved_no_system_account` | CHECK Constraint | Prevents root system account from saving destination bookmarks |
| `trg_guard_system_account` | Trigger | Protects all 8 identity fields of root system account and blocks deletion |
| `trg_guard_no_system_credentials` | Trigger | Cross-table trigger preventing any `type = 'system'` account from having credentials |
| `trg_guard_no_system_profiles` | Trigger | Cross-table trigger preventing any `type = 'system'` account from having tourist profiles |
| `trg_guard_no_system_bookmarks` | Trigger | Cross-table trigger preventing any `type = 'system'` account from saving destinations |
| `trg_guard_system_type_transition` | Trigger | Prevents non-system accounts from transitioning to `system` if child records exist |
| `trg_audit_logs_immutable` | Trigger | Enforces append-only immutability on `audit_logs` (blocks `UPDATE` and `DELETE`) |
| `trg_audit_maintenance_runs_immutable` | Trigger | Enforces append-only immutability on `audit_maintenance_runs` (blocks `UPDATE` and `DELETE`) |
| `purge_eligible_audit_log_telemetry(INTEGER)` | Function (`SECURITY DEFINER`) | `migration_owner`-owned bounded Stage 2 purge entrypoint (`EXECUTE` strictly for `audit_maintenance_role`, fail-closed on `audit_telemetry_purge_policy`) |
| `is_valid_audit_maintenance_metadata(JSONB)` | Function (`IMMUTABLE`) | Validates strict scalar operational allowlist & secret/PII exclusion for `ck_audit_maint_runs_metadata_safe` |
| `v_public_destination_locations` | View | Projects sanitized 3-Tier public coordinates and masked locality names |
| `v_domain_audit_logs` | View | Reconstructs composite domain audit log model with telemetry (`admin_service_role` read only post-Phase 7) |
| `app_user`, `auth_service_role`, `admin_service_role`, `audit_maintenance_role` | Group Roles (`NOLOGIN`, `NOINHERIT`) | Least-privilege capability groups holding all table/view/column grants |
| `app_user_login`, `auth_service_login`, `admin_service_login`, `audit_maintenance_login` | Runtime Service Accounts (`LOGIN`, `INHERIT`) | Password-isolated service identities inheriting strictly 1:1 from their matching `NOLOGIN` group role |
| `migration_owner` | Migration Owner (`LOGIN`, `NOINHERIT`) | Unpooled schema & Prisma Migrate/seed identity (`DIRECT_URL`); owns `public` app tables/views/functions without `SUPERUSER`, `CREATEDB`, or `CREATEROLE`; never used by runtime pools |

### Complete Object Ownership Model
- **Schema `public`**: `PUBLIC` and all 8 runtime roles hold `CREATE` revoked (runtime roles hold `USAGE` only). `migration_owner` holds explicit `USAGE, CREATE ON SCHEMA public` (plus `USAGE` on `extensions` if separate).
- **PostGIS & Extensions (`uuid-ossp`, `postgis`)**: Pre-enabled once by provider/bootstrap owner (`postgres`/`rdsadmin`); `spatial_ref_sys`, `geometry_columns`, and `geography_columns` remain owned by the extension owner and are never altered to runtime roles.
- **Application Objects Owned by Non-Superuser `migration_owner`**: Bootstrap Phase 6 (`000006`) transferred all initial `15` tables (+ `_prisma_migrations`), `2` views, and `4` trigger functions (`6` triggers) to `migration_owner`; subsequent post-bootstrap migrations (`000007`–`000009`, adding `audit_maintenance_runs`, `audit_telemetry_purge_policy`, `trg_prevent_audit_maintenance_runs_mutation()`, `purge_eligible_audit_log_telemetry(INTEGER)`, `is_valid_audit_maintenance_metadata(JSONB)`, and telemetry retention partial indexes `idx_telemetry_expiry_batch` & `idx_telemetry_anonymized_purge` for `17` tables, `2` views, and `7` `migration_owner` functions) are created directly as `migration_owner`, including `v_public_destination_locations` (`security_barrier=true`, `security_invoker=false`), `trg_prevent_system_account_child_records()` (`SECURITY DEFINER SET search_path = pg_catalog, public`), and `purge_eligible_audit_log_telemetry(INTEGER)` (`SECURITY DEFINER SET search_path = pg_catalog, public`). Because `migration_owner` owns existing relations and holds `CREATE` on `public`, subsequent Prisma migrations execute cleanly without `SUPERUSER`.

---

## 5. Local Setup via Docker Compose

```yaml
version: '3.8'

services:
  postgres:
    image: postgis/postgis:16-3.4
    container_name: mytravelroad-postgres
    restart: unless-stopped
    environment:
      POSTGRES_DB: mytravelroad
      POSTGRES_USER: postgres
      POSTGRES_PASSWORD: <your_secure_password>
    ports:
      - "5432:5432"
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres -d mytravelroad"]
      interval: 5s
      timeout: 5s
      retries: 5

volumes:
  pgdata:
```

### Starting the Container
```bash
docker compose up -d
```

---

## 6. Environment Configuration

Copy the template from `.env.example` to `.env`:

```bash
cp .env.example .env
```

```env
DATABASE_URL="postgresql://app_user_login:<your_secure_password>@localhost:5432/mytravelroad?schema=public&connection_limit=10"
DIRECT_URL="postgresql://migration_owner:<your_secure_password>@localhost:5432/mytravelroad?schema=public"
NODE_ENV="development"
```

### Hosted / Production Exact Two-Layer Connection Identity Mapping
In production (`NODE_ENV="production"`), the application enforces strict 1:1 connection-to-identity mapping and zero secret leakage across four URLs targeting the same database:
- **`DATABASE_URL`**: `app_user_login` -> member of `app_user` (`NOLOGIN`) for public discovery (`v_public_destination_locations` only), categories, bookmarks, and traveler profiles.
- **`DATABASE_AUTH_URL`**: `auth_service_login` -> member of `auth_service_role` (`NOLOGIN`) for registration, login, lockout updates, refresh validation, and `/me`.
- **`DATABASE_ADMIN_URL`**: `admin_service_login` -> member of `admin_service_role` (`NOLOGIN`) for curator/admin destination management, raw coordinate inspection, and append-only audit insertion.
- **`DATABASE_AUDIT_URL`** *(optional for HTTP API nodes; mandatory when `AUDIT_WORKER_ENABLED="true"` or via `connectAuditDatabase()`)*: `audit_maintenance_login` -> member of `audit_maintenance_role` (`NOLOGIN`) for telemetry retention (`AUDIT_TELEMETRY_RETENTION_DAYS`, default `90`, max `365`). Never falls back to `DATABASE_URL`, `DIRECT_URL`, or any web singleton.
- **`DIRECT_URL`**: `migration_owner` (`LOGIN`, `NOINHERIT`, strictly unpooled, non-transaction-pooler) for `prisma migrate deploy` and `prisma db seed`.
- *(Optional explicit provider identity overrides)*: Only if a managed provider mandates role name prefixes or Supavisor pooled suffixes, explicitly set `DB_USERNAME_PREFIX` (`^[a-z][a-z0-9_]{0,30}_$`) and/or `DB_POOLER_TENANT_ID` (`^[a-z0-9]{4,32}$`). Arbitrary usernames are never accepted.

### Connection Pool Limits, Timeouts & PgBouncer Enforcement Policy (`LFC-04` / `E3-R1`–`E3-R3`)

Because each Node.js process creates **three independent `PrismaClient` pools** (`app_user_login`, `auth_service_login`, `admin_service_login`), omitting `connection_limit` would trigger Prisma's default (`num_physical_cpus * 2 + 1` per client), allocating `3 * (num_physical_cpus * 2 + 1)` connections per replica and risking exhaustion of PostgreSQL/PgBouncer limits. Startup and environment validation enforce the following fail-closed policy before binding HTTP traffic:

1. **Per-Role Connection Limits & Defaults (`connection_limit`):**
   - `DATABASE_URL` (`app_user_login`): integer **`1..15`** (non-production default policy: **`10`**).
   - `DATABASE_AUTH_URL` (`auth_service_login`): integer **`1..10`** (non-production default policy: **`5`**).
   - `DATABASE_ADMIN_URL` (`admin_service_login`): integer **`1..10`** (non-production default policy: **`5`**).
   - `DATABASE_AUDIT_URL` (`audit_maintenance_login`): integer **`1..2`** (default policy: **`1`**; budgeted separately from API replica pools).
   - `DIRECT_URL` (`migration_owner`): optional for CLI/migration commands; if supplied, must be integer **`1..5`**.
2. **Per-Instance Budget vs. Deployment-Wide Connection Calculation:**
   - **Per-Instance Setting Only:** `DB_MAX_POOL_CONNECTIONS` (integer **`3..30`**, default **`20 = 10 + 5 + 5`**) bounds the combined `DATABASE_URL + DATABASE_AUTH_URL + DATABASE_ADMIN_URL` `connection_limit` inside **one single Node.js application process** (excluding `DATABASE_AUDIT_URL`). **This per-instance setting alone does NOT guarantee database-wide connection safety across multi-replica deployments.**
   - **Deployment-Wide Total Calculation:** Operators must size cluster capacity using:
     $$\text{Total\_Max\_DB\_Connections} = (R_{\max} \times \text{DB\_MAX\_POOL\_CONNECTIONS}) + C_{\text{mig}} + C_{\text{audit}} + C_{\text{ops}}$$
     where $R_{\max}$ is the maximum concurrent replica count (including HPA max + rolling-deploy surge replicas), $C_{\text{mig}}$ is `migration_owner` (`DIRECT_URL`) connections (typically `1..5`), $C_{\text{audit}}$ is `audit_maintenance_login` connections (default `1`, allowed **`0..2`**), and $C_{\text{ops}}$ is superuser/provider/monitoring/DBA reserve (typically `10..20`). Use optional `DB_DEPLOYMENT_MAX_CONNECTIONS` + `DB_MAX_REPLICAS` (or programmatic `assertDeploymentPoolBudgetWithinLimit()`) to reject configurations exceeding total PostgreSQL capacity fail-closed.
   - **Capacity Example (`max_connections = 100` without external pooler):** With `DB_MAX_POOL_CONNECTIONS = 20` and non-app reserves $C_{\text{mig}}(5) + C_{\text{audit}}(2) + C_{\text{ops}}(13) = 20$, at most **$R_{\max} = 4$ concurrent replicas** ($4 \times 20 + 20 = 100$) can run safely; scaling beyond 4 replicas requires lowering `DB_MAX_POOL_CONNECTIONS` proportionally (e.g. `10` per replica -> up to `8` replicas) or routing runtime traffic through PgBouncer/Supavisor (`R_max * DB_MAX_POOL_CONNECTIONS <= PgBouncer max_client_conn` while backend `default_pool_size` stays within PostgreSQL limits).
3. **Timeout & Prepared Statement Bounds:**
   - **`connect_timeout`:** integer **`1..30` seconds** (Prisma/runtime default **`5`s**; `0`/negative rejected to prevent unbounded TCP stalls).
   - **`pool_timeout`:** integer **`1..30` seconds** (Prisma/runtime default **`10`s**; `0`/negative rejected to bound queue wait).
   - **`socket_timeout` (optional):** integer **`1..60` seconds** when set.
   - **`statement_cache_size` (optional):** integer **`0..1000`** when set; must be **`0`** (or omitted) when transaction pooling or `pgbouncer=true` is active.
   - **Production vs. Non-Production:** In `NODE_ENV="production"`, explicit `connection_limit`, `connect_timeout`, and `pool_timeout` are **mandatory** on all three runtime URLs (invalid or missing values fail startup immediately without rewriting URLs). In `development` / `test` / CI, omitting them is permitted and `connectDatabase()` materializes safe documented defaults (`10/5/5`, `5s`, `10s`) only onto valid URLs.
4. **Prisma Supported Parameters, Classification Semantics & Verification Boundaries (`E3-R1` / `E3-R3`):**
   - **Unsupported URL Parameters Rejected (`E3-R1`):** Prisma Client `5.22.0` does **not** support `pool_mode` as a datasource query parameter. Runtime and `DIRECT_URL` validation accepts only Prisma-supported query keys (`schema`, `connection_limit`, `connect_timeout`, `pool_timeout`, `socket_timeout`, `statement_cache_size`, `pgbouncer`, `sslmode`, `sslcert`, `sslkey`, `sslrootcert`, `sslidentity`, `sslpassword`, `sslaccept`, `channel_binding`, `application_name`) and rejects `pool_mode` or unknown keys before calling `createPrismaClient()`. Configure server-side pooler metadata cleanly via optional `DB_PGBOUNCER_MODE` (`"transaction" | "session" | "statement"`), which is never forwarded into Prisma URLs.
   - **What Is Detected from URLs (Heuristics Only):**
     - *Detected pooler endpoint (`isDetectedPoolerEndpoint` / `isPooled` / `isPooledPostgresUrl()`)*: matches **only** endpoint heuristics — port `6543` (`hasTransactionPoolerPortHeuristic`) or pooler DNS patterns (`-pooler.`, `.pooler.`, `pooler.`, `pgbouncer.`, `.pgbouncer.`, i.e. `hasPoolerHostnameHeuristic`). Enables `DB_POOLER_TENANT_ID` suffixes on runtime URLs and remains forbidden on `DIRECT_URL`. DNS patterns suggest a likely pooler host, **not** its server `pool_mode`, and `?pgbouncer=true` alone does **not** classify an endpoint as pooled.
     - *Port `6543` heuristic (`hasTransactionPoolerPortHeuristic`)*: treated as a common managed-provider port convention for transaction pooling (not remote verification). To preserve transaction-pooling safety when remote server mode cannot be verified, runtime URLs on port `6543` require `?pgbouncer=true`; session-mode endpoints on port `5432` (such as `*.pooler.*:5432`) do not force `pgbouncer=true`.
   - **What Prisma's `pgbouncer=true` Flag Actually Controls (Prisma `5.22.0 / Quaint`):**
     - Appending `?pgbouncer=true` (`hasPrismaPgBouncerCompatibilityFlag`) is a **client-side compatibility flag** and is **not** evidence that the URL points to a pooler endpoint or what `pool_mode` the server runs. It instructs Prisma Client's Rust Query Engine (`quaint`) to run in PgBouncer compatibility mode: disabling client-side named prepared-statement caching (`statement_cache_size`) and avoiding persistent session-bound prepared statement reuse (using cleanup such as `DEALLOCATE ALL` where applicable) so transaction-multiplexed backends do not hit `SQLSTATE 42P05` collisions on PgBouncer `< 1.21` or when `max_prepared_statements = 0`.
     - Because it is not an endpoint indicator, `?pgbouncer=true` on a plain non-pooler hostname/port returns `isDetectedPoolerEndpoint: false` / `isPooled: false` and does **not** permit `DB_POOLER_TENANT_ID` username suffixes (`DIRECT_URL` still rejects `?pgbouncer=true` independently). Combining `?pgbouncer=true` with explicit `statement_cache_size > 0` is a direct Prisma configuration contradiction and is rejected; combining `pgbouncer=true` with `DB_PGBOUNCER_MODE="session"` (when `statement_cache_size` is omitted or `0`) works cleanly in Prisma `5.22.0` (only disabling prepared-statement caching unnecessarily) and is therefore accepted.
   - **What Is Declared by the Operator (`DB_PGBOUNCER_MODE`):**
     - `DB_PGBOUNCER_MODE` sets `declaredPgBouncerServerMode` (`isTransactionPoolingDeclared`, `isStatementPoolingDeclared`, `isSessionPoolingDeclared`).
     - Declaring `"transaction"` or `"statement"` requires `?pgbouncer=true` on all runtime URLs (even on non-`6543` ports or custom hostnames) and rejects `pgbouncer=false` or `statement_cache_size > 0`.
     - Declaring `"session"` permits `*.pooler.*:5432` (and custom hosts/ports) without `?pgbouncer=true` so prepared statements remain enabled, also accepts `?pgbouncer=true` (redundant compatibility mode, unless `statement_cache_size > 0`), and keeps requiring `?pgbouncer=true` on port `6543` as a failsafe since remote mode cannot be verified.
   - **What Cannot Be Remotely Verified:** Local validation parses URLs and operator-declared `DB_PGBOUNCER_MODE` only (`isRemoteServerModeVerified: false` always). It **cannot** connect to external PgBouncer admin interfaces or inspect remote `pool_mode`, `max_prepared_statements`, `default_pool_size`, or `max_client_conn`. Because port-`5432` or custom-port poolers can run in either session or transaction mode remotely, operators running transaction mode on non-`6543` ports MUST append `pgbouncer=true` and set `DB_PGBOUNCER_MODE="transaction"`. Duplicate or mixed-case query keys (`?connection_limit=5&CONNECTION_LIMIT=50`, `?sslmode=verify-full&sslmode=disable`) are rejected fail-closed.
   - **Unpooled `DIRECT_URL`:** `DIRECT_URL` rejects `pgbouncer=true`, `pool_mode`, port `6543`, pooler hostnames, and `DB_POOLER_TENANT_ID` across all environments.
5. **Valid & Invalid Connection URL Examples (Placeholder Credentials Only):**
   - **Valid Production Transaction-Pooled Runtime (`DB_PGBOUNCER_MODE="transaction"`) + Unpooled Direct Migration:**
     - `DATABASE_URL="postgresql://app_user_login:PASSWORD@ep-demo-pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10"`
     - `DATABASE_AUTH_URL="postgresql://auth_service_login:PASSWORD@ep-demo-pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10"`
     - `DATABASE_ADMIN_URL="postgresql://admin_service_login:PASSWORD@ep-demo-pooler.example.com:6543/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full&connection_limit=5&connect_timeout=5&pool_timeout=10"`
     - `DIRECT_URL="postgresql://migration_owner:PASSWORD@db.example.com:5432/mytravelroad?schema=public&sslmode=verify-full"`
   - **Valid Session-Pooler Runtime (`DB_PGBOUNCER_MODE="session"`, port `5432` without `pgbouncer=true`):**
     - `DATABASE_URL="postgresql://app_user_login.tenant123:PASSWORD@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?schema=public&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10"`
   - **Valid Custom-Port Endpoint Using Prisma Compatibility Flag (`pgbouncer=true` without `DB_PGBOUNCER_MODE`):**
     - `DATABASE_URL="postgresql://app_user_login:PASSWORD@custom-db.internal.example.com:6432/mytravelroad?schema=public&pgbouncer=true&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10"`
   - **Invalid Examples (Rejected Fail-Closed):**
     - `postgresql://app_user_login:PASSWORD@db.example.com:6543/mytravelroad?pgbouncer=true&pool_mode=transaction&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10` *(unsupported `pool_mode` parameter in Prisma URL; move to `DB_PGBOUNCER_MODE`)*
     - `postgresql://app_user_login:PASSWORD@db.example.com:6543/mytravelroad?sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10` *(missing `pgbouncer=true` on port `6543` convention heuristic)*
     - `postgresql://app_user_login:PASSWORD@db.example.com:6543/mytravelroad?pgbouncer=true&statement_cache_size=100&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10` *(contradictory Prisma flags: `pgbouncer=true` disables statement cache while `statement_cache_size > 0` demands caching)*
     - `postgresql://app_user_login:PASSWORD@db.example.com:5432/mytravelroad?pgbouncer=false&sslmode=verify-full&connection_limit=10&connect_timeout=5&pool_timeout=10` *with `DB_PGBOUNCER_MODE="transaction"` (contradicts declared transaction pooling)*
     - `postgresql://app_user_login:PASSWORD@localhost:5432/mytravelroad?connection_limit=0` *(zero pool size)*
     - `postgresql://migration_owner:PASSWORD@aws-0-ap-south-1.pooler.example.com:5432/mytravelroad?sslmode=verify-full` *(pooler host forbidden on `DIRECT_URL`)*

For fresh self-hosted setup or managed PostgreSQL providers that restrict `CREATEROLE`, a DBA must pre-enable extensions, create the 9 roles and 1:1 memberships, grant `USAGE, CREATE` on `public` to `migration_owner`, and transfer ownership of any pre-existing app objects (injecting strong secrets out-of-band) before running migrations:
```sql
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "postgis";

CREATE ROLE app_user WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE auth_service_role WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE admin_service_role WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE audit_maintenance_role WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;

CREATE ROLE app_user_login WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE auth_service_login WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE admin_service_login WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE audit_maintenance_login WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE migration_owner WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;

GRANT app_user TO app_user_login;
GRANT auth_service_role TO auth_service_login;
GRANT admin_service_role TO admin_service_login;
GRANT audit_maintenance_role TO audit_maintenance_login;

GRANT USAGE, CREATE ON SCHEMA public TO migration_owner;
```

---

## 7. Migration & Seeding Execution

### Staged Migration Privilege Model (`bootstrap` vs `migration_owner`)
`prisma/schema.prisma` sets `url = env("DATABASE_URL")` and `directUrl = env("DIRECT_URL")`. On Prisma `5.22.0`, `prisma migrate deploy` and `prisma migrate status` connect strictly via `DIRECT_URL` (`directUrl` takes precedence over `url` in Prisma's `getConfig` / `schema-engine`, though `DATABASE_URL` must remain syntactically defined).

1. **Stage 1 — Initial Bootstrap Prerequisites (`000001`–`000005` via bootstrap `postgres`):**
   - Executed strictly for the immutable first 5 migrations (`000001` enables `uuid-ossp` & `postgis`; `000003`/`000005` provision the 9 cluster roles including `migration_owner` itself).
2. **Stage 2 — Ownership Establishment (`000006` via schema/object owner `postgres`):**
   - Executes strictly `20261202000006_phase6_migration_ownership_hardening`, which hardens `migration_owner` (`NOINHERIT`), grants `USAGE, CREATE ON SCHEMA public`, and transfers ownership of `_prisma_migrations`, all `15` tables, `2` views, and `4` trigger functions to `migration_owner`. Immediately afterward, passwords are provisioned via stdin.
3. **Stage 3 — All Post-Bootstrap Migrations (`000007+`, non-superuser `migration_owner` only):**
   - Every committed migration after `20261202000006` runs exclusively over unpooled `DIRECT_URL` as `migration_owner` (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`) with `DATABASE_URL` pointing at `app_user_login` (or the unreachable sentinel in CI). In CI (`--phase=bootstrap` followed by `--phase=verify`), backdated migrations `<= 20261202000006` and superuser post-bootstrap executions are rejected fail-closed server-side.

```bash
# 1. Generate Prisma Client
npm run db:generate

# 2. Deploy version-controlled migrations (uses DIRECT_URL -> migration_owner post-Phase 6)
npm run db:migrate

# 3. Seed Root System Account & Baseline Taxonomy (execute under migration_owner credentials)
npm run db:seed
```

---

## 8. Verification & Testing

### 1. Automated Database Helper Unit Tests
```bash
npm run test:db
```
*Validates coordinate bounds, NaN/Infinity rejection, bounding box envelopes, antimeridian crossing, and parameterized Prisma.sql builders.*

### 2. Fail-Closed SQL & Multi-LOGIN Verification Suites
When connected to an isolated PostgreSQL 16 + PostGIS 3.4 test database, execute the fail-closed verification suites using the portable npm runner or explicit `psql` modes:

```bash
# 1. Full fail-closed suite (catalog invariants + real multi-LOGIN runtime & DDL probes)
ALLOW_DESTRUCTIVE_DB_TESTS=true \
TEST_DATABASE_URL="postgresql://postgres:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
TEST_APP_DATABASE_URL="postgresql://app_user_login:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
TEST_AUTH_DATABASE_URL="postgresql://auth_service_login:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
TEST_ADMIN_DATABASE_URL="postgresql://admin_service_login:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
TEST_AUDIT_DATABASE_URL="postgresql://audit_maintenance_login:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
TEST_MIGRATION_DATABASE_URL="postgresql://migration_owner:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
npm run test:sql

# 2. Explicit catalog-only inspection (live runtime roles & DDL reported explicitly as NOT RUN)
ALLOW_DESTRUCTIVE_DB_TESTS=true \
TEST_DATABASE_URL="postgresql://postgres:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
npm run test:sql:catalog

# 3. Dedicated real-LOGIN isolation & migration_owner DDL checks only
ALLOW_DESTRUCTIVE_DB_TESTS=true \
TEST_DATABASE_URL="postgresql://postgres:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
TEST_APP_DATABASE_URL="postgresql://app_user_login:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
TEST_AUTH_DATABASE_URL="postgresql://auth_service_login:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
TEST_ADMIN_DATABASE_URL="postgresql://admin_service_login:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
TEST_AUDIT_DATABASE_URL="postgresql://audit_maintenance_login:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
TEST_MIGRATION_DATABASE_URL="postgresql://migration_owner:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
npm run test:sql:roles

# 4. Staged bootstrap + non-superuser migration_owner verification (CI sequence)
ALLOW_DESTRUCTIVE_DB_TESTS=true \
TEST_DATABASE_URL="postgresql://postgres:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
npm run test:sql:migrations -- --phase=bootstrap

ALLOW_DESTRUCTIVE_DB_TESTS=true \
TEST_DATABASE_URL="postgresql://postgres:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
TEST_APP_DATABASE_URL="postgresql://app_user_login:<password>@127.0.0.1:5432/mytravelroad_test?sslmode=disable" \
TEST_MIGRATION_DATABASE_URL="postgresql://migration_owner:<password>@127.0.0.1:5432/mytravelroad_test?schema=public&sslmode=disable" \
npm run test:sql:migrations -- --phase=verify

# 5. Separate Vitest PostgreSQL/PostGIS & Redis integration suites
npm run test:integration:pg
npm run test:integration:redis

# 6. Direct single-session psql run (fail-closed if session cannot switch all 5 LOGIN identities)
psql -X -v ON_ERROR_STOP=1 -U postgres -d mytravelroad_test -f tests/sql/verification_tests.sql
```

*Fail-Closed Safety & Credential Handling:*
- *Never falls back to `DATABASE_URL`, `DATABASE_AUTH_URL`, `DATABASE_ADMIN_URL`, `DIRECT_URL`, or ambient `PG*` variables.*
- *Validates `ALLOW_DESTRUCTIVE_DB_TESTS=true`, `NODE_ENV !== "production"`, `assertTestDatabaseSafety()`, exact expected usernames (`app_user_login`, `auth_service_login`, `admin_service_login`, `audit_maintenance_login`, `migration_owner`), and identical host/port/database across all 6 test URLs.*
- *Builds an explicit, minimal child-process environment allowlist (`PATH`, locale/temp/home discovery, `PGPASSFILE`, and client TLS paths) rather than copying `process.env`, excluding all unrelated secrets, other `*_DATABASE_URL` strings, `PSQL_BIN`, and ambient overriding `PG*` variables while injecting only the active target's `PGPASSWORD` and `PGSSLMODE`.*
- *All mutable probes execute inside `BEGIN; ... ROLLBACK;` transactions, with deterministic fixture seeding (`tests/sql/roles/setup_fixture.sql`) and guaranteed `finally` cleanup (`tests/sql/roles/teardown_fixture.sql`).*
- *Summary output explicitly distinguishes all 5 verification scopes (`SQL catalog inspection`, `Live runtime-role authentication tests`, `Migration-owner DDL tests`, `PostgreSQL/PostGIS integration tests`, `Redis integration tests`) and never reports unexecuted categories as `PASSED`.*

### 3. Prisma Schema Drift Check
```bash
npx prisma migrate diff --from-schema-datamodel prisma/schema.prisma --to-schema-datasource prisma/schema.prisma
```
*Verifies 0 drift across tables, columns, unique constraints, and foreign key relations.*

---

## 9. TypeScript Application Integration

```typescript
import { prisma, createPointGeographySql, createBoundingBoxWhereClause, BoundingBox } from "@/lib/db";

// Spatial bounding box query using parameterized Prisma tagged templates
const box: BoundingBox = { minLon: 75.8, minLat: 10.8, maxLon: 76.4, maxLat: 11.4 };
const whereClause = createBoundingBoxWhereClause(box);

const nearbyLocations = await prisma.$queryRaw`
  SELECT
    destination_id,
    public_locality_name,
    is_restricted,
    ST_AsGeoJSON(public_coordinates) AS geojson
  FROM v_public_destination_locations dl
  WHERE ${whereClause}
  LIMIT 50;
`;
```
