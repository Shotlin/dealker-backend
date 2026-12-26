/**
 * Pays the shop for a marketplace repair the customer paid IN THE APP (Razorpay / Dealkr wallet).
 *
 * That money is held by Dealkr. When the repair is completed (phone handed back) it is posted to the shop's
 * Dealkr wallet (settlement ledger) with Dealkr's commission taken off. Money the shop collected itself
 * (cash / UPI recorded by the shop) never passed through Dealkr, so it is not posted here.
 *
 * Idempotent: ledger rows carry fixed idempotency keys, so running it twice changes nothing.
 */
import { tx } from './repairs.service.js'
import { shopShare } from './repairs.courier.js'
import { moveLedgerToWallet } from '../vendor-wallet/vendor-money.js'
import { addEvent as addChargeEvent } from '../deal-fees/deal-fees.service.js'
import { pingVendors } from '../../utils/vendor-live.js'
import { logger } from '../../config/logger.js'

const round2 = (n) => Math.round(Number(n) * 100) / 100
const inr = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`

/** Customer payments made through the app (Razorpay `rzp-…` or wallet `wallet-…` keys). */
export async function inAppPaid(client, requestId) {
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS paid FROM repair_payments
      WHERE request_id = $1 AND kind <> 'REFUND' AND (idempotency_key LIKE 'rzp-%' OR idempotency_key LIKE 'wallet-%')`, [requestId])
  return Number(rows[0].paid)
}

export async function payShopForRepair(requestId) {
  const out = await tx(async (client) => {
    const { rows: [r] } = await client.query('SELECT * FROM repair_requests WHERE id = $1 FOR UPDATE', [requestId])
    if (!r || r.status !== 'COMPLETED' || r.flow !== 'MARKETPLACE' || !r.assigned_vendor_id) return null
    const vendorId = r.assigned_vendor_id
    // The customer's pickup / delivery charge is Dealkr's, so it comes off first; anything above the repair price stays to be refunded.
    const gross = shopShare(await inAppPaid(client, requestId), r)
    if (!(gross > 0)) return null

    // Commission: Dealkr's deal-fee charge when there is one (and it is still due), else the repair's own settlement figure.
    const { rows: [charge] } = await client.query(
      `SELECT id, commission_amount, commission_status FROM deal_charges
        WHERE deal_id = $1 AND vendor_id = $2 AND section IN ('REPAIR', 'BULK_REPAIR') AND cancelled_at IS NULL
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [requestId, vendorId])
    let commission = 0
    if (charge) {
      // Only take it when the payment covers it in full; otherwise it stays a due the shop pays as before.
      const due = Number(charge.commission_amount) || 0
      if (charge.commission_status === 'DUE' && due > 0 && due <= gross) commission = round2(due)
    } else if (r.commission_amount != null) {
      commission = round2(Math.min(Number(r.commission_amount) || 0, gross))
    }

    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`settlement:${vendorId}`])
    let balance = Number((await client.query('SELECT COALESCE(SUM(amount), 0) AS b FROM settlement_ledger WHERE vendor_id = $1', [vendorId])).rows[0].b)
    let posted = false
    for (const [type, amount, key, reason] of [
      ['GROSS_SALES', gross, `repair:${requestId}:GROSS`, `Repair ${r.code} — paid by the customer in the app`],
      ['COMMISSION', -commission, `repair:${requestId}:COMM`, `Dealkr commission on repair ${r.code}`],
    ]) {
      if (!amount) continue
      if ((await client.query('SELECT 1 FROM settlement_ledger WHERE idempotency_key = $1', [key])).rows[0]) continue
      balance = round2(balance + amount)
      await client.query(
        `INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, idempotency_key, reference_type, reference_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'REPAIR', $7)`,
        [vendorId, type, amount, balance, reason, key, requestId])
      posted = true
      if (type === 'COMMISSION' && charge) {
        const upd = await client.query(
          `UPDATE deal_charges SET commission_status = 'PAID', commission_paid_at = NOW(), updated_at = NOW()
            WHERE id = $1 AND commission_status = 'DUE' RETURNING id`, [charge.id])
        if (upd.rows[0]) await addChargeEvent(client, charge.id, 'COMMISSION_PAID', commission, null, 'Taken from the customer\'s in-app repair payment')
      }
    }
    if (!posted) return null
    await moveLedgerToWallet(client, vendorId, round2(gross - commission), {
      key: `repair:${requestId}`, sourceId: requestId, description: `Repair ${r.code}`, orderRef: r.code })
    await client.query(
      `UPDATE repair_requests SET commission_amount = COALESCE($2, commission_amount), vendor_payable = $3 WHERE id = $1`,
      [requestId, commission || null, round2(gross - commission)])
    return { vendorId, code: r.code, gross, commission, net: round2(gross - commission) }
  })
  if (out) {
    logger.info({ requestId, ...out }, 'repair payment posted to the shop wallet')
    pingVendors([out.vendorId], {
      kind: 'repair', push: true, title: `${inr(out.net)} added to your Dealkr wallet`,
      body: out.commission > 0
        ? `${out.code}: customer paid ${inr(out.gross)} in the app. Dealkr commission ${inr(out.commission)} is taken off.`
        : `${out.code}: customer paid ${inr(out.gross)} in the app.`,
      data: { requestId, jobId: requestId, event: 'repair:payout' },
    })
  }
  return out
}

/** After the hand-over commits: a payout problem must never undo the completion (it can be re-run safely). */
export const payShopForRepairSafe = (requestId) => payShopForRepair(requestId)
  .catch((err) => { logger.error({ err: err.message, requestId }, 'repair payout to the shop wallet failed'); return null })
