-- 253_b2b_partial_payment.sql
-- Wholesale cart partial payment: the buyer pays an advance now (per the listing's partial rule) and the
-- balance directly to the seller on delivery. Escrow holds only the advance. Additive; NULL advance = paid in full.
ALTER TABLE b2b_orders ADD COLUMN IF NOT EXISTS advance_amount NUMERIC(12,2);
ALTER TABLE b2b_orders ADD COLUMN IF NOT EXISTS balance_due NUMERIC(12,2) NOT NULL DEFAULT 0;
ALTER TABLE b2b_orders ADD COLUMN IF NOT EXISTS balance_paid_at TIMESTAMPTZ;
ALTER TABLE b2b_razorpay_orders ADD COLUMN IF NOT EXISTS partial BOOLEAN NOT NULL DEFAULT FALSE;
