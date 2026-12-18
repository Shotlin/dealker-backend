-- Sell requests (2026-12-18):
--  1. Offer history: every price a buyer sends (first offer, updates, a lower price after the door QC) is kept with
--     who sent it, when, and what happened to it. sell_request_offers keeps only the latest amount per vendor.
--  2. Seller ID: before the seller can be paid they submit an ID document photo (Aadhaar, PAN, …) and a live selfie.

CREATE TABLE IF NOT EXISTS sell_offer_history (
  id            BIGSERIAL PRIMARY KEY,
  request_id    UUID NOT NULL REFERENCES sell_requests(id) ON DELETE CASCADE,
  vendor_id     UUID REFERENCES vendors(id) ON DELETE SET NULL,
  offer_id      UUID,
  kind          TEXT NOT NULL CHECK (kind IN ('OFFER', 'REVISED_PRICE')),
  amount        NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  note          VARCHAR(300),
  status        TEXT NOT NULL DEFAULT 'SENT' CHECK (status IN ('SENT', 'ACCEPTED', 'REJECTED', 'REPLACED', 'WITHDRAWN')),
  sent_by_role  TEXT NOT NULL,
  sent_by       UUID,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_sell_offer_history_request ON sell_offer_history (request_id, created_at, id);

-- Backfill: the latest offer of every vendor (earlier amounts were overwritten and cannot be recovered).
INSERT INTO sell_offer_history (request_id, vendor_id, offer_id, kind, amount, note, status, sent_by_role, created_at, decided_at)
SELECT o.request_id, o.vendor_id, o.id, 'OFFER', o.amount, o.note,
       CASE o.status WHEN 'OPEN' THEN 'SENT' WHEN 'ACCEPTED' THEN 'ACCEPTED' WHEN 'DECLINED' THEN 'REJECTED' ELSE 'WITHDRAWN' END,
       'VENDOR', o.created_at, CASE WHEN o.status = 'OPEN' THEN NULL ELSE o.updated_at END
  FROM sell_request_offers o
 WHERE NOT EXISTS (SELECT 1 FROM sell_offer_history h WHERE h.offer_id = o.id);

-- Backfill: lower prices proposed after an offer was accepted (QC passed below the agreed price).
INSERT INTO sell_offer_history (request_id, vendor_id, kind, amount, status, sent_by_role, sent_by, created_at, decided_at)
SELECT e.request_id, r.assigned_vendor_id, 'REVISED_PRICE', (e.meta->>'finalValuation')::numeric,
       COALESCE((SELECT CASE d.action WHEN 'CUSTOMER_ACCEPTED' THEN 'ACCEPTED' ELSE 'REJECTED' END
                   FROM sell_request_qc_events d
                  WHERE d.request_id = e.request_id AND d.id > e.id AND d.action IN ('CUSTOMER_ACCEPTED', 'CUSTOMER_DECLINED')
                  ORDER BY d.id LIMIT 1), 'SENT'),
       COALESCE(e.actor_role, 'SYSTEM'), e.actor_id, e.created_at,
       (SELECT d.created_at FROM sell_request_qc_events d
         WHERE d.request_id = e.request_id AND d.id > e.id AND d.action IN ('CUSTOMER_ACCEPTED', 'CUSTOMER_DECLINED') ORDER BY d.id LIMIT 1)
  FROM sell_request_qc_events e
  JOIN sell_requests r ON r.id = e.request_id
  JOIN sell_request_offers ao ON ao.id = r.accepted_offer_id
 WHERE r.kind = 'SELL' AND e.action = 'QC_PASSED' AND e.meta ? 'finalValuation'
   AND (e.meta->>'finalValuation')::numeric > 0
   AND (e.meta->>'finalValuation')::numeric < ao.amount
   AND e.created_at > r.accepted_at
   AND NOT EXISTS (SELECT 1 FROM sell_offer_history h WHERE h.request_id = e.request_id AND h.kind = 'REVISED_PRICE');

ALTER TABLE sell_requests
  ADD COLUMN IF NOT EXISTS seller_id_type TEXT CHECK (seller_id_type IN ('AADHAAR', 'PAN', 'DRIVING_LICENCE', 'VOTER_ID', 'PASSPORT', 'OTHER')),
  ADD COLUMN IF NOT EXISTS seller_id_submitted_at TIMESTAMPTZ;

ALTER TABLE sell_request_media DROP CONSTRAINT IF EXISTS sell_request_media_evidence_stage_check;
ALTER TABLE sell_request_media ADD CONSTRAINT sell_request_media_evidence_stage_check
  CHECK (evidence_stage IN ('CUSTOMER_SUBMISSION', 'PICKUP_INSPECTION', 'TECHNICIAN_QC', 'FINAL_QC', 'DISPUTE', 'PAYMENT_PROOF', 'HANDOVER_SELFIE',
                            'SELLER_ID', 'SELLER_SELFIE'));
