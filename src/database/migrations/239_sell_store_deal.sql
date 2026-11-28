-- Store drop-off becomes a direct deal: no advance to Dealkr. The buyer receives the phone at the store, inspects it
-- (may re-price; the seller accepts in the app), then pays the seller by UPI or cash and takes a selfie.
-- deal_upi = the UPI ID the seller gives the buyer for that direct payment (not a Dealkr payout destination).
ALTER TABLE sell_requests ADD COLUMN IF NOT EXISTS deal_upi VARCHAR(80);

-- Open requests no longer wait for the buyer's advance unless a courier pickup was chosen.
UPDATE sell_requests SET vendor_payment_status = 'NONE', updated_at = NOW()
 WHERE kind = 'SELL' AND vendor_payment_status = 'PENDING' AND status NOT IN ('REJECTED', 'CANCELLED', 'COMPLETED')
   AND (fulfilment = 'DROP_OFF' OR (fulfilment IS NULL AND stage = 'OFFER_ACCEPTED'));
