-- ==============================================================================
-- My Travelroad — SQL Catalog & Invariant Inspection Suite ONLY
-- ==============================================================================
-- Executes Tests 1-16 and Test 17A (catalog privilege boundaries).
-- Explicitly DOES NOT run live per-LOGIN authentication or migration DDL probes;
-- use `npm run test:sql` (multi-session runner) for full runtime verification.
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

\ir partials/catalog_and_invariant_checks.sql

DO $$
BEGIN
    RAISE NOTICE '==============================================================================';
    RAISE NOTICE 'SQL CATALOG & INVARIANT INSPECTION PASSED (Tests 1-16 + 17A).';
    RAISE NOTICE 'NOT RUN IN CATALOG MODE: Live Runtime-Role Authentication & Migration DDL Tests.';
    RAISE NOTICE '==============================================================================';
END;
$$;

ROLLBACK;
