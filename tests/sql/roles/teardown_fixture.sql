-- ==============================================================================
-- Teardown Deterministic Fixtures
-- ==============================================================================
-- Executed unconditionally in runner finally block via TEST_DATABASE_URL.
-- Deletes mutable telemetry & destination fixtures without mutating immutable audit_logs.
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

DELETE FROM public.audit_log_telemetry
WHERE audit_log_id = '11111111-1111-4111-8111-111111111103'::uuid;

DELETE FROM public.destination_locations
WHERE destination_id = '11111111-1111-4111-8111-111111111102'::uuid;

DELETE FROM public.destinations
WHERE id = '11111111-1111-4111-8111-111111111102'::uuid
   OR slug = 'r5-role-fixture-dest';

DELETE FROM public.destination_categories
WHERE id = '11111111-1111-4111-8111-111111111101'::uuid
   OR slug = 'r5-role-fixture-cat';

DELETE FROM public.accounts
WHERE id = '22222222-2222-4222-8222-222222222201'::uuid;

COMMIT;
