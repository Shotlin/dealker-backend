/**
 * The A4 invoice a buyer downloads for a product order: Dealkr header, sold-by, bill-to / ship-to,
 * items with each device's IMEI / serial, totals and amount in words.
 * @module utils/customerInvoicePdf
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import PDFDocument from 'pdfkit'
import { STORE_INFO } from '../config/storeInfo.js'
import { amountInWords } from '../modules/sales-invoices/invoice-tax.js'
import { resolveItemDisplay, resolveOrderTotals } from './invoiceGenerator.js'

const MARK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../assets/dealkr-mark.png')
const M = 36, W = 523, NAVY = '#0b1f4d', GREY = '#6b7280', TEXT = '#111827'
const money = (n) => `${n < 0 ? '-' : ''}₹${Math.abs(Number(n)).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const day = (d) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '-')

/**
 * @param {object} order   the order as OrdersRepository returns it
 * @param {{sellers?:{name:string,address?:string,gstin?:string,number?:string}[], imeis?:Record<string,string[]>}} [extra]
 *        imeis are keyed by order item id
 * @returns {Promise<Buffer>}
 */
export function generateCustomerInvoicePDF(order, extra = {}) {
  const raw = order.delivery_address ?? order.deliveryAddress
  const a = (typeof raw === 'string' ? JSON.parse(raw) : raw) || {}
  const items = (typeof order.items === 'string' ? JSON.parse(order.items) : order.items) || []
  const number = order.order_number || order.orderNumber
  const sellers = extra.sellers?.length ? extra.sellers : [{ name: STORE_INFO.name }]
  const buyer = a.name || a.full_name || a.fullName || order.customer_name || order.customerName || 'Customer'
  const address = [a.addressLine1 || a.line1 || a.address_line, a.addressLine2 || a.line2, a.landmark, a.city, a.state, a.pincode].filter(Boolean).join(', ')
  const phone = a.phone || a.mobile || order.customer_phone || order.customerPhone

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: M, info: { Title: `Invoice ${number}`, Producer: 'Dealkr' } })
    const chunks = []
    doc.on('data', (c) => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject)
    doc.registerFont('body', STORE_INFO.currencyFontPath)
    const t = (str, x, y, { size = 9, bold = false, width = W, align = 'left', color = TEXT } = {}) => {
      doc.font(bold ? 'Helvetica-Bold' : 'body').fontSize(size).fillColor(color).text(String(str), x, y, { width, align })
      return doc.y
    }
    const rule = (y, color = '#d1d5db') => doc.moveTo(M, y).lineTo(M + W, y).strokeColor(color).stroke()

    // header
    try { doc.image(MARK, M, M, { fit: [34, 34] }) } catch { /* brand mark is decoration only */ }
    t('Dealkr', M + 40, M + 2, { size: 22, bold: true, width: 160, color: NAVY })
    t('dealkr.com', M + 41, M + 27, { size: 8, width: 160, color: GREY })
    t('INVOICE', M + 300, M, { size: 17, bold: true, width: W - 300, align: 'right', color: NAVY })
    t(`Order No: ${number}`, M + 250, M + 22, { width: W - 250, align: 'right' })
    t(`Order Date: ${day(order.created_at || order.createdAt)}`, M + 250, M + 34, { width: W - 250, align: 'right' })
    let y = M + 56
    rule(y, NAVY)
    y += 10
    if (order.status === 'CANCELLED' || order.status === 'REFUNDED') y = t(`ORDER ${order.status}`, M, y, { size: 12, bold: true, color: '#b91c1c' }) + 6

    // parties
    const col = W / 3
    const party = (title, x, lines) => {
      let py = t(title, x, y, { size: 7.5, bold: true, width: col - 10, color: GREY }) + 2
      lines.filter(Boolean).forEach(([line, bold]) => { py = t(line, x, py, { size: bold ? 9.5 : 8.5, bold, width: col - 10 }) + 1 })
      return py
    }
    const sold = []
    for (const s of sellers) sold.push([s.name, true], s.address && [s.address], s.gstin && [`GSTIN: ${s.gstin}`], s.number && [`Seller order: ${s.number}`])
    const bill = [[buyer, true], address && [address], phone && [`Phone: ${phone}`]]
    y = Math.max(party('SOLD BY', M, sold), party('BILL TO', M + col, bill), party('SHIP TO', M + col * 2, bill)) + 12

    // items
    const cols = [['#', 24, 'left'], ['Description', 289, 'left'], ['Qty', 40, 'right'], ['Unit price', 80, 'right'], ['Amount', 90, 'right']]
    const header = (yy) => {
      doc.rect(M, yy, W, 18).fill('#eef2fb')
      let x = M
      for (const [label, w, align] of cols) { t(label, x + 4, yy + 5, { size: 8, bold: true, width: w - 8, align, color: NAVY }); x += w }
      return yy + 22
    }
    y = header(y)
    items.forEach((item, i) => {
      const { label, qty, price, total } = resolveItemDisplay(item)
      const ids = extra.imeis?.[item.id] || []
      const description = ids.length ? `${label}\nIMEI/Serial: ${ids.join(', ')}` : label
      doc.font('body').fontSize(8.5)
      const h = doc.heightOfString(description, { width: cols[1][1] - 8 }) + 10
      if (y + h > 770) { doc.addPage(); y = header(M) }
      let x = M
      ;[i + 1, description, qty, money(price), money(total)].forEach((c, n) => { t(c, x + 4, y + 3, { size: 8.5, width: cols[n][1] - 8, align: cols[n][2] }); x += cols[n][1] })
      y += h
      rule(y, '#e5e7eb')
    })

    // totals
    if (y > 640) { doc.addPage(); y = M }
    y += 10
    const totals = resolveOrderTotals(order)
    const row = (label, value, strong) => {
      t(label, M + 310, y, { size: strong ? 11 : 9, bold: strong, width: 120 })
      t(money(value), M + 430, y, { size: strong ? 11 : 9, width: W - 430, align: 'right' })
      y += strong ? 18 : 14
    }
    row('Subtotal', totals.subtotal)
    if (totals.delivery) row('Delivery fee', totals.delivery)
    if (totals.handling) row('Handling fee', totals.handling)
    if (totals.tax) row('Tax (GST)', totals.tax)
    if (totals.discount) row('Discount', -totals.discount)
    rule(y, NAVY); y += 6
    row('Total', totals.total, true)
    y = t(`Amount in words: ${amountInWords(totals.total)}`, M, y + 4, { size: 9 }) + 8
    y = t(`Payment method: ${order.payment_method || order.paymentMethod || '-'}`, M, y, { size: 9 }) + 24

    // footer
    rule(y)
    t(`Thank you for shopping on Dealkr. This is a computer-generated invoice and needs no signature.`, M, y + 8, { size: 8, color: GREY, align: 'center' })
    doc.end()
  })
}
