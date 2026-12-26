import { ensureUnits, reserveUnits, attachOrder, releaseForOrder, setOrderUnits, orderUnits, releaseNos, deviceReports, maskImei } from '../listing-units/units.service.js'
import { resolveRule } from '../commission/commission.engine.js'
import { recordProductDue } from '../commission/product-dues.js'
import { moveLedgerToWallet, pullWalletToLedger, holdState } from '../vendor-wallet/vendor-money.js'
import { createCharge, reconcileDeal } from '../deal-fees/deal-fees.service.js'
import { redactContacts } from '../../utils/contact-redact.js'
import { HIDDEN_BUYER, cleanOrderText, cleanRequirement, demandFeesOn, lockedOrders, maskRequirements, orderLeadFee, orderLock } from './demand-lock.js'
import { NOT_CONFIRMED, payableOnly } from './demand-pay.js'
import { pingVendors } from '../../utils/vendor-live.js'
import { assertImeisRecorded } from '../order-labels/device-ids.js'
import { assertLabelsDownloaded } from '../order-labels/order-labels.service.js'
import { assertPackingProof } from '../packing-proofs/packing-proofs.service.js'
import { quoteDevicePrices, sumDevicePrices, validateQuoteDevices } from './quote-devices.js'
import crypto from 'node:crypto'
import { query, getClient } from '../../config/database.js'
import { razorpay, getRazorpayKeyId, getRazorpayKeySecret } from '../../config/razorpay.js'
import { logger } from '../../config/logger.js'
import { NotificationsRepository } from '../notifications/notifications.repository.js'
import { sendPush } from '../../utils/pushNotification.js'
import { VENDOR_ALERTS, VENDOR_GENERAL } from '../../utils/alert-profiles.js'
import { BULK_FROM, demandTags, matchInventory, modelKey, parseStorage } from './demand.match.js'
import { assertInvoiceAttached, stripInvoicePath } from '../invoices/order-invoice.js'
import { lineAdvance } from '../partial-payment/partial-payment.service.js'
import { markCartConverted } from '../abandoned-carts/abandoned-carts.hooks.js'

const err = (statusCode, message, code = 'B2B_ERROR', extra = {}) => Object.assign(new Error(message), { statusCode, code, ...extra })
const round2 = (n) => Math.round(Number(n) * 100) / 100
const SELLER_ELIGIBLE = ['ACTIVE', 'VERIFIED']
const paise = (n) => Math.round(round2(n) * 100)
const quoteWithTotal = (quote) => ({
  ...quote,
  total: quote.device_prices ? sumDevicePrices(quote.device_prices) : round2(Number(quote.unit_price) * quote.quantity_offered),
})

const orderAmount = (order, quantity, fromEnd = false) => {
  if (quantity === 0) return 0
  if (quantity === order.quantity) return Number(order.subtotal)
  if (!order.device_prices) return round2(Number(order.unit_price) * quantity)
  return sumDevicePrices(fromEnd ? order.device_prices.slice(-quantity) : order.device_prices.slice(0, quantity))
}

/** The advance part of an order's money: the advance when it was paid partially, else the full amount. */
const advanceShare = (order, quantity, fromEnd = false) => {
  const full = orderAmount(order, quantity, fromEnd)
  const adv = order.advance_amount == null ? null : Number(order.advance_amount)
  const sub = Number(order.subtotal)
  return adv != null && adv > 0 && adv < sub ? round2(full * adv / sub) : full
}
/** True when the buyer paid the balance inside the app (so Dealkr holds it too). DIRECT = paid to the seller outside the app. */
const balanceInApp = (order) => ['RAZORPAY', 'WALLET'].includes(order.balance_paid_method)
/** The balance part held in escrow (only when it was paid in the app). */
const balanceShare = (order, quantity, fromEnd = false) =>
  balanceInApp(order) ? round2(orderAmount(order, quantity, fromEnd) - advanceShare(order, quantity, fromEnd)) : 0
/** What escrow actually holds for an order: the advance (+ the balance when it was paid in the app), else the full amount. */
const paidShare = (order, quantity, fromEnd = false) => round2(advanceShare(order, quantity, fromEnd) + balanceShare(order, quantity, fromEnd))
const BALANCE_PAYABLE_STATUSES = ['PAID', 'PACKED', 'DISPATCHED', 'DELIVERED']

/** Advance per PENDING order from the listing's partial rule (no rule = pay the full amount). Map<orderId, advance>. */
async function advances(db, orders) {
  const out = new Map()
  const ids = orders.map((o) => o.quote_id).filter(Boolean)
  const rules = new Map()
  if (ids.length) {
    const { rows } = await db.query(
      `SELECT q.id, sp.partial_payment_enabled AS enabled, sp.partial_type AS type, sp.partial_value AS value
         FROM b2b_quotes q JOIN shop_products sp ON sp.id = q.listing_id WHERE q.id = ANY($1::uuid[])`, [ids])
    for (const r of rows) rules.set(r.id, { enabled: r.enabled, type: r.type, value: Number(r.value) })
  }
  for (const o of orders) {
    const sub = Number(o.subtotal)
    if (o.direct) { out.set(o.id, sub); continue }   // a demand deal is always paid in full
    const adv = lineAdvance(rules.get(o.quote_id), sub, Number(o.quantity))
    out.set(o.id, adv > 0 && adv < sub ? adv : sub)
  }
  return out
}

/** The offered devices of a quote with their QC, for the buyer (and admin) to compare before choosing. */
async function offeredDevices(quote) {
  if (!quote.listing_id || !quote.unit_nos?.length) return []
  const prices = new Map(quote.device_prices?.map((device) => [device.unit_no, device.unit_price]))
  const awarded = new Set(quote.awarded_unit_nos || [])
  return (await deviceReports(quote.listing_id, quote.unit_nos)).map((device) => ({
    ...device, unit_price: prices.get(device.unit_no) ?? Number(quote.unit_price), awarded: awarded.has(device.unit_no),
  }))
}

// Cancelled orders keep their price snapshots for history and free their selections for any later award.
const awardedDeviceNos = `ARRAY(SELECT (d->>'unit_no')::int FROM b2b_orders o
  CROSS JOIN LATERAL jsonb_array_elements(o.device_prices) d WHERE o.quote_id=q.id AND o.status<>'CANCELLED')`
export const onlinePaymentsReady = () => Boolean(razorpay && getRazorpayKeyId() && getRazorpayKeySecret())
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b))
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COND = ['NEW', 'OPEN_BOX', 'REFURBISHED', 'USED_LIKE_NEW', 'USED_GOOD', 'USED_FAIR']
const DISPLAY_PREFS = ['ANY', 'ORIGINAL', 'GRADE_AB']
const FULFILMENT_PREFS = ['ANY', 'PICKUP', 'DELIVERY']
const PAY_METHODS_VENDOR = ['WALLET']
const OPEN_ORDER_STATUSES = ['PENDING_PAYMENT', 'PAID', 'PACKED', 'DISPATCHED', 'DELIVERED', 'DISPUTED']

const inr = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
const priceRange = (r) => {
  const lo = r.target_price != null ? Number(r.target_price) : null
  const hi = r.target_price_max != null ? Number(r.target_price_max) : null
  if (lo != null && hi != null && hi !== lo) return `${inr(lo)}–${inr(hi)}`
  return lo != null ? inr(lo) : hi != null ? inr(hi) : null
}

async function event(client, requirementId, orderId, type, actor, note = null) {
  await client.query(
    `INSERT INTO b2b_events (requirement_id, order_id, type, actor_id, actor_label, note) VALUES ($1,$2,$3,$4,$5,$6)`,
    [requirementId, orderId, type, actor?.userId ?? null, actor?.label ?? null, note])
}

/**
 * In-app notification rows are written inside the caller's transaction; the matching push goes
 * out only after it commits (see `commit`). `push: false` keeps a row in-app only.
 */
async function notifyVendors(client, vendorIds, title, body, data = {}, { push = true } = {}) {
  if (!vendorIds.length) return
  await client.query(
    `INSERT INTO notifications (user_id, title, body, type, data)
     SELECT DISTINCT vu.user_id, $2, $3, 'B2B', $4::jsonb FROM vendor_users vu WHERE vu.vendor_id = ANY($1) AND vu.is_active = true AND vu.deleted_at IS NULL`,
    [vendorIds, title, body, JSON.stringify(data)])
  if (push) (client.__push ||= []).push({ vendorIds, title, body, data })
}

// Wholesale order received / completed ring like a retail order; everything else stays quiet-default.
const B2B_ORDER_RINGS = new Set(['Offer accepted', 'Payment received', 'Payment released', 'Order closed'])

async function pushVendors(items) {
  try {
    const repo = new NotificationsRepository()
    for (const { vendorIds, title, body, data } of items) {
      const { rows } = await query(
        `SELECT DISTINCT user_id FROM vendor_users WHERE vendor_id = ANY($1) AND is_active = true AND deleted_at IS NULL`, [vendorIds])
      for (const { user_id } of rows) {
        for (const t of await repo.getFcmTokens(user_id, 'vendor')) await sendPush(t.token, { title, body, data, ...(B2B_ORDER_RINGS.has(title) ? VENDOR_ALERTS.order : VENDOR_GENERAL) })
      }
    }
  } catch (e) { logger.warn({ err: e }, 'B2B push failed') } // never fail the business action over a push
}

async function commit(client) {
  await client.query('COMMIT')
  const items = client.__push
  client.__push = null
  if (items?.length) setImmediate(() => { pushVendors(items).catch(() => {}) })
  // the banner inside the open app (the inbox row and the push are already taken care of)
  for (const { vendorIds, title, body, data } of items || []) pingVendors(vendorIds, { kind: 'b2b', title, body, data })
}

export async function commissionFor(sellerVendorId, client = { query }, { categoryId = null, productId = null } = {}) {
  const rules = (await client.query(`SELECT * FROM commission_rules WHERE is_active = TRUE`))?.rows || []
  const rule = rules.length ? resolveRule(rules, { vendorId: sellerVendorId, categoryId, productId, channel: 'B2B' }) : null
  if (rule && rule.scope !== 'GLOBAL') return Number(rule.commission_pct)
  const o = await client.query(`SELECT b2b_commission_percent FROM vendors WHERE id = $1`, [sellerVendorId])
  if (o.rows[0]?.b2b_commission_percent != null) return Number(o.rows[0].b2b_commission_percent)
  if (rule) return Number(rule.commission_pct)
  const d = await client.query(`SELECT value FROM app_settings WHERE key = 'b2b_commission_percent'`)
  return d.rows[0] ? Number(d.rows[0].value) : 10
}

/**
 * Marks requirements/quotes whose deadline has passed as EXPIRED.
 *
 * This used to run (two UPDATEs, the second a join over every EXPIRED requirement) on EVERY read — the vendor home
 * alone calls it 3x per refresh, every few seconds, per vendor. The list/summary queries already filter on
 * `response_deadline > NOW()`, so correctness never depended on it running each time; only the stored status label
 * is affected. It now runs at most once per EXPIRE_EVERY_MS per process, and concurrent callers share one run.
 * Under vitest it runs every time so existing expectations about immediate expiry hold.
 */
const EXPIRE_EVERY_MS = Number(process.env.B2B_EXPIRE_EVERY_MS ?? (process.env.VITEST ? 0 : 15000))
let lastExpireAt = 0
let expireRun = null

function expireStale() {
  if (expireRun) return expireRun
  const now = Date.now()
  if (EXPIRE_EVERY_MS > 0 && now - lastExpireAt < EXPIRE_EVERY_MS) return Promise.resolve()
  lastExpireAt = now
  expireRun = (async () => {
    try {
      await query(`UPDATE b2b_requirements SET status='EXPIRED', updated_at=NOW() WHERE status='OPEN' AND response_deadline < NOW() AND quantity_awarded = 0`)
      await query(`UPDATE b2b_quotes q SET status='EXPIRED', updated_at=NOW() FROM b2b_requirements r WHERE r.id=q.requirement_id AND r.status='EXPIRED' AND q.status='SUBMITTED'`)
    } catch (err) {
      lastExpireAt = 0 // let the next read retry
      throw err
    } finally {
      expireRun = null
    }
  })()
  return expireRun
}

// ── Money (vendor settlement ledger = the "Dealkr wallet") ──────────────────

const ledgerBalance = async (client, vendorId) =>
  Number((await client.query(`SELECT COALESCE(SUM(amount),0) AS b FROM settlement_ledger WHERE vendor_id=$1`, [vendorId])).rows[0].b)

/** Appends one signed entry to a vendor's ledger (idempotent on `key`). Caller holds the settlement advisory lock. */
async function ledgerEntry(client, vendorId, amount, { reasonCode, reason, referenceId, key, actorId = null }) {
  if (key && (await client.query(`SELECT 1 FROM settlement_ledger WHERE idempotency_key=$1`, [key])).rows[0]) return false
  const balance = round2(await ledgerBalance(client, vendorId) + amount)
  await client.query(
    `INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, actor_id, idempotency_key, reason_code, reference_type, reference_id)
     VALUES ($1,'ADJUSTMENT',$2,$3,$4,$5,$6,$7,'B2B_ORDER',$8)`,
    [vendorId, amount, balance, reason, actorId, key, reasonCode, referenceId ?? null])
  return true
}

const lockSettlement = (client, vendorId) => client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`settlement:${vendorId}`])

/**
 * Posts commission-split settlement entries into the seller's ledger (idempotent). Dealkr holds only the advance of
 * a part-paid order (the buyer pays the rest to the seller), so the commission on the whole order comes out of it,
 * and anything it cannot cover becomes a vendor due.
 */
async function postSettlement(client, order, qty) {
  const gross = paidShare(order, qty)
  const value = orderAmount(order, qty)
  const full = round2(value * Number(order.commission_percent) / 100)
  const comm = Math.min(full, gross)
  await lockSettlement(client, order.seller_vendor_id)
  let balance = await ledgerBalance(client, order.seller_vendor_id)
  let postedNet = 0
  for (const [type, amount, key] of [['GROSS_SALES', gross, `b2b:${order.id}:GROSS`], ['COMMISSION', -comm, `b2b:${order.id}:COMM`]]) {
    const dupe = await client.query(`SELECT 1 FROM settlement_ledger WHERE idempotency_key=$1`, [key])
    if (dupe.rows[0] || !amount) continue
    postedNet += amount
    balance = round2(balance + amount)
    await client.query(
      `INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6)`,
      [order.seller_vendor_id, type, amount, balance, `B2B order ${order.order_number}`, key])
  }
  await recordProductDue(client, {
    orderRef: order.id, vendorId: order.seller_vendor_id, code: order.order_number, title: 'Commission on a wholesale order',
    orderAmount: value, amount: full - comm,
  })
  // The seller's net goes straight into their wallet (the one balance they see and can withdraw).
  if (postedNet > 0) {
    await moveLedgerToWallet(client, order.seller_vendor_id, round2(postedNet), {
      key: `b2b:${order.id}`, sourceId: order.id, description: `Wholesale order ${order.order_number}`, orderRef: order.order_number })
  }
  return { gross, comm, payable: round2(gross - comm) }
}

/** Money back to the buyer's WALLET when they paid from it, or back to the card / UPI / bank they paid with when it was Razorpay
 *  (admin-recorded offline payments move no money). */
async function refundBuyer(client, order, units, tag) {
  if (!order.buyer_vendor_id) return 0
  let total = 0
  if (order.payment_id) {
    const p = (await client.query(`SELECT method, reference FROM b2b_payments WHERE id=$1`, [order.payment_id])).rows[0]
    const amount = advanceShare(order, units, true)
    if (amount > 0) {
      const key = `b2b:${order.id}:REFUND:${tag}`
      if (p?.method === 'RAZORPAY') {
        await refundOnline(p.reference, amount, key)
        total += amount
      } else if (p?.method === 'WALLET') {
        await lockSettlement(client, order.buyer_vendor_id)
        await ledgerEntry(client, order.buyer_vendor_id, amount, {
          reasonCode: 'B2B_REFUND', reason: `Refund · ${order.order_number}`, referenceId: order.id, key,
        })
        total += amount
      }
    }
  }
  // The balance the buyer paid in the app goes back the way it came (its own idempotency key).
  const bal = balanceShare(order, units, true)
  if (bal > 0) {
    const key = `b2b:${order.id}:BALREFUND:${tag}`
    if (order.balance_paid_method === 'RAZORPAY') await refundOnline(order.balance_payment_ref, bal, key)
    else {
      await lockSettlement(client, order.buyer_vendor_id)
      await ledgerEntry(client, order.buyer_vendor_id, bal, {
        reasonCode: 'B2B_REFUND', reason: `Balance refund · ${order.order_number}`, referenceId: order.id, key,
      })
    }
    total += bal
  }
  return total
}

/** Razorpay refund of part of a payment. Idempotent per `key`, so a retry after a half-finished attempt never pays twice. */
async function refundOnline(paymentId, amount, key) {
  if (!onlinePaymentsReady()) throw err(503, 'Online refunds are not available right now. Please try again shortly.', 'PAYMENTS_UNAVAILABLE')
  try {
    const done = await razorpay.payments.fetchMultipleRefund(paymentId)
    if ((done?.items || []).some((x) => x.notes?.key === key)) return
    await razorpay.payments.refund(paymentId, { amount: paise(amount), notes: { key, kind: 'B2B_REFUND' } })
  } catch (e) {
    if (e?.statusCode && e.code) throw e
    logger.error({ err: e?.error || e?.message, paymentId, key }, 'B2B Razorpay refund failed')
    throw err(502, 'The refund could not be sent to the buyer\'s payment method. Nothing was changed — please try again.', 'REFUND_FAILED')
  }
}

async function finishRequirementIfDone(client, requirementId) {
  const r = (await client.query(`SELECT quantity_needed, quantity_awarded, status FROM b2b_requirements WHERE id=$1`, [requirementId])).rows[0]
  const o = (await client.query(`SELECT status FROM b2b_orders WHERE requirement_id=$1 AND status NOT IN ('CANCELLED')`, [requirementId])).rows
  if (r.quantity_awarded >= r.quantity_needed && o.length && o.every((x) => ['COMPLETED', 'REFUNDED'].includes(x.status))) {
    await client.query(`UPDATE b2b_requirements SET status='COMPLETED', updated_at=NOW() WHERE id=$1`, [requirementId])
  }
  const pays = (await client.query(`SELECT payment_status FROM b2b_orders WHERE requirement_id=$1 AND payment_id IS NOT NULL`, [requirementId])).rows
  if (pays.length) {
    const all = pays.every((p) => p.payment_status !== 'ESCROW_HELD')
    const some = pays.some((p) => p.payment_status === 'RELEASED')
    await client.query(
      `UPDATE b2b_payments SET status=$2 WHERE requirement_id=$1`,
      [requirementId, all ? (pays.every((p) => p.payment_status === 'REFUNDED') ? 'REFUNDED' : 'RELEASED') : some ? 'PARTIALLY_RELEASED' : 'HELD'])
  }
}

// ── Reads ────────────────────────────────────────────────────────────────────

// "iPhone 13" must not borrow the photo of an "iPhone 13 Pro": variant words have to agree both ways.
const VARIANT_SQL = ['pro', 'max', 'plus', 'mini', 'ultra', 'fe', 'lite', 'se']
  .map((w) => `((' ' || r.model_key || ' ') LIKE '% ${w} %') = ((' ' || btrim(regexp_replace(lower(p.name), '[^a-z0-9]+', ' ', 'g')) || ' ') LIKE '% ${w} %')`).join(' AND ')

