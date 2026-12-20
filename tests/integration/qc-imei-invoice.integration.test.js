/**
 * Visual QC + IMEI + purchase invoice for every device sale (migration 278) — real Postgres + Redis, real app over inject().
 *
 *   QCIMEI_TEST_DB=1 DB_* REDIS_* JWT_* … npx vitest run tests/integration/qc-imei-invoice.integration.test.js
 * Covers: listing create rules, invoice upload + signed links, per-device units, the public condition page,
 * auctions for BOTH audiences with devices, and packing (IMEI not asked twice).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import jwt from 'jsonwebtoken'
import { fakeImei, goodAnswers, makeInvoice, usedPhoneFields } from './imei-helper.js'

const d = process.env.QCIMEI_TEST_DB ? describe : describe.skip
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF')
const photos = ['https://x.test/1.jpg', 'https://x.test/2.jpg', 'https://x.test/3.jpg']

d('QC + IMEI + invoice at listing / auction time (real database)', () => {
  let q, pool, redis, app, listings, units, svc
  const U = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const one = async (sql, p) => (await q(sql, p)).rows[0]
  const tokenOf = (u) => jwt.sign({ id: u.uid || u.id, role: u.role, session_version: u.sv }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' })
  const http = async (method, url, who, payload, headers = {}) => {
    const res = await app.inject({ method, url, headers: { ...(who ? { authorization: `Bearer ${tokenOf(who)}` } : {}), ...headers }, payload })
    let body = null; try { body = res.json() } catch { /* a file */ }
    return { status: res.statusCode, body, data: body?.data, res }
  }
  const multipart = (buf, filename = 'inv.pdf') => {
    const b = `----qc${rand()}`
    const head = Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`)
    return { payload: Buffer.concat([head, buf, Buffer.from(`\r\n--${b}--\r\n`)]), headers: { 'content-type': `multipart/form-data; boundary=${b}` } }
  }
  const vscope = (v = U.seller) => ({ vendorId: v.id, actorId: v.userId })
  const base = (over = {}) => ({ name: 'Phone ' + rand(), categoryId: U.cat, condition: 'NEW', stock: 2, price: 30000, mrp: 35000, images: photos, specifications: { product_type: 'mobile' }, ...over })

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000' })
    const db = await import('../../src/config/database.js')
    q = db.query; pool = db.pool
    redis = (await import('../../src/config/redis.js')).redis
    listings = (await import('../../src/modules/listings/listings.service.js')).listingsService
    units = await import('../../src/modules/listing-units/units.service.js')
    svc = {
      admin: await import('../../src/modules/auctions/auction-admin.service.js'),
      bid: await import('../../src/modules/auctions/auction-bidding.service.js'),
      settle: await import('../../src/modules/auctions/auction-settlement.service.js'),
      checkout: await import('../../src/modules/auctions/auction-checkout.service.js'),
      shared: await import('../../src/modules/auctions/auction.shared.js'),
      labels: await import('../../src/modules/order-labels/device-ids.js'),
      lines: await import('../../src/modules/order-labels/order-lines.js'),
    }
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp(); await app.ready()

    const admin = await one(`INSERT INTO users (phone, name, role, email) VALUES ($1,'QC Admin','ADMIN',$2) RETURNING id, role, session_version AS sv`, ['8' + rand(), `a${rand()}@t.io`])
    U.admin = { ...admin, kind: 'ADMIN', userId: admin.id, vendorId: null }
    const mkVendor = async (name) => {
      const v = await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, 'qi-' + rand(), `q${rand()}@t.io`, '63' + rand()])
      const u = await one(`INSERT INTO users (phone, name, role, email) VALUES ($1,$2,'CUSTOMER',$3) RETURNING id, role, session_version AS sv`, ['6' + rand(), name + ' owner', `v${rand()}@t.io`])
      await q(`INSERT INTO vendor_users (vendor_id, user_id, role, is_active) VALUES ($1,$2,'VENDOR_OWNER',true)`, [v.id, u.id])
      await q(`INSERT INTO addresses (user_id, address_line1, city, state, pincode, is_default) VALUES ($1,'1 Road','Kolkata','West Bengal','700001',true)`, [u.id])
      await q(`INSERT INTO wallets (user_id, balance) VALUES ($1, 500000) ON CONFLICT (user_id) DO UPDATE SET balance = 500000`, [u.id])
      const shop = await one(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, commission_rate, is_active)
        VALUES ($1,$2,$3,'1 St','Kolkata','West Bengal','700001',22.5,88.3,$4,5,true) RETURNING id`, [name + ' shop', 'qs-' + rand(), 'Q' + rand().slice(0, 6), v.id])
      return { id: v.id, vendorId: v.id, userId: u.id, uid: u.id, shopId: shop.id, role: u.role, sv: u.sv, kind: 'VENDOR' }
    }
    U.seller = await mkVendor('QI Seller'); U.buyer = await mkVendor('QI Buyer'); U.other = await mkVendor('QI Other')
    U.customer = await one(`INSERT INTO users (phone, name, role, email) VALUES ($1,'QI Customer','CUSTOMER',$2) RETURNING id, role, session_version AS sv`, ['7' + rand(), `c${rand()}@t.io`])
    await q(`INSERT INTO addresses (user_id, address_line1, city, state, pincode, is_default) VALUES ($1,'1 Road','Kolkata','West Bengal','700001',true)`, [U.customer.id])
    await q(`INSERT INTO wallets (user_id, balance) VALUES ($1, 500000) ON CONFLICT (user_id) DO UPDATE SET balance = 500000`, [U.customer.id])
    U.cat = (await one(`INSERT INTO categories (name, slug) VALUES ($1,$2) RETURNING id`, ['Smartphones ' + rand(), 'sp-' + rand()])).id
  }, 90000)

  afterAll(async () => { await app?.close(); await redis?.quit().catch(() => {}); await pool?.end().catch(() => {}) })

  beforeEach(async () => {
    await q('DELETE FROM auctions')
    await redis.flushdb()
    await q(`UPDATE wallets SET balance = 500000 WHERE user_id = ANY($1::uuid[])`, [[U.buyer.userId, U.customer.id, U.other.userId]])
    await q(`UPDATE auction_settings SET enabled = TRUE, loser_fee_refund_pct = 0, vendor_fee_share_pct = 50, vendor_auctions_require_approval = TRUE, bid_rate_limit_per_minute = 1000, blocked_states = '{}' WHERE id = TRUE`)
    svc.shared.invalidateSettingsCache()
  })

  // ── listings ───────────────────────────────────────────────────────────

  describe('vendor listings', () => {
    it('a used phone needs an IMEI and a visual checklist for every device (invoice optional); with them the units carry everything', async () => {
      const bare = base({ condition: 'USED_GOOD', conditionNotes: 'Light scratches', stock: 2 })
      await expect(listings.create(bare, vscope())).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: /visual QC.*IMEI/s })
      const f = await usedPhoneFields(U.seller.id, 2, 88)
      await expect(listings.create({ ...bare, ...f, unitImeis: ['123456789012345', f.unitImeis[1]] }, vscope())).rejects.toMatchObject({ message: /IMEI/ })

      const l = await listings.create({ ...bare, ...f }, vscope())
      const rows = (await q('SELECT unit_no, imei, invoice_id, checklist, qc, qc_score, battery_health, auto_filled FROM listing_units WHERE shop_product_id = $1 ORDER BY unit_no', [l.id])).rows
      expect(rows.map((r) => r.imei)).toEqual(f.unitImeis)
      expect(rows.every((r) => r.invoice_id === f.unitInvoiceIds[0] && r.battery_health === 88 && !r.auto_filled)).toBe(true)
      expect(rows[0].checklist.screen_glass).toBe('FLAWLESS')
      expect(rows[0].qc).toMatchObject({ version: 2, battery: { health: 88 } })
      expect(rows[0].qc_score).toBeGreaterThan(90)
    })

    it('rejects a duplicate IMEI (in the request and against inventory, 409) and a locked phone (422 DEVICE_LOCKED)', async () => {
      const bare = base({ condition: 'USED_GOOD', conditionNotes: 'Used', stock: 2 })
      const f = await usedPhoneFields(U.seller.id, 2)
      await expect(listings.create({ ...bare, ...f, unitImeis: [f.unitImeis[0], f.unitImeis[0]] }, vscope())).rejects.toMatchObject({ statusCode: 409, code: 'DUPLICATE_IMEI' })
      await listings.create({ ...bare, ...f }, vscope())
      const g = await usedPhoneFields(U.seller.id, 2)
      await expect(listings.create({ ...bare, ...g, unitImeis: [f.unitImeis[1], g.unitImeis[1]] }, vscope())).rejects.toMatchObject({ statusCode: 409, code: 'DUPLICATE_IMEI' })
      // nothing was half-created by the failed attempt
      expect((await q('SELECT COUNT(*)::int n FROM listing_units WHERE imei = $1', [g.unitImeis[1]])).rows[0].n).toBe(0)
      const locked = await usedPhoneFields(U.seller.id, 2)
      locked.unitChecklists[1].answers = await goodAnswers({ icloud_lock: 'FAIL' })
      await expect(listings.create({ ...bare, ...locked }, vscope())).rejects.toMatchObject({ statusCode: 422, code: 'DEVICE_LOCKED' })
    })

    it('a used phone can be listed with no invoice, or an invoice for only some devices (also over HTTP)', async () => {
      const bare = base({ condition: 'USED_GOOD', conditionNotes: 'Light scratches', stock: 2 })
      const f = await usedPhoneFields(U.seller.id, 2)
      const { unitInvoiceIds, ...none } = f
      const a = await listings.create({ ...bare, ...none }, vscope())
      expect((await q('SELECT COUNT(invoice_id)::int n FROM listing_units WHERE shop_product_id = $1', [a.id])).rows[0].n).toBe(0)
      const g = await usedPhoneFields(U.seller.id, 2)
      const r = await http('POST', '/api/v1/vendor/listings', U.seller, { ...bare, ...g, name: 'Some bills ' + rand(), unitInvoiceIds: [null, g.unitInvoiceIds[0]] })
      expect(r.status, JSON.stringify(r.body)).toBe(201)
      const rows = (await q('SELECT invoice_id FROM listing_units WHERE shop_product_id = $1 ORDER BY unit_no', [r.data.id])).rows
      expect(rows.map((x) => x.invoice_id)).toEqual([null, g.unitInvoiceIds[0]])
    })

    it('editing the details of a rejected listing sends it back for review; new cannot become used', async () => {
      const l = await listings.create(base({ name: 'Wrong name ' + rand() }), vscope())
      await listings.reject(l.id, 'model name', U.admin.id)
      const e = await http('PATCH', `/api/v1/vendor/listings/${l.id}`, U.seller, { specifications: { product_type: 'mobile', model: 'iPhone 11', storage: '64GB' } })
      expect(e.status, JSON.stringify(e.body)).toBe(200)
      expect(e.data).toMatchObject({ approval_status: 'PENDING', rejection_reason: null, specifications: { model: 'iPhone 11' } })
      await expect(listings.update(l.id, { condition: 'USED_GOOD' }, vscope())).rejects.toMatchObject({ statusCode: 422, code: 'CONDITION_LOCKED' })
    })

    it("an invoice must be the vendor's own", async () => {
      const foreign = await makeInvoice(U.other.id)
      await expect(listings.create(base({ invoiceId: foreign }), vscope())).rejects.toMatchObject({ code: 'INVALID_INVOICE' })
    })

    it('a NEW device takes an optional listing invoice (no IMEI, no QC)', async () => {
      expect((await listings.create(base({ name: 'No bill ' + rand() }), vscope())).invoice_id).toBeNull()
      const inv = await makeInvoice(U.seller.id)
      const l = await listings.create(base({ invoiceId: inv }), vscope())
      expect(l.invoice_id).toBe(inv)
      expect(l.invoice_url).toMatch(/^\/api\/v1\/media\/device-invoice\//)
      expect((await q('SELECT COUNT(*)::int n FROM listing_units WHERE shop_product_id = $1', [l.id])).rows[0].n).toBe(0)
      await expect(listings.create(base({ name: 'Back cover ' + rand(), specifications: { product_type: 'accessories' } }), vscope())).resolves.toBeTruthy()
      // admin (and the old v2 unitQc input) keep working
      const qc = units.defaultQc({ condition: 'USED_GOOD', productType: 'mobile' })
      await expect(listings.create(base(), { vendorId: null, actorId: U.admin.id })).resolves.toBeTruthy()
      await expect(listings.create(base({ condition: 'USED_GOOD', conditionNotes: 'Used', stock: 1, unitQc: [qc] }), { vendorId: null, actorId: U.admin.id })).resolves.toBeTruthy()
    })

    it('other used devices (laptop) keep the simple per-device QC; the listing invoice is optional', async () => {
      const qc = units.defaultQc({ condition: 'USED_GOOD', productType: 'laptop' })
      const lap = base({ name: 'Laptop ' + rand(), specifications: { product_type: 'laptop' }, condition: 'USED_GOOD', conditionNotes: 'Used', stock: 1, unitQc: [qc] })
      await expect(listings.create({ ...lap, name: 'Laptop ' + rand() }, vscope())).resolves.toBeTruthy()
      await expect(listings.create({ ...lap, invoiceId: await makeInvoice(U.seller.id) }, vscope())).resolves.toBeTruthy()
    })
  })

  // ── invoice upload + signed links ──────────────────────────────────────

  describe('device invoices', () => {
    it('uploads by real bytes, and only the owner vendor or an admin can mint a link; the link is signed and expiring', async () => {
      const up = multipart(PDF)
      const r = await http('POST', '/api/v1/vendor/device-invoices', U.seller, up.payload, up.headers)
      expect(r.status, JSON.stringify(r.body)).toBe(201)
      expect(r.data).toMatchObject({ contentType: 'application/pdf', sizeBytes: PDF.length })
      const id = r.data.id
      const bad = multipart(Buffer.from('just some text, not an invoice'), 'x.pdf')
      expect((await http('POST', '/api/v1/vendor/device-invoices', U.seller, bad.payload, bad.headers)).status).toBe(422)

      const own = await http('GET', `/api/v1/vendor/device-invoices/${id}/url`, U.seller)
      expect(own.status).toBe(200)
      expect(own.data.url).toContain(`/api/v1/media/device-invoice/${id}?exp=`)
      expect(new Date(own.data.expiresAt).getTime()).toBeGreaterThan(Date.now())
      expect((await http('GET', `/api/v1/vendor/device-invoices/${id}/url`, U.other)).status).toBe(404)
      expect((await http('GET', `/api/v1/vendor/device-invoices/${id}/url`, U.customer)).status).toBe(403)
      expect((await http('GET', `/api/v1/admin/device-invoices/${id}/url`, U.admin)).status).toBe(200)
      expect((await http('GET', `/api/v1/admin/device-invoices/${id}/url`, U.seller)).status).toBeGreaterThanOrEqual(401)

      const file = await http('GET', own.data.url, null)
      expect(file.status).toBe(200)
      expect(file.res.headers['content-type']).toBe('application/pdf')
      expect(file.res.rawPayload.subarray(0, 5).toString()).toBe('%PDF-')
      expect((await http('GET', own.data.url.replace(/sig=.{4}/, 'sig=AAAA'), null)).status).toBe(403)
      expect((await http('GET', `/api/v1/media/device-invoice/${id}`, null)).status).toBe(403)
      // a sell-evidence style signature (different HMAC namespace) cannot open an invoice
      const { signEvidence } = await import('../../src/modules/sell-requests/evidence-storage.js')
      const ev = signEvidence(id)
      expect((await http('GET', `/api/v1/media/device-invoice/${id}?exp=${ev.exp}&sig=${ev.sig}`, null)).status).toBe(403)
    })
  })

  // ── units, edit and the public page ────────────────────────────────────

  describe('per-device data', () => {
    it('vendor and admin see IMEI, invoice link and checklist report; buyers see only a "verified" flag and masked data', async () => {
      const f = await usedPhoneFields(U.seller.id, 2, 92)
      const l = await listings.create(base({ condition: 'USED_GOOD', conditionNotes: 'Used', stock: 2, ...f }), vscope())
      await q(`UPDATE shop_products SET approval_status = 'APPROVED' WHERE id = $1`, [l.id])

      const mine = await http('GET', `/api/v1/vendor/listings/${l.id}/units`, U.seller)
      expect(mine.status).toBe(200)
      expect(mine.data[0]).toMatchObject({ unit_no: 1, imei: f.unitImeis[0], invoice_id: f.unitInvoiceIds[0], battery_health: 92 })
      expect(mine.data[0].invoice_url).toMatch(/device-invoice/)
      expect(mine.data[0].checklist.screen_glass).toBe('FLAWLESS')
      expect(mine.data[0].checklist_report.passed).toBeGreaterThan(20)
      const adm = await http('GET', `/api/v1/admin/listings/${l.id}/units`, U.admin)
      expect(adm.data[1]).toMatchObject({ imei: f.unitImeis[1], battery_health: 92 })
      expect(adm.data[1].invoice_url).toBeTruthy()
      expect((await http('GET', `/api/v1/admin/listings/${l.id}`, U.admin)).data).toHaveProperty('invoice_url')

      // public
      const pub = await http('GET', `/api/v1/product-page/condition/${l.product_id}`, null)
      expect(pub.data).toMatchObject({ has_invoice: true })
      expect(pub.data.checklist_report.sections.length).toBeGreaterThan(5)
      expect(pub.data.units[0]).toMatchObject({ unit_no: 1, has_invoice: true })
      expect(JSON.stringify(pub.body)).not.toMatch(/device-invoice|invoice_url|invoice_id/)
      expect(JSON.stringify(pub.body)).not.toContain(f.unitImeis[0])
      const one1 = await http('GET', `/api/v1/product-page/units/${l.product_id}/1`, null)
      expect(one1.data.checklist_report.passed).toBeGreaterThan(20)
      expect(one1.data.has_invoice).toBe(true)

      // edit one device's QC from the checklist, and swap its invoice
      const edit = await http('PUT', `/api/v1/vendor/listings/${l.id}/units/1`, U.seller, { checklist: { answers: await goodAnswers({ wifi: 'FAIL' }) }, batteryHealth: 75, notes: 'wifi weak' })
      expect(edit.status, JSON.stringify(edit.body)).toBe(200)
      const after = (await http('GET', `/api/v1/vendor/listings/${l.id}/units/1`, U.seller)).data
      expect(after.qc.functional.wifi).toBe('FAIL')
      expect(after.battery_health).toBe(75)
      const inv2 = await makeInvoice(U.seller.id)
      expect((await http('PUT', `/api/v1/vendor/listings/${l.id}/units/1/invoice`, U.seller, { invoiceId: inv2 })).status).toBe(200)
      expect((await http('PUT', `/api/v1/vendor/listings/${l.id}/units/1/invoice`, U.seller, { invoiceId: await makeInvoice(U.other.id) })).status).toBe(422)
      // the old v2 body still works
      const v2 = units.defaultQc({ condition: 'USED_GOOD', productType: 'mobile' })
      expect((await http('PUT', `/api/v1/vendor/listings/${l.id}/units/2`, U.seller, { qc: v2 })).status).toBe(200)
      // setting an IMEI already used elsewhere is refused
      const dup = await http('PUT', `/api/v1/vendor/listings/${l.id}/units/2/imei`, U.seller, { imei: f.unitImeis[0] })
      expect(dup.status).toBe(409)
    })
  })

  // ── auctions ───────────────────────────────────────────────────────────

  /** An admin-listed used phone owned by the seller: devices without IMEI yet (the auction collects them). */
  const usedListing = async (stock = 3) => {
    const qc = units.defaultQc({ condition: 'USED_GOOD', productType: 'mobile' })
    return listings.create(base({ ownerVendorId: U.seller.id, condition: 'USED_GOOD', conditionNotes: 'Used', stock, unitQc: Array.from({ length: stock }, () => qc) }), { vendorId: null, actorId: U.admin.id })
  }
  const deviceFor = async (unitNo, over = {}) => ({ unitNo, imei: fakeImei(), invoiceId: await makeInvoice(U.seller.id), checklist: { answers: await goodAnswers() }, batteryHealth: 90, ...over })
  const create = async (actor, l, over = {}) => svc.admin.createAuction(actor, {
    productId: l.product_id, startPrice: 20000, registrationFee: 500, bidIncrement: 1000, startsAt: new Date(Date.now() - 1000).toISOString(), durationHours: 2, ...over,
  })
  const unitRows = async (spId) => (await q('SELECT unit_no, status, auction_id, imei, invoice_id, checklist IS NOT NULL AS has_cl FROM listing_units WHERE shop_product_id = $1 ORDER BY unit_no', [spId])).rows
  const stockOf = async (id) => Number((await q('SELECT stock_quantity FROM shop_products WHERE id = $1', [id])).rows[0].stock_quantity)
  const finish = async (id) => { await q(`UPDATE auctions SET starts_at = NOW() - INTERVAL '3 hours', ends_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [id]); await svc.settle.closeEndedAuctions() }
  const join = (uid, id) => svc.bid.register(uid, id, { consent: true, ip: '10.0.0.1' })
  const bid = (uid, id, amount) => svc.bid.placeBid(uid, id, { maxAmount: amount, ip: '10.0.0.1', userAgent: 'vitest' })

  describe('auction devices and invoices', () => {
    it('a vendor needs the devices (IMEI, invoice, checklist) for a used phone and an invoice for a NEW one; admins are exempt', async () => {
      const l = await usedListing()
      await expect(create(U.seller, l)).rejects.toMatchObject({ code: 'VALIDATION', message: /Choose the device/ })
      const d1 = await deviceFor(1)
      await expect(create(U.seller, l, { devices: [{ ...d1, invoiceId: undefined }] })).rejects.toMatchObject({ message: /invoice/ })
      await expect(create(U.seller, l, { devices: [{ ...d1, checklist: undefined }] })).rejects.toMatchObject({ code: 'QC_REQUIRED' })
      await expect(create(U.seller, l, { devices: [{ ...d1, imei: '123456789012345' }] })).rejects.toMatchObject({ code: 'INVALID_IMEI' })
      await expect(create(U.seller, l, { devices: [await deviceFor(1, { checklist: { answers: await goodAnswers({ google_lock: 'FAIL' }) } })] })).rejects.toMatchObject({ code: 'DEVICE_LOCKED' })
      await expect(create(U.seller, l, { devices: [await deviceFor(9)] })).rejects.toMatchObject({ code: 'NOT_FOUND' })
      await expect(create(U.seller, l, { devices: [d1, await deviceFor(2)] })).rejects.toMatchObject({ message: /exactly 1 device/ })
      await expect(create(U.seller, l, { devices: [{ ...d1, invoiceId: await makeInvoice(U.other.id) }] })).rejects.toMatchObject({ code: 'INVALID_INVOICE' })

      const a = await create(U.seller, l, { devices: [d1], audience: 'BOTH' })
      expect(a).toMatchObject({ audience: 'BOTH', quantity: 1, status: 'PENDING_APPROVAL' })
      expect(a.devices[0]).toMatchObject({ unitNo: 1, imei: d1.imei, invoiceId: d1.invoiceId })
      expect(a.devices[0].invoice_url).toMatch(/device-invoice/)
      const u1 = (await unitRows(l.id))[0]
      expect(u1).toMatchObject({ imei: d1.imei, invoice_id: d1.invoiceId, has_cl: true, status: 'AVAILABLE' }) // not held until it is scheduled

      // NEW device: invoice required for vendors, optional for admins
      const inv = await makeInvoice(U.seller.id)
      const nl = await listings.create(base({ ownerVendorId: U.seller.id, invoiceId: inv }), { vendorId: null, actorId: U.admin.id })
      const nl2 = await listings.create(base({ ownerVendorId: U.seller.id }), { vendorId: null, actorId: U.admin.id })
      await expect(create(U.seller, nl2)).rejects.toMatchObject({ message: /purchase invoice/ })
      await expect(create(U.seller, nl)).resolves.toMatchObject({ status: 'PENDING_APPROVAL' }) // falls back to the listing's own invoice
      await expect(create(U.admin, nl2)).resolves.toBeTruthy()
    })

    it('scheduling holds exactly the chosen devices (stock goes down once); cancelling puts them back; selling marks them SOLD', async () => {
      const l = await usedListing(3)
      const d2 = await deviceFor(2)
      const a = await create(U.seller, l, { devices: [d2] })
      expect(await stockOf(l.id)).toBe(3)
      await svc.admin.approveAuction(U.admin, a.id)
      expect(await stockOf(l.id)).toBe(2)
      expect((await unitRows(l.id)).map((r) => [r.unit_no, r.status, r.auction_id === a.id])).toEqual([[1, 'AVAILABLE', false], [2, 'RESERVED', true], [3, 'AVAILABLE', false]])
      // the listing's available devices stay equal to its stock (ensureUnits invents nothing)
      await units.ensureUnits(l.id)
      expect((await unitRows(l.id)).filter((r) => r.status === 'AVAILABLE').length).toBe(2)

      await svc.admin.cancel(U.admin, a.id, 'test')
      expect(await stockOf(l.id)).toBe(3)
      expect((await unitRows(l.id)).map((r) => [r.status, r.auction_id])).toEqual([['AVAILABLE', null], ['AVAILABLE', null], ['AVAILABLE', null]])

      // relist keeps the devices; a customer wins and pays → SOLD
      const re = await svc.admin.relist(U.seller, a.id, { startsAt: new Date(Date.now() - 1000).toISOString(), durationHours: 2 })
      expect(re.devices[0]).toMatchObject({ unitNo: 2, imei: d2.imei })
      await svc.admin.submitAuction(U.seller, re.id)
      await svc.admin.approveAuction(U.admin, re.id)
      await q(`UPDATE auctions SET starts_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [re.id])
      await svc.settle.startDueAuctions()
      await join(U.customer.id, re.id)
      await bid(U.customer.id, re.id, 20000)
      await finish(re.id)
      const co = await svc.checkout.checkout(U.customer.id, re.id, { paymentMethod: 'WALLET', addressId: (await one('SELECT id FROM addresses WHERE user_id = $1', [U.customer.id])).id }).catch((e) => e)
      expect(co.paid, co.message).toBe(true)
      expect((await unitRows(l.id))[1]).toMatchObject({ status: 'SOLD' })
      expect(await stockOf(l.id)).toBe(2)

      // packing: the auction's IMEI is known — nothing to type
      const so = (await one(`SELECT id FROM seller_orders WHERE order_id = $1`, [co.order_id])).id
      const view = await svc.labels.listDevices('seller', so, U.seller.id)
      expect(view).toMatchObject({ total: 1, missing: 0, complete: true })
      expect(view.devices[0].imei).toBe(d2.imei)
    })

    it('stock lost to the order-cancel path and re-reserved (payment sweep) does not trip over its own devices', async () => {
      const l = await usedListing(2)
      const a = await create(U.admin, l, { devices: [{ unitNo: 1 }] })
      expect(a.status).toBe('LIVE')
      const row = (await q('SELECT * FROM auctions WHERE id = $1', [a.id])).rows[0]
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('UPDATE auctions SET stock_reserved = FALSE WHERE id = $1', [a.id])
        row.stock_reserved = false
        await svc.settle.reserveStock(client, row)
        await client.query('COMMIT')
      } finally { client.release() }
      expect((await unitRows(l.id))[0]).toMatchObject({ status: 'RESERVED' })
    })

    it('a device already held by another auction cannot be chosen', async () => {
      const l = await usedListing(2)
      await create(U.admin, l, { devices: [{ unitNo: 1 }] })
      const other = await create(U.seller, l, { devices: [await deviceFor(1)] }).catch((e) => e)
      expect(other.code).toBeDefined()
    })
  })

  describe('auction for BOTH customers and vendors', () => {
    const bothAuction = async (over = {}) => {
      const l = await usedListing(2)
      const a = await create(U.admin, l, { audience: 'BOTH', devices: [{ unitNo: 1, imei: fakeImei(), invoiceId: await makeInvoice(U.seller.id), checklist: { answers: await goodAnswers() }, batteryHealth: 85 }], ...over })
      return { l, a }
    }

    it('is always a single unit, shows in both browse lists, and exposes masked devices + a "verified" flag only', async () => {
      const { l, a } = await bothAuction()
      expect(a).toMatchObject({ audience: 'BOTH', quantity: 1, status: 'LIVE' })
      await expect(create(U.admin, await usedListing(2), { audience: 'BOTH', quantity: 2 })).rejects.toMatchObject({ code: 'VALIDATION' })
      const customerView = (await svc.bid.listPublic(U.customer.id, { tab: 'live' })).data.map((x) => x.id)
      const vendorView = (await svc.bid.listPublic(U.buyer.userId, { tab: 'live' })).data.map((x) => x.id)
      const guestView = (await svc.bid.listPublic(null, { tab: 'live' })).data.map((x) => x.id)
      expect(customerView).toContain(a.id); expect(vendorView).toContain(a.id); expect(guestView).toContain(a.id)
      expect((await svc.bid.listPublic(U.customer.id, { tab: 'live' })).counts.live).toBeGreaterThanOrEqual(1)
      const detail = await svc.bid.getPublic(U.buyer.userId, a.id)
      expect(detail).toMatchObject({ audience: 'BOTH', quantity: 1, has_invoice: true })
      expect(detail.devices).toHaveLength(1)
      expect(detail.devices[0]).toMatchObject({ unitNo: 1, batteryHealth: 85, hasInvoice: true })
      expect(detail.devices[0].imeiMasked).toMatch(/^•+\d{4}$/)
      expect(detail.devices[0].checklistReport.passed).toBeGreaterThan(20)
      expect(Object.keys(detail.qc_report.checklist).length).toBeGreaterThan(30) // the old flat shape, every answered row
      expect(JSON.stringify(detail)).not.toMatch(/device-invoice|"imei":|invoice_url/)
      const full = await svc.admin.getManage(U.seller, a.id)
      expect(full.auction.devices[0].imei).toBeTruthy()
      expect(full.auction.devices[0].invoice_url).toMatch(/device-invoice/)
      expect(full.auction.invoice_url).toBeNull()
      // filters
      expect((await svc.admin.listManage(U.admin, { audience: 'BOTH' })).data.map((x) => x.id)).toContain(a.id)
      expect((await svc.admin.listManage(U.admin, { audience: 'B2B' })).data.map((x) => x.id)).not.toContain(a.id)
      expect(l.id).toBeTruthy()
    })

    it('customers and verified vendors can both bid; the seller and unverified accounts cannot', async () => {
      const { a } = await bothAuction()
      await expect(join(U.seller.userId, a.id)).rejects.toMatchObject({ code: 'OWN_AUCTION' })
      await expect(join(U.customer.id, a.id)).resolves.toBeTruthy()
      await expect(join(U.buyer.userId, a.id)).resolves.toBeTruthy()
      await bid(U.customer.id, a.id, 20000)
      const r = await bid(U.buyer.userId, a.id, 22000)
      expect(r).toBeTruthy()
      expect((await svc.bid.listWatching(U.customer.id)).data.map((x) => x.id)).toContain(a.id)
      expect((await svc.bid.listWatching(U.buyer.userId)).data.map((x) => x.id)).toContain(a.id)
    })

    it('a vendor winner checks out on the B2B channel with the business address; a customer winner on B2C', async () => {
      const { a } = await bothAuction()
      await join(U.customer.id, a.id); await join(U.buyer.userId, a.id)
      await bid(U.customer.id, a.id, 20000); await bid(U.buyer.userId, a.id, 23000)
      await finish(a.id)
      expect((await one('SELECT winner_id FROM auctions WHERE id = $1', [a.id])).winner_id).toBe(U.buyer.userId)
      await q(`INSERT INTO vendor_profiles (vendor_id, address_line1, city, state, pincode) VALUES ($1,'9 Biz Lane','Kolkata','West Bengal','700002') ON CONFLICT (vendor_id) DO UPDATE SET address_line1 = '9 Biz Lane', city = 'Kolkata', pincode = '700002'`, [U.buyer.id])
      const co = await svc.checkout.checkout(U.buyer.userId, a.id, { paymentMethod: 'WALLET' }) // no address: the business profile address is used
      expect(co.paid).toBe(true)
      expect((await one('SELECT delivery_address FROM orders WHERE id = $1', [co.order_id])).delivery_address).toMatchObject({ address_line1: '9 Biz Lane', label: 'Business' })
      expect(await one('SELECT order_channel FROM orders WHERE id = $1', [co.order_id])).toMatchObject({ order_channel: 'B2B' })
      expect((await one(`SELECT channel FROM seller_orders WHERE order_id = $1`, [co.order_id])).channel).toBe('B2B')

      const { a: a2 } = await bothAuction()
      await join(U.customer.id, a2.id)
      await bid(U.customer.id, a2.id, 20000)
      await finish(a2.id)
      const c2 = await svc.checkout.checkout(U.customer.id, a2.id, { paymentMethod: 'WALLET', addressId: (await one('SELECT id FROM addresses WHERE user_id = $1', [U.customer.id])).id })
      expect(await one('SELECT order_channel FROM orders WHERE id = $1', [c2.order_id])).toMatchObject({ order_channel: 'B2C' })
      expect((await svc.admin.listOrders(U.admin, { audience: 'BOTH' })).data.length).toBe(2)
    })

    it('B2C and B2B auctions keep their old rules', async () => {
      const retail = await create(U.admin, await listings.create(base({ ownerVendorId: U.seller.id, invoiceId: await makeInvoice(U.seller.id) }), { vendorId: null, actorId: U.admin.id }))
      await expect(join(U.buyer.userId, retail.id)).rejects.toMatchObject({ code: 'CUSTOMERS_ONLY' })
      expect((await svc.bid.listPublic(U.buyer.userId, { tab: 'live' })).data.map((x) => x.id)).not.toContain(retail.id)
    })
  })

  // ── packing: pick from the recorded IMEIs ──────────────────────────────

  describe('packing of a used retail order', () => {
    it('offers the IMEIs recorded at listing time; picking one links that device and keeps available = stock', async () => {
      const f = await usedPhoneFields(U.seller.id, 3)
      const l = await listings.create(base({ name: 'iPhone Pick ' + rand(), condition: 'USED_GOOD', conditionNotes: 'Used', stock: 3, ...f }), vscope())
      // a customer buys one: stock 3 → 2 (the lowest device is auto-marked sold, unlinked)
      const o = await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, status, payment_method, payment_status, is_marketplace)
        VALUES ($1,$2,'[]',30000,30000,'{"name":"A","line1":"5 Rd","city":"Kochi","pincode":"682001"}','CONFIRMED','ONLINE','PAID',TRUE) RETURNING id`, ['QI' + rand(), U.customer.id])
      const so = await one(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status, item_subtotal) VALUES ($1,$2,$3,$4,'PACKED',30000) RETURNING id`, [o.id, 'QI' + rand() + '-1', U.seller.id, U.seller.shopId])
      const item = await one(`INSERT INTO order_items (order_id, product_id, shop_product_id, product_name, unit_price, quantity, subtotal, seller_order_id) VALUES ($1,$2,$3,$4,30000,1,30000,$5) RETURNING id`, [o.id, l.product_id, l.id, l.name, so.id])
      await q('UPDATE shop_products SET stock_quantity = 2 WHERE id = $1', [l.id])
      await units.ensureUnits(l.id)
      expect((await unitRows(l.id)).map((r) => r.status)).toEqual(['SOLD', 'AVAILABLE', 'AVAILABLE'])

      const before = await svc.labels.listDevices('seller', so.id, U.seller.id)
      expect(before.devices[0].imei).toBeNull()
      // the auto-sold device comes first (likely the one in the box), then the ones still for sale
      expect(before.devices[0].choices.map((c) => c.imei)).toEqual([f.unitImeis[0], f.unitImeis[1], f.unitImeis[2]])

      await svc.labels.saveDevices('seller', so.id, U.seller.id, [{ lineKey: String(item.id), unitNo: 1, imei: f.unitImeis[2] }])
      const rows = await q('SELECT unit_no, status, seller_order_item_id FROM listing_units WHERE shop_product_id = $1 ORDER BY unit_no', [l.id]).then((r) => r.rows)
      expect(rows.map((r) => [r.unit_no, r.status, r.seller_order_item_id === item.id])).toEqual([[1, 'AVAILABLE', false], [2, 'AVAILABLE', false], [3, 'SOLD', true]])
      expect(rows.filter((r) => r.status === 'AVAILABLE').length).toBe(await stockOf(l.id)) // invariant
      await units.ensureUnits(l.id)
      expect((await q('SELECT COUNT(*)::int n FROM listing_units WHERE shop_product_id = $1', [l.id])).rows[0].n).toBe(3) // no phantom device
      const done = await svc.labels.listDevices('seller', so.id, U.seller.id)
      expect(done).toMatchObject({ missing: 0, complete: true })
      // typing another valid IMEI is still allowed
      // re-pick the auto-sold device: it is only linked, nothing else changes status
      await svc.labels.saveDevices('seller', so.id, U.seller.id, [{ lineKey: String(item.id), unitNo: 1, imei: f.unitImeis[0] }])
      const again = await q('SELECT unit_no, status, seller_order_item_id FROM listing_units WHERE shop_product_id = $1 ORDER BY unit_no', [l.id]).then((r) => r.rows)
      expect(again.filter((r) => r.status === 'AVAILABLE').length).toBe(await stockOf(l.id))
      expect(again.filter((r) => r.seller_order_item_id === item.id).map((r) => r.unit_no)).toHaveLength(1)
      const typed = fakeImei()
      await svc.labels.saveDevices('seller', so.id, U.seller.id, [{ lineKey: String(item.id), unitNo: 1, imei: typed }])
      expect((await svc.labels.listDevices('seller', so.id, U.seller.id)).devices[0].imei).toBe(typed)
    })

    it('one-phone listing: after the sale the only device is still offered at packing', async () => {
      const f = await usedPhoneFields(U.seller.id, 1)
      const l = await listings.create(base({ name: 'iPhone Solo ' + rand(), condition: 'USED_GOOD', conditionNotes: 'Used', stock: 1, ...f }), vscope())
      const o = await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, status, payment_method, payment_status, is_marketplace)
        VALUES ($1,$2,'[]',30000,30000,'{"name":"A","line1":"5 Rd","city":"Kochi","pincode":"682001"}','CONFIRMED','ONLINE','PAID',TRUE) RETURNING id`, ['QS' + rand(), U.customer.id])
      const so = await one(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status, item_subtotal) VALUES ($1,$2,$3,$4,'PACKED',30000) RETURNING id`, [o.id, 'QS' + rand() + '-1', U.seller.id, U.seller.shopId])
      const item = await one(`INSERT INTO order_items (order_id, product_id, shop_product_id, product_name, unit_price, quantity, subtotal, seller_order_id) VALUES ($1,$2,$3,$4,30000,1,30000,$5) RETURNING id`, [o.id, l.product_id, l.id, l.name, so.id])
      await q('UPDATE shop_products SET stock_quantity = 0 WHERE id = $1', [l.id])
      await units.ensureUnits(l.id)
      const before = await svc.labels.listDevices('seller', so.id, U.seller.id)
      expect(before.devices[0].choices.map((c) => c.imei)).toEqual([f.unitImeis[0]])
      await svc.labels.saveDevices('seller', so.id, U.seller.id, [{ lineKey: String(item.id), unitNo: 1, imei: f.unitImeis[0] }])
      const rows = await q('SELECT status, seller_order_item_id FROM listing_units WHERE shop_product_id = $1', [l.id]).then((r) => r.rows)
      expect(rows).toEqual([{ status: 'SOLD', seller_order_item_id: item.id }])
    })
  })
})
