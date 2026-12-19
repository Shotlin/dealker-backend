-- 276_vendor_wallet_sale_credits_and_holds.sql
-- One balance for the vendor: every sale / earning is credited to the vendor OWNER's Dealkr wallet (wallets table),
-- and admin can hold part (or all) of a vendor's wallet. Additive and idempotent; no existing row is changed.

-- 1. New wallet transaction kinds (full list copied from 261_deal_fees.sql + SALE_CREDIT / SALE_REVERSAL).
ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS chk_wallet_tx_sub_type;
ALTER TABLE wallet_transactions ADD CONSTRAINT chk_wallet_tx_sub_type CHECK (
  sub_type IS NULL OR sub_type IN (
    'REFUND', 'BONUS', 'SCRATCH', 'CASHBACK', 'ORDER', 'TOPUP', 'AUCTION_FEE', 'AUCTION_REFUND', 'SELL_PAYOUT', 'VENDOR_TRANSFER', 'REPAIR',
    'PAYOUT_CREDIT', 'WITHDRAWAL', 'WITHDRAWAL_REFUND', 'DEAL_FEE', 'SALE_CREDIT', 'WALLET_PULL')
);
-- One wallet credit per source (repair / wholesale order / auction share / backfill), enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS uq_wallet_tx_sale_credit
  ON wallet_transactions (sub_type, source_id) WHERE sub_type IN ('SALE_CREDIT', 'WALLET_PULL');

-- 2. Admin holds on a vendor's wallet. amount NULL = the whole wallet is held (nothing can be withdrawn).
--    Existing settlement_holds (parcel / vendor-wide payout holds) are untouched.
CREATE TABLE IF NOT EXISTS vendor_wallet_holds (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor_id   UUID NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  amount      NUMERIC(12,2) CHECK (amount IS NULL OR amount > 0),
  reason      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RELEASED')),
  created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  released_by UUID REFERENCES users(id) ON DELETE SET NULL,
  release_note TEXT,
  released_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vendor_wallet_holds_active ON vendor_wallet_holds (vendor_id) WHERE status = 'ACTIVE';

-- Every hold / release is an append-only row (who, when, how much, why).
CREATE TABLE IF NOT EXISTS vendor_wallet_hold_log (
  id        BIGSERIAL PRIMARY KEY,
  hold_id   UUID NOT NULL REFERENCES vendor_wallet_holds(id) ON DELETE CASCADE,
  vendor_id UUID NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  action    TEXT NOT NULL CHECK (action IN ('HOLD', 'RELEASE')),
  amount    NUMERIC(12,2),
  reason    TEXT,
  actor_id  UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vendor_wallet_hold_log_vendor ON vendor_wallet_hold_log (vendor_id, created_at DESC);

-- 3. Switch-on date for retail auto-release: parcels delivered on/after it are credited to the wallet by themselves once the
--    return window is over. Older parcels are left exactly as they are (use scripts/backfill-vendor-wallet.js for those).
--    Set it to NULL to turn the automatic release off.
CREATE TABLE IF NOT EXISTS vendor_wallet_settings (
  id                BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  auto_release_from TIMESTAMPTZ
);
INSERT INTO vendor_wallet_settings (id, auto_release_from) VALUES (TRUE, NOW()) ON CONFLICT (id) DO NOTHING;
