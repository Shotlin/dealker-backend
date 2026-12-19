-- 281_request_radius_and_vendor_name_changes.sql
-- 1. Sell requests get a km limit like repair (repair_settings.search_radius_km) and exchange
--    (sell_settings.exchange_radius_km): a vendor only sees / is pinged about an open sell request when one of
--    its live shops is within this distance of the seller's pickup point (or in the same pincode).
--    Admin edits all three on Settings → Request radius.
-- 2. A verified vendor can no longer rename its store directly: it sends a name-change request with documents,
--    an admin approves, rejects, or asks for new documents. The old and new names are kept on the request.

ALTER TABLE sell_settings ADD COLUMN IF NOT EXISTS request_radius_km NUMERIC(5,1) NOT NULL DEFAULT 15;
DO $$ BEGIN
  ALTER TABLE sell_settings ADD CONSTRAINT sell_settings_request_radius_km_check CHECK (request_radius_km BETWEEN 1 AND 500);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS vendor_name_change_requests (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  vendor_id    UUID NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  old_name     VARCHAR(255) NOT NULL,
  new_name     VARCHAR(255) NOT NULL,
  reason       TEXT,
  -- [{ "key": "<vendorId>/<uuid>.jpg", "label": "GST certificate" }] — files uploaded through POST /vendor-kyc/:id/files
  documents    JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- PENDING → APPROVED | REJECTED | RESUBMIT (admin wants new documents; the vendor sends a new request)
  status       TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'RESUBMIT', 'CANCELLED')),
  admin_note   TEXT,
  reviewed_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vendor_name_changes_vendor ON vendor_name_change_requests (vendor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vendor_name_changes_status ON vendor_name_change_requests (status, created_at DESC);
-- One open request per vendor.
CREATE UNIQUE INDEX IF NOT EXISTS uq_vendor_name_change_pending ON vendor_name_change_requests (vendor_id) WHERE status = 'PENDING';

-- Admin notification (bell + sidebar) whenever a request comes in.
INSERT INTO alert_settings (type, label, grp, severity, min_amount, sort_order) VALUES
  ('VENDOR_NAME_CHANGE', 'Vendor name change request', 'People', 'WARNING', NULL, 46)
ON CONFLICT (type) DO NOTHING;

CREATE OR REPLACE FUNCTION trg_alert_vendor_name_change() RETURNS TRIGGER AS $fn$
BEGIN
  IF NEW.status = 'PENDING' THEN
    PERFORM emit_admin_alert('VENDOR_NAME_CHANGE', 'Name change: ' || NEW.old_name || ' → ' || NEW.new_name,
      LEFT(COALESCE(NEW.reason, 'Documents attached — review and approve or reject.'), 140),
      'vendor', NEW.vendor_id::text, '/vendors/name-changes', 'vendor-name:' || NEW.id);
  END IF;
  RETURN NEW;
END $fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_alert_vendor_name_change ON vendor_name_change_requests;
CREATE TRIGGER trg_alert_vendor_name_change AFTER INSERT ON vendor_name_change_requests
  FOR EACH ROW EXECUTE FUNCTION trg_alert_vendor_name_change();

-- 3. Admin edits of a vendor's identity (store name, legal name, GSTIN, PAN) take effect at once, without the vendor's
--    approval; every change keeps who, when, old and new value here.
CREATE TABLE IF NOT EXISTS vendor_admin_edits (
  id         BIGSERIAL PRIMARY KEY,
  vendor_id  UUID NOT NULL REFERENCES vendors(id) ON DELETE CASCADE,
  field      TEXT NOT NULL CHECK (field IN ('name', 'legal_name', 'gstin', 'pan_number')),
  old_value  TEXT,
  new_value  TEXT,
  edited_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vendor_admin_edits_vendor ON vendor_admin_edits (vendor_id, created_at DESC);
