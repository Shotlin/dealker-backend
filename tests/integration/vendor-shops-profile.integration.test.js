/** B2B Marketplace shop cards/profile: product + deal counts and categories per shop, and filtered shop products. */
import { beforeAll, afterAll, describe, it, expect } from 'vitest'
import jwt from 'jsonwebtoken'
import crypto from 'node:crypto'

const suite = process.env.B2B_DEVICE_TEST_DB ? describe : describe.skip
suite('vendor shops — profile data', () => {
  let app, origin, q, buyer, seller, shopId, catA, catB
  const suffix = crypto.randomBytes(4).toString('hex')
  const mkVendor = async (name, n) => {
    const vendor = (await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, `${name}-${suffix}`, `${name}-${suffix}@test.invalid`, `8${String(parseInt(suffix, 16) + n).slice(-9).padStart(9, '0')}`])).rows[0]
    const user = (await q(`INSERT INTO users (phone, name, role) VALUES ($1,$2,'CUSTOMER') RETURNING id, session_version`, [`9${String(parseInt(suffix, 16) + n).slice(-9).padStart(9, '0')}`, name])).rows[0]
    await q(`INSERT INTO vendor_users (vendor_id,user_id,role) VALUES ($1,$2,'VENDOR_OWNER')`, [vendor.id, user.id])
    const shop = (await q(`INSERT INTO shops (name,slug,branch_code,address_line1,city,state,pincode,lat,lng,vendor_id,commission_rate,is_active) VALUES ($1,$2,$3,'Road','Delhi','Delhi','110001',28.6,77.2,$4,5,true) RETURNING id`, [name, `${name}-shop-${suffix}`, `${n}${suffix}`.slice(0, 9), vendor.id])).rows[0]
    return { ...vendor, shopId: shop.id, token: jwt.sign({ id: user.id, role: 'CUSTOMER', session_version: user.session_version }, process.env.JWT_ACCESS_SECRET) }
  }
  const call = async (who, url) => {
    const r = await fetch(`${origin}/api/v1${url}`, { headers: { authorization: `Bearer ${who.token}` } })
    return { status: r.status, json: await r.json() }
  }
  beforeAll(async () => {
    const db = await import('../../src/config/database.js'); q = db.query
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp(); origin = await app.listen({ host: '127.0.0.1', port: 0 })
    buyer = await mkVendor('buyer', 1); seller = await mkVendor('seller', 2); shopId = seller.shopId
    catA = (await q(`INSERT INTO categories (name,slug) VALUES ('Phones A',$1) RETURNING id`, [`pa-${suffix}`])).rows[0].id
    catB = (await q(`INSERT INTO categories (name,slug) VALUES ('Audio B',$1) RETURNING id`, [`pb-${suffix}`])).rows[0].id
    const add = async (name, cat, discount) => {
      const p = (await q(`INSERT INTO products (name, slug, price, sale_price, category_id, stock_quantity, unit, images, is_active, owner_type, owner_vendor_id, condition, max_order_qty)
        VALUES ($1,$2,100,100,$3,5,'pc','[]'::jsonb,true,'VENDOR',$4,'NEW',10) RETURNING id`, [name, `${name}-${suffix}`.replace(/ /g, '-'), cat, seller.id])).rows[0].id
      await q(`INSERT INTO shop_products (shop_id, product_id, price, sale_price, mrp, stock_quantity, low_stock_threshold, max_order_qty, is_available, approval_status, min_order_qty, listing_status, sell_b2c, sell_b2b, wholesale_price, b2b_discount_pct)
        VALUES ($1,$2,100,100,100,5,0,10,true,'APPROVED',1,'ACTIVE',false,true,90,$3)`, [shopId, p, discount])
    }
    await add('Phone one', catA, 10); await add('Phone two', catA, null); await add('Buds one', catB, null)
  }, 90000)
  afterAll(async () => { await app?.close(); const { closePool } = await import('../../src/config/database.js'); await closePool() })

  it('lists product count, deal count and categories for each shop', async () => {
    const shops = (await call(buyer, '/vendor/b2b/shops')).json.data
    const s = shops.find((x) => x.id === shopId)
    expect(s).toMatchObject({ product_count: 3, deal_count: 1, pincode: '110001' })
    expect(s.categories.map((c) => [c.name, c.count])).toEqual([['Phones A', 2], ['Audio B', 1]])
    expect(s.created_at).toBeTruthy()
  })
  it('filters a shop\'s products by category and by deals', async () => {
    const all = (await call(buyer, `/vendor/b2b/shops/${shopId}/products`)).json.data
    expect(all).toHaveLength(3)
    expect((await call(buyer, `/vendor/b2b/shops/${shopId}/products?category=${catB}`)).json.data.map((i) => i.name)).toEqual(['Buds one'])
    expect((await call(buyer, `/vendor/b2b/shops/${shopId}/products?deals=true`)).json.data.map((i) => i.name)).toEqual(['Phone one'])
  })
})
