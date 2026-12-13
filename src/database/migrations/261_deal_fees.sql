-- 261: Dealkr lead fees and commissions on vendor deals (sell, repair, bulk repair, auction).
-- Every section starts OFF: enforcement must stay off until the vendor APK that can pay is installed.
CREATE TABLE IF NOT EXISTS deal_fee_settings (
  section           VARCHAR(16) PRIMARY KEY CHECK (section IN ('SELL', 'REPAIR', 'BULK_REPAIR', 'AUCTION')),
  enabled           BOOLEAN NOT NULL DEFAULT FALSE,
  lead_slabs        JSONB NOT NULL DEFAULT '[]'::jsonb,        -- [{ "upTo": 10000 | null, "fee": 99 }]
  commission_slabs  JSONB NOT NULL DEFAULT '[]'::jsonb,        -- [{ "upTo": null, "type": "PERCENT"|"FLAT", "value": 5 }]
  lead_cap          NUMERIC(10,2) CHECK (lead_cap IS NULL OR lead_cap >= 0),
  grace_days        INTEGER NOT NULL DEFAULT 7 CHECK (grace_days BETWEEN 0 AND 90),
  updated_by        UUID,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO deal_fee_settings (section, lead_slabs, commission_slabs) VALUES
  ('SELL',        '[{"upTo":null,"fee":99}]', '[{"upTo":null,"type":"PERCENT","value":5}]'),
  ('REPAIR',      '[{"upTo":null,"fee":99}]', '[{"upTo":null,"type":"PERCENT","value":10}]'),
  ('BULK_REPAIR', '[{"upTo":null,"fee":99}]', '[{"upTo":null,"type":"PERCENT","value":10}]'),
  ('AUCTION',     '[]',                       '[{"upTo":null,"type":"PERCENT","value":10}]')
ON CONFLICT (section) DO NOTHING;

-- One row per deal the vendor won while a section was on. The rules are copied here (rate snapshot),
-- so later dashboard changes never alter a deal already made. A deal without a row is never locked.
CREATE TABLE IF NOT EXISTS deal_charges (
  id                 UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  section            VARCHAR(16) NOT NULL CHECK (section IN ('SELL', 'REPAIR', 'BULK_REPAIR')),
  deal_id            UUID NOT NULL,
  vendor_id          UUID NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  deal_code          VARCHAR(40) NOT NULL,
  title              VARCHAR(200) NOT NULL DEFAULT '',
  accepted_amount    NUMERIC(12,2) NOT NULL DEFAULT 0,
  device_amounts     JSONB NOT NULL DEFAULT '{}'::jsonb,       -- repair: { itemId: quoted amount }
  rules              JSONB NOT NULL,                           -- { commissionSlabs, graceDays }
  lead_fee           NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (lead_fee >= 0),
  lead_status        VARCHAR(10) NOT NULL CHECK (lead_status IN ('DUE', 'PAID', 'WAIVED', 'REFUNDED', 'FREE')),
  lead_paid_at       TIMESTAMPTZ,
  commission_base    NUMERIC(12,2),
  commission_amount  NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (commission_amount >= 0),
  commission_status  VARCHAR(10) NOT NULL DEFAULT 'PENDING' CHECK (commission_status IN ('PENDING', 'DUE', 'PAID', 'WAIVED', 'NONE')),
  commission_due_at  TIMESTAMPTZ,
  commission_paid_at TIMESTAMPTZ,
  completed_at       TIMESTAMPTZ,
  cancelled_at       TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (deal_id, vendor_id)
);
CREATE INDEX IF NOT EXISTS idx_deal_charges_vendor ON deal_charges (vendor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_deal_charges_open ON deal_charges (vendor_id) WHERE cancelled_at IS NULL AND (lead_status = 'DUE' OR commission_status IN ('PENDING', 'DUE'));

-- Append-only record of every payment, waiver, manual "paid" and refund.
CREATE TABLE IF NOT EXISTS deal_charge_events (
  id          BIGSERIAL PRIMARY KEY,
  charge_id   UUID NOT NULL REFERENCES deal_charges(id) ON DELETE CASCADE,
  action      VARCHAR(30) NOT NULL,
  amount      NUMERIC(12,2) NOT NULL DEFAULT 0,
  actor_id    UUID,
  note        VARCHAR(500),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_deal_charge_events_charge ON deal_charge_events (charge_id, id);

CREATE TABLE IF NOT EXISTS deal_charge_orders (
  id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  vendor_id           UUID NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  user_id             UUID NOT NULL,
  razorpay_order_id   VARCHAR(64) NOT NULL UNIQUE,
  razorpay_payment_id VARCHAR(64),
  kind                VARCHAR(10) NOT NULL CHECK (kind IN ('LEAD', 'COMMISSION')),
  charge_ids          UUID[] NOT NULL,
  amount              NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  status              VARCHAR(14) NOT NULL DEFAULT 'CREATED' CHECK (status IN ('CREATED', 'PAID', 'FAILED', 'NEEDS_REVIEW')),
  note                TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at             TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_deal_charge_orders_vendor ON deal_charge_orders (vendor_id, status, created_at DESC);

-- Lead fees and commissions can be paid from the Dealkr wallet.
ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS chk_wallet_tx_sub_type;
ALTER TABLE wallet_transactions ADD CONSTRAINT chk_wallet_tx_sub_type CHECK (
  sub_type IS NULL OR sub_type IN (
    'REFUND', 'BONUS', 'SCRATCH', 'CASHBACK', 'ORDER', 'TOPUP', 'AUCTION_FEE', 'AUCTION_REFUND', 'SELL_PAYOUT', 'VENDOR_TRANSFER', 'REPAIR',
    'PAYOUT_CREDIT', 'WITHDRAWAL', 'WITHDRAWAL_REFUND', 'DEAL_FEE')
);
