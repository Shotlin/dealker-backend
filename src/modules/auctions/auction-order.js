/**
 * The order an auction winner's checkout created, and what to do when its payment never completed.
 *
 * A "dead" order is an UNPAID order that cannot be paid any more: it is CANCELLED / PAYMENT_FAILED / EXPIRED, or its
 * payment is FAILED / EXPIRED. Nothing was charged for it (no PAID / PARTIALLY_PAID, no wallet debit). The winner must be
 * able to pay again at the auction's real amount due — never through the generic shop "reorder".
 *
 * Stock: the unit is taken off sale ONCE, when the auction is scheduled (reserveStock). A dead order must not put it back
 * on sale while the auction is still awaiting payment; and if some other path did restore it (admin cancel, older app
 * versions) we take it off sale again here so the retry never leaves a sellable unit.
 *
 * @module modules/auctions/auction-order
 */

import { ShopProductsRepository } from '../shop-products/shop-products.repository.js'
import { AuctionError, logEvent } from './auction.shared.js'

const stockRepo = new ShopProductsRepository()

const up = (s) => String(s || '').toUpperCase()
const DEAD_STATUSES = ['CANCELLED', 'PAYMENT_FAILED', 'EXPIRED', 'FAILED']
const DEAD_PAYMENT = ['FAILED', 'EXPIRED']

/** `o` = { status, payment_status, wallet_debited } of the linked order, or null/undefined when the row is gone. */
export function isDeadOrder(o) {
  if (!o) return true
  if (['PAID', 'PARTIALLY_PAID'].includes(up(o.payment_status)) || o.wallet_debited === true) return false
  return DEAD_STATUSES.includes(up(o.status)) || DEAD_PAYMENT.includes(up(o.payment_status))
}

export const isPaidOrder = (o) => !!o && (['PAID', 'PARTIALLY_PAID'].includes(up(o.payment_status)) || o.wallet_debited === true) && up(o.status) !== 'CANCELLED'

export async function loadOrder(client, orderId, { lock = false } = {}) {
  if (!orderId) return null
  const { rows } = await client.query(
    `SELECT id, order_number, status, payment_status, wallet_debited, total_payable, amount_due, payment_plan, advance_amount FROM orders WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [orderId])
  return rows[0] || null
}

/** Did a cancellation already put this order's units back on sale? */
export async function stockWasRestored(client, orderId) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM stock_movements WHERE order_id = $1 AND type = 'CANCELLATION_RESTORE' LIMIT 1`, [orderId])
  return rowCount > 0
}

/**
 * Retire the auction's linked order (dead, or a pending one being replaced) and free the slot so checkout can start fresh.
 * Caller holds the auction row lock. Never touches the winner's wallet or fee credit: nothing was charged, and the new
 * order re-applies the same credit once.
 */
export async function retireOrder(client, a, { actor = {}, reason = 'Online payment not completed' } = {}) {
  const orderId = a.order_id
  if (!orderId) return { restored: false }
  const o = await loadOrder(client, orderId, { lock: true })
  if (o && isPaidOrder(o)) throw new AuctionError('ORDER_EXISTS', 'An order already exists for this auction — complete its payment', 409, { order_id: orderId })
  if (o && up(o.status) !== 'CANCELLED') {
    await client.query(
      `UPDATE orders SET status = 'CANCELLED', payment_status = CASE WHEN payment_status = 'PENDING' THEN 'FAILED' ELSE payment_status END,
              cancelled_reason = COALESCE(cancelled_reason, $2), updated_at = NOW() WHERE id = $1`, [orderId, reason])
    await client.query(`UPDATE payments SET status = 'EXPIRED', updated_at = NOW() WHERE order_id = $1 AND status = 'PENDING'`, [orderId])
  }
  if (o) {
    await client.query(
      `UPDATE seller_orders SET status = 'CANCELLED', fulfilment_status = 'CANCELLED', cancelled_at = NOW(), updated_at = NOW()
        WHERE order_id = $1 AND status NOT IN ('CANCELLED','DELIVERED','CLOSED','RETURNED')`, [orderId])
  }
  const restored = await stockWasRestored(client, orderId)
  await client.query('UPDATE auctions SET order_id = NULL, updated_at = NOW() WHERE id = $1', [a.id])
  a.order_id = null
  if (restored && a.stock_reserved) {
    // the unit went back on sale while the auction still holds it: take it off again (once)
    try {
      await stockRepo.applyStockChange(client, {
        shopProductId: a.shop_product_id, delta: -Number(a.quantity || 1), type: 'ORDER_DEDUCTION', source: 'API',
        reason: `Re-reserved for auction ${a.auction_number} payment retry`, metadata: { auction_id: a.id, retired_order_id: orderId },
      })
    } catch (err) {
      throw new AuctionError('OUT_OF_STOCK', 'This item is no longer available', 409, { cause: err.message })
    }
  }
  await logEvent(client, a.id, 'CHECKOUT_RETRY', actor, { order_id: orderId, stock_re_reserved: restored && !!a.stock_reserved })
  return { restored }
}
