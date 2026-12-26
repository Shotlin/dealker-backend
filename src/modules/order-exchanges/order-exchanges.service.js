/**
 * Order exchanges — a saved trade-in (sell_requests, type EXCHANGE) that is deducted from an order and
 * collected by the delivery person when the new product is handed over.
 *
 * Lifecycle (order_exchanges.status):
 *   SCHEDULED → PICKUP_WITH_DELIVERY (parcel out for delivery) → COLLECTED → VERIFIED → COMPLETED
 *                                                                   └→ REVALUED (worth less) / REJECTED (not accepted)
 *   CANCELLED when the order (or its parcel) is cancelled before the device was collected.
 *
 * Money rule (decision to confirm): if the old device does not match what the customer declared, the customer
 * pays the difference — `difference_due` = credit − revalued amount (the whole credit when REJECTED). For COD /
 * partial orders it is added to the amount still due, so the existing delivery roll-up collects it. For prepaid
 * orders it is only recorded and staff collect it.
 *
 * The credit is computed here, on the server, by ONE resolver used by both the cart bill and order placement.
 *
 * @module modules/order-exchanges/order-exchanges.service
 */

import { query } from '../../config/database.js'
import { creditInfo } from '../sell-requests/exchange-programs.service.js'
import { assertExchangeNearby, coordsForAddress } from '../sell-requests/exchange-radius.js'
import { SellError, tx, addEvent as addRequestEvent } from '../sell-requests/sell-requests.service.js'
import { serializeMedia } from '../sell-requests/evidence.service.js'
import { getQc } from '../sell-requests/request-qc.service.js'

const num = (v) => (v == null ? 0 : Number(v))
const money = (v) => Math.round((Number(v) + Number.EPSILON) * 100) / 100
const OPEN_REQUEST = ['PENDING', 'IN_PROGRESS', 'APPROVED']
const FINAL = ['COMPLETED', 'REVALUED', 'REJECTED', 'CANCELLED']

export const EXCHANGE_STEPS = [
  { key: 'SCHEDULED', label: 'Exchange scheduled', hint: 'Your old device will be collected when your new product is delivered.' },
  { key: 'PICKUP_WITH_DELIVERY', label: 'Pickup with delivery', hint: 'Keep your old device ready — the delivery person will collect it.' },
  { key: 'COLLECTED', label: 'Device collected', hint: 'We have your old device and are checking it.' },
  { key: 'VERIFIED', label: 'Device verified', hint: 'Your old device matches what you told us.' },
  { key: 'COMPLETED', label: 'Exchange completed', hint: 'All done — your exchange value was applied to this order.' },
]
const ORDER = EXCHANGE_STEPS.map((s) => s.key)

// ── the shared resolver ───────────────────────────────────────────────

/** The credit one saved exchange gives on one product. Never trusts anything the client or the request stored about price. */
async function evaluate(request, productId, unitPrice, coords, shopId = null) {
  // Switches and programme first, so "the seller turned exchange off" is never reported as an address problem.
  const info = await creditInfo(productId, request.category)
  // Exchange on a vendor's product only holds while that vendor is within the radius of the customer (re-checked at checkout).
  await assertExchangeNearby(productId, coords, { shopId })
  const credit = Math.max(0, Math.floor(Math.min(num(request.quote), info.limit, unitPrice)))
  return { credit, programId: info.programId, programName: info.programName, limit: info.limit }
}

