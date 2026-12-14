/**
 * Vendor payment of lead fees and commissions: Razorpay Checkout or the Dealkr wallet of the user who pays.
 * Every route ends in `settle`, which only ever changes a part that is still unpaid, so a repeated callback,
 * webhook or tap charges a deal once. A second real payment for the same part is flagged for manual refund.
 *
 * @module modules/deal-fees/deal-fees.pay
 */
import crypto from 'node:crypto'
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { razorpay, getRazorpayKeyId, getRazorpayKeySecret } from '../../config/razorpay.js'
import { WalletRepository } from '../wallet/wallet.repository.js'
import { DealFeeError, addEvent, notifyUnlocked, overdue, reconcile, tx } from './deal-fees.service.js'

const walletRepo = new WalletRepository()
const paise = (n) => Math.round(Number(n) * 100)
const text = (v, max) => String(v ?? '').trim().slice(0, max)
const KINDS = ['LEAD', 'COMMISSION']

export const onlineReady = () => Boolean(razorpay && getRazorpayKeyId() && getRazorpayKeySecret())

/** The unpaid charges named by the caller, locked, with the total. Throws when any of them cannot be paid. */
async function payable(client, vendorId, chargeIds, kind) {
  if (!KINDS.includes(kind)) throw new DealFeeError('VALIDATION', 'Unknown payment type', 422)
  const ids = [...new Set((chargeIds || []).map(String))]
  if (!ids.length || ids.length > 100 || ids.some((i) => !/^[0-9a-f-]{36}$/i.test(i))) throw new DealFeeError('VALIDATION', 'Choose what to pay', 422)
  const { rows } = await client.query(
    `SELECT c.*, s.enabled AS section_on FROM deal_charges c JOIN deal_fee_settings s ON s.section = c.section
      WHERE c.id = ANY($1::uuid[]) AND c.vendor_id = $2 ORDER BY c.id FOR UPDATE OF c`, [ids, vendorId])
  if (rows.length !== ids.length) throw new DealFeeError('NOT_FOUND', 'Charge not found', 404)
  let total = 0
  for (const c of rows) {
    if (kind === 'LEAD') {
      if (c.lead_status !== 'DUE') throw new DealFeeError('ALREADY_PAID', 'This lead fee is already settled', 409)
      if (c.cancelled_at) throw new DealFeeError('INVALID_STATE', 'This deal was cancelled — nothing to pay', 409)
      if (!c.section_on) throw new DealFeeError('INVALID_STATE', 'No lead fee is being charged right now', 409)
      total += paise(c.lead_fee)
    } else {
      if (c.commission_status !== 'DUE') throw new DealFeeError('ALREADY_PAID', 'No commission is due on this deal', 409)
      total += paise(c.commission_amount)
    }
  }
  if (kind === 'LEAD') {
    const late = await overdue(vendorId, client)
    if (late.count) throw new DealFeeError('COMMISSION_OVERDUE', `Pay your overdue commission of ₹${late.total.toLocaleString('en-IN')} before unlocking new customers`, 409, { overdue: late.total })
  }
  if (total < 100) throw new DealFeeError('VALIDATION', 'The amount to pay is less than ₹1 — ask Dealkr to waive it', 422)
  return { rows, total: total / 100, ids }
}

/** Mark what is still unpaid. Returns how many parts this payment covered. */
async function settle(client, vendorId, chargeIds, kind, actorId, method, reference) {
  let done = 0
  for (const id of chargeIds) {
    const sql = kind === 'LEAD'
      ? `UPDATE deal_charges SET lead_status = 'PAID', lead_paid_at = NOW(), updated_at = NOW() WHERE id = $1 AND vendor_id = $2 AND lead_status = 'DUE' AND cancelled_at IS NULL RETURNING lead_fee AS amount`
      : `UPDATE deal_charges SET commission_status = 'PAID', commission_paid_at = NOW(), updated_at = NOW() WHERE id = $1 AND vendor_id = $2 AND commission_status = 'DUE' RETURNING commission_amount AS amount`
    const { rows } = await client.query(sql, [id, vendorId])
    if (!rows[0]) continue
    done += 1
    await addEvent(client, id, `${kind}_PAID`, rows[0].amount, actorId, `${method}${reference ? ` ${reference}` : ''}`)
  }
  return done
}

