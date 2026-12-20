-- 284_balance_reminders.sql
-- Payment reminders for unpaid partial-payment balances (B2B wholesale + B2C).
-- State lives on the order rows; the hourly sweep and the manual "send reminder" buttons both claim a
-- reminder with one atomic UPDATE on these two columns.

ALTER TABLE b2b_orders
  ADD COLUMN IF NOT EXISTS balance_reminder_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_balance_reminder_at TIMESTAMPTZ;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS balance_reminder_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_balance_reminder_at TIMESTAMPTZ;

-- Sweep helpers: only the (few) part-paid rows are ever scanned.
CREATE INDEX IF NOT EXISTS idx_b2b_orders_balance_due ON b2b_orders (status) WHERE balance_due > 0 AND balance_paid_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_orders_balance_due ON orders (status) WHERE payment_plan = 'PARTIAL' AND payment_status = 'PARTIALLY_PAID';

-- Admin bell / live alert types (the alert feed joins alert_settings, so a row is needed to show them).
INSERT INTO alert_settings (type, label, grp, severity, min_amount, sort_order) VALUES
  ('BALANCE_REMINDER_B2B', 'Balance unpaid · B2B', 'Orders & payments', 'WARNING', NULL, 12),
  ('BALANCE_REMINDER_B2C', 'Balance unpaid · B2C', 'Orders & payments', 'WARNING', NULL, 13)
ON CONFLICT (type) DO NOTHING;
