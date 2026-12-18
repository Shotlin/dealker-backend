-- Automatic refunds when an order (or one vendor's part of it) is cancelled (2026-12-18).
-- One row per money movement owed to the customer. The row is written in the same transaction as the cancel, so the
-- obligation can never be lost; a worker retries anything still PENDING (gateway down, network error, ...).
CREATE TABLE IF NOT EXISTS order_cancel_refunds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  seller_order_id UUID,
  customer_id UUID,
  kind TEXT NOT NULL CHECK (kind IN ('WALLET', 'GATEWAY')),
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DONE', 'FAILED')),
  reason TEXT,
  refund_key TEXT NOT NULL UNIQUE,
  reference TEXT,
  attempts INT NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  done_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_order_cancel_refunds_pending ON order_cancel_refunds (status, created_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_order_cancel_refunds_order ON order_cancel_refunds (order_id);
