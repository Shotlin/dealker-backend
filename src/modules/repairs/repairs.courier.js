/**
 * Courier charges on pickup & delivery repairs: who pays each leg (customer, shop or Dealkr) and how much.
 *
 *  - Rules are edited in the dashboard. The first active rule that fits the repair is copied onto the repair when the
 *    customer books, so a later rule change never touches a repair that is already booked. No rule = Dealkr pays.
 *  - CUSTOMER pays: the amount is fixed when they book, after they have seen it, and never goes up. It sits in
 *    `repair_requests.courier_charge`, on top of the repair price, and is Dealkr's money (never the shop's).
 *  - VENDOR pays: the amount is set when Delhivery is booked (real packed weight) and taken from the shop's Dealkr wallet once
 *    the repair is finished. A shop that sends its own courier has already paid it, so nothing is taken.
 *  - COMPANY pays: nobody is charged; the cost is only recorded for the dashboard.
 *  - Delhivery's price is looked up best effort: when it does not answer, the rule's backup price is used. It never blocks a step.
 *
 * @module modules/repairs/repairs.courier
 */
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { pingVendors } from '../../utils/vendor-live.js'
import { pullWalletToLedger } from '../vendor-wallet/vendor-money.js'
import { money } from './repairs.engine.js'
import { RepairError, addEvent, getSettings, text, tx } from './repairs.service.js'

const LEGS = ['PICKUP', 'DELIVERY']
const PAYERS = ['CUSTOMER', 'VENDOR', 'COMPANY']
const LEG_NAME = { PICKUP: 'pickup', DELIVERY: 'delivery' }
const legOfBooking = (leg) => (leg === 'FORWARD' ? 'DELIVERY' : 'PICKUP')
const bookingLeg = (leg) => (leg === 'DELIVERY' ? 'FORWARD' : 'REVERSE')
const round2 = (n) => Math.round(Number(n) * 100) / 100
const inr = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
/** Booking statuses that prove Delhivery had the parcel, so its charge is real. */
const CARRIED = ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED', 'RTO']
const GRAMS_PER_DEVICE = 400      // same estimate the Delhivery booking starts from

// ── rules (dashboard) ───────────────────────────────────────────────────

const ruleView = (r) => ({
  id: r.id, name: r.name, channel: r.channel, minTotal: r.min_total == null ? null : Number(r.min_total), maxTotal: r.max_total == null ? null : Number(r.max_total),
  pickup: { payer: r.pickup_payer, price: r.pickup_price, amount: Number(r.pickup_amount) },
  delivery: { payer: r.delivery_payer, price: r.delivery_price, amount: Number(r.delivery_amount) },
  isActive: r.is_active, sortOrder: r.sort_order, updatedAt: r.updated_at.toISOString(),
})

const rupee = (v, label, { optional = false } = {}) => {
  if (v == null || v === '') { if (optional) return null; return 0 }
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0 || n > 10_000_000 || Math.abs(round2(n) - n) > 1e-9) throw new RepairError('VALIDATION', `${label} must be 0 or more, with at most 2 decimals`, 422)
  return round2(n)
}

function cleanLeg(input, label) {
  const payer = input?.payer, price = input?.price
  if (!PAYERS.includes(payer)) throw new RepairError('VALIDATION', `${label}: choose who pays`, 422)
  if (!['LIVE', 'FIXED'].includes(price)) throw new RepairError('VALIDATION', `${label}: choose Delhivery price or fixed price`, 422)
  const amount = rupee(input.amount, `${label} price`)
  if (amount > 5000) throw new RepairError('VALIDATION', `${label} price cannot be above ₹5,000`, 422)
  // A zero price would silently make the leg free, so it must be said by choosing "Dealkr pays".
  if (payer !== 'COMPANY' && !(amount > 0)) throw new RepairError('VALIDATION', price === 'FIXED' ? `${label}: enter the fixed price` : `${label}: enter a backup price for when Delhivery does not answer`, 422)
  return { payer, price, amount }
}

