/**
 * What is inside an order: the parties printed on a label and every physical device (with its IMEI / serial).
 * Shared by the labels, the IMEI entry screen, the server gates and the invoices.
 * kind 'seller' = marketplace seller order (retail, wholesale, auction) · 'b2b' = vendor-to-vendor · 'repair' = repair return.
 * @module modules/order-labels/order-lines
 */
import { query } from '../../config/database.js'

export const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code })
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KINDS = new Set(['seller', 'b2b', 'repair'])

const ACCESSORY = /\b(accessor(y|ies)|back cover|covers?|cases?|cables?|chargers?|screen ?guards?|screen ?protectors?|tempered glass|adapters?|straps?|pouch(es)?|holders?|skins?)\b/i
const NOT_A_PHONE = /laptop|macbook|tablet|ipad|\bpad\b|\btab\b|watch|buds|airpods|earphone|headphone|headset|speaker|\btv\b|monitor|camera|console|router|printer/i
const PHONE = /phone|mobile|galaxy|redmi|realme|oneplus|vivo|oppo|pixel|poco|motorola|\bmoto\b|nokia|iqoo/i

/** 'PHONE' needs a 15-digit IMEI, 'DEVICE' an IMEI or serial number, 'ACCESSORY' nothing. */
export function deviceType(title, category = '') {
  if ((ACCESSORY.test(title) || ACCESSORY.test(category)) && !/\bwith\b|\+/i.test(title)) return 'ACCESSORY'
  const t = `${title} ${category}`
  if (NOT_A_PHONE.test(t)) return 'DEVICE'
  return PHONE.test(t) ? 'PHONE' : 'DEVICE'
}

export function luhnOk(digits) {
  let sum = 0
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i])
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9 }
    sum += d
  }
  return sum % 10 === 0
}

/** Cleans a typed/pasted value; returns { value } or { error }. */
export function checkImei(raw, type) {
  const v = String(raw ?? '').trim().toUpperCase().replace(/\s+/g, '')
  if (!v) return { error: 'Enter the IMEI / serial number' }
  const imei = /^\d{15}$/.test(v) && luhnOk(v)
  if (type === 'PHONE') return imei ? { value: v } : { error: 'Enter the 15-digit IMEI (dial *#06#). This number is not a valid IMEI' }
  if (/^\d{14,16}$/.test(v)) return imei ? { value: v } : { error: 'This number is not a valid IMEI' }
  return /^[A-Z0-9/-]{5,30}$/.test(v) && !/^\d{1,5}$/.test(v) ? { value: v } : { error: 'Serial number looks wrong (5 to 30 letters or digits)' }
}

function addressLines(a) {
  if (!a) return []
  if (typeof a === 'string') return [a]
  const g = (...k) => k.map((x) => a[x]).find(Boolean)
  return [g('line1', 'address_line1', 'addressLine1', 'street', 'address'), g('line2', 'address_line2', 'addressLine2', 'landmark'), [g('city'), g('state')].filter(Boolean).join(', '), g('pincode', 'pin', 'postal_code', 'zip')].filter(Boolean)
}
const shopLines = (s) => s ? [s.address_line1, s.address_line2, [s.city, s.state].filter(Boolean).join(', '), s.pincode].filter(Boolean) : []
const shopOf = async (run, vendorId) => (await run('SELECT address_line1, address_line2, city, state, pincode FROM shops WHERE vendor_id = $1 ORDER BY created_at LIMIT 1', [vendorId])).rows[0]
const unitsOf = (n, type) => (type === 'ACCESSORY' ? 0 : Math.max(1, Math.min(500, Math.round(Number(n) || 1))))

const notFound = () => fail(404, 'NOT_FOUND', 'Order not found')