/** What the cart and checkout tell the customer when an exchange they added cannot be used. */
function blockedInfo(err, { hasAddress }) {
  const { reason = 'NOT_OFFERED', nearestKm = null, radiusKm = null } = err?.reach || {}
  const addressTitle = 'Exchange not available for this address'
  const text = {
    TOO_FAR: [addressTitle, `The seller is ${nearestKm} km from this address. Exchange works within ${radiusKm} km of the seller.`],
    NO_LOCATION: hasAddress
      ? [addressTitle, 'This address has no map pin. Set the pin on the map, or choose another address.']
      : ['Choose an address to use your exchange', `Exchange works within ${radiusKm} km of the seller, so we need your delivery address.`],
    NO_LIVE_SELLER: ['Exchange not available now', 'The seller cannot take an exchange on this product right now.'],
    NOT_OFFERED: ['Exchange not available now', 'Exchange is no longer offered on this product.'],
  }[reason]
  return { reason, title: text[0], message: text[1], nearestKm, radiusKm, addressIssue: reason === 'TOO_FAR' || reason === 'NO_LOCATION' }
}

const REQUEST_SELECT = `SELECT r.*, m.image_url AS model_image FROM sell_requests r LEFT JOIN sell_device_models m ON m.id = r.model_id`

/**
 * Exchanges applied to products that are in this cart, with the credit each really gives.
 * Anything that is no longer valid (request cancelled/used/not the customer's, product gone from the cart,
 * wholesale cart) is left out — never an error, so the cart always loads. An exchange that is fine itself but cannot be
 * used for THIS delivery address (or is switched off now) is returned in `blocked` with the reason. It stays saved, so it
 * comes back by itself when the customer picks an address inside the radius.
 *
 * @param {string} userId
 * @param {Array<{productId:string, effectivePrice:number, quantity:number, name?:string}>} cartLines
 * @param {{priceMode?:string, addressId?:string|null}} [opts] addressId = the address the order goes to (default address when empty)
 */
export async function resolveForCart(userId, cartLines, { priceMode = 'retail', client = null, addressId = null } = {}) {
  if (priceMode === 'wholesale' || !cartLines?.length) return { entries: [], total: 0, blocked: [] }
  const run = client ? client.query.bind(client) : query
  const res = await run(
    `SELECT ce.product_id, r.* FROM cart_exchanges ce JOIN sell_requests r ON r.id = ce.sell_request_id
      WHERE ce.user_id = $1 AND ce.product_id = ANY($2::uuid[])`,
    [userId, cartLines.map((l) => l.productId)]
  )
  const rows = res?.rows ?? []
  const entries = []
  const blocked = []
  const coords = rows.length ? await coordsForAddress(userId, addressId) : null
  for (const r of rows) {
    if (r.user_id !== userId || r.type !== 'EXCHANGE' || !OPEN_REQUEST.includes(r.status) || r.exchange_order_id) continue
    const line = cartLines.find((l) => l.productId === r.product_id)
    if (!line) continue
    let ev
    try { ev = await evaluate(r, r.product_id, Number(line.effectivePrice), coords, line.shopId || null) } catch (err) {
      if (!(err instanceof SellError)) throw err
      blocked.push({
        requestId: r.id, productId: r.product_id, productName: line.name || r.exchange?.newProduct || null,
        deviceName: [r.model_name, r.variant].filter(Boolean).join(' '), ...blockedInfo(err, { hasAddress: !!addressId }),
      })
      continue
    }
    if (ev.credit <= 0) continue
    entries.push({
      requestId: r.id, requestCode: r.code, productId: r.product_id, productName: line.name || r.exchange?.newProduct || null,
      deviceName: [r.model_name, r.variant].filter(Boolean).join(' '), credit: ev.credit, programId: ev.programId,
      programName: ev.programName, imageUrl: r.model_image || null,
    })
  }
  return { entries, total: money(entries.reduce((s, e) => s + e.credit, 0)), blocked }
}

/** Bill-summary / checkout shape (same numbers placeOrder will deduct). */
export const billBlock = (resolved) => (resolved.entries.length ? {
  total: resolved.total,
  items: resolved.entries.map((e) => ({ requestId: e.requestId, requestCode: e.requestCode, productId: e.productId, productName: e.productName, deviceName: e.deviceName, credit: e.credit })),
} : null)

// ── cart apply / remove ───────────────────────────────────────────────

