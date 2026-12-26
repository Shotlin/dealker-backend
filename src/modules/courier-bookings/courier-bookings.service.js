/**
 * Delhivery bookings for every Dealkr flow, behind one service.
 *
 *   kind 'seller' retail / wholesale / auction / demand marketplace order  (shop → customer)
 *   kind 'b2b'    vendor-to-vendor order                                    (seller shop → buyer)
 *   kind 'repair' repair parcel: leg REVERSE = customer → repair shop, leg FORWARD = shop → customer
 *   kind 'sell'   customer sells a phone to a vendor                        (customer → vendor shop, REVERSE)
 *   kind 'return' customer return                                           (customer → store, REVERSE)
 *
 * book() creates the Delhivery shipment (AWB), label() fetches the real Delhivery label PDF, requestPickup() asks Delhivery
 * to collect from the shop (forward legs; reverse legs are collected from the customer automatically), track()/applyScan()
 * keep the status current. Nothing here is typed by a person: addresses, phones, weight and COD come from the order.
 *
 * @module modules/courier-bookings/courier-bookings.service
 */
import crypto from 'node:crypto'
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { cacheGet, cacheSet } from '../../utils/cache.js'
import { ShippingService } from '../shipping/shipping.service.js'
import { lockedCharge, lockMessage } from '../deal-fees/deal-fees.service.js'
import { assertPackingProof } from '../packing-proofs/packing-proofs.service.js'
import { sellerCanAct } from '../../utils/payment-state.js'
import { amountDue } from '../repairs/repairs.service.js'
import { isStoreDeal } from '../sell-requests/sell-journey.service.js'
import { getSettings as getSellSettings } from '../sell-requests/sell-requests.service.js'
import { recordTracking, syncDomain } from './courier-sync.js'

const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code })
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const KINDS = ['seller', 'b2b', 'repair', 'sell', 'return']
const shipping = new ShippingService()

export const BRAND = Object.freeze({ name: 'Delhivery', color: '#E31E24', tagline: 'Delhivery One' })

const str = (v, n = 250) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n)
const digits = (v) => String(v ?? '').replace(/\D/g, '')
const money = (v) => Math.max(0, Number(v) || 0)

/** "line1, city, state, 700001" → { line, city, state, pin } (saved customer addresses are stored as one string). */
function splitAddress(text, pinHint, cityHint) {
  const parts = String(text || '').split(',').map((s) => s.trim()).filter(Boolean)
  const pin = digits(pinHint) || (parts.length && /^\d{6}$/.test(parts[parts.length - 1]) ? parts[parts.length - 1] : '')
  if (parts.length && parts[parts.length - 1] === pin) parts.pop()
  const state = parts.length >= 3 ? parts[parts.length - 1] : ''
  const city = cityHint && cityHint !== '—' ? cityHint : parts.length >= 3 ? parts[parts.length - 2] : ''
  return { line: str(text, 250), city: str(city, 60), state: str(state, 60), pin }
}

/** The customer on a marketplace order. Saved addresses are camelCase (addressLine1, pincode) and carry no name or phone, so those come from the user. */
function addressParty(da = {}, user = {}) {
  const g = (...k) => k.map((x) => da[x]).find((v) => v != null && String(v).trim() !== '')
  return {
    name: str(g('name', 'full_name', 'fullName', 'contactName') || user.name, 80),
    phone: digits(g('phone', 'mobile', 'contactPhone') || user.phone).slice(-10),
    address: str([g('address_line1', 'addressLine1', 'line1', 'address', 'street'), g('address_line2', 'addressLine2', 'line2'), g('landmark')].filter(Boolean).join(', '), 250),
    city: str(g('city'), 60), state: str(g('state'), 60), pin: digits(g('pincode', 'pin', 'postalCode', 'postal_code', 'zip')).slice(0, 6),
  }
}

const shopParty = (s, vendor = {}) => ({
  name: str(s?.name || vendor.name, 80), phone: digits(s?.phone || vendor.phone).slice(-10), email: s?.email || vendor.email || null,
  address: str([s?.address_line1, s?.address_line2].filter(Boolean).join(', '), 250), city: str(s?.city, 60), state: str(s?.state, 60), pin: digits(s?.pincode).slice(0, 6),
})
const shopOfVendor = async (vendorId) => (await query(
  `SELECT s.*, v.name AS vendor_name, v.phone AS vendor_phone FROM shops s JOIN vendors v ON v.id = s.vendor_id WHERE s.vendor_id = $1 ORDER BY s.created_at LIMIT 1`, [vendorId])).rows[0]

// ── loaders: every flow → the same normalized context ──────────────────────────────────────────────────────────────────

