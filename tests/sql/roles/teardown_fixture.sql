-- ==============================================================================
-- Teardown Deterministic Restricted-Location Fixture
-- ==============================================================================
-- Executed unconditionally in runner finally block via TEST_DATABASE_URL.
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

DELETE FROM public.destination_locations
WHERE destination_id = '11111111-1111-4111-8111-111111111102'::uuid;

DELETE FROM public.destinations
WHERE id = '11111111-1111-4111-8111-111111111102'::uuid
   OR slug = 'r5-role-fixture-dest';

DELETE FROM public.destination_categories
WHERE id = '11111111-1111-4111-8111-111111111101'::uuid
   OR slug = 'r5-role-fixture-cat';

COMMIT;
