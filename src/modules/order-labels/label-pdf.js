/**
 * One printable 4x6 inch shipping label (PDF) with a Code 128 barcode, drawn with pdfkit alone.
 * @module modules/order-labels/label-pdf
 */
import PDFDocument from 'pdfkit'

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

/**
 * @param {{ orderNumber:string, barcode:string, title:string, line?:string, imei?:string, index:number, total:number,
 *   from:{name:string, address:string[]}, to:{name:string, address:string[], phone?:string}, qty?:number, cod?:number }} l
 * @returns {Promise<Buffer>}
 */
export function renderLabelPdf(l) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: [288, 432], margin: 14, info: { Title: `Label ${l.barcode}`, Producer: 'Dealkr' } })
    const chunks = []
    doc.on('data', (c) => chunks.push(c))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
    const W = 260
    doc.rect(10, 10, 268, 412).lineWidth(1.5).stroke('#000')
    doc.font('Helvetica-Bold').fontSize(14).fillColor('#000').text('DEALKR', 20, 18, { width: 120 })
    doc.font('Helvetica-Bold').fontSize(11).text(`${l.index} of ${l.total}`, 150, 20, { width: 118, align: 'right' })
    doc.moveTo(10, 42).lineTo(278, 42).lineWidth(1).stroke('#000')
    doc.font('Helvetica-Bold').fontSize(8).text('SHIP TO', 20, 50)
    doc.font('Helvetica-Bold').fontSize(13).text(l.to.name || '-', 20, 62, { width: W - 10 })
    doc.font('Helvetica').fontSize(10).text((l.to.address || []).filter(Boolean).join('\n') || '-', 20, doc.y + 2, { width: W - 10 })
    if (l.to.phone) doc.font('Helvetica-Bold').fontSize(10).text(`Phone: ${l.to.phone}`, 20, doc.y + 3, { width: W - 10 })
    const mid = Math.max(doc.y + 8, 170)
    doc.moveTo(10, mid).lineTo(278, mid).stroke('#000')
    doc.font('Helvetica-Bold').fontSize(8).text('FROM', 20, mid + 6)
    doc.font('Helvetica-Bold').fontSize(10).text(l.from.name || '-', 20, mid + 17, { width: W - 10 })
    doc.font('Helvetica').fontSize(9).text((l.from.address || []).filter(Boolean).join('\n'), 20, doc.y + 1, { width: W - 10 })
    const mid2 = Math.max(doc.y + 8, 250)
    doc.moveTo(10, mid2).lineTo(278, mid2).stroke('#000')
    doc.font('Helvetica-Bold').fontSize(8).text('CONTENTS', 20, mid2 + 6)
    doc.font('Helvetica-Bold').fontSize(10).text(l.title || '-', 20, mid2 + 17, { width: W - 10, height: 26, ellipsis: true })
    const info = [l.qty ? `Qty ${l.qty}` : null, l.imei ? `IMEI/Serial ${l.imei}` : null, l.line || null, l.cod ? `COD Rs ${l.cod}` : null].filter(Boolean).join('  |  ')
    if (info) doc.font('Helvetica').fontSize(9).text(info, 20, doc.y + 2, { width: W - 10 })
    drawBarcode(doc, l.barcode, 30, 335, 228, 50)
    doc.font('Helvetica-Bold').fontSize(11).text(l.barcode, 20, 389, { width: W - 10, align: 'center' })
    doc.font('Helvetica').fontSize(8).text(`Order ${l.orderNumber}`, 20, 406, { width: W - 10, align: 'center' })
    doc.end()
  })
}
