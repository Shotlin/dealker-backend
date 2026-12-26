/**
 * Vendor demand flow (migration 207) — HTTP layer + real Postgres.
 *
 *   DEMAND_TEST_DB=1 DB_HOST=localhost DB_PORT=5434 DB_NAME=demand_scratch DB_USER=… DB_PASSWORD=… REDIS_PORT=6380 \
 *   npx vitest run tests/integration/demand-flow.integration.test.js
 * The target database must already be fully migrated.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { usedPhoneFields } from './imei-helper.js'
import { recordImeis } from './imei-helper.js'
import jwt from 'jsonwebtoken'

const d = process.env.DEMAND_TEST_DB ? describe : describe.skip
/** The seller has downloaded every shipping label (required before a pickup / dispatch). */
const labelsDone = async (q, id) => {
  const { listLabels } = await import('../../src/modules/order-labels/order-labels.service.js')
  await recordImeis('b2b', id)
  for (const l of (await listLabels('b2b', id, null)).labels) await q(`INSERT INTO order_label_downloads (order_kind, order_id, label_key) VALUES ('b2b',$1,$2) ON CONFLICT DO NOTHING`, [id, l.key])
}

d('vendor demand flow (real database)', () => {
  let app, q, listings, defaultQc
  const deviceOffer = (listing, quantity, unitPrice) => {
    const unitNos = Array.from({ length: quantity }, (_, i) => i + 1)
    return { listingId: listing.id, quantity, unitNos, devicePrices: unitNos.map((unitNo) => ({ unitNo, unitPrice })) }
  }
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
    Object.assign(process.env, { JWT_ACCESS_SECRET: 'x'.repeat(64), JWT_REFRESH_SECRET: 'y'.repeat(64), NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000' })
    q = (await import('../../src/config/database.js')).query
    defaultQc = (await import('../../src/modules/listing-units/units.service.js')).defaultQc
    listings = (await import('../../src/modules/listings/listings.service.js')).listingsService
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    await app.ready()
    V.buyer = await mkVendor('Demand Buyer')
    V.sellerA = await mkVendor('Seller A (has stock)')
    V.sellerB = await mkVendor('Seller B (no stock)')
    V.sellerC = await mkVendor('Seller C (Pro only)')
    V.listingA = await mkListing(V.sellerA, { batteryHealth: 88 })
    V.listingC = await mkListing(V.sellerC, { name: `${model} Pro` })
    // The database may hold demand from earlier runs, so counts are asserted as changes from this baseline.
    V.s0 = { A: (await call(V.sellerA, 'GET', '/demand/summary')).body.data, B: (await call(V.sellerB, 'GET', '/demand/summary')).body.data }
  }, 90000)
  afterAll(async () => { await app?.close() })

  const post = (over = {}) => call(V.buyer, 'POST', '/requirements', {
    productName: `${model} 128GB`, brand, quantity: 50, targetPrice: 29000, targetPriceMax: 30000, minBatteryHealth: 85, displayPref: 'ORIGINAL',
    conditionPref: 'USED_OR_REFURBISHED', fulfilmentPref: 'ANY', deliveryCity: 'Delhi NCR', responseDeadline: inDays(2), isUrgent: true,
    description: 'Good working condition.', ...over,
  })

  it('stores what the buyer asked for, derives storage + model key, and validates the rest', async () => {
    const res = await post()
    expect(res.status).toBe(201)
    V.req = res.body.data
    expect(V.req).toMatchObject({ storage: '128GB', target_price_max: '30000.00', min_battery_health: 85, display_pref: 'ORIGINAL', is_urgent: true, fulfilment_pref: 'ANY' })
    expect(V.req.model_key).toBe(`${model.toLowerCase().replace(`${brand.toLowerCase()} `, '')}`)

    expect((await post({ targetPriceMax: 100 })).body.message).toMatch(/Maximum price cannot be lower/)
    expect((await post({ minBatteryHealth: 150 })).status).toBe(400)
    expect((await post({ displayPref: 'SHINY' })).status).toBe(400)
    expect((await post({ responseDeadline: inDays(-1) })).body.message).toMatch(/future/)
  })

  it('the vendor holding matching stock gets a personal alert; the Pro-only vendor and the stock-less vendor get the generic one', async () => {
    const title = async (v) => (await q(`SELECT title, body, data FROM notifications WHERE user_id=$1 AND type='B2B' ORDER BY created_at DESC LIMIT 1`, [v.userId])).rows[0]
    const a = await title(V.sellerA)
    expect(a.title).toMatch(/^Match found: you have 6 ×/)
    expect(a.data).toMatchObject({ requirementId: V.req.id, match: true, matchStock: 6 })
    expect((await title(V.sellerB)).title).toBe('Urgent buying requirement')
    expect((await title(V.sellerC)).title).toBe('Urgent buying requirement') // "X13 Pro" is a different phone
    expect(await title(V.buyer)).toBeUndefined()                              // the poster is never notified of their own post
  })

  it('shows demand to sellers: new / matched counts, and "Match Found" with what they can supply and earn', async () => {
    const s = (await call(V.sellerA, 'GET', '/demand/summary')).body.data
    expect([s.open - V.s0.A.open, s.new - V.s0.A.new, s.matched - V.s0.A.matched, s.urgent - V.s0.A.urgent]).toEqual([1, 1, 1, 1])
    const sb = (await call(V.sellerB, 'GET', '/demand/summary')).body.data
    expect([sb.open - V.s0.B.open, sb.new - V.s0.B.new, sb.matched - V.s0.B.matched]).toEqual([1, 1, 0])

    const list = (await call(V.sellerA, 'GET', `/requirements?scope=matched&search=${brand}`)).body
    expect(list.data.map((r) => r.id)).toEqual([V.req.id])
    expect(list.data[0]).toMatchObject({ tags: ['URGENT', 'BULK'], my_match: { level: 'EXACT', stock: 6 }, viewed: false })
    expect((await call(V.sellerB, 'GET', `/requirements?scope=matched&search=${brand}`)).body.data).toEqual([])
    expect(list.data[0].quote_count).toBeUndefined() // quotes are sealed from other vendors

    const m = (await call(V.sellerA, 'GET', `/requirements/${V.req.id}/match`)).body.data
    expect(m).toMatchObject({ level: 'EXACT', totalStock: 6, canSupply: 6, remaining: 50, commissionPercent: 10 })
    expect(m.listings).toHaveLength(1)
    expect(m.listings[0]).toMatchObject({ id: V.listingA.id, level: 'EXACT', stock: 6, battery_health: 88, suggested_price: 29500, storage: '128GB' })
    expect(m.suggested).toMatchObject({ listingId: V.listingA.id, unitPrice: 29500, quantity: 6 })
  })

  it('a requirement is "new" until the vendor opens it; "Not interested" hides it', async () => {
    expect((await call(V.sellerA, 'GET', `/requirements/${V.req.id}`)).status).toBe(200)
    expect((await call(V.sellerA, 'GET', '/demand/summary')).body.data.new).toBe(V.s0.A.new)
    expect((await call(V.sellerA, 'GET', `/requirements?scope=open&search=${brand}`)).body.data[0].viewed).toBe(true)

    expect((await call(V.sellerB, 'POST', `/requirements/${V.req.id}/dismiss`)).status).toBe(200)
    expect((await call(V.sellerB, 'GET', `/requirements?scope=open&search=${brand}`)).body.data).toEqual([])
    expect((await call(V.sellerB, 'GET', '/demand/summary')).body.data.open).toBe(V.s0.B.open)
  })

  it('an offer goes Pending → Viewed when the buyer opens it, and counts under the right tab', async () => {
    const bad = await call(V.sellerA, 'POST', `/requirements/${V.req.id}/quote`, deviceOffer(V.listingA, 99, 29500))
    expect(bad.status).toBe(400)
    const stranger = await call(V.sellerA, 'POST', `/requirements/${V.req.id}/quote`, deviceOffer(V.listingC, 6, 29500))
    expect(stranger.status).toBe(400)

    const ok = await call(V.sellerA, 'POST', `/requirements/${V.req.id}/quote`, { ...deviceOffer(V.listingA, 6, 29500), condition: 'REFURBISHED', deliveryDays: 2, note: 'Box packed' })
    expect(ok.status).toBe(200)
    V.quoteA = ok.body.data
    expect((await call(V.sellerA, 'GET', '/requirements?scope=quoted&tab=pending')).body.data[0]).toMatchObject({ offer_state: 'PENDING', id: V.req.id })
    expect((await call(V.sellerA, 'GET', '/demand/summary')).body.data.offers).toMatchObject({ active: 1, pending: 1, closed: 0 })
    expect((await call(V.sellerA, 'GET', `/requirements?scope=new&search=${brand}`)).body.data).toEqual([]) // already quoted

    V.listingB = await mkListing(V.sellerB, { stock: 20 })
    const sellerB = await call(V.sellerB, 'POST', `/requirements/${V.req.id}/quote`, { ...deviceOffer(V.listingB, 20, 29800), condition: 'REFURBISHED' })
    expect(sellerB.status).toBe(200)
    V.quoteB = sellerB.body.data

    const detail = (await call(V.buyer, 'GET', `/requirements/${V.req.id}`)).body.data
    expect(detail.quotes.map((x) => x.seller_name)).toEqual(['Seller A (has stock)', 'Seller B (no stock)']) // cheapest first
    expect(detail.quotes[0]).toMatchObject({ seller_city: 'Delhi', quantity_offered: 6 })
    expect((await call(V.sellerA, 'GET', '/requirements?scope=quoted&tab=active')).body.data[0].offer_state).toBe('VIEWED')
    // Changing the price makes the buyer look again.
    await call(V.sellerA, 'POST', `/requirements/${V.req.id}/quote`, { ...deviceOffer(V.listingA, 6, 29400), condition: 'REFURBISHED' })
    expect((await call(V.sellerA, 'GET', '/requirements?scope=quoted&tab=active')).body.data[0].offer_state).toBe('PENDING')
    await call(V.buyer, 'GET', `/requirements/${V.req.id}`)
  })

  it('both sides accepted: the buyer can pay at once, no commission on the order, and nothing ships before it is paid', async () => {
    const award = await call(V.buyer, 'POST', `/requirements/${V.req.id}/award`, { selections: [{ quoteId: V.quoteA.id, quantity: 6 }, { quoteId: V.quoteB.id, quantity: 14 }] })
    expect(award.status).toBe(200)
    V.orders = award.body.data
    expect((await call(V.sellerA, 'GET', '/demand/summary')).body.data.offers.accepted).toBe(1)
    const rows = (await q(`SELECT status, payment_status, direct, commission_amount, seller_payable, subtotal FROM b2b_orders WHERE requirement_id=$1`, [V.req.id])).rows
    expect(rows).toHaveLength(2)
    expect(rows.every((o) => o.direct && o.status === 'PENDING_PAYMENT' && o.payment_status === 'UNPAID' && Number(o.commission_amount) === 0 && Number(o.seller_payable) === Number(o.subtotal))).toBe(true)
    expect((await q(`SELECT status, quantity_awarded FROM b2b_requirements WHERE id=$1`, [V.req.id])).rows[0]).toMatchObject({ status: 'OPEN', quantity_awarded: 20 }) // 20 of 50 units bought
    expect((await q(`SELECT COUNT(*)::int n FROM settlement_ledger WHERE vendor_id=$1 AND reason_code='B2B_PURCHASE'`, [V.buyer.id])).rows[0].n).toBe(0)
    const orderA = V.orders.find((o) => o.seller_vendor_id === V.sellerA.id)
    const orderB = V.orders.find((o) => o.seller_vendor_id === V.sellerB.id)
    expect((await call(V.sellerA, 'POST', `/orders/${orderA.id}/status`, { status: 'PACKED' })).status).toBe(409)       // not paid yet
    expect((await call(V.buyer, 'GET', `/orders/${orderA.id}`)).body.data.seller.phone).toBeUndefined()
    const work = async (v) => (await app.inject({ method: 'GET', url: '/api/v1/manage/pending-work', headers: hdr(v) })).json().data
    expect((await work(V.buyer)).items.filter((x) => x.target === 'DEMAND_PAY')).toHaveLength(2)
    expect((await work(V.buyer)).items[0]).toMatchObject({ tone: 'PAY', action: 'Pay now', id: V.req.id })

    // seller B's order is one from before "pay first": running, without money held by Dealkr
    await q(`UPDATE b2b_orders SET status='PAID', paid_at=NOW() WHERE id=$1`, [orderB.id])
    expect((await call(V.buyer, 'POST', `/requirements/${V.req.id}/pay`, { method: 'WALLET' })).body).toMatchObject({ code: 'INSUFFICIENT_WALLET', required: 6 * 29400 })
    await credit(V.buyer, 6 * 29400)
    V.buyerBefore = await balance(V.buyer)
    expect((await call(V.buyer, 'POST', `/requirements/${V.req.id}/pay`, { method: 'WALLET', partial: true })).status).toBe(200)   // "partial" is ignored: always in full
    expect(await balance(V.buyer)).toBe(V.buyerBefore - 6 * 29400)
    expect((await q(`SELECT status, payment_status, balance_due::float AS due FROM b2b_orders WHERE id=$1`, [orderA.id])).rows[0]).toEqual({ status: 'PAID', payment_status: 'ESCROW_HELD', due: 0 })
    expect((await work(V.sellerA)).items.some((x) => x.target === 'DEMAND_ORDER' && x.id === orderA.id && x.action === 'Send it')).toBe(true)
    expect((await call(V.buyer, 'GET', `/orders/${orderA.id}`)).body.data.seller.phone).toBeTruthy()
  })

  it('fulfilment: pickup needs a slot, courier needs an AWB; the buyer cannot confirm delivery without checking devices', async () => {
    const orderA = V.orders.find((o) => o.seller_vendor_id === V.sellerA.id)
    const orderB = V.orders.find((o) => o.seller_vendor_id === V.sellerB.id)
    await q(`UPDATE b2b_orders SET invoice_file_path='test-invoice.pdf' WHERE id=ANY($1)`, [[orderA.id, orderB.id]])
    expect((await call(V.sellerA, 'POST', `/orders/${orderA.id}/status`, { status: 'DISPATCHED', fulfilmentType: 'PICKUP' })).body.message).toMatch(/pickup date/)
    expect((await call(V.sellerB, 'POST', `/orders/${orderB.id}/status`, { status: 'DISPATCHED' })).body.message).toMatch(/Courier name/)
    expect((await call(V.sellerA, 'POST', `/orders/${orderB.id}/status`, { status: 'PACKED' })).status).toBe(404) // not their order

    expect((await call(V.sellerA, 'POST', `/orders/${orderA.id}/status`, { status: 'PACKED' })).status).toBe(200)
    const slot = new Date(Date.now() + 86400000).toISOString()
    expect((await call(V.sellerA, 'POST', `/orders/${orderA.id}/status`, { status: 'DISPATCHED', fulfilmentType: 'PICKUP', pickupAt: slot })).body.code).toBe('LABELS_REQUIRED') // the IMEIs were recorded at listing time, so packing does not ask for them again
    await recordImeis('b2b', orderA.id)
    expect((await call(V.sellerA, 'POST', `/orders/${orderA.id}/status`, { status: 'DISPATCHED', fulfilmentType: 'PICKUP', pickupAt: slot })).body.code).toBe('LABELS_REQUIRED')
    await labelsDone(q, orderA.id); await labelsDone(q, orderB.id)
    expect((await call(V.sellerA, 'POST', `/orders/${orderA.id}/status`, { status: 'DISPATCHED', fulfilmentType: 'PICKUP', pickupAt: slot, pickupNote: 'Ask for Raj' })).status).toBe(200)
    expect((await call(V.sellerB, 'POST', `/orders/${orderB.id}/status`, { status: 'DISPATCHED', courierName: 'Blue Dart', awb: 'BD123', trackingUrl: 'https://t.test/BD123' })).status).toBe(200)

    const view = (await call(V.buyer, 'GET', `/orders/${orderA.id}`)).body.data
    expect(view.order).toMatchObject({ status: 'DISPATCHED', fulfilment_type: 'PICKUP', pickup_note: 'Ask for Raj', direct: true })
    expect(view.seller).toMatchObject({ name: 'Seller A (has stock)', city: 'Delhi', address: '12 MG Road' })
    expect(view.events.map((e) => e.type)).toEqual(expect.arrayContaining(['POSTED', 'AWARDED', 'PACKED', 'DISPATCHED']))
    expect((await call(V.sellerB, 'GET', `/orders/${orderA.id}`)).status).toBe(404) // a stranger sees nothing
    expect((await call(V.buyer, 'GET', '/orders?role=buying&bucket=active')).body.data).toHaveLength(2)
    expect((await call(V.sellerA, 'POST', `/orders/${orderA.id}/status`, { status: 'DELIVERED' })).status).toBe(409) // buyer confirms by checking devices
    expect((await call(V.buyer, 'POST', `/orders/${orderA.id}/receive`, { receivedQuantity: 6 })).status).toBe(409)
    expect((await call(V.sellerA, 'POST', `/orders/${orderA.id}/cancel`, { reason: 'changed my mind' })).status).toBe(409) // too late once dispatched
  })

  it('per-device QC: every device needs a result, a price cut needs a lower price and a note', async () => {
    const orderA = V.orders.find((o) => o.seller_vendor_id === V.sellerA.id)
    const list = (await call(V.buyer, 'GET', `/orders/${orderA.id}/devices`)).body.data
    expect(list).toMatchObject({ direct: true, qcStatus: 'NONE' })
    expect(list.devices).toHaveLength(6)
    expect(list.devices[0].listedPrice).toBe(29400)
    const ok = (n) => ({ lineNo: n, result: 'OK' })
    expect((await call(V.sellerA, 'POST', `/orders/${orderA.id}/qc`, { devices: [] })).status).toBe(404) // only the buyer
    expect((await call(V.buyer, 'POST', `/orders/${orderA.id}/qc`, { devices: [1, 2, 3].map(ok) })).status).toBe(422) // all 6 required
    const noNote = await call(V.buyer, 'POST', `/orders/${orderA.id}/qc`, { devices: [1, 2, 3, 4, 5].map(ok).concat([{ lineNo: 6, result: 'PRICE_CUT', price: 20000 }]) })
    expect(noNote.status).toBe(422)
    const higher = await call(V.buyer, 'POST', `/orders/${orderA.id}/qc`, { devices: [1, 2, 3, 4, 5].map(ok).concat([{ lineNo: 6, result: 'PRICE_CUT', price: 31000, note: 'screen' }]) })
    expect(higher.status).toBe(422)
    expect((await q(`SELECT COUNT(*)::int n FROM b2b_order_devices WHERE order_id=$1`, [orderA.id])).rows[0].n).toBe(0) // nothing half-saved
  })

  it('a price cut goes to the seller; accepting pays the seller the agreed amount and gives the buyer the difference back', async () => {
    const orderA = V.orders.find((o) => o.seller_vendor_id === V.sellerA.id)
    const ok = (n) => ({ lineNo: n, result: 'OK' })
    const done = await call(V.buyer, 'POST', `/orders/${orderA.id}/qc`, { devices: [1, 2, 3, 4, 5].map(ok).concat([{ lineNo: 6, result: 'PRICE_CUT', price: 19000, note: 'Cracked screen, 30,000 → 19,000' }]) })
    expect(done.status).toBe(200)
    expect(done.body.data).toMatchObject({ qcStatus: 'SELLER_DECISION' })
    expect(done.body.data.devices[5]).toMatchObject({ result: 'PRICE_CUT', proposedPrice: 19000, sellerDecision: 'NONE' })
    expect((await call(V.buyer, 'POST', `/orders/${orderA.id}/qc`, { devices: [1, 2, 3, 4, 5, 6].map(ok) })).status).toBe(409) // already checked
    expect((await call(V.buyer, 'POST', `/orders/${orderA.id}/pay-direct`, { method: 'UPI', reference: 'UTR123456' })).status).toBe(409) // price not agreed yet
    expect((await q(`SELECT title FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`, [V.sellerA.userId])).rows[0].title).toBe('Buyer checked your devices')

    expect((await call(V.buyer, 'POST', `/orders/${orderA.id}/qc/decision`, { decisions: [{ lineNo: 6, decision: 'ACCEPT' }] })).status).toBe(404) // only the seller
    expect((await call(V.sellerA, 'POST', `/orders/${orderA.id}/qc/decision`, { decisions: [{ lineNo: 1, decision: 'ACCEPT' }] })).status).toBe(422) // device 1 had no cut
    const dec = await call(V.sellerA, 'POST', `/orders/${orderA.id}/qc/decision`, { decisions: [{ lineNo: 6, decision: 'ACCEPT' }] })
    expect(dec.status).toBe(200)
    const total = 5 * 29400 + 19000
    expect(dec.body.data).toMatchObject({ qcStatus: 'AGREED', finalAmount: total })

    const o = (await q(`SELECT status, payment_status, final_amount, released_amount, commission_amount FROM b2b_orders WHERE id=$1`, [orderA.id])).rows[0]
    expect(o).toMatchObject({ status: 'COMPLETED', payment_status: 'RELEASED' })
    expect([Number(o.final_amount), Number(o.released_amount), Number(o.commission_amount)]).toEqual([total, total, 0])
    expect(await balance(V.buyer)).toBe(V.buyerBefore - total)                       // got 10,400 back
    expect(Number((await q(`SELECT balance FROM wallets WHERE user_id=$1`, [V.sellerA.userId])).rows[0].balance)).toBe(total)
    expect((await call(V.buyer, 'POST', `/orders/${orderA.id}/pay-direct`, { method: 'UPI', reference: 'UTR123456' })).body.code).toBe('ALREADY_PAID')
    expect((await q(`SELECT title FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1`, [V.sellerA.userId])).rows[0].title).toBe('Payment released')
  })

  it('an order from before pay-first still works: declined device goes back, the buyer pays the seller directly', async () => {
    const orderB = V.orders.find((o) => o.seller_vendor_id === V.sellerB.id)
    const devs = Array.from({ length: 14 }, (_, i) => ({ lineNo: i + 1, result: 'OK' }))
    devs[0] = { lineNo: 1, result: 'PRICE_CUT', price: 20000, note: 'Dead pixels' }
    devs[1] = { lineNo: 2, result: 'RETURN', note: 'Water damage' }
    devs[2] = { lineNo: 3, result: 'PRICE_CUT', price: 25000, note: 'Dent' }
    const r = await call(V.buyer, 'POST', `/orders/${orderB.id}/qc`, { devices: devs })
    expect(r.status).toBe(200)
    expect(r.body.data.qcStatus).toBe('SELLER_DECISION')
    expect((await call(V.sellerB, 'POST', `/orders/${orderB.id}/qc/decision`, { decisions: [{ lineNo: 1, decision: 'DECLINE' }] })).status).toBe(200)
    expect((await call(V.buyer, 'GET', `/orders/${orderB.id}/devices`)).body.data.qcStatus).toBe('SELLER_DECISION') // still waiting for device 3
    const fin = await call(V.sellerB, 'POST', `/orders/${orderB.id}/qc/decision`, { decisions: [{ lineNo: 3, decision: 'ACCEPT' }] })
    expect(fin.body.data.qcStatus).toBe('AGREED')
    expect(fin.body.data.finalAmount).toBe(11 * 29800 + 25000) // devices 1 and 2 go back
    expect(fin.body.data.devices.filter((d) => d.finalPrice == null).map((d) => d.lineNo)).toEqual([1, 2])
    expect((await call(V.sellerB, 'PUT', `/orders/${orderB.id}/upi`, { upiId: 'bad upi' })).status).toBe(422)
    expect((await call(V.sellerB, 'PUT', `/orders/${orderB.id}/upi`, { upiId: 'seller@okbank' })).status).toBe(200)
    expect((await call(V.sellerB, 'POST', `/orders/${orderB.id}/pay-direct`, { method: 'UPI', reference: 'UTR123456' })).status).toBe(404) // only the buyer pays
    expect((await call(V.buyer, 'POST', `/orders/${orderB.id}/pay-direct`, { method: 'UPI', reference: '12' })).status).toBe(422)
    expect((await call(V.buyer, 'POST', `/orders/${orderB.id}/pay-direct`, { method: 'CASH' })).status).toBe(200) // cash needs no reference
    expect((await q(`SELECT status FROM b2b_orders WHERE id=$1`, [orderB.id])).rows[0].status).toBe('COMPLETED')
  })

  it('every device returned: the buyer gets everything back and the units are open for offers again', async () => {
    const r2 = (await post({ isUrgent: false, quantity: 2 })).body.data
    const stock = await mkListing(V.sellerA, { stock: 2 })
    const q1 = (await call(V.sellerA, 'POST', `/requirements/${r2.id}/quote`, { ...deviceOffer(stock, 2, 30000), condition: 'REFURBISHED' })).body.data
    const [o] = (await call(V.buyer, 'POST', `/requirements/${r2.id}/award`, { selections: [{ quoteId: q1.id, quantity: 2 }] })).body.data
    await credit(V.buyer, 60000)
    const before = await balance(V.buyer)
    expect((await call(V.buyer, 'POST', `/requirements/${r2.id}/pay`, { method: 'WALLET' })).status).toBe(200)
    await q(`UPDATE b2b_orders SET invoice_file_path='x.pdf' WHERE id=$1`, [o.id])
    await call(V.sellerA, 'POST', `/orders/${o.id}/status`, { status: 'PACKED' })
    await labelsDone(q, o.id)
    await call(V.sellerA, 'POST', `/orders/${o.id}/status`, { status: 'DISPATCHED', courierName: 'Porter', awb: 'PT-9', trackingUrl: 'https://t.test/9' })
    const res = await call(V.buyer, 'POST', `/orders/${o.id}/qc`, { devices: [{ lineNo: 1, result: 'RETURN', note: 'Not the model' }, { lineNo: 2, result: 'RETURN', note: 'Locked' }] })
    expect(res.status).toBe(200)
    expect((await q(`SELECT status, qc_status, final_amount FROM b2b_orders WHERE id=$1`, [o.id])).rows[0]).toMatchObject({ status: 'CANCELLED', qc_status: 'AGREED' })
    expect(await balance(V.buyer)).toBe(before)
    expect((await q(`SELECT payment_status FROM b2b_orders WHERE id=$1`, [o.id])).rows[0].payment_status).toBe('REFUNDED')
    expect((await q(`SELECT status, quantity_awarded FROM b2b_requirements WHERE id=$1`, [r2.id])).rows[0]).toMatchObject({ status: 'OPEN', quantity_awarded: 0 })
    expect((await call(V.buyer, 'POST', `/orders/${o.id}/pay-direct`, { method: 'CASH' })).status).toBe(409)
  })

  it('a seller who cannot deliver cancels before dispatch: no money moved, offer withdrawn, units open again', async () => {
    const r3 = (await post({ isUrgent: false, quantity: 10 })).body.data
    const stock = await mkListing(V.sellerA, { stock: 10 })
    const q1 = (await call(V.sellerA, 'POST', `/requirements/${r3.id}/quote`, { ...deviceOffer(stock, 10, 30000), condition: 'REFURBISHED' })).body.data
    const [o] = (await call(V.buyer, 'POST', `/requirements/${r3.id}/award`, { selections: [{ quoteId: q1.id, quantity: 10 }] })).body.data
    const before = await balance(V.buyer)
    expect((await call(V.sellerA, 'POST', `/orders/${o.id}/cancel`, { reason: '' })).status).toBe(400)
    const cancelled = await call(V.sellerA, 'POST', `/orders/${o.id}/cancel`, { reason: 'Stock sold in store' })
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.data.refunded).toBe(0)
    expect(await balance(V.buyer)).toBe(before)
    expect((await q(`SELECT status FROM b2b_orders WHERE id=$1`, [o.id])).rows[0].status).toBe('CANCELLED')
    expect((await q(`SELECT status, quantity_awarded FROM b2b_requirements WHERE id=$1`, [r3.id])).rows[0]).toMatchObject({ status: 'OPEN', quantity_awarded: 0 })
    expect((await q(`SELECT status FROM b2b_quotes WHERE id=$1`, [q1.id])).rows[0].status).toBe('WITHDRAWN')
    expect((await call(V.sellerA, 'POST', `/orders/${o.id}/cancel`, { reason: 'again' })).status).toBe(409)
  })

  it('cancelled after payment: refunded in full; never paid: closed after 48 hours, not after 45 minutes', async () => {
    const units = await import('../../src/modules/listing-units/units.service.js')
    const order = async () => {
      const r = (await post({ isUrgent: false, quantity: 2 })).body.data
      const stock = await mkListing(V.sellerA, { stock: 2 })
      const quote = (await call(V.sellerA, 'POST', `/requirements/${r.id}/quote`, { ...deviceOffer(stock, 2, 30000), condition: 'REFURBISHED' })).body.data
      return { r, o: (await call(V.buyer, 'POST', `/requirements/${r.id}/award`, { selections: [{ quoteId: quote.id, quantity: 2 }] })).body.data[0] }
    }
    const a = await order()
    await credit(V.buyer, 60000)
    const before = await balance(V.buyer)
    await call(V.buyer, 'POST', `/requirements/${a.r.id}/pay`, { method: 'WALLET' })
    expect((await call(V.sellerA, 'POST', `/orders/${a.o.id}/cancel`, { reason: 'Sold in store' })).body.data.refunded).toBe(60000)
    expect(await balance(V.buyer)).toBe(before)

    const b = await order()
    const status = async () => (await q(`SELECT status FROM b2b_orders WHERE id=$1`, [b.o.id])).rows[0].status
    await q(`UPDATE listing_units SET reserved_at = NOW() - INTERVAL '3 hours' WHERE b2b_order_id=$1`, [b.o.id])
    await q(`UPDATE b2b_orders SET payable_at = NOW() - INTERVAL '3 hours' WHERE id=$1`, [b.o.id])
    vi.setSystemTime(Date.now() + 120000); await units.releaseStale()
    expect(await status()).toBe('PENDING_PAYMENT')
    const { remindUnpaid } = await import('../../src/modules/b2b/demand-pay.js')
    await remindUnpaid(); await remindUnpaid()                                       // one reminder, not two
    expect((await q(`SELECT pay_reminders FROM b2b_orders WHERE id=$1`, [b.o.id])).rows[0].pay_reminders).toBe(1)
    await q(`UPDATE b2b_orders SET payable_at = NOW() - INTERVAL '49 hours' WHERE id=$1`, [b.o.id])
    vi.setSystemTime(Date.now() + 240000); await units.releaseStale()
    vi.useRealTimers()
    expect(await status()).toBe('CANCELLED')
    expect((await q(`SELECT status, quantity_awarded FROM b2b_requirements WHERE id=$1`, [b.r.id])).rows[0]).toEqual({ status: 'OPEN', quantity_awarded: 0 })
  })

  it('the dashboard sees demand: funnel, top models and requests nobody answered', async () => {
    const lonely = (await post({ productName: `${brand} Lonely9 64GB`, quantity: 3, isUrgent: false })).body.data
    await q(`UPDATE b2b_requirements SET created_at = NOW() - interval '5 hours' WHERE id=$1`, [lonely.id])
    const { b2b } = await import('../../src/modules/b2b/b2b.service.js')
    const ins = await b2b.demandInsights({ days: 30 })
    expect(ins.funnel.posted).toBeGreaterThanOrEqual(3)
    expect(ins.funnel.quoted).toBeGreaterThanOrEqual(1) // Cancelled sale withdrew the other quote.
    expect(ins.funnel.paid).toBeGreaterThanOrEqual(2)
    expect(ins.funnel.fill_rate).toBeGreaterThan(0)
    const top = ins.topModels.find((t) => t.model === V.req.model_key)
    expect(top).toBeTruthy()
    expect(top.requests).toBeGreaterThanOrEqual(2)
    expect(top.units_needed).toBeGreaterThanOrEqual(60)
    expect(ins.unserved.map((u) => u.id)).toContain(lonely.id)
    expect(ins.reach.vendors_viewed).toBeGreaterThanOrEqual(1)
    const list = await b2b.adminRequirements({ search: brand, limit: 50 })
    expect(list.data[0]).toHaveProperty('view_count')
  })
})
