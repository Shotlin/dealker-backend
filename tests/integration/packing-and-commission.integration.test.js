/**
 * Packing photos / videos and product-order commission — real Postgres + Redis, full HTTP stack.
 *   PACKING_TEST_DB=1 DB_HOST=… DB_NAME=… (fully migrated scratch DB) npx vitest run tests/integration/packing-and-commission.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeInvoice, recordImeis } from './imei-helper.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jwt from 'jsonwebtoken'

const d = process.env.PACKING_TEST_DB ? describe : describe.skip
const P = '/api/v1/packing-proofs'
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)])
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(5 * 1024 * 1024, 3)])

d('packing proof and product commission (real database)', () => {
  let app, q, tmp, rules, b2b
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')

  const call = async (method, url, who, payload, headers = {}) => {
    const res = await app.inject({ method, url, headers: { ...(who ? { authorization: `Bearer ${who.token}` } : {}), ...headers }, payload })
    let body = null; try { body = res.json() } catch { /* a file */ }
    return { status: res.statusCode, body, data: body?.data, raw: res }
  }
  const ok = async (...a) => { const r = await call(...a); expect(r.status, `${a[1]} ${JSON.stringify(r.body)}`).toBeLessThan(300); return r.data }

  const mkUser = async (role, name) => {
    const { rows } = await q(`INSERT INTO users (phone, name, role, email) VALUES ($1,$2,$3,$4) RETURNING id, session_version`, [`9${rand()}`, name, role, `u${rand()}@x.test`])
    return { id: rows[0].id, token: jwt.sign({ id: rows[0].id, role, session_version: rows[0].session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const mkVendor = async (name) => {
    const n = rand()
    const v = await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, `pk-${n}`, `p${n}@x.test`, `7${n}`])
    const u = await mkUser('CUSTOMER', `${name} owner`)
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [v.rows[0].id, u.id])
    const shop = await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, is_active, commission_rate)
      VALUES ($1,$2,$3,'1 St','Kolkata','West Bengal','700001',22.57,88.36,$4,TRUE,10) RETURNING id`, [`${name} shop`, `pk-s-${n}`, `P${n.slice(0, 8)}`, v.rows[0].id])
    return { ...u, vendorId: v.rows[0].id, shopId: shop.rows[0].id }
  }

  /** A paid / part-paid / COD order for ₹10,000 from `vendor`, ready to ship. */
  async function order(vendor, { plan = 'FULL_ONLINE', method = 'ONLINE', advance = 0, commission = 500 } = {}) {
    const no = `PK${rand()}`
    const paid = plan === 'PARTIAL' ? advance : method === 'COD' ? 0 : 10000
    const o = (await q(
      `INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, status, payment_method, payment_status, payment_plan, advance_amount, amount_paid, amount_due, is_marketplace)
       VALUES ($1,$2,'[]',10000,10000,'{"pincode":"700001"}','CONFIRMED',$3,$4,$5,$6,$7,$8,TRUE) RETURNING id`,
      [no, T.cust.id, method, plan === 'PARTIAL' ? 'PARTIALLY_PAID' : method === 'COD' ? 'PENDING' : 'PAID', plan, advance, paid, 10000 - paid])).rows[0]
    if (paid) await q(`INSERT INTO payments (order_id, user_id, amount, status, method) VALUES ($1,$2,$3,'PAID','razorpay')`, [o.id, T.cust.id, paid])
    const so = (await q(
      `INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status, item_subtotal, commission_rate, commission_amount, payable_to_seller, invoice_file_path, invoice_file_name, invoice_mime_type)
       VALUES ($1,$2,$3,$4,'PACKED',10000,$5,$6,$7,'invoices/x.pdf','x.pdf','application/pdf') RETURNING id`,
      [o.id, `${no}-1`, vendor.vendorId, vendor.shopId, commission / 100, commission, 10000 - commission])).rows[0]
    return { orderId: o.id, id: so.id, number: `${no}-1` }
  }

  /** The seller downloads every shipping label first - without that no pickup can be created. */
  const labels = async (who, kind, id) => {
    await recordImeis(kind, id)
    const l = await call('GET', `/api/v1/manage/order-labels/${kind}/${id}`, who)
    for (const x of l.data?.labels || []) await call('GET', `/api/v1/manage/order-labels/${kind}/${id}/${x.key}/pdf`, who)
  }
  const ship = async (who, so) => { await labels(who, 'seller', so.id); return call('POST', `/api/v1/seller-orders/${so.id}/ship`, who, { courierName: 'Own rider' }) }
  const deliver = async (so) => {
    const sh = (await q(`SELECT id FROM shipments WHERE seller_order_id = $1`, [so.id])).rows[0]
    await ok('POST', `/api/v1/admin/order-overview/shipments/${sh.id}/event`, T.admin, { status: 'DELIVERED' })
  }
  const credited = async (so) => Number((await q(`SELECT COALESCE(SUM(amount),0) s FROM settlement_ledger WHERE seller_order_id = $1`, [so.id])).rows[0].s)
  const due = async (ref) => (await q(`SELECT commission_amount, commission_status FROM deal_charges WHERE section = 'PRODUCT' AND deal_id = $1`, [ref])).rows[0]

  const upload = async (who, kind, orderId, buffer, uploadId = crypto.randomUUID()) => {
    const size = 4 * 1024 * 1024
    const total = Math.ceil(buffer.length / size)
    for (let i = 0; i < total; i++) {
      const boundary = 'x'.repeat(20)
      const head = `--${boundary}\r\nContent-Disposition: form-data; name="uploadId"\r\n\r\n${uploadId}\r\n--${boundary}\r\nContent-Disposition: form-data; name="index"\r\n\r\n${i}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="p"\r\nContent-Type: application/octet-stream\r\n\r\n`
      const r = await call('POST', `${P}/${kind}/${orderId}/chunk`, who, Buffer.concat([Buffer.from(head), buffer.subarray(i * size, (i + 1) * size), Buffer.from(`\r\n--${boundary}--\r\n`)]), { 'content-type': `multipart/form-data; boundary=${boundary}` })
      if (r.status !== 200) return r
    }
    return call('POST', `${P}/${kind}/${orderId}/complete`, who, { uploadId, total })
  }
  const required = (on) => ok('PUT', `${P}/settings`, T.admin, { required: on })

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'packing-'))
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', PRIVATE_UPLOAD_DIR: path.join(tmp, 'private'), UPLOAD_DIR: path.join(tmp, 'public') })
    q = (await import('../../src/config/database.js')).query
    app = await (await import('../../src/app.js')).buildApp()
    await app.ready()
    b2b = (await import('../../src/modules/b2b/b2b.service.js')).b2b
    rules = []
    await q(`UPDATE commission_rules SET is_active = FALSE`)
    T.admin = await mkUser('ADMIN', 'Admin')
    T.cust = await mkUser('CUSTOMER', 'Buyer')
    T.other = await mkUser('CUSTOMER', 'Stranger')
    T.seller = await mkVendor('Packing Seller')
    T.rival = await mkVendor('Packing Rival')
    T.trader = await mkVendor('Packing Trader')
    await required(false)
  }, 90000)

  afterAll(async () => {
    await required(false)
    for (const id of rules) await q(`DELETE FROM commission_rules WHERE id = $1`, [id])
    await app?.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('switch off: an order ships without any proof', async () => {
    const so = await order(T.seller)
    expect((await ship(T.seller, so)).status).toBe(200)
  })

  it('switch on: neither the vendor nor staff can ship without proof', async () => {
    await required(true)
    const so = await order(T.seller)
    const r = await ship(T.seller, so)
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('PACKING_PROOF_REQUIRED')
    const admin = await call('POST', `/api/v1/admin/order-overview/seller-orders/${so.id}/shipment`, T.admin, { courierName: 'X', provider: 'SELF' })
    expect(admin.body.code).toBe('PACKING_PROOF_REQUIRED')
    expect((await q(`SELECT status FROM seller_orders WHERE id = $1`, [so.id])).rows[0].status).toBe('PACKED')
  })

  it('files: seller uploads in pieces; only buyer, seller and staff can see them; shipping then works', async () => {
    const so = await order(T.seller)
    expect((await upload(T.rival, 'seller', so.id, PNG)).status).toBe(404)
    expect((await upload(T.cust, 'seller', so.id, PNG)).status).toBeGreaterThanOrEqual(403)
    expect((await upload(T.seller, 'seller', so.id, Buffer.from('%PDF-1.7 not allowed'))).status).toBe(415)

    const id = crypto.randomUUID()
    const video = await upload(T.seller, 'seller', so.id, MP4, id)
    expect(video.status, JSON.stringify(video.body)).toBe(200)
    expect(video.data).toMatchObject({ kind: 'VIDEO', size: MP4.length, mimeType: 'video/mp4' })
    // a retried "complete" returns the same file instead of adding a second one
    expect((await ok('POST', `${P}/seller/${so.id}/complete`, T.seller, { uploadId: id, total: 2 })).id).toBe(video.data.id)
    const photo = await upload(T.seller, 'seller', so.id, PNG)
    expect(photo.data.kind).toBe('PHOTO')

    const mine = await ok('GET', `${P}/seller/${so.id}`, T.seller)
    expect(mine).toMatchObject({ required: true, canUpload: true })
    expect(mine.files).toHaveLength(2)
    const buyer = await ok('GET', `${P}/order/${so.orderId}`, T.cust)
    expect(buyer.files.map((f) => f.kind).sort()).toEqual(['PHOTO', 'VIDEO'])
    expect((await ok('GET', `${P}/seller/${so.id}`, T.admin)).files).toHaveLength(2)
    for (const who of [T.other, T.rival]) {
      expect((await call('GET', `${P}/seller/${so.id}`, who)).status).toBe(404)
      expect((await call('GET', `${P}/order/${so.orderId}`, who)).status).toBe(404)
    }
    expect((await call('GET', `${P}/order/${so.orderId}`, null)).status).toBe(401)

    const url = `/api/v1${video.data.path}`
    const full = await call('GET', url, null)
    expect(full.status).toBe(200)
    expect(full.raw.rawPayload.equals(MP4)).toBe(true)
    const part = await call('GET', url, null, undefined, { range: 'bytes=4-11' })
    expect(part.status).toBe(206)
    expect(part.raw.rawPayload.toString()).toBe('ftypisom')
    expect((await call('GET', url.replace(/sig=.{6}/, 'sig=AAAAAA'), null)).status).toBe(403)
    expect((await call('GET', url.replace(/exp=\d+/, 'exp=1'), null)).status).toBe(403)

    expect((await ship(T.seller, so)).status).toBe(200)
    expect((await call('DELETE', `${P}/${photo.data.id}`, T.seller)).status).toBe(409)
    expect((await upload(T.seller, 'seller', so.id, PNG)).status).toBe(409)
    await required(false)
  })

  describe('commission on a ₹10,000 order at 5%', () => {
    it('part paid ₹2,000, seller collects the rest in cash: ₹1,500 reaches the wallet, nothing is owed', async () => {
      const so = await order(T.seller, { plan: 'PARTIAL', advance: 2000 })
      await ship(T.seller, so); await deliver(so)
      expect(await credited(so)).toBe(1500)
      expect(await due(so.id)).toBeUndefined()
      const { VendorSettlementsService } = await import('../../src/modules/vendor-settlements/vendor-settlements.service.js')
      await new VendorSettlementsService().postSellerOrderEntries(so.id)
      expect(await credited(so)).toBe(1500) // never twice
    })

    it('part paid with a Dealkr courier: Dealkr gets the balance, so the wallet gets ₹9,500', async () => {
      const so = await order(T.seller, { plan: 'PARTIAL', advance: 2000 })
      await ok('POST', `/api/v1/admin/order-overview/seller-orders/${so.id}/shipment`, T.admin, { courierName: 'Shiprocket', provider: 'SHIPROCKET', awb: `A${rand()}` })
      expect(Number((await q(`SELECT cod_amount FROM shipments WHERE seller_order_id = $1`, [so.id])).rows[0].cod_amount)).toBe(8000)
      await deliver(so)
      expect(await credited(so)).toBe(9500)
      expect(await due(so.id)).toBeUndefined()
    })

    it('fully paid online: ₹9,500', async () => {
      const so = await order(T.seller)
      await ship(T.seller, so); await deliver(so)
      expect(await credited(so)).toBe(9500)
    })

    it('advance smaller than the commission: wallet gets nothing and ₹400 is owed; a full refund clears it', async () => {
      const so = await order(T.seller, { plan: 'PARTIAL', advance: 100 })
      await ship(T.seller, so); await deliver(so)
      expect(await credited(so)).toBe(0)
      expect(await due(so.id)).toMatchObject({ commission_amount: '400.00', commission_status: 'DUE' })
      const fees = await ok('GET', '/api/v1/manage/deal-fees', T.seller)
      expect(fees.items.find((i) => i.dealId === so.id)).toMatchObject({ section: 'PRODUCT', commission: 400, commissionStatus: 'DUE' })

      const r = await ok('POST', '/api/v1/admin/refund-requests', T.admin, { orderId: so.orderId, scope: 'FULL_ORDER', reason: 'Returned' })
      await ok('POST', `/api/v1/admin/refund-requests/${r.id}/refund`, T.admin, { withoutReturn: 'Test: nothing to send back' })
      expect(await due(so.id)).toMatchObject({ commission_status: 'WAIVED' })
      expect(await credited(so)).toBe(-9900) // exactly the cash the seller still holds
    })

    it('cash on delivery by the seller: the whole commission is owed', async () => {
      const so = await order(T.seller, { method: 'COD' })
      await ship(T.seller, so); await deliver(so)
      expect(await credited(so)).toBe(0)
      expect(await due(so.id)).toMatchObject({ commission_amount: '500.00' })
    })

    it('refunded before delivery: nothing is debited and nothing is credited later', async () => {
      const so = await order(T.seller)
      const r = await ok('POST', '/api/v1/admin/refund-requests', T.admin, { orderId: so.orderId, scope: 'FULL_ORDER', reason: 'Changed mind' })
      await ok('POST', `/api/v1/admin/refund-requests/${r.id}/refund`, T.admin, { withoutReturn: 'Test: nothing to send back' })
      const { VendorSettlementsService } = await import('../../src/modules/vendor-settlements/vendor-settlements.service.js')
      await new VendorSettlementsService().postSellerOrderEntries(so.id)
      expect(await credited(so)).toBe(0)
      expect((await q(`SELECT 1 FROM settlement_ledger WHERE seller_order_id = $1`, [so.id])).rows).toHaveLength(0)
    })
  })

  describe('rates', () => {
    it('with no rules the shop rate still applies; default, category and vendor overrides then take over', async () => {
      const { CommissionService } = await import('../../src/modules/commission/commission.service.js')
      const { commissionFor } = await import('../../src/modules/b2b/b2b.service.js')
      const cat = (await q(`INSERT INTO categories (name, slug) VALUES ($1,$1) RETURNING id`, [`pk-${rand()}`])).rows[0].id
      const rate = async (categoryId = null) => (await new CommissionService().preview({ vendorId: T.trader.vendorId, items: [{ categoryId, lineTotal: 1000 }] })).commission
      expect(await commissionFor(T.trader.vendorId)).toBe(10) // app default for wholesale
      const add = async (body) => { const r = await ok('POST', '/api/v1/admin/commission/rules', T.admin, { channel: 'ALL', commissionPct: 0, platformChargeFlat: 0, platformChargePct: 0, taxPct: 0, ...body }); rules.push(r.id) }
      await add({ scope: 'GLOBAL', commissionPct: 3 })
      expect(await rate()).toBe(30)
      expect(await commissionFor(T.trader.vendorId)).toBe(3)
      await q(`UPDATE vendors SET b2b_commission_percent = 8 WHERE id = $1`, [T.trader.vendorId])
      expect(await commissionFor(T.trader.vendorId)).toBe(8) // the vendor's own wholesale rate beats the default
      await add({ scope: 'VENDOR', vendorId: T.trader.vendorId, commissionPct: 4 })
      await add({ scope: 'CATEGORY', categoryId: cat, commissionPct: 7 })
      expect(await rate()).toBe(40)
      expect(await rate(cat)).toBe(70)
      expect(await commissionFor(T.trader.vendorId)).toBe(4)
      expect(await commissionFor(T.trader.vendorId, { query: q }, { categoryId: cat })).toBe(7)
      for (const id of rules.splice(0)) await q(`DELETE FROM commission_rules WHERE id = $1`, [id])
      await q(`UPDATE vendors SET b2b_commission_percent = NULL WHERE id = $1`, [T.trader.vendorId])
    })
  })

  describe('wholesale orders (vendor buys from vendor)', () => {
    async function wholesale(advance) {
      const { listingsService } = await import('../../src/modules/listings/listings.service.js')
      const cat = (await q(`INSERT INTO categories (name, slug) VALUES ($1,$1) RETURNING id`, [`pk-${rand()}`])).rows[0].id
      const l = await listingsService.create({
        name: `PK phone ${rand()}`, brand: 'PK', categoryId: cat, condition: 'NEW', stock: 5, invoiceId: await makeInvoice(T.seller.vendorId), specifications: {},
        images: ['https://x.test/1.jpg', 'https://x.test/2.jpg', 'https://x.test/3.jpg'], sellB2c: false, sellB2b: true, wholesalePrice: 10000, moq: 1,
        partialPaymentEnabled: true, partialType: 'FLAT', partialValue: advance,
      }, { vendorId: T.seller.vendorId, actorId: T.seller.id })
      await q(`UPDATE shop_products SET approval_status='APPROVED', listing_status='ACTIVE' WHERE id=$1`, [l.id])
      await q(`INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, idempotency_key) VALUES ($1,'ADJUSTMENT',50000,50000,$2)`, [T.trader.vendorId, `pk-fund-${rand()}`])
      const actor = { vendorId: T.trader.vendorId, userId: T.trader.id }
      const bought = await b2b.wholesaleBuy(l.id, 1, actor)
      const requirementId = bought.requirement_id || bought.requirementId || bought.id
      await b2b.pay(requirementId, { method: 'WALLET', partial: true }, actor)
      const o = (await q(`SELECT * FROM b2b_orders WHERE requirement_id = $1`, [requirementId])).rows[0]
      await q(`UPDATE b2b_orders SET invoice_file_path = 'invoices/x.pdf' WHERE id = $1`, [o.id])
      return { o, actor }
    }
    const dispatch = async (o) => { await labels(T.seller, 'b2b', o.id); return call('POST', `/api/v1/vendor/b2b/orders/${o.id}/status`, T.seller, { status: 'DISPATCHED', courierName: 'Own', awb: '1' }) }
    const sellerGot = async (o) => Number((await q(`SELECT COALESCE(SUM(amount),0) s FROM settlement_ledger WHERE vendor_id = $1 AND idempotency_key IN ($2,$3)`, [T.seller.vendorId, `b2b:${o.id}:GROSS`, `b2b:${o.id}:COMM`])).rows[0].s)

    it('needs proof to dispatch, the buyer sees it, and the whole commission comes out of the advance', async () => {
      await required(true)
      const { o, actor } = await wholesale(2000)
      const listing = (await q(`SELECT q.listing_id FROM b2b_orders o JOIN b2b_quotes q ON q.id = o.quote_id WHERE o.id = $1`, [o.id])).rows[0].listing_id
      expect((await call('GET', `/api/v1/admin/listings/${listing}/units`, T.admin)).status).toBe(200) // staff can read device videos
      expect((await call('GET', `/api/v1/admin/listings/${listing}/units`, T.seller)).status).toBe(403)
      expect(Number(o.commission_amount)).toBe(1000) // 10% of the whole order
      const refused = await dispatch(o)
      expect(refused.body.code, JSON.stringify(refused.body)).toBe('PACKING_PROOF_REQUIRED')
      expect((await upload(T.seller, 'b2b', o.id, PNG)).status).toBe(200)
      expect((await ok('GET', `${P}/b2b/${o.id}`, T.trader)).files).toHaveLength(1)
      expect((await call('GET', `${P}/b2b/${o.id}`, T.rival)).status).toBe(404)
      expect((await dispatch(o)).status).toBe(200)
      await b2b.receive(o.id, { balancePaid: true }, actor)
      expect(await sellerGot(o)).toBe(1000) // 2,000 held − 1,000 commission; 8,000 was paid to the seller directly
      expect(await due(o.id)).toBeUndefined()
      await required(false)
    })

    it('advance smaller than the commission leaves the rest as a due', async () => {
      const { o, actor } = await wholesale(400)
      expect((await dispatch(o)).status).toBe(200)
      await b2b.receive(o.id, { balancePaid: true }, actor)
      expect(await sellerGot(o)).toBe(0)
      expect(await due(o.id)).toMatchObject({ commission_amount: '600.00', commission_status: 'DUE' })
    })
  })
})
