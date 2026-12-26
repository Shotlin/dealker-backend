-- 290_repair_courier_charges.sql
-- Who pays the courier on a pickup & delivery repair (customer, shop or Dealkr), leg by leg, decided by rules the admin edits.
-- Additive and idempotent. Ships switched OFF: until an admin turns it on nobody is charged, exactly as before.

ALTER TABLE repair_settings ADD COLUMN IF NOT EXISTS courier_charges_enabled BOOLEAN NOT NULL DEFAULT FALSE;

-- What the CUSTOMER owes for the courier on top of approved_total (sum of the live CUSTOMER legs below).
-- Kept apart from approved_total on purpose: the shop's invoice, commission and payout are all based on approved_total.
ALTER TABLE repair_requests ADD COLUMN IF NOT EXISTS courier_charge NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (courier_charge >= 0);

-- Checked top to bottom (sort_order); the first active rule that fits the repair is used. No match = Dealkr pays.
CREATE TABLE IF NOT EXISTS repair_courier_rules (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  channel         TEXT NOT NULL DEFAULT 'ALL' CHECK (channel IN ('ALL', 'B2C', 'B2B')),
  min_total       NUMERIC(12,2) CHECK (min_total >= 0),          -- repair price from (NULL = any)
  max_total       NUMERIC(12,2) CHECK (max_total >= 0),          -- repair price up to (NULL = any)
  pickup_payer    TEXT NOT NULL DEFAULT 'COMPANY' CHECK (pickup_payer IN ('CUSTOMER', 'VENDOR', 'COMPANY')),
  pickup_price    TEXT NOT NULL DEFAULT 'LIVE' CHECK (pickup_price IN ('LIVE', 'FIXED')),
  pickup_amount   NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (pickup_amount >= 0),    -- FIXED: the price. LIVE: used when Delhivery gives no price
  delivery_payer  TEXT NOT NULL DEFAULT 'COMPANY' CHECK (delivery_payer IN ('CUSTOMER', 'VENDOR', 'COMPANY')),
  delivery_price  TEXT NOT NULL DEFAULT 'LIVE' CHECK (delivery_price IN ('LIVE', 'FIXED')),
  delivery_amount NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (delivery_amount >= 0),
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order      INTEGER NOT NULL DEFAULT 0,
  updated_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One row per repair and leg. The rule is copied in when the customer books, so later rule changes never touch it.
CREATE TABLE IF NOT EXISTS repair_courier_charges (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id    UUID NOT NULL REFERENCES repair_requests(id) ON DELETE CASCADE,
  leg           TEXT NOT NULL CHECK (leg IN ('PICKUP', 'DELIVERY')),
  payer         TEXT NOT NULL CHECK (payer IN ('CUSTOMER', 'VENDOR', 'COMPANY')),
  price_mode    TEXT NOT NULL DEFAULT 'LIVE' CHECK (price_mode IN ('LIVE', 'FIXED')),
  rule_id       UUID REFERENCES repair_courier_rules(id) ON DELETE SET NULL,
  rule_name     TEXT,
  rule_amount   NUMERIC(10,2) NOT NULL DEFAULT 0,    -- the rule's fixed / backup price
  amount        NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),   -- what the payer is charged (COMPANY: 0)
  price_source  TEXT CHECK (price_source IN ('DELHIVERY', 'FIXED', 'BACKUP')),
  courier_cost  NUMERIC(10,2),                       -- Delhivery's own price for the booked parcel (NULL = unknown)
  weight_grams  INTEGER,
  booking_id    UUID REFERENCES courier_bookings(id) ON DELETE SET NULL,
  awb           TEXT,
  -- PLANNED: nothing owed yet · DUE: owed · PAID · WAIVED: Dealkr let it go · COVERED: Dealkr paid the courier
  -- NOT_USED: the shop sent its own courier · CANCELLED: the repair was cancelled
  status        TEXT NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED', 'DUE', 'PAID', 'WAIVED', 'COVERED', 'NOT_USED', 'CANCELLED')),
  -- What the SHOP must give Dealkr: the charge itself (VENDOR), or courier money it collected from the customer in cash (CUSTOMER).
  shop_owes     NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (shop_owes >= 0),
  shop_paid_at  TIMESTAMPTZ,
  note          TEXT,
  updated_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (request_id, leg)
);
CREATE INDEX IF NOT EXISTS idx_repair_courier_charges_created ON repair_courier_charges (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_repair_courier_charges_shop_owes ON repair_courier_charges (request_id) WHERE shop_owes > 0 AND shop_paid_at IS NULL;
