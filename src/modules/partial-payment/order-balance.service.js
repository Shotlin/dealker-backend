/**
 * Retail (B2C) — the customer pays the REMAINING BALANCE of a partial-payment order inside the app
 * (Razorpay or the Dealkr wallet) instead of cash on delivery.
 *
 * A part-paid order is `payment_plan = 'PARTIAL'`, `payment_status = 'PARTIALLY_PAID'`, `amount_due > 0`.
 * Paying the balance records one extra PAID row in `payments` (purpose ORDER_BALANCE) and turns the order PAID with
 * nothing due, so settlement, refunds, invoices and the courier booking all see an ordinary prepaid order.
 *
 * The pending Razorpay checkout lives in `balance_razorpay_orders` — NOT in `payments` — because the payment-expiry
 * worker, `payment.failed` webhook and `completeVerifiedPayment` all treat a pending `payments` row as an order that is
 * awaiting its first payment (they would cancel or fail a perfectly good order).
 *
 * @module modules/partial-payment/order-balance
 */
import crypto from 'node:crypto'
import { getClient, query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { razorpay, getRazorpayKeyId, getRazorpayKeySecret } from '../../config/razorpay.js'
import { WalletRepository } from '../wallet/wallet.repository.js'
import { pingVendors } from '../../utils/vendor-live.js'

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100
const paise = (n) => Math.round(round2(n) * 100)
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
const err = (statusCode, message, code, extra = {}) => Object.assign(new Error(message), { statusCode, code, ...extra })
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b))
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}
const onlineReady = () => Boolean(razorpay && getRazorpayKeyId() && getRazorpayKeySecret())
const CLOSED = ['CANCELLED', 'REFUNDED', 'RETURNED']
const COURIER_DONE = ['DELIVERED', 'CANCELLED', 'FAILED', 'RTO']
const walletRepo = new WalletRepository()

async function loadOrder(db, orderId, userId, { lock = false } = {}) {
  const o = (await db.query(`SELECT * FROM orders WHERE id = $1 AND customer_id = $2 ${lock ? 'FOR UPDATE' : ''}`, [orderId, userId])).rows[0]
  if (!o) throw err(404, 'Order not found', 'ORDER_NOT_FOUND')
  return o
}

/** The balance is payable now: a part-paid order with something due and not closed. */
function assertPayable(o) {
  if (CLOSED.includes(o.status)) throw err(409, 'This order is closed, so there is no balance to pay.', 'BALANCE_NOT_PAYABLE')
  if (o.payment_plan !== 'PARTIAL' || o.payment_status !== 'PARTIALLY_PAID' || !(Number(o.amount_due) > 0)) {
    throw err(409, 'There is no balance left to pay on this order.', 'NOTHING_DUE')
  }
}

/**
 * A courier that is already booked with a collect-on-delivery amount cannot be told a new figure safely — refuse.
 * Before booking, or once delivered / cancelled, the balance can be paid.
 */
async function assertCourierNotCollecting(db, orderId) {
  const { rows } = await db.query(
    `SELECT COALESCE(SUM(c), 0) AS cod FROM (
       SELECT sh.cod_amount AS c FROM shipments sh JOIN seller_orders so ON so.id = sh.seller_order_id
        WHERE so.order_id = $1 AND sh.cod_amount > 0 AND sh.status <> ALL($2::text[])
       UNION ALL
       SELECT cb.cod_amount FROM courier_bookings cb JOIN seller_orders so ON so.id = cb.order_id
        WHERE cb.order_kind = 'seller' AND cb.leg = 'FORWARD' AND so.order_id = $1 AND cb.cod_amount > 0 AND cb.status <> ALL($2::text[])
     ) x`, [orderId, COURIER_DONE])
  const cod = round2(rows[0].cod)
  if (cod > 0) throw err(409, `The courier will collect ${inr(cod)} on delivery for this order.`, 'COURIER_COLLECTS', { courierCollects: cod })
}

