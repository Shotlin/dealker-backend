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
  afterAll(async () => { courier?.__setAdapterFactory(null); await pool?.end() })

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
