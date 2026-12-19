/**
 * Shipping labels + invoice photo before pickup, real app over HTTP, real Postgres.
 *   SELL_TEST_DB=1 DB_* REDIS_* JWT_* ... npx vitest run tests/integration/order-labels.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jwt from 'jsonwebtoken'
import { CODE128_PATTERNS, code128Widths, renderLabelPdf } from '../../src/modules/order-labels/label-pdf.js'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)])
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)])
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(100, 32)])

describe('label PDF and Code 128 (no database)', () => {
  it('has well-formed Code 128 patterns', () => {
    expect(CODE128_PATTERNS).toHaveLength(107)
    CODE128_PATTERNS.slice(0, 106).forEach((p) => expect(p.split('').reduce((a, b) => a + Number(b), 0)).toBe(11))
    expect(CODE128_PATTERNS[106].split('').reduce((a, b) => a + Number(b), 0)).toBe(13)
    expect(new Set(CODE128_PATTERNS).size).toBe(107)
    // "A": start B (104) + 33 * 1 -> checksum (104 + 33) % 103 = 34
    expect(code128Widths('A').join('')).toBe(['211214', CODE128_PATTERNS[33], CODE128_PATTERNS[34], '2331112'].join(''))
  })
  it('renders a real PDF', async () => {
    const buf = await renderLabelPdf({ orderNumber: 'MK-1', barcode: 'MK-1-1', title: 'iPhone 13', imei: '3501', index: 1, total: 2, qty: 1,
      from: { name: 'Shop', address: ['1 St', 'Kolkata'] }, to: { name: 'Anu', address: ['5 Beach Rd', 'Kochi'], phone: '9744444412' } })
    expect(buf.subarray(0, 5).toString()).toBe('%PDF-')
    expect(buf.length).toBeGreaterThan(1000)
  })
})

const d = process.env.SELL_TEST_DB ? describe : describe.skip
d('labels gate the pickup (real database)', () => {
  let app, q, tmp
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const call = async (method, url, who, payload, headers = {}) => {
    const res = await app.inject({ method, url, headers: { ...(who ? { authorization: `Bearer ${who.token}` } : {}), ...headers }, payload })
    let body = null; try { body = res.json() } catch { /* a file */ }
    return { status: res.statusCode, body, data: body?.data, raw: res }
  }
  const mkUser = async (role, name) => {
    const { rows } = await q(`INSERT INTO users (phone, name, role, email) VALUES ($1,$2,$3,$4) RETURNING id, session_version`, [`9${rand()}`, name, role, `u${rand()}@x.test`])
    return { id: rows[0].id, token: jwt.sign({ id: rows[0].id, role, session_version: rows[0].session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const mkVendor = async (name) => {
    const n = rand()
    const v = await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, `lb-${n}`, `l${n}@x.test`, `7${n}`])
    const u = await mkUser('CUSTOMER', `${name} owner`)
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [v.rows[0].id, u.id])
    const shop = await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, is_active, commission_rate)
      VALUES ($1,$2,$3,'1 St','Kolkata','West Bengal','700001',22.57,88.36,$4,TRUE,10) RETURNING id`, [`${name} shop`, `lb-s-${n}`, `L${n.slice(0, 8)}`, v.rows[0].id])
    return { ...u, vendorId: v.rows[0].id, shopId: shop.rows[0].id }
  }
  const form = (file, mime, name = 'invoice') => {
    const boundary = 'b'.repeat(20)
    return { payload: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`), file, Buffer.from(`\r\n--${boundary}--\r\n`)]),
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } }
  }
  const sellerOrder = async (vendor, itemNames) => {
    const no = `LB${rand()}`
    const o = (await q(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, status, payment_method, payment_status, is_marketplace)
      VALUES ($1,$2,'[]',1000,1000,$3,'CONFIRMED','ONLINE','PAID',TRUE) RETURNING id`, [no, T.cust.id, JSON.stringify({ name: 'Anu Nair', phone: '9744444412', line1: '5 Beach Rd', city: 'Kochi', pincode: '682001' })])).rows[0]
    const so = (await q(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status, item_subtotal, invoice_file_path, invoice_file_name, invoice_mime_type)
      VALUES ($1,$2,$3,$4,'PACKED',1000,'invoices/x.pdf','x.pdf','application/pdf') RETURNING id`, [o.id, `${no}-1`, vendor.vendorId, vendor.shopId])).rows[0]
    for (const n of itemNames) await q(`INSERT INTO order_items (order_id, product_name, unit_price, quantity, subtotal, seller_order_id) VALUES ($1,$2,500,1,500,$3)`, [o.id, n, so.id])
    return so.id
  }
  const ship = (who, id) => call('POST', `/api/v1/seller-orders/${id}/ship`, who, { courierName: 'Own rider' })

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'labels-'))
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', PRIVATE_UPLOAD_DIR: path.join(tmp, 'private'), UPLOAD_DIR: path.join(tmp, 'public') })
    q = (await import('../../src/config/database.js')).query
    app = await (await import('../../src/app.js')).buildApp()
    await app.ready()
    T.cust = await mkUser('CUSTOMER', 'Buyer')
    T.a = await mkVendor('Label Seller')
    T.b = await mkVendor('Label Stranger')
  }, 90000)
  afterAll(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

  it('seller order: lists one label per item, pickup blocked until all are downloaded, then allowed', async () => {
    const id = await sellerOrder(T.a, ['Phone A', 'Phone B'])
    const L = `/api/v1/manage/order-labels/seller/${id}`
    expect((await call('GET', L, null)).status).toBe(401)
    expect((await call('GET', L, T.b)).status).toBe(404) // another vendor never sees it
    let r = await call('GET', L, T.a)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.data).toMatchObject({ total: 2, downloaded: 0, allDownloaded: false })
    expect(r.data.labels.map((l) => l.title)).toEqual(['Phone A', 'Phone B'])

    const blocked = await ship(T.a, id)
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('LABELS_REQUIRED')
    expect(blocked.body.message).toMatch(/Download all 2/)

    const [k1, k2] = r.data.labels.map((l) => l.key)
    expect((await call('GET', `${L}/${k1}/pdf`, T.b)).status).toBe(404)
    const pdf = await call('GET', `${L}/${k1}/pdf`, T.a)
    expect(pdf.status).toBe(200)
    expect(pdf.raw.headers['content-type']).toMatch(/application\/pdf/)
    expect(pdf.raw.rawPayload.subarray(0, 5).toString()).toBe('%PDF-')
    r = await call('GET', L, T.a)
    expect(r.data).toMatchObject({ downloaded: 1, allDownloaded: false })
    expect((await ship(T.a, id)).status).toBe(409) // one label still missing

    expect((await call('GET', `${L}/${k2}/pdf`, T.a)).status).toBe(200)
    expect((await call('GET', L, T.a)).data.allDownloaded).toBe(true)
    const ok = await ship(T.a, id)
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
  })

  it('b2b order: dispatch is blocked until the label is downloaded', async () => {
    const no = `LB${rand().slice(0, 8)}`
    const req = (await q(`INSERT INTO b2b_requirements (requirement_number, title, product_name, quantity_needed, response_deadline, buyer_vendor_id)
      VALUES ($1,'t','Phone',1, NOW() + INTERVAL '1 day', $2) RETURNING id`, [`R${no}`, T.b.vendorId])).rows[0]
    const quote = (await q(`INSERT INTO b2b_quotes (requirement_id, seller_vendor_id, quantity_offered, unit_price) VALUES ($1,$2,1,1000) RETURNING id`, [req.id, T.a.vendorId])).rows[0]
    const o = (await q(`INSERT INTO b2b_orders (order_number, requirement_id, quote_id, buyer_vendor_id, seller_vendor_id, quantity, unit_price, subtotal, status, payment_status, invoice_file_path, invoice_file_name, invoice_mime_type)
      VALUES ($1,$2,$3,$4,$5,1,1000,1000,'PAID','ESCROW_HELD','invoices/x.pdf','x.pdf','application/pdf') RETURNING id`, [`O${no}`, req.id, quote.id, T.b.vendorId, T.a.vendorId])).rows[0]
    const dispatch = () => call('POST', `/api/v1/vendor/b2b/orders/${o.id}/status`, T.a, { status: 'DISPATCHED', courierName: 'Own', awb: '1' })
    const L = `/api/v1/manage/order-labels/b2b/${o.id}`
    const r = await call('GET', L, T.a)
    expect(r.data).toMatchObject({ total: 1, downloaded: 0 })
    const blocked = await dispatch()
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('LABELS_REQUIRED')
    expect((await call('GET', `${L}/${r.data.labels[0].key}/pdf`, T.a)).status).toBe(200)
    const ok = await dispatch()
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
  })

  it('invoice: accepts a PDF or a photo, rejects other file types', async () => {
    const id = await sellerOrder(T.a, ['Phone C'])
    for (const [file, mime] of [[PNG, 'image/png'], [JPG, 'image/jpeg'], [PDF, 'application/pdf']]) {
      const f = form(file, mime)
      const r = await call('POST', `/api/v1/seller-orders/${id}/invoice`, T.a, f.payload, f.headers)
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300)
    }
    const stored = await call('GET', `/api/v1/seller-orders/${id}/invoice`, T.a)
    expect(stored.status).toBe(200)
    const bad = form(Buffer.from('MZ not an invoice at all'), 'application/octet-stream')
    const r = await call('POST', `/api/v1/seller-orders/${id}/invoice`, T.a, bad.payload, bad.headers)
    expect(r.status).toBe(415)
  })
})
