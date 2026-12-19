-- 278_device_qc_imei_invoice.sql
-- Visual QC + IMEI + purchase invoice for every device sold through a listing or an auction.
-- Additive and idempotent. Old rows are not backfilled or blocked.

CREATE TABLE IF NOT EXISTS device_invoices (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor_id    UUID NOT NULL REFERENCES vendors(id),
  storage_key  TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  uploaded_by  UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_device_invoices_vendor ON device_invoices (vendor_id, created_at DESC);

ALTER TABLE listing_units ADD COLUMN IF NOT EXISTS checklist JSONB;
ALTER TABLE listing_units ADD COLUMN IF NOT EXISTS invoice_id UUID REFERENCES device_invoices(id);
ALTER TABLE listing_units ADD COLUMN IF NOT EXISTS auction_id UUID;
ALTER TABLE listing_units ADD COLUMN IF NOT EXISTS seller_order_item_id UUID;
-- plain (not unique) indexes: older data may already hold duplicates; uniqueness is enforced in code under an advisory lock
CREATE INDEX IF NOT EXISTS idx_listing_units_imei ON listing_units (imei) WHERE imei IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_listing_units_auction ON listing_units (auction_id) WHERE auction_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_listing_units_order_item ON listing_units (seller_order_item_id) WHERE seller_order_item_id IS NOT NULL;

ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS invoice_id UUID REFERENCES device_invoices(id);

ALTER TABLE auctions ADD COLUMN IF NOT EXISTS devices JSONB;
ALTER TABLE auctions ADD COLUMN IF NOT EXISTS invoice_id UUID REFERENCES device_invoices(id);

-- audience: B2B, B2C or BOTH (BOTH is always a single unit: auctions_b2c_single_unit only exempts B2B)
ALTER TABLE auctions DROP CONSTRAINT IF EXISTS auctions_audience_check;
ALTER TABLE auctions ADD CONSTRAINT auctions_audience_check CHECK (audience IN ('B2C', 'B2B', 'BOTH'));
