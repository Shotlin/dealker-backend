-- Vendor-to-vendor (Demand) orders become direct deals: no wallet escrow, no Dealkr commission.
--   award -> seller creates the pickup / dispatch -> buyer receives and QCs EVERY device (notes + price cut)
--   -> seller accepts or declines each price cut (a declined device goes back to the seller)
--   -> buyer pays the seller directly (UPI / cash) -> order completed.
-- Orders created before this migration keep the escrow flow (direct = FALSE).
ALTER TABLE b2b_orders
  ADD COLUMN IF NOT EXISTS direct              BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS qc_status           TEXT NOT NULL DEFAULT 'NONE' CHECK (qc_status IN ('NONE', 'SELLER_DECISION', 'AGREED')),
  ADD COLUMN IF NOT EXISTS final_amount        NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS seller_upi          VARCHAR(80),
  ADD COLUMN IF NOT EXISTS direct_pay_method   TEXT CHECK (direct_pay_method IN ('UPI', 'CASH')),
  ADD COLUMN IF NOT EXISTS direct_pay_reference VARCHAR(80),
  ADD COLUMN IF NOT EXISTS direct_paid_at      TIMESTAMPTZ;

-- One row per device of a direct order, filled when the buyer submits the QC.
CREATE TABLE IF NOT EXISTS b2b_order_devices (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  order_id        UUID NOT NULL REFERENCES b2b_orders(id) ON DELETE CASCADE,
  line_no         INTEGER NOT NULL CHECK (line_no > 0),
  unit_no         INTEGER,
  name            TEXT,
  listed_price    NUMERIC(12,2) NOT NULL,
  qc_result       TEXT NOT NULL CHECK (qc_result IN ('OK', 'PRICE_CUT', 'RETURN')),
  qc_note         TEXT,
  proposed_price  NUMERIC(12,2),
  seller_decision TEXT NOT NULL DEFAULT 'NONE' CHECK (seller_decision IN ('NONE', 'ACCEPTED', 'DECLINED')),
  final_price     NUMERIC(12,2),           -- NULL = the device goes back to the seller
  qc_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at      TIMESTAMPTZ,
  UNIQUE (order_id, line_no)
);
CREATE INDEX IF NOT EXISTS idx_b2b_order_devices_order ON b2b_order_devices (order_id);
