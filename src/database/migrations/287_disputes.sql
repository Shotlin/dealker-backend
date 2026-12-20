-- 287_disputes.sql
-- Disputes and complaints in one place (returns, auction returns, B2B, repair, order support tickets).
-- The words of both sides stay in their source tables and are read live; this adds only
--   dispute_vendor_notes  what a vendor told the team (phone / chat), recorded from the admin panel
--   two alert types and the triggers for complaints that raised no alert before. Additive.

CREATE TABLE IF NOT EXISTS dispute_vendor_notes (
  id          BIGSERIAL PRIMARY KEY,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('refund_request', 'b2b_order', 'repair', 'ticket')),
  entity_id   UUID NOT NULL,
  vendor_id   UUID REFERENCES vendors(id) ON DELETE SET NULL,
  note        TEXT NOT NULL CHECK (char_length(note) BETWEEN 3 AND 2000),
  recorded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_dispute_vendor_notes_entity ON dispute_vendor_notes (entity_type, entity_id, id);

INSERT INTO alert_settings (type, label, grp, severity, min_amount, sort_order) VALUES
  ('DISPUTE_RAISED', 'Dispute / complaint raised', 'Shipping & support', 'CRITICAL', NULL, 58),
  ('VENDOR_REPLIED', 'Vendor answered a dispute',  'Shipping & support', 'WARNING',  NULL, 59)
ON CONFLICT (type) DO NOTHING;

-- B2B: the buyer reported an issue
CREATE OR REPLACE FUNCTION trg_alert_b2b_dispute() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.dispute_status = 'OPEN' AND OLD.dispute_status IS DISTINCT FROM 'OPEN' THEN
    PERFORM emit_admin_alert('DISPUTE_RAISED', 'B2B dispute · ' || NEW.order_number, LEFT(NEW.dispute_reason, 140),
      'b2b_order', NEW.id::text, '/disputes?open=b2b_order:' || NEW.id, 'dispute-b2b:' || NEW.id);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_b2b_dispute ON b2b_orders;
CREATE TRIGGER trg_alert_b2b_dispute AFTER UPDATE OF dispute_status ON b2b_orders FOR EACH ROW EXECUTE FUNCTION trg_alert_b2b_dispute();

-- Repair: the customer complained (warranty claim, asked for a replacement, dispute proof). Declining a price is a
-- normal choice, not a complaint; 257 already alerts it as REPAIR_UPDATE.
CREATE OR REPLACE FUNCTION is_repair_complaint(e repair_events) RETURNS BOOLEAN AS $fn$
  SELECT COALESCE(
       (e.kind = 'IN_REPAIR' AND e.from_status = 'COMPLETED')
    OR (e.kind = 'QC_MISMATCH_RESPONSE' AND e.meta->>'choice' <> 'APPROVE')
    OR (e.kind = 'EVIDENCE_ADDED' AND e.meta->>'stage' = 'DISPUTE'), FALSE)
$fn$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION trg_alert_repair_dispute() RETURNS TRIGGER AS $fn$
DECLARE r repair_requests%ROWTYPE;
BEGIN
  IF is_repair_complaint(NEW) THEN
    SELECT * INTO r FROM repair_requests WHERE id = NEW.request_id;
    PERFORM emit_admin_alert('DISPUTE_RAISED', 'Repair complaint · ' || r.code, LEFT(COALESCE(NEW.meta->>'reason', NEW.meta->>'note', NEW.label), 140),
      'repair', r.id::text, '/disputes?open=repair:' || r.id, 'dispute-repair:' || NEW.id);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_repair_dispute ON repair_events;
CREATE TRIGGER trg_alert_repair_dispute AFTER INSERT ON repair_events FOR EACH ROW EXECUTE FUNCTION trg_alert_repair_dispute();

-- Return: the vendor agreed / disputed
CREATE OR REPLACE FUNCTION trg_alert_return_vendor_reply() RETURNS TRIGGER AS $fn$
DECLARE vname TEXT;
BEGIN
  SELECT name INTO vname FROM vendors WHERE id = NEW.vendor_id;
  PERFORM emit_admin_alert('VENDOR_REPLIED',
    COALESCE(vname, 'Vendor') || CASE WHEN NEW.stance = 'AGREE' THEN ' agreed to a return' ELSE ' disputed a return' END, LEFT(NEW.note, 140),
    'refund_request', NEW.refund_request_id::text, '/refund-requests/' || NEW.refund_request_id,
    'vendor-reply:' || NEW.id || ':' || (extract(epoch FROM clock_timestamp()) * 1000000)::bigint);
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_return_vendor_reply ON refund_vendor_responses;
CREATE TRIGGER trg_alert_return_vendor_reply AFTER INSERT OR UPDATE OF stance, note ON refund_vendor_responses FOR EACH ROW EXECUTE FUNCTION trg_alert_return_vendor_reply();

-- Return: the vendor approved / rejected
CREATE OR REPLACE FUNCTION trg_alert_return_vendor_decision() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.metadata->>'kind' IN ('VENDOR_APPROVED', 'VENDOR_REJECTED') THEN
    PERFORM emit_admin_alert('VENDOR_REPLIED',
      CASE WHEN NEW.metadata->>'kind' = 'VENDOR_APPROVED' THEN 'Vendor approved a return' ELSE 'Vendor rejected a return' END, LEFT(NEW.body, 140),
      'refund_request', NEW.refund_request_id::text, '/refund-requests/' || NEW.refund_request_id, 'vendor-decision:' || NEW.id);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_return_vendor_decision ON refund_case_events;
CREATE TRIGGER trg_alert_return_vendor_decision AFTER INSERT ON refund_case_events FOR EACH ROW EXECUTE FUNCTION trg_alert_return_vendor_decision();

-- The disputes list looks an order up in auctions to tell auction returns from retail ones.
CREATE INDEX IF NOT EXISTS idx_auctions_order ON auctions (order_id) WHERE order_id IS NOT NULL;
