-- 285_pay_balance_in_app.sql
-- Buyers can pay the remaining balance of a partial payment inside the app (Razorpay or the Dealkr wallet).
--  * B2B: the in-app balance is held in escrow with the advance and released to the seller together on receipt.
--  * B2C: the balance becomes a normal paid-online payment; the order turns PAID with nothing due.
-- Additive and idempotent.

ALTER TABLE b2b_orders
  ADD COLUMN IF NOT EXISTS balance_paid_method TEXT,
  ADD COLUMN IF NOT EXISTS balance_payment_ref TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'b2b_orders_balance_paid_method_check') THEN
    ALTER TABLE b2b_orders ADD CONSTRAINT b2b_orders_balance_paid_method_check
      CHECK (balance_paid_method IS NULL OR balance_paid_method IN ('RAZORPAY', 'WALLET', 'DIRECT'));
  END IF;
END $$;

-- Balances already confirmed as "I paid the seller directly" keep today's money rules.
UPDATE b2b_orders SET balance_paid_method = 'DIRECT' WHERE balance_paid_at IS NOT NULL AND balance_paid_method IS NULL AND balance_due > 0;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS balance_paid_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS balance_paid_method TEXT,
  ADD COLUMN IF NOT EXISTS balance_payment_ref TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_balance_paid_method_check') THEN
    ALTER TABLE orders ADD CONSTRAINT orders_balance_paid_method_check
      CHECK (balance_paid_method IS NULL OR balance_paid_method IN ('RAZORPAY', 'WALLET'));
  END IF;
END $$;

-- One Razorpay checkout for the balance of one order. Kept apart from b2b_razorpay_orders / payments on purpose:
-- those tables' sweeps and webhooks expire, fail or refund anything that is not a fresh purchase.
CREATE TABLE IF NOT EXISTS balance_razorpay_orders (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                TEXT NOT NULL CHECK (kind IN ('B2B', 'B2C')),
  order_id            UUID NOT NULL,
  payer_id            UUID NOT NULL,                       -- B2B: the buyer vendor · B2C: the customer user
  razorpay_order_id   VARCHAR(64) NOT NULL UNIQUE,
  razorpay_payment_id VARCHAR(64),
  amount              NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  status              VARCHAR(16) NOT NULL DEFAULT 'CREATED' CHECK (status IN ('CREATED', 'PAID', 'FAILED')),
  note                TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at             TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_balance_rzp_orders_order ON balance_razorpay_orders (kind, order_id, status);