async function sellerOrder(run, orderId, vendorId) {
  const so = (await run(
    `SELECT so.id, so.seller_order_number, so.vendor_id, so.status, so.channel, so.created_at, o.delivery_address, o.payment_method, o.total_payable, o.auction_id,
            v.name AS vendor_name, s.address_line1, s.address_line2, s.city, s.state, s.pincode
       FROM seller_orders so JOIN orders o ON o.id = so.order_id
       LEFT JOIN vendors v ON v.id = so.vendor_id LEFT JOIN shops s ON s.id = so.shop_id
      WHERE so.id = $1`, [orderId])).rows[0]
  if (!so || (vendorId && so.vendor_id !== vendorId)) throw notFound()
  const items = (await run(
    `SELECT oi.id, oi.product_name AS name, oi.quantity, oi.product_snapshot, c.name AS category, pc.name AS parent_category, p.imei, p.serial_number,
            oi.shop_product_id, p.condition
       FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
       LEFT JOIN categories c ON c.id = p.category_id LEFT JOIN categories pc ON pc.id = c.parent_id
      WHERE oi.seller_order_id = $1 ORDER BY oi.created_at, oi.id`, [orderId])).rows
  // Auction: the devices were chosen (with their IMEI) when the auction was created, so packing never asks for them again.
  let auctionImeis = []
  if (so.auction_id) {
    const au = (await run('SELECT devices, shop_product_id FROM auctions WHERE id = $1', [so.auction_id])).rows[0]
    const devs = Array.isArray(au?.devices) ? au.devices : []
    if (devs.length) {
      const ims = (await run('SELECT unit_no, imei FROM listing_units WHERE shop_product_id = $1 AND unit_no = ANY($2)', [au.shop_product_id, devs.map((d) => Number(d.unitNo))])).rows
      auctionImeis = devs.map((d) => ims.find((r) => r.unit_no === Number(d.unitNo))?.imei || d.imei || null)
    }
  }
  // Retail: for a used listing the vendor picks one of the IMEIs recorded at listing time instead of typing it.
  const choicesOf = async (it) => {
    if (so.auction_id || !it.shop_product_id || !it.condition || it.condition === 'NEW') return []
    const { rows } = await run(
      `SELECT unit_no, imei FROM listing_units WHERE shop_product_id = $1 AND imei IS NOT NULL AND status IN ('AVAILABLE', 'SOLD')
          AND seller_order_item_id IS NULL AND auction_id IS NULL AND b2b_order_id IS NULL
        ORDER BY (status = 'SOLD') DESC, unit_no LIMIT 200`, [it.shop_product_id])
    return rows.map((r) => ({ unitNo: r.unit_no, imei: r.imei }))
  }
  const da = so.delivery_address || {}
  const wholesale = items.some((i) => i.product_snapshot?.pricingMode === 'wholesale')
  const list = items.length ? items : [{ id: 'order', name: `Order ${so.seller_order_number}`, quantity: 1 }]
  return {
    sellerId: so.vendor_id, status: so.status,
    closed: ['SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CLOSED', 'CANCELLED', 'RETURNED'].includes(so.status),
    base: {
      orderNumber: so.seller_order_number, sellerId: so.vendor_id, orderDate: so.created_at,
      kindLabel: so.auction_id ? 'AUCTION' : so.channel === 'B2B' ? 'B2B' : wholesale ? 'WHOLESALE' : 'RETAIL',
      from: { name: so.vendor_name || 'Seller', address: shopLines(so) },
      to: { name: da.name || da.full_name || da.fullName || 'Customer', address: addressLines(da), phone: da.phone || da.mobile, pincode: da.pincode || da.pin, city: da.city, state: da.state },
      cod: so.payment_method === 'COD' ? Number(so.total_payable) : 0,
    },
    lines: await Promise.all(list.map(async (it) => {
      const type = items.length ? deviceType(it.name, `${it.category || ''} ${it.parent_category || ''}`) : 'DEVICE'
      // The listing's own IMEI is only a suggestion: the seller confirms the device actually in the box.
      const suggestion = Number(it.quantity) === 1 ? it.imei || it.serial_number || null : null
      const choices = type === 'ACCESSORY' ? [] : await choicesOf(it)
      return {
        key: String(it.id), title: it.name, qty: Number(it.quantity), type, shopProductId: it.shop_product_id || null, choices,
        units: Array.from({ length: unitsOf(it.quantity, type) }, (_, i) => ({ unitNo: i + 1, known: auctionImeis[i] || null, suggestion: auctionImeis[i] || suggestion })),
      }
    })),
  }
}

