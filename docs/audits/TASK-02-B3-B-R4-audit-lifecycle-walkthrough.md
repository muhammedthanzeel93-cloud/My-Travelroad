# TASK 02-B3-B-R4 — Audit PrismaClient Terminal-Failure Reuse Remediation Walkthrough

**Branch:** `feat/task-12-destination-verification`  
**Baseline Commit:** `7045395aa8f33a2f9942add609bd5d6db081aa49` (CI Run `47531241298`: `success`)  
**Scope:** Timeout-safe and terminal-failure-safe audit `PrismaClient` reuse guard in `src/lib/db.ts` and regression coverage in `tests/server/db/audit-worker-config.unit.test.ts`. No schema, migration, role/grant, worker, or `main` changes.

---

## 1. Finding — Failed Audit Client Reuse Gap

In `src/lib/db.ts` (`connectAuditDatabase()`), `auditClientDisconnectStates` was previously inspected only for `status === "pending"` before `$connect()`, and `status === "disconnected"` was deleted after `$connect()`. When a `PrismaClient` instance had settled with `status === "failed"` (because its prior `$disconnect()` rejected), supplying that same client again via `clientFactory` bypassed any terminal-failure check and invoked `auditClient.$connect()` again, violating the documented terminal-failure policy.

In addition, deleting `status === "disconnected"` only *after* `await auditClient.$connect()` meant an aborted `$connect()` on a reused cleanly-disconnected client would still see `"disconnected"` in `catch` rollback and skip `$disconnect()` cleanup.

---

## 2. Terminal Failed-Client Lifecycle Policy

1. **Failed-client reuse forbidden:** Once a `PrismaClient` instance settles with `auditClientDisconnectStates.get(client).status === "failed"`, that client instance is permanently tainted for both `connectAuditDatabase()` and `disconnectAuditDatabase(client)`:
   - `connectAuditDatabase()` checks `auditClientDisconnectStates.get(auditClient)` immediately after constructing and validating uniqueness of `auditClient` — strictly **before** `disconnectAuditOnError = true` and `await auditClient.$connect()`.
   - When `status === "failed"`, `connectAuditDatabase()` throws `DatabaseConfigurationError`:
     `AUDIT DATABASE LIFECYCLE ERROR: Cannot reuse an audit database client whose previous disconnect failed (<sanitized reason>). Create a fresh client instance.`
   - The `{ status: "failed", error }` entry in `auditClientDisconnectStates` is **never cleared or overwritten**.
   - Embedded URL passwords, tokens, and secrets remain scrubbed via `sanitizeUrlSecrets()`.
2. **Existing lifecycle states preserved:**
   - **No prior disconnect state:** Connects normally.
   - **`status === "pending"`:** Still rejected before `$connect()` with `Audit database client disconnect is currently in progress.`
   - **`status === "disconnected"`:** Cleared immediately before `disconnectAuditOnError = true; await auditClient.$connect();` (after `pending`, `failed`, and `attempt.cancelled` checks pass) so clean client reuse continues working and mid-connect cancellations still clean up properly.
3. **Global recovery:** After a failed client's teardown settles and global `activeAuditClient` / `activeAuditDisconnectPromise` clear, instantiating and connecting a **fresh** `PrismaClient` succeeds normally.

---

## 3. Code & Regression Test Changes

- **`src/lib/db.ts`:**
  - Read `const clientDisconnectState = auditClientDisconnectStates.get(auditClient);` once before `$connect()`.
  - Reject `"pending"` and `"failed"` states before touching `attempt.auditClient` or calling `auditClient.$connect()`, preserving the sanitized disconnect failure reason without exposing credentials and without clearing the `"failed"` WeakMap entry.
  - Move clearing of `"disconnected"` state immediately prior to `disconnectAuditOnError = true; await auditClient.$connect();`.
- **`tests/server/db/audit-worker-config.unit.test.ts` (`12 tests` total):**
  - Added deterministic R4 regression test proving:
    1. A client whose `$disconnect()` previously rejected with embedded credentials cannot be reused (`DatabaseConfigurationError` identifying the failed-client condition, preserving the sanitized disconnect reason, zero secret leakage, `$connect()` not called again).
    2. Both repeated `connectAuditDatabase()` reuse attempts and subsequent `disconnectAuditDatabase(failedClient)` calls continue seeing the preserved terminal `"failed"` state (`$connect()` stays at `1`, `$disconnect()` stays at `1`).
    3. A fresh `PrismaClient` connects and disconnects cleanly after the failed client's teardown settled.
    4. A client whose previous `$disconnect()` succeeded (`status === "disconnected"`) still supports clean reuse (`$connect` and `$disconnect` each invoked twice across two lifecycles).
    5. A client with a `"pending"` explicit disconnect still rejects before `$connect()`.

---

## 4. Validation & CI Coverage

### Local Validation (Post-Final-Edit)
- `git diff --check`: exited `0`.
- `git diff --name-only 7045395aa8f33a2f9942add609bd5d6db081aa49..HEAD -- prisma/`: empty (no schema or migration changes).
- `npx prisma validate`: exited `0`.
- `npm run lint`: exited `0` (`✔ No ESLint warnings or errors`).
- `npm run test:db`: exited `0` (`39 passed, 0 failed`).
- `npx tsc --noEmit --incremental false`: exited `0`.
- Focused 8-file Vitest suite (`tests/server/db/audit-worker-config.unit.test.ts` + 7 related runtime/safety suites): **`8 passed (8)` files / `80 passed (80)` tests**.
- Full `npm test`: **`31 passed` unit test files / `516 passed` tests**; `7` live PostgreSQL/Redis integration files (`99 skipped` tests) halted cleanly at `beforeAll` environment safety guards because hosted PG/Redis are omitted locally per scope restrictions.

### GitHub Actions CI
- `.github/workflows/database-integration.yml` executes `tests/server/db/audit-worker-config.unit.test.ts` in the offline Vitest verification step alongside migration-owner Stages 1–4, SQL catalog & live 5-role checks, PostgreSQL/PostGIS integration, and Redis integration upon pushing to `feat/task-12-destination-verification` (verified on commit push and reported with exact Run ID in the task completion report).
