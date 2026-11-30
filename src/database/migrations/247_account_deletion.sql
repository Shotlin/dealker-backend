-- Preserve foreign keys by turning the existing user into a tombstone.
ALTER TABLE users ALTER COLUMN phone TYPE VARCHAR(64);
ALTER TABLE vendors ALTER COLUMN phone TYPE VARCHAR(64);
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS phone_hash CHAR(64),
  ADD COLUMN IF NOT EXISTS scheduled_purge_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_users_deleted_phone_hash
  ON users (phone_hash) WHERE deleted_at IS NOT NULL AND is_blocked;

CREATE TABLE IF NOT EXISTS account_deletion_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  role TEXT NOT NULL,
  requested_via TEXT NOT NULL CHECK (requested_via IN ('app', 'web')),
  reason TEXT CHECK (reason = 'provided'),
  blockers_json JSONB NOT NULL DEFAULT '[]',
  result TEXT NOT NULL CHECK (result IN ('deleted', 'blocked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_account_deletion_success
  ON account_deletion_audit (user_id) WHERE result = 'deleted';

ALTER TABLE vendor_profiles ADD COLUMN IF NOT EXISTS scheduled_purge_at TIMESTAMPTZ;
ALTER TABLE vendor_documents ADD COLUMN IF NOT EXISTS scheduled_purge_at TIMESTAMPTZ;
ALTER TABLE vendor_kyc_reviews ADD COLUMN IF NOT EXISTS scheduled_purge_at TIMESTAMPTZ;
ALTER TABLE vendor_withdrawals ADD COLUMN IF NOT EXISTS scheduled_purge_at TIMESTAMPTZ;
ALTER TABLE wallet_transactions ADD COLUMN IF NOT EXISTS scheduled_purge_at TIMESTAMPTZ;
ALTER TABLE settlement_ledger ADD COLUMN IF NOT EXISTS scheduled_purge_at TIMESTAMPTZ;
ALTER TABLE settlement_payouts ADD COLUMN IF NOT EXISTS scheduled_purge_at TIMESTAMPTZ;
ALTER TABLE auction_fee_ledger ADD COLUMN IF NOT EXISTS scheduled_purge_at TIMESTAMPTZ;
ALTER TABLE ad_wallet_ledger ADD COLUMN IF NOT EXISTS scheduled_purge_at TIMESTAMPTZ;
ALTER TABLE media_deletion_queue ADD COLUMN IF NOT EXISTS private_storage BOOLEAN NOT NULL DEFAULT false;

-- Use the existing reference-checked media sweeper for removed attachment URLs.
DO $$
DECLARE
  spec TEXT[];
  t TEXT;
  c TEXT;
BEGIN
  FOREACH spec SLICE 1 IN ARRAY ARRAY[
    ['support_messages','attachments'], ['sell_request_messages','attachments'],
    ['repair_messages','attachments'], ['auction_messages','attachments'],
    ['sell_requests','images'], ['orders','proof_photo_url'],
    ['delivery_assignments','proof_photo_url'], ['refund_requests','evidence'],
    ['refund_case_evidence','url'], ['seller_order_media','url'],
    ['rider_profiles','license_url'], ['rider_profiles','aadhar_url'],
    ['rider_documents','doc_url'], ['shipments','label_url'], ['shipments','manifest_url'],
    ['b2b_quotes','photos'], ['refund_vendor_responses','evidence']
  ] LOOP
    t := spec[1];
    c := spec[2];
    INSERT INTO media_tracked_columns (table_name, column_name)
      VALUES (t, c) ON CONFLICT DO NOTHING;
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass(t)
        AND tgname = 'trg_account_deletion_' || c
    ) THEN
      EXECUTE format(
        'CREATE TRIGGER %I AFTER UPDATE OF %I OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION queue_media_cleanup(%L)',
        'trg_account_deletion_' || c, c, t, c
      );
    END IF;
  END LOOP;
END $$;

-- Inserts already in flight can wait on the user-row lock. Check the tombstone
-- under that same lock so an insert cannot create new operational data after it wakes.
CREATE OR REPLACE FUNCTION reject_deleted_account_insert() RETURNS trigger AS $$
DECLARE
  subject_id UUID := (to_jsonb(NEW)->>TG_ARGV[1])::uuid;
  removed BOOLEAN;
BEGIN
  IF subject_id IS NULL THEN RETURN NEW; END IF;
  EXECUTE format('SELECT deleted_at IS NOT NULL FROM %I WHERE id = $1 FOR KEY SHARE', TG_ARGV[0])
    INTO removed USING subject_id;
  IF removed THEN
    RAISE EXCEPTION 'Account has been deleted' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DO $$
DECLARE
  spec TEXT[];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY ARRAY[
    ['orders','users','customer_id'], ['refund_requests','users','customer_id'],
    ['scheduled_orders','users','user_id'], ['bulk_orders','users','user_id'],
    ['addresses','users','user_id'], ['customer_carts','users','customer_id'],
    ['wishlist','users','user_id'], ['checkout_quotes','users','customer_id'],
    ['notifications','users','user_id'], ['fcm_tokens','users','user_id'],
    ['support_tickets','users','user_id'], ['support_messages','users','sender_id'],
    ['sell_requests','users','user_id'], ['repair_requests','users','user_id'],
    ['sell_request_media','users','uploaded_by'], ['repair_media','users','uploaded_by'],
    ['auction_bids','users','user_id'], ['auction_registrations','users','user_id'],
    ['user_device_sessions','users','user_id'], ['shop_staff','users','user_id'],
    ['vendor_users','users','user_id'], ['vendor_users','vendors','vendor_id'],
    ['vendor_withdrawals','users','user_id'], ['seller_orders','vendors','vendor_id'],
    ['settlement_payouts','vendors','vendor_id'], ['auctions','vendors','vendor_id']
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass(spec[1])
        AND tgname = 'trg_account_deletion_guard_' || spec[3]
    ) THEN
      EXECUTE format(
        'CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION reject_deleted_account_insert(%L, %L)',
        'trg_account_deletion_guard_' || spec[3], spec[1], spec[2], spec[3]
      );
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION sell_request_media_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM sell_requests request
        JOIN users subject ON subject.id IN (request.user_id, OLD.uploaded_by)
       WHERE request.id = OLD.entity_id AND request.status IN ('COMPLETED','REJECTED','CANCELLED')
         AND subject.deleted_at IS NOT NULL
    ) THEN
      RETURN OLD;
    END IF;
    IF OLD.entity_id IS NOT NULL THEN
      RAISE EXCEPTION 'Evidence attached to a request cannot be deleted' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.storage_key <> OLD.storage_key OR NEW.checksum <> OLD.checksum OR NEW.byte_size <> OLD.byte_size
     OR NEW.mime_type <> OLD.mime_type OR NEW.media_type <> OLD.media_type
     OR (OLD.entity_id IS NOT NULL AND NEW.entity_id IS DISTINCT FROM OLD.entity_id)
     OR (OLD.entity_id IS NOT NULL AND NEW.evidence_stage <> OLD.evidence_stage) THEN
    RAISE EXCEPTION 'Evidence files are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION repair_media_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM repair_requests request
        JOIN users subject ON subject.id IN (request.user_id, OLD.uploaded_by)
       WHERE request.id = OLD.entity_id AND request.status IN ('COMPLETED','REJECTED','CANCELLED','ESTIMATE_REJECTED','FAILED')
         AND subject.deleted_at IS NOT NULL
    ) THEN
      RETURN OLD;
    END IF;
    IF OLD.entity_id IS NOT NULL THEN RAISE EXCEPTION 'Repair evidence cannot be deleted' USING ERRCODE = '23514'; END IF;
    RETURN OLD;
  END IF;
  IF NEW.storage_key <> OLD.storage_key OR NEW.checksum <> OLD.checksum OR NEW.byte_size <> OLD.byte_size
     OR NEW.mime_type <> OLD.mime_type OR NEW.media_type <> OLD.media_type
     OR (OLD.entity_id IS NOT NULL AND (NEW.entity_id IS DISTINCT FROM OLD.entity_id OR NEW.evidence_stage <> OLD.evidence_stage)) THEN
    RAISE EXCEPTION 'Repair evidence is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION sell_request_qc_events_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.meta = '{}'::jsonb AND NEW.note IS NULL AND (to_jsonb(NEW) - 'meta' - 'note') = (to_jsonb(OLD) - 'meta' - 'note')
    AND EXISTS (
      SELECT 1 FROM sell_requests request JOIN users subject ON subject.id = request.user_id
      WHERE request.id = OLD.request_id AND subject.deleted_at IS NOT NULL
    ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'QC history is append-only' USING ERRCODE = '23514';
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION repair_append_only() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND ((TG_TABLE_NAME = 'repair_events' AND to_jsonb(NEW)->'meta' = '{}'::jsonb AND (to_jsonb(NEW) - 'meta') = (to_jsonb(OLD) - 'meta'))
      OR (TG_TABLE_NAME = 'repair_payments' AND to_jsonb(NEW)->'note' = 'null'::jsonb AND (to_jsonb(NEW) - 'note') = (to_jsonb(OLD) - 'note')))
    AND EXISTS (
      SELECT 1 FROM repair_requests request JOIN users subject ON subject.id = request.user_id
      WHERE request.id = OLD.request_id AND subject.deleted_at IS NOT NULL
    ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '23514';
END $$ LANGUAGE plpgsql;
