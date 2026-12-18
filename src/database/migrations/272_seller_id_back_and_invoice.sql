-- Seller documents (2026-12-18): the seller now adds the ID front (SELLER_ID), the back for Aadhaar (SELLER_ID_BACK),
-- a live selfie (SELLER_SELFIE) and the phone's bill / invoice (SELLER_INVOICE). The assigned buyer can see all of them.
ALTER TABLE sell_request_media DROP CONSTRAINT IF EXISTS sell_request_media_evidence_stage_check;
ALTER TABLE sell_request_media ADD CONSTRAINT sell_request_media_evidence_stage_check
  CHECK (evidence_stage IN ('CUSTOMER_SUBMISSION', 'PICKUP_INSPECTION', 'TECHNICIAN_QC', 'FINAL_QC', 'DISPUTE', 'PAYMENT_PROOF', 'HANDOVER_SELFIE',
                            'SELLER_ID', 'SELLER_SELFIE', 'SELLER_ID_BACK', 'SELLER_INVOICE'));
