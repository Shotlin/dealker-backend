/**
 * Demand deals (vendor to vendor): until the seller pays the lead fee, neither side gets the other's contact
 * details and the order cannot move. Everything here is a no-op while the Demand fee switch is off.
 *
 * @module modules/b2b/demand-lock
 */
import { query } from '../../config/database.js'
import { redactContacts } from '../../utils/contact-redact.js'
import { leadViews, lockMessage, lockedCharge, sectionOn } from '../deal-fees/deal-fees.service.js'

export const demandFeesOn = () => sectionOn('DEMAND')

export const HIDDEN_BUYER = 'Buyer (hidden)'

/** Contact details typed into what a buyer or seller wrote. */
export const cleanRequirement = (r) => ({ ...r, title: redactContacts(r.title), product_name: redactContacts(r.product_name), description: redactContacts(r.description), cancel_reason: redactContacts(r.cancel_reason) })
export const cleanOrderText = (o) => ({ ...o, pickup_note: redactContacts(o.pickup_note), receipt_note: redactContacts(o.receipt_note), cancel_reason: redactContacts(o.cancel_reason), dispute_reason: redactContacts(o.dispute_reason) })

/** Requirements on which this seller has already settled a lead fee, so it may know who the buyer is. */
export async function unlockedRequirements(vendorId, requirementIds) {
  if (!vendorId || !requirementIds.length) return new Set()
  const { rows } = await query(
    `SELECT DISTINCT o.requirement_id FROM b2b_orders o JOIN deal_charges c ON c.deal_id = o.id AND c.vendor_id = o.seller_vendor_id
      WHERE o.seller_vendor_id = $1 AND o.requirement_id = ANY($2::uuid[]) AND c.section = 'DEMAND' AND c.lead_status <> 'DUE'`,
    [vendorId, requirementIds])
  return new Set(rows.map((x) => x.requirement_id))
}

/** A requirement as another vendor may see it: no buyer name until that vendor has paid for a deal on it. */
export async function maskRequirements(vendorId, rows) {
  if (!rows.length || !(await demandFeesOn())) return rows
  const theirs = rows.filter((r) => r.buyer_vendor_id && r.buyer_vendor_id !== vendorId)
  const known = await unlockedRequirements(vendorId, theirs.map((r) => r.id))
  return rows.map((r) => {
    if (!r.buyer_vendor_id || r.buyer_vendor_id === vendorId || known.has(r.id)) return r
    return { ...cleanRequirement(r), buyer_name: HIDDEN_BUYER }
  })
}

/** The open charge that locks this order (the charge is always the seller's), or null. */
export const orderLock = (order) => (order.direct ? lockedCharge(order.id, order.seller_vendor_id) : Promise.resolve(null))

/** For a list: which of these orders are still locked. */
export async function lockedOrders(orders) {
  const ids = orders.filter((o) => o.direct).map((o) => o.id)
  if (!ids.length) return new Set()
  const { rows } = await query(
    `SELECT c.deal_id FROM deal_charges c JOIN deal_fee_settings s ON s.section = c.section
      WHERE c.section = 'DEMAND' AND c.deal_id = ANY($1::uuid[]) AND c.lead_status = 'DUE' AND c.cancelled_at IS NULL AND s.enabled`, [ids])
  return new Set(rows.map((x) => x.deal_id))
}

/** What the seller's app needs to show the Pay button. */
export const orderLeadFee = async (order) => (order.direct ? (await leadViews([order.id], order.seller_vendor_id)).get(order.id) ?? null : null)

/** Route guard: no order step for either side while the lead fee is unpaid. Cancelling and reading stay open. */
export async function demandLeadGate(request, reply) {
  const url = request.routeOptions.url
  if (request.method === 'GET' || !/\/orders\/:id\//.test(url) || url.endsWith('/cancel')) return
  const id = request.params?.id
  const { rows } = await query('SELECT id, direct, buyer_vendor_id, seller_vendor_id FROM b2b_orders WHERE id = $1', [id])
  const o = rows[0]
  if (!o || ![o.buyer_vendor_id, o.seller_vendor_id].includes(request.vendorId)) return // the handler answers "not found"
  const charge = await orderLock(o)
  if (!charge) return
  const seller = o.seller_vendor_id === request.vendorId
  return reply.code(409).send({
    success: false, code: 'LEAD_FEE_REQUIRED',
    message: seller ? lockMessage(charge.lead_fee) : 'Waiting for the seller to pay the Dealkr lead fee. You can continue after that.',
    ...(seller ? { chargeId: charge.id, fee: Number(charge.lead_fee) } : {}),
  })
}
