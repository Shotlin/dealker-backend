import { beforeAll, afterAll, describe, it, expect } from 'vitest'
import { makeInvoice, usedPhoneFields } from './imei-helper.js'
import jwt from 'jsonwebtoken'
import crypto from 'node:crypto'

const suite = process.env.B2B_DEVICE_TEST_DB ? describe : describe.skip
suite('B2B inspected device quotations', () => {
  const IMEI = {} // unit no → the IMEI the listing was created with
  let app, origin, q, seller, buyer, other, listing, newListing, requirement, qc
  const suffix = crypto.randomBytes(4).toString('hex')
  const imeiBase = `35${String(parseInt(suffix, 16)).padStart(12, '0')}`
  const imeiCheck = (10 - [...imeiBase].reduce((sum, digit, i) => {
    const doubled = Number(digit) * (i % 2 ? 2 : 1)
    return sum + (doubled > 9 ? doubled - 9 : doubled)
  }, 0) % 10) % 10
  const imei = `${imeiBase}${imeiCheck}`
  const mkVendor = async (name, n) => {
    const vendor = (await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, `${name}-${suffix}`, `${name}-${suffix}@test.invalid`, `8${String(parseInt(suffix, 16) + n).slice(-9).padStart(9, '0')}`])).rows[0]
    const user = (await q(`INSERT INTO users (phone, name, role) VALUES ($1,$2,'CUSTOMER') RETURNING id, session_version`, [`9${String(parseInt(suffix, 16) + n).slice(-9).padStart(9, '0')}`, name])).rows[0]
    await q(`INSERT INTO vendor_users (vendor_id,user_id,role) VALUES ($1,$2,'VENDOR_OWNER')`, [vendor.id, user.id])
    await q(`INSERT INTO shops (name,slug,branch_code,address_line1,city,state,pincode,lat,lng,vendor_id,commission_rate,is_active) VALUES ($1,$2,$3,'Road','Delhi','Delhi','110001',28.6,77.2,$4,5,true)`, [name, `${name}-shop-${suffix}`, `${n}${suffix}`.slice(0, 9), vendor.id])
    return { ...vendor, userId: user.id, token: jwt.sign({ id: user.id, role: 'CUSTOMER', session_version: user.session_version }, process.env.JWT_ACCESS_SECRET) }
  }
  const call = async (vendor, method, url, payload) => {
    const response = await fetch(`${origin}/api/v1${url}`, {
      method,
      headers: { authorization: `Bearer ${vendor.token}`, ...(payload && { 'content-type': 'application/json' }) },
      body: payload == null ? undefined : JSON.stringify(payload),
    })
    const body = await response.text()
    return { statusCode: response.status, body, json: () => JSON.parse(body) }
  }
  beforeAll(async () => {
    const db = await import('../../src/config/database.js'); q = db.query
    const { buildApp } = await import('../../src/app.js')
    const { listingsService } = await import('../../src/modules/listings/listings.service.js')
    const { defaultQc } = await import('../../src/modules/listing-units/units.service.js')
    app = await buildApp(); origin = await app.listen({ host: '127.0.0.1', port: 0 })
    seller = await mkVendor('seller', 1); buyer = await mkVendor('buyer', 2); other = await mkVendor('other', 3)
    const category = (await q(`INSERT INTO categories (name,slug) VALUES ($1,$2) RETURNING id`, ['Phone', `phone-${suffix}`])).rows[0]
    qc = defaultQc({ condition: 'USED_GOOD', productType: 'mobile' })
    listing = await listingsService.create({ name: 'iPhone test', brand: 'Apple', categoryId: category.id, condition: 'USED_GOOD', conditionNotes: 'Used', stock: 2, ...(await usedPhoneFields(seller.id, 2)), images: ['https://example.invalid/1', 'https://example.invalid/2', 'https://example.invalid/3'], sellB2c: false, sellB2b: true, wholesalePrice: 10000, moq: 1 }, { vendorId: seller.id, actorId: seller.userId })
    newListing = await listingsService.create({ name: 'New iPhone test', brand: 'Apple', categoryId: category.id, condition: 'NEW', stock: 2, invoiceId: await makeInvoice(seller.id), images: ['https://example.invalid/1', 'https://example.invalid/2', 'https://example.invalid/3'], sellB2c: false, sellB2b: true, wholesalePrice: 10000, moq: 1 }, { vendorId: seller.id, actorId: seller.userId })
    for (const u of (await q('SELECT unit_no, imei FROM listing_units WHERE shop_product_id=$1', [listing.id])).rows) IMEI[u.unit_no] = u.imei
    await q(`UPDATE shop_products SET approval_status='APPROVED', listing_status='ACTIVE' WHERE id=$1`, [listing.id])
    await q(`UPDATE listing_units SET auto_filled=TRUE WHERE shop_product_id=$1 AND unit_no=2`, [listing.id])
    await q(`UPDATE listing_units SET qc_photos=$2 WHERE shop_product_id=$1`, [listing.id, JSON.stringify(['https://example.invalid/front', 'https://example.invalid/back'])])
    const resp = await call(buyer, 'POST', '/vendor/b2b/requirements', { productName: 'iPhone test', quantity: 20, responseDeadline: new Date(Date.now() + 86400000).toISOString() })
    expect(resp.statusCode, resp.body).toBe(201); requirement = resp.json().data.id
  }, 90000)
  afterAll(async () => { await app?.close(); const { closePool } = await import('../../src/config/database.js'); await closePool() })
  const quoteWithPrices = ({ total, device_prices }) => ({ total, device_prices })
  const priced = (...entries) => ({
    quantity: entries.length,
    unitNos: entries.map(([no]) => no),
    devicePrices: entries.map(([unitNo, unitPrice]) => ({ unitNo, unitPrice })),
  })
  // Demand awards are direct deals now; these tests cover the older escrow path, so put the order back into its unpaid-escrow state.
  const asEscrow = (requirementId) => q(`UPDATE b2b_orders SET direct=false, status='PENDING_PAYMENT', paid_at=NULL, commission_percent=10, commission_amount=ROUND(subtotal*0.10,2), seller_payable=subtotal-ROUND(subtotal*0.10,2) WHERE requirement_id=$1 AND status='PAID'`, [requirementId])
  it('accepts one inspected phone and rejects an auto-filled phone', async () => {
    const body = { listingId: listing.id, ...priced([1, 10000]) }
    const withoutDevices = await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/quote`, { quantity: 1, unitPrice: 10000 })
    expect(withoutDevices.statusCode).toBe(400)
    await q(`UPDATE listing_units SET qc_photos='[]' WHERE shop_product_id=$1 AND unit_no=1`, [listing.id])
    const missingPhotos = await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/quote`, body)
    expect(missingPhotos.statusCode).toBe(400)
    const photos = ['https://example.invalid/front', 'https://example.invalid/back']
    const unauthorized = await call(other, 'PUT', `/vendor/listings/${listing.id}/units/1/photos`, { photos })
    expect(unauthorized.statusCode).not.toBe(200)
    const saved = await call(seller, 'PUT', `/vendor/listings/${listing.id}/units/1/photos`, { photos })
    expect(saved.statusCode, saved.body).toBe(200)
    const video = 'https://example.invalid/clip.mp4'
    const path = `/vendor/listings/${listing.id}/units/1/photos`
    const videoOf = async () => (await call(seller, 'GET', `/vendor/listings/${listing.id}/units`)).body
    expect((await call(seller, 'PUT', path, { photos, videoUrl: video })).statusCode).toBe(200)
    expect(await videoOf()).toContain(video)
    await call(seller, 'PUT', path, { photos }) // an older app leaves the video alone
    expect(await videoOf()).toContain(video)
    await call(seller, 'PUT', path, { photos, videoUrl: null })
    expect(await videoOf()).not.toContain(video)
    let res = await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/quote`, body)
    expect(res.statusCode, res.body).toBe(200); expect(res.json().data.unit_nos).toEqual([1])
    res = await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/quote`, { ...body, ...priced([2, 11000]) })
    expect(res.statusCode).toBe(400); expect(res.json().code).toBe('QC_INCOMPLETE')
    res = await call(other, 'POST', `/vendor/b2b/requirements/${requirement}/quote`, body)
    expect(res.statusCode).toBe(400)
    res = await call(seller, 'PUT', `/vendor/listings/${listing.id}/units/2`, { qc })
    expect(res.statusCode, res.body).toBe(200)
    res = await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/quote`, { ...body, ...priced([2, 11000]) })
    expect(res.statusCode, res.body).toBe(200)
  })
  it('rejects a batch larger than stock', async () => {
    const res = await call(seller, 'POST', `/vendor/b2b/requirements/${requirement}/quote`, { listingId: listing.id, ...priced([1, 10000], [2, 11000], [3, 12000]) })
    expect(res.statusCode).toBe(400); expect(res.json().code).toBe('QC_INCOMPLETE')
  })
  it('requires a saved inspection for new-stock devices too', async () => {
    const devices = await call(seller, 'GET', `/vendor/listings/${newListing.id}/units`)
    expect(devices.statusCode, devices.body).toBe(200)
    expect(devices.json().data).toHaveLength(2)
    expect(devices.json().data[0].inspected).toBe(false)
    const inspected = await call(seller, 'PUT', `/vendor/listings/${newListing.id}/units/1`, { qc })
    expect(inspected.statusCode, inspected.body).toBe(200)
    const again = await call(seller, 'GET', `/vendor/listings/${newListing.id}/units`)
    expect(again.json().data[0].inspected).toBe(true)
    let response = await call(other, 'PUT', `/vendor/listings/${newListing.id}/units/1/imei`, { imei: '490154203237518' })
    expect(response.statusCode).not.toBe(200)
    response = await call(seller, 'PUT', `/vendor/listings/${newListing.id}/units/1/imei`, { imei: '490154203237519' })
    expect(response.statusCode).toBe(400)
    response = await call(seller, 'PUT', `/vendor/listings/${newListing.id}/units/1/imei`, { imei })
    expect(response.statusCode, response.body).toBe(200)
    const afterImei = await call(seller, 'GET', `/vendor/listings/${newListing.id}/units`)
    expect(afterImei.json().data[0].inspected).toBe(false)
  })
  it('reserves the quoted device when awarded', async () => {
    const detail = await call(seller, 'GET', `/vendor/b2b/requirements/${requirement}`)
    const quote = detail.json().data.quotes[0]
    const res = await call(buyer, 'POST', `/vendor/b2b/requirements/${requirement}/award`, { selections: [{ quoteId: quote.id, quantity: 1 }] })
    expect(res.statusCode, res.body).toBe(200)
    await asEscrow(requirement)
    const device = (await q(`SELECT status, b2b_order_id FROM listing_units WHERE shop_product_id=$1 AND unit_no=2`, [listing.id])).rows[0]
    expect(device).toMatchObject({ status: 'RESERVED', b2b_order_id: res.json().data[0].id })
  })
  it('releases an expired reservation and reopens the remaining demand', async () => {
    await q(`UPDATE listing_units SET reserved_at=NOW()-interval '46 minutes' WHERE shop_product_id=$1 AND unit_no=2`, [listing.id])
    const { releaseStale } = await import('../../src/modules/listing-units/units.service.js')
    await releaseStale()
    const device = (await q(`SELECT status FROM listing_units WHERE shop_product_id=$1 AND unit_no=2`, [listing.id])).rows[0]
    const demand = (await q(`SELECT status, quantity_awarded FROM b2b_requirements WHERE id=$1`, [requirement])).rows[0]
    expect(device.status).toBe('AVAILABLE')
    expect(demand).toMatchObject({ status: 'OPEN', quantity_awarded: 0 })
  })
  it('awards different devices and their own prices across successive partial awards', async () => {
    const created = await call(buyer, 'POST', '/vendor/b2b/requirements', {
      productName: 'iPhone test', quantity: 3, responseDeadline: new Date(Date.now() + 86400000).toISOString(),
    })
    expect(created.statusCode, created.body).toBe(201)
    const path = `/vendor/b2b/requirements/${created.json().data.id}`
    const saved = await call(seller, 'POST', `${path}/quote`, { listingId: listing.id, ...priced([2, 10000.01], [1, 9000.02]) })
    expect(saved.statusCode, saved.body).toBe(200)
    const quote = saved.json().data
    const selections = [{ quoteId: quote.id, quantity: 1 }]
    const first = await call(buyer, 'POST', `${path}/award`, { selections })
    expect(first.statusCode, first.body).toBe(200)
    await asEscrow(created.json().data.id)
    expect(first.json().data[0]).toMatchObject({ subtotal: '10000.01', device_prices: [quote.device_prices[0]] })
    const detail = await call(buyer, 'GET', path)
    expect(detail.json().data.quotes[0].awarded_unit_nos).toEqual([2])
    const second = await call(buyer, 'POST', `${path}/award`, { selections })
    expect(second.statusCode, second.body).toBe(200)
    await asEscrow(created.json().data.id)
    expect(second.json().data[0]).toMatchObject({ subtotal: '9000.02', device_prices: [quote.device_prices[1]] })
    const cancelled = await call(buyer, 'POST', `${path}/cancel`, { reason: 'Release both unpaid devices' })
    expect(cancelled.statusCode, cancelled.body).toBe(200)
  })
  it('persists each price and charges the exact sum through award, wallet and partial settlement', async () => {
    const created = await call(buyer, 'POST', '/vendor/b2b/requirements', {
      productName: 'iPhone test', quantity: 2, responseDeadline: new Date(Date.now() + 86400000).toISOString(),
    })
    expect(created.statusCode, created.body).toBe(201)
    const path = `/vendor/b2b/requirements/${created.json().data.id}`
    const body = { listingId: listing.id, ...priced([2, 10000.01], [1, 9000.02]) }
    const missing = await call(seller, 'POST', `${path}/quote`, { ...body, devicePrices: body.devicePrices.slice(0, 1) })
    expect(missing.json().code).toBe('DEVICE_PRICE')
    const saved = await call(seller, 'POST', `${path}/quote`, { ...body, unitPrice: 1 })
    expect(saved.statusCode, saved.body).toBe(200)
    const quote = saved.json().data
    expect(quote).toMatchObject({
      total: 19000.03,
      device_prices: [{ unit_no: 2, unit_price: 10000.01 }, { unit_no: 1, unit_price: 9000.02 }],
    })
    expect((await call(other, 'GET', path)).json().data.quotes).toEqual([])
    // the buyer reads every offered device's QC and photos; the IMEI stays masked until payment
    const offered = (await call(buyer, 'GET', path)).json().data.quotes[0].devices
    expect(offered).toMatchObject([
      { unit_no: 2, unit_price: 10000.01, awarded: false, inspected: true, status: 'AVAILABLE', qc_photos: ['https://example.invalid/front', 'https://example.invalid/back'] },
      { unit_no: 1, unit_price: 9000.02, awarded: false },
    ])
    expect(offered[0].report.functional.length).toBeGreaterThan(0)
    const mask = (no) => `•••••••••••${IMEI[no].slice(-4)}`
    expect(offered.map((d) => d.imei)).toEqual([mask(2), mask(1)])
    expect((await call(seller, 'GET', path)).json().data.quotes[0].devices).toBeUndefined()
    expect((await call(seller, 'GET', `${path}/match`)).json().data.myQuote).toMatchObject(quoteWithPrices(quote))
    expect((await call(buyer, 'GET', path)).json().data.quotes[0]).toMatchObject(quoteWithPrices(quote))
    const selections = [{ quoteId: quote.id, quantity: 2 }]
    expect((await call(other, 'POST', `${path}/award`, { selections })).statusCode).toBe(403)
    const award = await call(buyer, 'POST', `${path}/award`, { selections })
    expect(award.statusCode, award.body).toBe(200)
    await asEscrow(created.json().data.id)
    const [order] = award.json().data
    expect(Number(order.subtotal)).toBe(19000.03)
    expect(order.device_prices).toEqual(quote.device_prices)
    const orderPath = `/vendor/b2b/orders/${order.id}`
    const unpaid = (await call(buyer, 'GET', orderPath)).json().data.devices
    expect(unpaid).toMatchObject([...quote.device_prices].reverse())
    expect(unpaid[0].imei).toBe(`•••••••••••${IMEI[1].slice(-4)}`)
    expect(unpaid[0].report.screen.length).toBeGreaterThan(0)

    await q(`INSERT INTO settlement_ledger (vendor_id,entry_type,amount,balance_after,reason) VALUES ($1,'ADJUSTMENT',20000,20000,'QC test funding')`, [buyer.id])
    const paid = await call(buyer, 'POST', `${path}/pay`, { method: 'WALLET' })
    expect(paid.statusCode, paid.body).toBe(200)
    expect(paid.json().data.amount).toBe(19000.03)
    const bought = (await call(buyer, 'GET', orderPath)).json().data.devices
    expect(bought.map((d) => d.imei)).toEqual([IMEI[1], IMEI[2]])
    expect(bought[0].qc_photos).toHaveLength(2)
    await q(`UPDATE b2b_orders SET status='DISPATCHED' WHERE id=$1`, [order.id])
    expect((await call(buyer, 'POST', `${orderPath}/receive`, { receivedQuantity: 1 })).statusCode).toBe(200)
    const { b2b } = await import('../../src/modules/b2b/b2b.service.js')
    await b2b.resolveDispute(order.id, { decision: 'PARTIAL', releaseQuantity: 1 }, { isAdmin: true })
    const released = (await q(`SELECT released_amount FROM b2b_orders WHERE id=$1`, [order.id])).rows[0]
    expect(Number(released.released_amount)).toBe(9000.01)
    const wallet = await call(buyer, 'GET', '/vendor/b2b/wallet')
    expect(wallet.json().data.balance).toBe(9999.99)
  })
})
