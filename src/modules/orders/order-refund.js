/**
 * Automatic refund of a cancelled order (whole order, or one vendor's slice of it).
 *
 *  1. `planCancelRefund(client, …)` runs INSIDE the cancel transaction: it works out what the customer paid for the
 *     cancelled part and records one `order_cancel_refunds` row per money movement (wallet / original payment method).
 *     Rows are unique per `refund_key`, so a double cancel can never plan the same refund twice.
 *  2. `processCancelRefunds(orderId)` runs AFTER the commit: wallet money is credited, gateway money is sent back
 *     through Razorpay. A failure leaves the row PENDING and `retryPendingCancelRefunds()` (worker) tries again.
 */
import { getClient, query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { razorpay, getRazorpayKeyId, getRazorpayKeySecret } from '../../config/razorpay.js'

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100
const paise = (n) => Math.round(round2(n) * 100)
const MAX_ATTEMPTS = 20
let gatewayOverride = null // tests only
export const __useGatewayForTest = (g) => { gatewayOverride = g }
const gw = () => gatewayOverride || razorpay
const gatewayReady = () => Boolean(gatewayOverride || (razorpay && getRazorpayKeyId() && getRazorpayKeySecret()))

/** What the customer paid, split into wallet money and gateway money. */
async function collected(client, order) {
  let wallet = order.wallet_debited ? round2(order.wallet_amount) : 0
  // A balance paid from the wallet after checkout is its own PAID payments row (no Razorpay id).
  const bal = await client.query(
    `SELECT COALESCE(SUM(amount),0) AS paid FROM payments
      WHERE order_id = $1 AND status IN ('PAID','REFUNDED') AND method = 'WALLET' AND metadata->>'purpose' = 'ORDER_BALANCE'`, [order.id])
  wallet = round2(wallet + Number(bal.rows[0].paid))
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(amount),0) AS paid FROM payments
      WHERE order_id = $1 AND status IN ('PAID','CAPTURED','REFUNDED') AND razorpay_payment_id IS NOT NULL`, [order.id])
  return { wallet, gateway: round2(rows[0].paid) }
}

async function alreadyPlanned(client, orderId) {
  const { rows } = await client.query(
    `SELECT kind, COALESCE(SUM(amount),0) AS amt FROM order_cancel_refunds WHERE order_id = $1 GROUP BY kind`, [orderId])
  const out = { WALLET: 0, GATEWAY: 0 }
  for (const r of rows) out[r.kind] = round2(r.amt)
  return out
}

/**
 * @param sellerOrderId  the vendor slice being cancelled, or null when the whole order is cancelled
 * @param wholeOrder     true when nothing of the order is left alive (refund everything not refunded yet)
 */
export async function planCancelRefund(client, { orderId, sellerOrderId = null, wholeOrder = false, reason = 'Order cancelled' }) {
  const { rows: [order] } = await client.query(
    `SELECT id, customer_id, wallet_amount, wallet_debited, total_payable FROM orders WHERE id = $1 FOR UPDATE`, [orderId])
  if (!order) return []
  const paid = await collected(client, order)
  if (paid.wallet + paid.gateway <= 0) return []   // COD / nothing paid online: nothing to give back
  const done = await alreadyPlanned(client, orderId)
  const left = { WALLET: round2(paid.wallet - done.WALLET), GATEWAY: round2(paid.gateway - done.GATEWAY) }

  let share = 1
  if (!wholeOrder && sellerOrderId) {
    // What the customer paid for each parcel. seller_discount is the whole coupon share the customer got; platform_discount
    // is only the part Dealkr pays the seller back (not a second customer discount), so it is not subtracted again.
    const { rows } = await client.query(
      `SELECT id, status,
              GREATEST(0, item_subtotal - seller_discount + tax_amount + shipping_charge) AS w
         FROM seller_orders WHERE order_id = $1`, [orderId])
    const total = rows.reduce((s, r) => s + Number(r.w), 0)
    const mine = rows.find((r) => r.id === sellerOrderId)
    share = total > 0 && mine ? Number(mine.w) / total : 1 / Math.max(1, rows.length)
  }
  const out = []
  for (const kind of ['GATEWAY', 'WALLET']) {
    const total = kind === 'GATEWAY' ? paid.gateway : paid.wallet
    const amount = Math.min(left[kind], wholeOrder || !sellerOrderId ? left[kind] : round2(total * share))
    if (!(amount > 0)) continue
    const key = `order-cancel:${orderId}:${sellerOrderId || 'all'}:${kind}`
    const ins = await client.query(
      `INSERT INTO order_cancel_refunds (order_id, seller_order_id, customer_id, kind, amount, reason, refund_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (refund_key) DO NOTHING RETURNING id`,
      [orderId, sellerOrderId, order.customer_id, kind, amount, String(reason).slice(0, 250), key])
    if (ins.rows[0]) out.push({ kind, amount })
  }
  return out
}

async function creditWallet(row) {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    const { rows: [r] } = await client.query(`SELECT * FROM order_cancel_refunds WHERE id = $1 FOR UPDATE`, [row.id])
    if (!r || r.status === 'DONE') { await client.query('ROLLBACK'); return }
    await client.query('INSERT INTO wallets (user_id, balance) VALUES ($1, 0) ON CONFLICT (user_id) DO NOTHING', [r.customer_id])
    const { rows: [w] } = await client.query('SELECT id FROM wallets WHERE user_id = $1 FOR UPDATE', [r.customer_id])
    const up = await client.query('UPDATE wallets SET balance = balance + $1, updated_at = NOW() WHERE id = $2 RETURNING balance', [r.amount, w.id])
    await client.query(
      `INSERT INTO wallet_transactions (wallet_id, type, amount, description, reference_id, balance_after, sub_type, order_id)
       VALUES ($1,'CREDIT',$2,$6,$3,$4,'REFUND',$5)`,
      [w.id, r.amount, r.refund_key.slice(0, 100), up.rows[0].balance, r.order_id,
        r.refund_request_id ? `Refund for your return (${r.reason || 'order'})` : 'Refund for your cancelled order'])
    await client.query(`UPDATE order_cancel_refunds SET status='DONE', reference=$2, done_at=NOW(), updated_at=NOW(), attempts=attempts+1 WHERE id=$1`, [r.id, `wallet:${r.refund_key}`])
    await client.query('COMMIT')
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e } finally { client.release() }
}

async function sendToGateway(row) {
  if (!gatewayReady()) throw new Error('Online payments are not configured')
  // An order can have several online payments (the advance, then the balance paid later): spread the refund over them.
  const { rows: pays } = await query(
    `SELECT id, razorpay_payment_id, amount, COALESCE(refund_amount,0) AS refunded FROM payments
      WHERE order_id = $1 AND status IN ('PAID','CAPTURED','REFUNDED') AND razorpay_payment_id IS NOT NULL
      ORDER BY created_at DESC`, [row.order_id])
  if (!pays.length) throw new Error('No online payment found for this order')
  let left = round2(row.amount)
  let lastRefundId = null
  for (const p of pays) {
    if (!(left > 0)) break
    // A retry after a half-finished attempt must never pay twice: look for our key on Razorpay first.
    let have = null
    try {
      have = ((await gw().payments.fetchMultipleRefund(p.razorpay_payment_id))?.items || []).find((x) => x.notes?.key === row.refund_key) || null
    } catch (e) {
      // After an earlier attempt we must know what was already sent before sending again.
      if (Number(row.attempts) > 0 || row.retried) throw e
      logger.warn({ err: e?.error || e?.message }, 'could not list existing refunds — trying to refund')
    }
    let take
    if (have) {
      take = round2(Number(have.amount) / 100)
      lastRefundId = have.id
      await query(
        `UPDATE payments SET refund_id = $2, refund_amount = GREATEST(COALESCE(refund_amount,0), $3), refund_status = 'PROCESSED',
                status = CASE WHEN GREATEST(COALESCE(refund_amount,0), $3) >= amount THEN 'REFUNDED' ELSE status END, updated_at = NOW() WHERE id = $1`,
        [p.id, have.id, take])
    } else {
      take = Math.min(round2(Number(p.amount) - Number(p.refunded)), left)
      if (!(take > 0)) continue
      const r = await gw().payments.refund(p.razorpay_payment_id, {
        amount: paise(take), speed: 'normal', notes: { key: row.refund_key, kind: row.refund_request_id ? 'RETURN' : 'ORDER_CANCEL', reason: String(row.reason || '').slice(0, 100) },
      })
      lastRefundId = r.id
      const total = round2(Number(p.refunded) + take)
      await query(
        `UPDATE payments SET refund_id = $2, refund_amount = $3, refund_status = 'PROCESSED',
                status = CASE WHEN $3 >= amount THEN 'REFUNDED' ELSE status END, updated_at = NOW() WHERE id = $1`,
        [p.id, r.id, total])
    }
    left = round2(left - take)
  }
  if (left > 0) throw new Error(`Could not refund ${left} of ${round2(row.amount)} — the online payments hold less than that`)
  await query(`UPDATE order_cancel_refunds SET status='DONE', reference=$2, done_at=NOW(), updated_at=NOW(), attempts=attempts+1 WHERE id=$1`, [row.id, lastRefundId])
}

async function processRow({ id }) {
  // One sender at a time: a request and the retry worker must never both call the gateway for the same row.
  const { rows: [row] } = await query(
    `UPDATE order_cancel_refunds x SET locked_at = NOW() FROM (SELECT id, locked_at FROM order_cancel_refunds WHERE id = $1 FOR UPDATE) old
      WHERE x.id = old.id AND x.status = 'PENDING' AND (old.locked_at IS NULL OR old.locked_at < NOW() - interval '5 minutes')
      RETURNING x.*, old.locked_at IS NOT NULL AS retried`, [id])
  if (!row) return false
  try {
    if (row.kind === 'WALLET') await creditWallet(row)
    else await sendToGateway(row)
    if (row.refund_request_id) {
      const { finishRefund } = await import('../refund-requests/return-refund.service.js')
      await finishRefund(row.refund_request_id).catch((e) => logger.error({ err: e.message, id: row.refund_request_id }, 'closing a refunded return failed'))
    } else await notifyCustomer(row).catch(() => {})
    return true
  } catch (e) {
    const msg = String(e?.error?.description || e?.message || e).slice(0, 400)
    logger.error({ id: row.id, orderId: row.order_id, err: msg }, 'Cancelled-order refund failed — will retry')
    await query(
      `UPDATE order_cancel_refunds SET attempts = attempts + 1, last_error = $2, updated_at = NOW(), locked_at = NULL,
              status = CASE WHEN attempts + 1 >= $3 THEN 'FAILED' ELSE 'PENDING' END WHERE id = $1`,
      [row.id, msg, MAX_ATTEMPTS])
    return false
  }
}

async function notifyCustomer(row) {
  const { rows: [o] } = await query(`SELECT order_number FROM orders WHERE id = $1`, [row.order_id])
  const where = row.kind === 'WALLET' ? 'was added to your Dealkr wallet' : 'is being refunded to your original payment method (3–7 working days)'
  await query(
    `INSERT INTO notifications (user_id, title, body, type, data) VALUES ($1,$2,$3,'ORDER',$4)`,
    [row.customer_id, '💰 Refund on its way', `₹${row.amount} ${where} for cancelled order ${o?.order_number || ''}.`.trim(), JSON.stringify({ orderId: row.order_id })]
  )
}

/** After the cancel committed: pay out whatever is pending for this order. Never throws. */
export async function processCancelRefunds(orderId) {
  try {
    const { rows } = await query(`SELECT * FROM order_cancel_refunds WHERE order_id = $1 AND status = 'PENDING' AND kind <> 'UPI' ORDER BY created_at`, [orderId])
    for (const row of rows) await processRow(row)
  } catch (e) { logger.error({ err: e?.message, orderId }, 'processCancelRefunds failed') }
}

/** Worker sweep: anything still PENDING after a failure (gateway down, network) is retried. */
export async function retryPendingCancelRefunds() {
  const { rows } = await query(
    `SELECT * FROM order_cancel_refunds WHERE status = 'PENDING' AND kind <> 'UPI' AND updated_at < NOW() - interval '1 minute' ORDER BY created_at LIMIT 25`)
  for (const row of rows) await processRow(row)
}
