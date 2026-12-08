-- 257_admin_alerts_requests.sql
-- More admin notification types: every "request" an admin must act on now raises an alert
-- (B2B order, repair, vendor KYC, add-product, auction approval, sell payout, vendor payout,
-- demand, order pickup, support message). Same rules as 183: trigger based, never blocks the write.

INSERT INTO alert_settings (type, label, grp, severity, min_amount, sort_order) VALUES
  ('B2B_ORDER',           'B2B order paid',             'Orders & payments', 'INFO',    NULL, 7),
  ('PICKUP_FAILED',       'Return pickup failed',       'Shipping & support','CRITICAL',NULL, 64),
  ('SCHEDULED_ORDER_DUE', 'Scheduled order due',        'Orders & payments', 'WARNING', NULL, 8),
  ('REPAIR_REQUEST',      'Repair request',             'Repairs',           'INFO',    NULL, 70),
  ('REPAIR_UPDATE',       'Repair needs attention',     'Repairs',           'WARNING', NULL, 71),
  ('VENDOR_KYC',          'Vendor KYC submitted',       'People',            'INFO',    NULL, 44),
  ('PRODUCT_REQUEST',     'Add-product request',        'Catalogue',         'INFO',    NULL, 35),
  ('AUCTION_REQUEST',     'Auction awaiting approval',  'Auctions',          'INFO',    NULL, 13),
  ('SELL_PAYOUT',         'Sell payout waiting',        'Orders & payments', 'INFO',    NULL, 9),
  ('VENDOR_PAYOUT',       'Vendor payout request',      'Wallets',           'INFO',    NULL, 52),
  ('DEMAND_POSTED',       'Vendor demand posted',       'People',            'INFO',    NULL, 45),
  ('SUPPORT_MESSAGE',     'Customer support message',   'Shipping & support','INFO',    NULL, 65)
ON CONFLICT (type) DO NOTHING;

-- B2B order paid
CREATE OR REPLACE FUNCTION trg_alert_b2b_order() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.status = 'PAID' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'PAID') THEN
    PERFORM emit_admin_alert('B2B_ORDER', 'B2B order ' || NEW.order_number || ' · ' || fmt_inr(NEW.subtotal), NULL,
      'b2b_order', NEW.id::text, '/vendors-marketplace', 'b2b-order:' || NEW.id, NEW.subtotal);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_b2b_order ON b2b_orders;
CREATE TRIGGER trg_alert_b2b_order AFTER INSERT OR UPDATE OF status ON b2b_orders FOR EACH ROW EXECUTE FUNCTION trg_alert_b2b_order();

-- Repair raised / needs attention
CREATE OR REPLACE FUNCTION trg_alert_repair() RETURNS TRIGGER AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM emit_admin_alert('REPAIR_REQUEST', 'Repair request ' || NEW.code || ' (' || NEW.channel || ')', NEW.customer_name,
      'repair', NEW.id::text, '/repairs', 'repair-new:' || NEW.id);
  ELSIF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('FAILED', 'ESTIMATE_REJECTED') THEN
    PERFORM emit_admin_alert('REPAIR_UPDATE', 'Repair ' || NEW.code || ' ' || lower(replace(NEW.status, '_', ' ')), NEW.customer_name,
      'repair', NEW.id::text, '/repairs', 'repair-upd:' || NEW.id || ':' || NEW.status);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_repair ON repair_requests;
CREATE TRIGGER trg_alert_repair AFTER INSERT OR UPDATE OF status ON repair_requests FOR EACH ROW EXECUTE FUNCTION trg_alert_repair();

-- Vendor submitted KYC
CREATE OR REPLACE FUNCTION trg_alert_vendor_kyc() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.status = 'KYC_SUBMITTED' AND OLD.status IS DISTINCT FROM 'KYC_SUBMITTED' THEN
    PERFORM emit_admin_alert('VENDOR_KYC', 'KYC submitted · ' || NEW.name, 'Waiting for your review', 'vendor', NEW.id::text, '/vendors',
      'vendor-kyc:' || NEW.id || ':' || (extract(epoch FROM clock_timestamp()) * 1000000)::bigint);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_vendor_kyc ON vendors;
CREATE TRIGGER trg_alert_vendor_kyc AFTER UPDATE OF status ON vendors FOR EACH ROW EXECUTE FUNCTION trg_alert_vendor_kyc();

-- Add-product request waiting for approval
CREATE OR REPLACE FUNCTION trg_alert_product_request() RETURNS TRIGGER AS $fn$
DECLARE pname TEXT;
BEGIN
  IF NEW.approval_status = 'PENDING' AND (TG_OP = 'INSERT' OR OLD.approval_status IS DISTINCT FROM 'PENDING') THEN
    SELECT name INTO pname FROM products WHERE id = NEW.product_id;
    PERFORM emit_admin_alert('PRODUCT_REQUEST', 'Product waiting for approval · ' || COALESCE(pname, 'listing'), NULL,
      'listing', NEW.id::text, '/products', 'prod-req:' || NEW.id || ':' || (extract(epoch FROM clock_timestamp()) * 1000000)::bigint);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_product_request ON shop_products;
