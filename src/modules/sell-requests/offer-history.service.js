/**
 * Offer history for sell requests: every price a buyer sent, in order, with who sent it, when, and its outcome.
 *
 *  - OFFER          a vendor's offer on the listing (each update is its own row; the older one becomes REPLACED)
 *  - REVISED_PRICE  a lower price proposed after the phone was checked (door QC / shop inspection)
 *
 * Writers run inside the caller's transaction (they get its client). `sell_request_offers` stays the source of truth
 * for the current offer; this table only records what happened.
 *
 * @module modules/sell-requests/offer-history.service
 */
import { query } from '../../config/database.js'

const num = (v) => (v == null ? null : Number(v))
const iso = (d) => (d ? new Date(d).toISOString() : null)

/** A vendor sent (or changed) its offer. */
export async function recordOffer(client, { requestId, vendorId, offerId, amount, note, actor }) {
  await client.query(
    `UPDATE sell_offer_history SET status = 'REPLACED', decided_at = NOW()
      WHERE request_id = $1 AND vendor_id = $2 AND kind = 'OFFER' AND status = 'SENT'`, [requestId, vendorId])
  await client.query(
    `INSERT INTO sell_offer_history (request_id, vendor_id, offer_id, kind, amount, note, sent_by_role, sent_by)
     VALUES ($1,$2,$3,'OFFER',$4,$5,$6,$7)`,
    [requestId, vendorId, offerId, amount, note || null, actor?.kind || 'VENDOR', actor?.userId || null])
}

/** The vendor took its open offer back. */
export async function withdrawOffer(client, requestId, vendorId) {
  await client.query(
    `UPDATE sell_offer_history SET status = 'WITHDRAWN', decided_at = NOW()
      WHERE request_id = $1 AND vendor_id = $2 AND kind = 'OFFER' AND status = 'SENT'`, [requestId, vendorId])
}

/** The seller picked one vendor: its latest offer is ACCEPTED, everyone else's open offer is REJECTED. */
export async function acceptOffer(client, requestId, vendorId) {
  await client.query(
    `UPDATE sell_offer_history SET status = CASE WHEN vendor_id = $2 THEN 'ACCEPTED' ELSE 'REJECTED' END, decided_at = NOW()
      WHERE request_id = $1 AND kind = 'OFFER' AND status = 'SENT'`, [requestId, vendorId])
}

/** A lower price after the check. Any earlier open revision is replaced by this one. */
export async function recordRevisedPrice(client, { requestId, vendorId, amount, actor }) {
  await client.query(
    `UPDATE sell_offer_history SET status = 'REPLACED', decided_at = NOW() WHERE request_id = $1 AND kind = 'REVISED_PRICE' AND status = 'SENT'`, [requestId])
  await client.query(
    `INSERT INTO sell_offer_history (request_id, vendor_id, kind, amount, sent_by_role, sent_by) VALUES ($1,$2,'REVISED_PRICE',$3,$4,$5)`,
    [requestId, vendorId, amount, actor?.kind || 'SYSTEM', actor?.userId || null])
}

/** The seller accepted / rejected the open revised price, or the check was redone (WITHDRAWN). */
export async function decideRevisedPrice(client, requestId, status) {
  await client.query(
    `UPDATE sell_offer_history SET status = $2, decided_at = NOW() WHERE request_id = $1 AND kind = 'REVISED_PRICE' AND status = 'SENT'`, [requestId, status])
}

/**
 * The history, oldest first. A vendor sees only its own rows; `viewerVendorId` turns "sent by" into YOU / DEALKR / SELLER.
 * Each row gets `position` (1 = first offer) so the apps can say "First offer", "Second offer", ….
 */
export async function listHistory(requestId, { vendorId = null } = {}) {
  const params = [requestId]
  let where = 'h.request_id = $1'
  if (vendorId) { params.push(vendorId); where += ` AND h.vendor_id = $2` }
  const { rows } = await query(
    `SELECT h.*, v.name AS vendor_name FROM sell_offer_history h LEFT JOIN vendors v ON v.id = h.vendor_id
      WHERE ${where} ORDER BY h.created_at, h.id`, params)
  return rows.map((h, i) => ({
    id: String(h.id),
    position: i + 1,
    kind: h.kind,
    amount: num(h.amount),
    note: h.note || null,
    status: h.status,
    sentByRole: h.sent_by_role,
    // Who the app should name: the vendor itself, Dealkr staff, or the system.
    sentBy: h.sent_by_role === 'VENDOR' ? (vendorId ? 'YOU' : 'VENDOR') : h.sent_by_role === 'ADMIN' ? 'DEALKR' : 'SYSTEM',
    vendorName: vendorId ? undefined : h.vendor_name || null,
    at: iso(h.created_at),
    decidedAt: iso(h.decided_at),
  }))
}
