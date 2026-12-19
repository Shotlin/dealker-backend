/**
 * Sell-request notifications — customer + vendor, in-app + push + socket.
 *
 * Fire-and-forget: a notification failure must never fail or roll back the state change that
 * triggered it, so every export swallows its own errors. Call these AFTER the transaction commits.
 * Vendor-facing pushes go to the vendor app only; customer pushes to the customer app.
 * Vendors never receive customer contact details here — only the device and request code.
 *
 * @module modules/sell-requests/sell-requests.notify
 */

import { lockedCharge } from '../deal-fees/deal-fees.service.js'
import { redactContacts } from '../../utils/contact-redact.js'
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { nearbyVendorIds } from './sell-radius.js'

let svc = null
async function notifications() {
  if (svc) return svc
  const { NotificationsService } = await import('../notifications/notifications.service.js')
  const { NotificationsRepository } = await import('../notifications/notifications.repository.js')
  svc = new NotificationsService(new NotificationsRepository(), null)
  return svc
}

async function emit(userId, event, payload) {
  try {
    const { getSocketEmitter } = await import('../../plugins/socket-emitter.js')
    getSocketEmitter()?.to(`user:${userId}`).emit(event, payload)
  } catch (err) {
    logger.debug({ err: err.message }, 'sell-request realtime emit unavailable')
  }
}

async function send(userIds, app, { title, body, data }) {
  if (!userIds.length) return
  const n = await notifications()
  await Promise.allSettled(userIds.map(async (id) => {
    await n.sendNotification(id, { title, body, type: 'SELL_REQUEST', data, app })
    await emit(id, data.event, { title, body, ...data })
  }))
}

/** Active vendor-user ids for the given vendors. */
async function vendorUserIds(vendorIds) {
  if (!vendorIds.length) return []
  const { rows } = await query(
    `SELECT DISTINCT user_id FROM vendor_users WHERE vendor_id = ANY($1::uuid[]) AND is_active AND deleted_at IS NULL`,
    [vendorIds]
  )
  return rows.map((r) => r.user_id)
}

/** Exchange requests say "exchange"/"trade-in" where sell requests say "request". */
const forType = (r, m) => {
  if (r.type !== 'EXCHANGE') return m
  const fix = (t) => t.replace('Request', 'Exchange').replace('request', 'exchange').replace('New device to quote', 'New trade-in to quote')
    .replace('A buyer has been found', 'Trade-in value confirmed')
  return { ...m, title: fix(m.title), body: fix(m.body) }
}

/** Store drop-off paid directly at the store (same rule as sell-journey isStoreDeal; kept here to avoid an import cycle). */
const storeDeal = (r) => ['DROP_OFF', 'PICKUP'].includes(r.fulfilment) && ['NONE', 'PENDING'].includes(r.vendor_payment_status) && !r.payout_method
const rupees = (n) => `₹${Number(n).toLocaleString('en-IN')}`
const MAX_BROADCAST_VENDORS = 500

