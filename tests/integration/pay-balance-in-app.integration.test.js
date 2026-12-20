/**
 * Paying the balance of a partial payment in the app (B2B wholesale + B2C retail) — REAL Postgres + Redis, full HTTP
 * stack, Razorpay stubbed by mutating the shared config/razorpay.js client.
 *   BALPAY_TEST_DB=1 DB_HOST=localhost DB_PORT=5499 DB_NAME=balpay_t DB_USER=scratch DB_PASSWORD=scratchpw REDIS_PORT=6399 \
 *   LOG_LEVEL=error npx vitest run tests/integration/pay-balance-in-app.integration.test.js
 * The database must be fully migrated (incl. 285). Do not set LOG_LEVEL=silent.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'

const d = process.env.BALPAY_TEST_DB ? describe : describe.skip

d('pay the balance in the app (real database, stubbed Razorpay)', () => {
  let app, q, pool, b2b, orderBalance, refunds
  const F = {}
  const RUN = crypto.randomBytes(4).toString('hex')
  const R = { orders: new Map(), payments: new Map(), refunds: [], seq: 0 }
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const sign = (o, p) => crypto.createHmac('sha256', 'stub_secret_value').update(`${o}|${p}`).digest('hex')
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
    const v = (await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, `bp-${rand()}`, `${rand()}@t.invalid`, `75${rand()}`])).rows[0].id
    const u = (await q(`INSERT INTO users (phone, name, is_active) VALUES ($1,$2,true) RETURNING id`, [phone, name])).rows[0].id
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [v, u])
    return { id: v, userId: u }
  }
  /** Razorpay says the customer paid `amountPaise` on this order. */
  const rzpPay = (orderId, { status = 'captured', amount } = {}) => {
    const o = R.orders.get(orderId)
    const p = { id: `pay_${RUN}_${++R.seq}`, order_id: orderId, amount: amount ?? o.amount, status, method: 'upi' }
    R.payments.set(p.id, p)
    return p
  }
  const ledger = async (vendorId) => Number((await q(`SELECT COALESCE(SUM(amount),0) b FROM settlement_ledger WHERE vendor_id=$1`, [vendorId])).rows[0].b)
  const fund = (vendorId, amount) => q(
    `INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, idempotency_key) VALUES ($1,'ADJUSTMENT',$2,$2,'test top-up',$3)`, [vendorId, amount, `fund:${rand()}`])
  const notifs = async (userId, kind) => (await q(`SELECT title, body, data FROM notifications WHERE user_id=$1 AND data->>'kind'=$2`, [userId, kind])).rows

  // ── fixtures ───────────────────────────────────────────────────────────────────────────────────────────────────
  /** An escrow-held wholesale order: ₹10,000, advance ₹6,000, balance ₹4,000. */
  const mkB2b = async ({ status = 'DISPATCHED', balance = 4000, payment = null, direct = false, paymentStatus = 'ESCROW_HELD' } = {}) => {
    const req = (await q(`INSERT INTO b2b_requirements (requirement_number, buyer_vendor_id, posted_by_type, title, product_name, quantity_needed, quantity_awarded, status, response_deadline)
      VALUES ($1,$2,'VENDOR','Bulk',$3,5,5,'IN_FULFILMENT', NOW() + interval '5 days') RETURNING id`, ['REQ-' + rand(), F.buyer.id, 'Item ' + rand()])).rows[0]
    const quote = (await q(`INSERT INTO b2b_quotes (requirement_id, seller_vendor_id, quantity_offered, quantity_awarded, unit_price, status) VALUES ($1,$2,5,5,2000,'SELECTED') RETURNING id`, [req.id, F.seller.id])).rows[0]
    let paymentId = null
    if (payment) {
      paymentId = (await q(`INSERT INTO b2b_payments (requirement_id, payer_vendor_id, amount, method, reference) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [req.id, F.buyer.id, 10000 - balance, payment.method, payment.reference])).rows[0].id
    }
    const o = (await q(`INSERT INTO b2b_orders (order_number, requirement_id, quote_id, buyer_vendor_id, seller_vendor_id, quantity, unit_price, subtotal, status, payment_status,
        advance_amount, balance_due, payment_id, direct, dispatched_at)
      VALUES ($1,$2,$3,$4,$5,5,2000,10000,$6,$7,$8,$9,$10,$11, NOW()) RETURNING id, order_number, requirement_id`,
    ['BP-' + rand(), req.id, quote.id, F.buyer.id, F.seller.id, status, paymentStatus, 10000 - balance, balance, paymentId, direct])).rows[0]
    return o
  }
  const b2bRow = async (id) => (await q(`SELECT status, payment_status, balance_paid_at, balance_paid_method, balance_payment_ref, released_amount FROM b2b_orders WHERE id=$1`, [id])).rows[0]
  const bal = (o, token, path, body) => call('POST', `/vendor/b2b/orders/${o.id}/balance/${path}`, token, body)
  const startB2b = (o, token = F.tBuyer) => bal(o, token, 'razorpay/order')
  const verifyB2b = (o, rzpOrder, p, token = F.tBuyer, sig) => bal(o, token, 'razorpay/verify', { razorpayOrderId: rzpOrder, razorpayPaymentId: p.id, razorpaySignature: sig ?? sign(rzpOrder, p.id) })

  /** A part-paid retail order: ₹1,000 total, ₹400 advance paid online, ₹600 due. One seller parcel. */
  const mkB2c = async ({ status = 'CONFIRMED', due = 600, plan = 'PARTIAL', pay = 'PARTIALLY_PAID', advancePayment = true } = {}) => {
    const o = (await q(`INSERT INTO orders (order_number, customer_id, is_marketplace, status, items, subtotal, total_payable, payment_method, payment_status, delivery_address,
        payment_plan, advance_amount, amount_paid, amount_due)
      VALUES ($1,$2,TRUE,$3,'[]'::jsonb,1000,1000,'ONLINE',$4,'{}'::jsonb,$5,$6,$6,$7) RETURNING id, order_number`,
    ['BC-' + rand(), F.customer.id, status, pay, plan, 1000 - due, due])).rows[0]
    const so = (await q(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, status, item_subtotal) VALUES ($1,$2,$3,'CONFIRMED',1000) RETURNING id`, [o.id, 'SO-' + rand(), F.seller.id])).rows[0]
    let advRef = null
    if (advancePayment) {
      advRef = `pay_adv_${RUN}_${++R.seq}`
      await q(`INSERT INTO payments (order_id, user_id, razorpay_order_id, razorpay_payment_id, amount, status, method) VALUES ($1,$2,$3,$4,$5,'PAID','upi')`,
        [o.id, F.customer.id, `order_adv_${R.seq}`, advRef, 1000 - due])
    }
    return { ...o, soId: so.id, advRef }
  }
  const b2cRow = async (id) => (await q(`SELECT status, payment_status, amount_paid, amount_due, balance_paid_at, balance_paid_method FROM orders WHERE id=$1`, [id])).rows[0]
  const cal = (o, token, path, body) => call('POST', `/orders/${o.id}/balance/${path}`, token, body)
  const walletBalance = async (userId) => Number((await q(`SELECT balance FROM wallets WHERE user_id=$1`, [userId])).rows[0]?.balance ?? 0)
  const setWallet = (userId, amount) => q(`INSERT INTO wallets (user_id, balance) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET balance = $2`, [userId, amount])

  beforeAll(async () => {
    Object.assign(process.env, {
      JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET || 'x'.repeat(64), JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET || 'y'.repeat(64),
      COOKIE_SECRET: process.env.COOKIE_SECRET || 'c'.repeat(40), SETTINGS_ENCRYPTION_KEY: process.env.SETTINGS_ENCRYPTION_KEY || 'd'.repeat(64),
      NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', ALLOW_DEMO_OTP: 'true',
      RAZORPAY_KEY_ID: 'rzp_test_stub', RAZORPAY_KEY_SECRET: 'stub_secret_value', RAZORPAY_WEBHOOK_SECRET: 'whsec_stub_value',
    })
    const phones = { seller: `9${rand()}`, buyer: `8${rand()}`, other: `7${rand()}`, customer: `6${rand()}`, stranger: `9${rand()}` }
    process.env.DEMO_OTP_PHONES = Object.values(phones).join(',')
    const db = await import('../../src/config/database.js')
    q = db.query; pool = db.pool
    b2b = (await import('../../src/modules/b2b/b2b.service.js')).b2b
    orderBalance = (await import('../../src/modules/partial-payment/order-balance.service.js')).orderBalance
    refunds = await import('../../src/modules/orders/order-refund.js')
    const rz = (await import('../../src/config/razorpay.js')).razorpay
    rz.orders.create = async (b) => { const id = `order_${RUN}_${++R.seq}`; R.orders.set(id, { ...b, id }); return { id } }
    rz.orders.fetchPayments = async (id) => ({ items: [...R.payments.values()].filter((p) => p.order_id === id) })
    rz.payments.fetch = async (id) => { const p = R.payments.get(id); if (!p) throw new Error('nf'); return p }
    rz.payments.capture = async (id) => { const p = R.payments.get(id); p.status = 'captured'; return p }
    rz.payments.fetchMultipleRefund = async (id) => ({ items: R.refunds.filter((x) => x.payment_id === id) })
    rz.payments.refund = async (id, b) => { const r = { id: `rfnd_${RUN}_${++R.seq}`, payment_id: id, amount: b.amount, notes: b.notes }; R.refunds.push(r); return r }
    refunds.__useGatewayForTest(rz)
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp(); await app.ready()

    F.seller = await mkVendor('BP Seller', phones.seller)
    F.buyer = await mkVendor('BP Buyer', phones.buyer)
    F.other = await mkVendor('BP Other', phones.other)
    F.customer = (await q(`INSERT INTO users (phone, name, is_active) VALUES ($1,'BP Customer',true) RETURNING id`, [phones.customer])).rows[0]
    F.stranger = (await q(`INSERT INTO users (phone, name, is_active) VALUES ($1,'BP Stranger',true) RETURNING id`, [phones.stranger])).rows[0]
    F.tSeller = await login(phones.seller); F.tBuyer = await login(phones.buyer); F.tOther = await login(phones.other)
    F.tCustomer = await login(phones.customer); F.tStranger = await login(phones.stranger)
  }, 90000)
  afterAll(async () => { refunds?.__useGatewayForTest(null); await app?.close(); await pool?.end() })

  // ── B2B ────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('B2B wholesale', () => {
    it('wallet: pays the balance into escrow, notifies the seller, and is idempotent', async () => {
      const o = await mkB2b()
      await fund(F.buyer.id, 5000)
      const r = await bal(o, F.tBuyer, 'wallet')
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect(r.body).toEqual({ success: true, data: { orderId: o.id, balancePaid: true, amount: 4000 } })
      expect(await ledger(F.buyer.id)).toBe(1000)
      const row = await b2bRow(o.id)
      expect(row).toMatchObject({ balance_paid_method: 'WALLET', status: 'DISPATCHED', payment_status: 'ESCROW_HELD' })
      expect(row.balance_paid_at).toBeTruthy()
      const n = await notifs(F.seller.userId, 'B2B_BALANCE_PAID')
      expect(n.some((x) => x.body === `Buyer paid the balance of ₹4,000 in the app for ${o.order_number}. It is released to you with the rest on delivery.` && x.data.orderId === o.id)).toBe(true)
      expect((await q(`SELECT 1 FROM b2b_events WHERE order_id=$1 AND type='BALANCE_PAID'`, [o.id])).rows).toHaveLength(1)
      // second tap: nothing due, nothing charged
      const again = await bal(o, F.tBuyer, 'wallet')
      expect(again.status).toBe(409); expect(again.body.code).toBe('NOTHING_DUE')
      expect(await ledger(F.buyer.id)).toBe(1000)
    })

    it('wallet: 402 INSUFFICIENT_WALLET with required / balance / shortfall, and nothing changes', async () => {
      const o = await mkB2b()
      const before = await ledger(F.buyer.id)
      const r = await bal(o, F.tBuyer, 'wallet')
      expect(r.status).toBe(402)
      expect(r.body).toMatchObject({ success: false, code: 'INSUFFICIENT_WALLET', required: 4000 })
      expect(r.body.shortfall).toBeGreaterThan(0)
      expect(r.body.balance).toBe(Math.max(0, before))
      expect((await b2bRow(o.id)).balance_paid_at).toBeNull()
    })

    it('razorpay: order → verify holds the balance in escrow; verify twice / webhook after app never double-pay', async () => {
      const o = await mkB2b()
      const c = await startB2b(o)
      expect(c.status, JSON.stringify(c.body)).toBe(200)
      expect(c.data).toMatchObject({ keyId: 'rzp_test_stub', amount: 4000, amountPaise: 400000, currency: 'INR', orderNumber: o.order_number })
      expect((await startB2b(o)).data.razorpayOrderId).toBe(c.data.razorpayOrderId)   // resumes the same checkout
      const p = rzpPay(c.data.razorpayOrderId)
      const v = await verifyB2b(o, c.data.razorpayOrderId, p)
      expect(v.status, JSON.stringify(v.body)).toBe(200)
      expect(v.body).toEqual({ success: true, data: { orderId: o.id, balancePaid: true, amount: 4000 } })
      expect(await b2bRow(o.id)).toMatchObject({ balance_paid_method: 'RAZORPAY', balance_payment_ref: p.id })
      expect((await verifyB2b(o, c.data.razorpayOrderId, p)).status).toBe(200)
      expect(await b2b.completeBalanceByOrder(c.data.razorpayOrderId, p.id)).toBe(true)
      expect(await b2b.completeBalanceByOrder('order_unknown', 'pay_x')).toBe(false)
      expect((await q(`SELECT 1 FROM b2b_events WHERE order_id=$1 AND type='BALANCE_PAID'`, [o.id])).rows).toHaveLength(1)
      const again = await startB2b(o)
      expect(again.status).toBe(409); expect(again.body.code).toBe('NOTHING_DUE')
    })

    it('razorpay: a bad signature, someone else\'s checkout, a short amount are all refused; webhook alone can settle', async () => {
      const o = await mkB2b()
      const c = (await startB2b(o)).data
      const p = rzpPay(c.razorpayOrderId)
      expect((await verifyB2b(o, c.razorpayOrderId, p, F.tBuyer, 'f'.repeat(64))).body.code).toBe('PAYMENT_VERIFICATION_FAILED')
      expect((await verifyB2b(o, c.razorpayOrderId, p, F.tOther)).status).toBe(404)
      const short = rzpPay(c.razorpayOrderId, { amount: 100 })
      expect((await verifyB2b(o, c.razorpayOrderId, short)).body.code).toBe('AMOUNT_MISMATCH')
      expect((await b2bRow(o.id)).balance_paid_at).toBeNull()
      // the app died after paying: the Razorpay webhook settles it
      expect(await b2b.completeBalanceByOrder(c.razorpayOrderId, p.id)).toBe(true)
      expect(await b2bRow(o.id)).toMatchObject({ balance_paid_method: 'RAZORPAY' })
    })

    it('razorpay: money paid after the balance was settled another way is refunded, not kept', async () => {
      const o = await mkB2b()
      const c = (await startB2b(o)).data
      await fund(F.buyer.id, 4000)
      expect((await bal(o, F.tBuyer, 'wallet')).status).toBe(200)       // paid with the wallet meanwhile
      const p = rzpPay(c.razorpayOrderId)
      const v = await verifyB2b(o, c.razorpayOrderId, p)
      expect(v.status).toBe(409); expect(v.body.code).toBe('BALANCE_NOT_APPLIED')
      expect(R.refunds.some((x) => x.payment_id === p.id && x.amount === 400000)).toBe(true)
      expect((await b2bRow(o.id)).balance_paid_method).toBe('WALLET')
    })

    it('only the buyer, and only while the balance is due on a live escrow order', async () => {
      const o = await mkB2b()
      await fund(F.buyer.id, 4000)
      expect((await bal(o, F.tSeller, 'wallet')).status).toBe(404)      // the seller
      expect((await bal(o, F.tOther, 'wallet')).status).toBe(404)       // a stranger
      expect((await startB2b(o, F.tSeller)).status).toBe(404)
      expect((await bal(o, null, 'wallet')).status).toBe(401)
      for (const status of ['CANCELLED', 'COMPLETED', 'DISPUTED', 'REFUNDED', 'PENDING_PAYMENT']) {
        const x = await mkB2b({ status })
        const r = await bal(x, F.tBuyer, 'wallet')
        expect([status, r.status, r.body.code]).toEqual([status, 409, 'BALANCE_NOT_PAYABLE'])
      }
      const none = await mkB2b({ balance: 0 })
      expect((await bal(none, F.tBuyer, 'wallet')).body.code).toBe('NOTHING_DUE')
      const paidDirect = await mkB2b()
      await q(`UPDATE b2b_orders SET balance_paid_at=NOW(), balance_paid_method='DIRECT' WHERE id=$1`, [paidDirect.id])
      expect((await bal(paidDirect, F.tBuyer, 'wallet')).body.code).toBe('NOTHING_DUE')
    })

    it('receive: BALANCE_DUE says to pay in the app; after an in-app payment it no longer blocks', async () => {
      const o = await mkB2b()
      const blocked = await call('POST', `/vendor/b2b/orders/${o.id}/receive`, F.tBuyer, { ok: true })
      expect(blocked.status).toBe(409)
      expect(blocked.body.code).toBe('BALANCE_DUE')
      expect(blocked.body.message).toBe('Pay the balance of ₹4,000 in the app (or tell us you paid the seller directly), then confirm.')
      await fund(F.buyer.id, 4000)
      expect((await bal(o, F.tBuyer, 'wallet')).status).toBe(200)
      expect((await call('POST', `/vendor/b2b/orders/${o.id}/receive`, F.tBuyer, { ok: true })).status).toBe(200)
    })

    it('settlement: on receipt the seller gets advance + in-app balance (less commission); direct keeps advance only', async () => {
      const inApp = await mkB2b()
      await fund(F.buyer.id, 4000)
      await bal(inApp, F.tBuyer, 'wallet')
      const before = await ledger(F.seller.id)
      await call('POST', `/vendor/b2b/orders/${inApp.id}/receive`, F.tBuyer, { ok: true })
      const done = await b2bRow(inApp.id)
      expect(done).toMatchObject({ status: 'COMPLETED', payment_status: 'RELEASED' })
      expect(Number(done.released_amount)).toBe(9000)                    // ₹10,000 − 10% commission
      const gross = (await q(`SELECT amount FROM settlement_ledger WHERE idempotency_key=$1`, [`b2b:${inApp.id}:GROSS`])).rows[0]
      expect(Number(gross.amount)).toBe(10000)
      expect(await ledger(F.seller.id)).toBe(before)                     // net moved on to the seller's wallet

      const direct = await mkB2b()
      const r = await call('POST', `/vendor/b2b/orders/${direct.id}/receive`, F.tBuyer, { ok: true, balancePaid: true })
      expect(r.status).toBe(200)
      expect(await b2bRow(direct.id)).toMatchObject({ balance_paid_method: 'DIRECT', status: 'COMPLETED' })
      const g2 = (await q(`SELECT amount FROM settlement_ledger WHERE idempotency_key=$1`, [`b2b:${direct.id}:GROSS`])).rows[0]
      expect(Number(g2.amount)).toBe(6000)                               // only the advance was held
    })

    it('refund on seller cancel: wallet advance + wallet balance both go back to the buyer', async () => {
      const o = await mkB2b({ status: 'PACKED', payment: { method: 'WALLET', reference: 'PAY-x' } })
      await fund(F.buyer.id, 4000)
      await bal(o, F.tBuyer, 'wallet')
      const before = await ledger(F.buyer.id)
      const r = await b2b.cancelPaidOrder(o.id, F.seller.id, 'Out of stock', { userId: null, isAdmin: true, label: 'test' })
      expect(r.refunded).toBe(10000)
      expect(await ledger(F.buyer.id)).toBe(before + 10000)
      expect(await b2bRow(o.id)).toMatchObject({ status: 'CANCELLED', payment_status: 'REFUNDED' })
    })

    it('refund on cancel: Razorpay advance and Razorpay balance are each refunded on their own payment', async () => {
      const advRef = `pay_advB2B_${RUN}_${++R.seq}`
      const o = await mkB2b({ status: 'PACKED', payment: { method: 'RAZORPAY', reference: advRef } })
      const c = (await startB2b(o)).data
      const p = rzpPay(c.razorpayOrderId)
      expect((await verifyB2b(o, c.razorpayOrderId, p)).status).toBe(200)
      const r = await b2b.cancelPaidOrder(o.id, F.seller.id, 'Out of stock', { userId: null, isAdmin: true, label: 'test' })
      expect(r.refunded).toBe(10000)
      const mine = R.refunds.filter((x) => [advRef, p.id].includes(x.payment_id))
      expect(mine.map((x) => [x.payment_id === advRef ? 'advance' : 'balance', x.amount]).sort()).toEqual([['advance', 600000], ['balance', 400000]])
    })

    it('dispute REFUND returns the in-app balance too', async () => {
      const o = await mkB2b({ payment: { method: 'WALLET', reference: 'PAY-y' } })
      await fund(F.buyer.id, 4000)
      await bal(o, F.tBuyer, 'wallet')
      await call('POST', `/vendor/b2b/orders/${o.id}/receive`, F.tBuyer, { ok: false, note: 'Damaged' })
      expect((await b2bRow(o.id)).status).toBe('DISPUTED')
      const before = await ledger(F.buyer.id)
      await b2b.resolveDispute(o.id, { decision: 'REFUND', note: 'ok' }, { userId: null, isAdmin: true, label: 'test' })
      expect(await ledger(F.buyer.id)).toBe(before + 10000)
    })

    it('order detail exposes balance_paid_method, advance and balance', async () => {
      const o = await mkB2b()
      await fund(F.buyer.id, 4000)
      await bal(o, F.tBuyer, 'wallet')
      const det = await call('GET', `/vendor/b2b/orders/${o.id}`, F.tBuyer)
      expect(det.data.order).toMatchObject({ balance_paid_method: 'WALLET', advance_amount: 6000, balance_due: 4000 })
      const list = await call('GET', `/vendor/b2b/orders?role=buying`, F.tBuyer)
      expect((list.body.data || []).find((x) => x.id === o.id)?.balance_paid_method).toBe('WALLET')
    })
  })

  // ── B2C ────────────────────────────────────────────────────────────────────────────────────────────────────────
  describe('B2C retail', () => {
    it('wallet: the order turns PAID with nothing due; second tap, stranger and short wallet are refused', async () => {
      const o = await makeWalletOrder()
      expect((await cal(o, F.tStranger, 'wallet')).status).toBe(404)
      await setWallet(F.customer.id, 100)
      const short = await cal(o, F.tCustomer, 'wallet')
      expect(short.status).toBe(402)
      expect(short.body).toMatchObject({ success: false, code: 'INSUFFICIENT_WALLET', required: 600, balance: 100, shortfall: 500 })
      expect(await b2cRow(o.id)).toMatchObject({ payment_status: 'PARTIALLY_PAID' })

      await setWallet(F.customer.id, 1000)
      const r = await cal(o, F.tCustomer, 'wallet')
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect(r.body).toEqual({ success: true, data: { orderId: o.id, balancePaid: true, amount: 600 } })
      expect(await walletBalance(F.customer.id)).toBe(400)
      const row = await b2cRow(o.id)
      expect(row).toMatchObject({ payment_status: 'PAID', balance_paid_method: 'WALLET' })
      expect(Number(row.amount_due)).toBe(0); expect(Number(row.amount_paid)).toBe(1000)
      const pay = (await q(`SELECT amount, method, status FROM payments WHERE order_id=$1 AND metadata->>'purpose'='ORDER_BALANCE'`, [o.id])).rows
      expect(pay.map((x) => [Number(x.amount), x.method, x.status])).toEqual([[600, 'WALLET', 'PAID']])
      const again = await cal(o, F.tCustomer, 'wallet')
      expect(again.status).toBe(409); expect(again.body.code).toBe('NOTHING_DUE')
      expect(await walletBalance(F.customer.id)).toBe(400)
      // the order the customer reads now says nothing is due
      const det = await call('GET', `/orders/${o.id}`, F.tCustomer)
      expect(det.status).toBe(200)
      const ord = det.body.data?.order || det.body.data
      expect(ord.payment_status).toBe('PAID')
      expect(Number(ord.amount_due)).toBe(0)
      expect(ord.balance_paid_method).toBe('WALLET')
      // the invoice (paid orders only) is available once the balance is paid
      const inv = await app.inject({ method: 'GET', url: `/api/v1/orders/${o.id}/invoice`, headers: { authorization: `Bearer ${F.tCustomer}` } })
      expect(inv.statusCode).toBe(200)
    })
    const makeWalletOrder = () => mkB2c()

    it('an empty JSON body (content-type: application/json, no payload) is what a client may send — check the real behaviour', async () => {
      const o = await mkB2c()
      await setWallet(F.customer.id, 1000)
      const res = await app.inject({ method: 'POST', url: `/api/v1/orders/${o.id}/balance/wallet`, headers: { authorization: `Bearer ${F.tCustomer}`, 'content-type': 'application/json' }, payload: '' })
      // Fastify's default JSON parser refuses an empty body; the app must send no content-type (or `{}`), like every other no-body POST here
      expect([200, 400]).toContain(res.statusCode)
      const ok = await app.inject({ method: 'POST', url: `/api/v1/orders/${o.id}/balance/wallet`, headers: { authorization: `Bearer ${F.tCustomer}`, 'content-type': 'application/json' }, payload: '{}' })
      expect([200, 409]).toContain(ok.statusCode)
      expect((await b2cRow(o.id)).payment_status).toBe('PAID')
    })

    it('razorpay: order → verify pays the balance; the amount is in rupees; verify twice is harmless', async () => {
      const o = await mkB2c()
      const c = await cal(o, F.tCustomer, 'razorpay/order')
      expect(c.status, JSON.stringify(c.body)).toBe(200)
      expect(c.data).toMatchObject({ keyId: 'rzp_test_stub', amount: 600, amountPaise: 60000, currency: 'INR', orderNumber: o.order_number })
      expect((await cal(o, F.tStranger, 'razorpay/order')).status).toBe(404)
      const p = rzpPay(c.data.razorpayOrderId)
      const bad = await cal(o, F.tCustomer, 'razorpay/verify', { razorpayOrderId: c.data.razorpayOrderId, razorpayPaymentId: p.id, razorpaySignature: 'f'.repeat(64) })
      expect(bad.body.code).toBe('PAYMENT_VERIFICATION_FAILED')
      const body = { razorpayOrderId: c.data.razorpayOrderId, razorpayPaymentId: p.id, razorpaySignature: sign(c.data.razorpayOrderId, p.id) }
      expect((await cal(o, F.tStranger, 'razorpay/verify', body)).status).toBe(404)
      const v = await cal(o, F.tCustomer, 'razorpay/verify', body)
      expect(v.status, JSON.stringify(v.body)).toBe(200)
      expect(v.body).toEqual({ success: true, data: { orderId: o.id, balancePaid: true, amount: 600 } })
      expect((await cal(o, F.tCustomer, 'razorpay/verify', body)).status).toBe(200)
      const row = await b2cRow(o.id)
      expect(row).toMatchObject({ payment_status: 'PAID', balance_paid_method: 'RAZORPAY' })
      expect(Number(row.amount_due)).toBe(0)
      const pays = (await q(`SELECT amount, razorpay_payment_id, status FROM payments WHERE order_id=$1 AND metadata->>'purpose'='ORDER_BALANCE'`, [o.id])).rows
      expect(pays).toHaveLength(1)
      expect(pays[0]).toMatchObject({ razorpay_payment_id: p.id, status: 'PAID' })
      const again = await cal(o, F.tCustomer, 'razorpay/order')
      expect(again.status).toBe(409); expect(again.body.code).toBe('NOTHING_DUE')
    })

    it('webhook: the Razorpay webhook settles the balance when the app died after paying', async () => {
      const o = await mkB2c()
      const c = (await cal(o, F.tCustomer, 'razorpay/order')).data
      const p = rzpPay(c.razorpayOrderId)
      const raw = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: p.id, order_id: c.razorpayOrderId, method: 'upi' } } } })
      const res = await app.inject({
        method: 'POST', url: '/api/v1/payments/webhook',
        headers: { 'content-type': 'application/json', 'x-razorpay-signature': crypto.createHmac('sha256', 'whsec_stub_value').update(raw).digest('hex'), 'x-razorpay-event-id': `evt_${RUN}_${++R.seq}` },
        payload: raw,
      })
      expect(res.statusCode).toBe(200)
      expect(await b2cRow(o.id)).toMatchObject({ payment_status: 'PAID', balance_paid_method: 'RAZORPAY' })
      expect(await orderBalance.completeByOrder(c.razorpayOrderId, p.id)).toBe(true)   // a retry is a no-op
      expect(await orderBalance.completeByOrder('order_unknown', 'pay_x')).toBe(false)
      expect((await q(`SELECT 1 FROM payments WHERE order_id=$1 AND metadata->>'purpose'='ORDER_BALANCE'`, [o.id])).rows).toHaveLength(1)
    })

    it('the balance paid after the order was settled otherwise is refunded, not kept', async () => {
      const o = await mkB2c()
      const c = (await cal(o, F.tCustomer, 'razorpay/order')).data
      await setWallet(F.customer.id, 1000)
      expect((await cal(o, F.tCustomer, 'wallet')).status).toBe(200)
      const p = rzpPay(c.razorpayOrderId)
      const v = await cal(o, F.tCustomer, 'razorpay/verify', { razorpayOrderId: c.razorpayOrderId, razorpayPaymentId: p.id, razorpaySignature: sign(c.razorpayOrderId, p.id) })
      expect(v.status).toBe(409); expect(v.body.code).toBe('BALANCE_NOT_APPLIED')
      expect(R.refunds.some((x) => x.payment_id === p.id && x.amount === 60000)).toBe(true)
    })

    it('COURIER_COLLECTS: refused while a booked, undelivered shipment will collect cash; allowed before booking and after delivery', async () => {
      const o = await mkB2c()
      await setWallet(F.customer.id, 1000)
      const sh = (await q(`INSERT INTO shipments (seller_order_id, provider, awb, cod_amount, status) VALUES ($1,'SHIPROCKET','AWB1',600,'PICKUP_SCHEDULED') RETURNING id`, [o.soId])).rows[0]
      for (const path of ['wallet', 'razorpay/order']) {
        const r = await cal(o, F.tCustomer, path)
        expect([path, r.status, r.body.code, r.body.message]).toEqual([path, 409, 'COURIER_COLLECTS', 'The courier will collect ₹600 on delivery for this order.'])
      }
      expect((await b2cRow(o.id)).payment_status).toBe('PARTIALLY_PAID')
      expect(await walletBalance(F.customer.id)).toBe(1000)
      await q(`UPDATE shipments SET status='DELIVERED' WHERE id=$1`, [sh.id])
      expect((await cal(o, F.tCustomer, 'wallet')).status).toBe(200)

      // a Delhivery booking blocks the same way
      const o2 = await mkB2c()
      await setWallet(F.customer.id, 1000)
      const cb = (await q(`INSERT INTO courier_bookings (order_kind, order_id, leg, awb, client_order_ref, cod_amount, status) VALUES ('seller',$1,'FORWARD','DLV1',$2,600,'BOOKED') RETURNING id`, [o2.soId, `ref-${rand()}`])).rows[0]
      expect((await cal(o2, F.tCustomer, 'wallet')).body.code).toBe('COURIER_COLLECTS')
      await q(`UPDATE courier_bookings SET status='CANCELLED' WHERE id=$1`, [cb.id])
      expect((await cal(o2, F.tCustomer, 'wallet')).status).toBe(200)
    })

    it('a booking that appears between starting the checkout and paying is refunded, not collected twice', async () => {
      const o = await mkB2c()
      const c = (await cal(o, F.tCustomer, 'razorpay/order')).data
      await q(`INSERT INTO shipments (seller_order_id, provider, awb, cod_amount, status) VALUES ($1,'SHIPROCKET','AWB2',600,'PICKUP_SCHEDULED')`, [o.soId])
      const p = rzpPay(c.razorpayOrderId)
      const v = await cal(o, F.tCustomer, 'razorpay/verify', { razorpayOrderId: c.razorpayOrderId, razorpayPaymentId: p.id, razorpaySignature: sign(c.razorpayOrderId, p.id) })
      expect(v.status).toBe(409); expect(v.body.code).toBe('BALANCE_NOT_APPLIED')
      expect(R.refunds.some((x) => x.payment_id === p.id)).toBe(true)
      expect((await b2cRow(o.id)).payment_status).toBe('PARTIALLY_PAID')
    })

    it('not for orders without a balance, closed orders, or other plans', async () => {
      await setWallet(F.customer.id, 5000)
      const full = await mkB2c({ plan: 'FULL_ONLINE', pay: 'PAID', due: 0 })
      expect((await cal(full, F.tCustomer, 'wallet')).body.code).toBe('NOTHING_DUE')
      const cod = await mkB2c({ plan: 'COD', pay: 'PENDING', due: 1000, advancePayment: false })
      expect((await cal(cod, F.tCustomer, 'wallet')).body.code).toBe('NOTHING_DUE')
      const gone = await mkB2c({ status: 'CANCELLED' })
      expect((await cal(gone, F.tCustomer, 'wallet')).body.code).toBe('BALANCE_NOT_PAYABLE')
      expect(await walletBalance(F.customer.id)).toBe(5000)
    })

    it('return / admin refunds: the checkout-payment lookups skip the balance row, and the balance is refunded through its own payment or the wallet', async () => {
      const { RefundRequestsRepository } = await import('../../src/modules/refund-requests/refund-requests.repository.js')
      const { balanceTotal, refundBalance } = await import('../../src/modules/orders/balance-refund.js')
      const o = await mkB2c()
      const c = (await cal(o, F.tCustomer, 'razorpay/order')).data
      const p = rzpPay(c.razorpayOrderId)
      await cal(o, F.tCustomer, 'razorpay/verify', { razorpayOrderId: c.razorpayOrderId, razorpayPaymentId: p.id, razorpaySignature: sign(c.razorpayOrderId, p.id) })
      const main = await new RefundRequestsRepository().findPaymentForOrder(o.id)
      expect(main.razorpay_payment_id).toBe(o.advRef)
      expect(Number(main.amount)).toBe(400)
      expect(await balanceTotal(o.id)).toBe(600)
      const sent = []; const credited = []
      const out = await refundBalance(o.id, 250, { refundGateway: async (id, a) => { sent.push([id, a]); return { success: true } }, creditWallet: async (a) => { credited.push(a) } })
      expect(sent).toEqual([[(await q(`SELECT id FROM payments WHERE razorpay_payment_id=$1`, [p.id])).rows[0].id, 250]])
      expect(out).toMatchObject({ gateway: 250, wallet: 0, left: 0 })

      const w = await mkB2c()
      await setWallet(F.customer.id, 1000)
      await cal(w, F.tCustomer, 'wallet')
      const out2 = await refundBalance(w.id, 600, { refundGateway: async () => { throw new Error('no gateway for a wallet payment') }, creditWallet: async (a) => { credited.push(a) } })
      expect(credited).toEqual([600])
      expect(out2).toMatchObject({ gateway: 0, wallet: 600 })
      expect(await balanceTotal(w.id)).toBe(0)
    })

    it('after the balance is paid, a cancel refunds advance and balance on their own payments / the wallet', async () => {
      const o = await mkB2c()
      const c = (await cal(o, F.tCustomer, 'razorpay/order')).data
      const p = rzpPay(c.razorpayOrderId)
      await cal(o, F.tCustomer, 'razorpay/verify', { razorpayOrderId: c.razorpayOrderId, razorpayPaymentId: p.id, razorpaySignature: sign(c.razorpayOrderId, p.id) })
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        const planned = await refunds.planCancelRefund(client, { orderId: o.id, wholeOrder: true })
        await client.query('COMMIT')
        expect(planned).toEqual([{ kind: 'GATEWAY', amount: 1000 }])
      } finally { client.release() }
      await refunds.processCancelRefunds(o.id)
      const mine = R.refunds.filter((x) => [o.advRef, p.id].includes(x.payment_id))
      expect(mine.map((x) => [x.payment_id === o.advRef ? 'advance' : 'balance', x.amount]).sort()).toEqual([['advance', 40000], ['balance', 60000]])

      // wallet-paid balance goes back to the wallet
      const w = await mkB2c()
      await setWallet(F.customer.id, 1000)
      await cal(w, F.tCustomer, 'wallet')
      const c2 = await pool.connect()
      try {
        await c2.query('BEGIN')
        const planned = await refunds.planCancelRefund(c2, { orderId: w.id, wholeOrder: true })
        await c2.query('COMMIT')
        expect(planned.sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([{ kind: 'GATEWAY', amount: 400 }, { kind: 'WALLET', amount: 600 }])
      } finally { c2.release() }
    })
  })
})
