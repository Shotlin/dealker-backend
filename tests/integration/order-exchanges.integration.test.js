/**
 * Order exchanges (trade-in deducted from the order, collected at delivery) — REAL Postgres + Redis, whole HTTP stack.
 *
 *   SELL_TEST_DB=1 DB_HOST=localhost DB_PORT=5499 DB_NAME=exch_e2e DB_USER=scratch DB_PASSWORD=scratchpw REDIS_PORT=6411 \
 *   npx vitest run tests/integration/order-exchanges.integration.test.js
 *
 * Needs migration 248 applied. Fixtures are created with unique phones/slugs so reruns never collide.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const d = process.env.SELL_TEST_DB ? describe : describe.skip

d('order exchanges (real database, full HTTP stack)', () => {
  let app, q, pool, shipmentTracking
  const F = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const qa = { ageMonths: 18, screenScratches: 'MINOR', bodyDents: false, screenReplaced: false, skinReplaced: false, billAvailable: true, boxAvailable: true, chargerAvailable: true, batteryHealth: 88, faceIdIssue: false, cameraIssue: false, powersOn: true }
  const luhn = (body) => { let s = 0; [...body].reverse().forEach((c, i) => { let n = +c; if (i % 2 === 0) { n *= 2; if (n > 9) n -= 9 } s += n }); return body + ((10 - (s % 10)) % 10) }
  const imei = () => luhn(String(Math.floor(Math.random() * 1e14)).padStart(14, '3'))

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

  const savedExchange = async (token, userId, { imeiNo = imei(), productId = F.product } = {}) => {
    const svc = await import('../../src/modules/sell-requests/sell-requests.service.js')
    const created = await svc.createRequest({ kind: 'CUSTOMER', scopeKind: 'EXCHANGE', userId },
      { type: 'EXCHANGE', modelId: F.model, variant: '128GB', color: 'Blue', imei: imeiNo, qa, exchange: { newProduct: 'iPhone 17 Pro', newProductPrice: 95000, productId } })
    for (const n of [1, 2]) {
      await q(`INSERT INTO sell_request_media (entity_id, media_type, evidence_stage, storage_key, mime_type, byte_size, checksum, uploaded_by, claimed_at)
               VALUES ($1,'IMAGE','CUSTOMER_SUBMISSION',$2,'image/jpeg',100,$3,$4,NOW())`, [created.id, `t/${rand()}-${n}.jpg`, 'a'.repeat(64), userId])
    }
    return created
  }
  const placeCod = async (token, extra = {}) => call('POST', '/orders', token, { addressId: F.address, paymentMethod: 'COD', clientOrderRef: crypto.randomUUID(), ...extra })
  const fillCart = async (token) => {
    await call('DELETE', '/cart', token)
    return call('POST', '/cart/items', token, { productId: F.product, quantity: 1 })
  }
  const ship = async (soId) => {
    const sh = await shipmentTracking.createManual(soId, { provider: 'SELF', courierName: 'Test Courier' }, F.vendorUser)
    const id = (await q('SELECT id FROM shipments WHERE seller_order_id = $1', [soId])).rows[0].id
    return { sh, id }
  }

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
    shipmentTracking = (await import('../../src/modules/order-overview/order-overview.service.js')).shipmentTracking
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
    F.product = (await q(`INSERT INTO products (name, slug, price, category_id, exchange_enabled, owner_type, owner_vendor_id) VALUES ('OE iPhone',$1,95000,$2,TRUE,'VENDOR',$3) RETURNING id`, [`oe-${rand()}`, F.category, F.vendor])).rows[0].id
    await q(`INSERT INTO shop_products (shop_id, product_id, price, stock_quantity) VALUES ($1,$2,95000,50)`, [F.shop, F.product])
    F.program = (await q(`INSERT INTO exchange_programs (name, device_types, category_ids, max_value_pct) VALUES ('OE programme','{Smartphone}',ARRAY[$1::uuid],25) RETURNING id`, [F.category])).rows[0].id
    await q(`INSERT INTO sell_device_models (name, category, variants, colors, base_price, brand) VALUES ('OE iPhone 13','Smartphone','["128GB"]','["Blue"]',36000,'Apple') ON CONFLICT (name) DO NOTHING`)
    F.model = (await q(`SELECT id FROM sell_device_models WHERE name = 'OE iPhone 13'`)).rows[0].id
    await q(`INSERT INTO sell_settings (id, enabled) VALUES (TRUE, TRUE) ON CONFLICT (id) DO UPDATE SET enabled = TRUE`).catch(() => {})
    for (const u of [F.user, F.otherUser]) {
      await q(`INSERT INTO user_shop_allocations (user_id, shop_id, distance_km, matched_pincode, is_primary) VALUES ($1,$2,1,'700001',true)`, [u, F.shop])
    }
    F.address = (await q(`INSERT INTO addresses (user_id,label,address_line1,city,state,pincode,lat,lng,is_default) VALUES ($1,'Home','12 Park St','Kolkata','West Bengal','700001',22.57,88.36,true) RETURNING id`, [F.user])).rows[0].id
    F.tCustomer = await login(phones.customer); F.tOther = await login(phones.other)
    F.tVendor = await login(phones.vendor); F.tVendor2 = await login(phones.vendor2)
  })
  afterAll(async () => { await app?.close(); await pool.end() })

  it('caps the credit at the programme share of the price (25% of ₹95,000) and never trusts the request', async () => {
    const r = await savedExchange(F.tCustomer, F.user)
    expect(r.exchange.tradeInValue).toBe(23750) // value ₹31,100 would otherwise apply — capped by the 25% programme
    const applied = await call('POST', '/cart/exchange', F.tCustomer, { productId: F.product, requestId: r.id })
    expect(applied.status).toBe(200)
    expect(applied.data.items[0]).toMatchObject({ credit: 23750, price: 95000, netPrice: 71250 })
    F.requestA = r.id
  })

  it("refuses someone else's exchange, a wrong product and a cancelled request", async () => {
    expect((await call('POST', '/cart/exchange', F.tOther, { productId: F.product, requestId: F.requestA })).status).toBe(404)
    const other = (await q(`INSERT INTO products (name, slug, price, category_id, exchange_enabled) VALUES ('OE other',$1,5000,$2,TRUE) RETURNING id`, [`oe-${rand()}`, F.category])).rows[0].id
    expect((await call('POST', '/cart/exchange', F.tCustomer, { productId: other, requestId: F.requestA })).body.code).toBe('WRONG_PRODUCT')
    const dead = await savedExchange(F.tCustomer, F.user)
    await q(`UPDATE sell_requests SET status = 'CANCELLED' WHERE id = $1`, [dead.id])
    expect((await call('POST', '/cart/exchange', F.tCustomer, { productId: F.product, requestId: dead.id })).body.code).toBe('INVALID_STATE')
  })

  it('cart bill: payable drops by exactly the credit, and the same credit is what the order deducts', async () => {
    await fillCart(F.tCustomer)
    const withX = (await call('GET', '/cart/summary', F.tCustomer)).data
    await call('DELETE', `/cart/exchange/${F.product}`, F.tCustomer)
    const without = (await call('GET', '/cart/summary', F.tCustomer)).data
    expect(without.exchange).toBeNull()
    expect(Number((without.totalPayable - withX.totalPayable).toFixed(2))).toBe(23750)
    expect(withX.exchange).toMatchObject({ total: 23750 })
    await call('POST', '/cart/exchange', F.tCustomer, { productId: F.product, requestId: F.requestA })

    const placed = await placeCod(F.tCustomer)
    expect(placed.status).toBe(201)
    F.orderA = placed.data.order.id
    const { rows: [o] } = await q('SELECT subtotal, total_payable, exchange_discount_amount, amount_due FROM orders WHERE id = $1', [F.orderA])
    expect(Number(o.exchange_discount_amount)).toBe(23750)
    expect(Number(o.subtotal) - Number(o.total_payable)).toBeGreaterThanOrEqual(23750 - 50 /* small fees on top */)
    expect(Number(o.total_payable)).toBeLessThan(Number(o.subtotal) - 23700)
  })

  it('freezes the device snapshot on the order, links the request and consumes the cart apply', async () => {
    const { rows: [x] } = await q('SELECT * FROM order_exchanges WHERE order_id = $1', [F.orderA])
    expect(x).toMatchObject({ status: 'SCHEDULED', program_id: F.program, product_id: F.product, vendor_id: F.vendor })
    expect(Number(x.credit_amount)).toBe(23750)
    expect(x.device).toMatchObject({ model: 'OE iPhone 13', variant: '128GB', color: 'Blue' })
    expect(x.device.imei).toMatch(/^\d{15}$/)
    expect(x.media_ids).toHaveLength(2)
    F.exchangeA = x.id
    // platform-funded: the vendor's slice is untouched (never paid MORE than the item price)
    const so = (await q('SELECT item_subtotal, platform_discount, payable_to_seller FROM seller_orders WHERE order_id = $1', [F.orderA])).rows[0]
    expect(Number(so.platform_discount)).toBe(0)
    expect(Number(so.payable_to_seller)).toBeLessThanOrEqual(Number(so.item_subtotal))
    expect((await q('SELECT exchange_order_id FROM sell_requests WHERE id = $1', [F.requestA])).rows[0].exchange_order_id).toBe(F.orderA)
    expect((await q('SELECT 1 FROM cart_exchanges WHERE user_id = $1', [F.user])).rows).toHaveLength(0)
    // the used request cannot be applied again
    expect((await call('POST', '/cart/exchange', F.tCustomer, { productId: F.product, requestId: F.requestA })).body.code).toBe('ORDER_ALREADY_LINKED')
  })

  it('the customer sees the exchange, photos and pickup steps on the order and in the list', async () => {
    const od = (await call('GET', `/orders/${F.orderA}`, F.tCustomer)).data
    expect(od.exchangeDiscount).toBe(23750)
    expect(od.exchanges[0].media).toHaveLength(2)
    expect(od.exchanges[0].media[0].url).toMatch(/^\/api\/v1\/media\/sell-evidence\//)
    expect(od.exchanges[0].steps[0]).toMatchObject({ key: 'SCHEDULED', state: 'current' })
    const list = (await call('GET', '/orders', F.tCustomer)).data
    expect(list.find((o) => o.id === F.orderA).exchange).toMatchObject({ credit: 23750, status: 'SCHEDULED' })
    // another customer cannot read it
    expect((await call('GET', `/orders/${F.orderA}`, F.tOther)).status).toBe(404)
  })

  it('the vendor sees the new device AND the exchange device (model, IMEI, condition, photos, value) at accept time', async () => {
    const so = (await call('GET', `/seller-orders?orderId=${F.orderA}`, F.tVendor)).data
    F.soA = so[0].id
    const sod = (await call('GET', `/seller-orders/${F.soA}`, F.tVendor)).data
    expect(sod.items[0].product_name).toBe('OE iPhone')
    const x = sod.exchanges[0]
    expect(x).toMatchObject({ credit: 23750, status: 'SCHEDULED', canAct: true })
    expect(x.device).toMatchObject({ name: 'OE iPhone 13 128GB', color: 'Blue' })
    expect(x.device.imei).toMatch(/^\d{15}$/); expect(x.device.qa.batteryHealth).toBe(88); expect(x.media).toHaveLength(2)
    const inbox = (await call('GET', '/manage/orders', F.tVendor)).body.data
    expect(inbox.find((r) => r.id === F.soA).exchange).toMatchObject({ credit: 23750 })
    // a different vendor sees nothing
    expect((await call('GET', `/order-exchanges/${F.exchangeA}`, F.tVendor2)).status).toBe(404)
    expect((await call('POST', `/order-exchanges/${F.exchangeA}/collect`, F.tVendor2, {})).status).toBe(404)
    expect((await call('GET', `/order-exchanges/${F.exchangeA}`, F.tCustomer)).status).toBe(403)
  })

  it('pickup follows the parcel: out for delivery → collected → verified (IMEI checked by the server) → completed', async () => {
    const { id: shipId } = await ship(F.soA)
    await shipmentTracking.addEvent(shipId, { status: 'PICKED_UP' }, F.vendorUser)
    expect((await q('SELECT status FROM order_exchanges WHERE id = $1', [F.exchangeA])).rows[0].status).toBe('SCHEDULED')
    await shipmentTracking.addEvent(shipId, { status: 'OUT_FOR_DELIVERY' }, F.vendorUser)
    expect((await q('SELECT status FROM order_exchanges WHERE id = $1', [F.exchangeA])).rows[0].status).toBe('PICKUP_WITH_DELIVERY')

    expect((await call('POST', `/order-exchanges/${F.exchangeA}/verify`, F.tVendor, {})).body.code).toBe('INVALID_STATE') // not collected yet
    expect((await call('POST', `/order-exchanges/${F.exchangeA}/collect`, F.tVendor, { note: 'with the rider' })).data.status).toBe('COLLECTED')
    // wrong IMEI → not verified
    const bad = await call('POST', `/order-exchanges/${F.exchangeA}/verify`, F.tVendor, { imei: '111111111111111' })
    expect(bad.data.status).toBe('COLLECTED'); expect(bad.data.checkResult.imeiMatches).toBe(false)
    const declared = (await q('SELECT device FROM order_exchanges WHERE id = $1', [F.exchangeA])).rows[0].device.imei
    const good = await call('POST', `/order-exchanges/${F.exchangeA}/verify`, F.tVendor, { imei: declared })
    expect(good.data.status).toBe('VERIFIED')
    const done = await call('POST', `/order-exchanges/${F.exchangeA}/complete`, F.tVendor)
    expect(done.data.status).toBe('COMPLETED'); expect(done.data.steps.every((s) => s.state === 'done')).toBe(true)
    expect((await q('SELECT status FROM sell_requests WHERE id = $1', [F.requestA])).rows[0].status).toBe('COMPLETED')
    expect((await call('POST', `/order-exchanges/${F.exchangeA}/collect`, F.tVendor, {})).body.code).toBe('INVALID_STATE')
    const od = (await call('GET', `/orders/${F.orderA}`, F.tCustomer)).data
    expect(od.exchanges[0].status).toBe('COMPLETED')
  })

  it('a device worth less than declared: the customer pays the difference (added to the COD amount due)', async () => {
    const r = await savedExchange(F.tCustomer, F.user)
    await fillCart(F.tCustomer); await call('POST', '/cart/exchange', F.tCustomer, { productId: F.product, requestId: r.id })
    const orderId = (await placeCod(F.tCustomer)).data.order.id
    const before = (await q('SELECT total_payable, amount_due FROM orders WHERE id = $1', [orderId])).rows[0]
    const soId = (await call('GET', `/seller-orders?orderId=${orderId}`, F.tVendor)).data[0].id
    const xid = (await q('SELECT id FROM order_exchanges WHERE order_id = $1', [orderId])).rows[0].id
    const { id: shipId } = await ship(soId)
    await shipmentTracking.addEvent(shipId, { status: 'OUT_FOR_DELIVERY' }, F.vendorUser)
    await call('POST', `/order-exchanges/${xid}/collect`, F.tVendor, {})
    expect((await call('POST', `/order-exchanges/${xid}/revalue`, F.tVendor, { amount: 23750 })).body.code).toBe('VALIDATION') // must be lower
    const rv = await call('POST', `/order-exchanges/${xid}/revalue`, F.tVendor, { amount: 15000, note: 'Screen cracked' })
    expect(rv.data).toMatchObject({ status: 'REVALUED', revaluedAmount: 15000, differenceDue: 8750 })
    const after = (await q('SELECT total_payable, amount_due FROM orders WHERE id = $1', [orderId])).rows[0]
    expect(Number(after.total_payable) - Number(before.total_payable)).toBe(8750)
    expect(Number(after.amount_due) - Number(before.amount_due)).toBe(8750)
    // delivered → the existing roll-up collects the full (now higher) due
    await shipmentTracking.addEvent(shipId, { status: 'DELIVERED' }, F.vendorUser)
    const final = (await q('SELECT amount_due, amount_paid FROM orders WHERE id = $1', [orderId])).rows[0]
    expect(Number(final.amount_due)).toBe(0); expect(Number(final.amount_paid)).toBeGreaterThanOrEqual(Number(after.amount_due))
  })

  it('a rejected device: the whole credit becomes payable; delivery before pickup flags the task instead of failing', async () => {
    const r = await savedExchange(F.tCustomer, F.user)
    await fillCart(F.tCustomer); await call('POST', '/cart/exchange', F.tCustomer, { productId: F.product, requestId: r.id })
    const orderId = (await placeCod(F.tCustomer)).data.order.id
    const soId = (await call('GET', `/seller-orders?orderId=${orderId}`, F.tVendor)).data[0].id
    const xid = (await q('SELECT id FROM order_exchanges WHERE order_id = $1', [orderId])).rows[0].id
    const { id: shipId } = await ship(soId)
    await shipmentTracking.addEvent(shipId, { status: 'DELIVERED' }, F.vendorUser) // courier webhook says delivered
    const flagged = (await q('SELECT status, needs_attention FROM order_exchanges WHERE id = $1', [xid])).rows[0]
    expect(flagged).toMatchObject({ status: 'SCHEDULED', needs_attention: true })
    expect((await call('POST', `/order-exchanges/${xid}/reject`, F.tVendor, {})).body.code).toBe('VALIDATION') // reason required
    const rj = await call('POST', `/order-exchanges/${xid}/reject`, F.tVendor, { reason: 'Device is locked' })
    expect(rj.data).toMatchObject({ status: 'REJECTED', differenceDue: 23750 })
  })

  it('cancelling the order before pickup releases the exchange so it can be used again', async () => {
    const r = await savedExchange(F.tCustomer, F.user)
    await fillCart(F.tCustomer); await call('POST', '/cart/exchange', F.tCustomer, { productId: F.product, requestId: r.id })
    const orderId = (await placeCod(F.tCustomer, { paymentMethod: 'ONLINE' })).data.order.id // unpaid online order can be cancelled
    expect((await q('SELECT exchange_order_id FROM sell_requests WHERE id = $1', [r.id])).rows[0].exchange_order_id).toBe(orderId)
    const c = await call('POST', `/orders/${orderId}/cancel`, F.tCustomer, { reason: 'changed my mind' })
    expect(c.status).toBe(200)
    expect((await q('SELECT status FROM order_exchanges WHERE order_id = $1', [orderId])).rows[0].status).toBe('CANCELLED')
    expect((await q('SELECT exchange_order_id FROM sell_requests WHERE id = $1', [r.id])).rows[0].exchange_order_id).toBeNull()
    expect((await call('POST', '/cart/exchange', F.tCustomer, { productId: F.product, requestId: r.id })).status).toBe(200)
  })

  it('any writer is covered: an admin/webhook status change on the parcel or order moves or frees the exchange', async () => {
    const r = await savedExchange(F.tCustomer, F.user)
    await fillCart(F.tCustomer); await call('POST', '/cart/exchange', F.tCustomer, { productId: F.product, requestId: r.id })
    const orderId = (await placeCod(F.tCustomer)).data.order.id
    const soId = (await call('GET', `/seller-orders?orderId=${orderId}`, F.tVendor)).data[0].id
    await q(`UPDATE seller_orders SET status = 'OUT_FOR_DELIVERY' WHERE id = $1`, [soId]) // e.g. Shiprocket Quick / admin override
    expect((await q('SELECT status FROM order_exchanges WHERE order_id = $1', [orderId])).rows[0].status).toBe('PICKUP_WITH_DELIVERY')
    await q(`UPDATE seller_orders SET status = 'DELIVERED' WHERE id = $1`, [soId])
    expect((await q('SELECT needs_attention FROM order_exchanges WHERE order_id = $1', [orderId])).rows[0].needs_attention).toBe(true)
    // a different order cancelled by an admin path that only touches orders.status
    const r2 = await savedExchange(F.tCustomer, F.user)
    await fillCart(F.tCustomer); await call('POST', '/cart/exchange', F.tCustomer, { productId: F.product, requestId: r2.id })
    const o2 = (await placeCod(F.tCustomer)).data.order.id
    await q(`UPDATE orders SET status = 'CANCELLED' WHERE id = $1`, [o2])
    expect((await q('SELECT status FROM order_exchanges WHERE order_id = $1', [o2])).rows[0].status).toBe('CANCELLED')
    expect((await q('SELECT exchange_order_id FROM sell_requests WHERE id = $1', [r2.id])).rows[0].exchange_order_id).toBeNull()
  })

  it('an order without an exchange is untouched', async () => {
    await fillCart(F.tCustomer); await call('DELETE', `/cart/exchange/${F.product}`, F.tCustomer)
    const orderId = (await placeCod(F.tCustomer)).data.order.id
    const od = (await call('GET', `/orders/${orderId}`, F.tCustomer)).data
    expect(Number(od.exchange_discount_amount)).toBe(0); expect(od.exchanges).toBeUndefined()
  })

  describe('the exchange follows the address the order goes to', () => {
    let far, noPin, req
    const summary = async (addressId) => (await call('GET', `/cart/summary${addressId ? `?addressId=${addressId}` : ''}`, F.tCustomer)).data
    const addAddress = async (label, lat, lng) => (await q(`INSERT INTO addresses (user_id,label,address_line1,city,state,pincode,lat,lng,is_default) VALUES ($1,$2,'9 Rd','Kolkata','West Bengal','700001',$3,$4,false) RETURNING id`, [F.user, label, lat, lng])).rows[0].id
    const setKm = (km) => q('UPDATE sell_settings SET exchange_radius_km = $1 WHERE id = TRUE', [km])
    beforeAll(async () => {
      await setKm(5)
      far = await addAddress('Far', 22.633, 88.36) // 7 km north of the shop
      noPin = await addAddress('No pin', null, null)
      req = await savedExchange(F.tCustomer, F.user)
      await fillCart(F.tCustomer)
      await call('POST', '/cart/exchange', F.tCustomer, { productId: F.product, requestId: req.id })
    })
    afterAll(() => setKm(5))

    it('near address: credit applies. Far address: no credit, the reason with km, and the full total', async () => {
      const near = await summary(F.address)
      expect(near.exchange.total).toBe(23750); expect(near.exchangeBlocked).toEqual([])
      const f = await summary(far)
      expect(f.exchange).toBeNull(); expect(f.pricing.exchangeCredit).toBe(0)
      expect(f.exchangeBlocked).toHaveLength(1)
      expect(f.exchangeBlocked[0]).toMatchObject({ requestId: req.id, productId: F.product, reason: 'TOO_FAR', radiusKm: 5, addressIssue: true, title: 'Exchange not available for this address' })
      expect(f.exchangeBlocked[0].nearestKm).toBeGreaterThan(6.9); expect(f.exchangeBlocked[0].nearestKm).toBeLessThan(7.2)
      expect(f.totalPayable).toBe(f.pricing.preExchangeTotal)
      // going back to the near address brings the credit back by itself
      expect((await summary(F.address)).totalPayable).toBe(near.totalPayable)
    })

    it('an address without a pin is never decided with another address', async () => {
      const n = await summary(noPin)
      expect(n.exchange).toBeNull(); expect(n.exchangeBlocked[0].reason).toBe('NO_LOCATION')
    })

    it("a wrong or someone else's address id never gives a credit", async () => {
      expect((await summary('not-an-id')).exchange).toBeNull()
      expect((await summary('00000000-0000-4000-8000-000000000000')).exchange).toBeNull()
    })

    it('the admin radius decides: 10 km makes the same address eligible at once', async () => {
      await setKm(10)
      expect((await summary(far)).exchange.total).toBe(23750)
      await setKm(5)
      expect((await summary(far)).exchange).toBeNull()
    })

    it('exchange switched off on the product is not reported as an address problem', async () => {
      await q('UPDATE products SET exchange_enabled = FALSE WHERE id = $1', [F.product])
      const b = (await summary(F.address)).exchangeBlocked[0]
      expect(b).toMatchObject({ reason: 'NOT_OFFERED', addressIssue: false })
      await q('UPDATE products SET exchange_enabled = TRUE WHERE id = $1', [F.product])
      expect((await summary(F.address)).exchange.total).toBe(23750)
    })

    it('order to the far address: the old total is refused, the new one is charged in full and the exchange stays free', async () => {
      const near = await summary(F.address); const f = await summary(far)
      const stale = await placeCod(F.tCustomer, { addressId: far, expectedTotal: near.totalPayable, cartVersion: near.cartVersion })
      expect(stale.status).toBe(409); expect(stale.body.code).toBe('PRICE_CHANGED')
      const ok = await placeCod(F.tCustomer, { addressId: far, expectedTotal: f.totalPayable, cartVersion: f.cartVersion })
      expect(ok.status).toBe(201)
      const { rows: [o] } = await q('SELECT total_payable, exchange_discount_amount FROM orders WHERE id = $1', [ok.data.order.id])
      expect(Number(o.total_payable)).toBe(f.totalPayable); expect(Number(o.exchange_discount_amount)).toBe(0)
      expect((await q('SELECT 1 FROM order_exchanges WHERE order_id = $1', [ok.data.order.id])).rows).toHaveLength(0)
      expect((await q('SELECT exchange_order_id FROM sell_requests WHERE id = $1', [req.id])).rows[0].exchange_order_id).toBeNull()
    })

    it('default address far, chosen address near: the credit applies and the order takes it', async () => {
      await fillCart(F.tCustomer)
      await q('UPDATE addresses SET is_default = (id = $2) WHERE user_id = $1', [F.user, far])
      const s = await summary(F.address)
      expect(s.exchange.total).toBe(23750)
      const placed = await placeCod(F.tCustomer, { expectedTotal: s.totalPayable, cartVersion: s.cartVersion })
      expect(placed.status).toBe(201)
      expect(Number((await q('SELECT exchange_discount_amount FROM orders WHERE id = $1', [placed.data.order.id])).rows[0].exchange_discount_amount)).toBe(23750)
      await q('UPDATE addresses SET is_default = (id = $2) WHERE user_id = $1', [F.user, F.address])
    })
  })

  it('admin and vendor both switch exchange on a product; the list says if a programme covers it', async () => {
    const { listingsService } = await import('../../src/modules/listings/listings.service.js')
    const { MerchandisingService, merchandisingService } = await import('../../src/modules/merchandising/merchandising.service.js')
    const merch = merchandisingService ?? new MerchandisingService()
    const id = (await q('SELECT id FROM shop_products WHERE product_id = $1', [F.product])).rows[0].id
    const row = async (extra = {}) => (await listingsService.list({}, { vendorId: F.vendor, ...extra })).data.find((r) => r.id === id)
    const offered = async () => (await call('GET', `/exchange-requests/for-product/${F.product}`, F.tCustomer)).data.eligible
    const approval = (await row()).approval_status
    expect(await row()).toMatchObject({ exchange_enabled: true, category_exchange_enabled: true, exchange_has_programme: true })
    expect(await offered()).toBe(true)
    // vendor off → admin on
    expect((await call('PATCH', `/vendor/listings/${id}`, F.tVendor, { exchangeEnabled: false })).status).toBe(200)
    expect(await offered()).toBe(false); expect(await row({ exchange: 'on' })).toBeUndefined(); expect(await row({ exchange: 'off' })).toBeTruthy()
    await listingsService.update(id, { exchangeEnabled: true }, { vendorId: null })
    expect(await offered()).toBe(true)
    expect((await row()).approval_status).toBe(approval) // a switch never sends the listing back to review
    // admin bulk
    expect(await merch.bulk([id], 'EXCHANGE_OFF')).toMatchObject({ done: 1, failed: [] }); expect(await offered()).toBe(false)
    expect(await merch.bulk([id], 'EXCHANGE_ON')).toMatchObject({ done: 1 }); expect(await offered()).toBe(true)
    // category off: ON is refused with a reason, OFF is always possible
    await q('UPDATE categories SET exchange_enabled = FALSE WHERE id = $1', [F.category])
    await expect(listingsService.update(id, { exchangeEnabled: true }, { vendorId: null })).rejects.toMatchObject({ code: 'EXCHANGE_NOT_ALLOWED' })
    await listingsService.update(id, { exchangeEnabled: false }, { vendorId: null })
    await q('UPDATE categories SET exchange_enabled = TRUE WHERE id = $1', [F.category])
    await listingsService.update(id, { exchangeEnabled: true }, { vendorId: null })
    await q('UPDATE exchange_programs SET is_active = FALSE WHERE id = $1', [F.program])
    expect((await row()).exchange_has_programme).toBe(false)
    await q('UPDATE exchange_programs SET is_active = TRUE WHERE id = $1', [F.program])
  })
})