/** → { ownerKey, shop (party), customer (party), direction, orderRef, cod, total, weightGrams, description, quantity, vendorId } */
const LOADERS = {
  async seller(id, _leg, gate) {
    const { rows: [so] } = await query(
      `SELECT so.*, o.customer_id, o.delivery_address, o.payment_method, o.payment_status, o.payment_plan, o.amount_due, o.total_payable AS parent_total_payable FROM seller_orders so JOIN orders o ON o.id = so.order_id WHERE so.id = $1`, [id])
    if (!so) throw fail(404, 'NOT_FOUND', 'Order not found')
    // the same gates as a manual shipment: still shippable, paid (or COD), packing proof on file
    if (gate) {
      if (!['ORDER_PLACED', 'CONFIRMED', 'PACKED', 'READY_TO_SHIP'].includes(so.status)) throw fail(409, 'NOT_SHIPPABLE', 'This order is not waiting to be shipped')
      if (!sellerCanAct({ payment_status: so.payment_status, payment_method: so.payment_method })) throw fail(409, 'NOT_PAID', 'The buyer has not paid yet')
      await assertPackingProof('seller', id)
    }
    const { rows: [shop] } = await query('SELECT * FROM shops WHERE id = $1', [so.shop_id])
    const { rows: items } = await query('SELECT oi.product_name, oi.quantity, sp.weight_grams FROM order_items oi LEFT JOIN shop_products sp ON sp.id = oi.shop_product_id WHERE oi.seller_order_id = $1', [id])
    const { rows: [{ n: sellerCount }] } = await query('SELECT COUNT(*)::int AS n FROM seller_orders WHERE order_id = $1', [so.order_id])
    const { rows: [cu] } = await query('SELECT name, phone FROM users WHERE id = $1', [so.customer_id])
    const partialDue = so.payment_plan === 'PARTIAL' && so.payment_status === 'PARTIALLY_PAID'
    // Cash to collect = what the customer still owes on the parent order (same figure the label and manual shipment show).
    const cod = partialDue ? money(so.amount_due) : so.payment_method === 'COD' && so.payment_status !== 'PAID' ? money(so.parent_total_payable) : 0
    // The balance sits on the shared parent order: one courier cannot be told this seller's share of it.
    if (gate && cod > 0 && sellerCount > 1) throw fail(409, 'MULTI_SELLER_COD', 'This cash-on-delivery / part-paid order has several sellers, so Delhivery cannot collect one seller\'s share. Deliver it yourself or collect the balance another way.')
    const qty = items.reduce((s, i) => s + Number(i.quantity || 1), 0) || 1
    // the weight saved on the products, only when every item has one
    const savedWeight = items.length && items.every((i) => i.weight_grams) ? items.reduce((s, i) => s + i.weight_grams * Number(i.quantity || 1), 0) : null
    return {
      savedWeight, vendorId: so.vendor_id, ownerKey: `shop:${shop?.id}`, shop: shopParty(shop), direction: 'FORWARD', orderRef: so.seller_order_number,
      customer: addressParty(so.delivery_address, cu),
      cod, total: money(so.item_subtotal ?? so.payable_to_seller), weightGrams: savedWeight || 500 * qty, quantity: qty, description: str(items.map((i) => i.product_name).join(', '), 150) || 'Electronics',
    }
  },

  async b2b(id, _leg, gate) {
    const { rows: [o] } = await query(
      `SELECT o.*, r.product_name, sp.weight_grams AS unit_weight FROM b2b_orders o LEFT JOIN b2b_requirements r ON r.id = o.requirement_id
         LEFT JOIN b2b_quotes bq ON bq.id = o.quote_id LEFT JOIN shop_products sp ON sp.id = bq.listing_id WHERE o.id = $1`, [id])
    if (!o) throw fail(404, 'NOT_FOUND', 'Order not found')
    if (gate) {
      if (!['PAID', 'PACKED'].includes(o.status)) throw fail(409, 'NOT_SHIPPABLE', o.status === 'PENDING_PAYMENT' ? 'The buyer has not paid yet' : 'This order is not waiting to be shipped')
      await assertPackingProof('b2b', id)
    }
    const seller = await shopOfVendor(o.seller_vendor_id)
    const buyer = o.buyer_vendor_id ? await shopOfVendor(o.buyer_vendor_id) : null
    const qty = Math.max(1, Number(o.quantity) || 1)
    const savedWeight = o.unit_weight ? o.unit_weight * qty : null
    return {
      savedWeight, vendorId: o.seller_vendor_id, ownerKey: `shop:${seller?.id}`, shop: shopParty(seller, { name: seller?.vendor_name, phone: seller?.vendor_phone }), direction: 'FORWARD', orderRef: o.order_number,
      customer: { ...shopParty(buyer, { name: buyer?.vendor_name, phone: buyer?.vendor_phone }) }, cod: 0, total: money(o.subtotal), weightGrams: savedWeight || 450 * qty, quantity: qty, description: str(o.product_name, 150) || 'Electronics',
    }
  },

  async repair(id, leg, gate) {
    const { rows: [r] } = await query('SELECT * FROM repair_requests WHERE id = $1', [id])
    if (!r || !r.assigned_vendor_id) throw fail(404, 'NOT_FOUND', 'Repair not found')
    if (r.fulfilment !== 'PICKUP_DELIVERY') throw fail(409, 'NO_SHIPMENT', 'This repair is handed over at the shop, so there is no parcel to book')
    if (gate && leg === 'FORWARD') {
      if (!['ESTIMATE_REJECTED', 'FAILED', 'READY_FOR_DELIVERY'].includes(r.status)) throw fail(409, 'NOT_READY', 'The phone can be sent back once it is ready to go back')
      if (amountDue(r) > 0) throw fail(409, 'PAYMENT_PENDING', `The customer has not paid ₹${amountDue(r)} yet. Book the courier after they pay.`)
    } else if (gate) {
      if (r.status !== 'ACCEPTED') throw fail(409, 'NOT_READY', 'A pickup can only be created for an accepted repair')
      const { rows: [pk] } = await query(`SELECT 1 FROM repair_events WHERE request_id = $1 AND kind = 'PICKED_UP'`, [id])
      if (pk) throw fail(409, 'NOT_READY', 'The device is already picked up')
    }
    const shop = await shopOfVendor(r.assigned_vendor_id)
    // the address chosen when booking may be another one than the request was made from: its own pincode wins
    const a = splitAddress(r.pickup_address, /(\d{6})\s*$/.exec(r.pickup_address || '')?.[1] || r.customer_pincode, r.customer_city)
    const { rows: items } = await query('SELECT brand, model FROM repair_items WHERE request_id = $1', [id])
    return {
      vendorId: r.assigned_vendor_id, ownerKey: `shop:${shop?.id}`, shop: shopParty(shop, { name: shop?.vendor_name, phone: shop?.vendor_phone }),
      direction: leg === 'FORWARD' ? 'FORWARD' : 'REVERSE', orderRef: `${r.code}${leg === 'FORWARD' ? '-RET' : '-PU'}`,
      customer: { name: str(r.business_name || r.customer_name, 80), phone: digits(r.customer_phone).slice(-10), address: a.line, city: a.city, state: a.state, pin: a.pin },
      cod: 0, total: money(r.approved_total), weightGrams: 400 * Math.max(1, items.length), quantity: Math.max(1, items.length), description: str(items.map((i) => `${i.brand} ${i.model}`).join(', '), 150) || 'Phone for repair',
    }
  },

  async sell(id, _leg, gate) {
    const { rows: [r] } = await query(`SELECT * FROM sell_requests WHERE id = $1 AND kind = 'SELL'`, [id])
    if (!r || !r.assigned_vendor_id) throw fail(404, 'NOT_FOUND', 'Request not found')
    if (gate) {
      if (r.fulfilment !== 'PICKUP' || !['PICKUP_REQUESTED', 'PICKUP_SCHEDULED'].includes(r.stage)) throw fail(409, 'NOT_READY', 'This request is not waiting for a pickup to be arranged')
      // Direct deals: the buyer's own team checks the phone at the seller's door and pays there, so a courier must never take it.
      if (isStoreDeal(r)) throw fail(409, 'DIRECT_DEAL', 'This is a direct deal: the phone is checked and paid for at the seller\'s door, so it cannot go by Delhivery. Use your own rider.')
      const ss = await getSellSettings()
      if (ss.require_vendor_funding && r.vendor_payment_status !== 'HELD') throw fail(409, 'VENDOR_NOT_FUNDED', 'The buyer must pay before the pickup is arranged')
    }
    const shop = await shopOfVendor(r.assigned_vendor_id)
    const a = splitAddress(r.pickup_address, r.pickup_pincode, r.customer_city)
    return {
      vendorId: r.assigned_vendor_id, ownerKey: `shop:${shop?.id}`, shop: shopParty(shop, { name: shop?.vendor_name, phone: shop?.vendor_phone }), direction: 'REVERSE', orderRef: `${r.code}-SELL`,
      customer: { name: str(r.customer_name, 80), phone: digits(r.customer_phone).slice(-10), address: a.line, city: a.city, state: a.state, pin: a.pin },
      cod: 0, total: money(r.final_price ?? r.quote ?? r.expected_price), weightGrams: 400, quantity: 1, description: str(`${r.model_name || 'Used phone'} ${r.variant || ''}`, 150),
    }
  },

  async return(id, _leg, gate) {
    const { rows: [r] } = await query(
      `SELECT rr.*, o.delivery_address, o.order_number, o.shop_id AS order_shop_id, u.name AS cu_name, u.phone AS cu_phone FROM refund_requests rr JOIN orders o ON o.id = rr.order_id LEFT JOIN users u ON u.id = rr.customer_id WHERE rr.id = $1`, [id])
    if (!r) throw fail(404, 'NOT_FOUND', 'Return not found')
    if (gate && !['PENDING', 'PROCESSING'].includes(r.status)) throw fail(409, 'NOT_READY', `This return is already ${String(r.status).toLowerCase()}`)
    if (gate && !r.return_approved_at) throw fail(409, 'NOT_READY', 'Approve the return before booking the pickup')
    // Marketplace orders have no shop of their own: the item goes back to the seller it came from (one seller per return).
    const { rows: from } = await query(
      `SELECT DISTINCT so.vendor_id, so.shop_id FROM seller_orders so
        WHERE so.order_id = $1 AND so.vendor_id IS NOT NULL AND so.status <> 'CANCELLED' AND ($2 = 'FULL_ORDER' OR EXISTS (
          SELECT 1 FROM order_items oi WHERE oi.seller_order_id = so.id AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof($3::jsonb) = 'array' THEN $3::jsonb ELSE '[]'::jsonb END) e
             WHERE e->>'orderItemId' = oi.id::text OR e->>'productId' = oi.product_id::text)))`, [r.order_id, r.scope, JSON.stringify(r.items ?? null)])
    if (gate && from.length > 1) throw fail(409, 'MANY_SELLERS', 'This return has items of more than one seller. Arrange each pickup by hand.')
    const seller = from.length === 1 ? from[0] : null
    const { rows: [shop] } = await query('SELECT * FROM shops WHERE id = $1', [seller?.shop_id || r.shop_id || r.order_shop_id])
    if (gate && !shop) throw fail(409, 'NO_SHOP', 'The seller has no shop address to send the item to')
    return {
      vendorId: seller?.vendor_id || null, shopId: shop?.id || null, ownerKey: `shop:${shop?.id}`, shop: shopParty(shop), direction: 'REVERSE', orderRef: `${r.order_number}-RTN`,
      customer: addressParty(r.delivery_address, { name: r.cu_name, phone: r.cu_phone }),
      cod: 0, total: money(r.computed_amount), weightGrams: 500, quantity: 1, description: 'Customer return',
    }
  },
}