export async function options(vendorId, userId) {
  const { rows } = await query('SELECT balance FROM wallets WHERE user_id = $1', [userId])
  return { online: onlineReady(), walletBalance: Number(rows[0]?.balance ?? 0), overdue: await overdue(vendorId) }
}

export async function payWallet(vendorId, userId, { chargeIds, kind } = {}) {
  await reconcile({ vendorId })
  const paid = await tx(async (client) => {
    const p = await payable(client, vendorId, chargeIds, kind)
    const wallet = await walletRepo.getForUpdate(client, userId)
    if (!wallet || Number(wallet.balance) < p.total) {
      throw new DealFeeError('INSUFFICIENT_WALLET', 'Not enough money in your Dealkr wallet — add money or pay online', 402, { required: p.total, balance: wallet ? Number(wallet.balance) : 0 })
    }
    await walletRepo.debit(client, wallet.id, p.total, kind === 'LEAD' ? `Dealkr lead fee ${p.rows.map((r) => r.deal_code).join(', ')}`.slice(0, 200) : `Dealkr commission ${p.rows.map((r) => r.deal_code).join(', ')}`.slice(0, 200), p.ids[0], { subType: 'DEAL_FEE', sourceId: p.ids[0] })
    await settle(client, vendorId, p.ids, kind, userId, 'WALLET')
    return { status: 'PAID', amount: p.total, ids: p.ids }
  })
  if (kind === 'LEAD') await notifyUnlocked(paid.ids)
  return { status: paid.status, amount: paid.amount }
}

export async function createOrder(vendorId, userId, { chargeIds, kind } = {}) {
  if (!onlineReady()) throw new DealFeeError('PAYMENTS_UNAVAILABLE', 'Online payments are not available right now', 503)
  await reconcile({ vendorId })
  const p = await tx((client) => payable(client, vendorId, chargeIds, kind))
  const sorted = [...p.ids].sort()
  const { rows: open } = await query(
    `SELECT * FROM deal_charge_orders WHERE vendor_id = $1 AND user_id = $2 AND kind = $3 AND status = 'CREATED' AND amount = $4 AND charge_ids = $5::uuid[] ORDER BY created_at DESC LIMIT 1`,
    [vendorId, userId, kind, p.total, sorted])
  let order = open[0]
  if (!order) {
    let rzp
    try {
      rzp = await razorpay.orders.create({ amount: paise(p.total), currency: 'INR', receipt: `fee-${p.rows[0].deal_code}`.slice(0, 40), notes: { kind: `DEAL_${kind}`, vendor_id: vendorId } })
    } catch (err) {
      logger.error({ err: err?.error || err?.message, vendorId }, 'deal fee: Razorpay order creation failed')
      throw new DealFeeError('PAYMENTS_UNAVAILABLE', 'Could not start the payment. Please try again.', 502)
    }
    const ins = await query(
      `INSERT INTO deal_charge_orders (vendor_id, user_id, razorpay_order_id, kind, charge_ids, amount) VALUES ($1,$2,$3,$4,$5::uuid[],$6) RETURNING *`,
      [vendorId, userId, rzp.id, kind, sorted, p.total])
    order = ins.rows[0]
  }
  return {
    keyId: getRazorpayKeyId(), orderId: order.razorpay_order_id, amount: paise(p.total), amountRupees: p.total, currency: 'INR',
    name: 'Dealkr', description: kind === 'LEAD' ? 'Lead fee' : 'Commission',
  }
}

