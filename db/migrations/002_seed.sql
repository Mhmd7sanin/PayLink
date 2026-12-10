-- PayLink seed data: the three required mock billers, their services and
-- input fields, the fee rules from the brief, and the active limit policy.
-- Deterministic UUIDs + ON CONFLICT DO NOTHING make this safe to re-run.

-- Billers ------------------------------------------------------------------------

INSERT INTO biller (biller_id, biller_code, name, status) VALUES
    ('10000000-0000-4000-8000-000000000001', 'ELECTROCO', 'ElectroCo', 'ACTIVE'),
    ('10000000-0000-4000-8000-000000000002', 'AQUACO',    'AquaCo',    'ACTIVE'),
    ('10000000-0000-4000-8000-000000000003', 'TOPUPNET',  'TopUpNet',  'ACTIVE')
ON CONFLICT (biller_code) DO NOTHING;

-- Services -----------------------------------------------------------------------

INSERT INTO service (service_id, biller_id, name, category, status, description) VALUES
    ('20000000-0000-4000-8000-000000000001',
     '10000000-0000-4000-8000-000000000001', 'Electricity bills', 'ELECTRICITY', 'ACTIVE',
     'Electricity bill inquiry and payment by meter number (REST/JSON mock).'),
    ('20000000-0000-4000-8000-000000000002',
     '10000000-0000-4000-8000-000000000002', 'Water bills', 'WATER', 'ACTIVE',
     'Water bill inquiry and payment by meter number (SOAP-style XML mock).'),
    ('20000000-0000-4000-8000-000000000003',
     '10000000-0000-4000-8000-000000000003', 'Mobile top-up', 'MOBILE_TOP_UP', 'ACTIVE',
     'Mobile top-up by phone number (asynchronous callback mock).')
ON CONFLICT (biller_id, name) DO NOTHING;

-- Required input fields ------------------------------------------------------------

INSERT INTO service_input_field
    (field_id, service_id, field_key, field_name, data_type, is_required, validation_rule, display_order)
VALUES
    ('30000000-0000-4000-8000-000000000001',
     '20000000-0000-4000-8000-000000000001', 'meter_number', 'Meter number', 'TEXT', TRUE,
     'Meter number as issued by ElectroCo', 1),
    ('30000000-0000-4000-8000-000000000002',
     '20000000-0000-4000-8000-000000000002', 'meter_number', 'Meter number', 'TEXT', TRUE,
     'Meter number as issued by AquaCo', 1),
    ('30000000-0000-4000-8000-000000000003',
     '20000000-0000-4000-8000-000000000003', 'phone_number', 'Phone number', 'TEXT', TRUE,
     'Egyptian mobile number', 1)
ON CONFLICT (service_id, field_key) DO NOTHING;

-- Fee rules (brief section 2.6) ------------------------------------------------------

INSERT INTO fee_rule
    (rule_id, service_id, calculation_type, fixed_amount, percentage, minimum_fee, effective_from, is_active)
VALUES
    -- Electricity and water: fixed 2.50 EGP
    ('40000000-0000-4000-8000-000000000001',
     '20000000-0000-4000-8000-000000000001', 'FIXED', 2.50, NULL, NULL, '2026-01-01T00:00:00Z', TRUE),
    ('40000000-0000-4000-8000-000000000002',
     '20000000-0000-4000-8000-000000000002', 'FIXED', 2.50, NULL, NULL, '2026-01-01T00:00:00Z', TRUE),
    -- Mobile top-up: 1.5% of the amount, minimum fee 1 EGP
    ('40000000-0000-4000-8000-000000000003',
     '20000000-0000-4000-8000-000000000003', 'PERCENTAGE', NULL, 1.5000, 1.00, '2026-01-01T00:00:00Z', TRUE)
ON CONFLICT (rule_id) DO NOTHING;

-- Active payment limit policy (brief section 2.6) --------------------------------------

INSERT INTO payment_limit_policy
    (limit_policy_id, min_single_payment, max_single_payment, basic_daily_limit,
     verified_daily_limit, max_payments_in_window, velocity_window_seconds,
     block_duration_minutes, is_active)
VALUES
    ('90000000-0000-4000-8000-000000000001', 5.00, 10000.00, 5000.00, 30000.00, 5, 60, 10, TRUE)
ON CONFLICT (limit_policy_id) DO NOTHING;

-- Example promotion row, inactive by default (admins activate real ones) ----------------

INSERT INTO promotion (promotion_id, biller_id, name, start_date, end_date, is_active) VALUES
    ('50000000-0000-4000-8000-000000000001',
     '10000000-0000-4000-8000-000000000001', 'Seed promotion (inactive)',
     '2026-01-01T00:00:00Z', '2026-12-31T00:00:00Z', FALSE)
ON CONFLICT (promotion_id) DO NOTHING;