/** Marks the order PAID and records the payment. Caller holds the order row lock and has run the checks. */
async function applyPaid(client, o, { method, razorpayOrderId = null, razorpayPaymentId = null, rzpMethod = null }) {
  const amount = round2(o.amount_due)
  await client.query(
    `INSERT INTO payments (order_id, user_id, razorpay_order_id, razorpay_payment_id, amount, currency, status, method, metadata)
     VALUES ($1,$2,$3,$4,$5,'INR','PAID',$6,$7::jsonb)`,
    [o.id, o.customer_id, razorpayOrderId, razorpayPaymentId, amount, method === 'WALLET' ? 'WALLET' : (rzpMethod || 'razorpay'),
      JSON.stringify({ purpose: 'ORDER_BALANCE', via: method })])
  await client.query(
    `UPDATE orders SET payment_status = 'PAID', amount_paid = amount_paid + $2, amount_due = 0,
            balance_paid_at = NOW(), balance_paid_method = $3, balance_payment_ref = $4 WHERE id = $1`,
    [o.id, amount, method, razorpayPaymentId || `wallet:${o.id}`])
  return amount
}

/** After commit: tell the sellers the balance is in (best effort). */
async function afterPaid(o, amount) {
  try {
    const { rows } = await query(`SELECT DISTINCT vendor_id FROM seller_orders WHERE order_id = $1 AND vendor_id IS NOT NULL AND status <> 'CANCELLED'`, [o.id])
    pingVendors(rows.map((r) => r.vendor_id), {
      kind: 'order', title: 'Customer paid the balance', push: true,
      body: `Order ${o.order_number}: the customer paid the balance of ${inr(amount)} in the app. Nothing to collect on delivery.`,
      data: { orderId: o.id },
    })
  } catch (e) { logger.debug({ err: e.message }, 'balance paid ping failed (non-critical)') }
}

const result = (orderId, amount) => ({ orderId, balancePaid: true, amount })