/** Per-event copy. `c` = customer message, `v` = message to the vendor(s) named in `to`. */
const COPY = {
  SUBMITTED: { v: (r) => ({ to: 'ALL_ACTIVE', title: 'New device to quote', body: `${r.model_name} ${r.variant} (${r.condition.toLowerCase()}) — est. ${rupees(r.quote)}. Place your offer.` }) },
  VENDOR_ASSIGNED: {
    c: (r) => ({ title: 'A buyer has been found', body: `Your ${r.model_name} request ${r.code} has a buyer at ${rupees(r.final_price)}. We'll confirm shortly.` }),
    v: (r) => ({ to: 'ASSIGNED', title: 'Your offer was selected', body: `${r.code} · ${r.model_name} at ${rupees(r.final_price)}.` }),
  },
  OFFER_RECEIVED: { c: (r, x) => ({ title: 'You got an offer!', body: `A buyer offered ${rupees(x.amount)} for your ${r.model_name}. Open Dealkr to look at it and choose.` }) },
  OFFER_DECLINED: { v: (r) => ({ to: 'OFFERED', title: 'Offer not selected', body: `${r.code} · ${r.model_name} went to another vendor.` }) },
  APPROVED: {
    c: (r) => ({ title: 'Request approved', body: `${r.code} for your ${r.model_name} is approved at ${rupees(r.final_price ?? r.quote)}.` }),
    v: (r) => ({ to: 'ASSIGNED', title: 'Request approved', body: `${r.code} · ${r.model_name} is approved — proceed with collection.` }),
  },
  REJECTED: {
    c: (r, x) => ({ title: 'Request rejected', body: `${r.code} could not be accepted${x.reason ? `: ${x.reason}` : '.'}` }),
    v: (r) => ({ to: 'OFFERED', title: 'Request closed', body: `${r.code} · ${r.model_name} was rejected.` }),
  },
  OFFER_ACCEPTED: { v: (r) => ({ to: 'ASSIGNED', title: 'Your offer was accepted', body: `${r.code} · ${r.model_name} at ${rupees(r.final_price)}. Wait for the seller to choose how to hand over the phone.` }) },
  MESSAGE_FROM_VENDOR: { c: (r, x) => ({ title: `New message about your ${r.model_name}`, body: String(x.preview || '').slice(0, 90) }) },
  MESSAGE_FROM_CUSTOMER: { v: (r, x) => ({ to: 'THREAD', title: `Seller replied · ${r.code}`, body: String(x.preview || '').slice(0, 90) }) },
  OFFERS_REFRESHED: { v: (r) => ({ to: 'ALL_ACTIVE', title: 'Offers reopened', body: `${r.model_name} ${r.variant} — place or update your offer.` }) },
  FULFILMENT_BOOKED: { v: (r) => ({ to: 'ASSIGNED', title: { DROP_OFF: 'Customer will drop the phone off', IN_STORE: 'Customer will visit your store', MEET_UP: 'Meet the customer in person' }[r.fulfilment] || 'Pickup requested', body: `${r.code} · ${r.model_name}${r.pickup_date ? ` on ${new Date(r.pickup_date).toLocaleDateString('en-IN')}` : ''}.` }) },
  VENDOR_FUNDED: { c: (r) => ({ title: 'Buyer has paid', body: `${r.code}: the buyer's payment of ${rupees(r.final_price)} is secured. Your pickup will be arranged next.` }) },
  PICKUP_SCHEDULED: { c: (r) => ({ title: 'Pickup scheduled', body: `${r.code}: the pickup for your ${r.model_name} is arranged. Keep the phone ready.` }) },
  PICKED_UP: { c: (r) => ({ title: 'Phone picked up', body: `${r.code}: your ${r.model_name} has been picked up.` }) },
  IN_TRANSIT: { c: (r) => ({ title: 'On its way to the buyer', body: `${r.code}: your ${r.model_name} is in transit.` }) },
  STORE_CLOSED: { c: (r) => ({ title: 'Delivery to the buyer will be retried', body: `${r.code}: the buyer's store was closed. The delivery partner will try again; you do not need to do anything.` }) },
  DEAL_COMPLETED: { c: (r) => ({ title: `${rupees(r.payout_amount)} received`, body: `${r.code}: the buyer paid ${r.deal_method === 'UPI' ? 'by UPI' : 'in cash'} for your ${r.model_name}. Open Dealkr to see the payment proof and photo.` }) },
  RECEIVED: { c: (r) => ({ title: 'Phone received', body: `${r.code}: the buyer has your ${r.model_name} and will inspect it now.` }) },
  PRICE_REVISED: { c: (r) => ({ title: 'Price changed after inspection', body: `${r.code}: please review the new price in the app.` }) },
  FINAL_PRICE_APPROVED: {
    c: (r) => ({ title: 'Final price approved', body: storeDeal(r)
      ? `${r.code}: the buyer will pay you ${rupees(r.payout_amount ?? r.final_price)} ${r.fulfilment === 'PICKUP' ? 'directly by UPI' : 'at the store, by UPI or cash'}.${r.deal_upi ? '' : ' Add your UPI ID in the app to be paid by UPI.'}`
      : `${r.code}: ${rupees(r.payout_amount ?? r.final_price)} is ready. Choose how you want to be paid.` }),
    v: (r) => (storeDeal(r) ? { to: 'ASSIGNED', title: 'Final price agreed', body: `${r.code} · pay the seller ${rupees(r.payout_amount ?? r.final_price)} ${r.fulfilment === 'PICKUP' ? 'by UPI and enter the UPI reference in the app.' : 'by UPI or cash, then take the selfie.'}` } : null),
  },
  DEAL_UPI_ADDED: { v: (r) => ({ to: 'ASSIGNED', title: 'Seller added their UPI ID', body: `${r.code} · ${r.model_name}: pay ${rupees(r.final_price)} to ${r.deal_upi}.` }) },
  SELLER_ID_SUBMITTED: { v: (r) => ({ to: 'ASSIGNED', title: 'Seller submitted ID', body: `${r.code} · ${r.model_name}: the seller added their ID, selfie and phone bill. Open the sale to check them before you pay.` }) },
  PAYOUT_PROCESSING: { c: (r) => ({ title: 'Payment is on its way', body: `${r.code}: we are sending ${rupees(r.payout_amount)} to ${r.payout_display || 'your account'}.` }) },
  PAYOUT_PAID: { c: (r) => ({ title: `${rupees(r.payout_amount)} sent`, body: `${r.code}: payment sent to ${r.payout_display || 'you'}. Thank you for selling with Dealkr.` }) },
  PAYOUT_FAILED: { c: (r) => ({ title: 'Payment could not be sent', body: `${r.code}: please check your payment details and choose again.` }) },
  INFO_REQUESTED: { c: (r, x) => ({ title: 'More details needed', body: `${r.code}: ${x.message}` }) },
  QC_PASSED: { c: (r, x) => ({ title: 'Your device passed inspection', body: `${r.code}: final value ${x.finalValuation != null ? rupees(x.finalValuation) : rupees(r.quote)}. Open the app to accept or decline.` }) },
  QC_RECHECK: { c: (r, x) => ({ title: 'We need another look', body: `${r.code}: ${x.message || 'a recheck of your device is needed.'}` }) },
  QC_FAILED: { c: (r, x) => ({ title: 'Inspection could not be passed', body: `${r.code}: ${x.message || 'the device did not meet requirements.'}` }) },
  ORDER_LINKED: { c: (r) => ({ title: 'Trade-in linked to your order', body: `Your ${r.model_name} trade-in ${r.code} is linked to your new order.` }) },
  COMPLETED: {
    c: (r) => ({ title: 'Request completed', body: `${r.code} for your ${r.model_name} is complete. Thank you!` }),
    v: (r) => ({ to: 'ASSIGNED', title: 'Request completed', body: `${r.code} · ${r.model_name} is complete.` }),
  },
  CANCELLED: {
    c: (r) => ({ title: 'Request cancelled', body: `${r.code} for your ${r.model_name} was cancelled.` }),
    v: (r) => ({ to: 'OFFERED', title: 'Request cancelled', body: `${r.code} · ${r.model_name} was cancelled.` }),
  },
}

