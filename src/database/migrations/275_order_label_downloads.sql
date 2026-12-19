-- 275_order_label_downloads.sql
-- Which shipping labels (one per parcel / device) a vendor has downloaded for an order.
-- The vendor must download every label before the courier pickup can be created. Additive and idempotent.
CREATE TABLE IF NOT EXISTS order_label_downloads (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_kind     TEXT NOT NULL CHECK (order_kind IN ('seller', 'b2b')),
  order_id       UUID NOT NULL,
  label_key      TEXT NOT NULL,
  vendor_id      UUID REFERENCES vendors(id) ON DELETE SET NULL,
  downloaded_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  download_count INTEGER NOT NULL DEFAULT 1,
  UNIQUE (order_kind, order_id, label_key)
);
CREATE INDEX IF NOT EXISTS idx_order_label_downloads_order ON order_label_downloads (order_kind, order_id);
