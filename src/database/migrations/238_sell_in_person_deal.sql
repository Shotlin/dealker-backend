-- Face-to-face sell deals: the customer visits the buyer's store (IN_STORE) or the buyer meets the customer (MEET_UP).
-- The buyer pays the seller directly (UPI or cash) and records proof: a UPI payment screenshot (UPI only) and a selfie of
-- both people holding the phone (always). No escrow, courier or platform payout is involved in this mode.

ALTER TABLE sell_requests DROP CONSTRAINT IF EXISTS sell_requests_fulfilment_check;
ALTER TABLE sell_requests ADD CONSTRAINT sell_requests_fulfilment_check
  CHECK (fulfilment IN ('PICKUP', 'DROP_OFF', 'IN_STORE', 'MEET_UP'));

ALTER TABLE sell_requests
  ADD COLUMN IF NOT EXISTS deal_method TEXT CHECK (deal_method IN ('UPI', 'CASH')),
  ADD COLUMN IF NOT EXISTS deal_reference VARCHAR(80),
  ADD COLUMN IF NOT EXISTS deal_completed_at TIMESTAMPTZ;

ALTER TABLE sell_request_media DROP CONSTRAINT IF EXISTS sell_request_media_evidence_stage_check;
ALTER TABLE sell_request_media ADD CONSTRAINT sell_request_media_evidence_stage_check
  CHECK (evidence_stage IN ('CUSTOMER_SUBMISSION', 'PICKUP_INSPECTION', 'TECHNICIAN_QC', 'FINAL_QC', 'DISPUTE', 'PAYMENT_PROOF', 'HANDOVER_SELFIE'));

ALTER TABLE sell_payments DROP CONSTRAINT IF EXISTS sell_payments_kind_check;
ALTER TABLE sell_payments ADD CONSTRAINT sell_payments_kind_check
  CHECK (kind IN ('VENDOR_FUNDING', 'CUSTOMER_PAYOUT', 'VENDOR_REFUND', 'DIRECT_PAYMENT'));