/**
 * @param {string} kind     key of COPY
 * @param {string} requestId
 * @param {object} [extra]  { reason, message, skipCustomer, declinedVendorIds }
 */
export function notifySellEvent(kind, requestId, extra = {}) {
  if (process.env.SELL_DEMO_SEED) return // the demo seed must not push to real devices
  setImmediate(async () => {
    try {
      const copy = COPY[kind]
      if (!copy) return
      const { rows } = await query('SELECT * FROM sell_requests WHERE id = $1', [requestId])
      const r = rows[0]
      if (!r) return
      const data = { event: `${r.kind === 'EXCHANGE' ? 'exchange_request' : 'sell_request'}:${kind.toLowerCase()}`, kind: r.kind, requestId: r.id, code: r.code, status: r.status }
      // A trade-in bought with an order: the vendor opens that order (there is no sell-lead page for it).
      if (r.kind === 'EXCHANGE') {
        const ox = await query('SELECT seller_order_id FROM order_exchanges WHERE sell_request_id = $1 AND seller_order_id IS NOT NULL ORDER BY created_at DESC LIMIT 1', [r.id])
        if (ox.rows[0]) data.orderId = ox.rows[0].seller_order_id
      }
      // Where tapping the notification should land: the buyer's chat for messages, the offers list for offers.
      if (r.kind === 'SELL') {
        if (kind === 'MESSAGE_FROM_VENDOR' && extra.vendorId) { data.vendorId = extra.vendorId; data.deepLink = `/sell/${r.id}/chat/${extra.vendorId}` }
        else if (kind === 'OFFER_RECEIVED') { if (extra.vendorId) data.vendorId = extra.vendorId; data.deepLink = `/sell/${r.id}/offers` }
        else if (kind === 'MESSAGE_FROM_CUSTOMER') data.vendorId = extra.vendorId
      }

      if (copy.c && r.user_id && !extra.skipCustomer) {
        await send([r.user_id], 'customer', { ...forType(r, copy.c(r, extra)), data })
      }
      const v = copy.v ? copy.v(r, extra) : null
      if (v) {
        let vendorIds = []
        if (v.to === 'ASSIGNED') vendorIds = r.assigned_vendor_id ? [r.assigned_vendor_id] : []
        else if (v.to === 'OFFERED') {
          const { rows: o } = await query(
            `SELECT vendor_id FROM sell_request_offers WHERE request_id = $1 AND status <> 'WITHDRAWN'`, [requestId])
          vendorIds = o.map((x) => x.vendor_id).filter((id) => id !== r.assigned_vendor_id || kind !== 'OFFER_DECLINED')
          if (kind === 'OFFER_DECLINED') vendorIds = extra.declinedVendorIds || []
        } else if (v.to === 'THREAD') {
          vendorIds = extra.vendorId ? [extra.vendorId] : []
        } else if (v.to === 'ALL_ACTIVE') {
          // Only vendors with a live shop inside the sell radius (same rule as the vendor's request list).
          vendorIds = await nearbyVendorIds(requestId, MAX_BROADCAST_VENDORS)
        }
        let vm = forType(r, v)
        // Before the lead fee is paid, a push must not carry anything the seller typed or how to reach them.
        if (r.kind === 'SELL' && vendorIds.length === 1) {
          const charge = await lockedCharge(r.id, vendorIds[0])
          if (charge && kind === 'MESSAGE_FROM_CUSTOMER') vm = { ...vm, body: redactContacts(vm.body) }
          else if (charge) vm = { title: 'Your offer was selected', body: `${r.code} · ${r.model_name} at ${rupees(r.final_price)}. Pay the ${rupees(charge.lead_fee)} lead fee to see the seller.` }
        }
        await send(await vendorUserIds(vendorIds), 'vendor', { title: vm.title, body: vm.body, data })
      }
    } catch (err) {
      logger.warn({ err: err.message, kind, requestId }, 'sell-request notification failed (non-critical)')
    }
  })
}
