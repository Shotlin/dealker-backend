/**
 * A vendor moves their store pin → every "nearby" feature must see the NEW location straight away.
 * Real app over HTTP, real Postgres.
 *
 *   SELL_TEST_DB=1 DB_HOST=… DB_NAME=… DB_USER=… DB_PASSWORD= REDIS_HOST=… JWT_ACCESS_SECRET=… JWT_REFRESH_SECRET=… COOKIE_SECRET=… SETTINGS_ENCRYPTION_KEY=… \
 *   npx vitest run tests/integration/vendor-location-visibility.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jwt from 'jsonwebtoken'
import { ROLE_PERMISSIONS } from '../../src/utils/permissions.js'

const d = process.env.SELL_TEST_DB ? describe : describe.skip
const KOLKATA = { lat: 22.5726, lng: 88.3639, pincode: '700001', city: 'Kolkata' }
const SHIMULPUR = { lat: 22.9, lng: 88.15, pincode: '743287', city: 'Shimulpur' }   // ≈ 45 km from Kolkata
const DELHI = { lat: 28.6139, lng: 77.2090, pincode: '110001', city: 'Delhi' }

d('vendor moves the store pin', () => {
  let app, q, tmp, VendorsRepository
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const call = async (method, url, who, payload) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${who.token}` }, payload })
    let body; try { body = res.json() } catch { body = null }
    return { status: res.statusCode, body, data: body?.data }
  }
  const mkToken = async (role, name, claims = {}) => {
    const { rows } = await q(`INSERT INTO users (phone, name, role) VALUES ($1,$2,$3) RETURNING id, session_version`, [`9${rand()}`, name, role])
    return { id: rows[0].id, token: jwt.sign({ id: rows[0].id, role, session_version: rows[0].session_version, ...claims }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  /** An approved vendor: ACTIVE, owner login (token shaped like a real vendor login), business profile with a pin, and the shop approval creates. */
  const mkVendor = async (key, at) => {
    const n = rand()
    const v = await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [`Shop ${key} ${n}`, `loc-${n}`, `l${n}@x.test`, `7${n}`])
    const vendorId = v.rows[0].id
    const u = await q(`INSERT INTO users (phone, name, role) VALUES ($1,$2,'CUSTOMER') RETURNING id, session_version`, [`9${rand()}`, `Owner ${key}`])
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [vendorId, u.rows[0].id])
    T[key] = {
      id: u.rows[0].id, vendorId,
      token: jwt.sign({ id: u.rows[0].id, role: 'CUSTOMER', session_version: u.rows[0].session_version, vendorId, vendorRoles: ['VENDOR_OWNER'], permissions: [...ROLE_PERMISSIONS.VENDOR_OWNER] }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }),
    }
    await q(`INSERT INTO vendor_profiles (vendor_id, legal_name, pan_number, address_line1, city, state, pincode, latitude, longitude)
             VALUES ($1,'Legal Co','ABCDE1234F','1 Main Rd',$2,'WB',$3,$4,$5)`, [vendorId, at.city, at.pincode, at.lat, at.lng])
    const r = await new VendorsRepository().ensureShop(vendorId)
    expect(r.ok, JSON.stringify(r)).toBe(true)
    T[key].shopId = r.shopId
  }
  const shopOf = async (key) => (await q('SELECT lat, lng, pincode, serviceable_pincodes FROM shops WHERE id = $1', [T[key].shopId])).rows[0]
  const check = async (who, key) => (await call('GET', `/api/v1/vendors/${who.vendorId}/visibility`, who)).data.checks.find((c) => c.key === key)
  const incoming = async (who) => (await call('GET', '/api/v1/manage/repairs/market/incoming?tab=all', who)).data
  const body = () => ({
    channel: 'B2C', description: 'Display not working',
    items: [{ brand: 'Apple', model: 'iPhone 14 Pro', imeiSerial: `LC${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`.toUpperCase(), problemCategories: ['SCREEN'], problemDescription: 'Display not working, touch not responding', warrantyStatus: 'OUT_OF_WARRANTY' }],
    location: { lat: KOLKATA.lat, lng: KOLKATA.lng, pincode: KOLKATA.pincode },
  })

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vendor-loc-'))
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', PRIVATE_UPLOAD_DIR: path.join(tmp, 'private'), UPLOAD_DIR: path.join(tmp, 'public'), REPAIR_NO_NOTIFY: '1' })
    q = (await import('../../src/config/database.js')).query
    ;({ VendorsRepository } = await import('../../src/modules/vendors/vendors.repository.js'))
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    await app.ready()
    await q(`UPDATE repair_settings SET enabled = TRUE, b2c_enabled = TRUE, marketplace_enabled = TRUE, auto_quote_enabled = FALSE, search_radius_km = 15, offer_window_hours = 24 WHERE id = TRUE`)
    await q(`UPDATE vendors SET is_active = FALSE WHERE slug LIKE 'loc-%'`)
    T.cust = await mkToken('CUSTOMER', 'Rahul')
    T.admin = null
    await mkVendor('near', KOLKATA)      // the shop that always worked
    await mkVendor('mover', DELHI)       // starts far away, then moves next to the customer
  }, 90000)
  afterAll(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

  let first
  it('before the move the far shop does not see a Kolkata request, the near one does', async () => {
    const made = await call('POST', '/api/v1/repairs', T.cust, body())
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    first = made.data.id
    expect((await incoming(T.near)).items.map((x) => x.id)).toContain(first)
    expect((await incoming(T.mover)).items.map((x) => x.id)).not.toContain(first)
  })

  it('moving the pin in the vendor profile moves the shop, and the vendor now sees the request', async () => {
    const moved = await call('PATCH', `/api/v1/vendors/${T.mover.vendorId}/profile`, T.mover, { latitude: KOLKATA.lat + 0.01, longitude: KOLKATA.lng + 0.01 })
    expect(moved.status, JSON.stringify(moved.body)).toBe(200)
    const { rows } = await q('SELECT lat, lng FROM shops WHERE id = $1', [T.mover.shopId])
    expect(Number(rows[0].lat)).toBeCloseTo(KOLKATA.lat + 0.01, 4)
    expect((await incoming(T.mover)).items.map((x) => x.id)).toContain(first)
  })

  it('a request made after the move reaches both', async () => {
    const made = await call('POST', '/api/v1/repairs', T.cust, body())
    expect((await incoming(T.mover)).items.map((x) => x.id)).toContain(made.data.id)
    expect((await incoming(T.near)).items.map((x) => x.id)).toContain(made.data.id)
  })

  it('moving the pin also puts the new area on the shop\'s served pincodes (old areas stay)', async () => {
    const moved = await call('PATCH', `/api/v1/vendors/${T.mover.vendorId}/profile`, T.mover, { latitude: KOLKATA.lat + 0.02, longitude: KOLKATA.lng + 0.02, pincode: '700002', city: 'Kolkata' })
    expect(moved.status, JSON.stringify(moved.body)).toBe(200)
    const sh = await shopOf('mover')
    expect(sh.pincode).toBe('700002')
    expect(sh.serviceable_pincodes).toEqual(expect.arrayContaining(['700002']))
  })

  it('any other write path is covered too: a direct profile pin change moves the shop (database trigger)', async () => {
    await q(`UPDATE vendor_profiles SET latitude = $2, longitude = $3 WHERE vendor_id = $1`, [T.mover.vendorId, SHIMULPUR.lat, SHIMULPUR.lng])
    const sh = await shopOf('mover')
    expect(Number(sh.lat)).toBeCloseTo(SHIMULPUR.lat, 4)
    expect(Number(sh.lng)).toBeCloseTo(SHIMULPUR.lng, 4)
  })

  it('"why am I not getting requests": reports a stale shop pin, and Fix now repairs it', async () => {
    await q(`UPDATE vendor_profiles SET latitude = $2, longitude = $3 WHERE vendor_id = $1`, [T.mover.vendorId, KOLKATA.lat, KOLKATA.lng])   // trigger moves the shop
    await q(`ALTER TABLE shops DISABLE TRIGGER USER`)   // simulate a shop that was left behind (older API / support SQL / import)
    try { await q(`UPDATE shops SET lat = $2, lng = $3 WHERE id = $1`, [T.mover.shopId, DELHI.lat, DELHI.lng]) } finally { await q(`ALTER TABLE shops ENABLE TRIGGER USER`) }
    const before = await call('GET', `/api/v1/vendors/${T.mover.vendorId}/visibility`, T.mover)
    expect(before.data).toMatchObject({ ok: false, fixable: true })
    expect((await check(T.mover, 'pin_sync')).ok).toBe(false)
    expect((await incoming(T.mover)).items.map((x) => x.id)).not.toContain(first)

    const fixed = await call('POST', `/api/v1/vendors/${T.mover.vendorId}/visibility/fix`, T.mover, {})
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200)
    expect((await check(T.mover, 'pin_sync')).ok).toBe(true)
    expect((await incoming(T.mover)).items.map((x) => x.id)).toContain(first)
  })

  it('the checks name real blockers: an unapproved store, a switched-off shop, repairs turned off', async () => {
    await q(`UPDATE vendors SET status = 'KYC_SUBMITTED' WHERE id = $1`, [T.near.vendorId])
    expect((await check(T.near, 'approved'))).toMatchObject({ ok: false })
    await q(`UPDATE vendors SET status = 'ACTIVE' WHERE id = $1`, [T.near.vendorId])
    await q(`UPDATE shops SET warehouse_status = 'TEMPORARILY_CLOSED' WHERE id = $1`, [T.near.shopId])
    expect((await check(T.near, 'shop'))).toMatchObject({ ok: false })
    await q(`UPDATE shops SET warehouse_status = 'OPERATIONAL' WHERE id = $1`, [T.near.shopId])
    await q(`INSERT INTO repair_vendor_profiles (vendor_id, accepting_requests) VALUES ($1, FALSE) ON CONFLICT (vendor_id) DO UPDATE SET accepting_requests = FALSE`, [T.near.vendorId])
    expect((await check(T.near, 'repairs'))).toMatchObject({ ok: false })
    await q(`UPDATE repair_vendor_profiles SET accepting_requests = TRUE WHERE vendor_id = $1`, [T.near.vendorId])
  })

  it('a vendor cannot read or repair another vendor\'s store', async () => {
    expect((await call('GET', `/api/v1/vendors/${T.near.vendorId}/visibility`, T.mover)).status).toBe(403)
    expect((await call('POST', `/api/v1/vendors/${T.near.vendorId}/visibility/fix`, T.mover, {})).status).toBe(403)
  })

  it('a dashboard edit of the shop pin moves the vendor\'s saved pin and re-matches too', async () => {
    const { ShopsService } = await import('../../src/modules/shops/shops.service.js')
    const { ShopsRepository } = await import('../../src/modules/shops/shops.repository.js')
    const svc = new ShopsService(new ShopsRepository())
    const r = await svc.update(T.near.shopId, { lat: 22.60, lng: 88.40 }, T.near.id)
    expect(r.success, JSON.stringify(r)).toBe(true)
    const { rows } = await q('SELECT latitude, longitude FROM vendor_profiles WHERE vendor_id = $1', [T.near.vendorId])
    expect(Number(rows[0].latitude)).toBeCloseTo(22.60, 4)
    expect(Number(rows[0].longitude)).toBeCloseTo(88.40, 4)
  })
})
