-- 263: Seller's packing photos / videos for a product order. Files live in private storage and are
-- streamed only to the buyer, the seller and staff.
CREATE TABLE IF NOT EXISTS packing_proofs (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  seller_order_id UUID REFERENCES seller_orders(id) ON DELETE CASCADE,
  b2b_order_id    UUID REFERENCES b2b_orders(id) ON DELETE CASCADE,
  vendor_id       UUID NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  kind            VARCHAR(5) NOT NULL CHECK (kind IN ('PHOTO', 'VIDEO')),
  file_path       TEXT NOT NULL,
  mime_type       VARCHAR(40) NOT NULL,
  size_bytes      BIGINT NOT NULL CHECK (size_bytes > 0),
  upload_key      VARCHAR(64),
  uploaded_by     UUID,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT packing_proofs_one_order CHECK ((seller_order_id IS NULL) <> (b2b_order_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_packing_proofs_seller_order ON packing_proofs (seller_order_id) WHERE seller_order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_packing_proofs_b2b_order ON packing_proofs (b2b_order_id) WHERE b2b_order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_packing_proofs_upload ON packing_proofs (vendor_id, upload_key) WHERE upload_key IS NOT NULL;

-- Off until the vendor app that can upload is installed.
INSERT INTO app_settings (key, value, description)
VALUES ('packing_proof_required', 'false'::jsonb, 'Sellers must upload a packing photo or video before an order can ship')
ON CONFLICT (key) DO NOTHING;
