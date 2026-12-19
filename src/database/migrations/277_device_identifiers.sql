-- 277_device_identifiers.sql
-- IMEI / serial of every device a seller packs (printed on the shipping label and the buyer's invoice),
-- and shipping labels for repair returns. Additive and idempotent.
CREATE TABLE IF NOT EXISTS device_identifiers (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_kind   TEXT NOT NULL CHECK (order_kind IN ('seller', 'b2b', 'repair')),
  order_id     UUID NOT NULL,
  line_key     TEXT NOT NULL,
  unit_no      INTEGER NOT NULL CHECK (unit_no >= 1),
  imei         TEXT NOT NULL,
  recorded_by  UUID,
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_kind, order_id, line_key, unit_no)
);
CREATE INDEX IF NOT EXISTS idx_device_identifiers_order ON device_identifiers (order_kind, order_id);

ALTER TABLE order_label_downloads DROP CONSTRAINT IF EXISTS order_label_downloads_order_kind_check;
ALTER TABLE order_label_downloads ADD CONSTRAINT order_label_downloads_order_kind_check CHECK (order_kind IN ('seller', 'b2b', 'repair'));
