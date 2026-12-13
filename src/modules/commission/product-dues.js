/**
 * What a vendor still owes Dealkr on a product order, kept in the shared vendor dues (deal_charges).
 * All functions take the caller's transaction client.
 *
 * @module modules/commission/product-dues
 */

const DAYS_TO_PAY = 7
const round2 = (n) => Number(Number(n || 0).toFixed(2))

/** Record a shortfall once per order. Calling it again for the same order changes nothing. */
export async function recordProductDue(client, { orderRef, vendorId, code, title, orderAmount, amount }) {
  const due = round2(amount)
  if (!(due > 0) || !vendorId) return null
  const { rows } = await client.query(
    `INSERT INTO deal_charges (section, deal_id, vendor_id, deal_code, title, accepted_amount, rules, lead_fee, lead_status,
                               commission_base, commission_amount, commission_status, commission_due_at, completed_at)
     VALUES ('PRODUCT', $1, $2, $3, $4, $5, $6::jsonb, 0, 'FREE', $5, $7, 'DUE', NOW() + ($8 || ' days')::interval, NOW())
     ON CONFLICT (deal_id, vendor_id) DO NOTHING RETURNING id`,
    [orderRef, vendorId, String(code).slice(0, 40), String(title || '').slice(0, 200), round2(orderAmount), JSON.stringify({ graceDays: DAYS_TO_PAY }), due, String(DAYS_TO_PAY)])
  if (!rows[0]) return null
  await client.query(`INSERT INTO deal_charge_events (charge_id, action, amount) VALUES ($1, 'COMMISSION_DUE', $2)`, [rows[0].id, due])
  return rows[0].id
}

/**
 * A refunded order no longer owes its share of an unpaid due. Returns the amount taken off, which the caller
 * debits from the ledger instead (the vendor still holds the cash the customer is being refunded).
 */
export async function reverseProductDue(client, orderRef, vendorId, fraction, note) {
  const { rows } = await client.query(
    `SELECT id, commission_amount FROM deal_charges WHERE section = 'PRODUCT' AND deal_id = $1 AND vendor_id = $2 AND commission_status = 'DUE' FOR UPDATE`,
    [orderRef, vendorId])
  if (!rows[0]) return 0
  const due = Number(rows[0].commission_amount)
  const off = round2(due * Math.min(1, Math.max(0, fraction)))
  if (!(off > 0)) return 0
  const left = round2(due - off)
  await client.query(
    `UPDATE deal_charges SET commission_amount = $2::numeric, commission_status = CASE WHEN $2::numeric > 0 THEN 'DUE' ELSE 'WAIVED' END, updated_at = NOW() WHERE id = $1`,
    [rows[0].id, left])
  await client.query(`INSERT INTO deal_charge_events (charge_id, action, amount, note) VALUES ($1, 'REVERSED_BY_REFUND', $2, $3)`, [rows[0].id, off, note || null])
  return off
}
