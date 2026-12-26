-- 292_return_then_refund.sql
-- Returns in the right order: talk → approve the RETURN → pickup → item received → refund.
-- Approving no longer moves money. The refund is recorded as owed (order_cancel_refunds, the same retry-safe table a
-- cancelled order uses) once the item is back, and the request becomes APPROVED only when the money has really gone.
-- Additive: existing requests keep their state.

ALTER TABLE refund_requests
  -- the Dealkr team approved the return (a vendor's own approval sets only return_approved_at)
  ADD COLUMN IF NOT EXISTS team_approved_at    TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS team_approved_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS refund_upi_id       TEXT,
  -- the item came back but something is wrong with it: the refund waits for the team
  ADD COLUMN IF NOT EXISTS receive_problem     TEXT,
  ADD COLUMN IF NOT EXISTS receive_problem_at  TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS refund_started_at   TIMESTAMPTZ,
  -- refunded although nothing was sent back (lost parcel, low value …): the written reason
  ADD COLUMN IF NOT EXISTS no_return_reason    TEXT;

-- UPI = the part paid online goes back to the original payment, the cash part is sent to refund_upi_id by the team.
ALTER TABLE refund_requests DROP CONSTRAINT IF EXISTS refund_requests_refund_destination_check;
ALTER TABLE refund_requests ADD CONSTRAINT refund_requests_refund_destination_check
  CHECK (refund_destination IN ('RAZORPAY', 'WALLET', 'UPI'));

ALTER TABLE order_cancel_refunds
  ADD COLUMN IF NOT EXISTS refund_request_id UUID REFERENCES refund_requests(id) ON DELETE CASCADE,
  -- one worker at a time per row (a request and the retry worker must never both call the gateway)
  ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ;
ALTER TABLE order_cancel_refunds DROP CONSTRAINT IF EXISTS order_cancel_refunds_kind_check;
ALTER TABLE order_cancel_refunds ADD CONSTRAINT order_cancel_refunds_kind_check CHECK (kind IN ('WALLET', 'GATEWAY', 'UPI'));
CREATE INDEX IF NOT EXISTS idx_order_cancel_refunds_request ON order_cancel_refunds (refund_request_id) WHERE refund_request_id IS NOT NULL;

INSERT INTO alert_settings (type, label, grp, severity, min_amount, sort_order) VALUES
  ('REFUND_ACTION', 'A return refund needs you', 'Shipping & support', 'CRITICAL', NULL, 60)
ON CONFLICT (type) DO NOTHING;

-- A refund that could not be sent after every retry.
CREATE OR REPLACE FUNCTION trg_alert_refund_failed() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.status = 'FAILED' AND OLD.status IS DISTINCT FROM 'FAILED' THEN
    PERFORM emit_admin_alert('REFUND_ACTION', 'Refund of ₹' || NEW.amount || ' could not be sent', LEFT(COALESCE(NEW.last_error, ''), 140),
      CASE WHEN NEW.refund_request_id IS NULL THEN 'order' ELSE 'refund_request' END, COALESCE(NEW.refund_request_id, NEW.order_id)::text,
      CASE WHEN NEW.refund_request_id IS NULL THEN '/orders/' || NEW.order_id ELSE '/refund-requests/' || NEW.refund_request_id END,
      'refund-failed:' || NEW.id || ':' || NEW.attempts);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_refund_failed ON order_cancel_refunds;
CREATE TRIGGER trg_alert_refund_failed AFTER UPDATE OF status ON order_cancel_refunds FOR EACH ROW EXECUTE FUNCTION trg_alert_refund_failed();

-- Chat messages about a return open the return itself, and say which side wrote.
CREATE OR REPLACE FUNCTION trg_alert_support_message() RETURNS TRIGGER AS $fn$
DECLARE t RECORD;
BEGIN
  IF NEW.sender_type = 'CUSTOMER' AND NOT NEW.is_internal THEN
    SELECT st.refund_request_id, st.channel, o.order_number INTO t
      FROM support_tickets st LEFT JOIN orders o ON o.id = st.order_id WHERE st.id = NEW.ticket_id;
    IF t.refund_request_id IS NOT NULL THEN
      PERFORM emit_admin_alert(CASE WHEN t.channel = 'VENDOR_APP' THEN 'VENDOR_REPLIED' ELSE 'SUPPORT_MESSAGE' END,
        CASE WHEN t.channel = 'VENDOR_APP' THEN 'Vendor' ELSE 'Customer' END || ' wrote about a return · ' || COALESCE(t.order_number, ''),
        LEFT(NEW.body, 140), 'refund_request', t.refund_request_id::text, '/refund-requests/' || t.refund_request_id, 'support-msg:' || NEW.id);
    ELSE
      PERFORM emit_admin_alert('SUPPORT_MESSAGE', 'New customer message', LEFT(NEW.body, 140), 'ticket', NEW.ticket_id::text, '/support', 'support-msg:' || NEW.id);
    END IF;
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
