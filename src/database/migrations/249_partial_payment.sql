-- Per-listing partial payment ("partial COD"): the customer pays an advance online,
-- the rest on delivery. Vendor (or admin) sets it per listing as a percentage or a flat amount.
ALTER TABLE shop_products
  ADD COLUMN IF NOT EXISTS partial_payment_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS partial_type TEXT NOT NULL DEFAULT 'PERCENT' CHECK (partial_type IN ('PERCENT', 'FLAT')),
  ADD COLUMN IF NOT EXISTS partial_value NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (partial_value >= 0),
  ADD COLUMN IF NOT EXISTS partial_admin_locked BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE shop_products DROP CONSTRAINT IF EXISTS shop_products_partial_value_range;
ALTER TABLE shop_products ADD CONSTRAINT shop_products_partial_value_range
  CHECK (partial_type <> 'PERCENT' OR partial_value <= 100);