function cleanRule(input = {}) {
  const name = text(input.name, 80)
  if (name.length < 2) throw new RepairError('VALIDATION', 'Give the rule a name', 422)
  const channel = input.channel ?? 'ALL'
  if (!['ALL', 'B2C', 'B2B'].includes(channel)) throw new RepairError('VALIDATION', 'Choose which repairs the rule is for', 422)
  const min = rupee(input.minTotal, 'Repair price from', { optional: true }), max = rupee(input.maxTotal, 'Repair price up to', { optional: true })
  if (min != null && max != null && max < min) throw new RepairError('VALIDATION', '"Up to" cannot be below "from"', 422)
  const p = cleanLeg(input.pickup, 'Pickup'), d = cleanLeg(input.delivery, 'Delivery')
  const sort = Number(input.sortOrder ?? 0)
  return [name, channel, min, max, p.payer, p.price, p.amount, d.payer, d.price, d.amount, input.isActive !== false, Number.isInteger(sort) ? sort : 0]
}

export async function listRules() {
  const { rows } = await query('SELECT * FROM repair_courier_rules ORDER BY sort_order, created_at')
  return rows.map(ruleView)
}

export async function createRule(actor, input) {
  const v = cleanRule(input)
  const { rows: [m] } = await query('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM repair_courier_rules')
  v[11] = m.n
  const { rows } = await query(
    `INSERT INTO repair_courier_rules (name, channel, min_total, max_total, pickup_payer, pickup_price, pickup_amount, delivery_payer, delivery_price, delivery_amount, is_active, sort_order, updated_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`, [...v, actor.userId])
  return ruleView(rows[0])
}

export async function updateRule(actor, id, input = {}) {
  const { rows: [cur] } = await query('SELECT * FROM repair_courier_rules WHERE id = $1', [id])
  if (!cur) throw new RepairError('NOT_FOUND', 'Rule not found', 404)
  const v = cleanRule({ ...ruleView(cur), ...input })
  const { rows } = await query(
    `UPDATE repair_courier_rules SET name=$2, channel=$3, min_total=$4, max_total=$5, pickup_payer=$6, pickup_price=$7, pickup_amount=$8, delivery_payer=$9,
            delivery_price=$10, delivery_amount=$11, is_active=$12, sort_order=$13, updated_by=$14, updated_at=NOW() WHERE id=$1 RETURNING *`, [id, ...v, actor.userId])
  return ruleView(rows[0])
}

export async function deleteRule(id) {
  const { rows } = await query('DELETE FROM repair_courier_rules WHERE id = $1 RETURNING id', [id])
  if (!rows[0]) throw new RepairError('NOT_FOUND', 'Rule not found', 404)
  return { deleted: true }
}

/** Save the order the rules are checked in: [id, id, …]. */
export async function orderRules(ids) {
  if (!Array.isArray(ids) || ids.length > 200) throw new RepairError('VALIDATION', 'Send the rule ids in order', 422)
  await query('UPDATE repair_courier_rules r SET sort_order = o.n FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, n) WHERE r.id = o.id', [ids])
  return listRules()
}

/** The rule for a repair, or null (switched off or nothing fits: Dealkr pays). */
async function ruleFor(channel, total) {
  if (!(await getSettings()).courier_charges_enabled) return null
  const { rows } = await query(
    `SELECT * FROM repair_courier_rules WHERE is_active AND channel IN ('ALL', $1) AND (min_total IS NULL OR min_total <= $2) AND (max_total IS NULL OR max_total >= $2)
      ORDER BY sort_order, created_at LIMIT 1`, [channel === 'B2B' ? 'B2B' : 'B2C', Number(total) || 0])
  return rows[0] || null
}

// ── prices ──────────────────────────────────────────────────────────────

/** Delhivery's price for one parcel, or null. Never throws. */
async function livePrice(leg, { shopPin, customerPin, weightGrams }) {
  try {
    const { deliveryRate } = await import('../courier-bookings/courier-bookings.service.js')
    return await deliveryRate({ leg: bookingLeg(leg), shopPin, customerPin, weightGrams })
  } catch (err) {
    logger.warn({ err: err.message, leg }, 'Delhivery price not available')
    return null
  }
}

/** Price one leg: { amount, source }. A live price falls back to the rule's own amount. */
const priced = (mode, ruleAmount, live) => (mode === 'FIXED' ? { amount: round2(ruleAmount), source: 'FIXED' }
  : live > 0 ? { amount: round2(live), source: 'DELHIVERY' } : { amount: round2(ruleAmount), source: 'BACKUP' })

const pinIn = (address) => /(\d{6})\s*$/.exec(String(address || ''))?.[1] || null
const shopPinOf = async (vendorId) => (await query('SELECT pincode FROM shops WHERE vendor_id = $1 ORDER BY created_at LIMIT 1', [vendorId])).rows[0]?.pincode || null

