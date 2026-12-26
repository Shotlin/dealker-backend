/**
 * Courier charges on repairs (customer / shop / Dealkr pays, live or fixed price) and the pickup label in the customer app.
 * Real app over HTTP, real Postgres, fake Delhivery. (Setup copied from the payout test.)
 *   SELL_TEST_DB=1 DB_HOST=… DB_NAME=… npx vitest run tests/integration/repairs-courier-charges.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { readyRepair, recordImeis } from './imei-helper.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jwt from 'jsonwebtoken'

const d = process.env.SELL_TEST_DB ? describe : describe.skip
const C = '/api/v1/repairs'
const M = '/api/v1/manage/repairs'
const ADDRESS = 'A-101, Green Valley Apt, Salt Lake, Kolkata, West Bengal, 700091'
const tomorrow = () => new Date(Date.now() + 86400_000).toISOString()

d('repair courier charges and the customer pickup label', () => {
  let app, q, tmp, courier, awb = Date.now()
  const rate = vi.fn(async ({ reverse }) => (reverse ? 80 : 40))
  const fake = { rate, registerPickupLocation: vi.fn(async () => ({})), checkServiceability: vi.fn(async () => ({ serviceable: true })),
    createShipment: vi.fn(async () => { awb++; return { awb: String(awb), trackingUrl: `https://t.test/${awb}` } }), label: vi.fn(async () => Buffer.from('%PDF-delhivery')) }
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const imei = () => `MK${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`.toUpperCase()
  const call = async (method, url, who, payload) => {
    if (url.endsWith('/create-delivery') && who !== T.cust) await readyRepair(url.split('/').at(-2))
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${who.token}` }, payload })
    let body; try { body = res.json() } catch { body = null }
    return { status: res.statusCode, body, data: body?.data }
  }
  const mkToken = async (role, name) => {
    const { rows } = await q(`INSERT INTO users (phone, name, role) VALUES ($1,$2,$3) RETURNING id, session_version`, [`9${rand()}`, name, role])
    return { id: rows[0].id, token: jwt.sign({ id: rows[0].id, role, session_version: rows[0].session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const mkVendor = async (key, { lat, lng, pincode = '700001', price = null, brand = 'Apple' } = {}) => {
    const n = rand()
    const v = await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [`Shop ${key} ${n}`, `mk-${n}`, `m${n}@x.test`, `7${n}`])
    T[key] = await mkToken('CUSTOMER', `Owner ${key}`)
    T[key].vendorId = v.rows[0].id
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [T[key].vendorId, T[key].id])
    await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, is_active)
             VALUES ($1,$2,$3,'1 Main Rd','Kolkata','WB',$4,$5,$6,$7,TRUE)`, [`Shop ${key}`, `s-${n}`, `B${n.slice(0, 8)}`, pincode, lat, lng, T[key].vendorId])
    if (price) {
      const r = await call('POST', `${M}/market/services/bulk`, T[key], {
        deviceCategory: 'Smartphone', brand, model: 'iPhone 14 Pro', services: [
          { problemCategory: 'SCREEN', partsPrice: price.screenParts, labourPrice: price.screenLabour, estDaysMin: 1, estDaysMax: 2, warrantyDays: 90 },
          { problemCategory: 'BATTERY', partsPrice: price.batParts, labourPrice: 300, estDaysMin: 1, estDaysMax: 1, warrantyDays: 60 },
        ],
      })
      expect(r.status, JSON.stringify(r.body)).toBe(201)
    }
  }
  const body = (extra = {}) => ({
    channel: 'B2C', description: 'Display not working',
    items: [{ brand: 'Apple', model: 'iPhone 14 Pro', imeiSerial: imei(), problemCategories: ['SCREEN'], problemDescription: 'Display not working, touch not responding', warrantyStatus: 'OUT_OF_WARRANTY' }],
    location: { lat: 22.5726, lng: 88.3639, pincode: '700001' }, ...extra,
  })

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-market-'))
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', PRIVATE_UPLOAD_DIR: path.join(tmp, 'private'), UPLOAD_DIR: path.join(tmp, 'public'), REPAIR_NO_NOTIFY: '1' })
    q = (await import('../../src/config/database.js')).query
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    await app.ready()
    await q(`UPDATE repair_settings SET enabled = TRUE, b2c_enabled = TRUE, marketplace_enabled = TRUE, auto_quote_enabled = TRUE, search_radius_km = 15, offer_window_hours = 24,
             max_offers = 12, require_advance = TRUE, advance_pct = 30, tax_pct = 18, platform_commission_pct = 10, default_warranty_days = 90 WHERE id = TRUE`)
    // earlier runs leave vendors behind; park them so only this run's shops are in range
    await q(`UPDATE vendors SET is_active = FALSE WHERE slug LIKE 'mk-%'`)
    courier = await import('../../src/modules/courier-bookings/courier-bookings.service.js')
    courier.__setAdapterFactory(async () => ({ adapter: fake, settings: { mode: 'TEST', enabled: true, api_key: 'k' } }))
    T.admin = await mkToken('ADMIN', 'Admin')
    T.cust = await mkToken('CUSTOMER', 'Rahul Sharma')
    T.other = await mkToken('CUSTOMER', 'Someone Else')
    // A ≈ 1 km, B ≈ 5 km (both near); C is ~600 km away; D is near but sells nothing the customer needs.
    await q(`INSERT INTO wallets (user_id, balance) VALUES ($1, 900000) ON CONFLICT (user_id) DO UPDATE SET balance = 900000`, [T.cust.id])
    await mkVendor('vendA', { lat: 22.5800, lng: 88.3700, price: { screenParts: 3200, screenLabour: 800, batParts: 1500 } })
    await mkVendor('vendB', { lat: 22.6200, lng: 88.3900, price: { screenParts: 2500, screenLabour: 600, batParts: 1200 } })
    await mkVendor('vendC', { lat: 28.6139, lng: 77.2090, pincode: '110001', price: { screenParts: 1000, screenLabour: 100, batParts: 900 } })
    await mkVendor('vendD', { lat: 22.5700, lng: 88.3600 })
  }, 90000)
  afterAll(async () => { courier?.__setAdapterFactory(null); await q?.('UPDATE repair_settings SET courier_charges_enabled = FALSE').catch(() => {}); await q?.('DELETE FROM repair_courier_rules').catch(() => {}); await q?.(`UPDATE deal_fee_settings SET enabled = FALSE WHERE section = 'REPAIR'`).catch(() => {}); await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

  let w
  /** A fresh request with this shop's offer chosen for pickup & delivery. */
  async function book(shop, { courierTotal, addressId, expectStatus = 200 } = {}) {
    w = shop
    const made = await call('POST', C, T.cust, body({ pickupAddress: ADDRESS }))
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    const id = made.data.id
    const offer = (await call('GET', `${C}/${id}/offers`, T.cust)).data.offers.find((o) => o.vendorId === w.vendorId)
    const quote = (await call('GET', `${C}/${id}/offers/${offer.id}/courier-quote`, T.cust)).data
    const sel = await call('POST', `${C}/${id}/offers/${offer.id}/select`, T.cust, {
      fulfilment: 'PICKUP_DELIVERY', pickupAddress: ADDRESS, pickupSlot: tomorrow(), ...(courierTotal === 'none' ? {} : { courierTotal: courierTotal ?? quote.customerTotal }) })
    expect(sel.status, JSON.stringify(sel.body)).toBe(expectStatus)
    return { id, itemId: made.data.items[0].id, total: offer.total, quote, offerId: offer.id, sel }
  }
  const get = async (j, who = T.cust) => (await call('GET', `${who === T.cust ? C : M}/${j.id}`, who)).data
  const legs = async (j) => Object.fromEntries((await q('SELECT * FROM repair_courier_charges WHERE request_id = $1', [j.id])).rows.map((c) => [c.leg, c]))
  const bookParcel = (j, leg, weightGrams = 450) => call('POST', `/api/v1/manage/courier/repair/${j.id}/book`, w, { leg, weightGrams })
  const scan = async (j, l, status) => courier.applyScan({ awb: (await legs(j))[l].awb, status, providerStatus: status })
  const step = async (j, name, payload) => { const r = await call('POST', `${M}/${j.id}/${name}`, w, payload); expect(r.status, `${name}: ${JSON.stringify(r.body)}`).toBe(200); return r.data }
  /** Shop has the phone, repairs it and it is ready to go back. */
  async function repair(j, pay) {
    if (!(await q(`SELECT 1 FROM repair_events WHERE request_id = $1 AND kind = 'PICKED_UP'`, [j.id])).rows[0]) await step(j, 'picked-up')
    await step(j, 'receive'); await step(j, 'confirm-price')
    await pay()                                   // advance
    await step(j, 'start'); await step(j, 'send-to-qc'); await step(j, 'qc', { results: [{ itemId: j.itemId, passed: true }] }); await step(j, 'ready')
  }
  const payApp = (j) => async () => { const r = await call('POST', `${C}/${j.id}/pay/wallet`, T.cust, { idempotencyKey: crypto.randomUUID() }); expect(r.status, JSON.stringify(r.body)).toBe(200) }
  const payCash = (j) => async () => {
    const m = (await get(j, w)).money
    const amount = m.amountPaid < m.advanceRequired ? m.advanceRequired - m.amountPaid : m.amountDue
    await step(j, 'payments', { kind: 'BALANCE', method: 'CASH', amount, idempotencyKey: crypto.randomUUID() })
  }
  async function home(j) { await step(j, 'create-delivery', { partner: 'SELF' }); await step(j, 'out-for-delivery', {}); return step(j, 'deliver') }
  const completeSeller = (id) => q(`INSERT INTO vendor_profiles (vendor_id, legal_name, gstin, address_line1, city, state, pincode) VALUES ($1,'Shop Pvt Ltd','19ABCDE1234F1Z5','1 Main Rd','Kolkata','West Bengal','700001') ON CONFLICT (vendor_id) DO UPDATE SET legal_name = EXCLUDED.legal_name, gstin = EXCLUDED.gstin, address_line1 = EXCLUDED.address_line1, city = EXCLUDED.city, state = EXCLUDED.state, pincode = EXCLUDED.pincode`, [id])
  const wallet = async (who) => Number((await q('SELECT balance FROM wallets WHERE user_id = $1', [who.id])).rows[0]?.balance ?? 0)
  const ledger = async (j) => Object.fromEntries((await q(`SELECT entry_type, SUM(amount)::float AS a FROM settlement_ledger WHERE reference_type = 'REPAIR' AND reference_id = $1 GROUP BY 1`, [j.id])).rows.map((x) => [x.entry_type, x.a]))
  const setRules = async (...rules) => {
    await q('DELETE FROM repair_courier_rules')
    for (const r of rules) { const x = await call('POST', `${M}/config/courier-rules`, T.admin, r); expect(x.status, JSON.stringify(x.body)).toBe(201) }
  }
  const leg = (payer, price = 'FIXED', amount = 100) => ({ payer, price, amount: payer === 'COMPANY' ? 0 : amount })

  it('switched off: nobody is charged and booking works as before', async () => {
    await q('UPDATE repair_settings SET courier_charges_enabled = FALSE')
    await setRules({ name: 'Customer pays', pickup: leg('CUSTOMER'), delivery: leg('CUSTOMER') })
    const j = await book(T.vendA)
    expect(j.quote.customerTotal).toBe(0)
    expect((await get(j)).courierCharges).toBeNull()
    await repair(j, payApp(j))
    expect((await get(j)).money).toMatchObject({ courierCharge: 0, billTotal: j.total, amountDue: j.total - (await get(j)).money.amountPaid })
    const on = await call('PUT', `${M}/config/settings`, T.admin, { courierChargesEnabled: true })
    expect(on.data.courierChargesEnabled).toBe(true)
  })

  it('customer pays both (fixed): shown first, added to the bill, stays with Dealkr, shop gets only the repair', async () => {
    const j = await book(T.vendA)
    expect(j.quote).toEqual({ pickup: { payer: 'CUSTOMER', amount: 100 }, delivery: { payer: 'CUSTOMER', amount: 100 }, customerTotal: 200 })
    expect((await get(j)).money).toMatchObject({ courierCharge: 200, amountDue: 0 })          // nothing can be paid yet
    await repair(j, payApp(j))
    const opt = (await call('GET', `${C}/${j.id}/pay`, T.cust)).data
    expect(opt).toMatchObject({ total: j.total + 200, repairTotal: j.total, courierCharge: 200 })
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'SELF' })).body.code).toBe('PAYMENT_PENDING')
    await payApp(j)()
    expect((await get(j)).money).toMatchObject({ amountDue: 0, amountPaid: j.total + 200, refundable: 0 })
    // a rule change after booking changes nothing here
    await setRules({ name: 'Free', pickup: leg('COMPANY'), delivery: leg('COMPANY') })
    await completeSeller(w.vendorId)
    const before = await wallet(w)
    const fin = await home(j)
    expect(fin.status).toBe('COMPLETED')
    const { rows: [inv] } = await q(`SELECT grand_total::float AS total, notes FROM sales_documents WHERE source_type = 'REPAIR' AND source_id = $1`, [j.id])
    expect(inv.total).toBeCloseTo(j.total, 0)                      // the shop's invoice is for the repair only
    expect(inv.notes).toMatch(/Rs 200 pickup & delivery charge collected by Dealkr/)
    const led = await ledger(j)
    expect(led.GROSS_SALES).toBe(j.total)
    expect(led.LOGISTICS).toBeUndefined()
    expect(await wallet(w)).toBeCloseTo(before + j.total + (led.COMMISSION || 0), 2)
    expect((await get(j)).courierCharges).toEqual({ pickup: { payer: 'CUSTOMER', amount: 100, status: 'PAID' }, delivery: { payer: 'CUSTOMER', amount: 100, status: 'PAID' } })
  })

  it('customer pays but hands the shop cash: the shop passes the courier part on from its wallet', async () => {
    await setRules({ name: 'Customer', pickup: leg('CUSTOMER', 'FIXED', 60), delivery: leg('CUSTOMER', 'FIXED', 40) })
    await q(`INSERT INTO wallets (user_id, balance) VALUES ($1, 1000) ON CONFLICT (user_id) DO UPDATE SET balance = 1000`, [T.vendA.id])
    const j = await book(T.vendA)
    await repair(j, payCash(j)); await payCash(j)()
    await home(j)
    expect(await wallet(w)).toBe(900)
    expect(await ledger(j)).toEqual({ LOGISTICS: -100 })
    // running the settlement again takes nothing more
    const { settleCourierSafe } = await import('../../src/modules/repairs/repairs.courier.js')
    await settleCourierSafe(j.id)
    expect(await wallet(w)).toBe(900)
  })

  it('part in the app, part in cash: Dealkr keeps exactly the courier charge', async () => {
    await q('UPDATE wallets SET balance = 1000 WHERE user_id = $1', [T.vendA.id])
    const j = await book(T.vendA)
    await repair(j, payApp(j)); await payCash(j)()
    const inApp = Number((await q(`SELECT SUM(amount) AS n FROM repair_payments WHERE request_id = $1 AND idempotency_key LIKE 'wallet-%'`, [j.id])).rows[0].n)
    await home(j)
    const led = await ledger(j)
    expect(led.GROSS_SALES).toBeCloseTo(inApp - 100, 2)
    expect(led.LOGISTICS).toBeUndefined()
  })

  it('shop pays both (live Delhivery price at the packed weight), taken after the repair payout', async () => {
    await setRules({ name: 'Shop', pickup: leg('VENDOR', 'LIVE', 90), delivery: leg('VENDOR', 'LIVE', 90) })
    const j = await book(T.vendA)
    expect(j.quote.customerTotal).toBe(0)
    expect((await get(j)).courierCharges.pickup).toEqual({ payer: 'COMPANY', amount: 0, status: 'COVERED' })   // the customer just sees "free"
    const pre = await call('GET', `/api/v1/manage/courier/repair/${j.id}/charge?leg=REVERSE&weightGrams=450`, w)
    expect(pre.data).toEqual({ payer: 'VENDOR', amount: 80 })
    expect((await bookParcel(j, 'REVERSE')).status).toBe(200)
    expect((await legs(j)).PICKUP).toMatchObject({ status: 'DUE', amount: '80.00', courier_cost: '80.00', price_source: 'DELHIVERY', weight_grams: 450 })
    await scan(j, 'PICKUP', 'PICKED_UP')
    await repair(j, payApp(j)); await payApp(j)()
    await recordImeis('repair', j.id)
    expect((await bookParcel(j, 'FORWARD')).status).toBe(200)
    const before = await wallet(w)
    await scan(j, 'DELIVERY', 'OUT_FOR_DELIVERY'); await scan(j, 'DELIVERY', 'DELIVERED')   // Delhivery moves the repair by itself
    expect((await get(j, w)).status).toBe('COMPLETED')
    const led = await ledger(j)
    expect(led.LOGISTICS).toBe(-120)                               // 80 pickup + 40 delivery
    expect(await wallet(w)).toBeCloseTo(before + led.GROSS_SALES + (led.COMMISSION || 0) - 120, 2)
    const v = await get(j, w)
    expect(v.walletPayout).toMatchObject({ courier: 120 })
    expect(v.courierCharges.pickup).toMatchObject({ payer: 'VENDOR', amount: 80, shopPaid: true })
  })

  it('shop pays, everything in cash and an empty wallet: stays due, collected later by the poller', async () => {
    await q('UPDATE wallets SET balance = 10 WHERE user_id = $1', [T.vendA.id])
    const j = await book(T.vendA)
    await bookParcel(j, 'REVERSE'); await scan(j, 'PICKUP', 'PICKED_UP')
    await repair(j, payCash(j)); await payCash(j)()
    await home(j)
    expect(await wallet(w)).toBe(10)
    expect((await legs(j)).PICKUP).toMatchObject({ status: 'DUE', shop_paid_at: null })
    expect((await legs(j)).DELIVERY.status).toBe('NOT_USED')         // it sent its own rider
    const due = (await call('GET', `${M}/courier-charges?status=SHOP_DUE&q=${(await get(j)).code}`, T.admin)).data
    expect(due.summary.shopDue).toBe(80)
    await q('UPDATE wallets SET balance = 500 WHERE user_id = $1', [T.vendA.id])
    const { collectFromShops } = await import('../../src/modules/repairs/repairs.courier.js')
    await Promise.all([collectFromShops(), collectFromShops()])
    expect(await wallet(w)).toBe(420)
  })

  it('shop pays: a parcel Delhivery cancelled or never carried costs the shop nothing', async () => {
    await q('UPDATE wallets SET balance = 1000 WHERE user_id = $1', [T.vendA.id])
    const { collectFromShops } = await import('../../src/modules/repairs/repairs.courier.js')
    const a = await book(T.vendA)
    await bookParcel(a, 'REVERSE'); await scan(a, 'PICKUP', 'CANCELLED')
    expect((await legs(a)).PICKUP).toMatchObject({ status: 'PLANNED', shop_owes: '0.00', courier_cost: null, booking_id: null })
    await repair(a, payCash(a)); await payCash(a)(); await home(a)
    const b = await book(T.vendA)                                    // booked with Delhivery, then the shop sent Porter
    await bookParcel(b, 'REVERSE'); await step(b, 'create-pickup', { partner: 'PORTER', bookingId: 'PRT-9' })
    await repair(b, payCash(b)); await payCash(b)(); await home(b)
    expect((await legs(b)).PICKUP).toMatchObject({ status: 'NOT_USED', shop_owes: '0.00', courier_cost: null })
    const c = await book(T.vendA)                                    // still Delhivery, but no scan has arrived yet
    await bookParcel(c, 'REVERSE')
    await repair(c, payCash(c)); await payCash(c)(); await home(c)
    await collectFromShops()
    expect(await wallet(w)).toBe(1000)
    await scan(c, 'PICKUP', 'DELIVERED')
    await collectFromShops()
    expect(await wallet(w)).toBe(920)
  })

  it('business on credit: courier money paid to the shop after the hand-over still reaches Dealkr', async () => {
    await setRules({ name: 'Customer', pickup: leg('CUSTOMER', 'FIXED', 60), delivery: leg('CUSTOMER', 'FIXED', 40) })
    await q('UPDATE wallets SET balance = 1000 WHERE user_id = $1', [T.vendA.id])
    const j = await book(T.vendA)
    await repair(j, payCash(j))
    await q('UPDATE repair_requests SET payment_terms_days = 30 WHERE id = $1', [j.id])
    await q(`INSERT INTO repair_events (request_id, kind, label) VALUES ($1, 'OUT_FOR_DELIVERY', 'Out for delivery')`, [j.id])
    expect((await step(j, 'deliver')).status).toBe('COMPLETED')
    expect((await get(j, w)).money.amountDue).toBeGreaterThan(100)
    expect(await wallet(w)).toBe(1000)
    await payCash(j)()
    expect((await get(j, w)).money.amountDue).toBe(0)
    expect(await wallet(w)).toBe(900)
    await setRules({ name: 'Shop', pickup: leg('VENDOR', 'LIVE', 90), delivery: leg('VENDOR', 'LIVE', 90) })
  })

  it('customer pays pickup, shop pays delivery, by repair price and kind of repair', async () => {
    await setRules(
      { name: 'Bulk', channel: 'B2B', pickup: leg('VENDOR'), delivery: leg('VENDOR') },
      { name: 'Expensive', minTotal: 100000, pickup: leg('COMPANY'), delivery: leg('COMPANY') },
      { name: 'Rest', pickup: leg('CUSTOMER', 'FIXED', 70), delivery: leg('VENDOR', 'FIXED', 55) })
    const j = await book(T.vendA)
    expect(j.quote.customerTotal).toBe(70)
    expect(await legs(j)).toMatchObject({ PICKUP: { payer: 'CUSTOMER', amount: '70.00', rule_name: 'Rest' }, DELIVERY: { payer: 'VENDOR', status: 'PLANNED' } })
    const s = (await call('GET', `${M}/config/courier-rules`, T.admin)).data
    expect(s.map((r) => r.name)).toEqual(['Bulk', 'Expensive', 'Rest'])
    const re = await call('PUT', `${M}/config/courier-rules/order`, T.admin, { ids: [s[2].id, s[0].id, s[1].id] })
    expect(re.data.map((r) => r.name)).toEqual(['Rest', 'Bulk', 'Expensive'])
  })

  it('Delhivery gives no price: the backup price is used and nothing is blocked', async () => {
    await setRules({ name: 'Live', pickup: leg('CUSTOMER', 'LIVE', 99), delivery: leg('COMPANY') })
    rate.mockRejectedValue(new Error('down')); courier.__clearRates()
    const j = await book(T.vendA)
    expect(j.quote.customerTotal).toBe(99)
    expect((await bookParcel(j, 'REVERSE')).status).toBe(200)
    expect((await legs(j)).PICKUP).toMatchObject({ price_source: 'BACKUP', courier_cost: null, amount: '99.00' })
    rate.mockImplementation(async ({ reverse }) => (reverse ? 80 : 40)); courier.__clearRates()
  })

  it('a price that changed is refused; an app that never showed it does not charge the customer', async () => {
    await setRules({ name: 'Customer', pickup: leg('CUSTOMER'), delivery: leg('CUSTOMER') })
    const j = await book(T.vendA, { courierTotal: 150, expectStatus: 409 })
    expect(j.sel.body).toMatchObject({ code: 'COURIER_PRICE_CHANGED', customerTotal: 200 })
    const old = await book(T.vendA, { courierTotal: 'none' })
    expect((await get(old)).money.courierCharge).toBe(0)
    expect((await legs(old)).PICKUP).toMatchObject({ payer: 'COMPANY', amount: '0.00' })
  })

  it('price declined: the courier charge is still owed, then the phone goes back; cancelled: nothing is owed', async () => {
    await q('UPDATE repair_settings SET diagnostic_fee = 0')
    const j = await book(T.vendA)
    await step(j, 'picked-up'); await step(j, 'receive')
    await step(j, 'quotes', { lines: [{ itemId: j.itemId, kind: 'LABOUR', description: 'Board repair', qty: 1, unitPrice: 9000 }] })
    expect((await call('POST', `${C}/${j.id}/reject-estimate`, T.cust, { reason: 'Too expensive' })).data.money.amountDue).toBe(200)
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'SELF' })).body.code).toBe('PAYMENT_PENDING')
    await payApp(j)()
    expect((await home(j)).status).toBe('COMPLETED')
    expect(await ledger(j)).toEqual({})
    const c = await book(T.vendA)
    const no = await call('POST', `${C}/${c.id}/cancel`, T.cust, { reason: 'Changed my mind' })
    expect(no.data.money).toMatchObject({ amountDue: 0, courierCharge: 0 })
    expect((await legs(c)).PICKUP.status).toBe('CANCELLED')
  })

  it('finance can waive an unpaid charge once; the monitoring totals follow; shops and customers cannot', async () => {
    const j = await book(T.vendA)
    const id = (await legs(j)).DELIVERY.id
    expect((await call('POST', `${M}/courier-charges/${id}/action`, w, { action: 'WAIVE', note: 'please' })).status).toBe(403)
    expect((await call('GET', `${M}/courier-charges`, w)).status).toBe(403)
    expect((await call('POST', `${M}/config/courier-rules`, w, {})).status).toBe(403)
    expect((await call('POST', `${M}/courier-charges/${id}/action`, T.admin, { action: 'WAIVE', note: 'Late pickup' })).status).toBe(200)
    expect((await call('POST', `${M}/courier-charges/${id}/action`, T.admin, { action: 'WAIVE', note: 'Late pickup' })).status).toBe(409)
    expect((await get(j)).money.courierCharge).toBe(100)
    const l = (await call('GET', `${M}/courier-charges?q=${(await get(j)).code}`, T.admin)).data
    expect(l.summary).toMatchObject({ customerDue: 100, customerPaid: 0 })
    expect(l.items.map((x) => [x.leg, x.status])).toEqual([['PICKUP', 'DUE'], ['DELIVERY', 'WAIVED']])
  })

  it('refuses a rule with no price or no payer', async () => {
    const bad = (b) => call('POST', `${M}/config/courier-rules`, T.admin, { name: 'X rule', pickup: leg('COMPANY'), delivery: leg('COMPANY'), ...b })
    expect((await bad({ pickup: { payer: 'CUSTOMER', price: 'FIXED', amount: 0 } })).status).toBe(422)
    expect((await bad({ pickup: { payer: 'VENDOR', price: 'LIVE' } })).body.message).toMatch(/backup/)
    expect((await bad({ delivery: { payer: 'NOBODY', price: 'FIXED', amount: 5 } })).status).toBe(422)
    expect((await bad({ minTotal: 500, maxTotal: 100 })).status).toBe(422)
  })

  describe('pickup label in the customer app', () => {
    const label = (j, who) => app.inject({ method: 'GET', url: `${C}/${j.id}/pickup-label.pdf`, headers: { authorization: `Bearer ${who.token}` } })
    it('Delhivery: the customer gets the real label, nobody else does, and the shop sees it was downloaded', async () => {
      const j = await book(T.vendA)
      expect((await label(j, T.cust)).statusCode).toBe(409)                     // pickup not booked yet
      await bookParcel(j, 'REVERSE')
      expect((await get(j)).pickupLabel).toMatchObject({ courier: 'Delhivery', downloaded: false })
      for (const who of [T.other, T.vendA, T.vendB]) expect((await label(j, who)).statusCode).toBe(404)
      const ok = await label(j, T.cust)
      expect(ok.statusCode).toBe(200)
      expect(ok.headers['content-type']).toBe('application/pdf')
      expect(ok.rawPayload.toString()).toBe('%PDF-delhivery')
      await label(j, T.cust)
      expect((await q(`SELECT COUNT(*)::int AS n FROM repair_events WHERE request_id = $1 AND kind = 'PICKUP_LABEL'`, [j.id])).rows[0].n).toBe(1)
      expect((await get(j, w)).pickupLabel.downloaded).toBe(true)
      expect((await call('GET', `${C}/${j.id}/tracking`, T.cust)).data.pickupLabel.downloaded).toBe(true)
      await step(j, 'picked-up')
      expect((await label(j, T.cust)).statusCode).toBe(409)
    })
    it('Porter, or Delhivery without a PDF: a Dealkr label; a changed courier needs a new download', async () => {
      const j = await book(T.vendA)
      await step(j, 'create-pickup', { partner: 'PORTER', bookingId: 'PRT-77' })
      const a = await label(j, T.cust)
      expect(a.rawPayload.subarray(0, 5).toString()).toBe('%PDF-')
      expect(a.rawPayload.length).toBeGreaterThan(1500)
      if (process.env.LABEL_OUT) fs.writeFileSync(process.env.LABEL_OUT, a.rawPayload)
      expect((await get(j)).pickupLabel.downloaded).toBe(true)
      fake.label.mockRejectedValueOnce(new Error('no label'))
      await bookParcel(j, 'REVERSE')
      expect((await get(j)).pickupLabel.downloaded).toBe(false)
      expect((await label(j, T.cust)).rawPayload.length).toBeGreaterThan(1500)
    })
  })
})
