/**
 * Shipping labels a seller must download (one per parcel / device) before the courier pickup is created.
 * See order-lines.js for the order kinds.
 * @module modules/order-labels/order-labels.service
 */
import { query } from '../../config/database.js'
import { lockedCharge, lockMessage } from '../deal-fees/deal-fees.service.js'
import { fail, labelKey, loadOrder } from './order-lines.js'
import { renderLabelPdf } from './label-pdf.js'

export { fail }

/** The order and the labels it needs: one per device, one per accessory line. */
async function load(kind, orderId, vendorId, db = null) {
  const order = await loadOrder(kind, orderId, vendorId, db)
  // Customer contacts stay hidden until the lead fee is paid, on paper too.
  if (vendorId && kind !== 'seller') {
    const charge = await lockedCharge(orderId, vendorId)
    if (charge) throw fail(409, 'LEAD_FEE_REQUIRED', lockMessage(charge.lead_fee))
  }
  // Marketplace orders get one label per order line; B2B bulk orders already have one line per device.
  const raw = order.lines.flatMap((l) => (kind === 'seller'
    ? [{ key: l.key, title: l.title, imei: l.units.length === 1 ? l.units[0].imei : null, qty: l.qty }]
    : l.units.length
    ? l.units.map((u) => ({ key: labelKey(l, u.unitNo), title: l.title, imei: u.imei, qty: 1 }))
    : [{ key: l.key, title: l.title, imei: null, qty: l.qty }]))
  const no = order.base.orderNumber
  return { base: order.base, labels: raw.map((l, i) => ({ ...l, barcode: raw.length > 1 ? `${no}-${i + 1}` : no })) }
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
  const pdf = await renderLabelPdf({ ...base, ...l, index: i + 1, total: labels.length })
  await query(
    `INSERT INTO order_label_downloads (order_kind, order_id, label_key, vendor_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (order_kind, order_id, label_key) DO UPDATE SET downloaded_at = NOW(), download_count = order_label_downloads.download_count + 1`,
    [kind, orderId, key, base.sellerId])
  return { pdf, fileName: `label-${l.barcode}.pdf` }
}

/** Server-side gate: refuses to create the pickup until every label has been downloaded. `db` may be a transaction client. */
export async function assertLabelsDownloaded(kind, orderId, db = null) {
  const { labels } = await load(kind, orderId, null, db)
  const { rows } = await (db || { query }).query(`SELECT label_key FROM order_label_downloads WHERE order_kind = $1 AND order_id = $2`, [kind, orderId])
  const done = new Set(rows.map((r) => r.label_key))
  const missing = labels.filter((l) => !done.has(l.key)).length
  if (missing) throw fail(409, 'LABELS_REQUIRED', `Download all ${labels.length} shipping label${labels.length === 1 ? '' : 's'} before creating the pickup (${missing} left)`)
}