const REQ_CARD = (extraSelect = '', extraJoin = '') => `
  SELECT r.*, COALESCE(bv.name, 'Dealkr') AS buyer_name, th.thumbnail_url, c.name AS category_name,
         (SELECT COUNT(*)::int FROM b2b_quotes q WHERE q.requirement_id = r.id AND q.status <> 'WITHDRAWN') AS quote_count,
         (SELECT MIN(q.unit_price) FROM b2b_quotes q WHERE q.requirement_id = r.id AND q.status NOT IN ('WITHDRAWN','EXPIRED')) AS best_price,
         (SELECT COALESCE(SUM(q.quantity_offered),0)::int FROM b2b_quotes q WHERE q.requirement_id = r.id AND q.status NOT IN ('WITHDRAWN','EXPIRED')) AS quantity_offered_total
         ${extraSelect}
    FROM b2b_requirements r
    LEFT JOIN vendors bv ON bv.id = r.buyer_vendor_id
    LEFT JOIN categories c ON c.id = r.category_id
    LEFT JOIN LATERAL (
      SELECT p.thumbnail_url FROM products p
       WHERE p.deleted_at IS NULL AND p.thumbnail_url IS NOT NULL AND COALESCE(r.model_key, '') <> ''
         AND (' ' || btrim(regexp_replace(lower(p.name), '[^a-z0-9]+', ' ', 'g')) || ' ') LIKE '% ' || r.model_key || ' %'
         AND ${VARIANT_SQL}
       ORDER BY p.created_at DESC LIMIT 1) th ON true
    ${extraJoin}`

const num = (r) => ({
  ...r,
  target_price: r.target_price != null ? Number(r.target_price) : null,
  target_price_max: r.target_price_max != null ? Number(r.target_price_max) : null,
  best_price: r.best_price != null ? Number(r.best_price) : null,
  tags: demandTags(r),
})

/** The vendor's sellable stock — what a requirement is matched against. */
async function inventoryFor(vendorId, client = { query }) {
  const { rows } = await client.query(
    `SELECT sp.id, p.name, p.brand, p.condition, p.battery_health, p.specifications->>'storage' AS storage, p.thumbnail_url,
            sp.stock_quantity AS stock, COALESCE(sp.sale_price, sp.price) AS price, sp.wholesale_price, sp.sell_b2b, sp.min_order_qty
       FROM shop_products sp JOIN products p ON p.id = sp.product_id
      WHERE p.owner_vendor_id = $1 AND sp.deleted_at IS NULL AND p.deleted_at IS NULL
        AND sp.approval_status = 'APPROVED' AND sp.listing_status = 'ACTIVE' AND sp.stock_quantity > 0
      ORDER BY sp.created_at DESC LIMIT 500`, [vendorId])
  return rows.map((l) => ({
    ...l, stock: Number(l.stock), price: Number(l.price), min_order_qty: Number(l.min_order_qty || 1),
    wholesale_price: l.wholesale_price != null ? Number(l.wholesale_price) : null,
    battery_health: l.battery_health != null ? Number(l.battery_health) : null,
  }))
}

const suggestedUnitPrice = (l) => (l.sell_b2b && l.wholesale_price ? l.wholesale_price : l.price)

function offerState(q) {
  if (!q) return null
  if (q.status === 'SELECTED') return 'ACCEPTED'
  if (q.status === 'PARTIALLY_SELECTED') return 'PARTIAL'
  if (q.status === 'SUBMITTED') return q.buyer_viewed_at ? 'VIEWED' : 'PENDING'
  return q.status // NOT_SELECTED | WITHDRAWN | EXPIRED
}

const OFFER_TABS = {
  pending: `q.status = 'SUBMITTED' AND r.status = 'OPEN'`,
  active: `((q.status = 'SUBMITTED' AND r.status = 'OPEN') OR (q.status IN ('SELECTED','PARTIALLY_SELECTED') AND r.status NOT IN ('COMPLETED','CANCELLED')))`,
  closed: `NOT ((q.status = 'SUBMITTED' AND r.status = 'OPEN') OR (q.status IN ('SELECTED','PARTIALLY_SELECTED') AND r.status NOT IN ('COMPLETED','CANCELLED')))`,
}

const OPEN_FOR_ME = `r.status = 'OPEN' AND r.response_deadline > NOW() AND r.buyer_vendor_id IS DISTINCT FROM $1 AND r.quantity_awarded < r.quantity_needed`


/** Lines of an order, one per device: listed price (from the quoted device prices or unit price), unit no and name when known. */
function expectedDevices(o, units = []) {
  const prices = new Map((o.device_prices || []).map((d) => [d.unit_no, Number(d.unit_price ?? d.price)]))
  const out = []
  for (let i = 0; i < o.quantity; i++) {
    const u = units[i]
    const unitNo = u?.unit_no ?? null
    out.push({ lineNo: i + 1, unitNo, name: u?.product_name || null, imei: u?.imei || null, listedPrice: round2(prices.get(unitNo) ?? Number(o.unit_price)) })
  }
  return out
}

function deviceView(e, saved) {
  return {
    lineNo: e.lineNo, unitNo: e.unitNo, name: e.name, imei: e.imei, listedPrice: e.listedPrice,
    result: saved?.qc_result ?? null, note: saved?.qc_note ?? null, proposedPrice: saved?.proposed_price == null ? null : Number(saved.proposed_price),
    sellerDecision: saved?.seller_decision ?? null, finalPrice: saved?.final_price == null ? null : Number(saved.final_price),
  }
}

const NOT_CONFIRMED_YET = () => err(409, 'The seller has not confirmed yet. We tell you as soon as you can pay.', 'SELLER_NOT_CONFIRMED')
const paidText = (o, r) => (o.direct
  ? `${o.order_number}: the buyer paid ${inr(o.subtotal)}. Dealkr holds it. Pack the devices and create the pickup.`
  : `Payment for ${r.product_name} is secured in escrow — please pack and dispatch`)

/** A paid demand deal is settled: the seller gets the agreed amount, the buyer gets back what was lowered or returned. */
async function releaseHeld(client, o, total, actor) {
  const back = round2(Number(o.subtotal) - total)
  if (back > 0) {
    const p = (await client.query(`SELECT method, reference FROM b2b_payments WHERE id=$1`, [o.payment_id])).rows[0]
    const key = `b2b:${o.id}:REFUND:qc`
    if (p?.method === 'RAZORPAY') await refundOnline(p.reference, back, key)
    else if (p?.method === 'WALLET') {
      await lockSettlement(client, o.buyer_vendor_id)
      await ledgerEntry(client, o.buyer_vendor_id, back, { reasonCode: 'B2B_REFUND', reason: `Refund after the device check · ${o.order_number}`, referenceId: o.id, key })
    }
  }
  const key = `b2b:${o.id}:GROSS`
  await lockSettlement(client, o.seller_vendor_id)
  if (!(await client.query(`SELECT 1 FROM settlement_ledger WHERE idempotency_key=$1`, [key])).rows[0]) {
    const balance = round2(await ledgerBalance(client, o.seller_vendor_id) + total)
    await client.query(`INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, idempotency_key) VALUES ($1,'GROSS_SALES',$2,$3,$4,$5)`,
      [o.seller_vendor_id, total, balance, `Demand order ${o.order_number}`, key])
    await moveLedgerToWallet(client, o.seller_vendor_id, total, { key: `b2b:${o.id}`, sourceId: o.id, description: `Demand order ${o.order_number}`, orderRef: o.order_number })
  }
  await client.query(`UPDATE b2b_orders SET status='COMPLETED', payment_status='RELEASED', released_at=NOW(), released_amount=$2, seller_payable=$2, updated_at=NOW() WHERE id=$1`, [o.id, total])
  await event(client, o.requirement_id, o.id, 'RELEASED', actor, `${inr(total)} paid to the seller${back > 0 ? `, ${inr(back)} returned to the buyer` : ''}`)
  await notifyVendors(client, [o.seller_vendor_id], 'Payment released', `${inr(total)} for ${o.order_number} was added to your wallet`, { orderId: o.id, kind: 'B2B_RELEASED' })
  await notifyVendors(client, [o.buyer_vendor_id].filter(Boolean), 'Order complete', back > 0 ? `${o.order_number}: ${inr(back)} is refunded to you.` : `${o.order_number}: the seller has been paid.`, { orderId: o.id, kind: 'B2B_COMPLETED' })
  await finishRequirementIfDone(client, o.requirement_id)
}

/** Every price is settled: fix the amount to pay. Nothing left to buy → the order closes and the devices go back. */
async function agree(client, o, actor) {
  const sum = (await client.query(`SELECT COALESCE(SUM(final_price),0) AS total, COUNT(*) FILTER (WHERE final_price IS NOT NULL) AS kept FROM b2b_order_devices WHERE order_id=$1`, [o.id])).rows[0]
  const total = round2(Number(sum.total))
  if (Number(sum.kept) === 0) {
    await client.query(`UPDATE b2b_orders SET status='CANCELLED', qc_status='AGREED', final_amount=0, payment_status=$2, cancel_reason='Every device was returned after the check', updated_at=NOW() WHERE id=$1`, [o.id, o.payment_id ? 'REFUNDED' : 'UNPAID'])
    const refunded = o.payment_id ? await refundBuyer(client, o, o.quantity, 'qc') : 0
    await releaseForOrder(client, o.id)
    // Nothing was bought: the offer is withdrawn and the buyer's units are open for new offers again.
    await client.query(
      `UPDATE b2b_quotes SET quantity_awarded = GREATEST(0, quantity_awarded - $2),
              status = CASE WHEN quantity_awarded - $2 > 0 THEN 'PARTIALLY_SELECTED' ELSE 'WITHDRAWN' END, updated_at = NOW() WHERE id = $1`, [o.quote_id, o.quantity])
    await client.query(
      `UPDATE b2b_requirements SET quantity_awarded = GREATEST(0, quantity_awarded - $2), status = CASE WHEN status IN ('AWARDED','IN_FULFILMENT') THEN 'OPEN' ELSE status END,
              response_deadline = GREATEST(response_deadline, NOW() + interval '48 hours'), updated_at = NOW() WHERE id = $1`, [o.requirement_id, o.quantity])
    await event(client, o.requirement_id, o.id, 'ORDER_CANCELLED', actor, 'Every device was returned to the seller after the check')
    await notifyVendors(client, [o.seller_vendor_id, o.buyer_vendor_id].filter(Boolean), 'Order closed', `${o.order_number}: every device goes back to the seller. ${refunded ? `${inr(refunded)} is refunded to the buyer.` : 'Nothing is to be paid.'}`, { orderId: o.id, kind: 'B2B_CANCELLED' })
    return
  }
  await client.query(`UPDATE b2b_orders SET qc_status='AGREED', final_amount=$2, updated_at=NOW() WHERE id=$1`, [o.id, total])
  await event(client, o.requirement_id, o.id, 'PRICE_AGREED', actor, `Final price ${inr(total)}`)
  if (o.payment_id) return releaseHeld(client, o, total, actor)
  await notifyVendors(client, [o.buyer_vendor_id, o.seller_vendor_id].filter(Boolean), 'Price agreed', `${o.order_number}: the final price is ${inr(total)}. The buyer now pays the seller directly.`, { orderId: o.id, kind: 'B2B_PRICE_AGREED' })
}