/** The one place a Razorpay payment is applied. Asks Razorpay about the payment; never trusts the app. */
async function complete(orderId, paymentId) {
  const { rows: pre } = await query('SELECT * FROM deal_charge_orders WHERE razorpay_order_id = $1', [orderId])
  const o = pre[0]
  if (!o) throw new DealFeeError('NOT_FOUND', 'Payment not found', 404)
  if (o.status === 'PAID' || o.status === 'NEEDS_REVIEW') return o.status
  let p = await razorpay.payments.fetch(paymentId)
  if (p.order_id !== orderId || Number(p.amount) !== paise(o.amount)) throw new DealFeeError('PAYMENT_VERIFICATION_FAILED', 'This payment does not match the order', 400)
  if (p.status === 'authorized') p = await razorpay.payments.capture(paymentId, paise(o.amount), 'INR')
  if (p.status !== 'captured') throw new DealFeeError('PAYMENT_NOT_COMPLETE', `The payment is ${p.status}`, 409)
  const result = await tx(async (client) => {
    const { rows: [row] } = await client.query('SELECT * FROM deal_charge_orders WHERE id = $1 FOR UPDATE', [o.id])
    if (row.status === 'PAID' || row.status === 'NEEDS_REVIEW') return row.status
    const done = await settle(client, row.vendor_id, row.charge_ids, row.kind, row.user_id, 'RAZORPAY', paymentId)
    const status = done === row.charge_ids.length ? 'PAID' : 'NEEDS_REVIEW'
    const note = status === 'PAID' ? null : `${row.charge_ids.length - done} of ${row.charge_ids.length} item(s) were already settled or cancelled when this payment arrived — refund the difference`
    await client.query(`UPDATE deal_charge_orders SET status = $2, razorpay_payment_id = $3, note = $4, paid_at = NOW(), updated_at = NOW() WHERE id = $1`, [o.id, status, paymentId, note])
    return status
  })
  if (o.kind === 'LEAD') await notifyUnlocked(o.charge_ids)
  return result
}

async function ownOrder(vendorId, orderId) {
  const { rows } = await query('SELECT * FROM deal_charge_orders WHERE razorpay_order_id = $1 AND vendor_id = $2', [text(orderId, 64), vendorId])
  if (!rows[0]) throw new DealFeeError('NOT_FOUND', 'Payment not found', 404)
  return rows[0]
}

export async function verify(vendorId, input = {}) {
  const orderId = text(input.razorpayOrderId, 64), paymentId = text(input.razorpayPaymentId, 64), signature = text(input.razorpaySignature, 128)
  if (!orderId || !paymentId || !signature) throw new DealFeeError('VALIDATION', 'Payment details are incomplete', 422)
  await ownOrder(vendorId, orderId)
  const expected = Buffer.from(crypto.createHmac('sha256', getRazorpayKeySecret()).update(`${orderId}|${paymentId}`).digest('hex'))
  const given = Buffer.from(signature)
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    throw new DealFeeError('PAYMENT_VERIFICATION_FAILED', 'We could not verify this payment. If money was deducted it will be refunded automatically.', 400)
  }
  return { status: await complete(orderId, paymentId) }
}

/** The app's callback was lost: look the payment up at Razorpay. */
export async function sync(vendorId, { razorpayOrderId } = {}) {
  const o = await ownOrder(vendorId, razorpayOrderId)
  if (o.status === 'PAID') return { status: 'PAID' }
  const items = (await razorpay.orders.fetchPayments(o.razorpay_order_id))?.items || []
  const hit = items.find((x) => ['captured', 'authorized'].includes(x.status))
  if (!hit) throw new DealFeeError('PAYMENT_NOT_COMPLETE', 'No completed payment was found', 409)
  return { status: await complete(o.razorpay_order_id, hit.id) }
}

/** Razorpay webhook. Returns false when the order is not a deal-fee order. */
export async function completeByOrder(orderId, paymentId) {
  const { rows } = await query('SELECT 1 FROM deal_charge_orders WHERE razorpay_order_id = $1', [orderId])
  if (!rows[0]) return false
  await complete(orderId, paymentId)
  return true
}
