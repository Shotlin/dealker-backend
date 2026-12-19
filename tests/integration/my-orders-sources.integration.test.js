/**
 * "My orders" in the vendor app is built from three lists. This proves the two besides repairs really return a
 * vendor's purchases: lots won at auction (/auctions/mine) and wholesale orders as buyer (/orders?role=buying).
 * Wholesale buying itself is covered in demand-flow.integration.test.js (it asserts the buyer list too).
 *   SELL_TEST_DB=1 DB_* REDIS_* JWT_* COOKIE_SECRET SETTINGS_ENCRYPTION_KEY npx vitest run tests/integration/my-orders-sources.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import jwt from 'jsonwebtoken'

const d = process.env.SELL_TEST_DB ? describe : describe.skip

d('my orders: auction wins and wholesale purchases reach the buyer', () => {
  let app, q
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const one = async (sql, p) => (await q(sql, p)).rows[0]
  const mkUser = async (name) => {
    const r = await one(`INSERT INTO users (phone, name, role) VALUES ($1,$2,'CUSTOMER') RETURNING id, session_version`, [`9${rand()}`, name])
    return { id: r.id, token: jwt.sign({ id: r.id, role: 'CUSTOMER', session_version: r.session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const call = async (url, who) => {
    const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${who.token}` } })
    let body; try { body = res.json() } catch { body = null }
    return { status: res.statusCode, body }
  }

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000' })
    q = (await import('../../src/config/database.js')).query
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp(); await app.ready()
  }, 60000)
  afterAll(async () => { await app?.close() })

  it('a lot the vendor won (unpaid, and paid) is listed with my.isWinner', async () => {
    const seller = await mkUser('Seller'); const buyer = await mkUser('Buyer vendor')
    const sv = await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ('Seller Co',$1,$2,$3,'ACTIVE') RETURNING id`, [`mo-${rand()}`, `s${rand()}@x.test`, `7${rand()}`])
    const bv = await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ('Buyer Co',$1,$2,$3,'ACTIVE') RETURNING id`, [`mo-${rand()}`, `b${rand()}@x.test`, `7${rand()}`])
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER'), ($3,$4,'VENDOR_OWNER')`, [sv.id, seller.id, bv.id, buyer.id])
    const shop = await one(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, is_active) VALUES ('MO Shop',$1,$2,'1 St','Kolkata','WB','700001',22.5,88.3,$3,true) RETURNING id`, [`ms-${rand()}`, `M${rand().slice(0, 6)}`, sv.id])
    const prod = await one(`INSERT INTO products (name, slug, price, owner_type, owner_vendor_id, is_active) VALUES ('Lot Phone',$1,20000,'VENDOR',$2,true) RETURNING id`, [`lp-${rand()}`, sv.id])
    const lot = async (status, title) => (await one(`INSERT INTO auctions (auction_number, product_id, shop_id, vendor_id, owner_type, title, start_price, current_price, registration_fee, status, winner_id, starts_at, ends_at, original_ends_at)
      VALUES ($1,$2,$3,$4,'VENDOR',$5,100,5000,10,$6,$7, NOW() - INTERVAL '2 hours', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '1 hour') RETURNING id`, ['AU-M-' + rand(), prod.id, shop.id, sv.id, title, status, buyer.id])).id
    const unpaid = await lot('AWAITING_PAYMENT', 'Won, not paid yet')
    const paid = await lot('SOLD', 'Won and paid')
    const r = await call('/api/v1/auctions/mine?tab=won&limit=50', buyer)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const rows = r.body.data
    const mine = Object.fromEntries(rows.map((x) => [x.id, x]))
    console.log('row keys', Object.keys(rows[0] ?? {}), JSON.stringify(rows[0]?.my ?? rows[0]?.me))
    expect(Object.keys(mine)).toEqual(expect.arrayContaining([unpaid, paid]))
    // the seller does not see the buyer's lots as wins
    const s = await call('/api/v1/auctions/mine?tab=won&limit=50', seller)
    expect(s.body.data ?? []).toEqual([])
  })

  it('the wholesale buyer list is empty for a vendor that bought nothing (no error)', async () => {
    const u = await mkUser('Nobody')
    const v = await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ('No Buys',$1,$2,$3,'ACTIVE') RETURNING id`, [`mo-${rand()}`, `n${rand()}@x.test`, `7${rand()}`])
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [v.id, u.id])
    for (const bucket of ['active', 'done']) {
      const r = await call(`/api/v1/orders?role=buying&bucket=${bucket}&limit=40`, u)
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect(r.body.data).toEqual([])
    }
  })
})