CREATE TRIGGER trg_alert_product_request AFTER INSERT OR UPDATE OF approval_status ON shop_products FOR EACH ROW EXECUTE FUNCTION trg_alert_product_request();

-- Vendor auction sent for approval
CREATE OR REPLACE FUNCTION trg_alert_auction_request() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.status = 'PENDING_APPROVAL' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'PENDING_APPROVAL') THEN
    PERFORM emit_admin_alert('AUCTION_REQUEST', 'Auction ' || NEW.auction_number || ' needs approval', NEW.title,
      'auction', NEW.id::text, '/auctions/' || NEW.id, 'auction-req:' || NEW.id || ':' || (extract(epoch FROM clock_timestamp()) * 1000000)::bigint);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_auction_request ON auctions;
CREATE TRIGGER trg_alert_auction_request AFTER INSERT OR UPDATE OF status ON auctions FOR EACH ROW EXECUTE FUNCTION trg_alert_auction_request();

-- Sell payout waiting for HQ
CREATE OR REPLACE FUNCTION trg_alert_sell_payout() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.payout_status = 'PENDING' AND OLD.payout_status IS DISTINCT FROM 'PENDING' THEN
    PERFORM emit_admin_alert('SELL_PAYOUT', 'Sell payout waiting · ' || NEW.code, NULL, 'sell_request', NEW.id::text,
      '/sell-requests/finance', 'sell-payout:' || NEW.id || ':' || (extract(epoch FROM clock_timestamp()) * 1000000)::bigint);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_sell_payout ON sell_requests;
CREATE TRIGGER trg_alert_sell_payout AFTER UPDATE OF payout_status ON sell_requests FOR EACH ROW EXECUTE FUNCTION trg_alert_sell_payout();

-- Vendor payout request
CREATE OR REPLACE FUNCTION trg_alert_vendor_payout() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.status = 'PENDING' THEN
    PERFORM emit_admin_alert('VENDOR_PAYOUT', 'Vendor payout ' || NEW.payout_number || ' · ' || fmt_inr(NEW.amount), NULL,
      'payout', NEW.id::text, '/settlements', 'vendor-payout:' || NEW.id, NEW.amount);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_vendor_payout ON settlement_payouts;
CREATE TRIGGER trg_alert_vendor_payout AFTER INSERT ON settlement_payouts FOR EACH ROW EXECUTE FUNCTION trg_alert_vendor_payout();

-- Vendor demand / bulk requirement posted
CREATE OR REPLACE FUNCTION trg_alert_demand() RETURNS TRIGGER AS $fn$
BEGIN
  PERFORM emit_admin_alert('DEMAND_POSTED', 'Demand ' || NEW.requirement_number || ' · ' || NEW.quantity_needed || ' × ' || NEW.product_name, NULL,
    'requirement', NEW.id::text, '/vendors-marketplace', 'demand:' || NEW.id);
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_demand ON b2b_requirements;
CREATE TRIGGER trg_alert_demand AFTER INSERT ON b2b_requirements FOR EACH ROW EXECUTE FUNCTION trg_alert_demand();

-- Return pickup failed
CREATE OR REPLACE FUNCTION trg_alert_refund_pickup() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.status = 'FAILED' AND OLD.status IS DISTINCT FROM 'FAILED' THEN
    PERFORM emit_admin_alert('PICKUP_FAILED', 'Return pickup failed', COALESCE(NEW.awb, ''), 'refund_request', NEW.refund_request_id::text,
      '/refund-requests', 'pickup-failed:' || NEW.id || ':' || (extract(epoch FROM clock_timestamp()) * 1000000)::bigint);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_refund_pickup ON refund_pickups;
CREATE TRIGGER trg_alert_refund_pickup AFTER UPDATE OF status ON refund_pickups FOR EACH ROW EXECUTE FUNCTION trg_alert_refund_pickup();

-- Customer message on a support ticket (a new ticket already has its own alert)
CREATE OR REPLACE FUNCTION trg_alert_support_message() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.sender_type = 'CUSTOMER' AND NOT NEW.is_internal THEN
    PERFORM emit_admin_alert('SUPPORT_MESSAGE', 'New customer message', LEFT(NEW.body, 140), 'ticket', NEW.ticket_id::text, '/support', 'support-msg:' || NEW.id);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_support_message ON support_messages;
CREATE TRIGGER trg_alert_support_message AFTER INSERT ON support_messages FOR EACH ROW EXECUTE FUNCTION trg_alert_support_message();
