/**
 * Balance reminders (B2B + B2C partial payments) — REAL Postgres + Redis, full HTTP stack.
 *   BAL_TEST_DB=1 DB_HOST=localhost DB_PORT=5434 DB_USER=dealker_user DB_PASSWORD=dealker_password_dev DB_NAME=balance_remind_test \
 *   REDIS_PORT=6380 REDIS_DB=15 LOG_LEVEL=silent npx vitest run tests/integration/balance-reminders.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const d = process.env.BAL_TEST_DB ? describe : describe.skip

d('balance reminders (real database)', () => {
  let app, q, pool, sweep
  const F = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const call = async (method, url, token, payload) => {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload })
    let body = null; try { body = res.json() } catch { /* not json */ }
    return { status: res.statusCode, body, data: body?.data }
  }
  const login = async (phone) => {
    await call('POST', '/auth/send-otp', null, { phone })
    const r = await call('POST', '/auth/verify-otp', null, { phone, otp: '123456' })
    if (!r.data) throw new Error('login failed ' + JSON.stringify(r.body))
    return r.data.accessToken
  }
  const mkVendor = async (name, phone) => {
    const v = (await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, `br-${rand()}`, `${rand()}@t.invalid`, `75${rand()}`])).rows[0].id
    const u = (await q(`INSERT INTO users (phone, name, is_active) VALUES ($1,$2,true) RETURNING id`, [phone, name])).rows[0].id
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [v, u])
    return { id: v, userId: u }
  }
  const notifsFor = async (userId, since) => (await q(`SELECT title, body, data FROM notifications WHERE user_id = $1 AND created_at >= $2 ORDER BY created_at`, [userId, since])).rows
  const hoursAgo = (table, id, h) => q(`UPDATE ${table} SET last_balance_reminder_at = NOW() - ($2 || ' hours')::interval WHERE id = $1`, [id, String(h)])
  const row = async (table, id) => (await q(`SELECT balance_reminder_count AS n, last_balance_reminder_at AS at FROM ${table} WHERE id = $1`, [id])).rows[0]

  const mkB2b = async ({ status = 'DELIVERED', balance = 4000, paid = false, dispatchedDaysAgo = null } = {}) => {
    const req = (await q(`INSERT INTO b2b_requirements (requirement_number, buyer_vendor_id, posted_by_type, title, product_name, quantity_needed, status, response_deadline)
      VALUES ($1,$2,'VENDOR','Bulk',$3,5,'AWARDED', NOW() + interval '5 days') RETURNING id`, ['REQ-' + rand(), F.buyer.id, 'Item ' + rand()])).rows[0]
    const quote = (await q(`INSERT INTO b2b_quotes (requirement_id, seller_vendor_id, quantity_offered, unit_price) VALUES ($1,$2,5,2000) RETURNING id`, [req.id, F.seller.id])).rows[0]
    return (await q(`INSERT INTO b2b_orders (order_number, requirement_id, quote_id, buyer_vendor_id, seller_vendor_id, quantity, unit_price, subtotal, status, payment_status,
        advance_amount, balance_due, balance_paid_at, dispatched_at)
      VALUES ($1,$2,$3,$4,$5,5,2000,10000,$6,'ESCROW_HELD',$7,$8,$9, NOW() - ($10 || ' days')::interval) RETURNING id, order_number`,
      ['BR-' + rand(), req.id, quote.id, F.buyer.id, F.seller.id, status, 10000 - balance, balance, paid ? new Date() : null, String(dispatchedDaysAgo ?? 1)])).rows[0]
  }
  const mkB2c = async ({ status = 'DELIVERED', plan = 'PARTIAL', pay = 'PARTIALLY_PAID', due = 600, deliveredHoursAgo = 5 } = {}) => {
    const o = (await q(`INSERT INTO orders (order_number, customer_id, is_marketplace, status, items, subtotal, total_payable, payment_method, payment_status, delivery_address,
        payment_plan, advance_amount, amount_paid, amount_due, delivered_at, updated_at)
      VALUES ($1,$2,TRUE,$3,'[]'::jsonb,1000,1000,'ONLINE',$4,'{}'::jsonb,$5,$6,$6,$7, NOW() - ($8 || ' hours')::interval, NOW() - ($8 || ' hours')::interval) RETURNING id, order_number`,
      ['BC-' + rand(), F.customer.id, status, pay, plan, 1000 - due, due, String(deliveredHoursAgo)])).rows[0]
    await q(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, status, item_subtotal) VALUES ($1,$2,$3,$4,1000)`, [o.id, 'SO-' + rand(), F.seller.id, status === 'CANCELLED' ? 'CANCELLED' : 'DELIVERED'])
    return o
  }

  beforeAll(async () => {
    Object.assign(process.env, {
      JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET || 'x'.repeat(64), JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || 'y'.repeat(64),
      COOKIE_SECRET: process.env.COOKIE_SECRET || 'c'.repeat(40), SETTINGS_ENCRYPTION_KEY: process.env.SETTINGS_ENCRYPTION_KEY || 'd'.repeat(64),
      NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', ALLOW_DEMO_OTP: 'true',
    })
    const phones = { seller: `9${rand()}`, buyer: `8${rand()}`, other: `7${rand()}`, admin: `6${rand()}` }
    process.env.DEMO_OTP_PHONES = Object.values(phones).join(',')
    const db = await import('../../src/config/database.js')
    q = db.query; pool = db.pool
    sweep = (await import('../../src/modules/balance-reminders/balance-reminders.service.js')).sweepBalanceReminders
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp(); await app.ready()

    F.seller = await mkVendor('BR Seller', phones.seller)
    F.buyer = await mkVendor('BR Buyer', phones.buyer)
    F.other = await mkVendor('BR Other', phones.other)
    F.customer = (await q(`INSERT INTO users (phone, name, is_active) VALUES ($1,'BR Customer',true) RETURNING id`, [`5${rand()}`])).rows[0]
    F.admin = (await q(`INSERT INTO users (phone, name, role, is_active) VALUES ($1,'BR Admin','ADMIN',true) RETURNING id`, [phones.admin])).rows[0]
    F.tSeller = await login(phones.seller); F.tOther = await login(phones.other); F.tAdmin = await login(phones.admin)
  })
  afterAll(async () => { await app?.close(); await pool.end() })

  // ── B2B ────────────────────────────────────────────────────────────────────
  it('B2B sweep: reminds buyer + seller with the exact data, once per 24h, and stops after 5', async () => {
    const since = new Date(Date.now() - 1000)
    const o = await mkB2b()
    const r1 = await sweep()
    expect(r1.b2b).toBeGreaterThanOrEqual(1)
    let s = await row('b2b_orders', o.id)
    expect(s.n).toBe(1)
    const buyer = (await notifsFor(F.buyer.userId, since)).filter((n) => n.data?.orderId === o.id)
    const seller = (await notifsFor(F.seller.userId, since)).filter((n) => n.data?.orderId === o.id)
    expect(buyer).toHaveLength(1)
    expect(buyer[0].data).toEqual({ orderId: o.id, kind: 'B2B_BALANCE_REMINDER' })
    expect(buyer[0].body).toBe(`Balance of ₹4,000 due for ${o.order_number}. Pay it in the app now.`)
    expect(seller).toHaveLength(1)
    expect(seller[0].data).toEqual({ orderId: o.id, kind: 'B2B_BALANCE_REMINDER' })
    expect(seller[0].body).toBe(`Buyer has not yet paid the balance of ₹4,000 for ${o.order_number}.`)
    // first reminder raises an admin alert
    expect((await q(`SELECT 1 FROM admin_alerts WHERE dedupe_key = $1`, [`balance-reminder:b2b:${o.id}:1`])).rowCount).toBe(1)

    await sweep()                                    // within 24h: nothing
    expect((await row('b2b_orders', o.id)).n).toBe(1)

    for (let i = 2; i <= 6; i++) {
      await hoursAgo('b2b_orders', o.id, 25)
      await sweep()
      s = await row('b2b_orders', o.id)
      expect(s.n).toBe(Math.min(i, 5))
    }
    expect(s.n).toBe(5)                              // the 6th pass sent nothing
    expect((await q(`SELECT 1 FROM admin_alerts WHERE dedupe_key = $1`, [`balance-reminder:b2b:${o.id}:5`])).rowCount).toBe(1)   // final reminder alerts admin
    expect((await q(`SELECT 1 FROM admin_alerts WHERE dedupe_key = $1`, [`balance-reminder:b2b:${o.id}:3`])).rowCount).toBe(0)   // middle ones do not
    expect((await notifsFor(F.buyer.userId, since)).filter((n) => n.data?.orderId === o.id)).toHaveLength(5)
  })

  it('B2B sweep: nothing for paid, cancelled, disputed, not-yet-dispatched, or fresh-dispatched orders; dispatched >3 days is reminded', async () => {
    const paid = await mkB2b({ paid: true })
    const zero = await mkB2b({ balance: 0 })
    const cancelled = await mkB2b({ status: 'CANCELLED' })
    const disputed = await mkB2b({ status: 'DISPUTED' })
    const completed = await mkB2b({ status: 'COMPLETED' })
    const packed = await mkB2b({ status: 'PACKED' })
    const fresh = await mkB2b({ status: 'DISPATCHED', dispatchedDaysAgo: 1 })
    const old = await mkB2b({ status: 'DISPATCHED', dispatchedDaysAgo: 4 })
    await sweep()
    for (const o of [paid, zero, cancelled, disputed, completed, packed, fresh]) expect((await row('b2b_orders', o.id)).n).toBe(0)
    expect((await row('b2b_orders', old.id)).n).toBe(1)
  })

  it('B2B manual: seller-only, 1 per 6h, 404 for others, 409 when nothing is due', async () => {
    const o = await mkB2b({ status: 'DISPATCHED', dispatchedDaysAgo: 0 })
    const since = new Date(Date.now() - 1000)
    expect((await call('POST', `/vendor/b2b/orders/${o.id}/remind-balance`, F.tOther)).status).toBe(404)   // not the seller
    expect((await call('POST', `/vendor/b2b/orders/${o.id}/remind-balance`)).status).toBe(401)
    const ok = await call('POST', `/vendor/b2b/orders/${o.id}/remind-balance`, F.tSeller)
    expect(ok.status).toBe(200)
    expect(ok.data).toMatchObject({ orderId: o.id, balanceDue: 4000, balanceReminderCount: 1 })
    const b = (await notifsFor(F.buyer.userId, since)).filter((n) => n.data?.orderId === o.id)
    expect(b).toHaveLength(1); expect(b[0].data).toEqual({ orderId: o.id, kind: 'B2B_BALANCE_REMINDER' })
    const again = await call('POST', `/vendor/b2b/orders/${o.id}/remind-balance`, F.tSeller)
    expect(again.status).toBe(409); expect(again.body.code).toBe('REMINDER_RATE_LIMITED'); expect(again.body.message).toMatch(/already sent/)
    await hoursAgo('b2b_orders', o.id, 7)
    expect((await call('POST', `/vendor/b2b/orders/${o.id}/remind-balance`, F.tSeller)).status).toBe(200)
    // admin shares the same rate limit
    expect((await call('POST', `/admin/b2b/orders/${o.id}/remind-balance`, F.tAdmin)).status).toBe(409)
    await hoursAgo('b2b_orders', o.id, 7)
    expect((await call('POST', `/admin/b2b/orders/${o.id}/remind-balance`, F.tAdmin)).status).toBe(200)
    expect((await row('b2b_orders', o.id)).n).toBe(3)
    // a seller cannot use the admin route
    expect((await call('POST', `/admin/b2b/orders/${o.id}/remind-balance`, F.tSeller)).status).toBeGreaterThanOrEqual(401)
    // paid → nothing due
    const paid = await mkB2b({ paid: true })
    const nd = await call('POST', `/vendor/b2b/orders/${paid.id}/remind-balance`, F.tSeller)
    expect(nd.status).toBe(409); expect(nd.body.code).toBe('NOTHING_DUE')
  })

  it('B2B payloads expose reminder fields (vendor list + detail, admin detail)', async () => {
    const o = await mkB2b()
    await sweep()
    const list = await call('GET', '/vendor/b2b/orders?role=selling', F.tSeller)
    const mine = list.body.data.find((x) => x.id === o.id)
    expect(mine.balance_reminder_count).toBe(1); expect(mine.last_balance_reminder_at).toBeTruthy()
    expect((await call('GET', `/vendor/b2b/orders/${o.id}`, F.tSeller)).data.order.balance_reminder_count).toBe(1)
    expect((await call('GET', `/admin/b2b/orders/${o.id}`, F.tAdmin)).data.order.balance_reminder_count).toBe(1)
  })

  // ── B2C ────────────────────────────────────────────────────────────────────
  it('B2C sweep: customer + seller reminded with exact data, 24h cadence, stops after 5', async () => {
    const since = new Date(Date.now() - 1000)
    const o = await mkB2c()
    await sweep()
    expect((await row('orders', o.id)).n).toBe(1)
    const cust = (await notifsFor(F.customer.id, since)).filter((n) => n.data?.orderId === o.id)
    expect(cust).toHaveLength(1)
    expect(cust[0].data).toEqual({ orderId: o.id, kind: 'ORDER_BALANCE_REMINDER' })
    expect(cust[0].body).toBe(`Balance of ₹600 is due for order ${o.order_number}. Pay it in the app now.`)
    const ven = (await notifsFor(F.seller.userId, since)).filter((n) => n.data?.orderId === o.id)
    expect(ven).toHaveLength(1)
    expect(ven[0].body).toBe(`Customer has not yet paid the balance of ₹600 for order ${o.order_number}.`)
    expect((await q(`SELECT 1 FROM admin_alerts WHERE dedupe_key = $1`, [`balance-reminder:b2c:${o.id}:1`])).rowCount).toBe(1)
    await sweep()
    expect((await row('orders', o.id)).n).toBe(1)
    for (let i = 0; i < 6; i++) { await hoursAgo('orders', o.id, 25); await sweep() }
    expect((await row('orders', o.id)).n).toBe(5)
    expect((await q(`SELECT 1 FROM admin_alerts WHERE dedupe_key = $1`, [`balance-reminder:b2c:${o.id}:5`])).rowCount).toBe(1)
  })

  it('B2C sweep: nothing for paid, full-online, cancelled, undelivered, zero-due or just-delivered orders', async () => {
    const paid = await mkB2c({ pay: 'PAID', due: 0 })
    const full = await mkB2c({ plan: 'FULL_ONLINE', pay: 'PAID', due: 0 })
    const cancelled = await mkB2c({ status: 'CANCELLED' })
    const zero = await mkB2c({ due: 0 })
    const undelivered = await mkB2c({ status: 'CONFIRMED' })
    await q(`UPDATE orders SET delivered_at = NULL WHERE id = $1`, [undelivered.id]); await q(`UPDATE seller_orders SET status = 'CONFIRMED' WHERE order_id = $1`, [undelivered.id])
    const justNow = await mkB2c({ deliveredHoursAgo: 0 })
    const due = await mkB2c()
    await sweep()
    for (const o of [paid, full, cancelled, zero, undelivered, justNow]) expect((await row('orders', o.id)).n).toBe(0)
    expect((await row('orders', due.id)).n).toBe(1)
  })

  it('B2C manual (admin): 1 per 6h, 409 for paid orders, 404 unknown, non-admin refused; fields in order detail', async () => {
    const o = await mkB2c()
    expect((await call('POST', `/admin/orders/${o.id}/remind-balance`, F.tSeller)).status).toBeGreaterThanOrEqual(401)
    const ok = await call('POST', `/admin/orders/${o.id}/remind-balance`, F.tAdmin)
    expect(ok.status).toBe(200); expect(ok.data).toMatchObject({ balanceDue: 600, balanceReminderCount: 1 })
    const again = await call('POST', `/admin/orders/${o.id}/remind-balance`, F.tAdmin)
    expect(again.status).toBe(409); expect(again.body.code).toBe('REMINDER_RATE_LIMITED')
    await hoursAgo('orders', o.id, 7)
    expect((await call('POST', `/admin/orders/${o.id}/remind-balance`, F.tAdmin)).status).toBe(200)
    const detail = await call('GET', `/admin/orders/${o.id}`, F.tAdmin)
    expect(detail.data.balance_reminder_count).toBe(2); expect(detail.data.last_balance_reminder_at).toBeTruthy()
    const paid = await mkB2c({ pay: 'PAID', due: 0 })
    const nd = await call('POST', `/admin/orders/${paid.id}/remind-balance`, F.tAdmin)
    expect(nd.status).toBe(409); expect(nd.body.code).toBe('NOTHING_DUE')
    expect((await call('POST', `/admin/orders/00000000-0000-4000-8000-000000000000/remind-balance`, F.tAdmin)).status).toBe(404)
  })

  it('concurrent sweeps claim each reminder once', async () => {
    const o = await mkB2b()
    await Promise.all([sweep(), sweep(), sweep()])
    expect((await row('b2b_orders', o.id)).n).toBe(1)
  })
})
