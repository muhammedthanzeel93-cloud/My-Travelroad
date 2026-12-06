-- ==============================================================================
-- Setup Deterministic Fixtures for Multi-LOGIN Role Isolation Tests
-- ==============================================================================
-- Executed via privileged TEST_DATABASE_URL prior to dedicated role sessions.
-- Seeds:
--   1. Restricted-location fixture ('11111111-1111-4111-8111-111111111101'/'102')
--   2. Audit telemetry retention fixture ('11111111-1111-4111-8111-111111111103')
--      via ON CONFLICT DO NOTHING on append-only audit_logs + fresh telemetry row
-- Zero passwords or secrets exist in this script.
-- ==============================================================================

\set ON_ERROR_STOP on

BEGIN;

DELETE FROM public.audit_log_telemetry
WHERE audit_log_id = '11111111-1111-4111-8111-111111111103'::uuid;

INSERT INTO public.audit_logs (
    id, actor_account_id, actor_role, action, entity_type, entity_id
) VALUES (
    '11111111-1111-4111-8111-111111111103'::uuid,
    '00000000-0000-4000-8000-000000000001'::uuid,
    'super_admin',
    'R5_TELEMETRY_FIXTURE_PARENT',
    'telemetry',
    '11111111-1111-4111-8111-111111111103'
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.audit_log_telemetry (
    audit_log_id,
    actor_email,
    ip_address,
    user_agent,
    context_notes,
    retention_expires_at,
    is_anonymized
) VALUES (
    '11111111-1111-4111-8111-111111111103'::uuid,
    'retention_target@mytravelroad.local',
    '192.0.2.50'::inet,
    'B1C-Retention-Fixture',
    'Seeded by privileged bootstrap setup for audit_maintenance_login retention verification',
    CURRENT_TIMESTAMP - INTERVAL '1 day',
    FALSE
);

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

INSERT INTO public.accounts (
    id,
    email,
    email_verified,
    status,
    type,
    role
) VALUES (
    '22222222-2222-4222-8222-222222222201'::uuid,
    'r5_human_admin@mytravelroad.local',
    TRUE,
    'active',
    'individual',
    'super_admin'
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.audit_maintenance_runs (
    id,
    event_type,
    execution_status,
    worker_instance_id,
    started_at,
    completed_at,
    batches_processed,
    rows_scanned,
    rows_anonymized,
    rows_purged,
    poison_rows_skipped,
    operational_metadata
) VALUES (
    '11111111-1111-4111-8111-111111111104'::uuid,
    'audit.maintenance_heartbeat',
    'succeeded',
    'fixture-worker-01',
    CURRENT_TIMESTAMP - INTERVAL '2 minutes',
    CURRENT_TIMESTAMP - INTERVAL '1 minute',
    0,
    0,
    0,
    0,
    0,
    '{"mode": "role_check", "dryRun": true}'::jsonb
)
ON CONFLICT (id) DO NOTHING;

COMMIT;
