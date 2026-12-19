/**
 * Vendor chat inbox + optional full QC at Check & Diagnose, end to end: real app over HTTP, real Postgres.
 *   SELL_TEST_DB=1 DB_* REDIS_* JWT_* COOKIE_SECRET SETTINGS_ENCRYPTION_KEY npx vitest run tests/integration/vendor-chats.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jwt from 'jsonwebtoken'

const d = process.env.SELL_TEST_DB ? describe : describe.skip
const C = '/api/v1/repairs'
const M = '/api/v1/manage/repairs'
const tomorrow = () => new Date(Date.now() + 86400_000).toISOString()

d('vendor chat inbox and full QC', () => {
  let app, q, tmp
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const one = async (sql, p) => (await q(sql, p)).rows[0]
  const call = async (method, url, who, payload) => {
    const res = await app.inject({ method, url, headers: who ? { authorization: `Bearer ${who.token}` } : {}, payload })
    let body; try { body = res.json() } catch { body = null }
    return { status: res.statusCode, body, data: body?.data, headers: res.headers }
  }
  const mkUser = async (role, name) => {
    const r = await one(`INSERT INTO users (phone, name, role) VALUES ($1,$2,$3) RETURNING id, session_version`, [`9${rand()}`, name, role])
    return { id: r.id, token: jwt.sign({ id: r.id, role, session_version: r.session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const mkVendor = async (key, { price } = {}) => {
    const n = rand()
    const v = await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [`Shop ${key} ${n}`, `vc-${n}`, `v${n}@x.test`, `7${n}`])
    T[key] = await mkUser('CUSTOMER', `Owner ${key}`)
    T[key].vendorId = v.id
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [v.id, T[key].id])
    T[key].shopId = (await one(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, is_active)
      VALUES ($1,$2,$3,'1 Main Rd','Kolkata','WB','700001',22.58,88.37,$4,TRUE) RETURNING id`, [`Shop ${key}`, `s-${n}`, `B${n.slice(0, 8)}`, v.id])).id
    if (price) {
      const r = await call('POST', `${M}/market/services/bulk`, T[key], { deviceCategory: 'Smartphone', brand: 'Apple', model: 'iPhone 14 Pro', services: [
        { problemCategory: 'BATTERY', partsPrice: price, labourPrice: 300, estDaysMin: 1, estDaysMax: 1, warrantyDays: 60 }] })
      expect(r.status, JSON.stringify(r.body)).toBe(201)
    }
  }
  const imei = () => `MK${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`.toUpperCase()

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-'))
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', PRIVATE_UPLOAD_DIR: path.join(tmp, 'private'), UPLOAD_DIR: path.join(tmp, 'public'), REPAIR_NO_NOTIFY: '1' })
    q = (await import('../../src/config/database.js')).query
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp(); await app.ready()
    await q(`UPDATE repair_settings SET enabled = TRUE, b2c_enabled = TRUE, marketplace_enabled = TRUE, auto_quote_enabled = TRUE, search_radius_km = 15, offer_window_hours = 24,
             max_offers = 12, require_advance = TRUE, advance_pct = 30, tax_pct = 18, platform_commission_pct = 10, default_warranty_days = 90 WHERE id = TRUE`)
    await q(`UPDATE vendors SET is_active = FALSE WHERE slug LIKE 'vc-%'`)
    T.cust = await mkUser('CUSTOMER', 'Rahul Sharma')
    await mkVendor('v', { price: 1500 })
    await mkVendor('other')
  }, 90000)
  afterAll(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

  let repairId, itemId
  it('starts empty, needs a vendor login, and is private to the vendor', async () => {
    expect((await call('GET', '/api/v1/manage/chats', null)).status).toBe(401)
    expect((await call('GET', '/api/v1/manage/chats', T.cust)).status).toBe(403) // a plain customer is not a vendor
    const r = await call('GET', '/api/v1/manage/chats', T.v)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.data).toEqual({ threads: [], unread: 0 })
  })

  it('every kind of chat shows up with its unread count and closed state', async () => {
    const prod = (await one(`INSERT INTO products (name, slug, price, owner_type, owner_vendor_id, is_active) VALUES ('Chat Phone',$1,20000,'VENDOR',$2,true) RETURNING id`, ['cp-' + rand(), T.v.vendorId])).id
    const auction = async (status, title) => (await one(`INSERT INTO auctions (auction_number, product_id, shop_id, vendor_id, owner_type, title, start_price, current_price, registration_fee, status, winner_id, starts_at, ends_at, original_ends_at)
      VALUES ($1,$2,$3,$4,'VENDOR',$5,100,100,10,$6,$7, NOW() - INTERVAL '2 hours', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '1 hour') RETURNING id`, ['AU-C-' + rand(), prod, T.v.shopId, T.v.vendorId, title, status, T.cust.id])).id
    T.liveAuction = await auction('SOLD', 'Auction phone A')
    T.doneAuction = await auction('UNSOLD', 'Auction phone B')
    for (const [a, n] of [[T.liveAuction, 2], [T.doneAuction, 1]]) {
      for (let i = 0; i < n; i++) await q(`INSERT INTO auction_messages (auction_id, buyer_id, sender_role, sender_id, body) VALUES ($1,$2,'BUYER',$3,$4)`, [a, T.cust.id, T.cust.id, `Hello ${i}`])
    }
    const sell = async (status, model) => (await one(`INSERT INTO sell_requests (code, type, status, user_id, customer_name, customer_phone, model_name, variant, color, category, imei, qa, condition, base_price, quote, expected_price)
      VALUES ($1,'SELL_TO_AB',$2,$3,'Seller','9000000000',$4,'128GB','Black','Smartphone',$5,'{}','GOOD',1000,900,900) RETURNING id`, ['SR-C-' + rand().slice(0, 6), status, T.cust.id, model, '35' + rand() + '12'.slice(0, 4)])).id
    T.liveSell = await sell('IN_PROGRESS', 'iPhone 13')
    T.doneSell = await sell('COMPLETED', 'iPhone 12')
    for (const s of [T.liveSell, T.doneSell]) await q(`INSERT INTO sell_request_messages (request_id, vendor_id, sender_role, sender_user_id, body) VALUES ($1,$2,'CUSTOMER',$3,'Is it available?')`, [s, T.v.vendorId, T.cust.id])
    const tk = (await one(`INSERT INTO support_tickets (ticket_number, user_id, subject, description, status) VALUES ($1,$2,'Payout question','Where is my payout?','OPEN') RETURNING id`, ['TK-C-' + rand().slice(0, 6), T.v.id])).id
    await q(`INSERT INTO support_messages (ticket_id, sender_type, body) VALUES ($1,'AGENT','We are checking')`, [tk])
    T.ticket = tk

    const r = await call('GET', '/api/v1/manage/chats', T.v)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const by = Object.fromEntries(r.data.threads.map((t) => [`${t.kind}:${t.id}`, t]))
    expect(by[`AUCTION:${T.liveAuction}`]).toMatchObject({ unread: 2, closed: false, title: 'Auction phone A', preview: 'Hello 1' })
    expect(by[`AUCTION:${T.doneAuction}`]).toMatchObject({ closed: true, closedLabel: 'Auction finished' })
    expect(by[`SELL:${T.liveSell}`]).toMatchObject({ unread: 1, closed: false, title: 'iPhone 13', preview: 'Is it available?' })
    expect(by[`SELL:${T.doneSell}`]).toMatchObject({ closed: true, closedLabel: 'Sale completed' })
    expect(by[`SUPPORT:${tk}`]).toMatchObject({ closed: false, preview: 'We are checking', title: 'Payout question' })
    expect(r.data.unread).toBe(2 + 1) // chats that are over (auction finished, sale completed) never hold the badge up
    expect(by[`AUCTION:${T.doneAuction}`].unread).toBe(0)
    expect(by[`SELL:${T.doneSell}`].unread).toBe(0)
    // another vendor sees none of it
    expect((await call('GET', '/api/v1/manage/chats', T.other)).data.threads).toEqual([])
    // never cached by the browser or a proxy
    expect(String(r.headers['cache-control'] ?? '')).not.toMatch(/max-age=[1-9]/)
  })

  it('opening a chat updates the inbox straight away (no stale unread)', async () => {
    const open = await call('GET', `/api/v1/manage/auctions/${T.liveAuction}/chat`, T.v)
    expect(open.status, JSON.stringify(open.body)).toBe(200)
    let r = await call('GET', '/api/v1/manage/chats', T.v)
    expect(r.data.threads.find((t) => t.id === T.liveAuction).unread).toBe(0)
    const sellOpen = await call('GET', `/api/v1/manage/sell-requests/${T.liveSell}/messages`, T.v)
    expect(sellOpen.status, JSON.stringify(sellOpen.body)).toBe(200)
    r = await call('GET', '/api/v1/manage/chats', T.v)
    expect(r.data.threads.find((t) => t.id === T.liveSell).unread).toBe(0)
    // a new message from the buyer shows up on the very next call
    await q(`INSERT INTO auction_messages (auction_id, buyer_id, sender_role, sender_id, body) VALUES ($1,$2,'BUYER',$3,'Still there?')`, [T.liveAuction, T.cust.id, T.cust.id])
    r = await call('GET', '/api/v1/manage/chats', T.v)
    expect(r.data.threads[0]).toMatchObject({ id: T.liveAuction, unread: 1, preview: 'Still there?' }) // newest first
    expect(r.data.unread).toBe(1)
  })

  it('repair chat appears with the customer message and goes to Done when the repair closes', async () => {
    const made = await call('POST', C, T.cust, { channel: 'B2C', description: 'Battery', location: { lat: 22.5726, lng: 88.3639, pincode: '700001' },
      items: [{ brand: 'Apple', model: 'iPhone 14 Pro', imeiSerial: imei(), problemCategories: ['BATTERY'], problemDescription: 'Battery drains very fast', warrantyStatus: 'OUT_OF_WARRANTY' }] })
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    repairId = made.data.id; itemId = made.data.items[0].id
    const offer = (await call('GET', `${C}/${repairId}/offers`, T.cust)).data.offers.find((o) => o.vendorId === T.v.vendorId)
    expect((await call('POST', `${C}/${repairId}/offers/${offer.id}/select`, T.cust, { fulfilment: 'SHOP_VISIT', appointmentAt: tomorrow() })).status).toBe(200)
    expect((await call('POST', `${C}/${repairId}/messages`, T.cust, { body: 'When can I come?' })).status).toBe(201)
    let r = await call('GET', '/api/v1/manage/chats', T.v)
    expect(r.data.threads.find((t) => t.kind === 'REPAIR' && t.id === repairId)).toMatchObject({ unread: 1, closed: false, preview: 'When can I come?', title: 'Apple iPhone 14 Pro' })
    expect((await call('GET', `${M}/${repairId}/messages`, T.v)).status).toBe(200)
    expect((await call('POST', `${M}/${repairId}/messages`, T.v, { body: 'Tomorrow 11am' })).status).toBe(201)
    r = await call('GET', '/api/v1/manage/chats', T.v)
    const row = r.data.threads.find((t) => t.id === repairId)
    expect(row).toMatchObject({ unread: 0, preview: 'Tomorrow 11am' })
    await q(`UPDATE repair_requests SET status = 'CANCELLED' WHERE id = $1`, [repairId])
    r = await call('GET', '/api/v1/manage/chats', T.v)
    expect(r.data.threads.find((t) => t.id === repairId)).toMatchObject({ closed: true })
    await q(`UPDATE repair_requests SET status = 'ACCEPTED' WHERE id = $1`, [repairId])
  })

  it('Check & Diagnose with the optional full QC: 40 rows with sections reach the customer; more than 80 is refused', async () => {
    for (const step of ['receive']) expect((await call('POST', `${M}/${repairId}/${step}`, T.v)).status).toBe(200)
    const form = (await call('GET', `${M}/${repairId}/recheck`, T.v)).data
    const quick = ['SCREEN', 'TOUCH', 'BATTERY', 'CHARGING', 'BIOMETRIC', 'CAMERA', 'AUDIO', 'NETWORK'].map((k) => ({ key: k, label: k, result: k === 'BATTERY' ? 'ISSUE' : 'PASS' }))
    const full = form.sections.flatMap((s) => s.checks.map((c) => ({ key: `QC_${c.key}`, label: c.label, result: c.key === 'speaker' ? 'ISSUE' : 'PASS', group: s.title })))
    expect(full.length).toBeGreaterThan(20)
    const ok = await call('POST', `${M}/${repairId}/update`, T.v, { stage: 'DIAGNOSING', itemId, note: 'Full QC done', checks: [...quick, ...full] })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    const mine = (await call('GET', `${C}/${repairId}`, T.cust)).data
    const checks = (mine.updates ?? mine.timeline ?? mine.events).flatMap((e) => e.progress?.checks ?? [])
    expect(checks.length).toBe(quick.length + full.length)
    expect(checks.find((c) => c.key === 'QC_SPEAKER')).toMatchObject({ result: 'ISSUE', group: 'Sound' })
    expect(checks.find((c) => c.key === 'SCREEN').group).toBeUndefined() // quick check rows carry no section
    const tooMany = Array.from({ length: 81 }, (_, i) => ({ key: `K${i}`, label: 'x', result: 'PASS' }))
    expect((await call('POST', `${M}/${repairId}/update`, T.v, { stage: 'DIAGNOSING', itemId, checks: tooMany })).status).toBe(422)
    expect((await call('POST', `${M}/${repairId}/update`, T.v, { stage: 'DIAGNOSING', itemId, checks: [{ key: 'A', label: 'a', result: 'MAYBE' }] })).status).toBe(422)
  })
})