async function loadContext(kind, id, leg, vendorId, gate = false) {
  if (!KINDS.includes(kind) || !UUID.test(String(id || ''))) throw fail(404, 'NOT_FOUND', 'Order not found')
  const ctx = await LOADERS[kind](id, leg, gate)
  // vendors only reach their own orders; platform staff (vendorId null) reach any
  if (vendorId && ctx.vendorId !== vendorId) throw fail(404, 'NOT_FOUND', 'Order not found')
  // The label and shipment carry the customer's contact: it stays hidden until the lead fee is paid (same rule as the print labels).
  if (vendorId && kind !== 'seller') {
    const charge = await lockedCharge(id, vendorId)
    if (charge) throw fail(409, 'LEAD_FEE_REQUIRED', lockMessage(charge.lead_fee))
  }
  ctx.direction = ctx.direction === 'REVERSE' ? 'REVERSE' : 'FORWARD'
  return ctx
}

export const legOf = (kind, requested) => {
  if (kind === 'repair') return String(requested || '').toUpperCase() === 'FORWARD' ? 'FORWARD' : 'REVERSE'
  return { seller: 'FORWARD', b2b: 'FORWARD', sell: 'REVERSE', return: 'REVERSE' }[kind]
}

// ── settings / adapter ─────────────────────────────────────────────────────────────────────────────────────────────────