export const orderBalance = {
  /** Pay the balance from the customer's Dealkr wallet. A second call finds nothing due. */
  async payWithWallet(userId, orderId) {
    const client = await getClient()
    let o; let amount
    try {
      await client.query('BEGIN')
      o = await loadOrder(client, orderId, userId, { lock: true })
      assertPayable(o)
      await assertCourierNotCollecting(client, orderId)
      amount = round2(o.amount_due)
      const wallet = await walletRepo.getForUpdate(client, userId)
      const have = Number(wallet?.balance || 0)
      if (!wallet || have < amount) {
        throw err(402, `Not enough wallet balance — you need ${inr(amount)} and have ${inr(have)}.`, 'INSUFFICIENT_WALLET',
          { required: amount, balance: round2(have), shortfall: round2(amount - have) })
      }
      await walletRepo.debit(client, wallet.id, amount, `Balance for order ${o.order_number}`, orderId, { orderId, subType: 'ORDER' })
      await applyPaid(client, o, { method: 'WALLET' })
      await client.query('COMMIT')
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
    await afterPaid(o, amount)
    return result(orderId, amount)
  },

  /** Start (or resume) a Razorpay Checkout for the balance. `amount` is in rupees. */
  async razorpayOrder(userId, orderId) {
    if (!onlineReady()) throw err(503, 'Online payments are not available right now', 'PAYMENTS_UNAVAILABLE')
    const o = await loadOrder({ query }, orderId, userId)
    assertPayable(o)
    await assertCourierNotCollecting({ query }, orderId)
    const amount = round2(o.amount_due)
    let row = (await query(
      `SELECT * FROM balance_razorpay_orders WHERE kind='B2C' AND order_id=$1 AND status='CREATED' AND amount=$2 ORDER BY created_at DESC LIMIT 1`, [orderId, amount])).rows[0]
    if (!row) {
      let rzp
      try {
        rzp = await razorpay.orders.create({
          amount: paise(amount), currency: 'INR', receipt: `bal-${o.order_number}`.slice(0, 40),
          notes: { purpose: 'ORDER_BALANCE', orderId, userId, order_number: o.order_number },
        })
      } catch (e) {
        logger.error({ err: e?.error || e?.message, orderId }, 'Order balance Razorpay order creation failed')
        throw err(502, 'Could not start the payment. Please try again.', 'PAYMENTS_UNAVAILABLE')
      }
      row = (await query(
        `INSERT INTO balance_razorpay_orders (kind, order_id, payer_id, razorpay_order_id, amount) VALUES ('B2C',$1,$2,$3,$4) RETURNING *`,
        [orderId, userId, rzp.id, amount])).rows[0]
    }
    return { keyId: getRazorpayKeyId(), razorpayOrderId: row.razorpay_order_id, amount, amountPaise: paise(amount), currency: 'INR', orderNumber: o.order_number }
  },

  /** The app's Checkout callback: signature first, then Razorpay itself, then the order. */
  async razorpayVerify(userId, orderId, input = {}) {
    const rzpOrderId = String(input.razorpayOrderId || '').slice(0, 64); const paymentId = String(input.razorpayPaymentId || '').slice(0, 64)
    const signature = String(input.razorpaySignature || '').slice(0, 128)
    if (!rzpOrderId || !paymentId || !signature) throw err(422, 'Payment details are incomplete', 'VALIDATION_ERROR')
    const row = (await query(`SELECT * FROM balance_razorpay_orders WHERE razorpay_order_id=$1 AND kind='B2C'`, [rzpOrderId])).rows[0]
    if (!row || row.order_id !== orderId || row.payer_id !== userId) throw err(404, 'Payment not found', 'NOT_FOUND')
    const expected = crypto.createHmac('sha256', getRazorpayKeySecret()).update(`${rzpOrderId}|${paymentId}`).digest('hex')
    if (!safeEqual(expected, signature)) {
      logger.warn({ rzpOrderId }, 'Order balance Razorpay: signature mismatch')
      throw err(400, 'We could not verify this payment. If money was deducted it will be refunded automatically.', 'PAYMENT_VERIFICATION_FAILED')
    }
    await this.settleRazorpay(rzpOrderId, paymentId, 'APP_VERIFY')
    return result(orderId, Number(row.amount))
  },

  /** Recovery when the app never got the callback: ask Razorpay whether the balance was paid. */
  async razorpaySync(userId, orderId, razorpayOrderId) {
    const row = (await query(`SELECT * FROM balance_razorpay_orders WHERE razorpay_order_id=$1 AND kind='B2C'`, [String(razorpayOrderId || '')])).rows[0]
    if (!row || row.order_id !== orderId || row.payer_id !== userId) throw err(404, 'Payment not found', 'NOT_FOUND')
    if (row.status !== 'PAID') {
      let items = []
      try { items = (await razorpay.orders.fetchPayments(row.razorpay_order_id))?.items || [] } catch { throw err(502, 'Could not check the payment. Please try again.', 'PAYMENTS_UNAVAILABLE') }
      const hit = items.find((p) => ['captured', 'authorized'].includes(p.status))
      if (!hit) throw err(409, 'No completed payment was found for this order yet', 'PAYMENT_NOT_COMPLETE')
      await this.settleRazorpay(row.razorpay_order_id, hit.id, 'APP_SYNC')
    }
    return result(orderId, Number(row.amount))
  },

  /** Webhook entry (payment.captured / order.paid). False when the Razorpay order is not an order-balance checkout. */
  async completeByOrder(rzpOrderId, rzpPaymentId) {
    const row = (await query(`SELECT 1 FROM balance_razorpay_orders WHERE razorpay_order_id=$1 AND kind='B2C'`, [rzpOrderId])).rows[0]
    if (!row) return false
    await this.settleRazorpay(rzpOrderId, rzpPaymentId, 'WEBHOOK')
    return true
  },

  /** The one idempotent place a verified Razorpay balance payment becomes a paid order. */
  async settleRazorpay(rzpOrderId, paymentId, source) {
    const pre = (await query(`SELECT * FROM balance_razorpay_orders WHERE razorpay_order_id=$1 AND kind='B2C'`, [rzpOrderId])).rows[0]
    if (!pre) throw err(404, 'Payment not found', 'NOT_FOUND')
    if (pre.status === 'PAID') return { skipped: true }
    let pay
    try {
      pay = await razorpay.payments.fetch(paymentId)
      if (pay.order_id !== rzpOrderId) throw err(400, 'This payment belongs to a different order', 'PAYMENT_VERIFICATION_FAILED')
      if (Number(pay.amount) !== paise(pre.amount)) throw err(400, 'The paid amount does not match', 'AMOUNT_MISMATCH')
      if (pay.status === 'authorized') pay = await razorpay.payments.capture(paymentId, paise(pre.amount), 'INR')
    } catch (e) {
      if (e?.statusCode && e.code) throw e
      throw err(502, 'Could not confirm the payment with Razorpay. Please try again.', 'PAYMENTS_UNAVAILABLE')
    }
    if (pay.status !== 'captured') throw err(409, `The payment is ${pay.status}`, 'PAYMENT_NOT_COMPLETE')

    const client = await getClient()
    let refundWhy = null; let o; let amount
    try {
      await client.query('BEGIN')
      const row = (await client.query(`SELECT * FROM balance_razorpay_orders WHERE id=$1 FOR UPDATE`, [pre.id])).rows[0]
      if (row.status === 'PAID') { await client.query('ROLLBACK'); return { skipped: true } }
      o = (await client.query(`SELECT * FROM orders WHERE id=$1 AND customer_id=$2 FOR UPDATE`, [row.order_id, row.payer_id])).rows[0]
      let problem = !o ? 'The order was not found' : null
      if (!problem) { try { assertPayable(o) } catch (e) { problem = e.message } }
      if (!problem && round2(o.amount_due) !== round2(row.amount)) problem = 'The amount due changed'
      if (!problem) { try { await assertCourierNotCollecting(client, o.id) } catch (e) { problem = e.message } }
      if (problem) {
        // The order changed since the Checkout started (balance paid another way, cancelled, courier booked): hand the money back.
        await client.query(`UPDATE balance_razorpay_orders SET status='FAILED', razorpay_payment_id=$2, note=$3, updated_at=NOW() WHERE id=$1`,
          [row.id, paymentId, `${problem} — refunded`.slice(0, 250)])
        refundWhy = problem
      } else {
        amount = await applyPaid(client, o, { method: 'RAZORPAY', razorpayOrderId: rzpOrderId, razorpayPaymentId: paymentId, rzpMethod: pay.method })
        await client.query(`UPDATE balance_razorpay_orders SET status='PAID', razorpay_payment_id=$2, paid_at=NOW(), updated_at=NOW() WHERE id=$1`, [row.id, paymentId])
        logger.info({ rzpOrderId, source, orderId: o.id }, 'Order balance Razorpay payment settled')
      }
      await client.query('COMMIT')
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
    if (refundWhy) {
      await refundOnline(paymentId, pre.amount, `order-balance-unapplied:${paymentId}`)
      throw err(409, `${refundWhy}. The payment was returned to you.`, 'BALANCE_NOT_APPLIED')
    }
    await afterPaid(o, amount)
    return { settled: true }
  },
}

async function refundOnline(paymentId, amount, key) {
  try {
    const done = await razorpay.payments.fetchMultipleRefund(paymentId)
    if ((done?.items || []).some((x) => x.notes?.key === key)) return
    await razorpay.payments.refund(paymentId, { amount: paise(amount), notes: { key, kind: 'ORDER_BALANCE_REFUND' } })
  } catch (e) {
    logger.error({ err: e?.error || e?.message, paymentId, key }, 'Order balance Razorpay refund failed')
    throw err(502, 'The refund could not be sent to your payment method. Please contact support.', 'REFUND_FAILED')
  }
}
