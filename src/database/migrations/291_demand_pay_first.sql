-- 291_demand_pay_first.sql
-- Demand deals are paid as soon as both sides have accepted (not after the device check). Dealkr holds the money until the buyer
-- has checked every device. Additive and idempotent; orders already running keep paying the seller after the check, as before.

-- When the buyer could first pay (the seller confirmed). Unpaid demand orders are closed 48 hours after this.
ALTER TABLE b2b_orders ADD COLUMN IF NOT EXISTS payable_at TIMESTAMPTZ;
ALTER TABLE b2b_orders ADD COLUMN IF NOT EXISTS pay_reminders SMALLINT NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_b2b_orders_unpaid_demand ON b2b_orders (payable_at) WHERE direct AND status = 'PENDING_PAYMENT';

-- Exactly which orders a Checkout pays for, so another seller confirming meanwhile cannot change the amount.
ALTER TABLE b2b_razorpay_orders ADD COLUMN IF NOT EXISTS order_ids UUID[];
