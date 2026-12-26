/**
 * Delhivery's live price as the customer's delivery charge — REAL Postgres + Redis, whole HTTP stack, fake Delhivery.
 *
 *   PRICING_TEST_DB=1 DB_HOST=localhost DB_PORT=5598 DB_NAME=pricing DB_USER=scratch DB_PASSWORD=x REDIS_PORT=6412 \
 *   npx vitest run tests/integration/delivery-pricing.integration.test.js
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const d = process.env.PRICING_TEST_DB ? describe : describe.skip

d('delivery pricing (real database, full HTTP stack)', () => {
  let app, q, pool, courier, pricing
  const F = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const rate = vi.fn()
  const call = async (method, url, token, payload) => {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload })
    let body = null; try { body = res.json() } catch { /* not json */ }
    return { status: res.statusCode, body, data: body?.data }
  }
  const setMode = (mode, backupPrice = 90, flow = 'RETAIL') => pricing.savePricing(flow, { mode, backupPrice })
  const summary = async (extra = '') => (await call('GET', `/cart/summary?addressId=${F.address}${extra}`, F.token)).data
  const order = (extra = {}) => call('POST', '/orders', F.token, { addressId: F.address, paymentMethod: 'COD', clientOrderRef: crypto.randomUUID(), ...extra })
  const fill = async (...products) => {
    await call('DELETE', '/cart', F.token)
    for (const [productId, quantity] of products) expect((await call('POST', '/cart/items', F.token, { productId, quantity })).status).toBeLessThan(300)
  }

  beforeAll(async () => {
    const phone = `9${rand()}`
    Object.assign(process.env, { JWT_ACCESS_SECRET: 'x'.repeat(64), JWT_REFRESH_SECRET: 'y'.repeat(64), COOKIE_SECRET: 'c'.repeat(40), SETTINGS_ENCRYPTION_KEY: 'd'.repeat(64),
      NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', ALLOW_DEMO_OTP: 'true', DEMO_OTP_PHONES: phone })
    const db = await import('../../src/config/database.js'); q = db.query; pool = db.pool
    courier = await import('../../src/modules/courier-bookings/courier-bookings.service.js')
    pricing = await import('../../src/modules/courier-bookings/delivery-pricing.service.js')
    courier.__setAdapterFactory(async () => ({ adapter: { rate }, settings: { mode: 'PRODUCTION', enabled: true, api_key: 'k' } }))
    app = await (await import('../../src/app.js')).buildApp(); await app.ready()
    const one = async (sql, p) => (await q(sql, p)).rows[0]
    F.user = (await one(`INSERT INTO users (phone, name, is_active) VALUES ($1,'Buyer',true) RETURNING id`, [phone])).id
    const cat = (await one(`INSERT INTO categories (name, slug) VALUES ('DP',$1) RETURNING id`, [`dp-${rand()}`])).id
    const mk = async (tag, pin, grams) => {
      const v = (await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [`DP ${tag}`, `dp-${rand()}`, `${rand()}@test.invalid`, `75${rand()}`])).id
      const s = (await one(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, commission_rate, is_active)
        VALUES ($1,$2,$3,'1 St','Delhi','Delhi',$4,28.7,77.1,$5,5,true) RETURNING id`, [`DP ${tag}`, `dp-${rand()}`, `P${rand().slice(0, 6)}`, pin, v])).id
      const p = (await one(`INSERT INTO products (name, slug, price, category_id, owner_type, owner_vendor_id) VALUES ($1,$2,1000,$3,'VENDOR',$4) RETURNING id`, [`DP ${tag}`, `dp-${rand()}`, cat, v])).id
      await q(`INSERT INTO shop_products (shop_id, product_id, price, stock_quantity, weight_grams) VALUES ($1,$2,1000,50,$3)`, [s, p, grams])
      await q(`INSERT INTO user_shop_allocations (user_id, shop_id, distance_km, matched_pincode, is_primary) VALUES ($1,$2,1,'700001',$3)`, [F.user, s, tag === 'A'])
      return { s, p }
    }
    F.a = await mk('A', '110085', 300); F.b = await mk('B', '560001', null)
    F.address = (await one(`INSERT INTO addresses (user_id,label,address_line1,city,state,pincode,lat,lng,is_default) VALUES ($1,'Home','12 Park St','Kolkata','West Bengal','700001',22.57,88.36,true) RETURNING id`, [F.user])).id
    // a chosen address with no map pin: its own pincode must still be the one that is priced
    F.noPin = (await one(`INSERT INTO addresses (user_id,label,address_line1,city,state,pincode,is_default) VALUES ($1,'Office','1 Rd','Agartala','Tripura','799001',false) RETURNING id`, [F.user]).catch(() => null))?.id
    await q(`UPDATE fee_settings SET delivery_fee_enabled = TRUE, min_delivery_fee = 199, base_distance_km = 1.5, per_km_fee = 8, max_delivery_distance_km = 10, free_delivery_enabled = FALSE WHERE scope = 'GLOBAL'`)
    await call('POST', '/auth/send-otp', null, { phone })
    F.token = (await call('POST', '/auth/verify-otp', null, { phone, otp: '123456' })).data.accessToken
  }, 60_000)   // loading the whole app is slow on a busy computer
  beforeEach(async () => {
    courier.__clearRates(); rate.mockReset()
    rate.mockImplementation(async ({ shopPin, customerPin }) => (customerPin === '799001' ? 103.99 : shopPin === '110085' ? 70.96 : 82.5))
    await setMode('OWN'); await setMode('OWN', 90, 'WHOLESALE')
  })
  afterAll(async () => { courier?.__setAdapterFactory(null); await app?.close(); await pool?.end() })

  it('own price: exactly the old formula, and Delhivery is never asked', async () => {
    await fill([F.a.p, 1])
    const s = await summary()
    expect(s.deliveryFee.amount).toBe(199 + 9 * 8)
    expect(s.fees.find((f) => f.code === 'DELIVERY_FEE').metadata.priceSource).toBeUndefined()
    expect(rate).not.toHaveBeenCalled()
  })

  it('Delhivery price: the cart shows it, with the real weight, and the order charges the same amount', async () => {
    await setMode('COURIER'); await fill([F.a.p, 2])
    const s = await summary()
    expect(s.deliveryFee.amount).toBe(71)
    expect(rate.mock.calls[0][0]).toMatchObject({ shopPin: '110085', customerPin: '700001', weightGrams: 600, reverse: false, cod: 0 })
    expect(s.fees.find((f) => f.code === 'DELIVERY_FEE')).toMatchObject({ amount: 71, description: 'Courier charge to 700001', metadata: { priceSource: 'DELHIVERY' } })
    const o = await order({ expectedTotal: s.totalPayable })
    expect(o.status).toBe(201)
    const { rows: [row] } = await q('SELECT delivery_fee, total_payable FROM orders WHERE id = $1', [o.data.order.id])
    expect(Number(row.delivery_fee)).toBe(71)
    expect(Number(row.total_payable)).toBe(s.totalPayable)
    expect(rate).toHaveBeenCalledTimes(1)
  })

  it('two shops: each parcel has its own price; a product without a weight counts as 500 g', async () => {
    await setMode('COURIER'); await fill([F.a.p, 1], [F.b.p, 1])
    const s = await summary()
    expect(s.deliveryFee.amount).toBe(71 + 83)
    expect(rate.mock.calls.map(([c]) => [c.shopPin, c.weightGrams]).sort()).toEqual([['110085', 300], ['560001', 500]])
  })

  it('the chosen address decides the pincode even without a map pin', async () => {
    if (!F.noPin) return
    await setMode('COURIER'); await fill([F.a.p, 1])
    expect((await call('GET', `/cart/summary?addressId=${F.noPin}`, F.token)).data.deliveryFee.amount).toBe(104)
  })

  it('free delivery still wins over the Delhivery price', async () => {
    await setMode('COURIER'); await fill([F.a.p, 1])
    await q(`UPDATE fee_settings SET free_delivery_enabled = TRUE, free_delivery_above = 500 WHERE scope = 'GLOBAL'`)
    try { expect((await summary()).deliveryFee).toMatchObject({ amount: 0, isFree: true, originalAmount: 71 }) }
    finally { await q(`UPDATE fee_settings SET free_delivery_enabled = FALSE, free_delivery_above = NULL WHERE scope = 'GLOBAL'`) }
  })

  it('Delhivery down: backup price when nothing is known, the last known price otherwise', async () => {
    await setMode('COURIER', 88); await fill([F.a.p, 1])
    rate.mockRejectedValue(new Error('down'))
    const s = await summary()
    expect(s.deliveryFee.amount).toBe(88)
    expect(s.fees.find((f) => f.code === 'DELIVERY_FEE').metadata.priceSource).toBe('BACKUP')

    courier.__clearRates(); rate.mockReset(); rate.mockResolvedValue(70.96)
    const before = await summary()
    const real = Date.now
    rate.mockRejectedValue(new Error('down'))
    try {
      Date.now = () => real() + 7 * 3600_000   // the kept price is no longer fresh
      const got = await courier.lookupRate({ leg: 'FORWARD', shopPin: '110085', customerPin: '700001', weightGrams: 300 })
      expect(got).toEqual({ price: 70.96, reason: 'down' })
    } finally { Date.now = real }
    const o = await order({ expectedTotal: before.totalPayable })
    expect(o.status).toBe(201)
  })

  it('retail and wholesale are switched separately', async () => {
    await setMode('COURIER', 90, 'WHOLESALE')
    const group = [{ shopId: F.a.s, items: [] }]
    expect(await pricing.courierPrices({ userId: F.user, addressId: F.address, priceMode: 'retail', shopGroups: group })).toBeNull()
    const w = await pricing.courierPrices({ userId: F.user, addressId: F.address, priceMode: 'wholesale', shopGroups: [{ shopId: F.a.s, items: [{ shopProductId: null, quantity: 1 }] }] })
    expect(w.get(F.a.s)).toMatchObject({ amount: 71, source: 'DELHIVERY' })
  })

  it('refuses a missing backup price, and customers cannot read or change the setting', async () => {
    await expect(setMode('COURIER', 0)).rejects.toMatchObject({ statusCode: 422 })
    expect((await call('GET', '/admin/courier/pricing', F.token)).status).toBe(403)
    expect((await call('PUT', '/admin/courier/pricing/RETAIL', F.token, { mode: 'COURIER', backupPrice: 1 })).status).toBe(403)
    expect((await call('GET', '/admin/courier/rate?shopPin=110085&customerPin=700001&weightGrams=500', F.token)).status).toBe(403)
  })

  it('admin calculator and parcel cost: the price, the cash fee, or a readable reason', async () => {
    rate.mockImplementation(async ({ cod }) => (cod ? 167.45 : 36.71))
    const parcel = { leg: 'FORWARD', shopPin: '110085', customerPin: '110001', weightGrams: 500 }
    expect(await courier.lookupRate(parcel)).toEqual({ price: 36.71, reason: null })
    expect((await courier.lookupRate({ ...parcel, cod: 5540 })).price).toBe(167.45)
    expect(await courier.lookupRate({ ...parcel, customerPin: '12' })).toMatchObject({ price: null, reason: expect.stringContaining('pincode') })
  })

  it('a slow Delhivery does not hold up the cart, and its late answer is used next time', async () => {
    rate.mockImplementation(() => new Promise((ok) => setTimeout(() => ok(55), 150)))
    const parcel = { leg: 'FORWARD', shopPin: '110085', customerPin: '110002', weightGrams: 500 }
    expect((await courier.lookupRate({ ...parcel, waitMs: 20 })).price).toBeNull()
    await new Promise((ok) => setTimeout(ok, 250))
    expect((await courier.lookupRate({ ...parcel, waitMs: 20 })).price).toBe(55)
    expect(rate).toHaveBeenCalledTimes(1)
  })
})