/** What each leg of this repair would cost whom, for one shop and price. null = charges are off or Dealkr pays by default. */
async function planFor(r, vendorId, total, customerPin) {
  const rule = await ruleFor(r.channel, total)
  if (!rule) return null
  const { rows: [{ n }] } = await query('SELECT COUNT(*)::int AS n FROM repair_items WHERE request_id = $1', [r.id])
  const weightGrams = GRAMS_PER_DEVICE * Math.max(1, n)
  const shopPin = await shopPinOf(vendorId)
  const one = async (leg) => {
    const k = leg.toLowerCase()
    const payer = rule[`${k}_payer`], mode = rule[`${k}_price`], ruleAmount = Number(rule[`${k}_amount`])
    if (payer === 'COMPANY') return { leg, payer, mode, ruleAmount, amount: 0, source: null }
    const live = mode === 'LIVE' ? await livePrice(leg, { shopPin, customerPin, weightGrams }) : null
    return { leg, payer, mode, ruleAmount, ...priced(mode, ruleAmount, live) }
  }
  const [pickup, delivery] = await Promise.all(LEGS.map(one))
  return { rule, pickup, delivery, customerTotal: round2([pickup, delivery].filter((x) => x.payer === 'CUSTOMER').reduce((a, x) => a + x.amount, 0)) }
}

const legView = (x) => ({ payer: x.payer, amount: x.amount })

/** Booking screen: what the customer will pay for the courier with this offer. */
export async function customerQuote(actor, requestId, offerId, { addressId } = {}) {
  const { r, offer, pin } = await quoteInput(actor, requestId, offerId, { addressId })
  const plan = await planFor(r, offer.vendor_id, offer.total, pin)
  return plan
    ? { pickup: legView(plan.pickup), delivery: legView(plan.delivery), customerTotal: plan.customerTotal }
    : { pickup: { payer: 'COMPANY', amount: 0 }, delivery: { payer: 'COMPANY', amount: 0 }, customerTotal: 0 }
}

async function quoteInput(actor, requestId, offerId, { addressId, pickupAddress } = {}) {
  const { rows: [r] } = await query('SELECT * FROM repair_requests WHERE id = $1 AND user_id = $2', [requestId, actor.userId])
  if (!r) throw new RepairError('NOT_FOUND', 'Repair request not found', 404)
  const { rows: [offer] } = await query('SELECT * FROM repair_offers WHERE id = $1 AND request_id = $2', [offerId, requestId])
  if (!offer) throw new RepairError('NOT_FOUND', 'Offer not found', 404)
  let pin = null
  if (addressId) pin = (await query('SELECT pincode FROM addresses WHERE id = $1 AND user_id = $2', [addressId, actor.userId])).rows[0]?.pincode
  return { r, offer, pin: pin || pinIn(pickupAddress) || pinIn(r.pickup_address) || r.customer_pincode }
}

/** Shop's quote screen: what the courier will cost the SHOP if it wins at this price. */
export async function shopQuote(vendorId, requestId, total) {
  const { rows: [r] } = await query('SELECT * FROM repair_requests WHERE id = $1', [requestId])
  const plan = r && await planFor(r, vendorId, total, pinIn(r.pickup_address) || r.customer_pincode)
  const shop = plan ? [plan.pickup, plan.delivery].filter((x) => x.payer === 'VENDOR') : []
  return { legs: shop.map((x) => ({ leg: x.leg, amount: x.amount })), total: round2(shop.reduce((a, x) => a + x.amount, 0)) }
}

// ── customer books ──────────────────────────────────────────────────────

/** Work out the charges before the booking transaction opens (Delhivery is asked over the network). */
export async function planSelection(actor, requestId, offerId, input) {
  const { r, offer, pin } = await quoteInput(actor, requestId, offerId, input)
  const plan = await planFor(r, offer.vendor_id, offer.total, pin)
  if (!plan) return null
  const shown = input.courierTotal == null || input.courierTotal === '' ? null : Number(input.courierTotal)
  if (shown != null && Math.abs(shown - plan.customerTotal) > 0.009) {
    throw new RepairError('COURIER_PRICE_CHANGED', plan.customerTotal > 0 ? `The pickup & delivery charge is now ${inr(plan.customerTotal)}. Please check it and confirm again.` : 'Pickup & delivery is now free. Please confirm again.', 409, { customerTotal: plan.customerTotal })
  }
  return { ...plan, seen: shown != null }
}

