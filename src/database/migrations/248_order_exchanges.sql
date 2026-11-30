-- 248_order_exchanges.sql
-- Exchange (trade-in) that is deducted from an order and collected when the new product is delivered.
-- Additive & idempotent. Reuses sell_requests (EXCHANGE) for the device, valuation, photos and QC.
--
--   cart_exchanges           which saved exchange the customer applied to which product in their cart
--   order_exchanges          the snapshot that is created WITH the order (value, device, photos, programme)
--                            + the pickup-at-delivery status
--   order_exchange_events    timeline of that pickup
--   orders.exchange_discount_amount   credit deducted from this order's payable

ALTER TABLE orders ADD COLUMN IF NOT EXISTS exchange_discount_amount NUMERIC(12,2) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS cart_exchanges (
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id       UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sell_request_id  UUID NOT NULL REFERENCES sell_requests(id) ON DELETE CASCADE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, product_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cart_exchanges_request ON cart_exchanges (sell_request_id);

CREATE TABLE IF NOT EXISTS order_exchanges (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id          UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  seller_order_id   UUID REFERENCES seller_orders(id) ON DELETE SET NULL,
  vendor_id         UUID REFERENCES vendors(id) ON DELETE SET NULL,
  user_id           UUID NOT NULL REFERENCES users(id),
  sell_request_id   UUID NOT NULL REFERENCES sell_requests(id),
  product_id        UUID REFERENCES products(id) ON DELETE SET NULL,
  program_id        UUID REFERENCES exchange_programs(id) ON DELETE SET NULL,
  new_item_name     TEXT,
  new_item_price    NUMERIC(12,2) NOT NULL DEFAULT 0,
  credit_amount     NUMERIC(12,2) NOT NULL CHECK (credit_amount >= 0),
  -- frozen at order time: model, variant, colour, imei, category, condition, qa answers, valuation deductions, photo/video ids
  device            JSONB NOT NULL DEFAULT '{}',
  media_ids         UUID[] NOT NULL DEFAULT '{}',
  status            TEXT NOT NULL DEFAULT 'SCHEDULED'
    CHECK (status IN ('SCHEDULED','PICKUP_WITH_DELIVERY','COLLECTED','VERIFIED','COMPLETED','REVALUED','REJECTED','CANCELLED')),
  needs_attention   BOOLEAN NOT NULL DEFAULT FALSE,   -- e.g. parcel marked delivered before the old device was collected
  collected_at      TIMESTAMPTZ,
  collected_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  collected_imei    VARCHAR(32),
  verified_at       TIMESTAMPTZ,
  verified_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  check_result      JSONB,                            -- {modelMatches, imeiMatches, conditionMatches, note, photoMediaId?}
  revalued_amount   NUMERIC(12,2),                    -- what the device is really worth (REVALUED); 0 for REJECTED
  difference_due    NUMERIC(12,2) NOT NULL DEFAULT 0, -- credit the customer must pay back when the device did not match
  completed_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- one live trade-in per request; a cancelled order frees the request for another order
CREATE UNIQUE INDEX IF NOT EXISTS uq_order_exchanges_request_live ON order_exchanges (sell_request_id) WHERE status <> 'CANCELLED';
CREATE INDEX IF NOT EXISTS idx_order_exchanges_order ON order_exchanges (order_id);
CREATE INDEX IF NOT EXISTS idx_order_exchanges_seller_order ON order_exchanges (seller_order_id);
CREATE INDEX IF NOT EXISTS idx_order_exchanges_vendor_status ON order_exchanges (vendor_id, status);

CREATE TABLE IF NOT EXISTS order_exchange_events (
  id            BIGSERIAL PRIMARY KEY,
  exchange_id   UUID NOT NULL REFERENCES order_exchanges(id) ON DELETE CASCADE,
  status        TEXT NOT NULL,
  note          TEXT,
  actor_id      UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_role    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_order_exchange_events ON order_exchange_events (exchange_id, id);

COMMENT ON TABLE order_exchanges IS 'Trade-in bought against an order. credit_amount is deducted from orders.total_payable and never recomputed; device/media_ids are the frozen declaration the delivery person checks the old device against.';

-- ── Keep the pickup task in step with the parcel/order, whoever changes the status ──────────────────
-- (courier webhooks, dashboard actions, admin overrides, cancellations all write seller_orders/orders directly)
CREATE OR REPLACE FUNCTION order_exchange_release(p_order UUID, p_seller UUID) RETURNS VOID AS $$
DECLARE r RECORD;
BEGIN
  FOR r IN
    UPDATE order_exchanges SET status = 'CANCELLED', updated_at = NOW()
     WHERE ((p_order IS NOT NULL AND order_id = p_order) OR (p_seller IS NOT NULL AND seller_order_id = p_seller))
       AND status IN ('SCHEDULED','PICKUP_WITH_DELIVERY') RETURNING id, sell_request_id
  LOOP
    UPDATE sell_requests SET exchange_order_id = NULL, exchange_linked_at = NULL, updated_at = NOW() WHERE id = r.sell_request_id;
    INSERT INTO order_exchange_events (exchange_id, status, note, actor_role) VALUES (r.id, 'CANCELLED', 'Order cancelled', 'SYSTEM');
  END LOOP;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION order_exchange_on_seller_order() RETURNS trigger AS $$
DECLARE r RECORD;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NEW; END IF;
  IF NEW.status = 'OUT_FOR_DELIVERY' THEN
    FOR r IN UPDATE order_exchanges SET status = 'PICKUP_WITH_DELIVERY', updated_at = NOW()
              WHERE seller_order_id = NEW.id AND status = 'SCHEDULED' RETURNING id LOOP
      INSERT INTO order_exchange_events (exchange_id, status, note, actor_role)
      VALUES (r.id, 'PICKUP_WITH_DELIVERY', 'Parcel is out for delivery — old device will be collected', 'SYSTEM');
    END LOOP;
  ELSIF NEW.status IN ('DELIVERED','CLOSED') THEN
    FOR r IN UPDATE order_exchanges SET needs_attention = TRUE, updated_at = NOW()
              WHERE seller_order_id = NEW.id AND status IN ('SCHEDULED','PICKUP_WITH_DELIVERY') AND needs_attention = FALSE RETURNING id LOOP
      INSERT INTO order_exchange_events (exchange_id, status, note, actor_role)
      VALUES (r.id, 'PICKUP_WITH_DELIVERY', 'Parcel delivered but the old device is not collected yet', 'SYSTEM');
    END LOOP;
  ELSIF NEW.status = 'CANCELLED' THEN
    PERFORM order_exchange_release(NULL, NEW.id);
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION order_exchange_on_order() RETURNS trigger AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status = 'CANCELLED' THEN
    PERFORM order_exchange_release(NEW.id, NULL);
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_order_exchange_seller_order ON seller_orders;
CREATE TRIGGER trg_order_exchange_seller_order AFTER UPDATE OF status ON seller_orders
  FOR EACH ROW EXECUTE FUNCTION order_exchange_on_seller_order();
DROP TRIGGER IF EXISTS trg_order_exchange_order ON orders;
CREATE TRIGGER trg_order_exchange_order AFTER UPDATE OF status ON orders
  FOR EACH ROW EXECUTE FUNCTION order_exchange_on_order();
