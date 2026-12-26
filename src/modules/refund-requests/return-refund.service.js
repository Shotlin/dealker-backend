/**
 * Return first, refund after — the ONE place where a customer return is approved and its money is sent.
 *
 *   approveReturn   the team says yes to the return. No money moves. The seller is told to arrange the pickup.
 *   itemReceived    the item is back. Confirmed by the seller or the team → the refund starts at once; reported by a courier
 *                   → the seller has CHECK_HOURS to look at it, then the refund starts by itself (sweepReceivedReturns).
 *   reportProblem   the item came back wrong: the refund waits for the team.
 *   startRefund     one transaction: takes the money back from the seller and records what is owed to the customer
 *                   (order_cancel_refunds, unique per return, retried by the worker). Then sends it.
 *   finishRefund    when every part is really sent: request APPROVED, order REFUNDED, everyone told.
 *
 * Where the money goes: the part paid online back to the original payment (Razorpay), up to what is still refundable;
 * the rest (cash on delivery, wallet) to the Dealkr wallet, or by hand to the customer's UPI ID when the team chose that.
 *
 * @module modules/refund-requests/return-refund.service
 */
import { query, getClient } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { logAdminActivity } from '../../utils/activityLogger.js'
import { pingVendors } from '../../utils/vendor-live.js'
import { reverseProductDue } from '../commission/product-dues.js'
import { refundCaseService } from './refund-case.service.js'

export const CHECK_HOURS = 24
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100
const inr = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
const fail = (message, code, statusCode = 409) => Object.assign(new Error(message), { code, statusCode })
const UPI = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9.-]{1,63}$/

async function inTx(fn) {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    const out = await fn(client)
    await client.query('COMMIT')
    return out
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally { client.release() }
}

let notifier = null
async function notifyCustomer(r, title, body) {
  try {
    if (!notifier) {
      const { NotificationsService } = await import('../notifications/notifications.service.js')
      const { NotificationsRepository } = await import('../notifications/notifications.repository.js')
      notifier = new NotificationsService(new NotificationsRepository(), null)
    }
    await notifier.sendNotification(r.customer_id, {
      title, body, type: 'ORDER_STATUS',
      data: { type: 'ORDER_STATUS', orderId: r.order_id, orderNumber: r.order_number, refundRequestId: r.id },
    })
  } catch (err) { logger.warn({ err: err?.message, id: r.id }, 'return notification failed (non-blocking)') }
}

const alertTeam = (r, title, body, key) => query(
  `SELECT emit_admin_alert('REFUND_ACTION', $1, $2, 'refund_request', $3, $4, $5)`,
  [title, String(body || '').slice(0, 140), r.id, `/refund-requests/${r.id}`, `${key}:${r.id}`]).catch(() => {})

const caseNote = (client, id, { party = 'TEAM', title, body = null, kind, actorId = null }) => client.query(
  `INSERT INTO refund_case_events (refund_request_id, type, party, title, body, metadata, actor_id) VALUES ($1,'NOTE',$2,$3,$4,$5::jsonb,$6)`,
  [id, party, title, body, JSON.stringify({ kind }), actorId])

async function load(id, client = null) {
  const { rows } = await (client ? client.query.bind(client) : query)(
    `SELECT r.*, o.order_number, o.payment_status, o.status AS order_status,
            p.status AS pickup_status, p.received_at
       FROM refund_requests r JOIN orders o ON o.id = r.order_id
       LEFT JOIN refund_pickups p ON p.refund_request_id = r.id
      WHERE r.id = $1 ${client ? 'FOR UPDATE OF r' : ''}`, [id])
  if (!rows[0]) throw fail('Refund request not found', 'NOT_FOUND', 404)
  return rows[0]
}