async function adapterOrThrow() {
  const settings = await shipping.getProviderSettings('DELHIVERY')
  if (!settings.enabled) throw fail(409, 'DELHIVERY_OFF', 'Delhivery is not switched on yet. Ask the Dealkr team to turn it on.')
  if (!settings.api_key) throw fail(409, 'DELHIVERY_NOT_CONFIGURED', 'Delhivery is not connected yet. Ask the Dealkr team to add the Delhivery API token.')
  const Adapter = (await import('../shipping/providers/delhivery.adapter.js')).default
  return { adapter: new Adapter({ settings }), settings }
}

/** Test seam: tests swap the adapter factory. */
let adapterFactory = adapterOrThrow
export const __setAdapterFactory = (f) => { adapterFactory = f || adapterOrThrow }

/** Delhivery needs the pickup location registered once, with the exact same name every time. */
async function ensurePickupLocation(adapter, mode, ctx) {
  const p = ctx.shop
  for (const [k, label] of [['address', 'address'], ['city', 'city'], ['state', 'state'], ['pin', 'pincode'], ['phone', 'phone number']]) {
    if (!p[k]) throw fail(409, 'SHOP_ADDRESS_INCOMPLETE', `The shop ${label} is missing. Complete it in the shop profile first.`)
  }
  if (p.pin.length !== 6) throw fail(409, 'SHOP_ADDRESS_INCOMPLETE', 'The shop pincode is wrong. Fix it in the shop profile first.')
  const hash = crypto.createHash('sha1').update([p.name, p.address, p.city, p.state, p.pin, p.phone].join('|')).digest('hex')
  const { rows: [have] } = await query('SELECT * FROM delhivery_pickup_locations WHERE mode = $1 AND owner_key = $2', [mode, ctx.ownerKey])
  if (have && have.address_hash === hash) return have.location_name
  // Same name when the address changed (Delhivery edits it); a new, stable name the first time.
  const name = have?.location_name || `${str(p.name, 28).replace(/[^A-Za-z0-9 ]/g, '').trim() || 'Shop'} DLK${crypto.createHash('sha1').update(ctx.ownerKey).digest('hex').slice(0, 6).toUpperCase()}`
  await adapter.registerPickupLocation({ name, phone: p.phone, address: p.address, city: p.city, state: p.state, pin: p.pin, email: p.email, registeredName: name }, { update: Boolean(have) })
  await query(
    `INSERT INTO delhivery_pickup_locations (mode, owner_key, location_name, pincode, address_hash) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (mode, owner_key) DO UPDATE SET location_name = EXCLUDED.location_name, pincode = EXCLUDED.pincode, address_hash = EXCLUDED.address_hash, registered_at = NOW()`,
    [mode, ctx.ownerKey, name, p.pin, hash])
  return name
}

// ── marketplace shipments row (retail / wholesale / auction orders also appear in the order page's shipment tracking) ───────

async function upsertShipmentRow(orderId, row, ctx) {
  const { rows: [sh] } = await query(
    `INSERT INTO shipments (seller_order_id, provider, provider_order_id, provider_shipment_id, awb, courier_name, pickup_location, shipping_charge, cod_amount, status, tracking_url)
     VALUES ($1,'DELHIVERY',$2,$3,$4,'Delhivery',$5,0,$6,'ASSIGNED',$7)
     ON CONFLICT (seller_order_id) DO UPDATE SET provider = 'DELHIVERY', provider_order_id = EXCLUDED.provider_order_id, provider_shipment_id = EXCLUDED.provider_shipment_id,
       awb = EXCLUDED.awb, courier_name = 'Delhivery', status = 'ASSIGNED', tracking_url = EXCLUDED.tracking_url, updated_at = NOW() RETURNING id`,
    [orderId, row.client_order_ref, row.awb, row.awb, ctx.shop.name, row.cod_amount, row.tracking_url])
  await query(`UPDATE seller_orders SET shipping_provider = 'DELHIVERY', shipment_id = $2, updated_at = NOW() WHERE id = $1`, [orderId, sh.id])
  await query(`INSERT INTO shipment_events (shipment_id, status, note) VALUES ($1,'ASSIGNED','Shipment created via DELHIVERY')`, [sh.id])
}
async function setShipmentStatus(orderId, status, note) {
  const { rows: [sh] } = await query(`UPDATE shipments SET status = $2, updated_at = NOW() WHERE seller_order_id = $1 AND provider = 'DELHIVERY' RETURNING id`, [orderId, status])
  if (sh) await query(`INSERT INTO shipment_events (shipment_id, status, note) VALUES ($1,$2,$3)`, [sh.id, status, note])
}

