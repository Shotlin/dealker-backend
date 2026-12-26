/**
 * Return first, refund after — real Postgres + the whole HTTP stack; Razorpay is a stub.
 *   RETURNS_TEST_DB=1 DB_* REDIS_* JWT_* COOKIE_SECRET SETTINGS_ENCRYPTION_KEY npx vitest run tests/integration/return-then-refund.integration.test.js
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import jwt from 'jsonwebtoken'

const d = process.env.RETURNS_TEST_DB ? describe : describe.skip

d('return first, refund after (real database)', () => {
  let app, q, settlements, money, refunds, gateway
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const call = async (method, url, token, payload) => {
    // a new address each time: the per-IP rate limit is not what is tested here
    const res = await app.inject({ remoteAddress: `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`, method, url: `/api/v1${url}`, headers: { authorization: `Bearer ${token}` }, payload })
    let body = null; try { body = res.json() } catch { /* not json */ }
    return { status: res.statusCode, body, data: body?.data }
  }
  const ok = async (...a) => { const r = await call(...a); expect(r.status, JSON.stringify(r.body)).toBeLessThan(300); return r.data }
  const one = async (sql, p) => (await q(sql, p)).rows[0]
  const mkUser = async (name, role = 'CUSTOMER') => {
    const u = await one(`INSERT INTO users (phone, name, role, is_active) VALUES ($1,$2,$3,TRUE) RETURNING id, session_version`, [`9${rand()}`, name, role])
    return { id: u.id, token: jwt.sign({ id: u.id, role, session_version: u.session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const mkVendor = async (name) => {
    const n = rand()
    const v = (await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, `rr-${n}`, `rr${n}@x.test`, `7${n}`])).id
    const owner = await mkUser(`${name} owner`)
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [v, owner.id])
    const shop = (await one(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, commission_rate, is_active)
      VALUES ($1,$2,$3,'1 St','Kolkata','West Bengal','700001',22.57,88.36,$4,2,TRUE) RETURNING id`, [`${name} shop`, `rr-s-${n}`, `R${n.slice(0, 8)}`, v])).id
    return { ...owner, vendorId: v, shopId: shop }
  }
  const wallet = async (u) => Number((await one(`SELECT COALESCE((SELECT balance FROM wallets WHERE user_id = $1), 0) AS b`, [u])).b)
  const ledger = async (v) => Number((await one(`SELECT COALESCE(SUM(amount),0) s FROM settlement_ledger WHERE vendor_id = $1`, [v])).s)
  const request = (id) => one(`SELECT r.*, o.status AS order_status, o.payment_status FROM refund_requests r JOIN orders o ON o.id = r.order_id WHERE r.id = $1`, [id])

  /** A delivered ₹1,000 order (2% commission) per vendor. online = what Razorpay holds, walletPart = wallet money used at checkout. */
  async function order(vendors, { online = 0, walletPart = 0, method = 'ONLINE', self = false, days = 1, productDays = 7 } = {}) {
    const cust = await mkUser('Return Buyer')
    const no = `RR${rand()}`; const total = 1000 * vendors.length
    const o = await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, wallet_amount, wallet_debited, delivery_address, status, payment_method, payment_plan, payment_status, is_marketplace, delivered_at)
      VALUES ($1,$2,'[]',$3,$4,$5,$6,'{"pincode":"700001","addressLine1":"1 Rd","city":"Kolkata","state":"West Bengal"}','DELIVERED',$7,$8,'PAID',TRUE, NOW() - ($9 || ' days')::interval) RETURNING id`,
    [no, cust.id, total, total - walletPart, walletPart, walletPart > 0, method, online > 0 && online < total - walletPart ? 'PARTIAL' : method === 'COD' ? 'COD' : 'FULL_ONLINE', String(days)])
    if (online) {
      await q(`INSERT INTO payments (order_id, user_id, amount, method, status, razorpay_payment_id) VALUES ($1,$2,$3,'ONLINE','PAID',$4)`, [o.id, cust.id, online, `pay_${rand()}`])
        .catch(() => q(`INSERT INTO payments (order_id, customer_id, amount, method, status, razorpay_payment_id) VALUES ($1,$2,$3,'ONLINE','PAID',$4)`, [o.id, cust.id, online, `pay_${rand()}`]))
    }
    const parcels = []
    for (const V of vendors) {
      const p = (await one(`INSERT INTO products (name, slug, price, category_id, owner_type, owner_vendor_id, return_policy_days) VALUES ('RR Phone',$1,1000,$2,'VENDOR',$3,$4) RETURNING id`, [`rr-${rand()}`, T.cat, V.vendorId, productDays])).id
      const so = (await one(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status, item_subtotal, commission_rate, commission_amount, payable_to_seller, delivered_at)
        VALUES ($1,$2,$3,$4,'DELIVERED',1000,0.02,20,980,NOW() - ($5 || ' days')::interval) RETURNING id`, [o.id, `${no}-S${parcels.length + 1}`, V.vendorId, V.shopId, String(days)])).id
      const oi = (await one(`INSERT INTO order_items (order_id, seller_order_id, product_id, product_name, quantity, unit_price, subtotal) VALUES ($1,$2,$3,'RR Phone',1,1000,1000) RETURNING id`, [o.id, so, p])).id
      await q(`INSERT INTO shipments (seller_order_id, provider, status) VALUES ($1,$2,'DELIVERED')`, [so, self ? 'SELF' : 'SHIPROCKET'])
      await settlements.postSellerOrderEntries(so)
      parcels.push({ so, oi })
    }
    return { id: o.id, no, cust, parcels }
  }
  const ask = async (o, extra = {}) => (await ok('POST', '/refund-requests', o.cust.token, { orderId: o.id, itemScope: 'ALL', description: 'Screen is broken', ...extra }), one(`SELECT id FROM refund_requests WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1`, [o.id])).then((r) => r.id)
  const approve = (id, body = {}) => ok('POST', `/admin/refund-requests/${id}/approve`, T.admin.token, body)
  const pickup = (id, V) => ok('POST', `/manage/returns/${id}/pickup`, V.token, { provider: 'SELF' })
  const stage = async (id, V) => (await ok('GET', `/manage/returns/${id}`, V.token)).stage

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000' })
    q = (await import('../../src/config/database.js')).query
    app = await (await import('../../src/app.js')).buildApp(); await app.ready()
    const { VendorSettlementsService } = await import('../../src/modules/vendor-settlements/vendor-settlements.service.js')
    settlements = new VendorSettlementsService()
    money = await import('../../src/modules/vendor-wallet/vendor-money.js')
    refunds = await import('../../src/modules/refund-requests/return-refund.service.js')
    const { __useGatewayForTest } = await import('../../src/modules/orders/order-refund.js')
    gateway = { sent: [], fail: false }
    __useGatewayForTest({ payments: {
      fetchMultipleRefund: async (pay) => ({ items: gateway.sent.filter((x) => x.pay === pay) }),
      refund: async (pay, o) => { if (gateway.fail) throw new Error('gateway down'); const r = { id: `rfnd_${rand()}`, pay, amount: o.amount, notes: o.notes }; gateway.sent.push(r); return r },
    } })
    await q(`UPDATE vendor_wallet_settings SET auto_release_from = NOW() - INTERVAL '365 days'`)
    T.admin = await mkUser('Team', 'ADMIN')
    T.cat = (await one(`INSERT INTO categories (name, slug) VALUES ('RR phones',$1) RETURNING id`, [`rr-${rand()}`])).id
  }, 120000)
  beforeEach(() => { gateway.sent.length = 0; gateway.fail = false })
  afterAll(async () => { await app?.close() })

  it('approve moves no money; the refund goes out once when the seller has the item back', async () => {
    const V = await mkVendor('RR Online'); const o = await order([V], { online: 1000 })
    const id = await ask(o)
    expect(await stage(id, V)).toBe('NEEDS_RESPONSE')
    await approve(id, { refundTo: 'original' })
    expect(await request(id)).toMatchObject({ status: 'PENDING', order_status: 'DELIVERED', payment_status: 'PAID', refunded_at: null })
    expect(gateway.sent).toHaveLength(0); expect(await wallet(o.cust.id)).toBe(0); expect(await ledger(V.vendorId)).toBe(980)
    expect(await stage(id, V)).toBe('ARRANGE_PICKUP')
    // it is the vendor's turn: counted, listed first, and in the pop-up when the app opens
    const waiting = async () => (await ok('GET', '/manage/pending-work', V.token)).items.find((i) => i.target === 'RETURN')
    expect(await waiting()).toMatchObject({ id, title: 'Arrange the return pickup' })
    expect(await ok('GET', '/manage/returns/summary', V.token)).toMatchObject({ needs_response: 1, with_team: 0 })
    // not before the item is back
    expect((await call('POST', `/admin/refund-requests/${id}/refund`, T.admin.token, {})).body.code).toBe('NOT_RECEIVED')
    await pickup(id, V)
    expect(await stage(id, V)).toBe('ON_THE_WAY')
    expect(await waiting()).toBeUndefined()
    expect(await ok('GET', '/manage/returns/summary', V.token)).toMatchObject({ needs_response: 0, with_team: 1 })
    const det = await ok('GET', `/manage/returns/${id}`, V.token)
    expect(det).toMatchObject({ can_confirm_received: true, refund_on_receive: true, money: { on_hold: 980, commission_cancelled: 20 } })
    // double tap
    await Promise.all([1, 2].map(() => call('POST', `/manage/returns/${id}/received`, V.token, { ok: true })))
    expect(gateway.sent.map((x) => x.amount)).toEqual([100000])
    expect(await request(id)).toMatchObject({ status: 'APPROVED', order_status: 'REFUNDED', payment_status: 'REFUNDED' })
    expect((await request(id)).refund_reference).toMatch(/^rfnd_/)
    expect(await ledger(V.vendorId)).toBe(0) // sale and commission both gone
    expect(await stage(id, V)).toBe('REFUNDED')
    expect((await call('POST', `/admin/refund-requests/${id}/refund`, T.admin.token, {})).status).toBe(409)
    expect((await one(`SELECT COUNT(*)::int n FROM order_status_history WHERE order_id = $1 AND to_status = 'REFUNDED'`, [o.id])).n).toBe(1)
  })

  it('an old unfinished refund without any payment on record is never closed as refunded', async () => {
    const V = await mkVendor('RR Old'); const o = await order([V], { online: 1000 }); const id = await ask(o)
    await q(`UPDATE refund_requests SET status = 'PROCESSING', last_error = NULL WHERE id = $1`, [id])
    await refunds.finishRefund(id)
    expect((await request(id)).status).toBe('PROCESSING')
    expect((await ok('POST', `/admin/refund-requests/${id}/refund/retry`, T.admin.token)).refunded).toBe(false)
    expect(await request(id)).toMatchObject({ status: 'PENDING', order_status: 'DELIVERED', payment_status: 'PAID' })
    expect((await request(id)).last_error).toMatch(/Check the customer/)
    expect(gateway.sent).toHaveLength(0); expect(await wallet(o.cust.id)).toBe(0)
  })

  it('a lower price after the check: the page shows and sends the accepted price', async () => {
    const V = await mkVendor('RR Lower'); const o = await order([V], { online: 1000 }); const id = await ask(o)
    await approve(id, { refundTo: 'wallet' }); await pickup(id, V)
    await q(`INSERT INTO refund_qc (refund_request_id, checks, original_price, revised_price, price_status) VALUES ($1, '[]'::jsonb, 1000, 700, 'PROPOSED')`, [id])
    const flow = async () => (await ok('GET', `/admin/refund-requests/${id}/case`, T.admin.token)).flow
    expect((await flow()).money).toMatchObject({ amount: 1000, asked: { status: 'PROPOSED', price: 700 } })
    await q(`UPDATE refund_qc SET price_status = 'ACCEPTED' WHERE refund_request_id = $1`, [id])
    expect((await flow()).money).toMatchObject({ amount: 700, asked: null })
    await ok('POST', `/manage/returns/${id}/received`, V.token, { ok: true })
    expect(await wallet(o.cust.id)).toBe(700); expect((await request(id)).status).toBe('APPROVED')
  })

  it('what the vendor writes in chat is in the dispute, with a new-message count and an alert', async () => {
    const V = await mkVendor('RR Chat'); const o = await order([V], { online: 1000 }); const id = await ask(o)
    const t = (await ok('POST', '/admin/support/tickets/start', T.admin.token, { refundRequestId: id, vendorId: V.vendorId })).ticket.id
    await ok('POST', `/support/tickets/${t}/messages`, V.token, { body: 'I have the packing video' })
    const d1 = await ok('GET', `/admin/disputes/refund_request/${id}`, T.admin.token)
    expect(d1.unread).toBe(1); expect(d1.vendor_says.at(-1)).toMatchObject({ label: 'In chat', text: 'I have the packing video' })
    expect(d1.customer_says).toHaveLength(1)
    const c = await ok('GET', `/admin/refund-requests/${id}/case`, T.admin.token)
    expect(c.conversations.find((x) => x.id === t)).toMatchObject({ by_seller: true, vendor_id: V.vendorId, unread: 1 })
    expect(await one(`SELECT link FROM admin_alerts WHERE type = 'VENDOR_REPLIED' ORDER BY created_at DESC LIMIT 1`)).toMatchObject({ link: `/refund-requests/${id}` })
  })

  it('advance online + cash on delivery: the advance goes back online, the cash part to the wallet', async () => {
    const V = await mkVendor('RR Partial'); const o = await order([V], { online: 300, method: 'ONLINE' })
    const id = await ask(o); await approve(id, { refundTo: 'original' }); await pickup(id, V)
    await ok('POST', `/manage/returns/${id}/received`, V.token, { ok: true })
    expect(gateway.sent.map((x) => x.amount)).toEqual([30000]); expect(await wallet(o.cust.id)).toBe(700)
    const tx = await one(`SELECT t.* FROM wallet_transactions t JOIN wallets w ON w.id = t.wallet_id WHERE w.user_id = $1`, [o.cust.id])
    expect(tx).toMatchObject({ sub_type: 'REFUND', type: 'CREDIT' }); expect(tx.description).toContain('return')
  })

  it('cash order the seller delivered: the cash comes back from the seller and the unpaid commission is cancelled', async () => {
    const V = await mkVendor('RR Cash'); const o = await order([V], { method: 'COD', self: true })
    expect(await ledger(V.vendorId)).toBe(0)
    const fees = await ok('GET', '/manage/deal-fees', V.token)
    expect(fees.items[0]).toMatchObject({ section: 'PRODUCT', title: 'RR Phone', commission: 20, commissionStatus: 'DUE' })
    const id = await ask(o); await approve(id); await pickup(id, V)
    await ok('POST', `/manage/returns/${id}/received`, V.token, { ok: true })
    expect(await wallet(o.cust.id)).toBe(1000); expect(await ledger(V.vendorId)).toBe(-1000)
    expect((await one(`SELECT commission_status FROM deal_charges WHERE deal_id = $1`, [o.parcels[0].so])).commission_status).toBe('WAIVED')
    expect((await ok('GET', '/settlements/wallet-summary', V.token)).owed).toBe(1000)
  })

  it('cash part by UPI: the team pays it, and the return closes only when the reference is saved', async () => {
    const V = await mkVendor('RR Upi'); const o = await order([V], { online: 300 })
    const id = await ask(o)
    expect((await call('POST', `/admin/refund-requests/${id}/approve`, T.admin.token, { refundTo: 'upi', upiId: 'nonsense' })).body.code).toBe('UPI_REQUIRED')
    await approve(id, { refundTo: 'upi', upiId: 'buyer@okbank' }); await pickup(id, V)
    await ok('POST', `/manage/returns/${id}/received`, V.token, { ok: true })
    expect(gateway.sent.map((x) => x.amount)).toEqual([30000]); expect(await wallet(o.cust.id)).toBe(0)
    expect((await request(id)).status).toBe('PROCESSING'); expect(await stage(id, V)).toBe('REFUNDING')
    const { retryPendingCancelRefunds } = await import('../../src/modules/orders/order-refund.js')
    await q(`UPDATE order_cancel_refunds SET updated_at = NOW() - INTERVAL '1 hour' WHERE refund_request_id = $1`, [id])
    await retryPendingCancelRefunds() // never touches a UPI row
    expect((await request(id)).status).toBe('PROCESSING')
    for (const [m, u] of [['POST', 'reject'], ['POST', 'approve']]) expect((await call(m, `/admin/refund-requests/${id}/${u}`, T.admin.token, {})).status).toBe(409)
    const c = await ok('GET', `/admin/refund-requests/${id}/case`, T.admin.token)
    expect(c.flow).toMatchObject({ step: 'REFUNDING' }); expect(c.flow.parts.find((p) => p.kind === 'UPI')).toMatchObject({ amount: 700, status: 'PENDING' })
    expect(await ok('POST', `/admin/refund-requests/${id}/refund/upi-paid`, T.admin.token, { utr: '412345678901' })).toMatchObject({ refunded: true, status: 'APPROVED' })
  })

  it('wallet money used at checkout is part of a full refund', async () => {
    const V = await mkVendor('RR Wallet'); const o = await order([V], { online: 600, walletPart: 400 })
    const id = await ask(o); await approve(id, { refundTo: 'original' }); await pickup(id, V)
    await ok('POST', `/manage/returns/${id}/received`, V.token, { ok: true })
    expect(gateway.sent.map((x) => x.amount)).toEqual([60000]); expect(await wallet(o.cust.id)).toBe(400)
  })

  it('the gateway is down: nothing is lost, nothing is paid twice, and the return closes after the retry', async () => {
    const V = await mkVendor('RR Down'); const o = await order([V], { online: 1000 })
    const id = await ask(o); await approve(id, { refundTo: 'original' }); await pickup(id, V)
    gateway.fail = true
    await ok('POST', `/manage/returns/${id}/received`, V.token, { ok: true })
    expect(await request(id)).toMatchObject({ status: 'PROCESSING', last_error: 'gateway down', order_status: 'DELIVERED' })
    gateway.fail = false
    const [a, b] = await Promise.all([1, 2].map(() => call('POST', `/admin/refund-requests/${id}/refund/retry`, T.admin.token)))
    expect([a.status, b.status]).toContain(200)
    expect(gateway.sent).toHaveLength(1)
    expect((await request(id)).status).toBe('APPROVED'); expect(await ledger(V.vendorId)).toBe(0)
  })

  it('a problem with the returned item stops the refund until the team decides', async () => {
    const V = await mkVendor('RR Problem'); const o = await order([V], { online: 1000 })
    const id = await ask(o); await approve(id, { refundTo: 'original' }); await pickup(id, V)
    expect((await call('POST', `/manage/returns/${id}/received`, V.token, { ok: false, note: 'bad' })).status).toBe(400)
    const det = await ok('POST', `/manage/returns/${id}/received`, V.token, { ok: false, note: 'A different phone was in the box', evidence: [{ url: 'https://x.test/a.jpg', kind: 'IMAGE' }] })
    expect(det).toMatchObject({ stage: 'WITH_TEAM', receive_problem: 'A different phone was in the box', can_confirm_received: false })
    expect(gateway.sent).toHaveLength(0); expect((await request(id)).status).toBe('PENDING')
    expect((await one(`SELECT COUNT(*)::int n FROM admin_alerts WHERE entity_id = $1 AND type = 'REFUND_ACTION'`, [id])).n).toBe(1)
    expect((await ok('GET', `/admin/refund-requests/${id}/case`, T.admin.token)).flow.step).toBe('PROBLEM')
    await ok('POST', `/admin/refund-requests/${id}/refund`, T.admin.token, {})
    expect(gateway.sent).toHaveLength(1)
  })

  it('brought by a courier: the seller gets a day to look, then the refund goes out by itself', async () => {
    const V = await mkVendor('RR Courier'); const o = await order([V], { online: 1000 })
    const id = await ask(o); await approve(id, { refundTo: 'original' }); await pickup(id, V)
    const { ReturnJourneyService } = await import('../../src/modules/refund-requests/return-journey.service.js')
    await new ReturnJourneyService().setPickupStatus(id, 'RECEIVED', 'Delivered', null, { system: true })
    expect(gateway.sent).toHaveLength(0); expect(await stage(id, V)).toBe('CHECK_ITEM')
    await refunds.sweepReceivedReturns(); expect(gateway.sent).toHaveLength(0)
    await q(`UPDATE refund_pickups SET received_at = NOW() - INTERVAL '25 hours' WHERE refund_request_id = $1`, [id])
    await refunds.sweepReceivedReturns(); await refunds.sweepReceivedReturns()
    expect(gateway.sent).toHaveLength(1); expect((await request(id)).status).toBe('APPROVED')
  })

  it('only the seller approved: the item back does not send money until the team approves', async () => {
    const V = await mkVendor('RR Seller'); const o = await order([V], { online: 1000 })
    const id = await ask(o)
    await ok('POST', `/manage/returns/${id}/decision`, V.token, { decision: 'APPROVE', reason: 'fine with me' }); await pickup(id, V)
    const det = await ok('POST', `/manage/returns/${id}/received`, V.token, { ok: true })
    expect(det.stage).toBe('WITH_TEAM'); expect(gateway.sent).toHaveLength(0)
    expect(await approve(id, { refundTo: 'original' })).toMatchObject({ refunded: true })
    expect(gateway.sent).toHaveLength(1)
  })

  it('items of two sellers: one of them cannot trigger the whole refund', async () => {
    const A = await mkVendor('RR A'); const B = await mkVendor('RR B'); const o = await order([A, B], { online: 2000 })
    const id = await ask(o); await approve(id, { refundTo: 'original' }); await pickup(id, A)
    expect((await call('POST', `/manage/returns/${id}/received`, A.token, { ok: true })).body.code).toBe('MANY_SELLERS')
    expect((await call('POST', `/manage/returns/${id}/pickup/status`, A.token, { status: 'RECEIVED' })).body.code).toBe('MANY_SELLERS')
    expect(gateway.sent).toHaveLength(0)
    await ok('PATCH', `/admin/returns/${id}/pickup/status`, T.admin.token, { status: 'RECEIVED' })
    expect(gateway.sent.map((x) => x.amount)).toEqual([200000]); expect(await ledger(A.vendorId)).toBe(0); expect(await ledger(B.vendorId)).toBe(0)
  })

  it('a lower price after the quality check: the refund waits for the customer, then sends exactly that', async () => {
    const V = await mkVendor('RR Qc'); const o = await order([V], { online: 1000 }); const id = await ask(o); await approve(id, { refundTo: 'original' }); await pickup(id, V)
    await ok('POST', `/manage/returns/${id}/received`, V.token, { ok: false, note: 'The screen is cracked now' })
    await ok('PUT', `/admin/returns/${id}/qc`, T.admin.token, { checks: [{ label: 'Screen', status: 'FAILED' }], revisedPrice: 700 })
    expect((await call('POST', `/admin/refund-requests/${id}/refund`, T.admin.token, {})).body.code).toBe('QC_PRICE_PENDING')
    await ok('POST', `/refund-requests/${id}/qc/accept`, o.cust.token)
    expect(gateway.sent.map((x) => x.amount)).toEqual([70000]); expect((await request(id)).status).toBe('APPROVED')
  })

  it('wallet lines say which repair, lead fee and commission they were for', async () => {
    const V = await mkVendor('RR Lines'); const o = await order([V], { method: 'COD', self: true })
    await q(`INSERT INTO wallets (user_id, balance) VALUES ($1, 500) ON CONFLICT (user_id) DO UPDATE SET balance = 500`, [V.id])
    const deal = crypto.randomUUID()
    await q(`UPDATE deal_fee_settings SET enabled = TRUE WHERE section = 'REPAIR'`)
    await q(`INSERT INTO deal_charges (section, deal_id, vendor_id, deal_code, title, accepted_amount, rules, lead_fee, lead_status, commission_status)
      VALUES ('REPAIR',$1,$2,'RPR-77','iPhone 14 screen',2000,'{}',99,'DUE','NONE')`, [deal, V.vendorId])
    const lead = (await one(`SELECT id FROM deal_charges WHERE deal_id = $1`, [deal])).id
    const comm = (await one(`SELECT id FROM deal_charges WHERE deal_id = $1`, [o.parcels[0].so])).id
    await ok('POST', '/manage/deal-fees/pay/wallet', V.token, { chargeIds: [lead], kind: 'LEAD' })
    await ok('POST', '/manage/deal-fees/pay/wallet', V.token, { chargeIds: [comm], kind: 'COMMISSION' })
    const tx = await ok('GET', '/wallet/transactions', V.token)
    expect(tx.find((t) => t.amount === 99)).toMatchObject({ type: 'DEBIT', title: 'Lead fee paid to Dealkr', detail: 'Repair RPR-77 · iPhone 14 screen', link: { kind: 'repair', id: deal } })
    expect(tx.find((t) => t.amount === 20)).toMatchObject({ title: 'Commission paid to Dealkr', detail: `Order ${o.no}-S1 · RR Phone · 2% of ₹1,000`, link: { kind: 'order', id: o.parcels[0].so } })
  })

  it('the seller of the returned item can book the courier pickup, another vendor cannot', async () => {
    const V = await mkVendor('RR Book'); const W = await mkVendor('RR Other'); const o = await order([V], { online: 1000 }); const id = await ask(o)
    const courier = await import('../../src/modules/courier-bookings/courier-bookings.service.js')
    await approve(id)
    await expect(courier.getBooking('return', id, { vendorId: V.vendorId })).resolves.toBeDefined()
    await expect(courier.getBooking('return', id, { vendorId: W.vendorId })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('refund without a return needs a written reason', async () => {
    const V = await mkVendor('RR NoReturn'); const o = await order([V], { online: 1000 }); const id = await ask(o)
    expect((await call('POST', `/admin/refund-requests/${id}/refund`, T.admin.token, { withoutReturn: '' })).body.code).toBe('REASON_REQUIRED')
    expect(await ok('POST', `/admin/refund-requests/${id}/refund`, T.admin.token, { refundTo: 'original', withoutReturn: 'Parcel lost by the courier' })).toMatchObject({ refunded: true })
  })

  it('an open return keeps the money on hold after the window; a rejection frees it', async () => {
    const V = await mkVendor('RR Hold'); const o = await order([V], { online: 1000, days: 6 }); const id = await ask(o)
    const { so } = o.parcels[0]
    await q(`UPDATE seller_orders SET delivered_at = NOW() - INTERVAL '9 days' WHERE id = $1`, [so])
    expect(await money.releaseParcelIfReady(so)).toMatchObject({ released: false, reason: 'RETURN_OPEN' })
    const hold = await ok('GET', '/settlements/on-hold', V.token)
    expect(hold).toMatchObject({ total: 980 })
    expect(hold.items[0]).toMatchObject({ product: 'RR Phone', orderNumber: o.no, amount: 980, state: 'RETURN_OPEN', returnId: id })
    expect(hold.items[0].lines).toEqual([{ label: 'Sale price', amount: 1000 }, { label: 'Dealkr commission (2%)', amount: -20 }])
    await ok('POST', `/admin/refund-requests/${id}/reject`, T.admin.token, { adminNote: 'Photos show no damage' })
    expect(await money.releaseParcelIfReady(so)).toMatchObject({ released: true, amount: 980 })
    const tx = (await ok('GET', '/wallet/transactions', V.token))[0]
    expect(tx).toMatchObject({ title: 'Sale payout', detail: `Order ${o.no} · RR Phone`, link: { kind: 'order', id: so } })
    expect(tx.lines).toEqual([{ label: 'Sale price', amount: 1000 }, { label: 'Dealkr commission (2%)', amount: -20 }])
  })

  it('the seller is never paid before the customer’s own deadline', async () => {
    const V = await mkVendor('RR Window'); const o = await order([V], { online: 1000, days: 8 }); const { so } = o.parcels[0]
    await q(`UPDATE return_settings SET window_days = 10 WHERE id = 1`)
    try {
      expect((await money.releaseParcelIfReady(so)).reason).toBe('RETURN_WINDOW')
      await ask(o)
    } finally { await q(`UPDATE return_settings SET window_days = 7 WHERE id = 1`) }
    const late = await order([V], { online: 1000, days: 8 })
    expect((await call('POST', '/refund-requests', late.cust.token, { orderId: late.id, itemScope: 'ALL', description: 'Too late now' })).body.code).toBe('RETURN_WINDOW_CLOSED')
  })

  it('the customer cannot cancel once the item is picked up', async () => {
    const V = await mkVendor('RR Cancel'); const o = await order([V], { online: 1000 }); const id = await ask(o); await approve(id); await pickup(id, V)
    await ok('POST', `/manage/returns/${id}/pickup/status`, V.token, { status: 'PICKED_UP' })
    expect((await call('POST', `/refund-requests/${id}/cancel`, o.cust.token)).status).toBe(409)
  })

  it('a chat message from the vendor raises an alert that opens the return', async () => {
    const V = await mkVendor('RR Chat'); const o = await order([V], { online: 1000 }); const id = await ask(o)
    const chat = await ok('POST', `/manage/returns/${id}/chat`, V.token, { message: 'Hello' })
    const { supportService } = await import('../../src/modules/support/support.service.js')
    await supportService.addMessage(chat.ticket_id, { body: 'The box was sealed when I sent it', sender: { type: 'CUSTOMER', id: V.id } })
    expect(await one(`SELECT type, title, link FROM admin_alerts WHERE entity_id = $1 AND body LIKE 'The box%'`, [id])).toMatchObject({ type: 'VENDOR_REPLIED', link: `/refund-requests/${id}` })
  })
})