/** Vendors whose parcels this return covers. */
export async function coveredVendors(id) {
  const { rows } = await query(
    `SELECT DISTINCT so.vendor_id FROM refund_requests rr JOIN seller_orders so ON so.order_id = rr.order_id
      WHERE rr.id = $1 AND so.vendor_id IS NOT NULL AND so.status <> 'CANCELLED' AND (rr.scope = 'FULL_ORDER' OR EXISTS (
        SELECT 1 FROM order_items oi WHERE oi.seller_order_id = so.id AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(rr.items) = 'array' THEN rr.items ELSE '[]'::jsonb END) e
           WHERE e->>'orderItemId' = oi.id::text OR e->>'productId' = oi.product_id::text)))`, [id])
  return rows.map((r) => r.vendor_id)
}

async function tellVendors(r, title, body, event) {
  pingVendors(await coveredVendors(r.id).catch(() => []), {
    kind: 'return', push: true, title, body, data: { type: 'RETURN', event, refundRequestId: r.id, orderId: r.order_id, orderNumber: r.order_number },
  })
}

// ── money split ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Online money of this order that can still be sent back to the original payment(s). */
async function onlineLeft(client, orderId) {
  const { rows: [p] } = await client.query(
    `SELECT COALESCE(SUM(amount - COALESCE(refund_amount, 0)), 0) AS a FROM payments
      WHERE order_id = $1 AND status IN ('PAID', 'CAPTURED', 'REFUNDED') AND razorpay_payment_id IS NOT NULL`, [orderId])
  const { rows: [q] } = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS a FROM order_cancel_refunds WHERE order_id = $1 AND kind = 'GATEWAY' AND status <> 'DONE'`, [orderId])
  return Math.max(0, round2(Number(p.a) - Number(q.a)))
}

export async function splitRefund(client, { orderId, amount, destination }) {
  const gateway = destination === 'WALLET' ? 0 : round2(Math.min(amount, await onlineLeft(client, orderId)))
  const rest = round2(amount - gateway)
  return { gateway, wallet: destination === 'UPI' ? 0 : rest, upi: destination === 'UPI' ? rest : 0 }
}

/** What will happen with the money, for the approve dialog. */
export async function refundPreview(id) {
  const r = await load(id)
  // After a check the customer may have accepted a lower price: that is what startRefund sends.
  const { rows: [qc] } = await query('SELECT price_status, revised_price FROM refund_qc WHERE refund_request_id = $1', [id])
  const lower = qc?.revised_price != null ? round2(qc.revised_price) : null
  const amount = r.resolved_amount != null ? round2(r.resolved_amount) : qc?.price_status === 'ACCEPTED' && lower != null ? lower : round2(r.computed_amount)
  const asked = ['PROPOSED', 'CLARIFICATION'].includes(qc?.price_status) ? { status: qc.price_status, price: lower } : null
  const online = r.status === 'PENDING' ? await onlineLeft({ query }, r.order_id) : 0
  return { amount, online: Math.min(amount, online), other: round2(amount - Math.min(amount, online)), asked }
}

// ── approve ───────────────────────────────────────────────────────────────────────────────────────────────────────

function readDestination({ destination, upiId }, current) {
  const dest = destination || current.refund_destination
  if (!['WALLET', 'RAZORPAY', 'UPI'].includes(dest)) throw fail('Choose where the money goes', 'VALIDATION_ERROR', 400)
  const upi = String(upiId || current.refund_upi_id || '').trim()
  if (dest === 'UPI' && !UPI.test(upi)) throw fail('Enter the customer’s UPI ID, for example name@bank', 'UPI_REQUIRED', 400)
  return { dest, upi: dest === 'UPI' ? upi : null }
}

/** The team approves the RETURN. When the item is already back, the refund starts right away. */
export async function approveReturn(id, { destination, upiId, note, actorId, ip = null }) {
  const r = await inTx(async (client) => {
    const cur = await load(id, client)
    if (cur.status !== 'PENDING') throw fail(cur.status === 'PROCESSING' ? 'The refund is already being sent.' : `Request already ${cur.status.toLowerCase()}`, 'REFUND_NOT_PENDING')
    const { dest, upi } = readDestination({ destination, upiId }, cur)
    await client.query(
      `UPDATE refund_requests SET return_approved_at = COALESCE(return_approved_at, NOW()), team_approved_at = COALESCE(team_approved_at, NOW()),
              team_approved_by = COALESCE(team_approved_by, $2), refund_destination = $3, refund_upi_id = $4, updated_at = NOW() WHERE id = $1`,
      [id, actorId || null, dest, upi])
    if (!cur.team_approved_at) await caseNote(client, id, { title: 'Return approved — no money sent yet', body: note || null, kind: 'TEAM_APPROVED', actorId })
    return cur
  })
  logAdminActivity(actorId, 'APPROVE_RETURN', 'refund_request', id, null, { destination }, ip)
  if (r.pickup_status === 'RECEIVED') return startRefund(id, { actorId, overrideProblem: Boolean(r.receive_problem) })
  if (!r.team_approved_at) {
    await notifyCustomer(r, 'Return approved', `Your return for order ${r.order_number} is approved. We will pick the item up, and send your refund when it reaches the seller.`)
    await tellVendors(r, 'Return approved: arrange the pickup', `Order ${r.order_number}. Collect the item from the customer. The refund is sent only after you receive it.`, 'return:approved')
  }
  return { status: 'PENDING', refunded: false }
}

/** After a rejection: write it in the case file and tell the seller the money is free again. */
export async function returnRejected(id, { note, actorId }) {
  const r = await load(id)
  await inTx((client) => refundCaseService.recordDecision(client, id, { approved: false, note, actorId }))
  await tellVendors(r, 'Return rejected', `Order ${r.order_number}: Dealkr rejected this return. Your earnings from it are no longer on hold.`, 'return:rejected')
}

// ── the item is back ──────────────────────────────────────────────────────────────────────────────────────────────

/** Called after a pickup became RECEIVED. Never throws for "not yet" answers: those become an alert for the team. */
export async function itemReceived(id, { byCourier = false, actorId = null } = {}) {
  const r = await load(id)
  if (r.status !== 'PENDING') return { refunded: false }
  if (r.receive_problem) return { refunded: false, waiting: 'PROBLEM' } // the team already has the alert
  if (byCourier) {
    if (!r.team_approved_at) await alertTeam(r, `Item is back, approve the refund · ${r.order_number}`, 'The seller approved this return, Dealkr has not yet.', 'return-back:NOT_APPROVED')
    await tellVendors(r, 'Returned item delivered to you', `Order ${r.order_number}. Check it within ${CHECK_HOURS} hours. If you report no problem, the customer is refunded.`, 'return:arrived')
    return { refunded: false, waiting: 'SELLER_CHECK' }
  }
  try {
    return await startRefund(id, { actorId })
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) throw err
    await query('UPDATE refund_requests SET last_error = $2 WHERE id = $1', [id, err.message]).catch(() => {})
    await alertTeam(r, `Item is back, refund is waiting · ${r.order_number}`, err.message, `return-back:${err.code}`)
    return { refunded: false, waiting: err.code }
  }
}

/** The seller received something wrong (other item, damaged, empty box). The refund stops until the team decides. */
export async function reportProblem(id, { note, evidence = [], actorId = null }) {
  const text = String(note || '').trim()
  if (text.length < 10) throw fail('Tell Dealkr what is wrong with the item (at least 10 letters).', 'VALIDATION_ERROR', 400)
  const r = await inTx(async (client) => {
    const cur = await load(id, client)
    if (cur.status !== 'PENDING') throw fail('The refund is already being sent.', 'RETURN_CLOSED')
    await client.query('UPDATE refund_requests SET receive_problem = $2, receive_problem_at = NOW(), updated_at = NOW() WHERE id = $1', [id, text])
    for (const [i, e] of evidence.entries()) {
      await client.query(
        `INSERT INTO refund_case_evidence (refund_request_id, side, kind, url, title, note, uploaded_by) VALUES ($1,'SELLER',$2,$3,$4,$5,$6)`,
        [id, e.kind, e.url, `Item as received ${i + 1}`, text.slice(0, 240), actorId])
    }
    await caseNote(client, id, { party: 'SELLER', title: 'Seller reports a problem with the returned item', body: text, kind: 'RECEIVE_PROBLEM', actorId })
    return cur
  })
  await alertTeam(r, `Problem with a returned item · ${r.order_number}`, text, `return-problem:${Date.now()}`)
  return { refunded: false, waiting: 'PROBLEM' }
}

/** Worker: courier-delivered returns nobody complained about within CHECK_HOURS. */
export async function sweepReceivedReturns() {
  const { rows } = await query(
    `SELECT r.id FROM refund_requests r JOIN refund_pickups p ON p.refund_request_id = r.id
      WHERE r.status = 'PENDING' AND r.team_approved_at IS NOT NULL AND r.receive_problem IS NULL AND r.last_error IS NULL
        AND p.status = 'RECEIVED' AND p.received_at < NOW() - ($1 || ' hours')::interval ORDER BY p.received_at LIMIT 25`, [String(CHECK_HOURS)])
  for (const r of rows) await itemReceived(r.id).catch((err) => logger.error({ err: err.message, id: r.id }, 'automatic return refund failed'))
  return rows.length
}

// ── the seller's side ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Takes back from each seller what the returned goods really earned (sale − discounts − commission − charges), so the
 * commission of a returned item is cancelled too. Unique per return and parcel.
 */
async function takeBackFromSellers(client, r, actorId) {
  const { rows: sellers } = await client.query(
    `SELECT so.id, so.vendor_id, so.seller_order_number, so.item_subtotal, so.status,
            so.seller_discount, so.platform_discount, so.commission_amount, so.platform_charge, so.fee_tax_amount
       FROM seller_orders so WHERE so.order_id = $1 AND so.status <> 'CANCELLED' ORDER BY so.vendor_id`, [r.order_id])
  const items = r.scope === 'ITEMS' && Array.isArray(r.items) ? r.items : null
  for (const so of sellers) {
    let gross = Number(so.item_subtotal)
    if (items) {
      const lines = items.map((i) => i.orderItemId).filter(Boolean)
      const products = items.filter((i) => !i.orderItemId).map((i) => i.productId).filter(Boolean)
      gross = Number((await client.query(
        `SELECT COALESCE(SUM(subtotal), 0) AS s FROM order_items WHERE seller_order_id = $1 AND (id = ANY($2::uuid[]) OR product_id = ANY($3::uuid[]))`,
        [so.id, lines, products])).rows[0].s)
    }
    if (!gross || !so.vendor_id) continue
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`settlement:${so.vendor_id}`])
    // Deducted from this parcel only when the ledger really did it: an old delivery charge, the value of a traded-in device.
    const extra = -Number((await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS a FROM settlement_ledger
        WHERE seller_order_id = $1 AND (entry_type = 'LOGISTICS' OR idempotency_key = $2)`, [so.id, `st:${so.id}:EXCH`])).rows[0].a)
    const parcelNet = Number(so.item_subtotal) - Number(so.seller_discount || 0) + Number(so.platform_discount || 0)
      - Number(so.commission_amount || 0) - Number(so.platform_charge || 0) - Number(so.fee_tax_amount || 0) - extra
    const share = Number(so.item_subtotal) > 0 ? Math.min(1, gross / Number(so.item_subtotal)) : 1
    const net = round2(Math.max(0, parcelNet) * share)
    const full = Math.abs(gross - Number(so.item_subtotal)) < 0.01
    const posted = (await client.query('SELECT 1 FROM settlement_ledger WHERE idempotency_key = $1', [`st:${so.id}:GROSS`])).rows[0]
    await client.query(
      `UPDATE seller_orders SET status = $2, payout_status = CASE WHEN $3 THEN 'REVERSED' ELSE payout_status END, updated_at = NOW() WHERE id = $1`,
      [so.id, full ? 'RETURNED' : so.status, full])
    const key = `refund:${r.id}:${so.id}`
    if ((await client.query('SELECT 1 FROM settlement_ledger WHERE idempotency_key = $1', [key])).rows[0]) continue
    if (!(net > 0) || (!posted && full)) continue // nothing was ever credited for this parcel
    const waived = posted ? await reverseProductDue(client, so.id, so.vendor_id, share, 'Customer refunded') : 0
    const debit = round2(net + waived)
    const bal = Number((await client.query('SELECT COALESCE(SUM(amount), 0) AS b FROM settlement_ledger WHERE vendor_id = $1', [so.vendor_id])).rows[0].b)
    await client.query(
      `INSERT INTO settlement_ledger (seller_order_id, vendor_id, entry_type, amount, balance_after, reason, idempotency_key, actor_id)
       VALUES ($1,$2,'REFUND',$3,$4,$5,$6,$7)`,
      [so.id, so.vendor_id, -debit, round2(bal - debit), `Customer refund for ${so.seller_order_number}`, key, actorId])
    if (posted) {
      await client.query(
        `UPDATE seller_orders SET payable_to_seller = GREATEST(0, (SELECT COALESCE(SUM(amount), 0) FROM settlement_ledger
           WHERE seller_order_id = $1 AND entry_type <> 'PAYOUT')) WHERE id = $1`, [so.id])
    }
  }
}

