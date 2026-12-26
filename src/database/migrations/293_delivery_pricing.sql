-- 293_delivery_pricing.sql
-- Where the customer's delivery charge comes from, for each kind of cart order: Dealkr's own price (Fees & Delivery) or
-- Delhivery's live price for that parcel. Additive and idempotent. Ships as OWN, so nothing changes until an admin switches.

CREATE TABLE IF NOT EXISTS delivery_pricing (
  flow          TEXT PRIMARY KEY CHECK (flow IN ('RETAIL', 'WHOLESALE')),
  mode          TEXT NOT NULL DEFAULT 'OWN' CHECK (mode IN ('OWN', 'COURIER')),
  backup_price  NUMERIC(10,2) NOT NULL DEFAULT 100 CHECK (backup_price > 0),   -- used when Delhivery gives no price
  updated_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO delivery_pricing (flow) VALUES ('RETAIL'), ('WHOLESALE') ON CONFLICT (flow) DO NOTHING;

-- Delhivery's own price for the booked parcel (GST and cash-collection fee included). NULL = not known.
ALTER TABLE courier_bookings ADD COLUMN IF NOT EXISTS courier_cost NUMERIC(10,2);
