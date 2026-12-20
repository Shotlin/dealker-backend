/**
 * Refunds for orders whose balance was paid in the app (a second PAID row in `payments`, purpose ORDER_BALANCE).
 * "The checkout payment" lookups skip those rows (BALANCE_FILTER) so every existing flow still sees the original
 * payment; the helpers here add the balance on top where money moves.
 */
import { query } from '../../config/database.js'

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100

/** SQL fragment: keep only the checkout payment rows (not in-app balance payments). Alias-free column form. */
export const BALANCE_FILTER = `COALESCE(metadata->>'purpose','') <> 'ORDER_BALANCE'`

/** PAID in-app balance payments of an order that still hold money (Razorpay or wallet). */
export async function balancePayments(orderId) {
  let rows
  try {
    ({ rows } = await query(
      `SELECT id, amount, method, razorpay_payment_id, COALESCE(refund_amount,0) AS refunded FROM payments
        WHERE order_id = $1 AND status = 'PAID' AND metadata->>'purpose' = 'ORDER_BALANCE' ORDER BY created_at DESC`, [orderId]))
  } catch (e) {
    if (e?.code === '22P02') return [] // not a real order id: it has no payments
    throw e
  }
  return rows.map((r) => ({ ...r, amount: Number(r.amount), refunded: Number(r.refunded), capacity: round2(Number(r.amount) - Number(r.refunded)) }))
}

export async function balanceTotal(orderId) {
  return round2((await balancePayments(orderId)).reduce((s, r) => s + r.capacity, 0))
}

/**
 * Pays back `amount` that the customer paid in the app as the balance: Razorpay-paid balance goes back through the gateway
 * (`refundGateway(paymentId, amount) → {success, message, refundId}`), wallet-paid balance goes to the wallet
 * (`creditWallet(amount)`). Returns what was sent each way. Throws the gateway message on failure.
 */
export async function refundBalance(orderId, amount, { refundGateway, creditWallet }) {
  let left = round2(amount); let gateway = 0; let wallet = 0
  for (const b of await balancePayments(orderId)) {
    if (!(left > 0)) break
    const t = Math.min(b.capacity, left)
    if (!(t > 0)) continue
    if (b.razorpay_payment_id) {
      const r = await refundGateway(b.id, t)
      if (!r?.success) throw Object.assign(new Error(r?.message || 'Refund of the balance payment failed'), { statusCode: 400 })
      gateway = round2(gateway + t)
    } else {
      await creditWallet(t)
      wallet = round2(wallet + t)
      await query(`UPDATE payments SET refund_amount = COALESCE(refund_amount,0) + $2, refund_status = 'PROCESSED',
                   status = CASE WHEN COALESCE(refund_amount,0) + $2 >= amount THEN 'REFUNDED' ELSE status END, updated_at = NOW() WHERE id = $1`, [b.id, t])
    }
    left = round2(left - t)
  }
  return { gateway, wallet, left }
}