// ── refund ────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {string} [o.withoutReturn]     written reason: refund although the item was not sent back (team only)
 * @param {boolean} [o.overrideProblem]  the team decided to refund although the seller reported a problem
 * @param {boolean} [o.team]             a team member pressed the button (counts as their approval)
 */
export async function startRefund(id, { actorId = null, withoutReturn = null, overrideProblem = false, team = false, destination, upiId } = {}) {
  const reason = withoutReturn == null ? null : String(withoutReturn).trim()
  if (reason !== null && reason.length < 5) throw fail('Write why the customer is refunded without sending the item back.', 'REASON_REQUIRED', 400)
  const { ReturnJourneyService } = await import('./return-journey.service.js')
  const qcAmount = await new ReturnJourneyService().approvalAmount(id) // 409 while the customer still has to accept a new price

  const r = await inTx(async (client) => {
    const cur = await load(id, client)
    if (cur.status === 'PROCESSING') throw fail('The refund is already being sent.', 'REFUND_NOT_PENDING')
    if (cur.status !== 'PENDING') throw fail(`Request already ${cur.status.toLowerCase()}`, 'REFUND_NOT_PENDING')
    if (reason === null) {
      if (!team && !cur.team_approved_at) throw fail('The seller has the item back. Approve the return to send the refund.', 'NOT_APPROVED')
      if (cur.pickup_status !== 'RECEIVED') throw fail('The refund is sent only after the item is received.', 'NOT_RECEIVED')
      if (cur.receive_problem && !overrideProblem) throw fail(`The seller reported a problem: ${cur.receive_problem}`, 'RECEIVE_PROBLEM')
      if (!team) {
        const { rows: [ex] } = await client.query(`SELECT 1 FROM order_exchanges WHERE order_id = $1 AND status <> 'CANCELLED' LIMIT 1`, [cur.order_id])
        if (ex) throw fail('The customer gave an old device in exchange. Agree what happens to it, then send the refund yourself.', 'EXCHANGE_ORDER')
      }
    }
    if (cur.payment_status !== 'PAID') throw fail('This order was never marked paid. Record the payment first, or reject the request.', 'ORDER_NOT_PAID')
    const { dest, upi } = readDestination({ destination, upiId }, cur)
    const amount = qcAmount ?? round2(cur.computed_amount)
    if (qcAmount != null && qcAmount > round2(cur.computed_amount)) throw fail('The revised price is higher than the original amount.', 'INVALID_REVISED_PRICE')

    await takeBackFromSellers(client, cur, actorId)
    const split = await splitRefund(client, { orderId: cur.order_id, amount, destination: dest })
    for (const [kind, part] of [['GATEWAY', split.gateway], ['WALLET', split.wallet], ['UPI', split.upi]]) {
      if (!(part > 0)) continue
      await client.query(
        `INSERT INTO order_cancel_refunds (order_id, customer_id, kind, amount, reason, refund_key, refund_request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (refund_key) DO NOTHING`,
        [cur.order_id, cur.customer_id, kind, part, `Return ${cur.order_number}`, `return:${id}:${kind}`, id])
    }
    await client.query(
      `UPDATE refund_requests SET status = 'PROCESSING', refund_started_at = NOW(), resolved_amount = $2, refund_destination = $3, refund_upi_id = $4,
              resolved_by = $5, last_error = NULL, no_return_reason = $6, return_approved_at = COALESCE(return_approved_at, NOW()),
              team_approved_at = COALESCE(team_approved_at, NOW()), team_approved_by = COALESCE(team_approved_by, $5), updated_at = NOW() WHERE id = $1`,
      [id, amount, dest, upi, actorId, reason])
    if (reason) await caseNote(client, id, { title: 'Refunded without the item coming back', body: reason, kind: 'NO_RETURN', actorId })
    return { ...cur, amount, split }
  })
  logAdminActivity(actorId, 'START_RETURN_REFUND', 'refund_request', id, null, { amount: r.amount, split: r.split, withoutReturn: reason }, null)
  if (r.split.upi > 0) await alertTeam(r, `Send ${inr(r.split.upi)} by UPI · ${r.order_number}`, 'Pay the customer, then save the UPI reference.', 'return-upi')
  const { processCancelRefunds } = await import('../orders/order-refund.js')
  await processCancelRefunds(r.order_id)
  const refunded = await closed(id)
  return { status: refunded ? 'APPROVED' : 'PROCESSING', refunded, amount: r.amount }
}

