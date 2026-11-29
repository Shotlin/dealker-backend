-- Vendor follows belong to a vendor account, independently of customer follows.
CREATE TABLE IF NOT EXISTS vendor_shop_follows (
  vendor_id UUID NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  shop_id UUID NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (vendor_id, shop_id)
);
CREATE INDEX IF NOT EXISTS idx_vendor_shop_follows_shop ON vendor_shop_follows (shop_id);
