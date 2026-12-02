-- Courier pickups no longer need the buyer's advance: like store drop-offs they are direct deals
-- (receive -> inspect -> seller agrees the final price -> the buyer pays the seller directly by UPI or cash).
-- Open pickup requests that were still waiting for the advance (nothing paid yet) stop waiting.
-- Requests where the buyer already paid (SUBMITTED / HELD / refunds) keep the held-money flow untouched.
UPDATE sell_requests SET vendor_payment_status = 'NONE', updated_at = NOW()
 WHERE kind = 'SELL' AND fulfilment = 'PICKUP' AND vendor_payment_status = 'PENDING'
   AND status NOT IN ('REJECTED', 'CANCELLED', 'COMPLETED');
