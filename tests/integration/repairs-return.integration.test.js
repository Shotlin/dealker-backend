/**
 * Repair return journeys: (1) the customer declines the price, so the phone goes back unrepaired (pickup & delivery and
 * shop visit); (2) the customer declines only the EXTRA problems found at the final check, pays the balance and gets the repaired phone.
 * Real app over HTTP, real Postgres.
 *
 *   SELL_TEST_DB=1 DB_HOST=localhost DB_PORT=5434 DB_NAME=repair_return_test DB_USER=dealker_user \
 *   DB_PASSWORD=dealker_password_dev REDIS_HOST=localhost REDIS_PORT=6380 \
 *   JWT_ACCESS_SECRET=… JWT_REFRESH_SECRET=… COOKIE_SECRET=… SETTINGS_ENCRYPTION_KEY=… \
 *   npx vitest run tests/integration/repairs-return.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readyRepair } from './imei-helper.js'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jwt from 'jsonwebtoken'

const d = process.env.SELL_TEST_DB ? describe : describe.skip
const C = '/api/v1/repairs'
const M = '/api/v1/manage/repairs'
const tomorrow = () => new Date(Date.now() + 86400_000).toISOString()

d('repair return & balance journeys', () => {
  let app, q, tmp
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
    T.admin = await mkToken('ADMIN', 'Admin')
    T.cust = await mkToken('CUSTOMER', 'Rahul Sharma')
    T.other = await mkToken('CUSTOMER', 'Someone Else')
    // A ≈ 1 km, B ≈ 5 km (both near); C is ~600 km away; D is near but sells nothing the customer needs.
    await mkVendor('vendA', { lat: 22.5800, lng: 88.3700, price: { screenParts: 3200, screenLabour: 800, batParts: 1500 } })
    await mkVendor('vendB', { lat: 22.6200, lng: 88.3900, price: { screenParts: 2500, screenLabour: 600, batParts: 1200 } })
    await mkVendor('vendC', { lat: 28.6139, lng: 77.2090, pincode: '110001', price: { screenParts: 1000, screenLabour: 100, batParts: 900 } })
    await mkVendor('vendD', { lat: 22.5700, lng: 88.3600 })
  }, 90000)
  afterAll(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

  let w
  /** Booked offer for a fresh request, up to the device being at the shop (INSPECTION). */
  async function toInspection(fulfilment) {
    const made = await call('POST', C, T.cust, body())
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    const id = made.data.id
    const itemId = made.data.items[0].id
    const offer = (await call('GET', `${C}/${id}/offers`, T.cust)).data.offers.find((o) => o.vendorId === w.vendorId)
    const pick = fulfilment === 'PICKUP_DELIVERY'
      ? { fulfilment, pickupAddress: 'A-101, Green Valley Apt, Sector 45, Noida, 201301', pickupSlot: tomorrow() }
      : { fulfilment, appointmentAt: tomorrow() }
    expect((await call('POST', `${C}/${id}/offers/${offer.id}/select`, T.cust, pick)).status).toBe(200)
    if (fulfilment === 'PICKUP_DELIVERY') expect((await call('POST', `${M}/${id}/picked-up`, w)).status).toBe(200)
    expect((await call('POST', `${M}/${id}/receive`, w)).data.status).toBe('INSPECTION')
    return { id, itemId, total: offer.total }
  }
  /** The shop found a bigger job and sends a higher estimate; the customer declines it. */
  async function declineRevised(j) {
    const q2 = await call('POST', `${M}/${j.id}/quotes`, w, { lines: [{ itemId: j.itemId, kind: 'LABOUR', description: 'Screen + board repair', qty: 1, unitPrice: j.total * 3 }] })
    expect(q2.status, JSON.stringify(q2.body)).toBe(200)
    expect(q2.data.status).toBe('ESTIMATE_SENT')
    const no = await call('POST', `${C}/${j.id}/reject-estimate`, T.cust, { reason: 'Too expensive' })
    expect(no.status, JSON.stringify(no.body)).toBe(200)
    return no.data
  }

  it('declined price, pickup & delivery: the shop sees it, books the return, the customer tracks it, phone comes back', async () => {
    w = T.vendA
    await q(`UPDATE repair_settings SET diagnostic_fee = 200 WHERE id = TRUE`)
    const j = await toInspection('PICKUP_DELIVERY')
    const rej = await declineRevised(j)
    expect(rej).toMatchObject({ status: 'ESTIMATE_REJECTED', isReturn: true })
    expect(rej.money.approvedTotal).toBe(200)   // diagnostic fee only

    // the shop still has the job on its active list, and it is flagged as a return
    const active = (await call('GET', `${M}?tab=active`, w)).data.items.map((x) => x.id)
    expect(active).toContain(j.id)

    // the customer sees a live return, not a closed request, and can pay the inspection fee
    const t0 = (await call('GET', `${C}/${j.id}/tracking`, T.cust)).data
    expect(t0).toMatchObject({ closed: false, returned: true, returnCause: 'ESTIMATE_REJECTED' })
    expect(t0.steps.map((s) => s.label)).toEqual(['Request Accepted', 'Device Picked Up', 'At Repair Shop', 'Price Declined', 'Return Booked', 'Out for Return Delivery', 'Phone Returned'])
    expect(t0.steps.find((s) => s.current).label).toBe('Return Booked')
    expect((await call('GET', `${C}/${j.id}/pay`, T.cust)).data.payNow).toMatchObject({ amount: 200 })

    // the courier is only booked once the customer has paid what is due
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'PORTER', bookingId: 'PRT-778899' })).body.code).toBe('PAYMENT_PENDING')
    expect((await call('POST', `${M}/${j.id}/payments`, w, { kind: 'DIAGNOSTIC', method: 'CASH', amount: 200, idempotencyKey: crypto.randomUUID() })).status).toBe(200)

    // book the return with Porter
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'PORTER' })).status).toBe(422)   // booking id needed
    expect((await call('POST', `${M}/${j.id}/create-delivery`, T.cust, { partner: 'SELF' })).status).toBe(403)
    const booked = await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'PORTER', bookingId: 'PRT-778899', riderName: 'Ravi', riderPhone: '9876543210', trackingUrl: 'https://porter.in/t/778899' })
    expect(booked.status, JSON.stringify(booked.body)).toBe(200)
    expect(booked.data.status).toBe('READY_FOR_DELIVERY')
    expect(booked.data.timeline.find((e) => e.kind === 'DELIVERY_CREATED').pickup).toMatchObject({ courier: 'Porter', trackingId: 'PRT-778899' })
    // correctable until it leaves
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'PORTER', bookingId: 'PRT-778800' })).status).toBe(200)
    const t1 = (await call('GET', `${C}/${j.id}/tracking`, T.cust)).data
    expect(t1.steps.find((s) => s.key === 'DELIVERY_CREATED')).toMatchObject({ done: true, meta: { trackingId: 'PRT-778800' } })

    // out for delivery reuses the booked courier; it must leave before it can be delivered
    expect((await call('POST', `${M}/${j.id}/deliver`, w)).status).toBe(409)
    const out = await call('POST', `${M}/${j.id}/out-for-delivery`, w, {})
    expect(out.status, JSON.stringify(out.body)).toBe(200)
    expect(out.data.timeline.at(-1)).toMatchObject({ kind: 'OUT_FOR_DELIVERY', label: 'Out for return delivery' })
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'SELF' })).status).toBe(409)
    const fin = await call('POST', `${M}/${j.id}/deliver`, w)
    expect(fin.status, JSON.stringify(fin.body)).toBe(200)
    expect(fin.data).toMatchObject({ status: 'COMPLETED', isReturn: true, warrantyUntil: null })
    expect(fin.data.timeline.at(-1).label).toBe('Phone returned to the customer')
    const t2 = (await call('GET', `${C}/${j.id}/tracking`, T.cust)).data
    expect(t2.steps.every((s) => s.done)).toBe(true)
  })

  it('declined price with no inspection fee: nothing to collect, the phone still goes back', async () => {
    w = T.vendA
    await q(`UPDATE repair_settings SET diagnostic_fee = 0 WHERE id = TRUE`)
    const j = await toInspection('PICKUP_DELIVERY')
    await declineRevised(j)
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'SELF' })).data.status).toBe('READY_FOR_DELIVERY')
    expect((await call('POST', `${M}/${j.id}/out-for-delivery`, w, { courier: 'Our rider Ravi' })).status).toBe(200)
    const fin = await call('POST', `${M}/${j.id}/deliver`, w)
    expect(fin.status, JSON.stringify(fin.body)).toBe(200)
    expect(fin.data.status).toBe('COMPLETED')
  })

  it('declined price, shop visit: ready to collect, then collected', async () => {
    w = T.vendA
    await q(`UPDATE repair_settings SET diagnostic_fee = 0 WHERE id = TRUE`)
    const j = await toInspection('SHOP_VISIT')
    await declineRevised(j)
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'SELF' })).status).toBe(409)   // nothing to book: customer collects
    const t = (await call('GET', `${C}/${j.id}/tracking`, T.cust)).data
    expect(t.steps.map((s) => s.label)).toEqual(['Request Accepted', 'Device Received at Shop', 'Price Declined', 'Ready to Collect', 'Collected'])
    expect((await call('POST', `${M}/${j.id}/ready`, w)).data.status).toBe('READY_FOR_DELIVERY')
    const fin = await call('POST', `${M}/${j.id}/deliver`, w)
    expect(fin.status, JSON.stringify(fin.body)).toBe(200)
    expect(fin.data.timeline.at(-1).label).toBe('Phone collected — not repaired')
  })

  it('the advance was already paid, then the customer declines: the phone is not held back for the refund', async () => {
    w = T.vendA
    await q(`UPDATE repair_settings SET diagnostic_fee = 0 WHERE id = TRUE`)
    const j = await toInspection('PICKUP_DELIVERY')
    expect((await call('POST', `${M}/${j.id}/confirm-price`, w)).status).toBe(200)
    const adv = (await call('GET', `${M}/${j.id}`, w)).data.money.advanceRequired
    expect((await call('POST', `${M}/${j.id}/payments`, w, { kind: 'ADVANCE', method: 'UPI', amount: adv, idempotencyKey: crypto.randomUUID() })).status).toBe(200)
    const no = await call('POST', `${C}/${j.id}/reject-estimate`, T.cust, { reason: 'Changed my mind' })
    expect(no.status, JSON.stringify(no.body)).toBe(200)
    expect(no.data.money.refundable).toBe(adv)   // finance can see what is owed back
    await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'SELF' })
    await call('POST', `${M}/${j.id}/out-for-delivery`, w, { courier: 'Ravi' })
    expect((await call('POST', `${M}/${j.id}/deliver`, w)).data.status).toBe('COMPLETED')
  })

  it('normal repair delivery gets the same courier booking step', async () => {
    w = T.vendA
    const j = await toInspection('PICKUP_DELIVERY')
    await call('POST', `${M}/${j.id}/confirm-price`, w)
    const adv = (await call('GET', `${M}/${j.id}`, w)).data.money.advanceRequired
    await call('POST', `${M}/${j.id}/payments`, w, { kind: 'ADVANCE', method: 'CASH', amount: adv, idempotencyKey: crypto.randomUUID() })
    await call('POST', `${M}/${j.id}/start`, w)
    await call('POST', `${M}/${j.id}/send-to-qc`, w)
    expect((await call('POST', `${M}/${j.id}/qc`, w, { results: [{ itemId: j.itemId, passed: true }] })).data.status).toBe('REPAIRED')
    const b = await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'PORTER', bookingId: 'PRT-1234' })
    expect(b.status, JSON.stringify(b.body)).toBe(409)   // must be marked ready first: a repaired phone is not auto-ready
  })

  it('warranty reopen: the new round starts clean — old delivery does not count, a new courier can be booked', async () => {
    w = T.vendA
    await q(`UPDATE repair_settings SET diagnostic_fee = 0 WHERE id = TRUE`)
    const j = await toInspection('PICKUP_DELIVERY')
    await call('POST', `${M}/${j.id}/confirm-price`, w)
    const due0 = (await call('GET', `${M}/${j.id}`, w)).data.money
    await call('POST', `${M}/${j.id}/payments`, w, { kind: 'ADVANCE', method: 'CASH', amount: due0.advanceRequired, idempotencyKey: crypto.randomUUID() })
    for (const step of ['start', 'send-to-qc']) expect((await call('POST', `${M}/${j.id}/${step}`, w)).status).toBe(200)
    expect((await call('POST', `${M}/${j.id}/qc`, w, { results: [{ itemId: j.itemId, passed: true }] })).data.status).toBe('REPAIRED')
    expect((await call('POST', `${M}/${j.id}/ready`, w)).status).toBe(200)
    const bal = (await call('GET', `${M}/${j.id}`, w)).data.money.amountDue
    await call('POST', `${M}/${j.id}/payments`, w, { kind: 'BALANCE', method: 'CASH', amount: bal, idempotencyKey: crypto.randomUUID() })
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'SELF' })).status).toBe(200)
    expect((await call('POST', `${M}/${j.id}/out-for-delivery`, w, {})).status).toBe(200)
    expect((await call('POST', `${M}/${j.id}/deliver`, w)).data.status).toBe('COMPLETED')

    const re = await call('POST', `${M}/${j.id}/reopen`, T.admin, { reason: 'Same problem again' })
    expect(re.status, JSON.stringify(re.body)).toBe(200)
    const mid = (await call('GET', `${C}/${j.id}/tracking`, T.cust)).data
    expect(mid.steps.find((s) => s.key === 'OUT_FOR_DELIVERY').done).toBe(false)     // the first delivery no longer counts
    expect(mid.steps.find((s) => s.key === 'COMPLETED').done).toBe(false)
    for (const step of ['send-to-qc']) expect((await call('POST', `${M}/${j.id}/${step}`, w)).status).toBe(200)
    expect((await call('POST', `${M}/${j.id}/qc`, w, { results: [{ itemId: j.itemId, passed: true }] })).data.status).toBe('REPAIRED')
    expect((await call('POST', `${M}/${j.id}/ready`, w)).status).toBe(200)
    expect((await call('POST', `${M}/${j.id}/deliver`, w)).status).toBe(409)           // must go out again first
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'PORTER', bookingId: 'PRT-9001' })).status).toBe(200)
    expect((await call('POST', `${M}/${j.id}/out-for-delivery`, w, {})).status).toBe(200)
    expect((await call('POST', `${M}/${j.id}/deliver`, w)).data.status).toBe('COMPLETED')
  })

  it("shop cannot repair: reason is required, only the shop can do it, the customer sees 'Could Not Be Repaired', the phone is returned", async () => {
    w = T.vendA
    await q(`UPDATE repair_settings SET diagnostic_fee = 0 WHERE id = TRUE`)
    const j = await toInspection('PICKUP_DELIVERY')
    expect((await call('POST', `${M}/${j.id}/fail`, w, {})).status).toBe(422)                       // reason required
    expect((await call('POST', `${C}/${j.id}/fail`, T.cust, { reason: 'x' })).status).toBe(404)     // the customer has no such action
    const f = await call('POST', `${M}/${j.id}/fail`, w, { reason: 'Too many faults — screen, board and battery are all damaged, repair costs more than the phone.' })
    expect(f.status, JSON.stringify(f.body)).toBe(200)
    expect(f.data).toMatchObject({ status: 'FAILED', isReturn: true })
    expect(f.data.note).toMatch(/Too many faults/)
    const t = (await call('GET', `${C}/${j.id}/tracking`, T.cust)).data
    expect(t).toMatchObject({ closed: false, returned: true, returnCause: 'FAILED' })
    expect(t.returnReason).toMatch(/board and battery/)
    expect(t.steps.map((x) => x.label)).toEqual(['Request Accepted', 'Device Picked Up', 'At Repair Shop', 'Could Not Be Repaired', 'Return Booked', 'Out for Return Delivery', 'Phone Returned'])
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'PORTER', bookingId: 'PRT-FAIL-1' })).data.status).toBe('READY_FOR_DELIVERY')
    expect((await call('POST', `${M}/${j.id}/out-for-delivery`, w, {})).status).toBe(200)
    const fin = await call('POST', `${M}/${j.id}/deliver`, w)
    expect(fin.status, JSON.stringify(fin.body)).toBe(200)
    expect(fin.data).toMatchObject({ status: 'COMPLETED', isReturn: true, warrantyUntil: null })
  })

  it('shop gives up mid-repair after an advance: phone still goes back, advance stays visible for refund', async () => {
    w = T.vendA
    await q(`UPDATE repair_settings SET diagnostic_fee = 0 WHERE id = TRUE`)
    const j = await toInspection('SHOP_VISIT')
    await call('POST', `${M}/${j.id}/confirm-price`, w)
    const adv = (await call('GET', `${M}/${j.id}`, w)).data.money.advanceRequired
    await call('POST', `${M}/${j.id}/payments`, w, { kind: 'ADVANCE', method: 'CASH', amount: adv, idempotencyKey: crypto.randomUUID() })
    expect((await call('POST', `${M}/${j.id}/start`, w)).status).toBe(200)
    const f = await call('POST', `${M}/${j.id}/fail`, w, { reason: 'Board damage — the phone does not power on after opening.' })
    expect(f.data).toMatchObject({ status: 'FAILED', isReturn: true })
    expect(f.data.money.refundable).toBe(adv)
    expect((await call('POST', `${M}/${j.id}/ready`, w)).data.status).toBe('READY_FOR_DELIVERY')
    expect((await call('POST', `${M}/${j.id}/deliver`, w)).data.status).toBe('COMPLETED')
  })

  /** A battery repair that has been paid the advance, done, and is waiting at the final check. */
  async function toFinalCheck() {
    const made = await call('POST', C, T.cust, body({ items: [{ brand: 'Apple', model: 'iPhone 14 Pro', imeiSerial: imei(), problemCategories: ['BATTERY'], problemDescription: 'Battery drains very fast', warrantyStatus: 'OUT_OF_WARRANTY' }] }))
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    const id = made.data.id
    const itemId = made.data.items[0].id
    const offer = (await call('GET', `${C}/${id}/offers`, T.cust)).data.offers.find((o) => o.vendorId === w.vendorId)
    expect((await call('POST', `${C}/${id}/offers/${offer.id}/select`, T.cust, { fulfilment: 'PICKUP_DELIVERY', pickupAddress: 'A-101, Green Valley Apt, Sector 45, Noida, 201301', pickupSlot: tomorrow() })).status).toBe(200)
    await call('POST', `${M}/${id}/picked-up`, w)
    for (const step of ['receive', 'confirm-price']) expect((await call('POST', `${M}/${id}/${step}`, w)).status).toBe(200)
    const adv = (await call('GET', `${M}/${id}`, w)).data.money.advanceRequired
    await call('POST', `${M}/${id}/payments`, w, { kind: 'ADVANCE', method: 'UPI', amount: adv, idempotencyKey: crypto.randomUUID() })
    expect((await call('POST', `${M}/${id}/start`, w)).status).toBe(200)
    await call('POST', `${M}/${id}/update`, w, { stage: 'REPAIR_IN_PROGRESS', issue: 'BATTERY', issueStatus: 'DONE', itemId })
    expect((await call('POST', `${M}/${id}/send-to-qc`, w)).data.status).toBe('QC_PENDING')
    return { id, itemId, paid: adv, total: offer.total }
  }

  it('extra problems found, customer declines them: original repair finishes, balance is billed, payable, then delivered', async () => {
    w = T.vendA
    const j = await toFinalCheck()
    const sent = await call('POST', `${M}/${j.id}/recheck`, w, { checks: [
      { itemId: j.itemId, key: 'rear_camera', ok: false, price: 400, note: 'Volume weak' },
      { itemId: j.itemId, key: 'front_camera', ok: false, price: 300 },
    ] })
    expect(sent.status, JSON.stringify(sent.body)).toBe(200)
    const rc = (await call('GET', `${C}/${j.id}`, T.cust)).data.recheck
    const no = await call('POST', `${C}/${j.id}/recheck/respond`, T.cust, { recheckId: rc.id, choice: 'DECLINE' })
    expect(no.data).toMatchObject({ status: 'QC_PENDING', recheck: { status: 'DECLINED' }, isReturn: false })
    expect(no.data.money.approvedTotal).toBe(j.total)   // the bill stays at the original repair

    expect((await call('POST', `${M}/${j.id}/qc`, w, { results: [{ itemId: j.itemId, passed: true }] })).data.status).toBe('REPAIRED')
    expect((await call('POST', `${M}/${j.id}/ready`, w)).data.status).toBe('READY_FOR_DELIVERY')

    // the customer is now billed the balance (total − advance) and can pay it in the app
    const balance = Math.round((j.total - j.paid) * 100) / 100
    const pay = (await call('GET', `${C}/${j.id}/pay`, T.cust)).data
    expect(pay).toMatchObject({ total: j.total, paid: j.paid, due: balance, payNow: { kind: 'BALANCE', amount: balance } })

    // normal delivery uses the booking step too — once the balance is paid
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'PORTER', bookingId: 'PRT-5555' })).body.code).toBe('PAYMENT_PENDING')
    const t = (await call('GET', `${C}/${j.id}/tracking`, T.cust)).data
    expect(t).toMatchObject({ returned: false, amount: { amountDue: balance } })
    expect((await call('POST', `${M}/${j.id}/payments`, w, { kind: 'BALANCE', method: 'CASH', amount: balance, idempotencyKey: crypto.randomUUID() })).status).toBe(200)
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'PORTER', bookingId: 'PRT-5555' })).status).toBe(200)
    expect((await call('GET', `${C}/${j.id}/tracking`, T.cust)).data.steps.map((s) => s.label)).toContain('Delivery Booked')
    expect((await call('POST', `${M}/${j.id}/out-for-delivery`, w, {})).status).toBe(200)
    const fin = await call('POST', `${M}/${j.id}/deliver`, w)
    expect(fin.status, JSON.stringify(fin.body)).toBe(200)
    expect(fin.data).toMatchObject({ status: 'COMPLETED', isReturn: false })
    expect(fin.data.money.amountDue).toBe(0)
    expect(fin.data.warrantyUntil).toBeTruthy()
    const { rows: inv } = await q(`SELECT grand_total FROM sales_documents WHERE source_type = 'REPAIR' AND source_id = $1`, [j.id])
    if (inv[0]) expect(Math.abs(Number(inv[0].grand_total) - j.total)).toBeLessThan(1)   // only the original work is invoiced
  })
})
