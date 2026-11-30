import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import pg from 'pg'
import { readFile } from 'node:fs/promises'

const db = new pg.Client({ host: '/tmp', port: 55491, database: 'postgres' })
vi.mock('../../../src/config/database.js', () => ({ query: (...args) => db.query(...args) }))
import { vendorShops, vendorShopFollow } from '../../../src/modules/b2b/vendor-shops.service.js'

const buyer = '00000000-0000-0000-0000-000000000001'
const seller = '00000000-0000-0000-0000-000000000002'
const own = '00000000-0000-0000-0000-000000000011'
const other = '00000000-0000-0000-0000-000000000012'

describe.skipIf(!process.env.VENDOR_SHOPS_SCRATCH)('vendor shop database', () => {
  beforeAll(async () => {
    await db.connect()
    await db.query('CREATE SCHEMA vendor_shops_test')
    await db.query('SET search_path TO vendor_shops_test')
    await db.query(`CREATE TABLE vendors(id uuid PRIMARY KEY, name text, is_active boolean, deleted_at timestamptz, status text);
      CREATE TABLE vendor_profiles(vendor_id uuid, latitude numeric, longitude numeric);
      CREATE TABLE shops(id uuid PRIMARY KEY, vendor_id uuid, name text, logo_url text, banner_url text, city text, state text, address_line1 text, address_line2 text, pincode text, description text, created_at timestamptz DEFAULT now(), is_verified boolean, seller_rating numeric, rating_count integer, is_active boolean, deleted_at timestamptz, lat numeric, lng numeric);
      CREATE TABLE categories(id uuid PRIMARY KEY, name text, image_url text);
      CREATE TABLE products(id uuid PRIMARY KEY, owner_vendor_id uuid, deleted_at timestamptz, category_id uuid);
      CREATE TABLE shop_products(id uuid PRIMARY KEY, shop_id uuid, product_id uuid, sell_b2b boolean, wholesale_price numeric, deleted_at timestamptz, approval_status text, listing_status text, stock_quantity integer, min_order_qty integer, b2b_discount_pct numeric);`)
    await db.query(await readFile('src/database/migrations/241_vendor_shop_follows.sql', 'utf8'))
    await db.query(`INSERT INTO vendors VALUES ($1, 'Buyer', true, null, 'ACTIVE'), ($2, 'Seller', true, null, 'ACTIVE');`, [buyer, seller])
    await db.query('INSERT INTO vendor_profiles VALUES ($1, 12.9, 77.5)', [buyer])
    await db.query(`INSERT INTO shops(id,vendor_id,name,is_active,lat,lng) VALUES ($2,$1,'Own',true,12.9,77.5),($3,$4,'Other',true,12.91,77.51)`, [buyer, own, other, seller])
    await db.query(`INSERT INTO products(id,owner_vendor_id) VALUES ($1,$2),($3,$4);`, [own, buyer, other, seller])
    await db.query(`INSERT INTO shop_products(id,shop_id,product_id,sell_b2b,wholesale_price,approval_status,listing_status,stock_quantity,min_order_qty) VALUES ($1,$1,$1,true,10,'APPROVED','ACTIVE',10,1),($2,$2,$2,true,10,'APPROVED','ACTIVE',10,1)`, [own, other])
  })
  afterAll(async () => { await db.query('DROP SCHEMA IF EXISTS vendor_shops_test CASCADE'); await db.end() })
  it('excludes own shop, computes distance, and persists vendor follows', async () => {
    const shops = await vendorShops(buyer)
    expect(shops.map((s) => s.id)).toEqual([other])
    expect(shops[0].distance_km).toBeGreaterThan(0)
    expect(await vendorShopFollow(buyer, own, true)).toBeNull()
    await vendorShopFollow(buyer, other, true)
    expect((await vendorShops(buyer))[0].is_following).toBe(true)
    await vendorShopFollow(buyer, other, false)
    expect((await vendorShops(buyer))[0].is_following).toBe(false)
  })
})
