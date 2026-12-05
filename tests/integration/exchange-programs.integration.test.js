/**
 * Exchange programs — integration tests against a REAL Postgres.
 *
 *   SELL_TEST_DB=1 DB_HOST=localhost DB_PORT=5555 DB_NAME=dealker_x DB_USER=dealker_user DB_PASSWORD=x \
 *   npx vitest run tests/integration/exchange-programs.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const d = process.env.SELL_TEST_DB ? describe : describe.skip

d('exchange programs (real database)', () => {
  let q, pool, xp, svc, listings, categories
  const F = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const qa = { ageMonths: 6, screenScratches: 'NONE', bodyDents: false, screenReplaced: false, skinReplaced: false, billAvailable: true, boxAvailable: true, chargerAvailable: true, batteryHealth: 100, powersOn: true }
  const cust = () => ({ kind: 'CUSTOMER', scopeKind: 'EXCHANGE', userId: F.user })

  const mkCategory = async (name, parent = null) =>
    (await q(`INSERT INTO categories (name, slug, parent_id, exchange_enabled) VALUES ($1,$2,$3,TRUE) RETURNING id`, [name, `${name.toLowerCase().replace(/\W+/g, '-')}-${rand()}`, parent])).rows[0].id
  const mkProduct = async (name, categoryId, price) =>
    (await q(`INSERT INTO products (name, slug, price, category_id, exchange_enabled) VALUES ($1,$2,$3,$4,TRUE) RETURNING id`, [name, `p-${rand()}`, price, categoryId])).rows[0].id

  beforeAll(async () => {
    Object.assign(process.env, { JWT_ACCESS_SECRET: 'x'.repeat(64), JWT_REFRESH_SECRET: 'y'.repeat(64), NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000' })
    const db = await import('../../src/config/database.js')
    q = db.query; pool = db.pool
    xp = await import('../../src/modules/sell-requests/exchange-programs.service.js')
    svc = await import('../../src/modules/sell-requests/sell-requests.service.js')
    listings = (await import('../../src/modules/listings/listings.service.js')).listingsService
    const { CategoriesService } = await import('../../src/modules/categories/categories.service.js')
    const { CategoriesRepository } = await import('../../src/modules/categories/categories.repository.js')
    categories = new CategoriesService(new CategoriesRepository())
    F.user = (await q(`INSERT INTO users (phone, name) VALUES ($1,'Exch Buyer') RETURNING id`, [`9${rand()}`])).rows[0].id
    F.audio = await mkCategory('Audio')
    F.headphones = await mkCategory('Headphones Cat', F.audio) // child of Audio
    F.laptops = await mkCategory('Laptops Cat')
    F.pHead = await mkProduct('boAt Rockerz 450', F.headphones, 1499)
    F.pLap = await mkProduct('Some Laptop', F.laptops, 55000)
    F.vendor = (await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ('Exchange vendor',$1,$2,$3,'ACTIVE') RETURNING id`, [`exchange-${rand()}`, `${rand()}@test.invalid`, `73${rand()}`])).rows[0].id
    F.otherVendor = (await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ('Other vendor',$1,$2,$3,'ACTIVE') RETURNING id`, [`exchange-${rand()}`, `${rand()}@test.invalid`, `74${rand()}`])).rows[0].id
    const shop = (await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, commission_rate, is_active)
      VALUES ('Exchange shop',$1,$2,'1 St','Kolkata','West Bengal','700001',22.5,88.3,$3,5,true) RETURNING id`, [`exchange-${rand()}`, `E${rand().slice(0,6)}`, F.vendor])).rows[0].id
    await q(`UPDATE products SET owner_type='VENDOR', owner_vendor_id=$2 WHERE id=$1`, [F.pHead, F.vendor])
    F.listing = (await q(`INSERT INTO shop_products (shop_id, product_id, price, stock_quantity) VALUES ($1,$2,1499,1) RETURNING id`, [shop, F.pHead])).rows[0].id
    await q(`INSERT INTO sell_device_models (name, category, variants, colors, base_price, brand) VALUES
      ('boAt Rockerz 255', 'Headphones', '["Standard"]', '["Black"]', 1000, 'boAt'),
      ('Sony WH-1000XM4', 'Headphones', '["Standard"]', '["Black"]', 12000, 'Sony')
      ON CONFLICT (name) DO NOTHING`)
  })
  afterAll(async () => { await pool.end() })

  it('a product with no programme is not eligible', async () => {
    expect((await xp.forProduct(F.pHead)).eligible).toBe(false)
  })

  it('validates programmes', async () => {
    await expect(xp.createProgram({ name: 'x', deviceTypes: [], categoryIds: [F.audio] })).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(xp.createProgram({ name: 'x', deviceTypes: ['Nope'], categoryIds: [F.audio] })).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(xp.createProgram({ name: 'x', deviceTypes: ['Headphones'], categoryIds: [] })).rejects.toMatchObject({ code: 'VALIDATION' })
    await expect(xp.createProgram({ name: 'x', deviceTypes: ['Headphones'], categoryIds: [F.audio], maxValuePct: 150 })).rejects.toMatchObject({ code: 'VALIDATION' })
  })

  it('a programme on a parent category covers its sub-category products, capped at the share of the price', async () => {
    const p = await xp.createProgram({ name: 'Audio exchange', deviceTypes: ['Headphones'], categoryIds: [F.audio], maxValuePct: 50 })
    F.program = p.id
    const info = await xp.forProduct(F.pHead)
    expect(info.eligible).toBe(true)
    expect(info.types.map((t) => t.key)).toEqual(['Headphones'])
    // 50% of ₹1,499 = 749; the Sony would be ₹12,000 so it is capped
    expect(info.types[0].upTo).toBe(750)
    expect(info.maxValue).toBe(750)
    expect((await xp.forProduct(F.pLap)).eligible).toBe(false)
  })

  it('requires both the product and its primary category to allow exchange', async () => {
    await q('UPDATE categories SET exchange_enabled = FALSE WHERE id = $1', [F.headphones])
    expect((await xp.forProduct(F.pHead)).eligible).toBe(false)
    await expect(xp.creditLimit(F.pHead, 'Headphones')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await q('UPDATE categories SET exchange_enabled = TRUE WHERE id = $1', [F.headphones])
    await q('UPDATE products SET exchange_enabled = FALSE WHERE id = $1', [F.pHead])
    expect((await xp.forProduct(F.pHead)).eligible).toBe(false)
    await expect(xp.creditLimit(F.pHead, 'Headphones')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await q('UPDATE products SET exchange_enabled = TRUE WHERE id = $1', [F.pHead])
    expect((await xp.forProduct(F.pHead)).eligible).toBe(true)
  })

  it('persists the admin category choice and invalidates the category cache', async () => {
    expect((await categories.getById(F.headphones)).exchange_enabled).toBe(true)
    expect((await categories.update(F.headphones, { exchange_enabled: false })).category.exchange_enabled).toBe(false)
    expect((await categories.getById(F.headphones)).exchange_enabled).toBe(false)
    expect((await xp.forProduct(F.pHead)).eligible).toBe(false)
    expect((await categories.update(F.headphones, { exchange_enabled: true })).category.exchange_enabled).toBe(true)
    expect((await categories.getById(F.headphones)).exchange_enabled).toBe(true)
  })

  it('limits product switches to the owner and permitted categories', async () => {
    const owner = { vendorId: F.vendor, actorId: F.user }
    const other = { vendorId: F.otherVendor, actorId: F.user }
    await expect(listings.update(F.listing, { exchangeEnabled: false }, other)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect((await listings.update(F.listing, { exchangeEnabled: false }, owner)).exchange_enabled).toBe(false)
    expect((await xp.forProduct(F.pHead)).eligible).toBe(false)
    await q('UPDATE categories SET exchange_enabled=FALSE WHERE id=$1', [F.headphones])
    await expect(listings.update(F.listing, { exchangeEnabled: true }, owner)).rejects.toMatchObject({ code: 'EXCHANGE_NOT_ALLOWED' })
    await q('UPDATE categories SET exchange_enabled=TRUE WHERE id=$1', [F.headphones])
    expect((await listings.update(F.listing, { exchangeEnabled: true }, owner)).exchange_enabled).toBe(true)
  })

  it('honours an explicit exchange choice on a new listing', async () => {
    const owner = { vendorId: F.vendor, actorId: F.user }
    const input = { name: `Exchange listing ${rand()}`, categoryId: F.headphones, condition: 'NEW', stock: 1,
      images: ['https://x.test/1', 'https://x.test/2', 'https://x.test/3'], price: 100, exchangeEnabled: false }
    const listing = await listings.create(input, owner)
    expect(listing.exchange_enabled).toBe(false)
    await q('UPDATE categories SET exchange_enabled=FALSE WHERE id=$1', [F.headphones])
    await expect(listings.create({ ...input, exchangeEnabled: true }, owner)).rejects.toMatchObject({ code: 'EXCHANGE_NOT_ALLOWED' })
    await q('UPDATE categories SET exchange_enabled=TRUE WHERE id=$1', [F.headphones])
  })

  it('requires a product for customer exchange requests', async () => {
    await expect(svc.createRequest(cust(), {
      type: 'EXCHANGE', model: 'Sony WH-1000XM4', variant: 'Standard', color: 'Black', qa,
      exchange: { newProduct: 'boAt Rockerz 450', newProductPrice: 1499 },
    })).rejects.toMatchObject({ code: 'VALIDATION', message: /Choose a product/ })
  })

  it('accepts a headphone trade-in with no IMEI and caps the credit', async () => {
    const r = await svc.createRequest(cust(), {
      type: 'EXCHANGE', model: 'Sony WH-1000XM4', variant: 'Standard', color: 'Black', qa,
      exchange: { newProduct: 'boAt Rockerz 450', newProductPrice: 1499, productId: F.pHead },
    })
    expect(r.device.category).toBe('Headphones')
    expect(r.device.imei).toMatch(/^NA-/)
    expect(r.exchange.tradeInValue).toBeLessThanOrEqual(749)
    expect(r.exchange.payable).toBe(1499 - r.exchange.tradeInValue)
  })

  it('rejects an old-device type the product does not accept', async () => {
    await expect(svc.createRequest(cust(), {
      type: 'EXCHANGE', model: 'iPhone 14', variant: '128GB', color: 'White', imei: '356938035643809', qa,
      exchange: { newProduct: 'boAt Rockerz 450', newProductPrice: 1499, productId: F.pHead },
    })).rejects.toMatchObject({ code: 'NOT_ELIGIBLE' })
  })

  it('phones still need a valid IMEI', async () => {
    await expect(svc.createRequest(cust(), {
      type: 'EXCHANGE', model: 'iPhone 14', variant: '128GB', color: 'White', imei: '123', qa,
      exchange: { newProduct: 'x', newProductPrice: 50000 },
    })).rejects.toMatchObject({ code: 'INVALID_IMEI' })
  })

  it('5 km rule: says how far the nearest live seller is and why exchange is hidden', async () => {
    const radius = await import('../../src/modules/sell-requests/exchange-radius.js')
    await q(`UPDATE shop_products SET approval_status='APPROVED', listing_status='ACTIVE', is_available=TRUE, stock_quantity=1, sell_b2c=TRUE WHERE id=$1`, [F.listing])
    // shop pin is 22.5, 88.3; 0.03° of latitude ≈ 3.3 km, 0.1° ≈ 11 km
    const near = await radius.exchangeReach(F.pHead, { lat: 22.53, lng: 88.3 })
    expect(near.ok).toBe(true)
    expect(near.nearestKm).toBeGreaterThan(3)
    expect(near.nearestKm).toBeLessThan(3.6)
    expect(await radius.exchangeReach(F.pHead, { lat: 22.6, lng: 88.3 })).toMatchObject({ ok: false, reason: 'TOO_FAR' })
    expect(await radius.exchangeReach(F.pHead, null)).toMatchObject({ ok: false, reason: 'NO_LOCATION' })
    // a B2B-only (wholesale) listing cannot unlock a customer exchange
    await q(`UPDATE shop_products SET sell_b2c=FALSE WHERE id=$1`, [F.listing])
    expect(await radius.exchangeReach(F.pHead, { lat: 22.53, lng: 88.3 })).toMatchObject({ ok: false, reason: 'NO_LIVE_SELLER' })
    await q(`UPDATE shop_products SET sell_b2c=TRUE, stock_quantity=0 WHERE id=$1`, [F.listing])
    expect(await radius.exchangeReach(F.pHead, { lat: 22.53, lng: 88.3 })).toMatchObject({ ok: false, reason: 'NO_LIVE_SELLER' })
    await q(`UPDATE shop_products SET stock_quantity=1 WHERE id=$1`, [F.listing])
    await expect(radius.assertExchangeNearby(F.pHead, { lat: 22.6, lng: 88.3 })).rejects.toMatchObject({ code: 'NOT_ELIGIBLE' })
    await expect(radius.assertExchangeNearby(F.pHead, { lat: 22.51, lng: 88.3 })).resolves.toBeUndefined()
  })

  it('inactive programmes stop applying; deleting works', async () => {
    await xp.updateProgram(F.program, { isActive: false })
    expect((await xp.forProduct(F.pHead)).eligible).toBe(false)
    expect(await xp.deleteProgram(F.program)).toEqual({ deleted: true })
  })

  it('creates a new device type that models can use', async () => {
    const label = `Gadget ${rand()}`
    const t = await xp.saveType({ label, icon: 'camera', hasBattery: true })
    expect(t.key).toBe(label)
    await expect(xp.saveType({ label })).rejects.toMatchObject({ code: 'EXISTS' })
    const m = await svc.createModel({ name: `Canon M50 ${rand()}`, category: label, variants: ['Body'], colors: ['Black'], basePrice: 30000 })
    expect(m.category).toBe(label)
    await expect(svc.createModel({ name: `X ${rand()}`, category: 'Spaceship', variants: ['a'], colors: ['b'], basePrice: 1 })).rejects.toMatchObject({ code: 'VALIDATION' })
  })
})
