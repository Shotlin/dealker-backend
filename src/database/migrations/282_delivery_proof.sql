-- 282: Photo evidence the seller uploads when they mark a parcel delivered themselves
-- (Porter hand-over or their own rider: the customer holding the phone). Private storage, streamed to the seller and staff.
ALTER TABLE seller_orders
  ADD COLUMN IF NOT EXISTS delivery_proof_path TEXT,
  ADD COLUMN IF NOT EXISTS delivery_proof_mime TEXT,
  ADD COLUMN IF NOT EXISTS delivery_proof_at   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS delivery_proof_by   UUID,
  ADD COLUMN IF NOT EXISTS delivery_proof_note TEXT;
