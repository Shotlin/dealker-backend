/**
 * One printable 4x6 inch shipping label (PDF) with a Code 128 barcode, drawn with pdfkit alone.
 * @module modules/order-labels/label-pdf
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import PDFDocument from 'pdfkit'

const MARK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../assets/dealkr-mark.png')

// Code 128 bar/space widths for symbol values 0..106 (103/104/105 = start A/B/C, 106 = stop)
const PATTERNS = ('212222 222122 222221 121223 121322 131222 122213 122312 132212 221213 221312 231212 112232 122132 122231 113222 123122 123221 223211 221132 '
  + '221231 213212 223112 312131 311222 321122 321221 312212 322112 322211 212123 212321 232121 111323 131123 131321 112313 132113 132311 211313 '
  + '231113 231311 112133 112331 132131 113123 113321 133121 313121 211331 231131 213113 213311 213131 311123 311321 331121 312113 312311 332111 '
  + '314111 221411 431111 111224 111422 121124 121421 141122 141221 112214 112412 122114 122411 142112 142211 241211 221114 413111 241112 134111 '
  + '111242 121142 121241 114212 124112 124211 411212 421112 421211 212141 214121 412121 111143 111341 131141 114113 114311 411113 411311 113141 '
  + '114131 311141 411131 211412 211214 211232 2331112').split(' ')
export const CODE128_PATTERNS = PATTERNS

/** Bar widths (module units) for `text` in Code 128 set B, including start, checksum and stop. */
export function code128Widths(text) {
  const s = String(text).replace(/[^\x20-\x7e]/g, '?')
  let sum = 104
  const out = [PATTERNS[104]]
  for (let i = 0; i < s.length; i++) {
    const v = s.charCodeAt(i) - 32
    sum += v * (i + 1)
    out.push(PATTERNS[v])
  }
  out.push(PATTERNS[sum % 103], PATTERNS[106])
  return out.join('').split('').map(Number)
}

function drawBarcode(doc, text, x, y, width, height) {
  const widths = code128Widths(text)
  const total = widths.reduce((a, b) => a + b, 0)
  const unit = width / total
  let cx = x
  widths.forEach((w, i) => {
    if (i % 2 === 0) doc.rect(cx, y, w * unit, height).fill('#000')
    cx += w * unit
  })
}

const KINDS = { RETAIL: 'RETAIL ORDER', WHOLESALE: 'WHOLESALE ORDER', AUCTION: 'AUCTION SALE', B2B: 'B2B ORDER', REPAIR: 'REPAIR RETURN', REPAIR_PICKUP: 'REPAIR PICKUP' }
const clean = (v) => String(v ?? '').replace(/₹/g, 'Rs ').trim()
const upper = (v) => clean(v).toUpperCase()

/**
 * @param {{ orderNumber:string, barcode:string, title:string, imei?:string, index:number, total:number, kindLabel?:keyof KINDS,
 *   orderDate?:string|Date, from:{name:string, address:string[]}, to:{name:string, address:string[], phone?:string, pincode?:string, city?:string, state?:string},
 *   qty?:number, cod?:number }} l
 * @returns {Promise<Buffer>} one 4x6 inch label
 */
