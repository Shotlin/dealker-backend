/**
 * Repair payout: the customer pays in the app, the shop must get it in its Dealkr wallet with the commission taken off.
 * (Setup copied from the return journeys test.)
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

d('repair payout to the shop wallet', () => {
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
  afterAll(async () => { await q?.(`UPDATE deal_fee_settings SET enabled = FALSE WHERE section = 'REPAIR'`).catch(() => {}); await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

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


  it('home pickup: courier blocked until paid, reminder, in-app payment, edit bookings, wallet credited minus commission', async () => {
    w = T.vendA
    await q(`UPDATE repair_settings SET diagnostic_fee = 0 WHERE id = TRUE`)
    await q(`UPDATE deal_fee_settings SET enabled = TRUE, lead_slabs = '[]'::jsonb, commission_slabs = '[{"type":"PERCENT","upTo":null,"value":2}]'::jsonb WHERE section = 'REPAIR'`)
    await q(`INSERT INTO wallets (user_id, balance) VALUES ($1, 50000) ON CONFLICT (user_id) DO UPDATE SET balance = 50000`, [T.cust.id])

    const j = await toInspection('PICKUP_DELIVERY')
    // pickup booking can be edited until picked up (here it is already picked up → refused)
    expect((await call('POST', `${M}/${j.id}/create-pickup`, w, { partner: 'PORTER', bookingId: 'PRT-1' })).status).toBe(409)
    expect((await call('POST', `${M}/${j.id}/confirm-price`, w)).status).toBe(200)
    const opts = await call('GET', `${C}/${j.id}/pay`, T.cust)
    expect(opts.status, JSON.stringify(opts.body)).toBe(200)
    expect(opts.data.methods.atShop).toBe(false)                     // home pickup: no cash at the shop
    const adv = await call('POST', `${C}/${j.id}/pay/wallet`, T.cust, { idempotencyKey: crypto.randomUUID() })
    expect(adv.status, JSON.stringify(adv.body)).toBe(200)
    for (const step of ['start', 'send-to-qc']) expect((await call('POST', `${M}/${j.id}/${step}`, w)).status).toBe(200)
    expect((await call('POST', `${M}/${j.id}/qc`, w, { results: [{ itemId: j.itemId, passed: true }] })).data.status).toBe('REPAIRED')
    expect((await call('POST', `${M}/${j.id}/ready`, w)).status).toBe(200)

    // balance unpaid: no courier, reminder instead (once per 5 min)
    const blocked = await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'PORTER', bookingId: 'PRT-2001' })
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('PAYMENT_PENDING')
    const rem = await call('POST', `${M}/${j.id}/payment-reminder`, w)
    expect(rem.status, JSON.stringify(rem.body)).toBe(200)
    expect(rem.data.lastReminderAt).toBeTruthy()
    expect((await call('POST', `${M}/${j.id}/payment-reminder`, w)).status).toBe(429)

    // customer pays the rest in the app
    const bal = await call('POST', `${C}/${j.id}/pay/wallet`, T.cust, { idempotencyKey: crypto.randomUUID() })
    expect(bal.status, JSON.stringify(bal.body)).toBe(200)
    const after = (await call('GET', `${M}/${j.id}`, w)).data
    expect(after.money.amountDue).toBe(0)

    // now the courier can be booked, and changed (Porter not available)
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'PORTER', bookingId: 'PRT-2001', slot: tomorrow() })).status).toBe(200)
    const edited = await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'SELF', riderName: 'Ravi', riderPhone: '9876543210', slot: tomorrow() })
    expect(edited.status, JSON.stringify(edited.body)).toBe(200)
    expect((await call('POST', `${M}/${j.id}/out-for-delivery`, w, {})).status).toBe(200)
    expect((await call('POST', `${M}/${j.id}/create-delivery`, w, { partner: 'SELF' })).status).toBe(409)   // no edits once it left
    const fin = await call('POST', `${M}/${j.id}/deliver`, w)
    expect(fin.status, JSON.stringify(fin.body)).toBe(200)
    expect(fin.data.status).toBe('COMPLETED')

    const total = Number(after.money.approvedTotal ?? after.approvedTotal)
    const { rows: led } = await q(`SELECT entry_type, amount::float AS amount FROM settlement_ledger WHERE reference_type = 'REPAIR' AND reference_id = $1 ORDER BY id`, [j.id])
    const { rows: [ch] } = await q(`SELECT commission_amount::float AS c, commission_status FROM deal_charges WHERE deal_id = $1`, [j.id])
    expect(ch.commission_status).toBe('PAID')
    expect(ch.c).toBeGreaterThan(0)
    expect(led).toEqual([{ entry_type: 'GROSS_SALES', amount: total }, { entry_type: 'COMMISSION', amount: -ch.c }])
    const view = (await call('GET', `${M}/${j.id}`, w)).data
    expect(view.walletPayout).toEqual({ gross: total, commission: ch.c, net: Math.round((total - ch.c) * 100) / 100 })
    expect((await call('GET', `${C}/${j.id}`, T.cust)).data.walletPayout).toBeUndefined()

    // running the payout again changes nothing
    const { payShopForRepair } = await import('../../src/modules/repairs/repairs.payout.js')
    expect(await payShopForRepair(j.id)).toBeNull()
    expect((await q(`SELECT COUNT(*)::int AS n FROM settlement_ledger WHERE reference_id = $1`, [j.id])).rows[0].n).toBe(2)
  })

  it('cash recorded by the shop is not posted to the wallet', async () => {
    w = T.vendA
    const j = await toInspection('SHOP_VISIT')
    await call('POST', `${M}/${j.id}/confirm-price`, w)
    const m = (await call('GET', `${M}/${j.id}`, w)).data.money
    await call('POST', `${M}/${j.id}/payments`, w, { kind: 'ADVANCE', method: 'CASH', amount: m.advanceRequired, idempotencyKey: crypto.randomUUID() })
    for (const step of ['start', 'send-to-qc']) await call('POST', `${M}/${j.id}/${step}`, w)
    await call('POST', `${M}/${j.id}/qc`, w, { results: [{ itemId: j.itemId, passed: true }] })
    await call('POST', `${M}/${j.id}/ready`, w)
    const due = (await call('GET', `${M}/${j.id}`, w)).data.money.amountDue
    await call('POST', `${M}/${j.id}/payments`, w, { kind: 'BALANCE', method: 'CASH', amount: due, idempotencyKey: crypto.randomUUID() })
    expect((await call('POST', `${M}/${j.id}/deliver`, w)).data.status).toBe('COMPLETED')
    expect((await q(`SELECT COUNT(*)::int AS n FROM settlement_ledger WHERE reference_id = $1`, [j.id])).rows[0].n).toBe(0)
  })
})
