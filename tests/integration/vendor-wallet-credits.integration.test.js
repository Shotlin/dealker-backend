/**
 * One vendor balance: sales credit the owner's wallet (once), admin holds block withdrawal, release restores it,
 * and the backfill is idempotent. Real app over HTTP, real Postgres.
 *   SELL_TEST_DB=1 DB_* REDIS_* JWT_* COOKIE_SECRET SETTINGS_ENCRYPTION_KEY npx vitest run tests/integration/vendor-wallet-credits.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import jwt from 'jsonwebtoken'

const d = process.env.SELL_TEST_DB ? describe : describe.skip

d('vendor wallet: sale credits, holds, backfill', () => {
  let app, q, money, settlements
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const call = async (method, url, who, payload) => {
    const res = await app.inject({ method, url, headers: who ? { authorization: `Bearer ${who.token}` } : {}, payload })
    let body = null; try { body = res.json() } catch { /* none */ }
    return { status: res.statusCode, body, data: body?.data }
  }
  const mkUser = async (role, name) => {
    const { rows } = await q(`INSERT INTO users (phone, name, role, email) VALUES ($1,$2,$3,$4) RETURNING id, session_version`, [`9${rand()}`, name, role, `u${rand()}@x.test`])
    return { id: rows[0].id, token: jwt.sign({ id: rows[0].id, role, session_version: rows[0].session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const mkVendor = async (name, withOwner = true) => {
    const n = rand()
    const v = await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, `vw-${n}`, `w${n}@x.test`, `7${n}`])
    const u = await mkUser('CUSTOMER', `${name} owner`)
    if (withOwner) await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [v.rows[0].id, u.id])
    const shop = await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, is_active)
      VALUES ($1,$2,$3,'1 St','Kolkata','West Bengal','700001',22.57,88.36,$4,TRUE) RETURNING id`, [`${name} shop`, `vw-s-${n}`, `W${n.slice(0, 8)}`, v.rows[0].id])
    return { ...u, vendorId: v.rows[0].id, shopId: shop.rows[0].id }
  }
  const wallet = async (v) => Number((await q(`SELECT COALESCE((SELECT balance FROM wallets WHERE user_id = $1), 0) AS b`, [v.id])).rows[0].b)
  const ledger = async (v) => Number((await q(`SELECT COALESCE(SUM(amount),0) s FROM settlement_ledger WHERE vendor_id = $1`, [v.vendorId])).rows[0].s)

  /** A delivered parcel: ₹1,000 sale, ₹100 commission → ₹900 net. */
  async function parcel(vendor, deliveredDaysAgo) {
    const no = `VW${rand()}`
    const o = (await q(
      `INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, status, payment_method, payment_status, is_marketplace)
       VALUES ($1,$2,'[]',1000,1000,'{"pincode":"700001"}','DELIVERED','ONLINE','PAID',TRUE) RETURNING id`, [no, T.cust.id])).rows[0]
    const so = (await q(
      `INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status, item_subtotal, commission_rate, commission_amount, payable_to_seller, delivered_at)
       VALUES ($1,$2,$3,$4,'DELIVERED',1000,0.1,100,900, NOW() - ($5 || ' days')::interval) RETURNING id`,
      [o.id, `${no}-1`, vendor.vendorId, vendor.shopId, String(deliveredDaysAgo)])).rows[0]
    await settlements.postSellerOrderEntries(so.id)
    return { id: so.id, no }
  }

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000' })
    q = (await import('../../src/config/database.js')).query
    app = await (await import('../../src/app.js')).buildApp()
    await app.ready()
    money = await import('../../src/modules/vendor-wallet/vendor-money.js')
    const { VendorSettlementsService } = await import('../../src/modules/vendor-settlements/vendor-settlements.service.js')
    settlements = new VendorSettlementsService()
    await q(`UPDATE commission_rules SET is_active = FALSE`)
    await q(`UPDATE vendor_wallet_settings SET auto_release_from = NOW() - INTERVAL '365 days'`)
    T.admin = await mkUser('ADMIN', 'Admin')
    T.cust = await mkUser('CUSTOMER', 'Buyer')
    T.v = await mkVendor('Wallet Seller')
  }, 90000)
  afterAll(async () => { await app?.close() })

  let p1
  it('a delivered parcel still in its return window is not credited yet and shows as pending', async () => {
    p1 = await parcel(T.v, 1)
    expect(await ledger(T.v)).toBe(900)
    expect((await money.releaseParcelIfReady(p1.id)).released).toBe(false)
    expect(await wallet(T.v)).toBe(0)
    const s = await call('GET', '/api/v1/settlements/wallet-summary', T.v)
    expect(s.status, JSON.stringify(s.body)).toBe(200)
    expect(s.data).toMatchObject({ balance: 0, pending: 900, earnings: 0, withdrawable: 0 })
  })

  it('once the window is over the sale is credited to the wallet exactly once, with the order number', async () => {
    await q(`UPDATE seller_orders SET delivered_at = NOW() - INTERVAL '10 days' WHERE id = $1`, [p1.id])
    const a = await money.releaseParcelIfReady(p1.id)
    expect(a, JSON.stringify(a)).toMatchObject({ released: true, amount: 900 })
    expect(await wallet(T.v)).toBe(900)
    expect(await ledger(T.v)).toBe(0)
    const tx = (await q(`SELECT description, sub_type, type FROM wallet_transactions WHERE wallet_id = (SELECT id FROM wallets WHERE user_id = $1)`, [T.v.id])).rows
    expect(tx).toHaveLength(1)
    expect(tx[0].description).toContain(p1.no)
    // repeat: the cron, the delivery hook and a second call can all run - nothing is credited twice
    expect((await money.releaseParcelIfReady(p1.id)).released).toBe(false)
    await money.releaseReadyParcels({})
    await money.releaseReadyParcels({})
    expect(await wallet(T.v)).toBe(900)
    expect((await q(`SELECT payout_status FROM seller_orders WHERE id = $1`, [p1.id])).rows[0].payout_status).toBe('PAID')
    const s = await call('GET', '/api/v1/settlements/wallet-summary', T.v)
    expect(s.data).toMatchObject({ balance: 900, withdrawable: 900, held: 0, pending: 0 })
  })

  it('a wholesale / repair / auction credit is bounded, labelled and idempotent per source', async () => {
    const src = (await q(`SELECT gen_random_uuid() AS id`)).rows[0].id
    const credit = async () => {
      const c = await (await import('../../src/config/database.js')).getClient()
      try {
        await c.query('BEGIN')
        await c.query(`INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, idempotency_key) VALUES ($1,'GROSS_SALES',250,250,'t', $2) ON CONFLICT DO NOTHING`, [T.v.vendorId, `t:${src}`])
        const r = await money.moveLedgerToWallet(c, T.v.vendorId, 250, { key: `repair:${src}`, sourceId: src, description: 'Repair R-1', orderRef: 'R-1' })
        await c.query('COMMIT')
        return r
      } finally { c.release() }
    }
    expect((await credit())?.credited).toBe(250)
    expect(await credit()).toBeNull()
    expect(await wallet(T.v)).toBe(1150)
    expect((await q(`SELECT COUNT(*)::int n FROM wallet_transactions WHERE source_id = $1`, [src])).rows[0].n).toBe(1)
    // never more than the ledger holds
    const c = await (await import('../../src/config/database.js')).getClient()
    try { await c.query('BEGIN'); expect(await money.moveLedgerToWallet(c, T.v.vendorId, 5000, { key: `x:${src}`, sourceId: src, description: 'x' })).toBeNull(); await c.query('ROLLBACK') } finally { c.release() }
    expect(await wallet(T.v)).toBe(1150)
  })

  it('a hold blocks withdrawal of the held part, a whole-wallet hold blocks everything, release restores it', async () => {
    await q(`INSERT INTO vendor_bank_accounts (vendor_id, holder_name, account_number, ifsc) VALUES ($1,'Wallet Seller','123456789012','HDFC0001234')`, [T.v.vendorId])
    expect((await call('POST', `/api/v1/admin/vendor-wallet/vendors/${T.v.vendorId}/holds`, T.v, { amount: 300, reason: 'Checking a complaint' })).status).toBe(403)
    expect((await call('POST', `/api/v1/admin/vendor-wallet/vendors/${T.v.vendorId}/holds`, T.admin, { amount: 300 })).status).toBe(400) // reason is required
    expect((await call('POST', `/api/v1/admin/vendor-wallet/vendors/${T.v.vendorId}/holds`, T.admin, { amount: 99999, reason: 'Too much' })).status).toBe(409)
    const h = await call('POST', `/api/v1/admin/vendor-wallet/vendors/${T.v.vendorId}/holds`, T.admin, { amount: 300, reason: 'Checking a complaint' })
    expect(h.status, JSON.stringify(h.body)).toBe(200)
    const s = await call('GET', '/api/v1/settlements/wallet-summary', T.v)
    expect(s.data).toMatchObject({ balance: 1150, held: 300, withdrawable: 850, onHold: true })

    const tooMuch = await call('POST', '/api/v1/settlements/withdrawals', T.v, { amount: 900 })
    expect(tooMuch.status).toBe(409)
    expect(tooMuch.body.code).toBe('WALLET_HOLD')
    expect(await wallet(T.v)).toBe(1150)
    const okW = await call('POST', '/api/v1/settlements/withdrawals', T.v, { amount: 850 })
    expect(okW.status, JSON.stringify(okW.body)).toBeLessThan(300)
    expect(await wallet(T.v)).toBe(300) // exactly the held money is left

    const whole = await call('POST', `/api/v1/admin/vendor-wallet/vendors/${T.v.vendorId}/holds`, T.admin, { reason: 'Freeze all' })
    expect(whole.status).toBe(200)
    expect((await call('POST', '/api/v1/settlements/withdrawals', T.v, { amount: 100 })).body.code).toBe('WALLET_HOLD')

    for (const id of [h.data.id, whole.data.id]) {
      const r = await call('POST', `/api/v1/admin/vendor-wallet/vendors/${T.v.vendorId}/holds/${id}/release`, T.admin, { note: 'Sorted' })
      expect(r.status, JSON.stringify(r.body)).toBe(200)
    }
    expect((await call('POST', `/api/v1/admin/vendor-wallet/vendors/${T.v.vendorId}/holds/${h.data.id}/release`, T.admin, {})).status).toBe(409)
    expect((await call('POST', '/api/v1/settlements/withdrawals', T.v, { amount: 300 })).status).toBeLessThan(300)
    expect(await wallet(T.v)).toBe(0)
    // every hold and release left a trail
    const log = (await q(`SELECT action FROM vendor_wallet_hold_log WHERE vendor_id = $1 ORDER BY id`, [T.v.vendorId])).rows.map((r) => r.action)
    expect(log).toEqual(['HOLD', 'HOLD', 'RELEASE', 'RELEASE'])
    const list = await call('GET', '/api/v1/admin/vendor-wallet', T.admin)
    expect(list.status).toBe(200)
  })

  it('the backfill moves old released settlement money once and a second run moves nothing', async () => {
    const old = await mkVendor('Old Earner')
    await q(`INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, idempotency_key) VALUES ($1,'GROSS_SALES',700,700,'old sale',$2)`, [old.vendorId, `old:${old.vendorId}`])
    const dry = await money.backfillVendor(old.vendorId, { dryRun: true })
    expect(dry).toMatchObject({ amount: 700, moved: 0 })
    expect(await wallet(old)).toBe(0)
    expect(await money.backfillVendor(old.vendorId, { dryRun: false })).toMatchObject({ moved: 700 })
    expect(await money.backfillVendor(old.vendorId, { dryRun: false })).toMatchObject({ moved: 0 })
    expect(await wallet(old)).toBe(700)
    expect(await ledger(old)).toBe(0)
    // a vendor with no owner is skipped, nothing is lost
    const orphan = await mkVendor('No Owner', false)
    await q(`INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, idempotency_key) VALUES ($1,'GROSS_SALES',50,50,'old',$2)`, [orphan.vendorId, `old:${orphan.vendorId}`])
    expect(await money.backfillVendor(orphan.vendorId, { dryRun: false })).toMatchObject({ moved: 0 })
    expect(await ledger(orphan)).toBe(50)
  })

  it('a parcel on hold is not released, and a parcel from before the switch-on date is left alone', async () => {
    const p = await parcel(T.v, 10)
    await q(`INSERT INTO settlement_holds (vendor_id, seller_order_id, reason) VALUES ($1,$2,'check')`, [T.v.vendorId, p.id])
    await q(`UPDATE seller_orders SET payout_status = 'ON_HOLD' WHERE id = $1`, [p.id])
    expect((await money.releaseParcelIfReady(p.id)).released).toBe(false)
    expect(await wallet(T.v)).toBe(0)
    await q(`UPDATE settlement_holds SET is_active = FALSE WHERE seller_order_id = $1`, [p.id])
    await q(`UPDATE seller_orders SET payout_status = 'ELIGIBLE' WHERE id = $1`, [p.id])
    await q(`UPDATE vendor_wallet_settings SET auto_release_from = NOW() + INTERVAL '1 day'`)
    expect((await money.releaseParcelIfReady(p.id)).released).toBe(false) // delivered before the switch-on date
    await q(`UPDATE vendor_wallet_settings SET auto_release_from = NOW() - INTERVAL '365 days'`)
    expect((await money.releaseParcelIfReady(p.id)).released).toBe(true)
    expect(await wallet(T.v)).toBe(900)
  })
})
