-- 283_delhivery_courier.sql
-- Delhivery One as a courier: provider is accepted everywhere a courier is stored, shops get a registered Delhivery pickup
-- location, and every Delhivery booking (any flow) is recorded once in courier_bookings. Additive and idempotent.
-- PORTER / SHIPROCKET / BLUEDART stay valid so old rows still load.

ALTER TABLE shipping_provider_settings DROP CONSTRAINT IF EXISTS shipping_provider_settings_provider_check;
ALTER TABLE shipping_provider_settings ADD CONSTRAINT shipping_provider_settings_provider_check
  CHECK (provider IN ('SHIPROCKET', 'BLUEDART', 'PORTER', 'DELHIVERY'));

ALTER TABLE shipments DROP CONSTRAINT IF EXISTS shipments_provider_check;
ALTER TABLE shipments ADD CONSTRAINT shipments_provider_check
  CHECK (provider IN ('SHIPROCKET', 'BLUEDART', 'PORTER', 'DELHIVERY', 'SELF'));

ALTER TABLE sell_pickups DROP CONSTRAINT IF EXISTS sell_pickups_provider_check;
ALTER TABLE sell_pickups ADD CONSTRAINT sell_pickups_provider_check
  CHECK (provider IN ('SHIPROCKET', 'PORTER', 'BLUEDART', 'DELHIVERY', 'SELF'));

ALTER TABLE refund_pickups DROP CONSTRAINT IF EXISTS refund_pickups_provider_check;
ALTER TABLE refund_pickups ADD CONSTRAINT refund_pickups_provider_check
  CHECK (provider IN ('SHIPROCKET', 'PORTER', 'BLUEDART', 'DELHIVERY', 'SELF'));

ALTER TABLE shipping_rules DROP CONSTRAINT IF EXISTS shipping_rules_preferred_provider_check;
ALTER TABLE shipping_rules ADD CONSTRAINT shipping_rules_preferred_provider_check
  CHECK (preferred_provider IN ('SHIPROCKET', 'BLUEDART', 'PORTER', 'DELHIVERY', 'SELF'));
ALTER TABLE shipping_rules DROP CONSTRAINT IF EXISTS shipping_rules_fallback_provider_check;
ALTER TABLE shipping_rules ADD CONSTRAINT shipping_rules_fallback_provider_check
  CHECK (fallback_provider IN ('SHIPROCKET', 'BLUEDART', 'PORTER', 'DELHIVERY', 'SELF'));

-- The one provider row. The API token lives (encrypted) in api_key_encrypted; extra_config holds the Delhivery client name,
-- the webhook secret and the display brand.
INSERT INTO shipping_provider_settings (provider, enabled) VALUES ('DELHIVERY', FALSE) ON CONFLICT (provider) DO NOTHING;

-- Delhivery only accepts a pickup location that is registered with the exact same name.
CREATE TABLE IF NOT EXISTS delhivery_pickup_locations (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mode           TEXT NOT NULL CHECK (mode IN ('TEST', 'PRODUCTION')),
  owner_key      TEXT NOT NULL,                 -- 'shop:<uuid>' or 'platform'
  location_name  TEXT NOT NULL,                 -- the name sent to Delhivery (exact, case sensitive)
  pincode        TEXT NOT NULL,
  address_hash   TEXT NOT NULL,                 -- re-register when the shop address changes
  registered_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (mode, owner_key)
);

-- One row per Delhivery shipment, whichever flow it came from.
CREATE TABLE IF NOT EXISTS courier_bookings (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_kind        TEXT NOT NULL CHECK (order_kind IN ('seller', 'b2b', 'repair', 'sell', 'return')),
  order_id          UUID NOT NULL,
  leg               TEXT NOT NULL DEFAULT 'FORWARD' CHECK (leg IN ('FORWARD', 'REVERSE')),
  provider          TEXT NOT NULL DEFAULT 'DELHIVERY',
  mode              TEXT NOT NULL DEFAULT 'TEST' CHECK (mode IN ('TEST', 'PRODUCTION')),
  awb               TEXT,
  client_order_ref  TEXT NOT NULL,
  pickup_location   TEXT,
  status            TEXT NOT NULL DEFAULT 'BOOKED'
    CHECK (status IN ('BOOKED', 'PICKUP_REQUESTED', 'PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'RTO', 'FAILED')),
  provider_status   TEXT,
  label_downloaded_at TIMESTAMPTZ,
  pickup_request_id TEXT,
  pickup_at         TIMESTAMPTZ,
  weight_grams      INTEGER,
  cod_amount        NUMERIC(12,2) NOT NULL DEFAULT 0,
  tracking_url      TEXT,
  last_error        TEXT,
  created_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- A live (not cancelled) booking is unique per order + leg; a cancelled one can be re-booked.
CREATE UNIQUE INDEX IF NOT EXISTS uq_courier_bookings_live ON courier_bookings (order_kind, order_id, leg) WHERE status <> 'CANCELLED';
CREATE INDEX IF NOT EXISTS idx_courier_bookings_awb ON courier_bookings (awb) WHERE awb IS NOT NULL;

CREATE TABLE IF NOT EXISTS courier_booking_events (
  id          BIGSERIAL PRIMARY KEY,
  booking_id  UUID NOT NULL REFERENCES courier_bookings(id) ON DELETE CASCADE,
  status      TEXT NOT NULL,
  provider_status TEXT,
  note        TEXT,
  location    TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_courier_booking_events_booking ON courier_booking_events (booking_id, occurred_at);