// ── price of a parcel ───────────────────────────────────────────────────────────────────────────────────────────────────

const RATE_WAIT_MS = 6000
const RATE_FRESH_MS = 6 * 3600_000        // Delhivery allows 40 price calls a minute, and the same parcel is asked for again and again
const RATE_KEEP_SEC = 30 * 86400          // the last known price still serves when Delhivery does not answer
const RATE_RETRY_MS = 60_000
const rateFailed = new Map()              // key → { until, reason }
const rateAsking = new Map()              // key → the call already on its way
let rateSpace = 'courier:rate:v1'

/**
 * Delhivery's price for a parcel between a shop and a customer: { price, reason }. Rupees, GST included; null when it cannot be known.
 * The price is shared by all API processes and kept, so the cart and the order that follows it see the same number.
 */
export async function lookupRate({ leg, shopPin, customerPin, weightGrams, cod = 0, waitMs = RATE_WAIT_MS }) {
  const pins = [digits(shopPin), digits(customerPin)]
  if (pins.some((p) => p.length !== 6)) return { price: null, reason: 'A 6 digit pincode is missing' }
  if (!(weightGrams > 0)) return { price: null, reason: 'The parcel weight is missing' }
  let adapter, settings
  try { ({ adapter, settings } = await adapterFactory()) } catch (err) { return { price: null, reason: err.message } }
  if (typeof adapter.rate !== 'function') return { price: null, reason: 'Delhivery is not connected' }
  const grams = Math.ceil(weightGrams / 50) * 50, cash = Math.round(Number(cod) || 0)
  const key = [rateSpace, settings?.mode === 'PRODUCTION' ? 'P' : 'T', leg, ...pins, grams, cash].join(':')
  const saved = await cacheGet(key)
  if (saved?.price > 0 && saved.at + RATE_FRESH_MS > Date.now()) return { price: saved.price, reason: null }
  const known = saved?.price > 0 ? saved.price : null
  const bad = rateFailed.get(key)
  if (bad && bad.until > Date.now()) return { price: known, reason: bad.reason }
  let ask = rateAsking.get(key)
  if (!ask) {
    // The answer is stored even when this caller stops waiting, so the next one has it.
    ask = (async () => {
      let price = null, reason = 'Delhivery gave no price for these pincodes'
      try { price = await adapter.rate({ shopPin: pins[0], customerPin: pins[1], weightGrams: grams, reverse: leg === 'REVERSE', cod: cash }) } catch (err) {
        reason = err.message
        logger.warn({ err: err.message }, 'Delhivery price lookup failed')
      }
      if (price > 0) { rateFailed.delete(key); await cacheSet(key, { price, at: Date.now() }, RATE_KEEP_SEC); return { price, reason: null } }
      if (rateFailed.size > 500) rateFailed.clear()
      rateFailed.set(key, { until: Date.now() + RATE_RETRY_MS, reason })
      return { price: null, reason }
    })().finally(() => rateAsking.delete(key))
    rateAsking.set(key, ask)
  }
  let timer
  const got = await Promise.race([ask, new Promise((ok) => { timer = setTimeout(() => ok({ price: null, reason: 'Delhivery took too long to answer' }), waitMs) })])
  clearTimeout(timer)
  return got.price ? got : { price: known, reason: got.reason }
}
/** Just the price, or null. */
export const deliveryRate = async (parcel) => (await lookupRate(parcel)).price
/** Test seam: forget every price. */
export const __clearRates = () => { rateFailed.clear(); rateAsking.clear(); rateSpace = `courier:rate:t${Date.now()}${Math.random()}` }

/** Admin: Delhivery's price for this order's parcel at this weight, before it is booked. */
export async function parcelCost(kind, orderId, { leg = null, weightGrams = null } = {}) {
  const lg = legOf(kind, leg)
  const ctx = await loadContext(kind, orderId, lg)
  return lookupRate({ leg: ctx.direction, shopPin: ctx.shop.pin, customerPin: ctx.customer.pin, weightGrams: weightGrams || ctx.weightGrams, cod: ctx.cod })
}

/** Repairs only: who pays this parcel and how much the shop would pay (null for every other kind of order). */
export async function bookingCharge(kind, orderId, { vendorId = null, leg = null, weightGrams = null } = {}) {
  const lg = legOf(kind, leg)
  const ctx = await loadContext(kind, orderId, lg, vendorId)
  if (kind !== 'repair') return null
  const { chargeForBooking } = await import('../repairs/repairs.courier.js')
  return chargeForBooking(orderId, lg, { shopPin: ctx.shop.pin, customerPin: ctx.customer.pin, weightGrams })
}

// ── bookings ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const liveRow = async (kind, id, leg) => (await query(
  `SELECT * FROM courier_bookings WHERE order_kind = $1 AND order_id = $2 AND leg = $3 AND status <> 'CANCELLED' LIMIT 1`, [kind, id, leg])).rows[0]

/** The live Delhivery booking row of an order/leg (no access check: callers have already authorised the order). */
export const liveBooking = (kind, orderId, leg = null) => liveRow(kind, orderId, legOf(kind, leg))