export const b2b = {
  COND,
  DISPLAY_PREFS,
  FULFILMENT_PREFS,

  // ── Requirements ─────────────────────────────────────────────────────
  async createRequirement(input, actor) {
    const e = []
    if (!input.productName?.trim()) e.push('Product name is required')
    if (!(Number(input.quantity) > 0)) e.push('Quantity must be at least 1')
    if (!input.responseDeadline || new Date(input.responseDeadline) <= new Date()) e.push('Quote deadline must be in the future')
    const lo = input.targetPrice != null ? Number(input.targetPrice) : null
    const hi = input.targetPriceMax != null ? Number(input.targetPriceMax) : null
    if (lo != null && !(lo >= 0)) e.push('Target price must be 0 or more')
    if (hi != null && !(hi > 0)) e.push('Maximum price must be greater than 0')
    if (lo != null && hi != null && hi < lo) e.push('Maximum price cannot be lower than the target price')
    if (input.minBatteryHealth != null && !(Number(input.minBatteryHealth) >= 1 && Number(input.minBatteryHealth) <= 100)) e.push('Battery health must be between 1 and 100')
    if (input.displayPref && !DISPLAY_PREFS.includes(input.displayPref)) e.push('Invalid display preference')
    if (input.fulfilmentPref && !FULFILMENT_PREFS.includes(input.fulfilmentPref)) e.push('Invalid pickup/delivery preference')
    if (input.requiredBy && new Date(input.requiredBy) < new Date(new Date().toDateString())) e.push('Needed-by date cannot be in the past')
    if (e.length) throw err(400, e.join('. '), 'VALIDATION_ERROR')
    if (actor.vendorId) {
      const v = (await query(`SELECT status FROM vendors WHERE id=$1`, [actor.vendorId])).rows[0]
      if (!v || !SELLER_ELIGIBLE.includes(v.status)) throw err(403, 'Your vendor account must be verified to post requirements', 'VENDOR_NOT_ELIGIBLE')
    }
    const productName = input.productName.trim()
    const storage = input.storage?.trim() ? input.storage.trim().toUpperCase().replace(/\s+/g, '') : parseStorage(productName)
    const key = modelKey(productName, input.brand)
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const n = (await client.query(`SELECT nextval('b2b_requirement_seq') n`)).rows[0].n
      const { rows } = await client.query(
        `INSERT INTO b2b_requirements (requirement_number, buyer_vendor_id, posted_by_type, created_by, title, product_name, brand, category_id, condition_pref,
           quantity_needed, target_price, description, delivery_city, delivery_pincode, response_deadline, required_by,
           model_key, storage, target_price_max, min_battery_health, display_pref, fulfilment_pref, is_urgent)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) RETURNING *`,
        [`B2B-${n}`, actor.vendorId ?? null, actor.vendorId && !actor.isAdmin ? 'VENDOR' : actor.isAdmin && !actor.vendorId ? 'ADMIN' : 'VENDOR', actor.userId ?? null,
          input.title?.trim() || `${input.quantity} × ${productName}`, productName, input.brand || null, input.categoryId || null,
          input.conditionPref || 'ANY', Number(input.quantity), lo, input.description || null, input.deliveryCity || null,
          input.deliveryPincode || null, input.responseDeadline, input.requiredBy || null,
          key, storage, hi, input.minBatteryHealth != null ? Number(input.minBatteryHealth) : null, input.displayPref || 'ANY', input.fulfilmentPref || 'ANY', input.isUrgent === true])
      const req = rows[0]
      await event(client, req.id, null, 'POSTED', actor, `${req.quantity_needed} × ${req.product_name}`)

      // Everyone eligible hears about it; vendors holding matching stock get a personal "you can supply this" alert.
      const vendors = (await client.query(`SELECT id FROM vendors WHERE status = ANY($1) AND id IS DISTINCT FROM $2`, [SELLER_ELIGIBLE, actor.vendorId ?? null])).rows.map((v) => v.id)
      const matches = await matchedVendors(client, req, vendors)
      const tags = demandTags(req)
      const range = priceRange(req)
      const data = { requirementId: req.id, kind: 'B2B_REQUIREMENT' }
      const named = redactContacts(req.product_name) // no phone numbers in alerts to sellers
      const generic = vendors.filter((v) => !matches.has(v))
      await notifyVendors(client, generic, tags.includes('URGENT') ? 'Urgent buying requirement' : 'New buying requirement',
        `${req.quantity_needed} × ${named}${range ? ` · ${range}` : ''} — send your offer`, data, { push: tags.includes('URGENT') })
      for (const [vendorId, m] of matches) {
        await notifyVendors(client, [vendorId], `Match found: you have ${m.stock} × ${named}`,
          `A buyer needs ${req.quantity_needed}${range ? ` at ${range}` : ''}. Send your offer now.`, { ...data, match: true, matchStock: m.stock })
      }
      await commit(client)
      return req
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  // ── Wholesale shelf: other vendors' B2B listings, bought directly ────────
  /** Browse verified vendors' wholesale listings (never the caller's own). */
  async wholesaleList(vendorId, { search, brand, condition, category, deals, shopId, ids, sort = 'newest', page = 1, limit = 20 } = {}) {
    const params = [vendorId, SELLER_ELIGIBLE]
    const where = [`sp.sell_b2b = TRUE`, `sp.wholesale_price > 0`, `sp.deleted_at IS NULL`, `p.deleted_at IS NULL`, `sp.approval_status = 'APPROVED'`,
      `sp.listing_status = 'ACTIVE'`, `sp.stock_quantity >= GREATEST(sp.min_order_qty, 1)`, `p.owner_vendor_id IS NOT NULL`, `p.owner_vendor_id <> $1`, `v.status = ANY($2)`, `v.is_active = TRUE`]
    const p_ = (x) => { params.push(x); return `$${params.length}` }
    if (shopId && UUID_RE.test(String(shopId))) where.push(`sp.shop_id = ${p_(String(shopId))}`)
    // Hand-picked listings (the B2B home ads): only these ids, still subject to every eligibility rule above.
    if (Array.isArray(ids)) where.push(`sp.id = ANY(${p_(ids.filter((x) => UUID_RE.test(String(x))))}::uuid[])`)
    if (search) { const s = p_(`%${String(search).slice(0, 80)}%`); where.push(`(p.name ILIKE ${s} OR p.brand ILIKE ${s})`) }
    // A category filter takes in its sub-categories; "deals" keeps only listings with a B2B discount.
    if (category && UUID_RE.test(String(category))) {
      where.push(`p.category_id IN (WITH RECURSIVE t AS (SELECT id FROM categories WHERE id = ${p_(String(category))} UNION ALL SELECT c.id FROM categories c JOIN t ON c.parent_id = t.id) SELECT id FROM t)`)
    }
    if (deals === true || deals === 'true' || deals === '1' || deals === 1) where.push(`sp.b2b_discount_pct > 0`)
    // Facets (brands / conditions on offer) are counted before the brand + condition filters, so the pickers keep every option.
    const facetWhere = where.join(' AND '); const facetParams = [...params]
    if (brand) where.push(`lower(p.brand) = lower(${p_(String(brand).slice(0, 60))})`)
    // `condition` may be one value or a comma list (the app's tabs: Brand new = NEW,OPEN_BOX · Used = USED_*).
    const conds = String(condition || '').split(',').map((c) => c.trim()).filter((c) => COND.includes(c))
    if (conds.length) where.push(`p.condition = ANY(${p_(conds)}::text[])`)
    const order = { price_low: 'sp.wholesale_price ASC', price_high: 'sp.wholesale_price DESC', stock: 'sp.stock_quantity DESC', discount: 'sp.b2b_discount_pct DESC NULLS LAST, sp.created_at DESC' }[sort] || 'sp.created_at DESC'
    const lim = Math.min(50, Math.max(1, Number(limit) || 20)); const off = (Math.max(1, Number(page) || 1) - 1) * lim
    const base = `FROM shop_products sp JOIN products p ON p.id = sp.product_id JOIN vendors v ON v.id = p.owner_vendor_id
                  LEFT JOIN vendor_profiles vp ON vp.vendor_id = v.id WHERE ${where.join(' AND ')}`
    const facetBase = `FROM shop_products sp JOIN products p ON p.id = sp.product_id JOIN vendors v ON v.id = p.owner_vendor_id WHERE ${facetWhere}`
    const [{ rows }, { rows: cnt }, { rows: fb }, { rows: fc }] = await Promise.all([
      query(`SELECT sp.id, p.id AS product_id, p.name, p.brand, p.condition, p.thumbnail_url, p.specifications->>'storage' AS storage, p.battery_health,
                    sp.wholesale_price, sp.min_order_qty AS moq, sp.stock_quantity AS stock, sp.b2b_discount_pct, sp.price AS retail_price, sp.partial_payment_enabled, sp.partial_type, sp.partial_value,
                    v.id AS seller_id, v.name AS seller_name, vp.city AS seller_city, v.avg_rating AS seller_rating
               ${base} ORDER BY ${order} LIMIT ${lim} OFFSET ${off}`, params),
      query(`SELECT COUNT(*)::int AS n ${base}`, params),
      query(`SELECT p.brand AS value, COUNT(*)::int AS n ${facetBase} AND p.brand IS NOT NULL AND p.brand <> '' GROUP BY p.brand ORDER BY n DESC, p.brand LIMIT 40`, facetParams),
      query(`SELECT p.condition AS value, COUNT(*)::int AS n ${facetBase} AND p.condition IS NOT NULL GROUP BY p.condition ORDER BY n DESC`, facetParams),
    ])
    return {
      facets: { brands: fb.map((r) => ({ value: r.value, count: r.n })), conditions: fc.map((r) => ({ value: r.value, count: r.n })) },
      data: rows.map((r) => ({
        id: r.id, product_id: r.product_id, name: r.name, brand: r.brand, condition: r.condition, thumbnail_url: r.thumbnail_url, storage: r.storage,
        battery_health: r.battery_health != null ? Number(r.battery_health) : null, wholesale_price: Number(r.wholesale_price),
        retail_price: r.retail_price != null ? Number(r.retail_price) : null, moq: Number(r.moq || 1), stock: Number(r.stock),
        discount_pct: r.b2b_discount_pct != null ? Number(r.b2b_discount_pct) : null,
        partial: r.partial_payment_enabled && Number(r.partial_value) > 0 ? { type: r.partial_type, value: Number(r.partial_value) } : null,
        seller: { id: r.seller_id, name: r.seller_name, city: r.seller_city || null, rating: r.seller_rating != null ? Number(r.seller_rating) : null },
      })),
      pagination: { page: Number(page) || 1, limit: lim, total: cnt[0].n },
    }
  },

  /**
   * Category tree for the wholesale shelf: only categories (and their parents) that hold at least one listing this
   * vendor could buy, each with the number of such listings (sub-categories rolled up into their parent).
   */
  async wholesaleCategories(vendorId) {
    const [{ rows: counts }, { rows: cats }] = await Promise.all([
      query(`SELECT p.category_id AS id, COUNT(*)::int AS n
               FROM shop_products sp JOIN products p ON p.id = sp.product_id JOIN vendors v ON v.id = p.owner_vendor_id
              WHERE sp.sell_b2b = TRUE AND sp.wholesale_price > 0 AND sp.deleted_at IS NULL AND p.deleted_at IS NULL AND sp.approval_status = 'APPROVED'
                AND sp.listing_status = 'ACTIVE' AND sp.stock_quantity >= GREATEST(sp.min_order_qty, 1) AND p.owner_vendor_id IS NOT NULL
                AND p.owner_vendor_id <> $1 AND v.status = ANY($2) AND v.is_active = TRUE AND p.category_id IS NOT NULL
              GROUP BY p.category_id`, [vendorId, SELLER_ELIGIBLE]),
      query(`SELECT id, name, slug, image_url, parent_id FROM categories WHERE is_active = TRUE ORDER BY sort_order, name`),
    ])
    const own = new Map(counts.map((r) => [r.id, r.n]))
    const byId = new Map(cats.map((c) => [c.id, { id: c.id, name: c.name, slug: c.slug, image_url: c.image_url, count: own.get(c.id) || 0, children: [], parent_id: c.parent_id }]))
    const roots = []
    for (const c of byId.values()) {
      const parent = c.parent_id && byId.get(c.parent_id)
      if (parent) parent.children.push(c); else roots.push(c)
    }
    const roll = (n) => { n.count += n.children.reduce((sum, ch) => sum + roll(ch), 0); n.children = n.children.filter((ch) => ch.count > 0); delete n.parent_id; return n.count }
    roots.forEach(roll)
    return { data: roots.filter((r) => r.count > 0) }
  },

  async wholesaleDetail(vendorId, listingId) {
    const { rows } = await query(
      `SELECT sp.id, p.id AS product_id, p.highlights, p.name, p.brand, p.condition, p.condition_notes, p.description, p.thumbnail_url, p.images, p.specifications, p.warranty_info, p.battery_health,
              sp.wholesale_price, sp.min_order_qty AS moq, sp.stock_quantity AS stock, sp.b2b_discount_pct, sp.b2b_notes, sp.handling_time_days, sp.partial_payment_enabled, sp.partial_type, sp.partial_value,
              v.id AS seller_id, v.name AS seller_name, vp.city AS seller_city, vp.state AS seller_state, v.avg_rating AS seller_rating, v.review_count AS seller_reviews
         FROM shop_products sp JOIN products p ON p.id = sp.product_id JOIN vendors v ON v.id = p.owner_vendor_id LEFT JOIN vendor_profiles vp ON vp.vendor_id = v.id
        WHERE sp.id = $1 AND sp.sell_b2b = TRUE AND sp.wholesale_price > 0 AND sp.deleted_at IS NULL AND p.deleted_at IS NULL AND sp.approval_status = 'APPROVED'
          AND sp.listing_status = 'ACTIVE' AND p.owner_vendor_id IS NOT NULL AND p.owner_vendor_id <> $2 AND v.status = ANY($3)`, [listingId, vendorId, SELLER_ELIGIBLE])
    const r = rows[0]
    if (!r) throw err(404, 'This listing is not available', 'NOT_FOUND')
    return {
      id: r.id, product_id: r.product_id, highlights: r.highlights && typeof r.highlights === 'object' ? r.highlights : {},
      name: r.name, brand: r.brand, condition: r.condition, condition_notes: r.condition_notes, description: r.description, thumbnail_url: r.thumbnail_url,
      images: Array.isArray(r.images) ? r.images : [], specifications: r.specifications || {}, warranty_info: r.warranty_info, battery_health: r.battery_health != null ? Number(r.battery_health) : null,
      wholesale_price: Number(r.wholesale_price), moq: Number(r.moq || 1), stock: Number(r.stock), discount_pct: r.b2b_discount_pct != null ? Number(r.b2b_discount_pct) : null,
      notes: r.b2b_notes, handling_days: r.handling_time_days,
      partial: r.partial_payment_enabled && Number(r.partial_value) > 0 ? { type: r.partial_type, value: Number(r.partial_value) } : null,
      seller: { id: r.seller_id, name: r.seller_name, city: r.seller_city, state: r.seller_state, rating: r.seller_rating != null ? Number(r.seller_rating) : null, reviews: Number(r.seller_reviews || 0) },
    }
  },

  /**
   * Buy a wholesale listing at its listed price. Runs the normal demand flow privately (one requirement, one quote at the
   * listed price, awarded at once) so escrow, dispatch, receipt, disputes and commission all work unchanged. The buyer then
   * pays from the Dealkr wallet via `/requirements/:id/pay`. Nothing is broadcast to other vendors.
   */
  async wholesaleBuy(listingId, quantity, actor, unitNos = null, { expectedUnitPrice = null } = {}) {
    const qty = Number(quantity)
    if (!Number.isInteger(qty) || qty < 1) throw err(400, 'Enter a whole number of units', 'VALIDATION_ERROR')
    const buyer = (await query(`SELECT status FROM vendors WHERE id=$1`, [actor.vendorId])).rows[0]
    if (!buyer || !SELLER_ELIGIBLE.includes(buyer.status)) throw err(403, 'Your vendor account must be verified to buy', 'VENDOR_NOT_ELIGIBLE')
    const l = await this.wholesaleDetail(actor.vendorId, listingId)
    if (qty < l.moq) throw err(400, `Minimum order is ${l.moq} units`, 'BELOW_MOQ')
    if (qty > l.stock) throw err(409, `Only ${l.stock} units are in stock`, 'OUT_OF_STOCK')
    // Price guard (optional so older app builds keep working): the buyer confirmed this unit price on screen.
    // If the seller changed it since, refuse — before anything is reserved or created — and send the live price.
    if (expectedUnitPrice != null && Math.abs(round2(expectedUnitPrice) - round2(l.wholesale_price)) > 0.001) {
      throw err(409, 'The price changed since you added this to your cart. Please review the new price.', 'PRICE_CHANGED',
        { data: { listingId, expectedUnitPrice: round2(expectedUnitPrice), unitPrice: round2(l.wholesale_price), quantity: qty, total: round2(l.wholesale_price * qty) } })
    }
    // Used / refurbished / open-box stock is bought device by device: reserve the chosen (or first available) devices first.
    let devices = null
    if (l.condition && l.condition !== 'NEW') {
      const rc = await getClient()
      try {
        await rc.query('BEGIN')
        devices = await reserveUnits(rc, listingId, qty, unitNos)
        await rc.query('COMMIT')
      } catch (x) { await rc.query('ROLLBACK').catch(() => {}); throw x } finally { rc.release() }
    }
    const client = await getClient()
    let reqId; let quoteId
    try {
      await client.query('BEGIN')
      const n = (await client.query(`SELECT nextval('b2b_requirement_seq') n`)).rows[0].n
      const name = l.name
      const { rows } = await client.query(
        `INSERT INTO b2b_requirements (requirement_number, buyer_vendor_id, posted_by_type, created_by, title, product_name, brand, condition_pref, quantity_needed, target_price,
           description, response_deadline, model_key, storage, display_pref, fulfilment_pref, is_urgent)
         VALUES ($1,$2,'VENDOR',$3,$4,$5,$6,'ANY',$7,$8,$9, NOW() + INTERVAL '1 hour', $10, $11, 'ANY','ANY', FALSE) RETURNING id`,
        [`B2B-${n}`, actor.vendorId, actor.userId ?? null, `${qty} × ${name} (wholesale shelf)`, name, l.brand || null, qty, l.wholesale_price,
          `Bought directly from ${l.seller.name}'s wholesale listing`, modelKey(name, l.brand), parseStorage(name)])
      reqId = rows[0].id
      const q = await client.query(
        `INSERT INTO b2b_quotes (requirement_id, seller_vendor_id, quantity_offered, unit_price, condition, delivery_days, note, photos, listing_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'[]'::jsonb,$8) RETURNING id`,
        [reqId, l.seller.id, qty, l.wholesale_price, l.condition || 'NEW', l.handling_days ?? 3, 'Listed wholesale price', listingId])
      quoteId = q.rows[0].id
      await event(client, reqId, null, 'POSTED', actor, `Wholesale shelf: ${qty} × ${name}`)
      await client.query('COMMIT')
    } catch (x) {
      await client.query('ROLLBACK').catch(() => {})
      if (devices) await releaseNos(listingId, devices).catch(() => {})
      throw x
    } finally { client.release() }
    let orders
    try { orders = await this.award(reqId, [{ quoteId, quantity: qty }], actor, { escrow: true }) } catch (x) {
      if (devices) await releaseNos(listingId, devices).catch(() => {})
      throw x
    }
    const o = orders[0]
    // The order exists, so this is no longer an abandoned cart (an unpaid order is tracked on its own).
    await markCartConverted({ userId: actor.userId, orderId: null, priceMode: 'wholesale' })
    if (devices) {
      const ac = await getClient()
      try { await attachOrder(ac, listingId, devices, o.id) } finally { ac.release() }
    }
    return {
      devices, requirement_id: reqId, order_id: o.id, order_number: o.order_number, quantity: qty, unit_price: l.wholesale_price, total: Number(o.subtotal), seller: l.seller.name }
  },

  // ── Razorpay Checkout for wholesale purchases ───────────────────────────
  /** Start (or resume) one Razorpay Checkout for the unpaid orders of the given requirements (all must be the caller's). */
  async razorpayOrder(requirementIds, actor, { partial = false, expectedAmount = null } = {}) {
    if (!onlinePaymentsReady()) throw err(503, 'Online payments are not available right now', 'PAYMENTS_UNAVAILABLE')
    const ids = [...new Set((requirementIds || []).map(String).filter((i) => UUID_RE.test(i)))]
    if (!ids.length || ids.length > 25) throw err(400, 'Choose the orders you want to pay for', 'VALIDATION_ERROR')
    const { rows } = await query(
      `SELECT r.id, r.requirement_number, r.buyer_vendor_id, COALESCE(SUM(o.subtotal) FILTER (WHERE NOT ${NOT_CONFIRMED('o')}), 0) AS due,
              COUNT(o.id) FILTER (WHERE NOT ${NOT_CONFIRMED('o')})::int AS n, COUNT(o.id)::int AS pending,
              array_agg(o.id ORDER BY o.id) FILTER (WHERE o.id IS NOT NULL AND NOT ${NOT_CONFIRMED('o')}) AS order_ids
         FROM b2b_requirements r LEFT JOIN b2b_orders o ON o.requirement_id = r.id AND o.status = 'PENDING_PAYMENT'
        WHERE r.id = ANY($1) GROUP BY r.id`, [ids])
    if (rows.length !== ids.length) throw err(404, 'Order not found', 'NOT_FOUND')
    for (const r of rows) {
      if (r.buyer_vendor_id !== actor.vendorId) throw err(403, 'Only the buyer can pay', 'FORBIDDEN')
      if (!r.n) throw r.pending ? NOT_CONFIRMED_YET() : err(409, `Nothing to pay for ${r.requirement_number}`, 'NOTHING_TO_PAY')
    }
    const orderIds = rows.flatMap((r) => r.order_ids || []).sort()
    let amount = round2(rows.reduce((sum, r) => sum + Number(r.due), 0))
    if (partial) {
      const pend = (await query(`SELECT * FROM b2b_orders WHERE id = ANY($1) AND status = 'PENDING_PAYMENT'`, [orderIds])).rows
      const adv = await advances({ query }, pend)
      amount = round2([...adv.values()].reduce((a, b) => a + b, 0))
    }
    // Price guard (optional): the amount the buyer saw on "Pay ₹X". A different amount is never charged silently.
    if (expectedAmount != null && Math.abs(round2(expectedAmount) - amount) > 0.001) {
      throw err(409, 'The amount to pay changed. Please review it and confirm again.', 'PRICE_CHANGED',
        { data: { expectedAmount: round2(expectedAmount), amount, partial: !!partial, requirementIds: ids } })
    }
    const open = (await query(
      `SELECT * FROM b2b_razorpay_orders WHERE vendor_id = $1 AND status = 'CREATED' AND partial = $4 AND amount = $2
          AND requirement_ids @> $3::uuid[] AND requirement_ids <@ $3::uuid[] AND order_ids = $5::uuid[] ORDER BY created_at DESC LIMIT 1`, [actor.vendorId, amount, ids, !!partial, orderIds])).rows[0]
    let order = open
    if (!order) {
      let rzp
      try {
        rzp = await razorpay.orders.create({
          amount: paise(amount), currency: 'INR', receipt: `b2b-${Date.now()}`.slice(0, 40),
          notes: { kind: partial ? 'B2B_ADVANCE' : 'B2B_PURCHASE', vendor_id: actor.vendorId, requirements: rows.map((r) => r.requirement_number).join(',').slice(0, 250) },
        })
      } catch (e) {
        logger.error({ err: e?.error || e?.message }, 'B2B Razorpay order creation failed')
        throw err(502, 'Could not start the payment. Please try again.', 'PAYMENTS_UNAVAILABLE')
      }
      order = (await query(
        `INSERT INTO b2b_razorpay_orders (vendor_id, razorpay_order_id, amount, requirement_ids, partial, order_ids) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [actor.vendorId, rzp.id, amount, ids, !!partial, orderIds])).rows[0]
    }
    return {
      keyId: getRazorpayKeyId(), orderId: order.razorpay_order_id, amount: paise(amount), amountRupees: amount, currency: 'INR',
      name: 'Dealkr', partial, description: `${partial ? 'Advance for wholesale order' : 'Wholesale order'}${rows.length === 1 ? ` ${rows[0].requirement_number}` : ` · ${rows.length} items`}`, requirementIds: ids,
    }
  },

  /** The app's Checkout success callback: signature first, then Razorpay itself, then escrow. */
  async razorpayVerify(input = {}, actor) {
    const orderId = String(input.razorpayOrderId || '').slice(0, 64); const paymentId = String(input.razorpayPaymentId || '').slice(0, 64)
    const signature = String(input.razorpaySignature || '').slice(0, 128)
    if (!orderId || !paymentId || !signature) throw err(422, 'Payment details are incomplete', 'VALIDATION_ERROR')
    const o = (await query(`SELECT * FROM b2b_razorpay_orders WHERE razorpay_order_id = $1`, [orderId])).rows[0]
    if (!o || o.vendor_id !== actor.vendorId) throw err(404, 'Payment not found', 'NOT_FOUND')
    const expected = crypto.createHmac('sha256', getRazorpayKeySecret()).update(`${orderId}|${paymentId}`).digest('hex')
    if (!safeEqual(expected, signature)) {
      logger.warn({ orderId }, 'B2B Razorpay: signature mismatch')
      throw err(400, 'We could not verify this payment. If money was deducted it will be refunded automatically.', 'PAYMENT_VERIFICATION_FAILED')
    }
    await this.settleRazorpay(orderId, paymentId, 'APP_VERIFY')
    return this.razorpayStatus(orderId)
  },

  /** Recovery when the app never got the callback (closed, offline): ask Razorpay whether the order was paid. */
  async razorpaySync(razorpayOrderId, actor) {
    const o = (await query(`SELECT * FROM b2b_razorpay_orders WHERE razorpay_order_id = $1`, [String(razorpayOrderId || '')])).rows[0]
    if (!o || o.vendor_id !== actor.vendorId) throw err(404, 'Payment not found', 'NOT_FOUND')
    if (o.status !== 'PAID') {
      let items = []
      try { items = (await razorpay.orders.fetchPayments(o.razorpay_order_id))?.items || [] } catch (e) {
        throw err(502, 'Could not check the payment. Please try again.', 'PAYMENTS_UNAVAILABLE')
      }
      const hit = items.find((p) => ['captured', 'authorized'].includes(p.status))
      if (!hit) throw err(409, 'No completed payment was found for this order yet', 'PAYMENT_NOT_COMPLETE')
      await this.settleRazorpay(o.razorpay_order_id, hit.id, 'APP_SYNC')
    }
    return this.razorpayStatus(o.razorpay_order_id)
  },

  async razorpayStatus(razorpayOrderId) {
    const o = (await query(`SELECT * FROM b2b_razorpay_orders WHERE razorpay_order_id = $1`, [razorpayOrderId])).rows[0]
    const { rows } = await query(
      `SELECT id, requirement_id, order_number, status, payment_status, subtotal FROM b2b_orders WHERE requirement_id = ANY($1) ORDER BY created_at`, [o.requirement_ids])
    return { status: o.status, amount: Number(o.amount), paymentId: o.razorpay_payment_id, note: o.note, requirementIds: o.requirement_ids,
      orders: rows.map((x) => ({ id: x.id, requirementId: x.requirement_id, orderNumber: x.order_number, status: x.status, paymentStatus: x.payment_status, total: Number(x.subtotal) })) }
  },

  /** Webhook entry (`payment.captured` / `order.paid`). False when the order is not a wholesale checkout. */
  async completeRazorpayByOrder(rzpOrderId, rzpPaymentId) {
    const o = (await query(`SELECT 1 FROM b2b_razorpay_orders WHERE razorpay_order_id = $1`, [rzpOrderId])).rows[0]
    if (!o) return false
    await this.settleRazorpay(rzpOrderId, rzpPaymentId, 'WEBHOOK')
    return true
  },

  /** The one idempotent place a verified Razorpay payment becomes escrow. */
  async settleRazorpay(rzpOrderId, paymentId, source) {
    const pre = (await query(`SELECT * FROM b2b_razorpay_orders WHERE razorpay_order_id = $1`, [rzpOrderId])).rows[0]
    if (!pre) throw err(404, 'Payment not found', 'NOT_FOUND')
    if (pre.status === 'PAID') return { skipped: true }
    // never trust the client: ask Razorpay what was really paid, capturing it if the account does not auto-capture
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

    const actor = { userId: null, vendorId: pre.vendor_id, label: 'Razorpay' }
    const client = await getClient()
    let refundNeeded = null
    try {
      await client.query('BEGIN')
      const o = (await client.query(`SELECT * FROM b2b_razorpay_orders WHERE razorpay_order_id = $1 FOR UPDATE`, [rzpOrderId])).rows[0]
      if (o.status === 'PAID') { await client.query('ROLLBACK'); return { skipped: true } }
      const reqs = (await client.query(`SELECT * FROM b2b_requirements WHERE id = ANY($1) ORDER BY id FOR UPDATE`, [o.requirement_ids])).rows
      const due = (await client.query(
        `SELECT * FROM b2b_orders WHERE requirement_id = ANY($1) AND status = 'PENDING_PAYMENT' AND ($2::uuid[] IS NULL OR id = ANY($2)) ORDER BY id FOR UPDATE`, [o.requirement_ids, o.order_ids])).rows
      const adv = o.partial ? await advances(client, due) : null
      const owe = (x) => (adv ? adv.get(x.id) : Number(x.subtotal))
      const total = round2(due.reduce((sum, x) => sum + owe(x), 0))
      const sameBuyer = reqs.length === o.requirement_ids.length && reqs.every((r) => r.buyer_vendor_id === o.vendor_id)
      if (!sameBuyer || total !== round2(o.amount)) {
        // The orders changed after the Checkout started (cancelled, paid another way): hand the money straight back.
        await client.query(`UPDATE b2b_razorpay_orders SET status = 'FAILED', razorpay_payment_id = $2, note = $3, updated_at = NOW() WHERE id = $1`,
          [o.id, paymentId, 'Orders changed before payment — refunded'])
        refundNeeded = round2(o.amount)
      } else {
        for (const r of reqs) {
          const mine = due.filter((x) => x.requirement_id === r.id)
          if (!mine.length) continue
          const amount = round2(mine.reduce((sum, x) => sum + owe(x), 0))
          const p = (await client.query(
            `INSERT INTO b2b_payments (requirement_id, payer_vendor_id, amount, method, reference) VALUES ($1,$2,$3,'RAZORPAY',$4) RETURNING *`,
            [r.id, o.vendor_id, amount, paymentId])).rows[0]
          await client.query(
            `UPDATE b2b_orders SET status='PAID', payment_status='ESCROW_HELD', payment_id=$2, payment_method='RAZORPAY', paid_at=NOW(), updated_at=NOW() WHERE id = ANY($1)`,
            [mine.map((x) => x.id), p.id])
          if (o.partial) for (const x of mine) {
            await client.query(`UPDATE b2b_orders SET advance_amount=$2, balance_due=$3 WHERE id=$1`, [x.id, owe(x), round2(Number(x.subtotal) - owe(x))])
          }
          if (r.status === 'AWARDED') await client.query(`UPDATE b2b_requirements SET status='IN_FULFILMENT', updated_at=NOW() WHERE id=$1`, [r.id])
          await event(client, r.id, null, 'PAID', actor, `${inr(amount)}${o.partial ? ' advance' : ''} paid with Razorpay and held in escrow for ${mine.length} order(s)`)
          for (const x of mine) await notifyVendors(client, [x.seller_vendor_id], 'Payment received', paidText(x, r), { requirementId: r.id, orderId: x.id, kind: 'B2B_PAID' })
        }
        await client.query(`UPDATE b2b_razorpay_orders SET status = 'PAID', razorpay_payment_id = $2, paid_at = NOW(), updated_at = NOW() WHERE id = $1`, [o.id, paymentId])
        logger.info({ rzpOrderId, source, requirements: reqs.length }, 'B2B Razorpay payment settled')
      }
      await commit(client)
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
    if (refundNeeded != null) {
      await refundOnline(paymentId, refundNeeded, `b2b-unapplied:${paymentId}`)
      throw err(409, 'These orders changed while you were paying, so the payment was returned to you. Please check your orders and pay again.', 'ORDERS_CHANGED')
    }
    return { settled: true }
  },

  /**
   * Vendor lists. scope: open (others' demand, default) · new (unseen) · matched (I hold the stock) ·
   * mine (I posted) · quoted (my offers; `tab` = active | pending | closed).
   */
  async listForVendor(vendorId, { scope = 'open', tab, page = 1, limit = 20, search } = {}) {
    await expireStale()
    const params = [vendorId]
    const where = []
    const view = `LEFT JOIN b2b_requirement_views v ON v.requirement_id = r.id AND v.vendor_id = $1`
    const myQuote = `LEFT JOIN b2b_quotes q ON q.requirement_id = r.id AND q.seller_vendor_id = $1`
    if (scope === 'mine') where.push(`r.buyer_vendor_id = $1`)
    else if (scope === 'quoted') {
      where.push(`q.id IS NOT NULL`)
      if (OFFER_TABS[tab]) where.push(OFFER_TABS[tab])
    } else {
      where.push(OPEN_FOR_ME, `v.dismissed_at IS NULL`)
      if (scope === 'new') where.push(`v.first_seen_at IS NULL`, `q.id IS NULL`)
    }
    if (search) { params.push(`%${search}%`); where.push(`(r.product_name ILIKE $${params.length} OR r.title ILIKE $${params.length})`) }
    const w = `WHERE ${where.join(' AND ')}`
    const extra = `, (v.first_seen_at IS NOT NULL) AS viewed, v.dismissed_at,
      (SELECT row_to_json(mq) FROM (SELECT id, quantity_offered, unit_price, status, quantity_awarded, buyer_viewed_at, condition, delivery_days, note, updated_at, listing_id, unit_nos, device_prices
                                      FROM b2b_quotes WHERE requirement_id = r.id AND seller_vendor_id = $1) mq) AS my_quote,
      (SELECT COALESCE(json_agg(json_build_object('id', o.id, 'order_number', o.order_number, 'status', o.status, 'quantity', o.quantity, 'payment_status', o.payment_status)
                                ORDER BY o.created_at), '[]'::json)
         FROM b2b_orders o WHERE o.requirement_id = r.id AND o.seller_vendor_id = $1 AND o.status <> 'CANCELLED') AS my_orders`
    const base = `${REQ_CARD(extra, `${view} ${myQuote}`)} ${w}`
    const lim = Math.min(50, Number(limit) || 20)
    const pg = Math.max(1, Number(page))
    const mapRow = (r, inv) => {
      const out = num(r)
      out.offer_state = offerState(r.my_quote)
      if (r.my_quote) out.my_quote = quoteWithTotal(r.my_quote)
      if (inv) {
        const m = matchInventory(r, inv)
        out.my_match = { level: m.level, stock: m.stock, listing_id: m.listings[0]?.id ?? null }
      }
      // Offers are sealed: other vendors never see competing prices or counts.
      if (r.buyer_vendor_id !== vendorId) { delete out.best_price; delete out.quantity_offered_total; delete out.quote_count }
      return out
    }

    if (scope === 'matched') {
      const inv = await inventoryFor(vendorId)
      const { rows } = await query(`${base} ORDER BY r.created_at DESC LIMIT 300`, params)
      const hits = await maskRequirements(vendorId, rows.map((r) => mapRow(r, inv)).filter((r) => r.my_match?.level === 'EXACT' && !r.my_quote))
      return { data: hits.slice((pg - 1) * lim, pg * lim), pagination: { page: pg, limit: lim, total: hits.length } }
    }
    // Independent reads: run them together instead of paying three sequential round-trips.
    const [cnt, { rows }, inv] = await Promise.all([
      query(`SELECT COUNT(*)::int n FROM b2b_requirements r ${view} ${myQuote} ${w}`, params),
      query(`${base} ORDER BY ${scope === 'quoted' ? 'q.updated_at' : 'r.created_at'} DESC LIMIT ${lim} OFFSET ${(pg - 1) * lim}`, params),
      scope === 'mine' ? null : inventoryFor(vendorId),
    ])
    return { data: await maskRequirements(vendorId, rows.map((r) => mapRow(r, inv))), pagination: { page: pg, limit: lim, total: cnt.rows[0].n } }
  },

  /** Counts that drive the hub tabs, the home banner and "needs your action". */
  async demandSummary(vendorId) {
    await expireStale()
    // inventory + 4 independent aggregates: one round-trip of latency instead of five.
    const [inv, openRes, offersRes, mineRes, ordersRes] = await Promise.all([
      inventoryFor(vendorId),
      query(
        `SELECT r.id, r.product_name, r.brand, r.model_key, r.storage, r.condition_pref, r.min_battery_health, r.is_urgent, r.required_by, r.quantity_needed,
                (v.first_seen_at IS NOT NULL) AS viewed, (q.id IS NOT NULL) AS quoted
           FROM b2b_requirements r
           LEFT JOIN b2b_requirement_views v ON v.requirement_id = r.id AND v.vendor_id = $1
           LEFT JOIN b2b_quotes q ON q.requirement_id = r.id AND q.seller_vendor_id = $1
          WHERE ${OPEN_FOR_ME} AND v.dismissed_at IS NULL ORDER BY r.created_at DESC LIMIT 300`, [vendorId]),
      query(
        `SELECT COUNT(*) FILTER (WHERE ${OFFER_TABS.active})::int AS active, COUNT(*) FILTER (WHERE ${OFFER_TABS.pending})::int AS pending,
                COUNT(*) FILTER (WHERE ${OFFER_TABS.closed})::int AS closed,
                COUNT(*) FILTER (WHERE q.status IN ('SELECTED','PARTIALLY_SELECTED') AND r.status NOT IN ('COMPLETED','CANCELLED'))::int AS accepted
           FROM b2b_quotes q JOIN b2b_requirements r ON r.id = q.requirement_id WHERE q.seller_vendor_id = $1`, [vendorId]),
      query(
        `SELECT COUNT(*) FILTER (WHERE status = 'OPEN')::int AS open, COUNT(*)::int AS total,
                COALESCE(SUM((SELECT COUNT(*) FROM b2b_quotes q WHERE q.requirement_id = r.id AND q.status = 'SUBMITTED' AND r.status = 'OPEN')), 0)::int AS offers_waiting
           FROM b2b_requirements r WHERE buyer_vendor_id = $1`, [vendorId]),
      query(
        `SELECT COUNT(*) FILTER (WHERE buyer_vendor_id = $1 AND status = 'PENDING_PAYMENT' AND NOT ${NOT_CONFIRMED('b2b_orders')})::int AS to_pay,
                COUNT(*) FILTER (WHERE buyer_vendor_id = $1 AND status IN ('DISPATCHED','DELIVERED'))::int AS to_receive,
                COUNT(*) FILTER (WHERE buyer_vendor_id = $1 AND status = ANY($2))::int AS buying_active,
                COUNT(*) FILTER (WHERE seller_vendor_id = $1 AND status IN ('PAID','PACKED'))::int AS to_dispatch,
                COUNT(*) FILTER (WHERE seller_vendor_id = $1 AND status = ANY($2))::int AS selling_active
           FROM b2b_orders
          WHERE buyer_vendor_id = $1 OR seller_vendor_id = $1`, [vendorId, OPEN_ORDER_STATUSES]), // every FILTER above is per-vendor: don't scan the whole table
    ])
    const open = openRes.rows
    const offers = offersRes.rows[0]
    const mine = mineRes.rows[0]
    const orders = ordersRes.rows[0]
    let fresh = 0; let matched = 0; let urgent = 0
    for (const r of open) {
      if (!r.viewed && !r.quoted) fresh++
      if (demandTags(r).includes('URGENT')) urgent++
      if (!r.quoted && matchInventory(r, inv).level === 'EXACT') matched++
    }
    return { open: open.length, new: fresh, matched, urgent, offers, mine, orders }
  },

  /** Screen "Match Found": which of my listings fit this requirement, what I can supply and what I'd earn. */
  async matchFor(requirementId, vendorId) {
    const found = (await query(`${REQ_CARD()} WHERE r.id = $1`, [requirementId])).rows[0]
    if (!found) throw err(404, 'Requirement not found', 'NOT_FOUND')
    const [r] = await maskRequirements(vendorId, [found])
    const inv = await inventoryFor(vendorId)
    const demand = (await query(
      `SELECT sp.id, p.name, p.brand, p.condition, p.battery_health, p.specifications->>'storage' AS storage, p.thumbnail_url, sp.stock_quantity AS stock,
              COALESCE(sp.sale_price, sp.price) AS price
         FROM shop_products sp JOIN products p ON p.id = sp.product_id
        WHERE sp.demand_requirement_id = $1 AND p.owner_vendor_id = $2 AND sp.deleted_at IS NULL AND sp.stock_quantity > 0`, [requirementId, vendorId])).rows
    const demandIds = new Set(demand.map((d) => d.id))
    for (const d of demand) inv.unshift({ ...d, stock: Number(d.stock), price: Number(d.price), wholesale_price: null, sell_b2b: false, min_order_qty: 1, battery_health: d.battery_health != null ? Number(d.battery_health) : null })
    const m = matchInventory(r, inv)
    const exact = m.listings.filter((l) => l.level === 'EXACT')
    const lead = exact[0] || m.listings[0] || null
    const my = (await query(
      `SELECT id, quantity_offered, unit_price, status, quantity_awarded, condition, delivery_days, note, buyer_viewed_at, listing_id, unit_nos, device_prices
         FROM b2b_quotes WHERE requirement_id=$1 AND seller_vendor_id=$2`, [requirementId, vendorId])).rows[0] || null
    const remaining = Math.max(0, r.quantity_needed - r.quantity_awarded)
    return {
      level: m.level,
      totalStock: m.stock,
      canSupply: Math.min(m.stock, remaining),
      remaining,
      listings: m.listings.slice(0, 10).map((l) => ({
        id: l.id, name: l.name, brand: l.brand, condition: l.condition, battery_health: l.battery_health, storage: l.storage ?? parseStorage(l.name),
        stock: l.stock, price: l.price, wholesale_price: l.wholesale_price, sell_b2b: l.sell_b2b, min_order_qty: l.min_order_qty,
        thumbnail_url: l.thumbnail_url, level: l.level, reasons: l.reasons, suggested_price: demandIds.has(l.id) ? null : suggestedUnitPrice(l), demand_only: demandIds.has(l.id),
      })),
      suggested: lead ? { listingId: lead.id, unitPrice: demandIds.has(lead.id) ? null : suggestedUnitPrice(lead), quantity: Math.min(lead.stock, remaining), condition: lead.condition } : null,
      commissionPercent: await commissionFor(vendorId),
      myQuote: my ? { ...quoteWithTotal(my), unit_price: Number(my.unit_price), offer_state: offerState(my) } : null,
    }
  },

  /**
   * "Add this phone" from inside an offer: the vendor says how many of the demanded model they can supply. Creates (or grows) a
   * hidden demand-only listing with that many devices awaiting IMEI → QC → photos. Needs no catalogue approval.
   */
  async addDemandStock(requirementId, vendorId, input) {
    const v = (await query(`SELECT status FROM vendors WHERE id=$1`, [vendorId])).rows[0]
    if (!v || !SELLER_ELIGIBLE.includes(v.status)) throw err(403, 'Only verified vendors can send offers', 'VENDOR_NOT_ELIGIBLE')
    const r = (await query(`SELECT * FROM b2b_requirements WHERE id=$1`, [requirementId])).rows[0]
    if (!r) throw err(404, 'Requirement not found', 'NOT_FOUND')
    if (r.buyer_vendor_id === vendorId) throw err(400, 'You cannot offer on your own requirement', 'OWN_REQUIREMENT')
    if (r.status !== 'OPEN' || new Date(r.response_deadline) <= new Date()) throw err(409, 'This requirement is no longer accepting offers', 'CLOSED')
    const remaining = r.quantity_needed - r.quantity_awarded
    const qty = Number(input.quantity)
    if (!Number.isInteger(qty) || qty < 1 || qty > remaining) throw err(400, `Enter between 1 and ${remaining} phones`, 'VALIDATION_ERROR')
    const condition = input.condition || 'USED_GOOD'
    if (!COND.includes(condition)) throw err(400, 'Invalid condition', 'VALIDATION_ERROR')
    const isNew = ['NEW', 'OPEN_BOX'].includes(condition)
    if (r.condition_pref === 'NEW' && !isNew) throw err(400, 'The buyer wants new phones only', 'VALIDATION_ERROR')
    if (r.condition_pref === 'USED_OR_REFURBISHED' && isNew) throw err(400, 'The buyer wants used or refurbished phones only', 'VALIDATION_ERROR')
    const client = await getClient()
    let listingId
    try {
      await client.query('BEGIN')
      const shop = (await client.query(`SELECT id FROM shops WHERE vendor_id=$1 AND is_active=true AND deleted_at IS NULL ORDER BY created_at LIMIT 1`, [vendorId])).rows[0]
      if (!shop) throw err(409, 'Your store is not active yet — complete KYC first', 'NO_ACTIVE_SHOP')
      const cur = (await client.query(
        `SELECT sp.id, sp.stock_quantity, sp.product_id FROM shop_products sp WHERE sp.demand_requirement_id=$1 AND sp.shop_id=$2 AND sp.deleted_at IS NULL FOR UPDATE`, [requirementId, shop.id])).rows[0]
      if (cur) {
        if (qty <= Number(cur.stock_quantity)) throw err(400, `You already added ${cur.stock_quantity} phones — enter a higher number to add more`, 'VALIDATION_ERROR')
        listingId = cur.id
        await client.query(`UPDATE products SET condition=$2, updated_at=NOW() WHERE id=$1`, [cur.product_id, condition])
        await client.query(`UPDATE shop_products SET stock_quantity=$2, updated_at=NOW() WHERE id=$1`, [cur.id, qty])
      } else {
        const price = Number(r.target_price_max ?? r.target_price ?? 1) || 1
        const slug = `demand-${r.requirement_number}-${Math.random().toString(36).slice(2, 7)}`.toLowerCase()
        const pid = (await client.query(
          `INSERT INTO products (name, slug, price, sale_price, category_id, stock_quantity, unit, images, is_active, brand, specifications, owner_type, owner_vendor_id, condition, max_order_qty)
           VALUES ($1,$2,$3,$3,$4,$5,'pc','[]'::jsonb,false,$6,$7,'VENDOR',$8,$9,10) RETURNING id`,
          [r.product_name, slug, price, r.category_id, qty, r.brand || null, JSON.stringify(r.storage ? { storage: r.storage } : {}), vendorId, condition])).rows[0].id
        listingId = (await client.query(
          `INSERT INTO shop_products (shop_id, product_id, price, sale_price, mrp, stock_quantity, low_stock_threshold, max_order_qty, is_available, approval_status, approved_at,
             min_order_qty, listing_status, sell_b2c, sell_b2b, demand_requirement_id)
           VALUES ($1,$2,$3,$3,$3,$4,0,10,false,'APPROVED',NOW(),1,'PAUSED',false,false,$5) RETURNING id`, [shop.id, pid, price, qty, requirementId])).rows[0].id
      }
      await client.query('COMMIT')
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
    await ensureUnits(listingId, { includeNew: true })
    return { listingId, quantity: qty }
  },

  /** "Not interested" — hides the requirement from this vendor's lists (the buyer never sees who passed). */
  async dismiss(requirementId, vendorId) {
    const r = (await query(`SELECT 1 FROM b2b_requirements WHERE id=$1`, [requirementId])).rows[0]
    if (!r) throw err(404, 'Requirement not found', 'NOT_FOUND')
    await query(
      `INSERT INTO b2b_requirement_views (requirement_id, vendor_id, dismissed_at) VALUES ($1,$2,NOW())
       ON CONFLICT (requirement_id, vendor_id) DO UPDATE SET dismissed_at = NOW()`, [requirementId, vendorId])
  },

  async detail(id, viewer) {
    await expireStale()
    const { rows } = await query(`${REQ_CARD()} WHERE r.id = $1`, [id])
    const r = rows[0]
    if (!r) throw err(404, 'Requirement not found', 'NOT_FOUND')
    const isAdmin = viewer.isAdmin
    const isBuyer = !isAdmin && viewer.vendorId && r.buyer_vendor_id === viewer.vendorId
    if (!isAdmin && !isBuyer && !viewer.vendorId) throw err(403, 'Forbidden', 'FORBIDDEN')
    const full = isAdmin || isBuyer
    if (!isAdmin && !isBuyer) {
      await query(
        `INSERT INTO b2b_requirement_views (requirement_id, vendor_id) VALUES ($1,$2)
         ON CONFLICT (requirement_id, vendor_id) DO UPDATE SET last_seen_at = NOW(), views = b2b_requirement_views.views + 1`, [id, viewer.vendorId])
    }
    if (isBuyer) await query(`UPDATE b2b_quotes SET buyer_viewed_at = NOW() WHERE requirement_id = $1 AND buyer_viewed_at IS NULL AND status <> 'WITHDRAWN'`, [id])
    const qrows = (await query(
      `SELECT q.*, ${awardedDeviceNos} AS awarded_unit_nos, v.name AS seller_name, s.seller_rating, s.city AS seller_city,
              (SELECT COUNT(*)::int FROM b2b_orders o WHERE o.seller_vendor_id = q.seller_vendor_id AND o.status = 'COMPLETED') AS seller_completed_orders
         FROM b2b_quotes q JOIN vendors v ON v.id=q.seller_vendor_id
         LEFT JOIN LATERAL (SELECT seller_rating, city FROM shops WHERE vendor_id = v.id ORDER BY created_at LIMIT 1) s ON true
        WHERE q.requirement_id=$1 ${full ? '' : 'AND q.seller_vendor_id=$2'} ORDER BY q.unit_price ASC, q.created_at`, full ? [id] : [id, viewer.vendorId])).rows
    const orows = (await query(
      `SELECT o.*, sv.name AS seller_name, COALESCE(bv.name,'Dealkr') AS buyer_name FROM b2b_orders o JOIN vendors sv ON sv.id=o.seller_vendor_id LEFT JOIN vendors bv ON bv.id=o.buyer_vendor_id
        WHERE o.requirement_id=$1 ${full ? '' : 'AND o.seller_vendor_id=$2'} ORDER BY o.created_at`, full ? [id] : [id, viewer.vendorId])).rows
    const events = full ? (await query(`SELECT type, actor_label, note, order_id, created_at FROM b2b_events WHERE requirement_id=$1 ORDER BY created_at`, [id])).rows : []
    const payment = full ? (await query(`SELECT * FROM b2b_payments WHERE requirement_id=$1 ORDER BY created_at DESC LIMIT 1`, [id])).rows[0] ?? null : null
    const out = num(r)
    if (isAdmin) out.views = (await query(`SELECT COALESCE(SUM(views),0)::int v, COUNT(*)::int vendors FROM b2b_requirement_views WHERE requirement_id=$1`, [id])).rows[0]
    if (!full) { delete out.best_price; delete out.quantity_offered_total; delete out.quote_count }
    const toNum = (o) => ({ ...o, unit_price: Number(o.unit_price), subtotal: o.subtotal != null ? Number(o.subtotal) : undefined, commission_amount: o.commission_amount != null ? Number(o.commission_amount) : undefined,
      seller_payable: o.seller_payable != null ? Number(o.seller_payable) : undefined, commission_percent: o.commission_percent != null ? Number(o.commission_percent) : undefined, released_amount: o.released_amount != null ? Number(o.released_amount) : null })
    const fees = !isAdmin && await demandFeesOn()
    const locked = fees ? await lockedOrders(orows) : new Set()
    const card = fees && !isBuyer ? (await maskRequirements(viewer.vendorId, [out]))[0] : out
    const mine = viewer.vendorId && !isBuyer && !isAdmin ? qrows.find((q) => q.seller_vendor_id === viewer.vendorId) : null
    const quotes = []
    for (const q of qrows) {
      quotes.push({ ...quoteWithTotal(toNum(q)), ...(fees ? { note: redactContacts(q.note) } : {}), offer_state: offerState(q), ...(full ? { devices: await offeredDevices(q) } : {}) })
    }
    return {
      requirement: card, quotes, events: fees ? events.map((e) => ({ ...e, note: redactContacts(e.note) })) : events,
      orders: orows.map((o) => {
        if (!fees) return toNum(o)
        const view = { ...cleanOrderText(toNum(o)), locked: locked.has(o.id) }
        if (view.locked) Object.assign(view, { seller_upi: null, direct_pay_reference: null }, isBuyer ? {} : { buyer_name: HIDDEN_BUYER })
        return view
      }),
      payment: payment ? { ...payment, amount: Number(payment.amount) } : null,
      viewer: { isBuyer: Boolean(isBuyer), isAdmin, myQuoteId: mine?.id ?? null },
    }
  },

  async cancelRequirement(id, actor, reason) {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const r = (await client.query(`SELECT * FROM b2b_requirements WHERE id=$1 FOR UPDATE`, [id])).rows[0]
      if (!r) throw err(404, 'Requirement not found', 'NOT_FOUND')
      if (!actor.isAdmin && r.buyer_vendor_id !== actor.vendorId) throw err(403, 'Only the buyer can cancel', 'FORBIDDEN')
      if (['COMPLETED', 'CANCELLED'].includes(r.status)) throw err(409, `Requirement is already ${r.status.toLowerCase()}`)
      const paid = await client.query(`SELECT 1 FROM b2b_orders WHERE requirement_id=$1 AND status NOT IN ('PENDING_PAYMENT','CANCELLED') LIMIT 1`, [id])
      if (paid.rows[0]) throw err(409, 'Some orders are already paid — resolve them before cancelling', 'HAS_PAID_ORDERS')
      for (const po of (await client.query(`SELECT id FROM b2b_orders WHERE requirement_id=$1 AND status='PENDING_PAYMENT'`, [id])).rows) await releaseForOrder(client, po.id)
      await client.query(`UPDATE b2b_orders SET status='CANCELLED', updated_at=NOW() WHERE requirement_id=$1 AND status='PENDING_PAYMENT'`, [id])
      await client.query(`UPDATE b2b_quotes SET status='NOT_SELECTED', updated_at=NOW() WHERE requirement_id=$1 AND status IN ('SUBMITTED','SELECTED','PARTIALLY_SELECTED')`, [id])
      await client.query(`UPDATE b2b_requirements SET status='CANCELLED', cancel_reason=$2, updated_at=NOW() WHERE id=$1`, [id, reason || null])
      await event(client, id, null, 'CANCELLED', actor, reason)
      await commit(client)
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  // ── Quotes (sellers) ─────────────────────────────────────────────────
  async upsertQuote(requirementId, vendorId, input, actor) {
    const v = (await query(`SELECT status, name FROM vendors WHERE id=$1`, [vendorId])).rows[0]
    if (!v || !SELLER_ELIGIBLE.includes(v.status)) throw err(403, 'Only verified vendors can send quotes', 'VENDOR_NOT_ELIGIBLE')
    const r = (await query(`SELECT * FROM b2b_requirements WHERE id=$1`, [requirementId])).rows[0]
    if (!r) throw err(404, 'Requirement not found', 'NOT_FOUND')
    if (r.buyer_vendor_id === vendorId) throw err(400, 'You cannot quote on your own requirement', 'OWN_REQUIREMENT')
    if (r.status !== 'OPEN' || new Date(r.response_deadline) <= new Date()) throw err(409, 'This requirement is no longer accepting quotes', 'CLOSED')
    const qty = Number(input.quantity)
    if (!Number.isInteger(qty) || qty < 1) throw err(400, 'Quantity must be greater than 0', 'VALIDATION_ERROR')
    const devicePrices = quoteDevicePrices(input.unitNos, input.devicePrices)
    const total = sumDevicePrices(devicePrices)
    const price = round2(total / qty)
    if (qty > r.quantity_needed - r.quantity_awarded) throw err(400, `You can offer at most ${r.quantity_needed - r.quantity_awarded} units`, 'VALIDATION_ERROR')
    if (input.condition && !COND.includes(input.condition)) throw err(400, 'Invalid condition', 'VALIDATION_ERROR')
    if (input.listingId) {
      const own = await query(`SELECT 1 FROM shop_products sp JOIN products p ON p.id = sp.product_id WHERE sp.id = $1 AND p.owner_vendor_id = $2 AND sp.deleted_at IS NULL`, [input.listingId, vendorId])
      if (!own.rows[0]) throw err(400, 'That listing is not yours', 'VALIDATION_ERROR')
    }
    const cur = (await query(`SELECT * FROM b2b_quotes WHERE requirement_id=$1 AND seller_vendor_id=$2`, [requirementId, vendorId])).rows[0]
    if (cur && cur.quantity_awarded > 0) throw err(409, 'This quote has already been selected and cannot be changed', 'LOCKED')
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const lockedRequirement = (await client.query(`SELECT status, response_deadline, quantity_needed, quantity_awarded FROM b2b_requirements WHERE id=$1 FOR UPDATE`, [requirementId])).rows[0]
      if (!lockedRequirement || lockedRequirement.status !== 'OPEN' || new Date(lockedRequirement.response_deadline) <= new Date()) throw err(409, 'This requirement is no longer accepting quotes', 'CLOSED')
      if (qty > lockedRequirement.quantity_needed - lockedRequirement.quantity_awarded) throw err(400, 'The quantity needed has changed', 'VALIDATION_ERROR')
      const lockedQuote = (await client.query(`SELECT quantity_awarded FROM b2b_quotes WHERE requirement_id=$1 AND seller_vendor_id=$2 FOR UPDATE`, [requirementId, vendorId])).rows[0]
      if (lockedQuote?.quantity_awarded > 0) throw err(409, 'This quote has already been selected and cannot be changed', 'LOCKED')
      await validateQuoteDevices(client, input.listingId, vendorId, qty, input.unitNos)
      const { rows } = await client.query(
        `INSERT INTO b2b_quotes (requirement_id, seller_vendor_id, quantity_offered, unit_price, condition, delivery_days, note, photos, listing_id, unit_nos, device_prices)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (requirement_id, seller_vendor_id) DO UPDATE SET quantity_offered=EXCLUDED.quantity_offered, unit_price=EXCLUDED.unit_price, condition=EXCLUDED.condition,
           delivery_days=EXCLUDED.delivery_days, note=EXCLUDED.note, photos=EXCLUDED.photos, listing_id=COALESCE(EXCLUDED.listing_id, b2b_quotes.listing_id), unit_nos=EXCLUDED.unit_nos, device_prices=EXCLUDED.device_prices,
           status='SUBMITTED', buyer_viewed_at = CASE WHEN b2b_quotes.unit_price IS DISTINCT FROM EXCLUDED.unit_price OR b2b_quotes.quantity_offered IS DISTINCT FROM EXCLUDED.quantity_offered OR b2b_quotes.device_prices IS DISTINCT FROM EXCLUDED.device_prices OR b2b_quotes.listing_id IS DISTINCT FROM EXCLUDED.listing_id THEN NULL ELSE b2b_quotes.buyer_viewed_at END,
           updated_at=NOW() RETURNING *`,
        [requirementId, vendorId, qty, price, input.condition || 'NEW', input.deliveryDays ?? 3, input.note || null, JSON.stringify(input.photos || []), input.listingId, input.unitNos, JSON.stringify(devicePrices)])
      await client.query(`UPDATE b2b_requirement_views SET dismissed_at = NULL WHERE requirement_id=$1 AND vendor_id=$2`, [requirementId, vendorId])
      await event(client, requirementId, null, cur ? 'QUOTE_UPDATED' : 'QUOTE_SUBMITTED', { ...actor, label: v.name }, `${qty} for ${inr(total)}`)
      if (!cur && r.buyer_vendor_id) await notifyVendors(client, [r.buyer_vendor_id], 'New offer received', `${v.name} offers ${qty} × ${r.product_name} for ${inr(total)}`, { requirementId, kind: 'B2B_QUOTE' })
      await commit(client)
      return quoteWithTotal(rows[0])
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  async withdrawQuote(quoteId, vendorId, isAdmin = false) {
    const q = (await query(`SELECT * FROM b2b_quotes WHERE id=$1 ${isAdmin ? '' : 'AND seller_vendor_id=$2'}`, isAdmin ? [quoteId] : [quoteId, vendorId])).rows[0]
    if (!q) throw err(404, 'Quote not found', 'NOT_FOUND')
    if (q.quantity_awarded > 0) throw err(409, 'This quote is already selected', 'LOCKED')
    await query(`UPDATE b2b_quotes SET status='WITHDRAWN', updated_at=NOW() WHERE id=$1`, [quoteId])
  },

  // ── Award (buyer picks quantities from several vendors) ──────────────
  /** `escrow: true` keeps the old wallet/Razorpay-escrow flow (wholesale catalogue buys, admin-posted demand). Otherwise the deal is direct. */
  async award(requirementId, selections, actor, { escrow = false } = {}) {
    if (!Array.isArray(selections) || !selections.length) throw err(400, 'Select at least one quote', 'VALIDATION_ERROR')
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const r = (await client.query(`SELECT * FROM b2b_requirements WHERE id=$1 FOR UPDATE`, [requirementId])).rows[0]
      if (!r) throw err(404, 'Requirement not found', 'NOT_FOUND')
      if (!actor.isAdmin && r.buyer_vendor_id !== actor.vendorId) throw err(403, 'Only the buyer can award', 'FORBIDDEN')
      if (r.status !== 'OPEN') throw err(409, 'This requirement is not open for awarding', 'CLOSED')
      const ids = selections.map((s) => s.quoteId)
      if (new Set(ids).size !== ids.length) throw err(400, 'Each seller can be selected only once', 'VALIDATION_ERROR')
      const total = selections.reduce((s, x) => s + Number(x.quantity), 0)
      if (r.quantity_awarded + total > r.quantity_needed) throw err(400, `Only ${r.quantity_needed - r.quantity_awarded} units are still needed`, 'VALIDATION_ERROR')
      const direct = !escrow && !!r.buyer_vendor_id
      const created = []
      for (const sel of selections) {
        const qty = Number(sel.quantity)
        if (!Number.isInteger(qty) || qty < 1) throw err(400, 'Quantity must be a whole number of at least 1', 'VALIDATION_ERROR')
        const q = (await client.query(`SELECT q.*, v.name AS seller_name FROM b2b_quotes q JOIN vendors v ON v.id=q.seller_vendor_id WHERE q.id=$1 AND q.requirement_id=$2 FOR UPDATE`, [sel.quoteId, requirementId])).rows[0]
        if (!q || ['WITHDRAWN', 'EXPIRED', 'NOT_SELECTED'].includes(q.status)) throw err(400, 'A selected quote is no longer available', 'VALIDATION_ERROR')
        if (qty > q.quantity_offered - q.quantity_awarded) throw err(400, `${q.seller_name} only has ${q.quantity_offered - q.quantity_awarded} units left on this quote`, 'VALIDATION_ERROR')
        const product = q.listing_id ? (await client.query(`SELECT p.id, p.category_id FROM shop_products sp JOIN products p ON p.id = sp.product_id WHERE sp.id = $1`, [q.listing_id])).rows[0] : null
        const pct = direct ? 0 : await commissionFor(q.seller_vendor_id, client, { productId: product?.id, categoryId: product?.category_id || r.category_id })   // a direct deal has no Dealkr commission
        let devices = null
        if (q.device_prices) {
          const used = (await client.query(`SELECT ${awardedDeviceNos} AS nos FROM b2b_quotes q WHERE q.id=$1`, [q.id])).rows[0].nos
          const usedNos = new Set(used)
          devices = q.device_prices.filter((device) => !usedNos.has(device.unit_no)).slice(0, qty)
        }
        const subtotal = devices ? sumDevicePrices(devices) : round2(Number(q.unit_price) * qty)
        const unitPrice = devices ? round2(subtotal / qty) : q.unit_price
        const comm = round2(subtotal * pct / 100)
        const on = (await client.query(`SELECT nextval('b2b_order_seq') n`)).rows[0].n
        const o = (await client.query(
          `INSERT INTO b2b_orders (order_number, requirement_id, quote_id, buyer_vendor_id, seller_vendor_id, quantity, unit_price, subtotal, commission_percent, commission_amount, seller_payable, device_prices,
                                   direct, status, payment_status, paid_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, 'PENDING_PAYMENT', 'UNPAID', NULL) RETURNING *`,
          [`B2BO-${on}`, requirementId, q.id, r.buyer_vendor_id, q.seller_vendor_id, qty, unitPrice, subtotal, pct, comm, round2(subtotal - comm), devices && JSON.stringify(devices), direct])).rows[0]
        if (q.unit_nos) {
          const selected = devices ? devices.map((device) => device.unit_no) : q.unit_nos.slice(q.quantity_awarded, q.quantity_awarded + qty)
          await validateQuoteDevices(client, q.listing_id, q.seller_vendor_id, qty, selected)
          const stock = await client.query(`UPDATE shop_products SET stock_quantity=stock_quantity-$2, updated_at=NOW() WHERE id=$1 AND stock_quantity >= $2 RETURNING id`, [q.listing_id, qty])
          if (!stock.rowCount) throw err(409, 'The quoted devices are no longer available', 'DEVICES_TAKEN')
          await client.query(`UPDATE listing_units SET status='RESERVED', reserved_at=NOW(), b2b_order_id=$3 WHERE shop_product_id=$1 AND unit_no=ANY($2)`, [q.listing_id, selected, o.id])
        }
        const awarded = q.quantity_awarded + qty
        await client.query(`UPDATE b2b_quotes SET quantity_awarded=$2, status=$3, updated_at=NOW() WHERE id=$1`, [q.id, awarded, awarded >= q.quantity_offered ? 'SELECTED' : 'PARTIALLY_SELECTED'])
        // Demand deal: the chosen seller owes the lead fee before it sees the buyer (nothing while the switch is off).
        const charge = direct ? await createCharge(client, { section: 'DEMAND', dealId: o.id, vendorId: q.seller_vendor_id, code: o.order_number, title: `${qty} × ${r.product_name}`, amount: subtotal }) : null
        const fee = charge?.lead_status === 'DUE' ? Number(charge.lead_fee) : 0
        // Both sides have said yes: the buyer can pay now. With a lead fee the seller's yes is paying it (see demand-pay.sellerConfirmed).
        if (direct && !fee) await client.query(`UPDATE b2b_orders SET payable_at = NOW() WHERE id = $1`, [o.id])
        await event(client, requirementId, o.id, 'AWARDED', actor, `${qty} × from ${q.seller_name} for ${inr(subtotal)}`)
        await notifyVendors(client, [q.seller_vendor_id], 'Offer accepted', fee ? `${qty} × ${r.product_name}. Pay the ${inr(fee)} lead fee to accept. The buyer is then asked to pay.` : `${qty} × ${r.product_name}. The buyer is asked to pay now. We tell you when to pack it.`, { requirementId, orderId: o.id, kind: 'B2B_AWARDED' })
        if (direct && !fee) await notifyVendors(client, [r.buyer_vendor_id], 'Pay now to confirm', `${o.order_number}: pay ${inr(subtotal)} for ${qty} × ${r.product_name}. The seller sends it after you pay.`, { requirementId, orderId: o.id, kind: 'B2B_PAY_NOW' }, { push: false })
        created.push(o)
      }
      const newAwarded = r.quantity_awarded + total
      const full = newAwarded >= r.quantity_needed
      await client.query(`UPDATE b2b_requirements SET quantity_awarded=$2, status=$3, updated_at=NOW() WHERE id=$1`, [requirementId, newAwarded, full ? 'AWARDED' : 'OPEN'])
      if (full) await client.query(`UPDATE b2b_quotes SET status='NOT_SELECTED', updated_at=NOW() WHERE requirement_id=$1 AND quantity_awarded=0 AND status='SUBMITTED'`, [requirementId])
      await commit(client)
      return created
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  // ── Escrow payment ───────────────────────────────────────────────────
  /**
   * Vendors pay from the Dealkr wallet (their settlement balance): the money leaves their ledger now and is
   * held in escrow until the buyer confirms receipt. Admins can also record a payment taken outside the app.
   */
  async pay(requirementId, { method, reference = null, partial = false }, actor) {
    const m = String(method || (actor.isAdmin ? 'ONLINE' : 'WALLET')).toUpperCase()
    if (!actor.isAdmin && !PAY_METHODS_VENDOR.includes(m)) {
      throw err(400, 'Pay from your Dealkr wallet. Other payment methods are not available yet.', 'METHOD_UNAVAILABLE')
    }
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const r = (await client.query(`SELECT * FROM b2b_requirements WHERE id=$1 FOR UPDATE`, [requirementId])).rows[0]
      if (!r) throw err(404, 'Requirement not found', 'NOT_FOUND')
      if (!actor.isAdmin && r.buyer_vendor_id !== actor.vendorId) throw err(403, 'Only the buyer can pay', 'FORBIDDEN')
      const { orders, waiting } = await payableOnly((await client.query(`SELECT * FROM b2b_orders WHERE requirement_id=$1 AND status='PENDING_PAYMENT' FOR UPDATE`, [requirementId])).rows)
      if (!orders.length) throw waiting ? NOT_CONFIRMED_YET() : err(409, 'Nothing to pay for this requirement', 'NOTHING_TO_PAY')
      const adv = partial ? await advances(client, orders) : null
      const owe = (o) => (adv ? adv.get(o.id) : Number(o.subtotal))
      const amount = round2(orders.reduce((s, o) => s + owe(o), 0))
      if (m === 'WALLET') {
        if (!r.buyer_vendor_id) throw err(400, 'This requirement has no buyer wallet to pay from', 'METHOD_UNAVAILABLE')
        await lockSettlement(client, r.buyer_vendor_id)
        const hold = (await client.query(`SELECT 1 FROM settlement_holds WHERE vendor_id=$1 AND is_active=TRUE LIMIT 1`, [r.buyer_vendor_id])).rows[0]
        if (hold) throw err(409, 'Your wallet is on hold. Contact support.', 'WALLET_HOLD')
        let balance = await ledgerBalance(client, r.buyer_vendor_id)
        // Sales money now lives in the owner's wallet: use it when the earnings side is short (held money is never used).
        if (balance < amount) {
          await pullWalletToLedger(client, r.buyer_vendor_id, round2(amount - Math.max(0, balance)), { key: `b2bpay:${requirementId}:${Date.now()}`, description: `Wholesale payment for requirement ${requirementId.slice(0, 8)}` })
          balance = await ledgerBalance(client, r.buyer_vendor_id)
        }
        if (balance < amount) {
          throw err(402, `Not enough wallet balance — you need ${inr(amount)} and have ${inr(Math.max(0, balance))}.`, 'INSUFFICIENT_WALLET',
            { required: amount, balance: Math.max(0, round2(balance)), shortfall: round2(amount - Math.max(0, balance)) })
        }
      }
      const p = (await client.query(
        `INSERT INTO b2b_payments (requirement_id, payer_vendor_id, amount, method, reference) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [requirementId, r.buyer_vendor_id, amount, m, reference || `PAY-${Date.now()}`])).rows[0]
      if (m === 'WALLET') {
        await ledgerEntry(client, r.buyer_vendor_id, -amount, {
          reasonCode: 'B2B_PURCHASE', reason: `Payment held in escrow · ${r.requirement_number}`, referenceId: p.id, key: `b2bpay:${p.id}`, actorId: actor.userId || null,
        })
      }
      await client.query(`UPDATE b2b_orders SET status='PAID', payment_status='ESCROW_HELD', payment_id=$2, payment_method=$3, paid_at=NOW(), updated_at=NOW() WHERE id = ANY($1)`, [orders.map((o) => o.id), p.id, m])
      if (partial) for (const o of orders) await client.query(`UPDATE b2b_orders SET advance_amount=$2, balance_due=$3 WHERE id=$1`, [o.id, owe(o), round2(Number(o.subtotal) - owe(o))])
      if (r.status === 'AWARDED') await client.query(`UPDATE b2b_requirements SET status='IN_FULFILMENT', updated_at=NOW() WHERE id=$1`, [requirementId])
      await event(client, requirementId, null, 'PAID', actor, `${inr(amount)}${partial ? ' advance' : ''} held in escrow for ${orders.length} order(s)`)
      for (const o of orders) await notifyVendors(client, [o.seller_vendor_id], 'Payment received', paidText(o, r), { requirementId, orderId: o.id, kind: 'B2B_PAID' })
      await commit(client)
      return { ...p, amount, orders: orders.map((o) => o.id) }
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  // ── Seller fulfilment ────────────────────────────────────────────────
  async sellerUpdate(orderId, vendorId, { status, courierName, awb, trackingUrl, fulfilmentType = 'DELIVERY', pickupAt, pickupNote }, actor) {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const o = (await client.query(`SELECT * FROM b2b_orders WHERE id=$1 FOR UPDATE`, [orderId])).rows[0]
      if (!o || (!actor.isAdmin && o.seller_vendor_id !== vendorId)) throw err(404, 'Order not found', 'NOT_FOUND')
      const FLOW = { PACKED: ['PAID'], DISPATCHED: ['PAID', 'PACKED'], DELIVERED: ['DISPATCHED'] }
      if (!FLOW[status]) throw err(400, 'Invalid status', 'VALIDATION_ERROR')
      if (!FLOW[status].includes(o.status)) throw err(409, o.status === 'PENDING_PAYMENT' ? 'The buyer has not paid yet — escrow must be funded before dispatch' : `Cannot move from ${o.status} to ${status}`, 'INVALID_TRANSITION')
      if (o.direct && status === 'DELIVERED') throw err(409, 'The buyer confirms the delivery by checking the devices', 'INVALID_TRANSITION')
      // Packing (or dispatching straight from PAID) needs the seller's own invoice on file.
      if (['PACKED', 'DISPATCHED'].includes(status)) assertInvoiceAttached(o, { isVendor: !actor.isAdmin })
      if (status === 'DISPATCHED') await assertPackingProof('b2b', orderId, client)
      const pickup = status === 'DISPATCHED' && fulfilmentType === 'PICKUP'
      if (status === 'DISPATCHED' && !pickup && !(courierName && awb)) throw err(400, 'Courier name and tracking number (AWB) are required', 'VALIDATION_ERROR')
      if (pickup && !(pickupAt && new Date(pickupAt) > new Date(Date.now() - 3600000))) throw err(400, 'Choose a pickup date and time in the future', 'VALIDATION_ERROR')
      // every shipping label must be downloaded (and printed) before the pickup / dispatch is created
      if (status === 'DISPATCHED' && !actor.isAdmin) {
        await assertImeisRecorded('b2b', orderId, client)
        const { rows: dl } = await client.query(`SELECT 1 FROM courier_bookings WHERE order_kind = 'b2b' AND order_id = $1 AND status <> 'CANCELLED' AND awb = $2`, [orderId, awb || ''])
        if (!dl[0]) await assertLabelsDownloaded('b2b', orderId, client)
      }
      const sets = { PACKED: `packed_at=NOW()`, DISPATCHED: pickup ? `dispatched_at=NOW(), fulfilment_type='PICKUP', pickup_at=$3, pickup_note=$4` : `dispatched_at=NOW(), fulfilment_type='DELIVERY', courier_name=$3, awb=$4, tracking_url=$5`, DELIVERED: `delivered_at=NOW()` }[status]
      const args = status !== 'DISPATCHED' ? [orderId, status] : pickup ? [orderId, status, pickupAt, pickupNote || null] : [orderId, status, courierName, awb, trackingUrl || null]
      await client.query(`UPDATE b2b_orders SET status=$2, ${sets}, updated_at=NOW() WHERE id=$1`, args)
      await setOrderUnits(client, orderId, status)
      const note = status === 'DISPATCHED' ? (pickup ? `Pickup scheduled for ${new Date(pickupAt).toISOString()}` : `${courierName} · AWB ${awb}`) : null
      await event(client, o.requirement_id, o.id, status, actor, note)
      if (o.buyer_vendor_id) {
        const msg = status === 'PACKED' ? [`Order packed`, `${o.order_number} is packed and ready`]
          : status === 'DELIVERED' ? [`Order delivered`, `${o.order_number} was marked delivered — please confirm what you received`]
            : pickup ? [`Pickup scheduled`, `${o.order_number}: collect on ${new Date(pickupAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })}`]
              : [`Order dispatched`, `${o.order_number} is on the way with ${courierName} (AWB ${awb})`]
        await notifyVendors(client, [o.buyer_vendor_id], msg[0], msg[1], { orderId, kind: 'B2B_SHIPMENT' })
      }
      await commit(client)
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  /** Seller (or admin) cannot fulfil a paid order: buyer is refunded and the units go back on the requirement. */
  async cancelPaidOrder(orderId, vendorId, reason, actor) {
    if (!reason?.trim()) throw err(400, 'Please tell the buyer why', 'VALIDATION_ERROR')
    if (await demandFeesOn()) reason = redactContacts(reason)
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const o = (await client.query(`SELECT * FROM b2b_orders WHERE id=$1 FOR UPDATE`, [orderId])).rows[0]
      if (!o || (!actor.isAdmin && o.seller_vendor_id !== vendorId)) throw err(404, 'Order not found', 'NOT_FOUND')
      if (!['PAID', 'PACKED'].includes(o.status) && !(o.direct && o.status === 'PENDING_PAYMENT')) throw err(409, o.status === 'PENDING_PAYMENT' ? 'This order is not paid yet' : 'It is too late to cancel — the order has been dispatched', 'INVALID_TRANSITION')
      const r = (await client.query(`SELECT * FROM b2b_requirements WHERE id=$1 FOR UPDATE`, [o.requirement_id])).rows[0]
      // Nothing to refund when the buyer has not paid through Dealkr (yet).
      const refunded = await refundBuyer(client, o, o.quantity, 'cancel')
      await client.query(`UPDATE b2b_orders SET status='CANCELLED', payment_status=$3, cancel_reason=$2, released_amount=0, updated_at=NOW() WHERE id=$1`, [orderId, reason.trim(), o.payment_id ? 'REFUNDED' : 'UNPAID'])
      await releaseForOrder(client, orderId)
      // The seller failed to deliver: the offer is withdrawn unless another order on the same offer is still alive.
      await client.query(
        `UPDATE b2b_quotes SET quantity_awarded = GREATEST(0, quantity_awarded - $2),
                status = CASE WHEN quantity_awarded - $2 > 0 THEN 'PARTIALLY_SELECTED' ELSE 'WITHDRAWN' END, updated_at = NOW() WHERE id = $1`, [o.quote_id, o.quantity])
      const left = Math.max(0, r.quantity_awarded - o.quantity)
      // The units are needed again: reopen for fresh offers, giving sellers at least 48 hours.
      await client.query(
        `UPDATE b2b_requirements SET quantity_awarded=$2, status = CASE WHEN status IN ('AWARDED','IN_FULFILMENT') THEN 'OPEN' ELSE status END,
                response_deadline = GREATEST(response_deadline, NOW() + interval '48 hours'), updated_at=NOW() WHERE id=$1`, [r.id, left])
      await event(client, r.id, o.id, 'ORDER_CANCELLED', actor, reason.trim())
      if (o.buyer_vendor_id) {
        await notifyVendors(client, [o.buyer_vendor_id], 'Order cancelled by seller',
          `${o.order_number} was cancelled${refunded ? ` and ${inr(refunded)} refunded to you` : ''}. Pick another offer for the remaining units.`, { orderId, requirementId: r.id, kind: 'B2B_CANCELLED' })
      }
      await finishRequirementIfDone(client, r.id)
      await commit(client)
      await reconcileDeal(orderId)
      return { refunded }
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  // ── Pay the balance of a partial payment in the app ──────────────────
  /** Locks and checks the order the buyer wants to settle. `client` null = a plain read. */
  async _balanceOrder(db, orderId, actor, { lock = false } = {}) {
    const o = (await db.query(`SELECT * FROM b2b_orders WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`, [orderId])).rows[0]
    if (!o || !o.buyer_vendor_id || o.buyer_vendor_id !== actor.vendorId) throw err(404, 'Order not found', 'NOT_FOUND')
    this._assertBalancePayable(o)
    return o
  },

  _assertBalancePayable(o) {
    if (!(Number(o.balance_due) > 0) || o.balance_paid_at) throw err(409, 'There is no balance left to pay on this order.', 'NOTHING_DUE')
    if (o.direct || o.payment_status !== 'ESCROW_HELD' || !BALANCE_PAYABLE_STATUSES.includes(o.status)) {
      throw err(409, 'The balance cannot be paid for this order right now.', 'BALANCE_NOT_PAYABLE')
    }
  },

  /** The one place an in-app balance payment becomes escrow (caller holds the order row lock and has run `_assertBalancePayable`). */
  async _applyBalancePaid(client, o, method, ref, actor) {
    const amount = round2(o.balance_due)
    await client.query(`UPDATE b2b_orders SET balance_paid_at=NOW(), balance_paid_method=$2, balance_payment_ref=$3, updated_at=NOW() WHERE id=$1`, [o.id, method, ref])
    await event(client, o.requirement_id, o.id, 'BALANCE_PAID', actor, `${inr(amount)} balance paid in the app (${method === 'WALLET' ? 'Dealkr wallet' : 'Razorpay'}) and held in escrow`)
    await notifyVendors(client, [o.seller_vendor_id], 'Balance paid',
      `Buyer paid the balance of ${inr(amount)} in the app for ${o.order_number}. It is released to you with the rest on delivery.`,
      { orderId: o.id, kind: 'B2B_BALANCE_PAID' })
    return amount
  },

  /** Pay the balance from the Dealkr wallet. Idempotent: a second call finds nothing due. */
  async payBalanceWallet(orderId, actor) {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const o = await this._balanceOrder(client, orderId, actor, { lock: true })
      const amount = round2(o.balance_due)
      await lockSettlement(client, o.buyer_vendor_id)
      const hold = (await client.query(`SELECT 1 FROM settlement_holds WHERE vendor_id=$1 AND is_active=TRUE LIMIT 1`, [o.buyer_vendor_id])).rows[0]
      if (hold) throw err(409, 'Your wallet is on hold. Contact support.', 'WALLET_HOLD')
      let balance = await ledgerBalance(client, o.buyer_vendor_id)
      if (balance < amount) {
        await pullWalletToLedger(client, o.buyer_vendor_id, round2(amount - Math.max(0, balance)), { key: `b2bbal:${orderId}`, description: `Balance for wholesale order ${o.order_number}` })
        balance = await ledgerBalance(client, o.buyer_vendor_id)
      }
      if (balance < amount) {
        throw err(402, `Not enough wallet balance — you need ${inr(amount)} and have ${inr(Math.max(0, balance))}.`, 'INSUFFICIENT_WALLET',
          { required: amount, balance: Math.max(0, round2(balance)), shortfall: round2(amount - Math.max(0, balance)) })
      }
      const key = `b2bbal:${orderId}`
      await ledgerEntry(client, o.buyer_vendor_id, -amount, {
        reasonCode: 'B2B_PURCHASE', reason: `Balance held in escrow · ${o.order_number}`, referenceId: o.id, key, actorId: actor.userId || null,
      })
      await this._applyBalancePaid(client, o, 'WALLET', key, actor)
      await commit(client)
      return { orderId, balancePaid: true, amount }
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  /** Start (or resume) a Razorpay Checkout for the balance of one order. `amount` is in rupees. */
  async balanceRazorpayOrder(orderId, actor) {
    if (!onlinePaymentsReady()) throw err(503, 'Online payments are not available right now', 'PAYMENTS_UNAVAILABLE')
    const o = await this._balanceOrder({ query }, orderId, actor)
    const amount = round2(o.balance_due)
    let row = (await query(
      `SELECT * FROM balance_razorpay_orders WHERE kind='B2B' AND order_id=$1 AND status='CREATED' AND amount=$2 ORDER BY created_at DESC LIMIT 1`, [orderId, amount])).rows[0]
    if (!row) {
      let rzp
      try {
        rzp = await razorpay.orders.create({
          amount: paise(amount), currency: 'INR', receipt: `b2bbal-${Date.now()}`.slice(0, 40),
          notes: { purpose: 'B2B_BALANCE', order_id: orderId, vendor_id: actor.vendorId, order_number: o.order_number },
        })
      } catch (e) {
        logger.error({ err: e?.error || e?.message }, 'B2B balance Razorpay order creation failed')
        throw err(502, 'Could not start the payment. Please try again.', 'PAYMENTS_UNAVAILABLE')
      }
      row = (await query(
        `INSERT INTO balance_razorpay_orders (kind, order_id, payer_id, razorpay_order_id, amount) VALUES ('B2B',$1,$2,$3,$4) RETURNING *`,
        [orderId, actor.vendorId, rzp.id, amount])).rows[0]
    }
    return { keyId: getRazorpayKeyId(), razorpayOrderId: row.razorpay_order_id, amount, amountPaise: paise(amount), currency: 'INR', orderNumber: o.order_number }
  },

  /** The app's Checkout callback for a balance payment: signature, then Razorpay itself, then escrow. */
  async balanceRazorpayVerify(orderId, input = {}, actor) {
    const rzpOrderId = String(input.razorpayOrderId || '').slice(0, 64); const paymentId = String(input.razorpayPaymentId || '').slice(0, 64)
    const signature = String(input.razorpaySignature || '').slice(0, 128)
    if (!rzpOrderId || !paymentId || !signature) throw err(422, 'Payment details are incomplete', 'VALIDATION_ERROR')
    const row = (await query(`SELECT * FROM balance_razorpay_orders WHERE razorpay_order_id=$1 AND kind='B2B'`, [rzpOrderId])).rows[0]
    if (!row || row.order_id !== orderId || row.payer_id !== actor.vendorId) throw err(404, 'Payment not found', 'NOT_FOUND')
    const expected = crypto.createHmac('sha256', getRazorpayKeySecret()).update(`${rzpOrderId}|${paymentId}`).digest('hex')
    if (!safeEqual(expected, signature)) {
      logger.warn({ rzpOrderId }, 'B2B balance Razorpay: signature mismatch')
      throw err(400, 'We could not verify this payment. If money was deducted it will be refunded automatically.', 'PAYMENT_VERIFICATION_FAILED')
    }
    await this.settleBalanceRazorpay(rzpOrderId, paymentId, 'APP_VERIFY')
    return { orderId, balancePaid: true, amount: Number(row.amount) }
  },

  /** Recovery when the app never got the callback (and the webhook is late): ask Razorpay whether the balance was paid. */
  async balanceRazorpaySync(orderId, razorpayOrderId, actor) {
    const row = (await query(`SELECT * FROM balance_razorpay_orders WHERE razorpay_order_id=$1 AND kind='B2B'`, [String(razorpayOrderId || '')])).rows[0]
    if (!row || row.order_id !== orderId || row.payer_id !== actor.vendorId) throw err(404, 'Payment not found', 'NOT_FOUND')
    if (row.status !== 'PAID') {
      let items = []
      try { items = (await razorpay.orders.fetchPayments(row.razorpay_order_id))?.items || [] } catch { throw err(502, 'Could not check the payment. Please try again.', 'PAYMENTS_UNAVAILABLE') }
      const hit = items.find((p) => ['captured', 'authorized'].includes(p.status))
      if (!hit) throw err(409, 'No completed payment was found for this order yet', 'PAYMENT_NOT_COMPLETE')
      await this.settleBalanceRazorpay(row.razorpay_order_id, hit.id, 'APP_SYNC')
    }
    return { orderId, balancePaid: true, amount: Number(row.amount) }
  },

  /** Webhook entry. False when the Razorpay order is not a B2B balance checkout. */
  async completeBalanceByOrder(rzpOrderId, rzpPaymentId) {
    const row = (await query(`SELECT 1 FROM balance_razorpay_orders WHERE razorpay_order_id=$1 AND kind='B2B'`, [rzpOrderId])).rows[0]
    if (!row) return false
    await this.settleBalanceRazorpay(rzpOrderId, rzpPaymentId, 'WEBHOOK')
    return true
  },

  /** The one idempotent place a verified Razorpay balance payment becomes escrow. */
  async settleBalanceRazorpay(rzpOrderId, paymentId, source) {
    const pre = (await query(`SELECT * FROM balance_razorpay_orders WHERE razorpay_order_id=$1 AND kind='B2B'`, [rzpOrderId])).rows[0]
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

    const actor = { userId: null, vendorId: pre.payer_id, label: 'Razorpay' }
    const client = await getClient()
    let refundNeeded = null
    try {
      await client.query('BEGIN')
      const row = (await client.query(`SELECT * FROM balance_razorpay_orders WHERE id=$1 FOR UPDATE`, [pre.id])).rows[0]
      if (row.status === 'PAID') { await client.query('ROLLBACK'); return { skipped: true } }
      const o = (await client.query(`SELECT * FROM b2b_orders WHERE id=$1 FOR UPDATE`, [row.order_id])).rows[0]
      let ok = Boolean(o) && o.buyer_vendor_id === row.payer_id
      if (ok) { try { this._assertBalancePayable(o) } catch { ok = false } }
      if (ok && round2(o.balance_due) !== round2(row.amount)) ok = false
      if (!ok) {
        // The order changed since the Checkout started (balance paid another way, cancelled): hand the money straight back.
        await client.query(`UPDATE balance_razorpay_orders SET status='FAILED', razorpay_payment_id=$2, note=$3, updated_at=NOW() WHERE id=$1`,
          [row.id, paymentId, 'The balance was no longer due — refunded'])
        refundNeeded = round2(row.amount)
      } else {
        await this._applyBalancePaid(client, o, 'RAZORPAY', paymentId, actor)
        await client.query(`UPDATE balance_razorpay_orders SET status='PAID', razorpay_payment_id=$2, paid_at=NOW(), updated_at=NOW() WHERE id=$1`, [row.id, paymentId])
        logger.info({ rzpOrderId, source, orderId: o.id }, 'B2B balance Razorpay payment settled')
      }
      await commit(client)
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
    if (refundNeeded != null) {
      await refundOnline(paymentId, refundNeeded, `b2b-balance-unapplied:${paymentId}`)
      throw err(409, 'This balance was no longer due, so the payment was returned to you.', 'BALANCE_NOT_APPLIED')
    }
    return { settled: true }
  },

  // ── Buyer receipt → release or dispute ───────────────────────────────
  async receive(orderId, { receivedQuantity, ok = true, note, balancePaid = false }, actor) {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const o = (await client.query(`SELECT * FROM b2b_orders WHERE id=$1 FOR UPDATE`, [orderId])).rows[0]
      if (!o || (!actor.isAdmin && o.buyer_vendor_id !== actor.vendorId)) throw err(404, 'Order not found', 'NOT_FOUND')
      if (o.direct) throw err(409, 'Check each device and agree the price instead', 'DIRECT_ORDER')
      if (!['DISPATCHED', 'DELIVERED'].includes(o.status)) throw err(409, 'This order has not been dispatched yet', 'INVALID_TRANSITION')
      const got = Number(receivedQuantity ?? o.quantity)
      if (got < 0 || got > o.quantity) throw err(400, 'Invalid received quantity', 'VALIDATION_ERROR')
      const owes = Number(o.balance_due) > 0 && !o.balance_paid_at
      if (owes && got === o.quantity && ok && !balancePaid) {
        throw err(409, `Pay the balance of ${inr(o.balance_due)} in the app (or tell us you paid the seller directly), then confirm.`, 'BALANCE_DUE', { balanceDue: Number(o.balance_due) })
      }
      if (owes && got === o.quantity && ok) {
        await client.query(`UPDATE b2b_orders SET balance_paid_at=NOW(), balance_paid_method='DIRECT' WHERE id=$1`, [orderId])
        o.balance_paid_method = 'DIRECT' // postSettlement below reads the same row
      }
      await client.query(`UPDATE b2b_orders SET received_at=NOW(), received_quantity=$2, receipt_note=$3, updated_at=NOW() WHERE id=$1`, [orderId, got, note || null])
      if (got === o.quantity && ok) {
        const s = await postSettlement(client, o, o.quantity)
        await client.query(`UPDATE b2b_orders SET status='COMPLETED', payment_status='RELEASED', released_at=NOW(), released_amount=$2, updated_at=NOW() WHERE id=$1`, [orderId, s.payable])
        await event(client, o.requirement_id, o.id, 'RECEIVED', actor, 'Buyer confirmed receipt — payment released to seller')
        await notifyVendors(client, [o.seller_vendor_id], 'Payment released', `${inr(s.payable)} for ${o.order_number} was added to your wallet`, { orderId, kind: 'B2B_RELEASED' })
      } else {
        await client.query(`UPDATE b2b_orders SET status='DISPUTED', dispute_status='OPEN', dispute_reason=$2, updated_at=NOW() WHERE id=$1`, [orderId, note || (got < o.quantity ? `Received ${got} of ${o.quantity}` : 'Item not as described')])
        await event(client, o.requirement_id, o.id, 'DISPUTED', actor, note || `Received ${got} of ${o.quantity}`)
        await notifyVendors(client, [o.seller_vendor_id], 'Buyer reported an issue', `${o.order_number}: ${note || `received ${got} of ${o.quantity}`}. Dealkr will review and resolve it.`, { orderId, kind: 'B2B_DISPUTE' })
      }
      await finishRequirementIfDone(client, o.requirement_id)
      await commit(client)
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  // ── Direct deal: per-device QC → seller decision → buyer pays the seller ─────────────

  /** The devices of a direct order as the QC screen needs them: line, name, IMEI, listed price (and the QC result once saved). */
  async orderDevicesFor(orderId, viewer) {
    const d = await b2b.orderDetail(orderId, viewer)
    const o = d.order
    if (!o.direct) return { direct: false, devices: [] }
    const { rows: saved } = await query(`SELECT * FROM b2b_order_devices WHERE order_id=$1 ORDER BY line_no`, [orderId])
    return { direct: true, qcStatus: o.qc_status, finalAmount: o.final_amount == null ? null : Number(o.final_amount), devices: expectedDevices(o, d.devices).map((e) => deviceView(e, saved.find((x) => x.line_no === e.lineNo))) }
  },

  /**
   * Buyer saves the QC of EVERY device (one line each): OK, PRICE_CUT (a lower price + what is wrong) or RETURN (not accepted).
   * Any cut or return goes to the seller to decide; otherwise the price is agreed straight away.
   */
  async submitQc(orderId, { devices } = {}, actor) {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const o = (await client.query(`SELECT * FROM b2b_orders WHERE id=$1 FOR UPDATE`, [orderId])).rows[0]
      if (!o || (!actor.isAdmin && o.buyer_vendor_id !== actor.vendorId)) throw err(404, 'Order not found', 'NOT_FOUND')
      if (!o.direct) throw err(409, 'This is an older escrow order — confirm receipt instead', 'NOT_DIRECT')
      if (!['DISPATCHED', 'DELIVERED'].includes(o.status)) throw err(409, 'The seller has not dispatched this order yet', 'INVALID_TRANSITION')
      if (o.qc_status !== 'NONE') throw err(409, 'The devices have already been checked', 'ALREADY_CHECKED')
      const expected = expectedDevices(o, await orderUnits(orderId))
      if (!Array.isArray(devices) || devices.length !== expected.length) throw err(422, `Check all ${expected.length} device${expected.length === 1 ? '' : 's'} — one result for each`, 'VALIDATION_ERROR')
      const seen = new Set()
      const rows = expected.map((e) => {
        const given = devices.find((x) => Number(x.lineNo) === e.lineNo)
        if (!given || seen.has(e.lineNo)) throw err(422, `Device ${e.lineNo} is missing or repeated`, 'VALIDATION_ERROR')
        seen.add(e.lineNo)
        const result = String(given.result || '').toUpperCase()
        if (!['OK', 'PRICE_CUT', 'RETURN'].includes(result)) throw err(422, `Choose OK, lower price or return for device ${e.lineNo}`, 'VALIDATION_ERROR')
        const note = String(given.note || '').trim().slice(0, 500)
        let proposed = null
        if (result === 'PRICE_CUT') {
          proposed = round2(Number(given.price))
          if (!(proposed > 0) || proposed >= e.listedPrice) throw err(422, `Device ${e.lineNo}: the new price must be above ₹0 and below ${inr(e.listedPrice)}`, 'VALIDATION_ERROR')
        }
        if (result !== 'OK' && note.length < 3) throw err(422, `Device ${e.lineNo}: write what is wrong`, 'VALIDATION_ERROR')
        return { ...e, result, note, proposed }
      })
      for (const r of rows) {
        const decision = r.result === 'OK' ? 'ACCEPTED' : r.result === 'RETURN' ? 'DECLINED' : 'NONE'
        await client.query(
          `INSERT INTO b2b_order_devices (order_id, line_no, unit_no, name, listed_price, qc_result, qc_note, proposed_price, seller_decision, final_price, decided_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $9 = 'NONE' THEN NULL ELSE NOW() END)`,
          [orderId, r.lineNo, r.unitNo, r.name, r.listedPrice, r.result, r.note || null, r.proposed, decision, r.result === 'OK' ? r.listedPrice : null])
      }
      const needsSeller = rows.some((r) => r.result === 'PRICE_CUT')
      await client.query(`UPDATE b2b_orders SET received_at=NOW(), received_quantity=$2, qc_status=$3, status = CASE WHEN status='DISPATCHED' THEN 'DELIVERED' ELSE status END, updated_at=NOW() WHERE id=$1`,
        [orderId, rows.filter((r) => r.result !== 'RETURN').length, needsSeller ? 'SELLER_DECISION' : 'AGREED'])
      await setOrderUnits(client, orderId, 'DELIVERED')
      await event(client, o.requirement_id, o.id, 'QC_DONE', actor, `${rows.filter((r) => r.result === 'OK').length} OK · ${rows.filter((r) => r.result === 'PRICE_CUT').length} lower price · ${rows.filter((r) => r.result === 'RETURN').length} returned`)
      if (!needsSeller) await agree(client, o, actor)
      else await notifyVendors(client, [o.seller_vendor_id], 'Buyer checked your devices', `${o.order_number}: some devices have a lower price. Open the order to accept or decline each one.`, { orderId, kind: 'B2B_QC_DECISION' })
      await commit(client)
      await reconcileDeal(orderId)
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  /** Seller accepts or declines each lowered price. A declined device goes back to the seller and is not paid for. */
  async decideQc(orderId, vendorId, { decisions } = {}, actor) {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const o = (await client.query(`SELECT * FROM b2b_orders WHERE id=$1 FOR UPDATE`, [orderId])).rows[0]
      if (!o || (!actor.isAdmin && o.seller_vendor_id !== vendorId)) throw err(404, 'Order not found', 'NOT_FOUND')
      if (!o.direct || o.qc_status !== 'SELLER_DECISION') throw err(409, 'There is no price waiting for your decision', 'INVALID_TRANSITION')
      const open = (await client.query(`SELECT * FROM b2b_order_devices WHERE order_id=$1 AND qc_result='PRICE_CUT' AND seller_decision='NONE' FOR UPDATE`, [orderId])).rows
      if (!Array.isArray(decisions) || !decisions.length) throw err(422, 'Choose accept or decline for each device', 'VALIDATION_ERROR')
      for (const d of decisions) {
        const row = open.find((x) => x.line_no === Number(d.lineNo))
        const choice = String(d.decision || '').toUpperCase()
        if (!row || !['ACCEPT', 'DECLINE'].includes(choice)) throw err(422, `Device ${d.lineNo}: choose accept or decline`, 'VALIDATION_ERROR')
        await client.query(`UPDATE b2b_order_devices SET seller_decision=$3, final_price=$4, decided_at=NOW() WHERE order_id=$1 AND line_no=$2`,
          [orderId, row.line_no, choice === 'ACCEPT' ? 'ACCEPTED' : 'DECLINED', choice === 'ACCEPT' ? row.proposed_price : null])
        row.seller_decision = 'done'
      }
      const left = (await client.query(`SELECT COUNT(*)::int n FROM b2b_order_devices WHERE order_id=$1 AND qc_result='PRICE_CUT' AND seller_decision='NONE'`, [orderId])).rows[0].n
      await event(client, o.requirement_id, o.id, 'QC_DECIDED', actor, `Seller answered ${decisions.length} lowered price${decisions.length === 1 ? '' : 's'}`)
      if (!left) await agree(client, o, actor)
      await commit(client)
      await reconcileDeal(orderId)
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  /** The seller tells the buyer which UPI ID to pay (shown on the buyer's pay screen). */
  async setSellerUpi(orderId, vendorId, upiId, actor) {
    const upi = String(upiId || '').trim()
    if (!/^[a-zA-Z0-9._-]{2,256}@[a-zA-Z][a-zA-Z0-9]{1,63}$/.test(upi)) throw err(422, 'Enter a valid UPI ID, like name@bank', 'VALIDATION_ERROR')
    const o = (await query(`SELECT seller_vendor_id, direct, status FROM b2b_orders WHERE id=$1`, [orderId])).rows[0]
    if (!o || (!actor.isAdmin && o.seller_vendor_id !== vendorId)) throw err(404, 'Order not found', 'NOT_FOUND')
    if (!o.direct) throw err(409, 'This order is paid through escrow', 'NOT_DIRECT')
    if (['COMPLETED', 'CANCELLED'].includes(o.status)) throw err(409, 'This order is finished', 'INVALID_TRANSITION')
    await query(`UPDATE b2b_orders SET seller_upi=$2, updated_at=NOW() WHERE id=$1`, [orderId, upi])
  },

  /** The buyer has paid the seller directly. Needs the agreed amount; UPI needs its reference. Completes the order. */
  async payDirect(orderId, { method, reference } = {}, actor) {
    const m = String(method || '').toUpperCase()
    if (!['UPI', 'CASH'].includes(m)) throw err(422, 'Choose UPI or cash', 'VALIDATION_ERROR')
    const ref = String(reference || '').trim().slice(0, 80)
    if (m === 'UPI' && ref.length < 6) throw err(422, 'Enter the UPI reference (UTR) of your payment', 'VALIDATION_ERROR')
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const o = (await client.query(`SELECT * FROM b2b_orders WHERE id=$1 FOR UPDATE`, [orderId])).rows[0]
      if (!o || (!actor.isAdmin && o.buyer_vendor_id !== actor.vendorId)) throw err(404, 'Order not found', 'NOT_FOUND')
      if (!o.direct || o.qc_status !== 'AGREED') throw err(409, 'Check the devices and agree the price first', 'INVALID_TRANSITION')
      if (o.status === 'COMPLETED' || o.payment_id) throw err(409, 'This order is already paid', 'ALREADY_PAID')
      if (!(Number(o.final_amount) > 0)) throw err(409, 'There is nothing to pay for this order', 'NOTHING_TO_PAY')
      await client.query(
        `UPDATE b2b_orders SET status='COMPLETED', payment_status='RELEASED', direct_pay_method=$2, direct_pay_reference=$3, direct_paid_at=NOW(),
                released_at=NOW(), released_amount=final_amount, seller_payable=final_amount, updated_at=NOW() WHERE id=$1`, [orderId, m, ref || null])
      await event(client, o.requirement_id, o.id, 'PAID_DIRECT', actor, `${inr(Number(o.final_amount))} paid to the seller ${m === 'UPI' ? `by UPI (${ref})` : 'in cash'}`)
      await notifyVendors(client, [o.seller_vendor_id], 'Payment received', `${inr(Number(o.final_amount))} for ${o.order_number} was paid to you ${m === 'UPI' ? 'by UPI' : 'in cash'}. Please check your account.`, { orderId, kind: 'B2B_RELEASED' })
      await finishRequirementIfDone(client, o.requirement_id)
      await commit(client)
      await reconcileDeal(orderId)
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  // ── Admin: resolve a dispute ─────────────────────────────────────────
  async resolveDispute(orderId, { decision, releaseQuantity, note }, actor) {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const o = (await client.query(`SELECT * FROM b2b_orders WHERE id=$1 FOR UPDATE`, [orderId])).rows[0]
      if (!o) throw err(404, 'Order not found', 'NOT_FOUND')
      if (o.status !== 'DISPUTED') throw err(409, 'This order has no open dispute', 'INVALID_TRANSITION')
      if (decision === 'RELEASE') {
        const s = await postSettlement(client, o, o.quantity)
        await client.query(`UPDATE b2b_orders SET status='COMPLETED', payment_status='RELEASED', released_at=NOW(), released_amount=$2, dispute_status='RESOLVED_RELEASED', dispute_resolution=$3, updated_at=NOW() WHERE id=$1`, [orderId, s.payable, note || null])
      } else if (decision === 'REFUND') {
        await refundBuyer(client, o, o.quantity, 'dispute')
        await client.query(`UPDATE b2b_orders SET status='REFUNDED', payment_status='REFUNDED', released_amount=0, dispute_status='RESOLVED_REFUNDED', dispute_resolution=$2, updated_at=NOW() WHERE id=$1`, [orderId, note || null])
      } else if (decision === 'PARTIAL') {
        const q = Number(releaseQuantity)
        if (!(q > 0 && q < o.quantity)) throw err(400, 'Release quantity must be between 1 and the order quantity', 'VALIDATION_ERROR')
        const s = await postSettlement(client, o, q)
        await refundBuyer(client, o, o.quantity - q, 'dispute')
        await client.query(`UPDATE b2b_orders SET status='COMPLETED', payment_status='RELEASED', released_at=NOW(), released_amount=$2, dispute_status='RESOLVED_PARTIAL', dispute_resolution=$3, updated_at=NOW() WHERE id=$1`, [orderId, s.payable, note || null])
      } else throw err(400, 'Decision must be RELEASE, REFUND or PARTIAL', 'VALIDATION_ERROR')
      await event(client, o.requirement_id, o.id, 'DISPUTE_RESOLVED', actor, `${decision}${note ? ` — ${note}` : ''}`)
      await notifyVendors(client, [o.seller_vendor_id, o.buyer_vendor_id].filter(Boolean), 'Dispute resolved', `${o.order_number}: ${decision.toLowerCase()}`, { orderId, kind: 'B2B_DISPUTE' })
      await finishRequirementIfDone(client, o.requirement_id)
      await commit(client)
    } catch (x) { await client.query('ROLLBACK').catch(() => {}); throw x } finally { client.release() }
  },

  // ── Orders ───────────────────────────────────────────────────────────
  /** `bucket`: active (needs attention / in motion) · done (completed, cancelled, refunded). */
  async listOrders({ vendorId = null, role, status, bucket, sellerId, search, page = 1, limit = 25 } = {}) {
    const where = []; const params = []
    const p = (v) => { params.push(v); return `$${params.length}` }
    if (vendorId) where.push(role === 'selling' ? `o.seller_vendor_id = ${p(vendorId)}` : `o.buyer_vendor_id = ${p(vendorId)}`)
    if (status) where.push(`o.status = ${p(status)}`)
    if (bucket === 'active') where.push(`o.status = ANY(${p(OPEN_ORDER_STATUSES)})`)
    if (bucket === 'done') where.push(`o.status <> ALL(${p(OPEN_ORDER_STATUSES)})`)
    if (sellerId) where.push(`o.seller_vendor_id = ${p(sellerId)}`)
    if (search) { const s = p(`%${search}%`); where.push(`(o.order_number ILIKE ${s} OR r.product_name ILIKE ${s} OR sv.name ILIKE ${s} OR o.awb ILIKE ${s})`) }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const lim = Math.min(100, Number(limit) || 25); const off = (Math.max(1, Number(page)) - 1) * lim
    const base = `FROM b2b_orders o JOIN b2b_requirements r ON r.id=o.requirement_id JOIN vendors sv ON sv.id=o.seller_vendor_id LEFT JOIN vendors bv ON bv.id=o.buyer_vendor_id ${w}`
    const cnt = await query(`SELECT COUNT(*)::int n ${base}`, params)
    const { rows } = await query(
      `SELECT o.*, r.product_name, r.requirement_number, r.storage, r.model_key, sv.name AS seller_name, COALESCE(bv.name,'Dealkr') AS buyer_name,
              (SELECT p.thumbnail_url FROM products p WHERE p.deleted_at IS NULL AND p.thumbnail_url IS NOT NULL AND COALESCE(r.model_key,'') <> ''
                  AND (' ' || btrim(regexp_replace(lower(p.name), '[^a-z0-9]+', ' ', 'g')) || ' ') LIKE '% ' || r.model_key || ' %' LIMIT 1) AS thumbnail_url
         ${base} ORDER BY (o.status='DISPUTED') DESC, o.created_at DESC LIMIT ${lim} OFFSET ${off}`, params)
    const n = (x) => (x == null ? x : Number(x))
    const locked = vendorId && await demandFeesOn() ? await lockedOrders(rows) : new Set()
    const hide = (o) => (locked.has(o.id) ? { ...cleanOrderText(o), product_name: redactContacts(o.product_name), locked: true, seller_upi: null, direct_pay_reference: null, ...(role === 'selling' ? { buyer_name: HIDDEN_BUYER } : {}) } : o)
    return { data: rows.map(hide).map((o) => ({ ...stripInvoicePath(o), unit_price: n(o.unit_price), subtotal: n(o.subtotal), commission_percent: n(o.commission_percent), commission_amount: n(o.commission_amount), seller_payable: n(o.seller_payable), released_amount: n(o.released_amount), advance_amount: n(o.advance_amount), balance_due: n(o.balance_due) })), pagination: { page: Number(page), limit: lim, total: cnt.rows[0].n } }
  },

  /** Order tracking: the order, its requirement, who the other party is (revealed once paid), payment and event trail. */
  async orderDetail(orderId, viewer) {
    const o = (await query(`SELECT * FROM b2b_orders WHERE id=$1`, [orderId])).rows[0]
    if (!o) throw err(404, 'Order not found', 'NOT_FOUND')
    const isBuyer = viewer.vendorId && o.buyer_vendor_id === viewer.vendorId
    const isSeller = viewer.vendorId && o.seller_vendor_id === viewer.vendorId
    if (!viewer.isAdmin && !isBuyer && !isSeller) throw err(404, 'Order not found', 'NOT_FOUND')
    const r = (await query(`${REQ_CARD()} WHERE r.id=$1`, [o.requirement_id])).rows[0]
    const seller = (await query(
      `SELECT v.id, v.name, v.phone, s.city, s.pincode, s.address_line1 AS address FROM vendors v
         LEFT JOIN LATERAL (SELECT city, pincode, address_line1 FROM shops WHERE vendor_id = v.id ORDER BY created_at LIMIT 1) s ON true WHERE v.id=$1`, [o.seller_vendor_id])).rows[0]
    const buyer = o.buyer_vendor_id ? (await query(`SELECT id, name, phone FROM vendors WHERE id=$1`, [o.buyer_vendor_id])).rows[0] : null
    const fees = !viewer.isAdmin && await demandFeesOn()
    const locked = fees ? Boolean(await orderLock(o)) : false
    const paid = !locked && !['PENDING_PAYMENT', 'CANCELLED'].includes(o.status)
    const leadFee = isSeller ? await orderLeadFee(o) : null
    const events = (await query(
      `SELECT type, actor_label, note, created_at FROM b2b_events
        WHERE requirement_id=$1 AND (order_id=$2 OR (order_id IS NULL AND type IN ('POSTED','PAID'))) ORDER BY created_at`, [o.requirement_id, orderId])).rows
    const payment = o.payment_id ? (await query(`SELECT amount, method, reference, status, paid_at FROM b2b_payments WHERE id=$1`, [o.payment_id])).rows[0] : null
    const n = (x) => (x == null ? x : Number(x))
    const prices = new Map(o.device_prices?.map((device) => [device.unit_no, device.unit_price]))
    const devices = (await orderUnits(orderId)).map((device) => ({
      ...device,
      imei: paid || isSeller ? device.imei : maskImei(device.imei),
      unit_price: prices.get(device.unit_no) ?? Number(o.unit_price),
    }))
    return {
      devices,
      order: { ...stripInvoicePath(locked ? { ...cleanOrderText(o), seller_upi: null, direct_pay_reference: null } : o), unit_price: n(o.unit_price), subtotal: n(o.subtotal), commission_percent: n(o.commission_percent), commission_amount: n(o.commission_amount), seller_payable: n(o.seller_payable), released_amount: n(o.released_amount), advance_amount: n(o.advance_amount), balance_due: n(o.balance_due) },
      requirement: locked ? { ...cleanRequirement(num(r)), ...(isSeller ? { buyer_name: HIDDEN_BUYER } : {}) } : num(r),
      seller: { name: seller?.name, ...(paid && !isSeller ? { phone: seller?.phone, city: seller?.city, pincode: seller?.pincode, address: seller?.address } : { city: seller?.city }) },
      // a seller that paid its lead fee may call the buyer even before the buyer has paid
      buyer: buyer ? { name: locked && isSeller ? HIDDEN_BUYER : buyer.name, ...((paid || leadFee?.status === 'PAID') && !isBuyer ? { phone: buyer.phone } : {}) } : { name: 'Dealkr' },
      locked,
      leadFee,
      payment: payment ? { ...payment, amount: Number(payment.amount) } : null,
      events: fees ? events.map((e) => ({ ...e, note: redactContacts(e.note) })) : events,
      viewer: { isBuyer: Boolean(isBuyer), isSeller: Boolean(isSeller), isAdmin: Boolean(viewer.isAdmin) },
    }
  },

  /** What the payment screen shows and what `pay` will check — the same ledger sum. */
  async walletFor(vendorId) {
    const ledger = await ledgerBalance({ query }, vendorId)
    const owner = (await query(`SELECT user_id FROM vendor_users WHERE vendor_id=$1 AND role='VENDOR_OWNER' AND is_active AND deleted_at IS NULL ORDER BY created_at LIMIT 1`, [vendorId])).rows[0]?.user_id
    const wallet = owner ? Number((await query(`SELECT balance FROM wallets WHERE user_id=$1`, [owner])).rows[0]?.balance || 0) : 0
    const h = await holdState({ query }, vendorId)
    const balance = Math.max(0, ledger) + (h.whole ? 0 : Math.max(0, wallet - h.amount))
    const hold = (await query(`SELECT 1 FROM settlement_holds WHERE vendor_id=$1 AND is_active=TRUE LIMIT 1`, [vendorId])).rows[0]
    return { balance: Math.max(0, round2(balance)), onHold: Boolean(hold), methods: [{ id: 'WALLET', label: 'Dealkr wallet', available: !hold }] }
  },

  // ── Admin overview ───────────────────────────────────────────────────
  async adminRequirements({ status, search, page = 1, limit = 25 } = {}) {
    await expireStale()
    const where = []; const params = []
    const p = (v) => { params.push(v); return `$${params.length}` }
    if (status) where.push(`r.status = ${p(status)}`)
    if (search) { const s = p(`%${search}%`); where.push(`(r.product_name ILIKE ${s} OR r.requirement_number ILIKE ${s} OR r.title ILIKE ${s} OR bv.name ILIKE ${s})`) }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const lim = Math.min(100, Number(limit) || 25); const off = (Math.max(1, Number(page)) - 1) * lim
    const cnt = await query(`SELECT COUNT(*)::int n FROM b2b_requirements r LEFT JOIN vendors bv ON bv.id=r.buyer_vendor_id ${w}`, params)
    const extra = `, (SELECT COALESCE(SUM(subtotal),0) FROM b2b_orders o WHERE o.requirement_id=r.id AND o.status<>'CANCELLED') AS order_value,
      (SELECT COUNT(*)::int FROM b2b_orders o WHERE o.requirement_id=r.id AND o.status IN ('DISPATCHED','DELIVERED','COMPLETED')) AS dispatched_orders,
      (SELECT COUNT(*)::int FROM b2b_orders o WHERE o.requirement_id=r.id AND o.status<>'CANCELLED') AS order_count,
      (SELECT COALESCE(SUM(views),0)::int FROM b2b_requirement_views vw WHERE vw.requirement_id=r.id) AS view_count`
    const { rows } = await query(`${REQ_CARD(extra)} ${w} ORDER BY r.created_at DESC LIMIT ${lim} OFFSET ${off}`, params)
    return { data: rows.map((r) => ({ ...num(r), order_value: Number(r.order_value) })), pagination: { page: Number(page), limit: lim, total: cnt.rows[0].n } }
  },

  async stats() {
    await expireStale()
    const r = (await query(
      `SELECT COUNT(*) FILTER (WHERE status='OPEN')::int AS open_requirements,
              COUNT(*)::int AS total_requirements,
              (SELECT COUNT(*)::int FROM b2b_quotes WHERE status <> 'WITHDRAWN') AS quotes_received,
              (SELECT COUNT(*)::int FROM b2b_orders WHERE status NOT IN ('CANCELLED')) AS orders,
              (SELECT COALESCE(SUM(subtotal),0) FROM b2b_orders WHERE status NOT IN ('CANCELLED','PENDING_PAYMENT')) AS order_value,
              (SELECT COUNT(*)::int FROM b2b_orders WHERE status IN ('DISPATCHED','DELIVERED','COMPLETED')) AS dispatched,
              (SELECT COUNT(*)::int FROM b2b_orders WHERE status='COMPLETED') AS completed,
              (SELECT COUNT(*)::int FROM b2b_orders WHERE status='DISPUTED') AS disputes,
              (SELECT COUNT(*)::int FROM b2b_orders WHERE status='PENDING_PAYMENT') AS awaiting_payment,
              (SELECT COUNT(*)::int FROM b2b_orders WHERE status IN ('PAID','PACKED')) AS awaiting_dispatch,
              (SELECT COALESCE(SUM(subtotal),0) FROM b2b_orders WHERE payment_status='ESCROW_HELD') AS escrow_held,
              (SELECT COALESCE(SUM(released_amount),0) FROM b2b_orders WHERE payment_status='RELEASED' AND NOT direct) AS released_to_sellers,
              (SELECT COALESCE(SUM(subtotal*commission_percent/100) FILTER (WHERE status='COMPLETED'),0) FROM b2b_orders) AS commission_earned
         FROM b2b_requirements`)).rows[0]
    const n = Number
    return { ...r, order_value: n(r.order_value), escrow_held: n(r.escrow_held), released_to_sellers: n(r.released_to_sellers), commission_earned: round2(r.commission_earned) }
  },

  /** Dashboard: what is really in demand, how well it is served and where buyers are left waiting. */
  async demandInsights({ days = 30 } = {}) {
    await expireStale()
    const d = Math.min(365, Math.max(1, Number(days) || 30))
    const since = `NOW() - ($1 || ' days')::interval`
    const funnel = (await query(
      `SELECT COUNT(*)::int AS posted,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM b2b_quotes q WHERE q.requirement_id = r.id AND q.status <> 'WITHDRAWN'))::int AS quoted,
              COUNT(*) FILTER (WHERE r.quantity_awarded > 0)::int AS awarded,
              COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM b2b_orders o WHERE o.requirement_id = r.id AND (o.payment_id IS NOT NULL OR o.direct)))::int AS paid,
              COUNT(*) FILTER (WHERE r.status = 'COMPLETED')::int AS completed,
              COALESCE(SUM(r.quantity_needed), 0)::int AS units_needed, COALESCE(SUM(r.quantity_awarded), 0)::int AS units_awarded,
              COUNT(*) FILTER (WHERE r.is_urgent)::int AS urgent,
              COUNT(*) FILTER (WHERE r.quantity_needed >= ${BULK_FROM})::int AS bulk
         FROM b2b_requirements r WHERE r.created_at >= ${since}`, [d])).rows[0]
    const speed = (await query(
      `SELECT ROUND(AVG(EXTRACT(EPOCH FROM (fq.first_quote - r.created_at)) / 60))::int AS avg_minutes_to_first_offer
         FROM b2b_requirements r JOIN LATERAL (SELECT MIN(created_at) AS first_quote FROM b2b_quotes q WHERE q.requirement_id = r.id) fq ON fq.first_quote IS NOT NULL
        WHERE r.created_at >= ${since}`, [d])).rows[0]
    const reach = (await query(
      `SELECT COUNT(DISTINCT vendor_id)::int AS vendors_viewed, COALESCE(SUM(views),0)::int AS views, COUNT(*) FILTER (WHERE dismissed_at IS NOT NULL)::int AS dismissed
         FROM b2b_requirement_views v JOIN b2b_requirements r ON r.id = v.requirement_id WHERE r.created_at >= ${since}`, [d])).rows[0]
    const top = (await query(
      `WITH rr AS (
         SELECT r.*, COALESCE(NULLIF(r.model_key, ''), lower(r.product_name)) AS mkey
           FROM b2b_requirements r WHERE r.created_at >= ${since} AND r.status <> 'CANCELLED')
       SELECT rr.mkey AS model, MIN(rr.product_name) AS example, MIN(rr.brand) AS brand,
              COUNT(*)::int AS requests, SUM(rr.quantity_needed)::int AS units_needed, SUM(rr.quantity_awarded)::int AS units_awarded,
              ROUND(AVG(rr.target_price))::int AS avg_target,
              (SELECT COUNT(*)::int FROM b2b_quotes q JOIN rr r2 ON r2.id = q.requirement_id WHERE r2.mkey = rr.mkey AND q.status <> 'WITHDRAWN') AS offers,
              (SELECT p.thumbnail_url FROM products p WHERE p.deleted_at IS NULL AND p.thumbnail_url IS NOT NULL AND rr.mkey <> ''
                  AND (' ' || btrim(regexp_replace(lower(p.name), '[^a-z0-9]+', ' ', 'g')) || ' ') LIKE '% ' || rr.mkey || ' %' LIMIT 1) AS thumbnail_url
         FROM rr GROUP BY rr.mkey ORDER BY units_needed DESC, requests DESC LIMIT 10`, [d])).rows
    const waiting = (await query(
      `SELECT r.id, r.requirement_number, r.product_name, r.quantity_needed, r.target_price, r.target_price_max, r.created_at, r.response_deadline, r.status, r.is_urgent,
              COALESCE(bv.name, 'Dealkr') AS buyer_name,
              (SELECT COALESCE(SUM(views),0)::int FROM b2b_requirement_views v WHERE v.requirement_id = r.id) AS view_count
         FROM b2b_requirements r LEFT JOIN vendors bv ON bv.id = r.buyer_vendor_id
        WHERE r.created_at >= ${since} AND r.status IN ('OPEN','EXPIRED') AND r.quantity_awarded = 0
          AND NOT EXISTS (SELECT 1 FROM b2b_quotes q WHERE q.requirement_id = r.id AND q.status <> 'WITHDRAWN')
          AND r.created_at < NOW() - interval '2 hours'
        ORDER BY r.is_urgent DESC, r.created_at LIMIT 10`, [d])).rows
    const n = Number
    return {
      days: d,
      funnel: { ...funnel, fill_rate: funnel.units_needed ? round2(funnel.units_awarded / funnel.units_needed) : 0 },
      avgMinutesToFirstOffer: speed.avg_minutes_to_first_offer,
      reach,
      topModels: top.map((t) => ({ ...t, fill_rate: t.units_needed ? round2(t.units_awarded / t.units_needed) : 0, avg_target: t.avg_target != null ? n(t.avg_target) : null })),
      unserved: waiting.map((w) => ({ ...w, target_price: w.target_price != null ? n(w.target_price) : null, target_price_max: w.target_price_max != null ? n(w.target_price_max) : null })),
    }
  },

  async vendorOptions() {
    const { rows } = await query(`SELECT id, name FROM vendors WHERE status IN ('ACTIVE','VERIFIED') ORDER BY name`)
    return rows
  },

  async getSettings() {
    const d = Number((await query(`SELECT value FROM app_settings WHERE key='b2b_commission_percent'`)).rows[0]?.value ?? 10)
    const { rows } = await query(
      `SELECT v.id, v.name, v.b2b_commission_percent AS override,
              (SELECT COUNT(*)::int FROM b2b_orders o WHERE o.seller_vendor_id=v.id AND o.status<>'CANCELLED') AS orders
         FROM vendors v WHERE v.status IN ('ACTIVE','VERIFIED') ORDER BY v.name`)
    return { defaultPercent: d, vendors: rows.map((v) => ({ ...v, override: v.override != null ? Number(v.override) : null })) }
  },
  async setDefaultCommission(pct) {
    if (!(pct >= 0 && pct <= 50)) throw err(400, 'Commission must be between 0 and 50', 'VALIDATION_ERROR')
    await query(`INSERT INTO app_settings (key, value, description) VALUES ('b2b_commission_percent', $1::jsonb, 'Default B2B commission %') ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=NOW()`, [JSON.stringify(pct)])
  },
  async setVendorCommission(vendorId, pct) {
    if (pct !== null && !(pct >= 0 && pct <= 50)) throw err(400, 'Commission must be between 0 and 50', 'VALIDATION_ERROR')
    await query(`UPDATE vendors SET b2b_commission_percent=$2 WHERE id=$1`, [vendorId, pct])
  },
}

/** Vendors (of those given) that hold live stock matching the requirement → Map(vendorId → { stock }). */
async function matchedVendors(client, req, vendorIds) {
  const out = new Map()
  const first = (req.model_key || '').split(' ').filter(Boolean).sort((a, b) => b.length - a.length)[0]
  if (!first || !vendorIds.length) return out
  const { rows } = await client.query(
    `SELECT p.owner_vendor_id AS vendor_id, p.name, p.brand, p.condition, p.battery_health, p.specifications->>'storage' AS storage, sp.stock_quantity AS stock
       FROM shop_products sp JOIN products p ON p.id = sp.product_id
      WHERE p.owner_vendor_id = ANY($1) AND sp.deleted_at IS NULL AND p.deleted_at IS NULL
        AND sp.approval_status = 'APPROVED' AND sp.listing_status = 'ACTIVE' AND sp.stock_quantity > 0
        AND lower(p.name) LIKE '%' || $2 || '%'`, [vendorIds, first])
  const byVendor = new Map()
  for (const l of rows) { (byVendor.get(l.vendor_id) || byVendor.set(l.vendor_id, []).get(l.vendor_id)).push({ ...l, stock: Number(l.stock), battery_health: l.battery_health != null ? Number(l.battery_health) : null }) }
  for (const [vendorId, listings] of byVendor) {
    const m = matchInventory(req, listings)
    if (m.level === 'EXACT') out.set(vendorId, { stock: m.stock })
  }
  return out
}
