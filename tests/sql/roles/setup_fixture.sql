-- ==============================================================================
-- Setup Deterministic Restricted-Location Fixture for Multi-LOGIN Role Tests
-- ==============================================================================
-- Executed via privileged TEST_DATABASE_URL prior to dedicated role sessions.
-- Zero passwords or secrets exist in this script.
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

INSERT INTO public.destination_categories (
    id, slug, name, short_label, description, icon_key
) VALUES (
    '11111111-1111-4111-8111-111111111101'::uuid,
    'r5-role-fixture-cat',
    'R5 Role Fixture Category',
    'R5Fixture',
    'Deterministic restricted-location fixture category for live role tests',
    'shield'
);

INSERT INTO public.destinations (
    id, slug, title, short_description, full_description,
    primary_category_id, publication_status
) VALUES (
    '11111111-1111-4111-8111-111111111102'::uuid,
    'r5-role-fixture-dest',
    'R5 Role Fixture Destination',
    'Short restricted fixture description',
    'Full restricted fixture description for live LOGIN isolation tests',
    '11111111-1111-4111-8111-111111111101'::uuid,
    'published'
);

INSERT INTO public.destination_locations (
    destination_id,
    coordinates,
    is_restricted,
    restriction_reason,
    public_approximate_centroid,
    public_approximate_display_name,
    formatted_address,
    locality,
    taluk_or_subdivision,
    district,
    state_or_province,
    country_code,
    postal_code,
    nearest_transit_hub
) VALUES (
    '11111111-1111-4111-8111-111111111102'::uuid,
    ST_SetSRID(ST_MakePoint(76.2234, 11.2789), 4326)::geography,
    TRUE,
    'tribal_settlement',
    NULL,
    'Buffer Area',
    'R5 Secret Hamlet 42',
    'Secret Inner Locality',
    'Nilambur',
    'Malappuram',
    'Kerala',
    'IN',
    '679999',
    '{"type":"bus_terminal","name":"Hidden Stop"}'::jsonb
);

COMMIT;