/** What a vendor may see. `admin` adds Delhivery's price, which Dealkr pays. */
export function publicBooking(b, admin = false) {
  if (!b) return null
  return {
    id: b.id, kind: b.order_kind, orderId: b.order_id, leg: b.leg, provider: 'DELHIVERY', courier: BRAND.name, awb: b.awb, status: b.status, providerStatus: b.provider_status,
    trackingUrl: b.tracking_url, labelDownloaded: Boolean(b.label_downloaded_at), pickupRequested: Boolean(b.pickup_request_id || b.pickup_at), pickupAt: b.pickup_at,
    needsPickupRequest: b.leg === 'FORWARD', testMode: b.mode === 'TEST', lastError: b.last_error, createdAt: b.created_at,
    ...(admin ? { courierCost: b.courier_cost == null ? null : Number(b.courier_cost) } : {}),
  }
}

/** The booking of one order/leg, or null. */
export async function getBooking(kind, orderId, { vendorId = null, leg = null } = {}) {
  await loadContext(kind, orderId, legOf(kind, leg), vendorId)
  return publicBooking(await liveRow(kind, orderId, legOf(kind, leg)), !vendorId)
}

/** The weight saved on the order's products, to prefill the box the vendor confirms (null when unknown). */
export const suggestedWeight = async (kind, orderId, { vendorId = null, leg = null } = {}) =>
  (await loadContext(kind, orderId, legOf(kind, leg), vendorId)).savedWeight || null