export function renderLabelPdf(l) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [288, 432], margin: 0, info: { Title: `Label ${l.barcode}`, Producer: 'Dealkr' } })
    const chunks = []
    doc.on('data', (c) => chunks.push(c))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)

    const L = 8, R = 280, W = R - L, P = 16, IW = R - 8 - P
    const rule = (y, w = 1) => doc.moveTo(L, y).lineTo(R, y).lineWidth(w).strokeColor('#000').stroke()
    const t = (str, x, y, o = {}) => {
      const { size = 9, bold = false, width = IW, height, align = 'left', color = '#000' } = o
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(size).fillColor(color)
        .text(str, x, y, { width, align, ...(height ? { height, ellipsis: true } : { lineBreak: false }) })
    }
    doc.rect(L, L, W, 416).lineWidth(1.8).strokeColor('#000').stroke()

    // ── brand + payment ──
    try { doc.image(MARK, P - 2, 14, { fit: [30, 30] }) } catch { /* brand mark is decoration only */ }
    t('Dealkr', P + 32, 16, { size: 19, bold: true, width: 90 })
    t('dealkr.com', P + 33, 36, { size: 7, width: 90 })
    const cod = Number(l.cod) > 0
    doc.rect(166, L, R - 166, 40).fill(cod ? '#000' : '#fff')
    doc.moveTo(166, L).lineTo(166, 48).lineWidth(1.5).strokeColor('#000').stroke()
    t(cod ? 'COLLECT CASH' : 'PREPAID', 168, cod ? 13 : 18, { size: cod ? 8.5 : 15, bold: true, width: R - 170, align: 'center', color: cod ? '#fff' : '#000' })
    t(cod ? `COD Rs ${Number(l.cod).toLocaleString('en-IN')}` : 'Do not collect cash', 168, cod ? 26 : 36, { size: cod ? 13 : 7, bold: cod, width: R - 170, align: 'center', color: cod ? '#fff' : '#000' })
    rule(48, 1.5)

    // ── order strip ──
    t(KINDS[l.kindLabel] || 'ORDER', P, 53, { size: 8.5, bold: true, width: 120 })
    const date = l.orderDate ? new Date(l.orderDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : ''
    t(date, 100, 53, { size: 8.5, width: 90, align: 'center' })
    t(`PACKAGE ${l.index} OF ${l.total}`, 170, 53, { size: 8.5, bold: true, width: R - 178, align: 'right' })
    rule(65)

    // ── routing: the big pincode ──
    const pin = clean(l.to.pincode) || (clean((l.to.address || []).join(' ')).match(/\b\d{6}\b/) || [''])[0]
    t('DELIVERY PIN', P, 69, { size: 7, bold: true, width: 100 })
    t(pin || '------', P, 78, { size: 28, bold: true, width: 130 })
    t(upper(l.to.city || ''), 150, 76, { size: 13, bold: true, width: R - 158, align: 'right' })
    t(upper(l.to.state || ''), 150, 93, { size: 9, width: R - 158, align: 'right' })
    rule(110, 1.5)

    // ── tracking barcode ──
    drawBarcode(doc, l.barcode, P + 6, 116, IW - 12, 46)
    t(l.barcode, P, 165, { size: 12, bold: true, align: 'center' })
    rule(181, 1.5)

    // ── deliver to ──
    t('DELIVER TO', P, 186, { size: 7.5, bold: true })
    t(clean(l.to.name) || '-', P, 196, { size: 13.5, bold: true })
    t((l.to.address || []).filter(Boolean).map(clean).join(', ') || '-', P, 213, { size: 9.5, height: 36 })
    t(l.to.phone ? `Phone: ${clean(l.to.phone)}` : '', P, 252, { size: 10, bold: true })
    rule(268)

    // ── sender ──
    t('FROM / RETURN ADDRESS', P, 272, { size: 7, bold: true })
    t(clean(l.from.name) || '-', P, 281, { size: 9.5, bold: true })
    t((l.from.address || []).filter(Boolean).map(clean).join(', '), P, 294, { size: 8, height: 20 })
    rule(318, 1.5)

    // ── contents ──
    t('ITEM', P, 322, { size: 7, bold: true, width: 190 })
    t('QTY', 240, 322, { size: 7, bold: true, width: 30, align: 'right' })
    t(clean(l.title) || '-', P, 332, { size: 9.5, bold: true, width: 215, height: 24 })
    t(String(l.qty || 1), 240, 332, { size: 13, bold: true, width: 30, align: 'right' })
    if (l.imei) {
      t(`IMEI / Serial: ${clean(l.imei)}`, P, 357, { size: 8.5, bold: true })
      drawBarcode(doc, clean(l.imei), P, 368, 160, 20)
    }
    rule(393)

    // ── footer ──
    t(`Order ${l.orderNumber}`, P, 397, { size: 8.5, bold: true, width: 140 })
    t('HANDLE WITH CARE', 150, 397, { size: 8.5, bold: true, width: R - 158, align: 'right' })
    t('Do not accept if the seal is broken. If undelivered, return to the sender.', P, 410, { size: 6.8, align: 'center' })
    doc.end()
  })
}
