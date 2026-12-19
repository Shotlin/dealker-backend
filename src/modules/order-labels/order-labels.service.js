/**
 * Shipping labels a seller must download (one per parcel / device) before the courier pickup is created.
 * kind 'seller' = marketplace seller order (retail, wholesale, auction); 'b2b' = vendor-to-vendor order.
 * @module modules/order-labels/order-labels.service
 */
import { query } from '../../config/database.js'
import { renderLabelPdf } from './label-pdf.js'

const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code })
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KINDS = new Set(['seller', 'b2b'])

function addressLines(a) {
  if (!a) return []
  if (typeof a === 'string') return [a]
  const g = (...k) => k.map((x) => a[x]).find(Boolean)
  return [g('line1', 'address_line1', 'addressLine1', 'street', 'address'), g('line2', 'address_line2', 'addressLine2', 'landmark'), [g('city'), g('state')].filter(Boolean).join(', '), g('pincode', 'pin', 'postal_code', 'zip')].filter(Boolean)
}
const shopLines = (s) => s ? [s.address_line1, s.address_line2, [s.city, s.state].filter(Boolean).join(', '), s.pincode].filter(Boolean) : []

/** The order, the labels it needs and everything printed on them. Vendors only see their own orders (404 otherwise). */
async function load(kind, orderId, vendorId) {
  if (!KINDS.has(kind) || !UUID.test(String(orderId || ''))) throw fail(404, 'NOT_FOUND', 'Order not found')
  if (kind === 'seller') {
    const so = (await query(
      `SELECT so.id, so.seller_order_number, so.vendor_id, so.status, o.order_number, o.delivery_address, o.payment_method, o.total_payable,
              v.name AS vendor_name, s.address_line1, s.address_line2, s.city, s.state, s.pincode
         FROM seller_orders so JOIN orders o ON o.id = so.order_id
         LEFT JOIN vendors v ON v.id = so.vendor_id LEFT JOIN shops s ON s.id = so.shop_id
        WHERE so.id = $1`, [orderId])).rows[0]
    if (!so || (vendorId && so.vendor_id !== vendorId)) throw fail(404, 'NOT_FOUND', 'Order not found')
    const items = (await query(`SELECT id, product_name AS name, quantity FROM order_items WHERE seller_order_id = $1 ORDER BY created_at, id`, [orderId])).rows
    const da = so.delivery_address || {}
    const base = {
      orderNumber: so.seller_order_number, sellerId: so.vendor_id,
      from: { name: so.vendor_name || 'Seller', address: shopLines(so) },
      to: { name: da.name || da.full_name || da.fullName || 'Customer', address: addressLines(da), phone: da.phone || da.mobile },
      cod: so.payment_method === 'COD' ? Number(so.total_payable) : 0,
    }
    const list = items.length ? items : [{ id: 'order', name: `Order ${so.seller_order_number}`, quantity: 1 }]
    return { base, labels: list.map((it, i) => ({ key: String(it.id), title: it.name, qty: it.quantity, barcode: list.length > 1 ? `${so.seller_order_number}-${i + 1}` : so.seller_order_number })) }
  }
  const o = (await query(
    `SELECT o.id, o.order_number, o.seller_vendor_id, o.quantity, o.status, sv.name AS seller_name, bv.name AS buyer_name, bv.phone AS buyer_phone,
            b.address_line1, b.address_line2, b.city, b.state, b.pincode
       FROM b2b_orders o JOIN vendors sv ON sv.id = o.seller_vendor_id LEFT JOIN vendors bv ON bv.id = o.buyer_vendor_id
       LEFT JOIN LATERAL (SELECT * FROM shops WHERE vendor_id = o.buyer_vendor_id ORDER BY created_at LIMIT 1) b ON TRUE
      WHERE o.id = $1`, [orderId])).rows[0]
  if (!o || (vendorId && o.seller_vendor_id !== vendorId)) throw fail(404, 'NOT_FOUND', 'Order not found')
  const sellerShop = (await query(`SELECT address_line1, address_line2, city, state, pincode FROM shops WHERE vendor_id = $1 ORDER BY created_at LIMIT 1`, [o.seller_vendor_id])).rows[0]
  const units = (await query(
    `SELECT u.unit_no, u.imei, p.name FROM listing_units u JOIN shop_products sp ON sp.id = u.shop_product_id JOIN products p ON p.id = sp.product_id
      WHERE u.b2b_order_id = $1 ORDER BY u.unit_no`, [orderId])).rows
  const base = {
    orderNumber: o.order_number, sellerId: o.seller_vendor_id,
    from: { name: o.seller_name, address: shopLines(sellerShop) },
    to: { name: o.buyer_name || 'Buyer', address: shopLines(o), phone: o.buyer_phone },
    cod: 0,
  }
  if (!units.length) return { base, labels: [{ key: 'order', title: `Order ${o.order_number}`, qty: o.quantity, barcode: o.order_number }] }
  return { base, labels: units.map((u) => ({ key: `unit-${u.unit_no}`, title: u.name, imei: u.imei, qty: 1, barcode: `${o.order_number}-${u.unit_no}` })) }
}

async function downloadedKeys(kind, orderId) {
  const { rows } = await query(`SELECT label_key, downloaded_at FROM order_label_downloads WHERE order_kind = $1 AND order_id = $2`, [kind, orderId])
  return new Map(rows.map((r) => [r.label_key, r.downloaded_at]))
}

/** Checklist for the vendor app. */
export async function listLabels(kind, orderId, vendorId) {
  const { labels } = await load(kind, orderId, vendorId)
  const done = await downloadedKeys(kind, orderId)
  const rows = labels.map((l, i) => ({
    key: l.key, index: i + 1, title: l.title, imei: l.imei || null, barcode: l.barcode,
    downloaded: done.has(l.key), downloadedAt: done.get(l.key) || null,
  }))
  const n = rows.filter((r) => r.downloaded).length
  return { labels: rows, total: rows.length, downloaded: n, allDownloaded: n === rows.length }
}

/** Renders one label and records that the vendor opened it. */
export async function downloadLabel(kind, orderId, vendorId, key) {
  const { base, labels } = await load(kind, orderId, vendorId)
  const i = labels.findIndex((l) => l.key === key)
  if (i < 0) throw fail(404, 'NOT_FOUND', 'Label not found')
  const l = labels[i]
  const pdf = await renderLabelPdf({ ...base, ...l, line: l.line, index: i + 1, total: labels.length })
  await query(
    `INSERT INTO order_label_downloads (order_kind, order_id, label_key, vendor_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (order_kind, order_id, label_key) DO UPDATE SET downloaded_at = NOW(), download_count = order_label_downloads.download_count + 1`,
    [kind, orderId, key, base.sellerId])
  return { pdf, fileName: `label-${l.barcode}.pdf` }
}

/** Server-side gate: refuses to create the pickup until every label has been downloaded. `db` may be a transaction client. */
export async function assertLabelsDownloaded(kind, orderId, db = null) {
  const { labels } = await load(kind, orderId, null)
  const { rows } = await (db || { query }).query(`SELECT label_key FROM order_label_downloads WHERE order_kind = $1 AND order_id = $2`, [kind, orderId])
  const done = new Set(rows.map((r) => r.label_key))
  const missing = labels.filter((l) => !done.has(l.key)).length
  if (missing) throw fail(409, 'LABELS_REQUIRED', `Download all ${labels.length} shipping label${labels.length === 1 ? '' : 's'} before creating the pickup (${missing} left)`)
}
