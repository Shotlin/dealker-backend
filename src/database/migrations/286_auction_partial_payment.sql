-- 286_auction_partial_payment.sql
-- Partial payment on auctions: the seller chooses (per auction, like per product) how much the winner pays now
-- (PERCENT of the amount due, or FLAT per unit); the balance is paid later in the app or as cash on delivery.
-- Additive and idempotent.

ALTER TABLE auctions
  ADD COLUMN IF NOT EXISTS partial_payment_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS partial_type TEXT NOT NULL DEFAULT 'PERCENT',
  ADD COLUMN IF NOT EXISTS partial_value NUMERIC(12,2) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'auctions_partial_type_check') THEN
    ALTER TABLE auctions ADD CONSTRAINT auctions_partial_type_check CHECK (partial_type IN ('PERCENT', 'FLAT'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'auctions_partial_value_check') THEN
    ALTER TABLE auctions ADD CONSTRAINT auctions_partial_value_check
      CHECK (partial_value >= 0 AND (partial_type <> 'PERCENT' OR partial_value <= 100));
  END IF;
END $$;
