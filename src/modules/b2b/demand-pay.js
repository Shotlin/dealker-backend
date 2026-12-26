/**
 * Demand deals (vendor to vendor), pay-first:
 *
 *   buyer accepts an offer → seller confirms (its offer is the yes; when a lead fee is due, paying it is) → buyer pays now
 *   → Dealkr holds the money → seller packs and ships → buyer checks every device → the seller is paid the agreed amount and
 *   the buyer gets back what was lowered or returned.
 *
 * An order is "held" when it has a payment (`payment_id`). Demand orders from before migration 291 have none: their buyer still
 * pays the seller directly after the check.
 *
 * @module modules/b2b/demand-pay
 */
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { pingVendors } from '../../utils/vendor-live.js'
import { lockedOrders } from './demand-lock.js'

export const UNPAID_HOURS = 48
const inr = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`

/** SQL: the seller of demand order `alias` still has to confirm by paying its lead fee. */
export const NOT_CONFIRMED = (alias = 'o') => `EXISTS (SELECT 1 FROM deal_charges dc JOIN deal_fee_settings ds ON ds.section = dc.section
   WHERE dc.deal_id = ${alias}.id AND dc.section = 'DEMAND' AND dc.lead_status = 'DUE' AND dc.cancelled_at IS NULL AND ds.enabled)`

/** The unpaid orders the buyer can pay right now, and how many still wait for their seller. */
export async function payableOnly(orders) {
  const locked = await lockedOrders(orders)
  return { orders: orders.filter((o) => !locked.has(o.id)), waiting: orders.filter((o) => locked.has(o.id)).length }
}

const payNow = (o, title) => pingVendors([o.buyer_vendor_id], {
  kind: 'b2b', push: true, title, body: `${o.order_number}: pay ${inr(o.subtotal)} for ${o.quantity} × ${o.product_name}. The seller sends it after you pay.`,
  data: { event: 'demand:pay_now', kind: 'B2B_PAY_NOW', orderId: o.id, requirementId: o.requirement_id },
})

/** The seller has confirmed (lead fee paid or waived): the buyer's 48 hours start now and it is told to pay. */
export async function sellerConfirmed(orderIds) {
  const { rows } = await query(
    `UPDATE b2b_orders o SET payable_at = NOW(), updated_at = NOW() FROM b2b_requirements r
      WHERE o.id = ANY($1::uuid[]) AND r.id = o.requirement_id AND o.direct AND o.status = 'PENDING_PAYMENT' AND o.payable_at IS NULL RETURNING o.*, r.product_name`, [orderIds])
  for (const o of rows) payNow(o, 'Seller confirmed. Pay now')
  return rows.length
}

/** Unpaid orders are chased twice: after 1 hour and after a day. The UPDATE claims the reminder, so it goes out once. */
export async function remindUnpaid() {
  const { rows } = await query(
    `UPDATE b2b_orders o SET pay_reminders = pay_reminders + 1 FROM b2b_requirements r
      WHERE r.id = o.requirement_id AND o.direct AND o.status = 'PENDING_PAYMENT' AND o.buyer_vendor_id IS NOT NULL AND NOT ${NOT_CONFIRMED('o')}
        AND ((o.pay_reminders = 0 AND o.payable_at < NOW() - INTERVAL '1 hour') OR (o.pay_reminders = 1 AND o.payable_at < NOW() - INTERVAL '24 hours'))
      RETURNING o.*, r.product_name`)
  for (const o of rows) payNow(o, 'Payment pending')
  return rows.length
}

export function startDemandPaySweep(everyMs = 5 * 60 * 1000) {
  const run = async () => {
    await remindUnpaid().catch((err) => logger.warn({ err: err.message }, 'demand payment reminders failed'))
    const { releaseStale } = await import('../listing-units/units.service.js')
    await releaseStale().catch((err) => logger.warn({ err: err.message }, 'unpaid demand orders not released'))
  }
  setTimeout(run, 60_000).unref?.()
  setInterval(run, everyMs).unref?.()
}
