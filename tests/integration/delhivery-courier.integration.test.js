/**
 * Delhivery bookings against a real database with a fake Delhivery adapter.
 *   COURIER_TEST_DB=1 DB_HOST=localhost DB_PORT=5599 DB_NAME=delhi_scratch DB_USER=dealker_user DB_PASSWORD=x \
 *   npx vitest run tests/integration/delhivery-courier.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const d = process.env.COURIER_TEST_DB ? describe : describe.skip

d('Delhivery courier bookings (real database)', () => {
  let q, pool, courier, ship
  const U = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const one = async (sql, p) => (await q(sql, p)).rows[0]
  const fake = { registerPickupLocation: vi.fn(async () => ({})), checkServiceability: vi.fn(async () => ({ serviceable: true })), createShipment: vi.fn(),
    label: vi.fn(async () => Buffer.from('%PDF-1')), schedulePickup: vi.fn(async () => ({ ok: true, pickupToken: 'PK1' })), cancelShipment: vi.fn(async () => ({ ok: true })),
    trackShipment: vi.fn(async () => ({ status: 'IN_TRANSIT', providerStatus: 'In Transit', events: [] })) }
  let awbSeq = Math.floor(Math.random() * 1e9)

  beforeAll(async () => {
    Object.assign(process.env, { JWT_ACCESS_SECRET: 'x'.repeat(64), JWT_REFRESH_SECRET: 'y'.repeat(64), COOKIE_SECRET: 'z'.repeat(32), SETTINGS_ENCRYPTION_KEY: 'k'.repeat(32), NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000' })
    const db = await import('../../src/config/database.js')
    q = db.query; pool = db.pool
    courier = await import('../../src/modules/courier-bookings/courier-bookings.service.js')
    ship = new (await import('../../src/modules/shipping/shipping.service.js')).ShippingService()
    fake.createShipment.mockImplementation(async (o) => { awbSeq++; return { awb: String(awbSeq), courier: 'Delhivery', trackingUrl: `https://t/${awbSeq}`, providerOrderId: o.orderRef } })
    courier.__setAdapterFactory(async () => ({ adapter: fake, settings: { mode: 'TEST', enabled: true, api_key: 'k' } }))
    const mk = async (tag) => {
      const v = (await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [`Dlv ${tag}`, `dl-${tag}-${rand()}`, `d${rand()}@t.io`, '65' + rand()])).id
      const s = (await one(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, phone, vendor_id) VALUES ($1,$2,$3,'12 MG Road','Pune','Maharashtra','411001',18.5,73.8,$4,$5) RETURNING id`, [`Shop ${tag}`, `s-${tag}-${rand()}`, `B${rand().slice(0, 8)}`, '98' + rand().slice(0, 8), v])).id
      return { v, s }
    }
    U.a = await mk('A'); U.b = await mk('B')
    U.cust = (await one(`INSERT INTO users (phone, name, role) VALUES ($1,'Buyer','CUSTOMER') RETURNING id`, ['5' + rand()])).id
    const o = await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, payment_method, payment_status) VALUES ($1,$2,'[]',1000,1000,$3,'COD','PENDING') RETURNING id`,
      ['ON-' + rand(), U.cust, JSON.stringify({ name: 'Priya', phone: '9876543210', address_line1: '4 Lake View', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' })])
    U.so = (await one(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, payable_to_seller, shipping_charge) VALUES ($1,$2,$3,$4,900,50) RETURNING id`, [o.id, 'SO-' + rand(), U.a.v, U.a.s])).id
  })
  afterAll(() => { courier?.__setAdapterFactory(null) })

  it('books a COD seller order once, registering the shop as a Delhivery pickup location', async () => {
    const b = await courier.book('seller', U.so, { vendorId: U.a.v })
    expect(b).toMatchObject({ provider: 'DELHIVERY', status: 'BOOKED', leg: 'FORWARD', needsPickupRequest: true, labelDownloaded: false })
    const call = fake.createShipment.mock.calls.at(-1)[0]
    expect(call).toMatchObject({ direction: 'FORWARD', cod: 1000 })   // what the customer owes on the order, not the seller's net
    expect(call.consignee).toMatchObject({ name: 'Priya', phone: '9876543210', pin: '400001' })
    expect(fake.registerPickupLocation).toHaveBeenCalledTimes(1)
    const sh = await one(`SELECT sh.provider, sh.awb, sh.status, so.shipment_id FROM shipments sh JOIN seller_orders so ON so.id = sh.seller_order_id WHERE sh.seller_order_id = $1`, [U.so])
    expect(sh).toMatchObject({ provider: 'DELHIVERY', awb: b.awb, status: 'ASSIGNED' })
    expect(sh.shipment_id).toBeTruthy()
    const again = await courier.book('seller', U.so, { vendorId: U.a.v })
    expect(again.awb).toBe(b.awb)
    expect(fake.createShipment).toHaveBeenCalledTimes(1)
    expect(fake.registerPickupLocation).toHaveBeenCalledTimes(1)
  })

  it('uses the weight the sender entered', async () => {
    const o = await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, payment_method, payment_status) VALUES ($1,$2,'[]',1,1,$3,'ONLINE','PAID') RETURNING id`, ['ON-' + rand(), U.cust, JSON.stringify({ name: 'W', phone: '9876543210', address_line1: 'a', city: 'c', state: 's', pincode: '400001' })])
    const so = (await one(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id) VALUES ($1,$2,$3,$4) RETURNING id`, [o.id, 'SO-' + rand(), U.a.v, U.a.s])).id
    expect(await courier.suggestedWeight('seller', so, { vendorId: U.a.v })).toBeNull()
    await courier.book('seller', so, { vendorId: U.a.v, weightGrams: 310 })
    expect(fake.createShipment.mock.calls.at(-1)[0].weightGrams).toBe(310)
    // what the parcel costs is saved, but only the admin sees it
    fake.rate = vi.fn(async () => 61.5); courier.__clearRates()
    await q(`UPDATE courier_bookings SET status = 'CANCELLED' WHERE order_id = $1`, [so])
    expect(await courier.parcelCost('seller', so, { weightGrams: 310 })).toEqual({ price: 61.5, reason: null })
    expect(await courier.book('seller', so, { vendorId: U.a.v, weightGrams: 310 })).not.toHaveProperty('courierCost')
    expect((await courier.getBooking('seller', so)).courierCost).toBe(61.5)
    expect((await courier.track('seller', so)).booking.courierCost).toBe(61.5)
    expect((await courier.track('seller', so, { vendorId: U.a.v })).booking).not.toHaveProperty('courierCost')
    await courier.label('seller', so)
    expect((await courier.requestPickup('seller', so, { date: '2099-01-01' })).courierCost).toBe(61.5)
    expect(await courier.requestPickup('seller', so, { vendorId: U.a.v, date: '2099-01-01' })).not.toHaveProperty('courierCost')
    expect((await courier.listBookings()).data.every((b) => 'courierCost' in b)).toBe(true)
    delete fake.rate; courier.__clearRates()
  })

  it('another vendor cannot book or read it', async () => {
    await expect(courier.book('seller', U.so, { vendorId: U.b.v })).rejects.toMatchObject({ statusCode: 404 })
    await expect(courier.getBooking('seller', U.so, { vendorId: U.b.v })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('needs the label downloaded before the pickup is requested', async () => {
    await expect(courier.requestPickup('seller', U.so, { vendorId: U.a.v })).rejects.toMatchObject({ code: 'LABEL_REQUIRED' })
    const l = await courier.label('seller', U.so, { vendorId: U.a.v })
    expect(l.pdf.length).toBeGreaterThan(0)
    const p = await courier.requestPickup('seller', U.so, { vendorId: U.a.v, date: '2099-01-01' })
    expect(p).toMatchObject({ pickupRequested: true, status: 'PICKUP_REQUESTED', labelDownloaded: true })
    expect(fake.schedulePickup.mock.calls[0][0]).toMatchObject({ date: '2099-01-01' })
  })

  it('applies Delhivery scans forward only', async () => {
    const awb = (await courier.getBooking('seller', U.so, { vendorId: U.a.v })).awb
    expect(await courier.applyScan({ awb, status: 'IN_TRANSIT', providerStatus: 'In Transit' })).toBe(true)
    await courier.applyScan({ awb, status: 'ASSIGNED', providerStatus: 'Manifested' })
    expect((await courier.getBooking('seller', U.so, { vendorId: U.a.v })).status).toBe('IN_TRANSIT')
    expect(await courier.applyScan({ awb: 'nope', status: 'DELIVERED' })).toBe(false)
  })

  it('cannot cancel once Delhivery has the parcel, can re-book after a cancel', async () => {
    await expect(courier.cancel('seller', U.so, { vendorId: U.a.v })).rejects.toMatchObject({ code: 'CANNOT_CANCEL' })
    await q(`UPDATE courier_bookings SET status = 'BOOKED' WHERE order_id = $1`, [U.so])
    await q(`UPDATE seller_orders SET status = 'PACKED' WHERE id = $1`, [U.so])   // the scan above had already marked it shipped
    await q(`UPDATE shipments SET status = 'ASSIGNED' WHERE seller_order_id = $1`, [U.so])
    expect((await courier.cancel('seller', U.so, { vendorId: U.a.v })).status).toBe('CANCELLED')
    const again = await courier.book('seller', U.so, { vendorId: U.a.v })
    expect(again.status).toBe('BOOKED')
    expect(fake.createShipment.mock.calls.at(-1)[0].orderRef).toMatch(/-R1$/)
  })

  it('refuses when the pincode is not serviceable', async () => {
    const o = await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, payment_method, payment_status) VALUES ($1,$2,'[]',1,1,$3,'ONLINE','PAID') RETURNING id`, ['ON-' + rand(), U.cust, JSON.stringify({ name: 'X', phone: '9876543210', address_line1: 'a', city: 'c', state: 's', pincode: '999999' })])
    const so = (await one(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id) VALUES ($1,$2,$3,$4) RETURNING id`, [o.id, 'SO-' + rand(), U.a.v, U.a.s])).id
    fake.checkServiceability.mockResolvedValueOnce({ serviceable: false })
    await expect(courier.book('seller', so, { vendorId: U.a.v })).rejects.toMatchObject({ code: 'NOT_SERVICEABLE' })
  })

  it('stops with a clear message when the customer phone is missing', async () => {
    const o = await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, payment_method, payment_status) VALUES ($1,$2,'[]',1,1,$3,'ONLINE','PAID') RETURNING id`, ['ON-' + rand(), (await one(`INSERT INTO users (phone, name, role) VALUES ($1,'NoPhone','CUSTOMER') RETURNING id`, ['12' + rand().slice(0, 3)])).id, JSON.stringify({ name: 'X', address_line1: 'a', city: 'c', state: 's', pincode: '400001' })])
    const so = (await one(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id) VALUES ($1,$2,$3,$4) RETURNING id`, [o.id, 'SO-' + rand(), U.a.v, U.a.s])).id
    await expect(courier.book('seller', so, { vendorId: U.a.v })).rejects.toMatchObject({ code: 'CUSTOMER_PHONE_MISSING' })
  })

  it('the provider settings list never exposes the token or webhook secret and generates a secret', async () => {
    await ship.updateProviderSettings('DELHIVERY', { apiKey: 'tok-123', enabled: true, mode: 'TEST', extraConfig: { clientName: 'DEALKR' } })
    const list = await ship.listProviderSettings()
    const dl = list.find((p) => p.provider === 'DELHIVERY')
    expect(dl).toMatchObject({ configured: true, enabled: true })
    expect(JSON.stringify(dl)).not.toContain('tok-123')
    expect(dl.extra_config).toEqual({ clientName: 'DEALKR', logoUrl: '', gstTin: '', hsnCode: '', hasWebhookSecret: true })
    expect((await ship.getProviderSettings('DELHIVERY')).api_key).toBe('tok-123')
    const a = (await ship.getProviderSettings('DELHIVERY')).extra_config.webhookSecret
    await ship.updateProviderSettings('DELHIVERY', { extraConfig: { clientName: 'X2' } })
    expect((await ship.getProviderSettings('DELHIVERY')).extra_config.webhookSecret).toBe(a)
  })

  it('a Delhivery webhook scan updates the booking', async () => {
    const awb = (await courier.getBooking('seller', U.so, { vendorId: U.a.v })).awb
    const r = await ship.handleWebhook('DELHIVERY', { Shipment: { AWB: awb, Status: { Status: 'Dispatched', StatusType: 'UD' } } })
    expect(r.matched).toBe(true)
    expect((await courier.getBooking('seller', U.so, { vendorId: U.a.v })).status).toBe('OUT_FOR_DELIVERY')
  })

  describe('gates (a booking is a charged shipment: the same rules as a manual one)', () => {
    const order = async (over = {}) => {
      const o = await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, payment_method, payment_status) VALUES ($1,$2,'[]',1000,$3,$4,$5,$6) RETURNING id`,
        ['ON-' + rand(), U.cust, over.total ?? 1000, JSON.stringify({ name: 'Priya', phone: '9876543210', address_line1: '4 Lake View', city: 'Mumbai', state: 'Maharashtra', pincode: '400001' }), over.method ?? 'ONLINE', over.pay ?? 'PAID'])
      const so = (await one(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status, item_subtotal) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`, [o.id, 'SO-' + rand(), U.a.v, U.a.s, over.status ?? 'CONFIRMED', over.total ?? 1000])).id
      return { orderId: o.id, so }
    }
    it('refuses an unpaid prepaid order, a delivered one and an over-₹50,000 one', async () => {
      await expect(courier.book('seller', (await order({ pay: 'PENDING' })).so, { vendorId: U.a.v })).rejects.toMatchObject({ code: 'NOT_PAID' })
      await expect(courier.book('seller', (await order({ status: 'DELIVERED' })).so, { vendorId: U.a.v })).rejects.toMatchObject({ code: 'NOT_SHIPPABLE' })
      await expect(courier.book('seller', (await order({ total: 60000 })).so, { vendorId: U.a.v })).rejects.toMatchObject({ code: 'EWAYBILL_REQUIRED' })
      expect(fake.createShipment).not.toHaveBeenCalledWith(expect.objectContaining({ totalAmount: 60000 }))
    })
    it('refuses cash-on-delivery when the order has several sellers', async () => {
      const x = await order({ method: 'COD', pay: 'PENDING' })
      await q(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id) VALUES ($1,$2,$3,$4)`, [x.orderId, 'SO-' + rand(), U.b.v, U.b.s])
      await expect(courier.book('seller', x.so, { vendorId: U.a.v })).rejects.toMatchObject({ code: 'MULTI_SELLER_COD' })
    })
    it('a direct (no-advance) sell deal can never go by courier', async () => {
      const r = await one(`INSERT INTO sell_requests (code, type, customer_name, customer_phone, model_name, variant, color, category, imei, qa, condition, base_price, quote, expected_price, assigned_vendor_id, fulfilment, stage, vendor_payment_status, pickup_address, pickup_pincode)
        VALUES ($1,'SELL_TO_AB','Raj','9876543210','Phone','128','Black','SMARTPHONE','123456789012345','{}','GOOD',1,1,1,$2,'PICKUP','PICKUP_REQUESTED','NONE','5 Park St, Kolkata, West Bengal, 700016','700016') RETURNING id`, ['SR' + rand(), U.a.v]).catch((e) => ({ err: e }))
      if (r.err) return console.warn('sell fixture skipped:', r.err.message)
      await expect(courier.book('sell', r.id, { vendorId: U.a.v })).rejects.toMatchObject({ code: 'DIRECT_DEAL' })
    })
    it('a repair cannot be booked back to the customer while money is due, or picked up before it is accepted', async () => {
      const r = await one(`INSERT INTO repair_requests (code, channel, customer_name, customer_phone, assigned_vendor_id, fulfilment, status, approved_total, amount_paid, pickup_address, customer_pincode, customer_city)
        VALUES ($1,'B2C','Meera','9876543210',$2,'PICKUP_DELIVERY','READY_FOR_DELIVERY',1500,500,'8 Hill Rd, Pune','411001','Pune') RETURNING id`, ['RP' + rand(), U.a.v]).catch((e) => ({ err: e }))
      if (r.err) return console.warn('repair fixture skipped:', r.err.message)
      await expect(courier.book('repair', r.id, { vendorId: U.a.v, leg: 'FORWARD' })).rejects.toMatchObject({ code: 'PAYMENT_PENDING' })
      await expect(courier.book('repair', r.id, { vendorId: U.a.v, leg: 'REVERSE' })).rejects.toMatchObject({ code: 'NOT_READY' })
    })
  })

  it('a second order for the same shop and day rides on the first pickup request; a changed address edits the Delhivery location', async () => {
    const mk = async () => {
      const o = await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, payment_method, payment_status) VALUES ($1,$2,'[]',1,1,$3,'ONLINE','PAID') RETURNING id`, ['ON-' + rand(), U.cust, JSON.stringify({ name: 'P', phone: '9876543210', address_line1: 'a', city: 'c', state: 's', pincode: '400001' })])
      return (await one(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status) VALUES ($1,$2,$3,$4,'CONFIRMED') RETURNING id`, [o.id, 'SO-' + rand(), U.b.v, U.b.s])).id
    }
    const [x, y] = [await mk(), await mk()]
    for (const id of [x, y]) { await courier.book('seller', id, { vendorId: U.b.v }); await courier.label('seller', id, { vendorId: U.b.v }) }
    const calls = fake.schedulePickup.mock.calls.length
    await courier.requestPickup('seller', x, { vendorId: U.b.v, date: '2099-02-02' })
    const second = await courier.requestPickup('seller', y, { vendorId: U.b.v, date: '2099-02-02' })
    expect(fake.schedulePickup.mock.calls.length).toBe(calls + 1)   // only one call to Delhivery
    expect(second.pickupRequested).toBe(true)
    // address change → edit, not create
    fake.registerPickupLocation.mockClear()
    await q(`UPDATE shops SET address_line1 = '99 New Road' WHERE id = $1`, [U.b.s])
    const z = await mk()
    await courier.book('seller', z, { vendorId: U.b.v })
    expect(fake.registerPickupLocation).toHaveBeenCalledWith(expect.objectContaining({ address: expect.stringContaining('99 New Road') }), { update: true })
  })

  it('reads a real saved address (camelCase, no name or phone) and takes the name and phone from the user', async () => {
    const o = await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, payment_method, payment_status) VALUES ($1,$2,'[]',1000,1000,$3,'ONLINE','PAID') RETURNING id`,
      ['ON-' + rand(), U.cust, JSON.stringify({ id: 'x', city: 'New Delhi', label: 'Other', state: 'Delhi', pincode: '110085', landmark: null, addressLine1: 'Clove Dental Clinic, Sector 3 Rohini', addressLine2: 'e22, Sector 5' })])
    const so = (await one(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status) VALUES ($1,$2,$3,$4,'CONFIRMED') RETURNING id`, [o.id, 'SO-' + rand(), U.a.v, U.a.s])).id
    await courier.book('seller', so, { vendorId: U.a.v })
    const c = fake.createShipment.mock.calls.at(-1)[0].consignee
    expect(c).toMatchObject({ name: 'Buyer', pin: '110085', city: 'New Delhi', state: 'Delhi' })
    expect(c.address).toContain('Clove Dental Clinic')
    expect(c.address).toContain('e22, Sector 5')
    expect(c.phone).toHaveLength(10)
  })
})

d('Delhivery moves the order by itself (real database)', () => {
  let q, courier, pool
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const one = async (sql, p) => (await q(sql, p)).rows[0]

  beforeAll(async () => {
    const db = await import('../../src/config/database.js')
    q = db.query; pool = db.pool
    courier = await import('../../src/modules/courier-bookings/courier-bookings.service.js')
    let n = Math.floor(Math.random() * 1e9)
    courier.__setAdapterFactory(async () => ({ settings: { mode: 'TEST' }, adapter: {
      registerPickupLocation: async () => ({}), checkServiceability: async () => ({ serviceable: true }),
      createShipment: async () => { n++; return { awb: `A${n}`, trackingUrl: `https://t/A${n}` } },
      trackShipment: async () => ({ status: 'PICKED_UP', providerStatus: 'In Transit', events: [] }),
    } }))
  })

  const sellerOrder = async () => {
    const v = (await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ('Auto',$1,$2,$3,'ACTIVE') RETURNING id`, ['au-' + rand(), `a${rand()}@t.io`, '64' + rand()])).id
    const s = (await one(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, phone, vendor_id) VALUES ('Auto',$1,$2,'1 Road','Pune','MH','411001',18.5,73.8,'9876500000',$3) RETURNING id`, ['au-' + rand(), 'A' + rand().slice(0, 8), v])).id
    const cu = (await one(`INSERT INTO users (phone, name, role) VALUES ($1,'Buyer','CUSTOMER') RETURNING id`, ['4' + rand()])).id
    const o = await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, payment_method, payment_status) VALUES ($1,$2,'[]',1000,1000,$3,'ONLINE','PAID') RETURNING id`,
      ['ON-' + rand(), cu, JSON.stringify({ name: 'P', phone: '9876543210', address_line1: 'x', city: 'Mumbai', state: 'MH', pincode: '400001' })])
    const so = (await one(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status, item_subtotal) VALUES ($1,$2,$3,$4,'PACKED',1000) RETURNING id`, [o.id, 'SO-' + rand(), v, s])).id
    return { so, order: o.id }
  }
  const state = async (x) => one(`SELECT so.status so, o.status parent, sh.status shipment FROM seller_orders so JOIN orders o ON o.id = so.order_id JOIN shipments sh ON sh.seller_order_id = so.id WHERE so.id = $1`, [x.so])

  it('pickup → shipped, out for delivery → delivered, with no button and no duplicates', async () => {
    const x = await sellerOrder()
    const b = await courier.book('seller', x.so, {})
    await courier.refreshBooking('seller', x.so, 'FORWARD')
    expect(await state(x)).toEqual({ so: 'SHIPPED', parent: 'SHIPPED', shipment: 'PICKED_UP' })
    const count = async () => (await one(`SELECT count(*)::int n FROM shipment_events e JOIN shipments s ON s.id = e.shipment_id WHERE s.seller_order_id = $1`, [x.so])).n
    const before = await count()
    await courier.refreshBooking('seller', x.so, 'FORWARD')
    expect(await count()).toBe(before)
    // the dashboard's "refresh" on the order page goes the same way
    const ship = new (await import('../../src/modules/shipping/shipping.service.js')).ShippingService()
    await ship.updateProviderSettings('DELHIVERY', { apiKey: 'k', enabled: true, mode: 'TEST' })
    const shId = (await one('SELECT id FROM shipments WHERE seller_order_id = $1', [x.so])).id
    await ship.trackShipment(shId); await ship.trackShipment(shId)
    expect(await count()).toBe(before)
    await courier.applyScan({ awb: b.awb, status: 'OUT_FOR_DELIVERY', providerStatus: 'Dispatched' })
    expect((await state(x)).so).toBe('OUT_FOR_DELIVERY')
    await courier.applyScan({ awb: b.awb, status: 'DELIVERED', providerStatus: 'Delivered' })
    expect(await state(x)).toEqual({ so: 'DELIVERED', parent: 'DELIVERED', shipment: 'DELIVERED' })
    await courier.applyScan({ awb: b.awb, status: 'RTO', providerStatus: 'RTO' })
    expect((await state(x)).so).toBe('DELIVERED')
  })

  it('reads reverse-pickup and return-to-origin scans correctly', async () => {
    const { mapDelhiveryStatus: m } = await import('../../src/modules/shipping/providers/delhivery.adapter.js')
    expect(m('Dispatched', 'PP', { reverse: true })).toBe('ASSIGNED')
    expect(m('Scheduled', 'PP', { reverse: true })).toBe('ASSIGNED')
    expect(m('In Transit', 'PU', { reverse: true })).toBe('IN_TRANSIT')
    expect(m('Dispatched', 'RT')).toBe('RTO')
    expect(m('Dispatched', 'UD')).toBe('OUT_FOR_DELIVERY')
  })

  const shop = async () => {
    const v = (await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ('Flow',$1,$2,$3,'ACTIVE') RETURNING id`, ['fl-' + rand(), `f${rand()}@t.io`, '63' + rand()])).id
    await one(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, phone, vendor_id) VALUES ('Flow',$1,$2,'1 Road','Pune','MH','411001',18.5,73.8,'9876500000',$3) RETURNING id`, ['fl-' + rand(), 'F' + rand().slice(0, 8), v])
    return v
  }

  it('demand (B2B) order: link saved at booking, dispatched and delivered by itself', async () => {
    const seller = await shop(); const buyer = await shop()
    const rq = (await one(`INSERT INTO b2b_requirements (requirement_number, title, product_name, quantity_needed, response_deadline) VALUES ($1,'t','Phone',1,NOW()+INTERVAL '1 day') RETURNING id`, ['R' + rand()])).id
    const qt = (await one(`INSERT INTO b2b_quotes (requirement_id, seller_vendor_id, quantity_offered, unit_price) VALUES ($1,$2,1,500) RETURNING id`, [rq, seller])).id
    const id = (await one(`INSERT INTO b2b_orders (order_number, requirement_id, quote_id, seller_vendor_id, buyer_vendor_id, quantity, unit_price, subtotal, status, payment_status) VALUES ($1,$2,$3,$4,$5,1,500,500,'PAID','ESCROW_HELD') RETURNING id`, ['B' + rand(), rq, qt, seller, buyer])).id
    await q(`UPDATE b2b_orders SET seller_invoice_url = 'x' WHERE id = $1`, [id]).catch(() => {})
    await q(`INSERT INTO courier_bookings (order_kind, order_id, leg, mode, awb, client_order_ref, pickup_location, tracking_url) VALUES ('b2b',$1,'FORWARD','TEST',$2,'r','p','https://t/1')`, [id, 'B' + rand()])
    const sync = await import('../../src/modules/courier-bookings/courier-sync.js')
    const bk = await one(`SELECT * FROM courier_bookings WHERE order_id = $1`, [id])
    await sync.recordTracking(bk)
    expect(await one('SELECT awb, tracking_url, status FROM b2b_orders WHERE id = $1', [id])).toEqual({ awb: bk.awb, tracking_url: 'https://t/1', status: 'PAID' })
    await courier.applyScan({ awb: bk.awb, status: 'DELIVERED', providerStatus: 'Delivered' })
    expect((await one('SELECT status FROM b2b_orders WHERE id = $1', [id])).status).toBe('DELIVERED')
  })

  it('repair pickup and repair delivery move by themselves', async () => {
    const v = await shop()
    const cu = (await one(`INSERT INTO users (phone, name, role) VALUES ($1,'C','CUSTOMER') RETURNING id`, ['3' + rand()])).id
    const mk = async (status, leg) => {
      const id = (await one(`INSERT INTO repair_requests (code, channel, customer_name, customer_phone, user_id, assigned_vendor_id, fulfilment, status, flow) VALUES ($1,'B2C','C','9876543210',$2,$3,'PICKUP_DELIVERY',$4,'MARKETPLACE') RETURNING id`, ['RP' + rand(), cu, v, status])).id
      await q(`INSERT INTO repair_items (request_id, line_no, brand, model, problem_category) VALUES ($1,1,'A','B','SCREEN')`, [id])
      const awb = 'P' + rand()
      const bk = await one(`INSERT INTO courier_bookings (order_kind, order_id, leg, mode, awb, client_order_ref, pickup_location, tracking_url) VALUES ('repair',$1,$2,'TEST',$3,'r','p','https://t/2') RETURNING *`, [id, leg, awb])
      const sync = await import('../../src/modules/courier-bookings/courier-sync.js')
      await sync.recordTracking(bk)
      return { id, awb }
    }
    const kinds = async (id) => (await q('SELECT kind FROM repair_events WHERE request_id = $1 ORDER BY id', [id])).rows.map((r) => r.kind)
    const a = await mk('ACCEPTED', 'REVERSE')
    expect(await kinds(a.id)).toContain('PICKUP_CREATED')
    const market = await import('../../src/modules/repairs/repairs.market.js')
    await market.createPickup({ kind: 'ADMIN', userId: null }, a.id, { partner: 'DELHIVERY', bookingId: a.awb })   // the app's "Done"
    expect((await kinds(a.id)).filter((k) => k === 'PICKUP_CREATED')).toHaveLength(1)
    await courier.applyScan({ awb: a.awb, status: 'PICKED_UP', providerStatus: 'In Transit' })
    expect(await kinds(a.id)).toContain('PICKED_UP')
    const b = await mk('FAILED', 'FORWARD')
    expect(await kinds(b.id)).toContain('DELIVERY_CREATED')
    await courier.applyScan({ awb: b.awb, status: 'OUT_FOR_DELIVERY', providerStatus: 'Dispatched' })
    expect(await kinds(b.id)).toContain('OUT_FOR_DELIVERY')
    await courier.applyScan({ awb: b.awb, status: 'DELIVERED', providerStatus: 'Delivered' })
    expect((await one('SELECT status FROM repair_requests WHERE id = $1', [b.id])).status).toBe('COMPLETED')
  })

  it('sell pickup and customer return move by themselves', async () => {
    const v = await shop()
    const sync = await import('../../src/modules/courier-bookings/courier-sync.js')
    const sid = (await one(`INSERT INTO sell_requests (code, type, customer_name, customer_phone, model_name, variant, color, category, imei, qa, condition, base_price, quote, expected_price, assigned_vendor_id, fulfilment, stage, vendor_payment_status, pickup_address, pickup_pincode)
      VALUES ($1,'SELL_TO_AB','S','9876543210','M','v','c','SMARTPHONE',$2,'{}','GOOD',1,1,1,$3,'PICKUP','PICKUP_REQUESTED','HELD','a','400001') RETURNING id`, ['SL' + rand(), '3567' + rand() + '12', v])).id
    const awb = 'S' + rand()
    const bk = await one(`INSERT INTO courier_bookings (order_kind, order_id, leg, mode, awb, client_order_ref, pickup_location, tracking_url) VALUES ('sell',$1,'REVERSE','TEST',$2,'r','p','https://t/3') RETURNING *`, [sid, awb])
    await q(`UPDATE sell_settings SET require_vendor_funding = false`).catch(() => {})
    await sync.recordTracking(bk)
    await courier.applyScan({ awb, status: 'IN_TRANSIT', providerStatus: 'In Transit' })
    expect((await one('SELECT stage FROM sell_requests WHERE id = $1', [sid])).stage).toBe('IN_TRANSIT')
    await courier.applyScan({ awb, status: 'DELIVERED', providerStatus: 'DTO' })
    expect((await one('SELECT status FROM sell_pickups WHERE request_id = $1', [sid])).status).toBe('RECEIVED')

    const cu = (await one(`INSERT INTO users (phone, name, role) VALUES ($1,'R','CUSTOMER') RETURNING id`, ['2' + rand()])).id
    const o = (await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, payment_method, payment_status) VALUES ($1,$2,'[]',1,1,'{}','ONLINE','PAID') RETURNING id`, ['ON-' + rand(), cu])).id
    const rid = (await one(`INSERT INTO refund_requests (order_id, customer_id, reason, status, scope, refund_destination, computed_amount) VALUES ($1,$2,'other','PENDING','FULL_ORDER','WALLET',1) RETURNING id`, [o, cu])).id
    const rawb = 'R' + rand()
    const rb = await one(`INSERT INTO courier_bookings (order_kind, order_id, leg, mode, awb, client_order_ref, pickup_location, tracking_url) VALUES ('return',$1,'REVERSE','TEST',$2,'r','p','https://t/4') RETURNING *`, [rid, rawb])
    await sync.recordTracking(rb)
    await courier.applyScan({ awb: rawb, status: 'PICKED_UP', providerStatus: 'In Transit' })
    expect((await one('SELECT status FROM refund_pickups WHERE refund_request_id = $1', [rid])).status).toBe('PICKED_UP')
  })

  afterAll(async () => { courier?.__setAdapterFactory(null); await pool?.end() })
})
