-- Vendor payouts land in the owner's Dealkr wallet; the owner withdraws to a bank account; admin approves with a transfer reference.

-- Where a payout went. Every payout that exists today was a manual bank transfer, so the default keeps them as BANK
-- (history untouched, never credited to a wallet). New payouts are created as WALLET.
ALTER TABLE settlement_payouts ADD COLUMN IF NOT EXISTS destination TEXT NOT NULL DEFAULT 'BANK';
ALTER TABLE settlement_payouts DROP CONSTRAINT IF EXISTS chk_settlement_payout_destination;
ALTER TABLE settlement_payouts ADD CONSTRAINT chk_settlement_payout_destination CHECK (destination IN ('BANK', 'WALLET'));

ALTER TABLE wallet_transactions DROP CONSTRAINT IF EXISTS chk_wallet_tx_sub_type;
ALTER TABLE wallet_transactions ADD CONSTRAINT chk_wallet_tx_sub_type CHECK (
  sub_type IS NULL OR sub_type IN (
    'REFUND', 'BONUS', 'SCRATCH', 'CASHBACK', 'ORDER', 'TOPUP', 'AUCTION_FEE', 'AUCTION_REFUND', 'SELL_PAYOUT', 'VENDOR_TRANSFER', 'REPAIR',
    'PAYOUT_CREDIT', 'WITHDRAWAL', 'WITHDRAWAL_REFUND')
);
-- One wallet movement per payout / per withdrawal step, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS uq_wallet_tx_payout_withdrawal
  ON wallet_transactions (sub_type, source_id) WHERE sub_type IN ('PAYOUT_CREDIT', 'WITHDRAWAL', 'WITHDRAWAL_REFUND');

CREATE TABLE IF NOT EXISTS vendor_bank_accounts (
  vendor_id      UUID PRIMARY KEY REFERENCES vendors(id) ON DELETE CASCADE,
  holder_name    VARCHAR(120) NOT NULL,
  account_number VARCHAR(20)  NOT NULL,
  ifsc           VARCHAR(11)  NOT NULL,
  bank_name      VARCHAR(120),
  updated_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE SEQUENCE IF NOT EXISTS vendor_withdrawal_seq;
CREATE TABLE IF NOT EXISTS vendor_withdrawals (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  withdrawal_number VARCHAR(30) NOT NULL UNIQUE,
  vendor_id         UUID NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  user_id           UUID NOT NULL REFERENCES users(id),
  amount            NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  status            TEXT NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED', 'PAID', 'REJECTED', 'CANCELLED')),
  -- Bank details are copied at request time so a later edit cannot redirect an approved transfer.
  holder_name       VARCHAR(120) NOT NULL,
  account_number    VARCHAR(20)  NOT NULL,
  ifsc              VARCHAR(11)  NOT NULL,
  bank_name         VARCHAR(120),
  utr_number        VARCHAR(40),
  admin_note        TEXT,
  idempotency_key   VARCHAR(80),
  reviewed_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_withdrawal_paid_has_utr CHECK (status <> 'PAID' OR utr_number IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_vendor_withdrawals_vendor ON vendor_withdrawals (vendor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vendor_withdrawals_status ON vendor_withdrawals (status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_vendor_withdrawals_idem ON vendor_withdrawals (vendor_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