/** Create the Delhivery shipment for an order. Safe to call twice: the second call returns the first booking. */
export async function book(kind, orderId, { vendorId = null, leg = null, actorId = null, weightGrams = null } = {}) {
  const lg = legOf(kind, leg)
  const existing = await liveRow(kind, orderId, lg)
  if (existing) { await loadContext(kind, orderId, lg, vendorId); return publicBooking(existing, !vendorId) }
  const ctx = await loadContext(kind, orderId, lg, vendorId, true)
  const { adapter, settings } = await adapterFactory()
  const mode = settings.mode === 'PRODUCTION' ? 'PRODUCTION' : 'TEST'
  const c = ctx.customer
  if (weightGrams) ctx.weightGrams = weightGrams   // what the sender weighed beats the estimate
  if (ctx.total > 50000) throw fail(409, 'EWAYBILL_REQUIRED', 'Delhivery needs an e-waybill for shipments worth more than ₹50,000, which this app cannot create yet. Use your own rider or another courier for this order.')
  if (!c.address || c.pin.length !== 6) throw fail(409, 'CUSTOMER_ADDRESS_INCOMPLETE', 'The customer address or pincode is missing, so a courier cannot be booked.')
  if (c.phone.length !== 10) throw fail(409, 'CUSTOMER_PHONE_MISSING', 'The customer phone number is missing, so a courier cannot be booked.')
  // Check Delhivery covers the pincode before booking (a clear message beats a Delhivery error).
  try {
    const sv = await adapter.checkServiceability({ deliveryPincode: ctx.direction === 'REVERSE' ? ctx.shop.pin : c.pin, pickupPincode: ctx.direction === 'REVERSE' ? c.pin : ctx.shop.pin, cod: ctx.cod })
    if (!sv.serviceable) throw fail(409, 'NOT_SERVICEABLE', 'Delhivery does not serve this pincode' + (ctx.cod > 0 ? ' for cash on delivery' : '') + '. Use your own rider for this order.')
  } catch (e) { if (e.code === 'NOT_SERVICEABLE') throw e; logger.warn({ err: e.message }, 'Delhivery serviceability check skipped') }
  const pickupLocation = await ensurePickupLocation(adapter, mode, ctx)
  // Delhivery needs a unique order reference per shipment; a re-book after a cancel gets a suffix.
  const { rows: [{ n }] } = await query('SELECT COUNT(*)::int AS n FROM courier_bookings WHERE order_kind = $1 AND order_id = $2 AND leg = $3', [kind, orderId, lg])
  const orderRef = n ? `${ctx.orderRef}-R${n}` : ctx.orderRef
  let created
  try {
    created = await adapter.createShipment({
      orderRef, pickupLocation, direction: ctx.direction, consignee: ctx.direction === 'REVERSE' ? c : c, cod: ctx.cod, totalAmount: ctx.total,
      weightGrams: ctx.weightGrams, description: ctx.description, quantity: ctx.quantity, fragile: true,
    })
  } catch (err) {
    logger.warn({ err: err.message, kind, orderId }, 'Delhivery booking failed')
    if (err.code === 'DELHIVERY_ERROR' || err.code === 'BAD_PINCODE' || err.code === 'BAD_PHONE') throw fail(422, err.code, err.message)
    throw err
  }
  try {
    const { rows: [row] } = await query(
      `INSERT INTO courier_bookings (order_kind, order_id, leg, mode, awb, client_order_ref, pickup_location, weight_grams, cod_amount, tracking_url, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [kind, orderId, lg, mode, created.awb, orderRef, pickupLocation, ctx.weightGrams, ctx.cod, created.trackingUrl, actorId])
    await query(`INSERT INTO courier_booking_events (booking_id, status, note) VALUES ($1,'BOOKED',$2)`, [row.id, `Delhivery shipment created (AWB ${created.awb})`])
    if (kind === 'seller') await upsertShipmentRow(orderId, row, ctx)
    // tracking goes on the order at once, so the customer sees it without anyone pressing Done
    else await recordTracking(row, { actor: { userId: actorId } }).catch((e) => logger.warn({ err: e.message, kind, orderId }, 'Delhivery: tracking link not saved on the order'))
    // what this parcel costs Dealkr; best effort, it never blocks the booking
    row.courier_cost = await deliveryRate({ leg: ctx.direction, shopPin: ctx.shop.pin, customerPin: c.pin, weightGrams: ctx.weightGrams, cod: ctx.cod, waitMs: 3000 })
    if (row.courier_cost) await query('UPDATE courier_bookings SET courier_cost = $2 WHERE id = $1', [row.id, row.courier_cost]).catch((e) => logger.warn({ err: e.message }, 'courier cost not saved'))
    if (kind === 'repair') {
      const { onBooked } = await import('../repairs/repairs.courier.js')
      await onBooked(row, { shopPin: ctx.shop.pin, customerPin: c.pin }).catch((e) => logger.error({ err: e.message, orderId }, 'repair courier charge not recorded'))
    }
    return publicBooking(row, !vendorId)
  } catch (err) {
    if (err.code === '23505') return publicBooking(await liveRow(kind, orderId, lg), !vendorId)   // a parallel tap won
    throw err
  }
}

/** The real Delhivery label (PDF bytes). Opening it counts as downloading it. */
export async function label(kind, orderId, { vendorId = null, leg = null } = {}) {
  const lg = legOf(kind, leg)
  await loadContext(kind, orderId, lg, vendorId)
  const b = await liveRow(kind, orderId, lg)
  if (!b?.awb) throw fail(409, 'NOT_BOOKED', 'Create the Delhivery shipment first')
  const { adapter } = await adapterFactory()
  let pdf
  try { pdf = await adapter.label(b.awb) } catch (err) { throw fail(502, 'LABEL_UNAVAILABLE', err.message) }
  await query('UPDATE courier_bookings SET label_downloaded_at = COALESCE(label_downloaded_at, NOW()), updated_at = NOW() WHERE id = $1', [b.id])
  return { pdf, fileName: `delhivery-${b.awb}.pdf` }
}

const istDate = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10)

/** Ask Delhivery to collect from the shop. Forward legs only; the label must have been downloaded (it has to be on the box). */
export async function requestPickup(kind, orderId, { vendorId = null, leg = null, date = null, time = '14:00:00', packages = 1 } = {}) {
  const lg = legOf(kind, leg)
  await loadContext(kind, orderId, lg, vendorId)
  const b = await liveRow(kind, orderId, lg)
  if (!b?.awb) throw fail(409, 'NOT_BOOKED', 'Create the Delhivery shipment first')
  if (lg !== 'FORWARD') throw fail(409, 'NO_PICKUP_NEEDED', 'Delhivery collects this parcel from the customer by itself')
  if (b.pickup_request_id) return publicBooking(b, !vendorId)
  if (!b.label_downloaded_at) throw fail(409, 'LABEL_REQUIRED', 'Download the Delhivery label and stick it on the parcel before asking for the pickup')
  const today = istDate(new Date())
  const day = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) && String(date) >= today ? String(date) : istDate(new Date(Date.now() + 86400000))
  // Delhivery allows one open pickup request per warehouse: a second order for the same shop and day rides on the first.
  const { rows: [open] } = await query(
    `SELECT pickup_request_id FROM courier_bookings WHERE pickup_location = $1 AND mode = $2 AND id <> $3 AND status = 'PICKUP_REQUESTED'
        AND pickup_request_id IS NOT NULL AND (pickup_at AT TIME ZONE 'Asia/Kolkata')::date = $4::date ORDER BY created_at DESC LIMIT 1`,
    [b.pickup_location, b.mode, b.id, day])
  const { adapter } = await adapterFactory()
  let r
  if (open) r = { pickupToken: open.pickup_request_id }
  else try { r = await adapter.schedulePickup({ pickupLocation: b.pickup_location, date: day, time: /^\d{2}:\d{2}(:\d{2})?$/.test(String(time)) ? String(time).padEnd(8, ':00') : '14:00:00', packages: Math.max(1, Number(packages) || 1) }) } catch (err) {
    // Delhivery says a request is already open for this warehouse: that request will collect this parcel too.
    if (/already|exist|scheduled|open/i.test(err.message)) r = { pickupToken: 'EXISTING' }
    else throw fail(422, 'PICKUP_FAILED', err.message)
  }
  const { rows: [row] } = await query(
    `UPDATE courier_bookings SET pickup_request_id = $2, pickup_at = $3, status = 'PICKUP_REQUESTED', updated_at = NOW() WHERE id = $1 RETURNING *`,
    [b.id, r.pickupToken || 'REQUESTED', `${day}T${String(time).slice(0, 5)}:00+05:30`])
  await query(`INSERT INTO courier_booking_events (booking_id, status, note) VALUES ($1,'PICKUP_REQUESTED',$2)`, [b.id, `Pickup requested for ${day}`])
  if (kind === 'seller') await setShipmentStatus(orderId, 'PICKUP_SCHEDULED', `Pickup requested for ${day}`)
  return publicBooking(row, !vendorId)
}

export async function cancel(kind, orderId, { vendorId = null, leg = null } = {}) {
  const lg = legOf(kind, leg)
  await loadContext(kind, orderId, lg, vendorId)
  const b = await liveRow(kind, orderId, lg)
  if (!b) return null
  if (['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(b.status)) throw fail(409, 'CANNOT_CANCEL', 'Delhivery already has this parcel, so it cannot be cancelled here.')
  const { adapter } = await adapterFactory()
  try { await adapter.cancelShipment({ awb: b.awb }) } catch (err) { throw fail(422, 'CANCEL_FAILED', err.message) }
  const { rows: [row] } = await query(`UPDATE courier_bookings SET status = 'CANCELLED', updated_at = NOW() WHERE id = $1 RETURNING *`, [b.id])
  await query(`INSERT INTO courier_booking_events (booking_id, status, note) VALUES ($1,'CANCELLED','Cancelled')`, [b.id])
  if (kind === 'seller') await setShipmentStatus(orderId, 'CANCELLED', 'Cancelled')
  if (kind === 'repair') {
    const { onBookingCancelled } = await import('../repairs/repairs.courier.js')
    await onBookingCancelled(b)
  }
  return publicBooking(row, !vendorId)
}

const BOOKING_STATUS = { ASSIGNED: 'BOOKED', CREATED: 'BOOKED', PICKUP_SCHEDULED: 'PICKUP_REQUESTED', PICKED_UP: 'PICKED_UP', IN_TRANSIT: 'IN_TRANSIT', OUT_FOR_DELIVERY: 'OUT_FOR_DELIVERY', DELIVERED: 'DELIVERED', CANCELLED: 'CANCELLED', RTO: 'RTO', FAILED: 'FAILED' }
const RANK = ['BOOKED', 'PICKUP_REQUESTED', 'PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED']

/** Apply one status from Delhivery (webhook or poller). Never moves a booking backwards. Returns true when the AWB is ours. */
export async function applyScan({ awb, status, providerStatus = null, note = null, location = null }) {
  const { rows: [b] } = await query(`SELECT * FROM courier_bookings WHERE awb = $1 ORDER BY (status <> 'CANCELLED') DESC, created_at DESC LIMIT 1`, [awb])
  if (!b) return false
  const next = BOOKING_STATUS[status] || null
  const forward = next && b.status !== 'DELIVERED' && (['RTO', 'FAILED', 'CANCELLED'].includes(next) || RANK.indexOf(next) > RANK.indexOf(b.status))
  // the poller asks again and again: only a real change is written to the history
  if (forward || (providerStatus && providerStatus !== b.provider_status)) {
    await query(`INSERT INTO courier_booking_events (booking_id, status, provider_status, note, location) VALUES ($1,$2,$3,$4,$5)`, [b.id, next || 'UPDATE', providerStatus, note, location])
  }
  const { rows: [row] } = await query(`UPDATE courier_bookings SET provider_status = $2, status = $3, updated_at = CASE WHEN status <> $3 OR status NOT IN ('DELIVERED','RTO','CANCELLED') THEN NOW() ELSE updated_at END WHERE id = $1 RETURNING *`,
    [b.id, providerStatus || b.provider_status, forward ? next : b.status])
  if (row.status !== 'CANCELLED') await syncDomain(row, { note, location })
  // Delhivery cancelled the parcel itself: nobody owes a courier that never came
  else if (forward && b.order_kind === 'repair') {
    const { onBookingCancelled } = await import('../repairs/repairs.courier.js')
    await onBookingCancelled(b).catch((e) => logger.error({ err: e.message, awb }, 'repair courier charge not cleared'))
  }
  return true
}

/** Ask Delhivery about one booking and apply the answer. */
export async function refreshBooking(kind, orderId, leg) {
  const b = await liveRow(kind, orderId, leg)
  if (!b?.awb) return null
  const { adapter } = await adapterFactory()
  const t = await adapter.trackShipment({ awb: b.awb, reverse: leg === 'REVERSE' })
  if (t.status) await applyScan({ awb: b.awb, status: t.status, providerStatus: t.providerStatus, location: t.events?.at(-1)?.eventLocation || null })
  // nothing scanned yet: move to the back of the queue, and retry any order step that could not run before
  else { await query('UPDATE courier_bookings SET updated_at = NOW() WHERE id = $1', [b.id]); await syncDomain(b) }
  return t
}

/** "Refresh status" button: the same as one poller pass for this order. */
export async function track(kind, orderId, { vendorId = null, leg = null } = {}) {
  const lg = legOf(kind, leg)
  await loadContext(kind, orderId, lg, vendorId)
  const t = await refreshBooking(kind, orderId, lg)
  if (!t) return null
  return { booking: publicBooking(await liveRow(kind, orderId, lg), !vendorId), events: t.events }
}

/** Admin: every booking, newest first. */
export async function listBookings({ page = 1, limit = 25, status = '' } = {}) {
  const params = []
  let where = ''
  if (status) { params.push(status); where = `WHERE status = $1` }
  const offset = (Math.max(1, page) - 1) * limit
  const { rows } = await query(`SELECT * FROM courier_bookings ${where} ORDER BY created_at DESC LIMIT ${Number(limit)} OFFSET ${offset}`, params)
  const { rows: [c] } = await query(`SELECT COUNT(*)::int AS total FROM courier_bookings ${where}`, params)
  return { data: rows.map((b) => publicBooking(b, true)), pagination: { page: Number(page), limit: Number(limit), total: c.total } }
}

/** Whether Delhivery is ready, for the apps (switches the button between "Create Delhivery shipment" and the manual fallback). */
export async function availability() {
  const s = await shipping.getProviderSettings('DELHIVERY')
  return { available: Boolean(s.enabled && s.api_key), brand: { ...BRAND, logoUrl: s.extra_config?.logoUrl || null }, testMode: s.mode !== 'PRODUCTION' }
}
