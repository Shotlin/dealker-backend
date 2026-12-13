-- 265_abandoned_cart_admin_alerts.sql
-- Tell the admin the moment a cart is abandoned (B2C customer cart or B2B vendor wholesale cart):
-- bell + sound + sidebar count, through the existing admin_alerts pipeline. One alert per episode.

INSERT INTO alert_settings (type, label, grp, severity, min_amount, sort_order) VALUES
  ('ABANDONED_CART_B2C', 'Abandoned cart · B2C', 'Orders & payments', 'WARNING', NULL, 10),
  ('ABANDONED_CART_B2B', 'Abandoned cart · B2B', 'Orders & payments', 'WARNING', NULL, 11)
ON CONFLICT (type) DO NOTHING;

CREATE OR REPLACE FUNCTION trg_alert_abandoned_cart() RETURNS TRIGGER AS $fn$
DECLARE b2b BOOLEAN := NEW.price_mode = 'wholesale'; who TEXT;
BEGIN
  IF NEW.status <> 'OPEN' THEN RETURN NEW; END IF;
  IF b2b THEN
    SELECT v.name INTO who FROM vendor_users vu JOIN vendors v ON v.id = vu.vendor_id WHERE vu.user_id = NEW.user_id LIMIT 1;
  END IF;
  IF who IS NULL THEN SELECT COALESCE(NULLIF(name, ''), phone) INTO who FROM users WHERE id = NEW.user_id; END IF;
  PERFORM emit_admin_alert(
    CASE WHEN b2b THEN 'ABANDONED_CART_B2B' ELSE 'ABANDONED_CART_B2C' END,
    'Abandoned cart · ' || CASE WHEN b2b THEN 'B2B' ELSE 'B2C' END || ' · ' || fmt_inr(NEW.cart_value),
    who, 'abandoned_cart', NEW.id::text,
    CASE WHEN b2b THEN '/abandoned-carts/b2b?cart=' ELSE '/abandoned-carts?cart=' END || NEW.id,
    'abandoned-cart:' || NEW.id);
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_abandoned_cart ON abandoned_carts;
CREATE TRIGGER trg_alert_abandoned_cart AFTER INSERT ON abandoned_carts FOR EACH ROW EXECUTE FUNCTION trg_alert_abandoned_cart();

-- B2B order alerts open the B2B order list.
UPDATE admin_alerts SET link = '/orders/b2b' WHERE type = 'B2B_ORDER';
CREATE OR REPLACE FUNCTION trg_alert_b2b_order() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.status = 'PAID' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'PAID') THEN
    PERFORM emit_admin_alert('B2B_ORDER', 'B2B order ' || NEW.order_number || ' · ' || fmt_inr(NEW.subtotal), NULL,
      'b2b_order', NEW.id::text, '/orders/b2b', 'b2b-order:' || NEW.id, NEW.subtotal);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