/** `coords` = where the customer is (default address, or the device for someone with no address yet). */
export async function applyToCart(userId, { productId, requestId }, coords) {
  const { rows } = await query(`${REQUEST_SELECT} WHERE r.id = $1`, [requestId])
  const r = rows[0]
  if (!r || r.user_id !== userId || r.type !== 'EXCHANGE') throw new SellError('NOT_FOUND', 'Exchange not found', 404)
  if (!OPEN_REQUEST.includes(r.status)) throw new SellError('INVALID_STATE', 'This exchange can no longer be used', 409)
  if (r.exchange_order_id) throw new SellError('ORDER_ALREADY_LINKED', 'This exchange is already used on an order', 409)
  if (r.exchange?.productId && r.exchange.productId !== productId) throw new SellError('WRONG_PRODUCT', 'This exchange was saved for a different product', 409)
  const { rows: p } = await query('SELECT COALESCE(sale_price, price) AS price FROM products WHERE id = $1', [productId])
  if (!p[0]) throw new SellError('NOT_FOUND', 'Product not found', 404)
  const ev = await evaluate(r, productId, Number(p[0].price), coords)
  if (ev.credit <= 0) throw new SellError('NOT_ELIGIBLE', 'This old device gives no exchange value on this product', 422)
  await tx(async (client) => {
    await client.query('DELETE FROM cart_exchanges WHERE user_id = $1 AND (product_id = $2 OR sell_request_id = $3)', [userId, productId, requestId])
    await client.query('INSERT INTO cart_exchanges (user_id, product_id, sell_request_id) VALUES ($1,$2,$3)', [userId, productId, requestId])
  })
  return listApplied(userId, null, coords)
}

export async function removeFromCart(userId, productId, coords) {
  await query('DELETE FROM cart_exchanges WHERE user_id = $1 AND product_id = $2', [userId, productId])
  return listApplied(userId, null, coords)
}

/** What is applied right now (any product, in the cart or not) — drives the product page "Exchange applied" state. */
export async function listApplied(userId, productId, coords) {
  const { rows } = await query(
    `SELECT ce.product_id, ce.created_at, r.*, m.image_url AS model_image, COALESCE(p.sale_price, p.price) AS product_price, p.name AS product_name
       FROM cart_exchanges ce JOIN sell_requests r ON r.id = ce.sell_request_id
       JOIN products p ON p.id = ce.product_id
       LEFT JOIN sell_device_models m ON m.id = r.model_id
      WHERE ce.user_id = $1 ${productId ? 'AND ce.product_id = $2' : ''} ORDER BY ce.created_at DESC`,
    productId ? [userId, productId] : [userId]
  )
  const items = []
  for (const r of rows) {
    if (r.user_id !== userId || !OPEN_REQUEST.includes(r.status) || r.exchange_order_id) continue
    let ev
    try { ev = await evaluate(r, r.product_id, Number(r.product_price), coords) } catch { continue }
    if (ev.credit <= 0) continue
    items.push({
      requestId: r.id, requestCode: r.code, productId: r.product_id, productName: r.product_name, deviceName: [r.model_name, r.variant].filter(Boolean).join(' '),
      color: r.color, imageUrl: r.model_image || null, credit: ev.credit, price: money(r.product_price), netPrice: money(Math.max(0, Number(r.product_price) - ev.credit)),
    })
  }
  return { items }
}

// ── order creation ────────────────────────────────────────────────────

/**
 * Inside the placeOrder transaction: freeze each applied exchange against the order, link the request to the order,
 * and consume the cart apply. Throws EXCHANGE_CHANGED if a request was used/cancelled since the bill was shown.
 *
 * @param {object} client
 * @param {{orderId:string, orderNumber:string, customerId:string, entries:Array, sellerOrderByProduct:Map<string,{id:string,vendorId:string|null}>, itemPrice:(productId:string)=>number}} args
 */