async function b2bOrder(run, orderId, vendorId) {
  const o = (await run(
    `SELECT o.id, o.order_number, o.seller_vendor_id, o.quantity, o.status, o.created_at, sv.name AS seller_name, bv.name AS buyer_name, bv.phone AS buyer_phone,
            r.product_name, c.name AS category, b.address_line1, b.address_line2, b.city, b.state, b.pincode
       FROM b2b_orders o JOIN vendors sv ON sv.id = o.seller_vendor_id LEFT JOIN vendors bv ON bv.id = o.buyer_vendor_id
       LEFT JOIN b2b_requirements r ON r.id = o.requirement_id LEFT JOIN categories c ON c.id = r.category_id
       LEFT JOIN LATERAL (SELECT * FROM shops WHERE vendor_id = o.buyer_vendor_id ORDER BY created_at LIMIT 1) b ON TRUE
      WHERE o.id = $1`, [orderId])).rows[0]
  if (!o || (vendorId && o.seller_vendor_id !== vendorId)) throw notFound()
  const units = (await run(
    `SELECT u.unit_no, u.imei, p.name, c.name AS category FROM listing_units u JOIN shop_products sp ON sp.id = u.shop_product_id
       JOIN products p ON p.id = sp.product_id LEFT JOIN categories c ON c.id = p.category_id WHERE u.b2b_order_id = $1 ORDER BY u.unit_no`, [orderId])).rows
  let lines
  if (units.length) {
    lines = units.map((u) => {
      const type = deviceType(u.name, u.category || '')
      return { key: `unit-${u.unit_no}`, title: u.name, qty: 1, type, units: type === 'ACCESSORY' ? [] : [{ unitNo: 1, known: u.imei, suggestion: u.imei }] }
    })
  } else {
    const type = deviceType(o.product_name || '', o.category || '')
    lines = [{ key: 'order', title: o.product_name || `Order ${o.order_number}`, qty: o.quantity, type, units: Array.from({ length: unitsOf(o.quantity, type) }, (_, i) => ({ unitNo: i + 1, known: null, suggestion: null })) }]
  }
  return {
    sellerId: o.seller_vendor_id, status: o.status,
    closed: ['DISPATCHED', 'DELIVERED', 'COMPLETED', 'CANCELLED', 'REFUNDED'].includes(o.status),
    base: {
      orderNumber: o.order_number, sellerId: o.seller_vendor_id, orderDate: o.created_at, kindLabel: 'B2B',
      from: { name: o.seller_name, address: shopLines(await shopOf(run, o.seller_vendor_id)) },
      to: { name: o.buyer_name || 'Buyer', address: shopLines(o), phone: o.buyer_phone, pincode: o.pincode, city: o.city, state: o.state },
      cod: 0,
    },
    lines,
  }
}

async function repairOrder(run, orderId, vendorId) {
  const r = (await run(
    `SELECT r.*, v.name AS vendor_name FROM repair_requests r LEFT JOIN vendors v ON v.id = r.assigned_vendor_id WHERE r.id = $1`, [orderId])).rows[0]
  if (!r || !r.assigned_vendor_id || (vendorId && r.assigned_vendor_id !== vendorId)) throw notFound()
  if (r.fulfilment !== 'PICKUP_DELIVERY') throw fail(409, 'NO_SHIPMENT', 'This repair is handed over at the shop, so there is no parcel to label')
  const items = (await run('SELECT * FROM repair_items WHERE request_id = $1 ORDER BY line_no', [orderId])).rows
  const shop = await shopOf(run, r.assigned_vendor_id)
  return {
    sellerId: r.assigned_vendor_id, status: r.status,
    closed: ['COMPLETED', 'CANCELLED', 'REJECTED'].includes(r.status),
    base: {
      orderNumber: r.code, sellerId: r.assigned_vendor_id, orderDate: r.created_at, kindLabel: 'REPAIR',
      from: { name: r.vendor_name || 'Service centre', address: shopLines(shop) },
      to: {
        name: r.business_name || r.customer_name || 'Customer', phone: r.customer_phone, pincode: r.customer_pincode, city: r.customer_city,
        address: [r.pickup_address, r.customer_city, r.customer_pincode].filter((x, i) => x && (i === 0 || !String(r.pickup_address || '').includes(x))),
      },
      cod: 0,
    },
    lines: items.map((i) => {
      const type = i.category === 'Smartphone' ? 'PHONE' : 'DEVICE'
      const known = i.imei_serial && !/^\d{4}$/.test(i.imei_serial) ? i.imei_serial : null
      return { key: String(i.id), title: `${i.brand} ${i.model}`, qty: 1, type, units: [{ unitNo: 1, known, suggestion: known }] }
    }),
  }
}

/** The order with its lines; every unit carries `imei` when it is already recorded. Vendors only see their own (404 otherwise). */
export async function loadOrder(kind, orderId, vendorId, db = null) {
  if (!KINDS.has(kind) || !UUID.test(String(orderId || ''))) throw notFound()
  const run = db ? db.query.bind(db) : query
  const order = await ({ seller: sellerOrder, b2b: b2bOrder, repair: repairOrder })[kind](run, orderId, vendorId)
  const { rows } = await run('SELECT line_key, unit_no, imei FROM device_identifiers WHERE order_kind = $1 AND order_id = $2', [kind, orderId])
  const saved = new Map(rows.map((x) => [`${x.line_key}#${x.unit_no}`, x.imei]))
  for (const line of order.lines) {
    for (const u of line.units) u.imei = saved.get(`${line.key}#${u.unitNo}`) || (u.known && checkImei(u.known, line.type).value) || null
  }
  return order
}

/** Label key of one device (or of the whole line for accessories). */
export const labelKey = (line, unitNo) => (line.units.length > 1 ? `${line.key}:${unitNo}` : line.key)
