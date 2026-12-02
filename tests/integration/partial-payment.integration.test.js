/**
 * Per-product partial payment — REAL Postgres + Redis, full HTTP stack.
 *   SELL_TEST_DB=1 DB_HOST=localhost DB_PORT=5499 DB_NAME=partial_t DB_USER=scratch DB_PASSWORD=scratchpw REDIS_PORT=6399 \
 *   npx vitest run tests/integration/partial-payment.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const d = process.env.SELL_TEST_DB ? describe : describe.skip

d('partial payment (real database)', () => {
  let app, q, pool
  const F = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const call = async (method, url, token, payload) => {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload })
    let body = null; try { body = res.json() } catch { /* not json */ }
    return { status: res.statusCode, body, data: body?.data }
  }
  const login = async (phone) => {
    await call('POST', '/auth/send-otp', null, { phone })
    const r = await call('POST', '/auth/verify-otp', null, { phone, otp: '123456' })
    if (!r.data) throw new Error('login failed ' + JSON.stringify(r.body))
    return r.data.accessToken
  }
  const fill = async (qty = 1) => { await call('DELETE', '/cart', F.tCustomer); return call('POST', '/cart/items', F.tCustomer, { productId: F.product, quantity: qty }) }
  const bill = async () => (await call('GET', '/cart/summary', F.tCustomer))

  beforeAll(async () => {
    Object.assign(process.env, {
      JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET || 'x'.repeat(64), JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || 'y'.repeat(64),
      COOKIE_SECRET: process.env.COOKIE_SECRET || 'c'.repeat(40), SETTINGS_ENCRYPTION_KEY: process.env.SETTINGS_ENCRYPTION_KEY || 'd'.repeat(64),
      NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', ALLOW_DEMO_OTP: 'true',
    })
    const phones = { customer: `9${rand()}`, other: `8${rand()}`, vendor: `7${rand()}`, vendor2: `6${rand()}` }
    process.env.DEMO_OTP_PHONES = Object.values(phones).join(',')
    const db = await import('../../src/config/database.js')
    q = db.query; pool = db.pool
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp(); await app.ready()

    const mkUser = async (phone, name) => (await q(`INSERT INTO users (phone, name, is_active) VALUES ($1,$2,true) RETURNING id`, [phone, name])).rows[0].id
    F.user = await mkUser(phones.customer, 'Exchange Buyer'); F.otherUser = await mkUser(phones.other, 'Other Buyer')
    F.vendorUser = await mkUser(phones.vendor, 'Vendor One'); const v2u = await mkUser(phones.vendor2, 'Vendor Two')
    const mkVendor = async (name) => (await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, `oe-${rand()}`, `${rand()}@test.invalid`, `75${rand()}`])).rows[0].id
    F.vendor = await mkVendor('OE Vendor'); F.vendor2 = await mkVendor('OE Vendor Two')
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER'), ($3,$4,'VENDOR_OWNER')`, [F.vendor, F.vendorUser, F.vendor2, v2u])
    F.shop = (await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, commission_rate, is_active)
      VALUES ('OE shop',$1,$2,'1 St','Kolkata','West Bengal','700001',22.57,88.36,$3,5,true) RETURNING id`, [`oe-${rand()}`, `O${rand().slice(0, 6)}`, F.vendor])).rows[0].id
    F.category = (await q(`INSERT INTO categories (name, slug, exchange_enabled) VALUES ('OE phones',$1,TRUE) RETURNING id`, [`oe-${rand()}`])).rows[0].id
    F.product = (await q(`INSERT INTO products (name, slug, price, category_id, exchange_enabled, owner_type, owner_vendor_id) VALUES ('OE Headphone',$1,1000,$2,TRUE,'VENDOR',$3) RETURNING id`, [`oe-${rand()}`, F.category, F.vendor])).rows[0].id
    await q(`INSERT INTO shop_products (shop_id, product_id, price, stock_quantity) VALUES ($1,$2,1000,50)`, [F.shop, F.product])
    F.sp = (await q(`SELECT id FROM shop_products WHERE shop_id = $1 AND product_id = $2`, [F.shop, F.product])).rows[0].id
    for (const u of [F.user, F.otherUser]) {
      await q(`INSERT INTO user_shop_allocations (user_id, shop_id, distance_km, matched_pincode, is_primary) VALUES ($1,$2,1,'700001',true)`, [u, F.shop])
    }
    F.address = (await q(`INSERT INTO addresses (user_id,label,address_line1,city,state,pincode,lat,lng,is_default) VALUES ($1,'Home','12 Park St','Kolkata','West Bengal','700001',22.57,88.36,true) RETURNING id`, [F.user])).rows[0].id
    F.tCustomer = await login(phones.customer); F.tOther = await login(phones.other)
    F.tVendor = await login(phones.vendor); F.tVendor2 = await login(phones.vendor2)
  })
  afterAll(async () => { await app?.close(); await pool.end() })

  it('migration defaults: partial off', async () => {
    const r = (await q('SELECT partial_payment_enabled, partial_type, partial_value FROM shop_products WHERE id = $1', [F.sp])).rows[0]
    expect(r).toMatchObject({ partial_payment_enabled: false, partial_type: 'PERCENT' })
    await fill(1)
    expect((await bill()).data?.partialPayment?.available).toBe(false)
  })

  it('vendor sets 10% -> bill offers pay-now 100 of the 1000 item (fees stay on delivery)', async () => {
    const r = await call('PATCH', `/vendor/listings/${F.sp}`, F.tVendor, { partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 10 })
    expect(r.status).toBe(200)
    expect(r.data).toMatchObject({ partial_payment_enabled: true, partial_type: 'PERCENT', partial_value: '10.00' })
    await fill(1)
    const b = (await bill()).data
    expect(b.partialPayment.available).toBe(true)
    expect(b.partialPayment.payNow).toBe(100)
    expect(b.partialPayment.payOnDelivery).toBeCloseTo(b.totalPayable - 100, 2)
  })

  it('flat Rs 100 is per unit', async () => {
    await call('PATCH', `/vendor/listings/${F.sp}`, F.tVendor, { partialType: 'FLAT', partialValue: 100 })
    await fill(3)
    expect((await bill()).data.partialPayment.payNow).toBe(300)
  })

  it('rejects bad values', async () => {
    expect((await call('PATCH', `/vendor/listings/${F.sp}`, F.tVendor, { partialType: 'PERCENT', partialValue: 150 })).status).toBeGreaterThanOrEqual(400)
    expect((await call('PATCH', `/vendor/listings/${F.sp}`, F.tVendor, { partialPaymentEnabled: true, partialType: 'FLAT', partialValue: 0 })).status).toBeGreaterThanOrEqual(400)
    expect((await call('PATCH', `/vendor/listings/${F.sp}`, F.tVendor, { partialType: 'FLAT', partialValue: 1000 })).status).toBeGreaterThanOrEqual(400)
  })

  it('placing a PARTIAL order stores the server-computed advance and ignores the client amount', async () => {
    await call('PATCH', `/vendor/listings/${F.sp}`, F.tVendor, { partialType: 'PERCENT', partialValue: 10 })
    await fill(1)
    const o = await call('POST', '/orders', F.tCustomer, { addressId: F.address, paymentMethod: 'PARTIAL', advanceAmount: 1, clientOrderRef: crypto.randomUUID() })
    expect(o.status).toBeLessThan(300)
    const row = (await q(`SELECT payment_plan, advance_amount, amount_due, amount_paid, total_amount FROM orders WHERE client_order_ref = $1 OR id = $2 LIMIT 1`, [o.body?.data?.order?.clientOrderRef ?? '', o.body?.data?.order?.id ?? '00000000-0000-0000-0000-000000000000'])).rows[0]
    expect(row.payment_plan).toBe('PARTIAL')
    expect(Number(row.advance_amount)).toBe(100)
  })

  it('PARTIAL is refused when no product in the cart has a rule', async () => {
    await call('PATCH', `/vendor/listings/${F.sp}`, F.tVendor, { partialPaymentEnabled: false })
    await fill(1)
    const o = await call('POST', '/orders', F.tCustomer, { addressId: F.address, paymentMethod: 'PARTIAL', clientOrderRef: crypto.randomUUID() })
    expect(o.body.code).toBe('PARTIAL_ADVANCE_INVALID')
  })

  it('admin lock stops the vendor from changing it', async () => {
    await q('UPDATE shop_products SET partial_admin_locked = TRUE WHERE id = $1', [F.sp])
    const r = await call('PATCH', `/vendor/listings/${F.sp}`, F.tVendor, { partialPaymentEnabled: true, partialValue: 20 })
    expect(r.status).toBe(403)
    expect(r.body.code).toBe('PARTIAL_LOCKED')
  })

  it('vendor turns COD off: bill hides COD, COD and PARTIAL orders are refused, online still works', async () => {
    await q('UPDATE shop_products SET partial_admin_locked = FALSE, partial_payment_enabled = TRUE, partial_type = $2, partial_value = 10 WHERE id = $1', [F.sp, 'PERCENT'])
    const r = await call('PATCH', `/vendor/listings/${F.sp}`, F.tVendor, { codEligible: false })
    expect(r.status).toBe(200)
    await fill(1)
    const b = (await bill()).data
    expect(b.paymentMethods.cod.available).toBe(false)
    expect(b.paymentMethods.cod.reason).toMatch(/seller/)
    expect(b.partialPayment.available).toBe(false)
    const cod = await call('POST', '/orders', F.tCustomer, { addressId: F.address, paymentMethod: 'COD', clientOrderRef: crypto.randomUUID() })
    expect(cod.body.code).toBe('COD_NOT_OFFERED')
    const part = await call('POST', '/orders', F.tCustomer, { addressId: F.address, paymentMethod: 'PARTIAL', clientOrderRef: crypto.randomUUID() })
    expect(part.body.code).toBe('COD_NOT_OFFERED')
    const online = await call('POST', '/orders', F.tCustomer, { addressId: F.address, paymentMethod: 'ONLINE', clientOrderRef: crypto.randomUUID() })
    expect(online.status).toBeLessThan(300)
  })
})