export async function createForOrder(client, { orderId, orderNumber, customerId, entries, sellerOrderByProduct }) {
  const created = []
  for (const e of entries) {
    const { rows } = await client.query(`${REQUEST_SELECT} WHERE r.id = $1 FOR UPDATE OF r`, [e.requestId])
    const r = rows[0]
    if (!r || r.user_id !== customerId || !OPEN_REQUEST.includes(r.status) || r.exchange_order_id) {
      throw Object.assign(new Error('Your exchange changed just now — please review your cart and try again.'), { statusCode: 409, code: 'EXCHANGE_CHANGED' })
    }
    const { rows: media } = await client.query(
      `SELECT id FROM sell_request_media WHERE entity_id = $1 AND evidence_stage = 'CUSTOMER_SUBMISSION' ORDER BY created_at, id`, [r.id])
    const so = sellerOrderByProduct.get(e.productId) || {}
    const device = {
      model: r.model_name, variant: r.variant, color: r.color, category: r.category, imei: r.imei, condition: r.condition,
      qa: r.qa, deductions: r.deductions, basePrice: num(r.base_price), systemValue: num(r.quote), images: r.images || [], modelImage: r.model_image || null,
    }
    const ins = await client.query(
      `INSERT INTO order_exchanges (order_id, seller_order_id, vendor_id, user_id, sell_request_id, product_id, program_id, new_item_name, new_item_price,
                                    credit_amount, device, media_ids)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [orderId, so.id || null, so.vendorId || null, customerId, r.id, e.productId, e.programId, e.productName, e.unitPrice ?? 0, e.credit, JSON.stringify(device), media.map((m) => m.id)])
    // what the vendor will actually be paid: the old device they receive is deducted (the ledger does the same on delivery)
    if (so.id) await client.query(`UPDATE seller_orders SET payable_to_seller = GREATEST(0, payable_to_seller - $2) WHERE id = $1`, [so.id, e.credit])
    await client.query(`UPDATE sell_requests SET exchange_order_id = $2, exchange_linked_at = NOW(), exchange_linked_by = $3, updated_at = NOW() WHERE id = $1`, [r.id, orderId, customerId])
    await addRequestEvent(client, r.id, 'ORDER_LINKED', `Order ${orderNumber} placed with this exchange`, { kind: 'CUSTOMER', userId: customerId }, { orderId })
    await client.query(`INSERT INTO order_exchange_events (exchange_id, status, note, actor_id, actor_role) VALUES ($1,'SCHEDULED',$2,$3,'CUSTOMER')`,
      [ins.rows[0].id, 'Exchange scheduled with the order', customerId])
    await client.query('DELETE FROM cart_exchanges WHERE user_id = $1 AND sell_request_id = $2', [customerId, r.id])
    created.push(ins.rows[0].id)
  }
  return created
}

// ── views ─────────────────────────────────────────────────────────────

function stepsFor(status, events) {
  const at = (k) => events.find((x) => x.status === k)?.created_at?.toISOString?.() ?? null
  const finalKey = status === 'REVALUED' ? 'REVALUED' : status === 'REJECTED' ? 'REJECTED' : 'COMPLETED'
  if (status === 'CANCELLED') return EXCHANGE_STEPS.slice(0, 1).map((s) => ({ ...s, state: 'cancelled', at: at(s.key) }))
  const reached = ORDER.indexOf(status === 'REVALUED' || status === 'REJECTED' ? 'COLLECTED' : status)
  const list = [...EXCHANGE_STEPS.slice(0, 3)]
  if (finalKey === 'COMPLETED') list.push(EXCHANGE_STEPS[3], EXCHANGE_STEPS[4])
  else list.push({ key: finalKey, label: finalKey === 'REVALUED' ? 'Device revalued' : 'Device not accepted', hint: '' })
  const finished = FINAL.includes(status)
  return list.map((s) => {
    const i = ORDER.indexOf(s.key)
    const alt = s.key === 'REVALUED' || s.key === 'REJECTED'
    const state = alt ? (status === s.key ? 'done' : 'todo') : finished ? (i <= reached ? 'done' : 'todo') : i < reached ? 'done' : i === reached ? 'current' : 'todo'
    return { key: s.key, label: s.label, hint: s.hint, state, at: at(s.key) }
  })
}

async function mediaFor(ids) {
  if (!ids?.length) return []
  const { rows } = await query('SELECT * FROM sell_request_media WHERE id = ANY($1::uuid[]) ORDER BY created_at, id', [ids])
  return rows.map(serializeMedia)
}

const LABEL = {
  SCHEDULED: 'Exchange scheduled', PICKUP_WITH_DELIVERY: 'Pickup with delivery', COLLECTED: 'Device collected', VERIFIED: 'Device verified',
  COMPLETED: 'Exchange completed', REVALUED: 'Device revalued', REJECTED: 'Device not accepted', CANCELLED: 'Exchange cancelled',
}

/** @param {'customer'|'vendor'|'admin'} audience */
async function serialize(x, audience) {
  const { rows: ev } = await query('SELECT status, note, created_at, actor_role FROM order_exchange_events WHERE exchange_id = $1 ORDER BY id', [x.id])
  const d = x.device || {}
  const hint = x.status === 'SCHEDULED' ? EXCHANGE_STEPS[0].hint : EXCHANGE_STEPS.find((s) => s.key === x.status)?.hint || ''
  const out = {
    id: x.id, orderId: x.order_id, sellerOrderId: x.seller_order_id, requestId: x.sell_request_id, requestCode: x.request_code || undefined,
    status: x.status, statusLabel: LABEL[x.status] || x.status,
    hint: x.status === 'REVALUED' ? `Your old device was valued lower. ₹${num(x.difference_due)} is due on this order.`
      : x.status === 'REJECTED' ? `Your old device could not be accepted. ₹${num(x.difference_due)} is due on this order.` : hint,
    needsAttention: x.needs_attention,
    credit: num(x.credit_amount), revaluedAmount: x.revalued_amount == null ? null : num(x.revalued_amount), differenceDue: num(x.difference_due),
    newItem: { productId: x.product_id, name: x.new_item_name, price: num(x.new_item_price) },
    device: {
      name: [d.model, d.variant].filter(Boolean).join(' '), model: d.model, variant: d.variant, color: d.color, category: d.category, imei: d.imei,
      condition: d.condition, qa: d.qa || {}, deductions: d.deductions || [], systemValue: d.systemValue ?? null, modelImage: d.modelImage || null,
    },
    media: await mediaFor(x.media_ids),
    steps: stepsFor(x.status, ev),
    events: ev.map((e) => ({ status: e.status, label: LABEL[e.status] || e.status, note: e.note || undefined, at: e.created_at.toISOString() })),
    collectedAt: x.collected_at?.toISOString() ?? null, verifiedAt: x.verified_at?.toISOString() ?? null, completedAt: x.completed_at?.toISOString() ?? null,
    checkResult: x.check_result || null,
    canAct: audience !== 'customer' && !FINAL.includes(x.status),
  }
  if (audience !== 'customer') {
    out.qc = await getQc(x.sell_request_id, { forCustomer: true }).catch(() => null)
    out.customer = x.customer_name ? { name: x.customer_name } : undefined
  }
  return out
}

const BASE = `SELECT x.*, r.code AS request_code, r.customer_name FROM order_exchanges x JOIN sell_requests r ON r.id = x.sell_request_id`

export async function forOrder(orderId, audience = 'customer') {
  const { rows } = await query(`${BASE} WHERE x.order_id = $1 AND x.status <> 'CANCELLED' ORDER BY x.created_at`, [orderId])
  return Promise.all(rows.map((r) => serialize(r, audience)))
}

export async function forSellerOrder(sellerOrderId, audience = 'vendor') {
  const { rows } = await query(`${BASE} WHERE x.seller_order_id = $1 AND x.status <> 'CANCELLED' ORDER BY x.created_at`, [sellerOrderId])
  return Promise.all(rows.map((r) => serialize(r, audience)))
}

/** For list screens: which of these orders carry an exchange (id → {credit, status, name}). */
export async function summariesForOrders(orderIds) {
  if (!orderIds?.length) return new Map()
  const { rows } = await query(
    `SELECT x.order_id, x.credit_amount, x.status, x.device FROM order_exchanges x WHERE x.order_id = ANY($1::uuid[]) AND x.status <> 'CANCELLED'`, [orderIds])
  return new Map(rows.map((r) => [r.order_id, { credit: num(r.credit_amount), status: r.status, statusLabel: LABEL[r.status] || r.status, deviceName: [r.device?.model, r.device?.variant].filter(Boolean).join(' ') }]))
}

export async function summariesForSellerOrders(ids) {
  if (!ids?.length) return new Map()
  const { rows } = await query(
    `SELECT x.seller_order_id, x.credit_amount, x.status, x.device FROM order_exchanges x WHERE x.seller_order_id = ANY($1::uuid[]) AND x.status <> 'CANCELLED'`, [ids])
  return new Map(rows.map((r) => [r.seller_order_id, { credit: num(r.credit_amount), status: r.status, statusLabel: LABEL[r.status] || r.status, deviceName: [r.device?.model, r.device?.variant].filter(Boolean).join(' ') }]))
}

// ── pickup actions (vendor / platform staff) ──────────────────────────

async function lockFor(client, id, actor) {
  const { rows } = await client.query('SELECT * FROM order_exchanges WHERE id = $1 FOR UPDATE', [id])
  const x = rows[0]
  if (!x || (actor.vendorId && x.vendor_id !== actor.vendorId)) throw new SellError('NOT_FOUND', 'Exchange not found', 404)
  return x
}
const mustBe = (x, states, msg) => { if (!states.includes(x.status)) throw new SellError('INVALID_STATE', msg || `This exchange is ${LABEL[x.status] || x.status}`, 409) }
const log = (client, id, status, note, actor) => client.query(
  `INSERT INTO order_exchange_events (exchange_id, status, note, actor_id, actor_role) VALUES ($1,$2,$3,$4,$5)`, [id, status, note || null, actor.userId || null, actor.vendorId ? 'VENDOR' : 'ADMIN'])
const clean = (v, n = 300) => String(v ?? '').trim().slice(0, n)

/** The old device is in the delivery person's hands. */
export const collect = (actor, id, { imei, note } = {}) => tx(async (client) => {
  const x = await lockFor(client, id, actor)
  mustBe(x, ['SCHEDULED', 'PICKUP_WITH_DELIVERY'], 'Only a scheduled pickup can be collected')
  const seen = clean(imei, 32).replace(/[^A-Za-z0-9-]/g, '') || null
  await client.query(`UPDATE order_exchanges SET status='COLLECTED', collected_at=NOW(), collected_by=$2, collected_imei=$3, updated_at=NOW() WHERE id=$1`, [id, actor.userId || null, seen])
  await log(client, id, 'COLLECTED', clean(note) || 'Old device collected with the delivery', actor)
  return x.id
}).then((i) => detail(i))

/**
 * Check the device against what the customer declared. The server decides the IMEI match when an IMEI is supplied.
 * All three matching → VERIFIED. Otherwise the device stays COLLECTED until it is revalued or rejected.
 */
export const verify = (actor, id, { modelMatches, imeiMatches, conditionMatches, imei, note, photoMediaId } = {}) => tx(async (client) => {
  const x = await lockFor(client, id, actor)
  mustBe(x, ['COLLECTED'], 'Collect the device before verifying it')
  const seen = clean(imei, 32).replace(/[^A-Za-z0-9-]/g, '') || x.collected_imei
  const declared = String(x.device?.imei || '')
  const imeiOk = seen && declared && !declared.startsWith('NA-') ? seen === declared : imeiMatches !== false
  const result = { modelMatches: modelMatches !== false, imeiMatches: imeiOk, conditionMatches: conditionMatches !== false, imeiSeen: seen || null, note: clean(note) || null, photoMediaId: photoMediaId || null }
  const ok = result.modelMatches && result.imeiMatches && result.conditionMatches
  await client.query(`UPDATE order_exchanges SET check_result=$2, collected_imei=COALESCE($3, collected_imei), updated_at=NOW(), status=$4, verified_at=CASE WHEN $5 THEN NOW() END, verified_by=CASE WHEN $5 THEN $6::uuid END WHERE id=$1`,
    [id, JSON.stringify(result), seen || null, ok ? 'VERIFIED' : 'COLLECTED', ok, actor.userId || null])
  await log(client, id, ok ? 'VERIFIED' : 'COLLECTED', ok ? 'Device matches what the customer declared' : `Device does not match: ${[!result.modelMatches && 'model', !result.imeiMatches && 'IMEI', !result.conditionMatches && 'condition'].filter(Boolean).join(', ')}`, actor)
  return x.id
}).then((i) => detail(i))

async function finishRequest(client, x, status, label, actor) {
  await client.query(`UPDATE sell_requests SET status=$2, updated_at=NOW() WHERE id=$1 AND status IN ('PENDING','IN_PROGRESS','APPROVED')`, [x.sell_request_id, status])
  await addRequestEvent(client, x.sell_request_id, status, label, { kind: actor.vendorId ? 'VENDOR' : 'ADMIN', userId: actor.userId })
}

export const complete = (actor, id) => tx(async (client) => {
  const x = await lockFor(client, id, actor)
  mustBe(x, ['VERIFIED'], 'Verify the device before completing the exchange')
  await client.query(`UPDATE order_exchanges SET status='COMPLETED', completed_at=NOW(), updated_at=NOW() WHERE id=$1`, [id])
  await log(client, id, 'COMPLETED', 'Exchange completed', actor)
  await finishRequest(client, x, 'COMPLETED', 'Exchange completed with the order', actor)
  return x.id
}).then((i) => detail(i))

/** Move the unpaid difference onto the order (COD / partial: collected at delivery). */
async function chargeDifference(client, x, diff) {
  if (diff <= 0) return
  await client.query(
    `UPDATE orders SET total_payable = total_payable + $2,
            amount_due = CASE WHEN payment_method = 'COD' OR payment_plan = 'PARTIAL' THEN amount_due + $2 ELSE amount_due END, updated_at = NOW()
      WHERE id = $1 AND status NOT IN ('CANCELLED','REFUNDED')`, [x.order_id, diff])
}

/** The device is worth less than declared: the customer pays the difference. */
export const revalue = (actor, id, { amount, note } = {}) => tx(async (client) => {
  const x = await lockFor(client, id, actor)
  mustBe(x, ['COLLECTED'], 'Collect the device before revaluing it')
  const value = money(amount)
  if (!Number.isFinite(value) || value < 0 || value >= num(x.credit_amount)) throw new SellError('VALIDATION', 'The new value must be lower than the exchange value already given', 422)
  const diff = money(num(x.credit_amount) - value)
  await client.query(`UPDATE order_exchanges SET status='REVALUED', revalued_amount=$2, difference_due=$3, completed_at=NOW(), updated_at=NOW() WHERE id=$1`, [id, value, diff])
  await chargeDifference(client, x, diff)
  await log(client, id, 'REVALUED', clean(note) || `Device revalued to ₹${value}; customer pays ₹${diff}`, actor)
  await finishRequest(client, x, 'COMPLETED', 'Exchange completed at a revised value', actor)
  return x.id
}).then((i) => detail(i))

/** The device cannot be accepted at all: it goes back to the customer and the whole credit is payable. */
export const reject = (actor, id, { reason } = {}) => tx(async (client) => {
  const x = await lockFor(client, id, actor)
  mustBe(x, ['SCHEDULED', 'PICKUP_WITH_DELIVERY', 'COLLECTED'], 'This exchange is already finished')
  const why = clean(reason)
  if (!why) throw new SellError('VALIDATION', 'A reason is required', 422)
  const diff = num(x.credit_amount)
  await client.query(`UPDATE order_exchanges SET status='REJECTED', revalued_amount=0, difference_due=$2, completed_at=NOW(), updated_at=NOW() WHERE id=$1`, [id, diff])
  await chargeDifference(client, x, diff)
  await log(client, id, 'REJECTED', why, actor)
  await finishRequest(client, x, 'REJECTED', `Device not accepted: ${why}`, actor)
  return x.id
}).then((i) => detail(i))

export async function detail(id, audience = 'vendor') {
  const { rows } = await query(`${BASE} WHERE x.id = $1`, [id])
  if (!rows[0]) throw new SellError('NOT_FOUND', 'Exchange not found', 404)
  return serialize(rows[0], audience)
}

/** Authorisation for the read endpoint: the vendor of that parcel, or platform staff (vendorId null). */
export async function detailFor(actor, id) {
  const d = await detail(id, 'vendor')
  const { rows } = await query('SELECT vendor_id FROM order_exchanges WHERE id = $1', [id])
  if (actor.vendorId && rows[0]?.vendor_id !== actor.vendorId) throw new SellError('NOT_FOUND', 'Exchange not found', 404)
  return d
}

// ── hooks used by delivery / cancellation ─────────────────────────────

/** Called inside the shipment-tracking transaction. Never throws into the courier flow. */
export async function onParcelStatus(client, sellerOrderId, status) {
  try {
    if (status === 'OUT_FOR_DELIVERY') {
      const r = await client.query(`UPDATE order_exchanges SET status='PICKUP_WITH_DELIVERY', updated_at=NOW() WHERE seller_order_id=$1 AND status='SCHEDULED' RETURNING id`, [sellerOrderId])
      for (const x of r.rows) await client.query(`INSERT INTO order_exchange_events (exchange_id, status, note, actor_role) VALUES ($1,'PICKUP_WITH_DELIVERY','Parcel is out for delivery — old device will be collected','SYSTEM')`, [x.id])
    } else if (status === 'DELIVERED') {
      // The parcel is handed over: an uncollected old device is flagged for staff, never blocks the courier.
      const r = await client.query(`UPDATE order_exchanges SET needs_attention=TRUE, updated_at=NOW() WHERE seller_order_id=$1 AND status IN ('SCHEDULED','PICKUP_WITH_DELIVERY') RETURNING id`, [sellerOrderId])
      for (const x of r.rows) await client.query(`INSERT INTO order_exchange_events (exchange_id, status, note, actor_role) VALUES ($1,'PICKUP_WITH_DELIVERY','Parcel delivered but the old device is not collected yet','SYSTEM')`, [x.id])
    }
  } catch { /* swallowed on purpose: delivery events must never fail because of a trade-in */ }
}

/** Order or parcel cancelled before the device was collected: free the request so it can be used again. */
export async function release(client, { orderId = null, sellerOrderId = null }) {
  const { rows } = await client.query(
    `UPDATE order_exchanges SET status='CANCELLED', updated_at=NOW()
      WHERE ${orderId ? 'order_id = $1' : 'seller_order_id = $1'} AND status IN ('SCHEDULED','PICKUP_WITH_DELIVERY') RETURNING id, sell_request_id`, [orderId || sellerOrderId])
  for (const x of rows) {
    await client.query('UPDATE sell_requests SET exchange_order_id = NULL, exchange_linked_at = NULL, updated_at = NOW() WHERE id = $1', [x.sell_request_id])
    await client.query(`INSERT INTO order_exchange_events (exchange_id, status, note, actor_role) VALUES ($1,'CANCELLED','Order cancelled','SYSTEM')`, [x.id])
  }
  return rows.length
}