/** Closes the return when every part of the money is sent. Safe to call again and again. */
export async function finishRefund(id) {
  const r = await inTx(async (client) => {
    const cur = await load(id, client)
    if (cur.status !== 'PROCESSING') return null
    const { rows: parts } = await client.query('SELECT kind, amount, status, reference, last_error FROM order_cancel_refunds WHERE refund_request_id = $1 ORDER BY kind', [id])
    if (parts.some((p) => p.status !== 'DONE')) {
      const err = parts.find((p) => p.status !== 'DONE' && p.last_error)?.last_error
      await client.query('UPDATE refund_requests SET last_error = $2 WHERE id = $1', [id, err ?? null])
      return null
    }
    // "Refunded" needs the money on record: the sent parts must add up to the amount.
    if (cur.resolved_amount == null || Math.abs(parts.reduce((s, p) => s + Number(p.amount), 0) - Number(cur.resolved_amount)) > 0.01) return null
    const full = cur.scope === 'FULL_ORDER'
    await client.query(
      `UPDATE refund_requests SET status = 'APPROVED', refunded_at = NOW(), resolved_at = NOW(), last_error = NULL,
              refund_reference = $2, updated_at = NOW() WHERE id = $1`, [id, parts.map((p) => p.reference).filter(Boolean).join(', ').slice(0, 500) || null])
    if (full) {
      await client.query('SAVEPOINT hist')
      await client.query(
        `INSERT INTO order_status_history (order_id, from_status, to_status, changed_by, note)
         SELECT id, status, 'REFUNDED', $2, 'Item returned, refund sent' FROM orders WHERE id = $1 AND status <> 'REFUNDED'`,
        [cur.order_id, cur.resolved_by]).catch(() => client.query('ROLLBACK TO SAVEPOINT hist'))
      await client.query(`UPDATE orders SET payment_status = 'REFUNDED', status = 'REFUNDED', updated_at = NOW() WHERE id = $1`, [cur.order_id])
    }
    await refundCaseService.recordDecision(client, id, {
      approved: true, amount: cur.resolved_amount, destination: cur.refund_destination, actorId: cur.resolved_by,
      sentTo: parts.map((p) => `${inr(p.amount)} to ${{ GATEWAY: 'the original payment method', WALLET: 'the Dealkr wallet', UPI: 'the customer’s UPI' }[p.kind]}`).join(' and '),
    })
    return { ...cur, parts }
  })
  if (!r) return false
  const where = { GATEWAY: 'goes back to your original payment method (5 to 7 working days)', WALLET: 'is in your Dealkr wallet', UPI: 'was sent to your UPI ID' }
  await notifyCustomer(r, '💰 Refund sent', `Order ${r.order_number}: ${r.parts.map((p) => `${inr(p.amount)} ${where[p.kind]}`).join(', ')}.`)
  await tellVendors(r, 'Return completed', `Order ${r.order_number}: the customer is refunded. Dealkr's commission on the returned item is cancelled.`, 'return:refunded')
  return true
}

