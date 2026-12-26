/**
 * Lead fee on vendor-to-vendor demand deals (migration 266): the seller pays before either side sees the other.
 *
 *   DEMAND_TEST_DB=1 DB_HOST=localhost DB_PORT=5434 DB_NAME=demand_scratch DB_USER=… DB_PASSWORD=… REDIS_PORT=6380 \
 *   npx vitest run tests/integration/demand-flow.integration.test.js
 * The target database must already be fully migrated.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import crypto from 'node:crypto'
import { usedPhoneFields } from './imei-helper.js'
import jwt from 'jsonwebtoken'

const d = process.env.DEMAND_TEST_DB ? describe : describe.skip

d('vendor demand flow (real database)', () => {
  let app, q, listings, defaultQc, fees
  const SECRET_NAME = `Zebra Mobiles ${Math.floor(Math.random() * 1e6)}`
  const BUYER_PHONE = `8${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`
  const deviceOffer = (listing, quantity, unitPrice) => {
    const unitNos = Array.from({ length: quantity }, (_, i) => i + 1)
    return { listingId: listing.id, quantity, unitNos, devicePrices: unitNos.map((unitNo) => ({ unitNo, unitPrice })) }
  }
  const R = { payments: new Map(), refunds: [] }
  const V = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const letters = () => Array.from({ length: 5 }, () => 'abcdefghij'[Math.floor(Math.random() * 10)]).join('')
  const brand = `Zor${letters()}`
  const model = `${brand} X13`
  const hdr = (v) => ({ authorization: `Bearer ${v.token}` })
  const call = async (v, method, url, payload) => {
    const res = await app.inject({ method, url: `/api/v1/vendor/b2b${url}`, headers: hdr(v), payload })
    return { status: res.statusCode, body: res.json() }
  }
  const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString()
  const balance = async (v) => Number((await q(`SELECT COALESCE(SUM(amount),0) b FROM settlement_ledger WHERE vendor_id=$1`, [v.id])).rows[0].b)
  const credit = (v, amount) => q(
    `INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, idempotency_key) VALUES ($1,'ADJUSTMENT',$2,$3,'test credit',$4)`,
    [v.id, amount, amount + 0, `t:${rand()}`])
  const mkVendor = async (name) => {
    const n = rand()
    const { rows } = await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, `d-${n}`, `d${n}@t.io`, `7${n}`])
    const u = (await q(`INSERT INTO users (phone, name, role) VALUES ($1,$2,'CUSTOMER') RETURNING id, session_version`, [`9${rand()}`, `${name} user`])).rows[0]
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [rows[0].id, u.id])
    await q(
      `INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, commission_rate, is_active)
       VALUES ($1,$2,$3,'12 MG Road','Delhi','Delhi','110001',28.6,77.2,$4,5,true)`, [`${name} Shop`, `ds-${n}`, `D${n.slice(0, 6)}`, rows[0].id])
    return { id: rows[0].id, userId: u.id, name, token: jwt.sign({ id: u.id, role: 'CUSTOMER', session_version: u.session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const mkListing = async (v, over = {}) => {
    const cat = (await q(`SELECT id FROM categories LIMIT 1`)).rows[0] ?? (await q(`INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id`, [`C${rand()}`, `c-${rand()}`])).rows[0]
    const stock = over.stock ?? 6
    const l = await listings.create({
      name: model, brand, categoryId: cat.id, condition: 'REFURBISHED', stock, ...(await usedPhoneFields(v.id, stock)), specifications: { storage: '128GB', product_type: 'mobile' },
      images: ['https://x.test/1.jpg', 'https://x.test/2.jpg', 'https://x.test/3.jpg'], sellB2c: false, sellB2b: true, wholesalePrice: 29500, moq: 2, ...over,
    }, { vendorId: v.id, actorId: v.userId })
    await q(`UPDATE shop_products SET approval_status='APPROVED', listing_status='ACTIVE' WHERE id=$1`, [l.id])
    await q(`UPDATE listing_units SET qc_photos='["https://x.test/front.jpg", "https://x.test/back.jpg"]' WHERE shop_product_id=$1`, [l.id])
    return l
  }

  beforeAll(async () => {
    Object.assign(process.env, { JWT_ACCESS_SECRET: 'x'.repeat(64), JWT_REFRESH_SECRET: 'y'.repeat(64), NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', RAZORPAY_KEY_ID: 'rzp_test_stub', RAZORPAY_KEY_SECRET: 'stub_secret_value', RAZORPAY_WEBHOOK_SECRET: 'whsec_stub_value' })
    q = (await import('../../src/config/database.js')).query
    defaultQc = (await import('../../src/modules/listing-units/units.service.js')).defaultQc
    listings = (await import('../../src/modules/listings/listings.service.js')).listingsService
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    await app.ready()
    const rz = (await import('../../src/config/razorpay.js')).razorpay
    rz.orders.create = async () => ({ id: `order_${rand()}` })
    rz.payments.fetch = async (id) => R.payments.get(id)
    rz.payments.fetchMultipleRefund = async () => ({ items: [] })
    rz.payments.refund = async (id, b) => { R.refunds.push({ id, amount: b.amount }); return { id: `rfnd_${rand()}` } }
    V.buyer = await mkVendor('Demand Buyer')
    V.sellerA = await mkVendor('Seller A (has stock)')
    V.sellerB = await mkVendor('Seller B (no stock)')
    V.sellerC = await mkVendor('Seller C (Pro only)')
    V.listingA = await mkListing(V.sellerA, { batteryHealth: 88 })
    V.listingC = await mkListing(V.sellerC, { name: `${model} Pro` })
    // The database may hold demand from earlier runs, so counts are asserted as changes from this baseline.
    fees = await import('../../src/modules/deal-fees/deal-fees.service.js')
    await q(`UPDATE vendors SET name = $2 WHERE id = $1`, [V.buyer.id, SECRET_NAME])
    await q(`UPDATE vendors SET phone = $2 WHERE id = $1`, [V.buyer.id, BUYER_PHONE])
    await fees.updateSettings(null, 'DEMAND', { enabled: true })
  }, 90000)
  afterAll(async () => { await fees?.updateSettings(null, 'DEMAND', { enabled: false }); await app?.close() })

  const post = (over = {}) => call(V.buyer, 'POST', '/requirements', {
    productName: `${model} 128GB`, brand, quantity: 50, targetPrice: 29000, targetPriceMax: 30000, minBatteryHealth: 85, displayPref: 'ORIGINAL',
    conditionPref: 'USED_OR_REFURBISHED', fulfilmentPref: 'ANY', deliveryCity: 'Delhi NCR', responseDeadline: inDays(2), isUrgent: true,
    description: 'Good working condition.', ...over,
  })


  const sellerViews = async (v) => Promise.all([
    '/requirements', '/requirements?scope=quoted', '/requirements?scope=matched', `/requirements/${V.req.id}`, `/requirements/${V.req.id}/match`,
    '/orders?role=selling', ...(v.order ? [`/orders/${v.order.id}`, `/orders/${v.order.id}/devices`] : []),
  ].map(async (url) => [url, (await call(v, 'GET', url)).body]))
  const noBuyer = async (v) => {
    for (const [url, body] of await sellerViews(v)) {
      const s = JSON.stringify(body)
      for (const secret of [SECRET_NAME, BUYER_PHONE, '98765 43210']) expect(s.includes(secret), `${url} leaks ${secret}`).toBe(false)
    }
  }
  const charge = async (order) => (await q('SELECT * FROM deal_charges WHERE deal_id = $1', [order.id])).rows[0]

  it('hides the buyer and any number typed into the request, before an offer is accepted', async () => {
    V.req = (await post({ description: 'Call me on 98765 43210' })).body.data
    const a = await call(V.sellerA, 'POST', `/requirements/${V.req.id}/quote`, { ...deviceOffer(V.listingA, 3, 28000), note: 'ring 91234 56789' })
    expect(a.status, JSON.stringify(a.body)).toBe(200); V.quoteA = a.body.data
    V.listingB = await mkListing(V.sellerB)
    const b = await call(V.sellerB, 'POST', `/requirements/${V.req.id}/quote`, deviceOffer(V.listingB, 2, 29000))
    expect(b.status, JSON.stringify(b.body)).toBe(200); V.quoteB = b.body.data
    await noBuyer(V.sellerA)
    expect(JSON.stringify((await call(V.buyer, 'GET', `/requirements/${V.req.id}`)).body)).not.toContain('91234 56789')
  })

  it('accepting two offers charges each seller separately and locks both directions', async () => {
    const res = await call(V.buyer, 'POST', `/requirements/${V.req.id}/award`, { selections: [{ quoteId: V.quoteA.id, quantity: 3 }, { quoteId: V.quoteB.id, quantity: 2 }] })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    V.sellerA.order = res.body.data.find((o) => o.seller_vendor_id === V.sellerA.id)
    V.sellerB.order = res.body.data.find((o) => o.seller_vendor_id === V.sellerB.id)
    for (const s of [V.sellerA, V.sellerB]) expect(await charge(s.order)).toMatchObject({ section: 'DEMAND', lead_status: 'DUE', vendor_id: s.id })
    expect((await charge(V.sellerA.order)).cancelled_at).toBeNull()
    await noBuyer(V.sellerA)
    const mine = (await call(V.buyer, 'GET', `/orders/${V.sellerA.order.id}`)).body.data
    expect(mine.locked).toBe(true)
    expect(mine.seller.phone).toBeUndefined()
    expect(mine.seller.address).toBeUndefined()
    expect(mine.leadFee).toBeNull()
    expect((await call(V.sellerA, 'GET', `/orders/${V.sellerA.order.id}`)).body.data.leadFee).toMatchObject({ fee: 99, locked: true })
  })

  it('blocks every step for both sides until paid, even after the fees page recalculates', async () => {
    await fees.vendorDues(V.sellerA.id)   // runs reconcile
    expect((await charge(V.sellerA.order)).cancelled_at).toBeNull()
    const id = V.sellerA.order.id
    for (const [who, path, body] of [
      [V.sellerA, 'status', { status: 'PACKED' }], [V.sellerA, `devices/1/pack`, {}], [V.sellerA, 'invoice', {}], [V.sellerA, 'upi', { upiId: 'a@upi' }],
      [V.sellerA, 'qc/decision', { decisions: [] }], [V.buyer, 'qc', { devices: [] }], [V.buyer, 'pay-direct', { method: 'CASH' }], [V.buyer, 'receive', {}],
    ]) {
      const r = await call(who, path === 'upi' ? 'PUT' : 'POST', `/orders/${id}/${path}`, body)
      expect([r.status, r.body.code], path).toEqual([409, 'LEAD_FEE_REQUIRED'])
    }
  })

  it('the buyer cannot pay before a seller confirms; its phone tells it the moment it can', async () => {
    for (const [path, body] of [[`/requirements/${V.req.id}/pay`, { method: 'WALLET' }], ['/pay/razorpay/order', { requirementIds: [V.req.id] }]]) {
      const r = await call(V.buyer, 'POST', path, body)
      expect([r.status, r.body.code], path).toEqual([409, 'SELLER_NOT_CONFIRMED'])
    }
    expect((await call(V.buyer, 'GET', '/demand/summary')).body.data.orders.to_pay).toBe(0)
  })

  it('unlocks only the seller who pays; the buyer pays just that order, even when the other seller confirms during Checkout', async () => {
    await q(`INSERT INTO wallets (user_id, balance) VALUES ($1,500) ON CONFLICT (user_id) DO UPDATE SET balance = 500`, [V.sellerA.userId])
    const pay = await import('../../src/modules/deal-fees/deal-fees.pay.js')
    await pay.payWallet(V.sellerA.id, V.sellerA.userId, { chargeIds: [(await charge(V.sellerA.order)).id], kind: 'LEAD' })
    const view = (await call(V.sellerA, 'GET', `/orders/${V.sellerA.order.id}`)).body.data
    expect(view.locked).toBe(false)
    expect(view.buyer).toMatchObject({ name: SECRET_NAME, phone: BUYER_PHONE })
    expect((await call(V.buyer, 'GET', `/orders/${V.sellerA.order.id}`)).body.data.seller.phone).toBeUndefined()   // only after paying
    await noBuyer(V.sellerB)   // the other seller still owes
    await vi.waitFor(async () => expect((await q(`SELECT data->>'kind' AS k FROM notifications WHERE user_id=$1 AND title='Seller confirmed. Pay now'`, [V.buyer.userId])).rows).toEqual([{ k: 'B2B_PAY_NOW' }]), { timeout: 5000 })

    const start = await call(V.buyer, 'POST', '/pay/razorpay/order', { requirementIds: [V.req.id], expectedAmount: 84000 })
    expect(start.status, JSON.stringify(start.body)).toBe(200)
    expect(start.body.data.amountRupees).toBe(84000)
    await q(`INSERT INTO wallets (user_id, balance) VALUES ($1,500) ON CONFLICT (user_id) DO UPDATE SET balance = 500`, [V.sellerB.userId])
    await pay.payWallet(V.sellerB.id, V.sellerB.userId, { chargeIds: [(await charge(V.sellerB.order)).id], kind: 'LEAD' })
    const paid = { id: `pay_${rand()}`, order_id: start.body.data.orderId, amount: 8400000, status: 'captured', method: 'upi' }
    R.payments.set(paid.id, paid)
    const ok = await call(V.buyer, 'POST', '/pay/razorpay/verify', { razorpayOrderId: paid.order_id, razorpayPaymentId: paid.id,
      razorpaySignature: crypto.createHmac('sha256', 'stub_secret_value').update(`${paid.order_id}|${paid.id}`).digest('hex') })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(R.refunds).toHaveLength(0)
    const st = async (o) => (await q('SELECT status FROM b2b_orders WHERE id=$1', [o.id])).rows[0].status
    expect([await st(V.sellerA.order), await st(V.sellerB.order)]).toEqual(['PAID', 'PENDING_PAYMENT'])

    const id = V.sellerA.order.id
    await q(`UPDATE b2b_orders SET status='DISPATCHED' WHERE id=$1`, [id])
    const qc = await call(V.buyer, 'POST', `/orders/${id}/qc`, { devices: [{ lineNo: 1, result: 'RETURN', note: 'Dead screen' }, { lineNo: 2, result: 'OK' }, { lineNo: 3, result: 'OK' }] })
    expect(qc.status, JSON.stringify(qc.body)).toBe(200)
    expect(R.refunds.map((x) => x.amount)).toEqual([2800000])                      // the returned phone, back to the card
    expect(await st(V.sellerA.order)).toBe('COMPLETED')
    expect(await charge(V.sellerA.order)).toMatchObject({ commission_status: 'DUE' })
    expect(Number((await charge(V.sellerA.order)).commission_amount)).toBe(2800)   // 5% of ₹56,000
  })

  it('a seller can cancel before the buyer has paid', async () => {
    const r = await call(V.sellerB, 'POST', `/orders/${V.sellerB.order.id}/cancel`, { reason: 'Cannot supply, call 98765 43210' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.data.refunded).toBe(0)
    expect((await charge(V.sellerB.order)).cancelled_at).not.toBeNull()
    expect(JSON.stringify((await call(V.buyer, 'GET', `/requirements/${V.req.id}`)).body)).not.toContain('98765 43210 ')
  })

  it('switched off, nothing is hidden or charged', async () => {
    await fees.updateSettings(null, 'DEMAND', { enabled: false })
    const r = (await post()).body.data
    V.fresh = await mkListing(V.sellerA)
    const q1 = (await call(V.sellerA, 'POST', `/requirements/${r.id}/quote`, deviceOffer(V.fresh, 2, 28000))).body.data
    const [o] = (await call(V.buyer, 'POST', `/requirements/${r.id}/award`, { selections: [{ quoteId: q1.id, quantity: 2 }] })).body.data
    expect(await charge(o)).toBeUndefined()
    expect((await call(V.sellerA, 'GET', `/orders/${o.id}`)).body.data.buyer).toEqual({ name: SECRET_NAME })   // the phone follows the payment
    await credit(V.buyer, 56000)
    expect((await call(V.buyer, 'POST', `/requirements/${r.id}/pay`, { method: 'WALLET' })).status).toBe(200)
    expect((await call(V.sellerA, 'GET', `/orders/${o.id}`)).body.data.buyer.phone).toBe(BUYER_PHONE)
  })
})