/** Store the charges on the repair, inside the booking transaction. */
export async function saveSelection(client, requestId, plan) {
  if (!plan) return
  for (const x of [plan.pickup, plan.delivery]) {
    // An app that does not show the charge yet must never surprise the customer with it: Dealkr pays that leg.
    const unseen = x.payer === 'CUSTOMER' && !plan.seen
    const payer = unseen ? 'COMPANY' : x.payer
    await client.query(
      `INSERT INTO repair_courier_charges (request_id, leg, payer, price_mode, rule_id, rule_name, rule_amount, amount, price_source, status, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (request_id, leg) DO NOTHING`,
      [requestId, x.leg, payer, x.mode, plan.rule.id, plan.rule.name, x.ruleAmount, payer === 'CUSTOMER' ? x.amount : 0, payer === 'CUSTOMER' ? x.source : null,
        payer === 'CUSTOMER' ? 'DUE' : 'PLANNED', unseen ? 'Customer was not charged: their app version does not show courier charges' : null])
  }
  await syncCustomerTotal(client, requestId)
}

/** Keep `repair_requests.courier_charge` equal to the customer's live legs. */
const syncCustomerTotal = (client, requestId) => client.query(
  `UPDATE repair_requests r SET courier_charge = COALESCE((SELECT SUM(c.amount) FROM repair_courier_charges c
      WHERE c.request_id = r.id AND c.payer = 'CUSTOMER' AND c.status IN ('DUE', 'PAID')), 0) WHERE r.id = $1`, [requestId])

/** Call after `amount_paid` changes: the courier part of the bill is covered first. */
export const markCustomerPaid = (client, requestId) => client.query(
  `UPDATE repair_courier_charges c SET status = 'PAID', updated_at = NOW() FROM repair_requests r
    WHERE r.id = $1 AND c.request_id = r.id AND c.payer = 'CUSTOMER' AND c.status = 'DUE' AND r.amount_paid >= r.courier_charge`, [requestId])

/** The repair was cancelled: nobody is charged. */
export async function voidCharges(client, requestId) {
  await client.query(`UPDATE repair_courier_charges SET status = 'CANCELLED', shop_owes = 0, updated_at = NOW() WHERE request_id = $1 AND status IN ('PLANNED', 'DUE')`, [requestId])
  await syncCustomerTotal(client, requestId)
}

// ── the parcel is booked / cancelled with Delhivery ─────────────────────

/** Record the parcel on its leg and, when the shop pays, set what it owes. Safe to call again for the same booking. */
export async function onBooked(b, { shopPin, customerPin }) {
  const leg = legOfBooking(b.leg)
  const live = await livePrice(leg, { shopPin, customerPin, weightGrams: b.weight_grams })
  await tx(async (client) => {
    await client.query('SELECT 1 FROM repair_requests WHERE id = $1 FOR UPDATE', [b.order_id])
    await client.query(`INSERT INTO repair_courier_charges (request_id, leg, payer) VALUES ($1,$2,'COMPANY') ON CONFLICT (request_id, leg) DO NOTHING`, [b.order_id, leg])
    const { rows: [c] } = await client.query('SELECT * FROM repair_courier_charges WHERE request_id = $1 AND leg = $2 FOR UPDATE', [b.order_id, leg])
    const shopPays = c.payer === 'VENDOR' && ['PLANNED', 'DUE', 'NOT_USED'].includes(c.status) && !c.shop_paid_at
    const p = shopPays ? priced(c.price_mode, c.rule_amount, live) : { amount: Number(c.amount), source: c.price_source }
    const status = shopPays ? 'DUE' : c.payer === 'COMPANY' ? 'COVERED' : c.status
    await client.query(
      `UPDATE repair_courier_charges SET booking_id = $2, awb = $3, weight_grams = $4, courier_cost = $5, amount = $6, price_source = $7, status = $8, shop_owes = $9, updated_at = NOW() WHERE id = $1`,
      [c.id, b.id, b.awb, b.weight_grams, live, p.amount, p.source, status, shopPays ? p.amount : c.shop_owes])
  })
}

