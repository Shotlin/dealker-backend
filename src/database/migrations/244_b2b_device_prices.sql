-- Snapshot quoted and awarded prices independently of mutable inventory.
-- NULL preserves the original uniform-price calculation for historical rows.
ALTER TABLE b2b_quotes ADD COLUMN IF NOT EXISTS device_prices JSONB;
ALTER TABLE b2b_orders ADD COLUMN IF NOT EXISTS device_prices JSONB;