/** finishRefund may already have run while the money was sent, so read the result back. */
async function closed(id) {
  await finishRefund(id)
  return (await load(id)).status === 'APPROVED'
}

/** Try the failed parts again now (the worker also does this by itself). */
export async function retryRefund(id) {
  const r = await load(id)
  if (r.status !== 'PROCESSING') throw fail('There is no refund waiting to be sent.', 'INVALID_STATE')
  if (!(await refundParts(id)).length && !(Number(r.resolved_amount) === 0 && r.refund_started_at)) {
    // Started before refunds were recorded, and never finished. The money may or may not have gone out: a person must look.
    const text = 'An old refund attempt did not finish. Check the customer’s Dealkr wallet and Razorpay first. Refund only if the money was not sent.'
    await query(`UPDATE refund_requests SET status = 'PENDING', last_error = $2, updated_at = NOW() WHERE id = $1 AND status = 'PROCESSING'`, [id, text])
    await alertTeam(r, `Check an old refund · ${r.order_number}`, text, 'return-old')
    return { refunded: false }
  }
  await query(`UPDATE order_cancel_refunds SET status = 'PENDING', attempts = 0, updated_at = NOW() WHERE refund_request_id = $1 AND status = 'FAILED'`, [id])
  const { processCancelRefunds } = await import('../orders/order-refund.js')
  await processCancelRefunds(r.order_id)
  return { refunded: await closed(id) }
}

/** The team paid the customer's UPI ID by hand: save the bank reference. */
export async function upiPaid(id, utr, actorId) {
  const ref = String(utr || '').trim()
  if (!/^[A-Za-z0-9-]{6,40}$/.test(ref)) throw fail('Enter the UPI reference number (UTR) of the payment.', 'UTR_REQUIRED', 400)
  const { rowCount } = await query(
    `UPDATE order_cancel_refunds SET status = 'DONE', reference = $2, done_at = NOW(), updated_at = NOW()
      WHERE refund_request_id = $1 AND kind = 'UPI' AND status <> 'DONE'`, [id, `UPI ${ref}`])
  if (!rowCount) throw fail('There is no UPI payment waiting on this return.', 'INVALID_STATE')
  logAdminActivity(actorId, 'RETURN_REFUND_UPI_PAID', 'refund_request', id, null, { utr: ref }, null)
  return { refunded: await closed(id) }
}

/** The parts of the money for the case page. */
export async function refundParts(id) {
  const { rows } = await query('SELECT kind, amount, status, reference, last_error, done_at FROM order_cancel_refunds WHERE refund_request_id = $1 ORDER BY kind', [id])
  return rows.map((p) => ({ ...p, amount: Number(p.amount) }))
}