/** The Delhivery parcel was cancelled before it was collected: that cost is gone; a new booking sets it again. */
export const onBookingCancelled = (b) => query(
  `UPDATE repair_courier_charges SET booking_id = NULL, awb = NULL, weight_grams = NULL, courier_cost = NULL, updated_at = NOW(),
          status = CASE WHEN payer IN ('VENDOR', 'COMPANY') AND status IN ('DUE', 'COVERED') THEN 'PLANNED' ELSE status END,
          amount = CASE WHEN payer = 'VENDOR' AND shop_paid_at IS NULL THEN 0 ELSE amount END,
          shop_owes = CASE WHEN payer = 'VENDOR' AND shop_paid_at IS NULL THEN 0 ELSE shop_owes END
    WHERE booking_id = $1`, [b.id])

/** Before booking: tells the shop who pays this parcel and how much, for the weight it typed. */
export async function chargeForBooking(requestId, leg, { shopPin, customerPin, weightGrams }) {
  const { rows: [c] } = await query('SELECT * FROM repair_courier_charges WHERE request_id = $1 AND leg = $2', [requestId, legOfBooking(leg)])
  if (!c || c.status === 'CANCELLED') return null
  if (c.payer !== 'VENDOR') return { payer: c.payer, amount: null }
  if (c.status === 'WAIVED') return { payer: 'COMPANY', amount: null }
  if (c.booking_id) return { payer: 'VENDOR', amount: Number(c.amount) }
  if (c.price_mode === 'LIVE' && !(weightGrams >= 50)) return { payer: 'VENDOR', amount: null }
  const live = c.price_mode === 'LIVE' ? await livePrice(legOfBooking(leg), { shopPin, customerPin, weightGrams }) : null
  return { payer: 'VENDOR', amount: priced(c.price_mode, c.rule_amount, live).amount }
}

// ── the repair is finished: settle with the shop ────────────────────────

