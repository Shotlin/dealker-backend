-- Repair requests (2026-12-18): the customer's own phone check (same checklist as Sell) is sent to the repair shop per device.
ALTER TABLE repair_items ADD COLUMN IF NOT EXISTS self_check JSONB;
