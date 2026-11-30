-- Devices a vendor adds from inside a bulk-demand offer ("Add this phone") live on a hidden, demand-only listing:
-- never shown to customers, never in My Products, never matched to other demands. The offer / award / payment pipeline
-- keeps working because it only needs a listing id + per-device QC.
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS demand_requirement_id UUID REFERENCES b2b_requirements(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_products_demand ON shop_products (demand_requirement_id, shop_id) WHERE demand_requirement_id IS NOT NULL AND deleted_at IS NULL;