/** Close the legs of a finished repair and work out what the shop owes Dealkr. Safe to run twice. */
export async function closeCharges(requestId) {
  await tx(async (client) => {
    const { rows: [r] } = await client.query('SELECT * FROM repair_requests WHERE id = $1 FOR UPDATE', [requestId])
    if (!r || r.status !== 'COMPLETED') return
    // a leg Delhivery never carried: the shop sent its own courier and paid it directly
    await client.query(`UPDATE repair_courier_charges SET status = 'NOT_USED', updated_at = NOW() WHERE request_id = $1 AND status = 'PLANNED'`, [requestId])
    // Booked with Delhivery, then switched to another courier: Delhivery never carried it, so that charge and cost are not real.
    await client.query(
      `UPDATE repair_courier_charges c SET courier_cost = NULL, updated_at = NOW(),
              status = CASE WHEN c.payer = 'CUSTOMER' THEN c.status ELSE 'NOT_USED' END,
              amount = CASE WHEN c.payer = 'VENDOR' THEN 0 ELSE c.amount END, shop_owes = CASE WHEN c.payer = 'VENDOR' THEN 0 ELSE c.shop_owes END
        WHERE c.request_id = $1 AND c.booking_id IS NOT NULL AND c.shop_paid_at IS NULL AND c.status IN ('DUE', 'PAID', 'COVERED')
          AND NOT EXISTS (SELECT 1 FROM courier_bookings b WHERE b.id = c.booking_id AND b.status = ANY($2))
          AND (SELECT e.meta->>'partner' FROM repair_events e WHERE e.request_id = $1 AND e.kind = CASE c.leg WHEN 'PICKUP' THEN 'PICKUP_CREATED' ELSE 'DELIVERY_CREATED' END
                ORDER BY e.id DESC LIMIT 1) IS DISTINCT FROM 'DELHIVERY'`, [requestId, CARRIED])
    await markCustomerPaid(client, requestId)
    // Courier money the customer handed to the shop (cash / UPI the shop recorded) belongs to Dealkr.
    const { rows: legs } = await client.query(`SELECT * FROM repair_courier_charges WHERE request_id = $1 AND payer = 'CUSTOMER' AND status = 'PAID' ORDER BY leg DESC FOR UPDATE`, [requestId])
    if (!legs.length || legs.some((c) => c.shop_paid_at || Number(c.shop_owes) > 0)) return
    const { rows: [cash] } = await client.query(
      `SELECT COALESCE(SUM(p.amount), 0) AS n FROM repair_payments p WHERE p.request_id = $1 AND p.kind <> 'REFUND'
          AND p.idempotency_key NOT LIKE 'rzp-%' AND p.idempotency_key NOT LIKE 'wallet-%'
          AND EXISTS (SELECT 1 FROM vendor_users vu WHERE vu.user_id = p.recorded_by AND vu.vendor_id = $2)`, [requestId, r.assigned_vendor_id])
    const { rows: [app] } = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS n FROM repair_payments WHERE request_id = $1 AND kind <> 'REFUND' AND (idempotency_key LIKE 'rzp-%' OR idempotency_key LIKE 'wallet-%')`, [requestId])
    const paidOut = shopShare(Number(app.n), r)
    let over = Math.min(money.paise(r.courier_charge), Math.max(0, money.paise(cash.n) + money.paise(paidOut) - money.paise(r.approved_total)))
    for (const c of legs) {
      const part = Math.min(over, money.paise(c.amount))
      if (part <= 0) continue
      over -= part
      await client.query('UPDATE repair_courier_charges SET shop_owes = $2, updated_at = NOW() WHERE id = $1', [c.id, money.rupees(part)])
    }
  })
}

/** The shop's part of what the customer paid in the app: courier charges come off first, and never more than the repair price. */
export const shopShare = (inApp, r) => round2(Math.min(Math.max(0, inApp - (Number(r.courier_charge) || 0)), Number(r.approved_total) || 0))

/** Take one leg's money from the shop's Dealkr wallet. Not enough in the wallet: it stays due and is tried again. */
async function collectOne(id) {
  return tx(async (client) => {
    const { rows: [c] } = await client.query('SELECT * FROM repair_courier_charges WHERE id = $1 FOR UPDATE', [id])
    if (!c || c.shop_paid_at || !(Number(c.shop_owes) > 0) || ['WAIVED', 'CANCELLED'].includes(c.status)) return null
    const { rows: [r] } = await client.query('SELECT id, code, status, assigned_vendor_id FROM repair_requests WHERE id = $1', [c.request_id])
    if (r?.status !== 'COMPLETED' || !r.assigned_vendor_id) return null
    // the shop pays only for a parcel Delhivery really carried (a late scan is picked up by the next try)
    if (c.payer === 'VENDOR' && !(await client.query('SELECT 1 FROM courier_bookings WHERE id = $1 AND status = ANY($2)', [c.booking_id, CARRIED])).rows[0]) return null
    const owed = round2(c.shop_owes), vendorId = r.assigned_vendor_id
    const why = c.payer === 'VENDOR' ? `${r.code}: ${LEG_NAME[c.leg]} courier charge` : `${r.code}: ${LEG_NAME[c.leg]} charge you collected from the customer`
    const got = await pullWalletToLedger(client, vendorId, owed, { key: `repair-courier:${c.id}`, description: why })
    if (got < owed) throw Object.assign(new Error('wallet too low'), { code: 'WALLET_LOW' })   // rolls back the partial pull
    const { rows: [b] } = await client.query('SELECT COALESCE(SUM(amount), 0) AS b FROM settlement_ledger WHERE vendor_id = $1', [vendorId])
    await client.query(
      `INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, idempotency_key, reference_type, reference_id)
       VALUES ($1, 'LOGISTICS', $2, $3, $4, $5, 'REPAIR', $6)`, [vendorId, -owed, round2(Number(b.b) - owed), why, `repair:${r.id}:COURIER:${c.leg}`, r.id])
    await client.query(`UPDATE repair_courier_charges SET shop_paid_at = NOW(), status = 'PAID', updated_at = NOW() WHERE id = $1`, [c.id])
    return { vendorId, requestId: r.id, why, owed }
  }).catch((err) => { if (err.code === 'WALLET_LOW') return null; throw err })
}

/** Collect what shops owe on finished repairs (one repair, or everything still open). Returns how many legs were paid. */
export async function collectFromShops({ requestId = null, limit = 50 } = {}) {
  const { rows } = await query(
    `SELECT c.id FROM repair_courier_charges c JOIN repair_requests r ON r.id = c.request_id
      WHERE c.shop_owes > 0 AND c.shop_paid_at IS NULL AND c.status NOT IN ('WAIVED', 'CANCELLED') AND r.status = 'COMPLETED' AND ($1::uuid IS NULL OR r.id = $1)
        AND (c.payer <> 'VENDOR' OR EXISTS (SELECT 1 FROM courier_bookings b WHERE b.id = c.booking_id AND b.status = ANY($3)))
        AND EXISTS (SELECT 1 FROM vendor_users vu JOIN wallets w ON w.user_id = vu.user_id WHERE vu.vendor_id = r.assigned_vendor_id AND vu.role = 'VENDOR_OWNER' AND w.balance >= c.shop_owes)
      ORDER BY c.updated_at LIMIT $2`, [requestId, limit, CARRIED])
  let done = 0
  for (const { id } of rows) {
    try {
      const o = await collectOne(id)
      if (!o) continue
      done++
      pingVendors([o.vendorId], { kind: 'repair', push: true, title: `${inr(o.owed)} taken from your Dealkr wallet`, body: o.why, data: { requestId: o.requestId, jobId: o.requestId, event: 'repair:courier_charge' } })
    } catch (err) { logger.error({ err: err.message, chargeId: id }, 'repair courier charge could not be collected') }
  }
  return done
}

/** After the hand-over (and the shop's payout). A money problem here never undoes the completed repair; the poller retries. */
export const settleCourierSafe = async (requestId) => {
  try { await closeCharges(requestId); await collectFromShops({ requestId }) } catch (err) { logger.error({ err: err.message, requestId }, 'repair courier settlement failed') }
}

// ── views ───────────────────────────────────────────────────────────────

/** The charges of one repair as each side may see them. */
export async function chargesView(requestId, actorKind) {
  const { rows } = await query('SELECT * FROM repair_courier_charges WHERE request_id = $1 ORDER BY leg DESC', [requestId])   // PICKUP first
  if (!rows.length) return null
  const one = (leg) => {
    const c = rows.find((x) => x.leg === leg)
    if (!c || c.status === 'CANCELLED') return null
    const base = { payer: c.status === 'WAIVED' ? 'COMPANY' : c.payer, status: c.status }
    if (actorKind === 'ADMIN') return { ...base, ...adminView(c), payer: c.payer }
    // a customer never learns what the shop pays, and the other way round only the total the customer owes is shown to the shop
    if (actorKind === 'CUSTOMER') return { payer: base.payer === 'CUSTOMER' ? 'CUSTOMER' : 'COMPANY', amount: base.payer === 'CUSTOMER' ? Number(c.amount) : 0, status: base.payer === 'CUSTOMER' ? c.status : 'COVERED' }
    return { ...base, amount: base.payer === 'COMPANY' ? 0 : Number(c.amount), shopOwes: c.status === 'WAIVED' ? 0 : Number(c.shop_owes), shopPaid: Boolean(c.shop_paid_at) }
  }
  return { pickup: one('PICKUP'), delivery: one('DELIVERY') }
}

const adminView = (c) => ({
  id: c.id, leg: c.leg, payer: c.payer, priceMode: c.price_mode, priceSource: c.price_source, ruleName: c.rule_name, amount: Number(c.amount),
  courierCost: c.courier_cost == null ? null : Number(c.courier_cost), weightGrams: c.weight_grams, awb: c.awb, status: c.status,
  shopOwes: Number(c.shop_owes), shopPaidAt: c.shop_paid_at?.toISOString() ?? null, note: c.note, createdAt: c.created_at.toISOString(),
})

const LIVE = `c.status NOT IN ('CANCELLED')`

/** Dashboard: every leg with who pays, what Delhivery charged and what came in, plus the totals for the same filter. */
export async function listCharges({ page = 1, limit = 25, payer = '', status = '', leg = '', q = '', from = '', to = '' } = {}) {
  const params = [], where = ['TRUE']
  const add = (sql, v) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)) }
  if (PAYERS.includes(payer)) add('c.payer = ?', payer)
  if (LEGS.includes(leg)) add('c.leg = ?', leg)
  if (status === 'SHOP_DUE') where.push(`c.shop_owes > 0 AND c.shop_paid_at IS NULL AND ${LIVE} AND c.status <> 'WAIVED'`)
  else if (['PLANNED', 'DUE', 'PAID', 'WAIVED', 'COVERED', 'NOT_USED', 'CANCELLED'].includes(status)) add('c.status = ?', status)
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) add(`c.created_at >= (?::date)::timestamp AT TIME ZONE 'Asia/Kolkata'`, from)
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) add(`c.created_at < (?::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'`, to)
  if (text(q, 80)) add('(r.code ILIKE ? OR r.customer_name ILIKE ? OR v.name ILIKE ? OR c.awb ILIKE ?)', `%${text(q, 80)}%`)
  const src = `FROM repair_courier_charges c JOIN repair_requests r ON r.id = c.request_id LEFT JOIN vendors v ON v.id = r.assigned_vendor_id WHERE ${where.join(' AND ')}`
  const lim = Math.min(100, Math.max(1, Number(limit) || 25)), pg = Math.max(1, Number(page) || 1)
  const [{ rows }, { rows: [s] }] = await Promise.all([
    query(`SELECT c.*, r.code, r.status AS repair_status, r.channel, r.customer_name, v.name AS vendor_name ${src} ORDER BY c.created_at DESC, c.leg DESC LIMIT ${lim} OFFSET ${(pg - 1) * lim}`, params),
    query(`SELECT COUNT(*)::int AS total,
                  COALESCE(SUM(c.courier_cost) FILTER (WHERE ${LIVE}), 0) AS cost, COUNT(*) FILTER (WHERE c.booking_id IS NOT NULL AND c.courier_cost IS NULL)::int AS cost_unknown,
                  COALESCE(SUM(c.amount) FILTER (WHERE c.payer = 'CUSTOMER' AND c.status = 'PAID'), 0) AS customer_paid,
                  COALESCE(SUM(c.amount) FILTER (WHERE c.payer = 'CUSTOMER' AND c.status = 'DUE'), 0) AS customer_due,
                  COALESCE(SUM(c.amount) FILTER (WHERE c.payer = 'VENDOR' AND c.status = 'PAID'), 0) AS shop_paid,
                  COALESCE(SUM(c.shop_owes) FILTER (WHERE c.shop_paid_at IS NULL AND c.status NOT IN ('WAIVED', 'CANCELLED')), 0) AS shop_due ${src}`, params),
  ])
  const collected = Number(s.customer_paid) + Number(s.shop_paid)
  return {
    items: rows.map((c) => ({ ...adminView(c), requestId: c.request_id, code: c.code, repairStatus: c.repair_status, channel: c.channel, customer: c.customer_name, shop: c.vendor_name })),
    total: s.total, page: pg, pages: Math.max(1, Math.ceil(s.total / lim)),
    summary: { courierCost: Number(s.cost), costUnknown: s.cost_unknown, customerPaid: Number(s.customer_paid), customerDue: Number(s.customer_due), shopPaid: Number(s.shop_paid), shopDue: Number(s.shop_due), dealkrPaid: round2(Number(s.cost) - collected) },
  }
}

/** Finance: let a charge go (WAIVE), or record that the shop paid it outside the wallet (RECEIVED). */
export async function adminAction(actor, id, { action, note } = {}) {
  const why = text(note, 300)
  if (!['WAIVE', 'RECEIVED'].includes(action)) throw new RepairError('VALIDATION', 'Unknown action', 422)
  if (why.length < 3) throw new RepairError('VALIDATION', 'Write a short reason', 422)
  const { rows: [ref] } = await query('SELECT request_id FROM repair_courier_charges WHERE id = $1', [id])
  if (!ref) throw new RepairError('NOT_FOUND', 'Charge not found', 404)
  await tx(async (client) => {
    await client.query('SELECT 1 FROM repair_requests WHERE id = $1 FOR UPDATE', [ref.request_id])   // same lock order as payments
    const { rows: [c] } = await client.query('SELECT * FROM repair_courier_charges WHERE id = $1 FOR UPDATE', [id])
    const shopOpen = Number(c.shop_owes) > 0 && !c.shop_paid_at && !['WAIVED', 'CANCELLED'].includes(c.status)
    if (action === 'RECEIVED') {
      if (!shopOpen) throw new RepairError('INVALID_STATE', 'The shop owes nothing on this charge', 409)
      await client.query(`UPDATE repair_courier_charges SET shop_paid_at = NOW(), status = 'PAID', note = $2, updated_by = $3, updated_at = NOW() WHERE id = $1`, [id, why, actor.userId])
    } else {
      const open = c.payer === 'CUSTOMER' ? c.status === 'DUE' : c.payer === 'VENDOR' && (shopOpen || c.status === 'PLANNED')
      if (!open) throw new RepairError('INVALID_STATE', 'Only a charge that is not paid yet can be waived', 409)
      await client.query(`UPDATE repair_courier_charges SET status = 'WAIVED', shop_owes = 0, note = $2, updated_by = $3, updated_at = NOW() WHERE id = $1`, [id, why, actor.userId])
      await syncCustomerTotal(client, c.request_id)
    }
    await addEvent(client, c.request_id, 'COURIER_CHARGE', action === 'WAIVE' ? `Dealkr removed the ${LEG_NAME[c.leg]} charge` : `Shop paid the ${LEG_NAME[c.leg]} charge`, actor, { meta: { chargeId: id, note: why } })
  })
  return { id, done: true }
}
