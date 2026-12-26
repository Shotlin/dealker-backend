import { beforeAll, afterAll, describe, it, expect } from 'vitest'
import jwt from 'jsonwebtoken'
import crypto from 'node:crypto'

// A vendor with NO matching stock adds the demanded phones from inside the offer, inspects each, prices each and sends the offer.
const suite = process.env.B2B_DEVICE_TEST_DB ? describe : describe.skip
suite('Bulk demand: add phones from inside the offer', () => {
  let app, origin, q, seller, buyer, requirement, qc
  const suffix = crypto.randomBytes(4).toString('hex')
  const luhn = (base) => `${base}${(10 - [...base].reduce((sum, digit, i) => { const d = Number(digit) * (i % 2 ? 2 : 1); return sum + (d > 9 ? d - 9 : d) }, 0) % 10) % 10}`
  const imeis = [1, 2, 3].map((n) => luhn(`35${String(parseInt(suffix, 16) + n).padStart(12, '0').slice(-12)}`))
  const photos = ['https://example.invalid/front', 'https://example.invalid/back']
  const mkVendor = async (name, n) => {
    const vendor = (await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, `${name}-${suffix}`, `${name}-${suffix}@test.invalid`, `8${String(parseInt(suffix, 16) + n).slice(-9).padStart(9, '0')}`])).rows[0]
    const user = (await q(`INSERT INTO users (phone, name, role) VALUES ($1,$2,'CUSTOMER') RETURNING id, session_version`, [`9${String(parseInt(suffix, 16) + n).slice(-9).padStart(9, '0')}`, name])).rows[0]
    await q(`INSERT INTO vendor_users (vendor_id,user_id,role) VALUES ($1,$2,'VENDOR_OWNER')`, [vendor.id, user.id])
    await q(`INSERT INTO shops (name,slug,branch_code,address_line1,city,state,pincode,lat,lng,vendor_id,commission_rate,is_active) VALUES ($1,$2,$3,'Road','Delhi','Delhi','110001',28.6,77.2,$4,5,true)`, [name, `${name}-shop-${suffix}`, `${n}${suffix}`.slice(0, 9), vendor.id])
    return { ...vendor, userId: user.id, token: jwt.sign({ id: user.id, role: 'CUSTOMER', session_version: user.session_version }, process.env.JWT_ACCESS_SECRET) }
  }
  const call = async (vendor, method, url, payload) => {
    const response = await fetch(`${origin}/api/v1${url}`, { method, headers: { authorization: `Bearer ${vendor.token}`, ...(payload && { 'content-type': 'application/json' }) }, body: payload == null ? undefined : JSON.stringify(payload) })
    const body = await response.text()
    return { statusCode: response.status, body, json: () => JSON.parse(body) }
  }
  beforeAll(async () => {
    const db = await import('../../src/config/database.js'); q = db.query
    const { buildApp } = await import('../../src/app.js')
    const { defaultQc } = await import('../../src/modules/listing-units/units.service.js')
    app = await buildApp(); origin = await app.listen({ host: '127.0.0.1', port: 0 })
    seller = await mkVendor('seller', 1); buyer = await mkVendor('buyer', 2)
    qc = defaultQc({ condition: 'USED_GOOD', productType: 'mobile' })
    const resp = await call(buyer, 'POST', '/vendor/b2b/requirements', { productName: 'iPhone 18 Pro 128GB', brand: 'Apple', quantity: 10, responseDeadline: new Date(Date.now() + 86400000).toISOString() })
    expect(resp.statusCode, resp.body).toBe(201); requirement = resp.json().data.id
  }, 90000)
  afterAll(async () => { await app?.close(); const { closePool } = await import('../../src/config/database.js'); await closePool() })

  it('has no stock to start with', async () => {
    const m = (await call(seller, 'GET', `/vendor/b2b/requirements/${requirement}/match`)).json().data
    expect(m.level).toBeNull(); expect(m.listings).toHaveLength(0)
  })
  it('validates the quantity and the buyer condition', async () => {
    expect((await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/stock`, { quantity: 11 })).statusCode).toBe(400)
    expect((await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/stock`, { quantity: 0 })).statusCode).toBe(400)
    expect((await call(buyer, 'POST', `/vendor/b2b/requirements/${requirement}/stock`, { quantity: 2 })).statusCode).toBe(400)
  })
  let listingId
  it('adds 3 phones without any catalogue approval and matches them', async () => {
    const res = await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/stock`, { quantity: 3, condition: 'USED_GOOD' })
    expect(res.statusCode, res.body).toBe(200); listingId = res.json().data.listingId
    const m = (await call(seller, 'GET', `/vendor/b2b/requirements/${requirement}/match`)).json().data
    expect(m.level).toBe('EXACT'); expect(m.listings).toHaveLength(1)
    expect(m.listings[0]).toMatchObject({ id: listingId, stock: 3, demand_only: true, suggested_price: null })
    const devices = (await call(seller, 'GET', `/vendor/listings/${listingId}/units`)).json().data
    expect(devices).toHaveLength(3); expect(devices.every((d) => !d.inspected)).toBe(true)
  })
  it('stays hidden from My Products and the public catalogue', async () => {
    const mine = (await call(seller, 'GET', '/vendor/listings')).json()
    expect(JSON.stringify(mine)).not.toContain(listingId)
    const row = (await q(`SELECT sp.approval_status, sp.listing_status, sp.sell_b2c, sp.sell_b2b, p.is_active FROM shop_products sp JOIN products p ON p.id=sp.product_id WHERE sp.id=$1`, [listingId])).rows[0]
    expect(row).toMatchObject({ approval_status: 'APPROVED', listing_status: 'PAUSED', sell_b2c: false, sell_b2b: false, is_active: false })
  })
  it('adding again grows the same listing, never shrinks it', async () => {
    expect((await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/stock`, { quantity: 3 })).statusCode).toBe(400)
    const res = await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/stock`, { quantity: 4, condition: 'USED_GOOD' })
    expect(res.statusCode, res.body).toBe(200); expect(res.json().data.listingId).toBe(listingId)
    expect((await call(seller, 'GET', `/vendor/listings/${listingId}/units`)).json().data).toHaveLength(4)
  })
  it('refuses an offer until every phone has an IMEI, QC and photos, then accepts per-phone prices and lets the buyer award', async () => {
    const body = (nos) => ({ listingId, quantity: nos.length, unitNos: nos, devicePrices: nos.map((n) => ({ unitNo: n, unitPrice: 50000 + n * 100 })), condition: 'USED_GOOD' })
    const early = await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/quote`, body([1, 2, 3]))
    expect(early.statusCode).toBe(400); expect(early.json().code).toBe('QC_INCOMPLETE')
    // Phone 2 gets the sell-request phone check the vendor app now sends; the others the older short QC, which must keep working.
    const { SECTIONS } = await import('../../src/modules/sell-requests/qc-checklist.js')
    const answers = Object.fromEntries(SECTIONS.flatMap((x) => x.checks).map((c) => [c.key, c.options.find((o) => o.ok === true).value]))
    const fullCheck = { checklist: { answers: { ...answers, wifi: 'FAIL' } }, batteryHealth: 88, notes: 'wifi weak' }
    const locked = await call(seller, 'PUT', `/vendor/listings/${listingId}/units/2`, { ...fullCheck, checklist: { answers: { ...answers, icloud_lock: 'FAIL' } } })
    expect(locked.statusCode, locked.body).toBe(422); expect(locked.json().code).toBe('DEVICE_LOCKED')
    for (const n of [1, 2, 3]) {
      expect((await call(seller, 'PUT', `/vendor/listings/${listingId}/units/${n}/imei`, { imei: imeis[n - 1] })).statusCode).toBe(200)
      expect((await call(seller, 'PUT', `/vendor/listings/${listingId}/units/${n}`, n === 2 ? fullCheck : { qc })).statusCode).toBe(200)
      expect((await call(seller, 'PUT', `/vendor/listings/${listingId}/units/${n}/photos`, { photos })).statusCode).toBe(200)
    }
    // An older app re-checking phone 2 with the short QC replaces the full check; the full check can then be done again.
    const reportOf2 = async () => (await call(seller, 'GET', `/vendor/listings/${listingId}/units`)).json().data.find((d) => d.unit_no === 2).checklist_report
    expect((await reportOf2()).failed).toBe(1)
    expect((await call(seller, 'PUT', `/vendor/listings/${listingId}/units/2`, { qc })).statusCode).toBe(200)
    expect(await reportOf2()).toBeNull()
    expect((await call(seller, 'PUT', `/vendor/listings/${listingId}/units/2`, fullCheck)).statusCode).toBe(200)
    const sent = await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/quote`, body([1, 2, 3]))
    expect(sent.statusCode, sent.body).toBe(200)
    const offered = (await call(buyer, 'GET', `/vendor/b2b/requirements/${requirement}`)).json().data.quotes[0]
    expect(offered.devices).toHaveLength(3)
    expect(offered.devices.map((d) => d.unit_price)).toEqual([50100, 50200, 50300])
    expect(offered.devices.every((d) => d.inspected && d.qc_photos.length === 2)).toBe(true)
    expect(offered.devices.map((d) => d.checklist_report?.failed ?? null)).toEqual([null, 1, null])
    const award = await call(buyer, 'POST', `/vendor/b2b/requirements/${requirement}/award`, { selections: [{ quoteId: offered.id, quantity: 3 }] })
    expect(award.statusCode, award.body).toBe(200)
    expect((await q(`SELECT status FROM listing_units WHERE shop_product_id=$1 AND unit_no<=3`, [listingId])).rows.every((r) => r.status === 'RESERVED')).toBe(true)
    // the order page shows the same full check
    const orderId = (await q(`SELECT id FROM b2b_orders WHERE requirement_id=$1`, [requirement])).rows[0].id
    const { orderUnits } = await import('../../src/modules/listing-units/units.service.js')
    expect((await orderUnits(orderId)).map((d) => d.checklist_report?.failed ?? null)).toEqual([null, 1, null])
  })
})
