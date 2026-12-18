/**
 * Lead fees and commissions end to end (Razorpay is stubbed; no real money).
 *   DEAL_FEES_TEST_DB=1 DB_HOST=… DB_NAME=… (fully migrated scratch DB) npx vitest run tests/integration/deal-fees.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jwt from 'jsonwebtoken'

const d = process.env.DEAL_FEES_TEST_DB ? describe : describe.skip
const S = '/api/v1/sell-requests'
const M = '/api/v1/manage/sell-requests'
const C = '/api/v1/repairs'
const RM = '/api/v1/manage/repairs'
const F = '/api/v1/manage/deal-fees'
const A = '/api/v1/admin/deal-fees'
const tomorrow = () => new Date(Date.now() + 86400_000).toISOString().slice(0, 10)

d('lead fees and commissions', () => {
  let app, q, tmp
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  let seq = 0
  const imei = () => {
    const body = String(36000000000000 + Math.floor(Math.random() * 9e11) + seq++).slice(0, 14)
    for (let c = 0; c < 10; c++) {
      const s = body + c
      let sum = 0
      for (let i = 0; i < 15; i++) { let n = Number(s[14 - i]); if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9 } sum += n }
      if (sum % 10 === 0) return s
    }
  }
  const call = async (method, url, who, payload) => {
    const res = await app.inject({ method, url, headers: who ? { authorization: `Bearer ${who.token}` } : {}, payload })
    let body; try { body = res.json() } catch { body = null }
    return { status: res.statusCode, body, data: body?.data }
  }
  const ok = async (...a) => { const r = await call(...a); expect(r.status, `${a[1]} ${JSON.stringify(r.body)}`).toBeLessThan(300); return r.data }
  const mkToken = async (role, name, phone = `9${rand()}`) => {
    const { rows } = await q(`INSERT INTO users (phone, name, role, email) VALUES ($1,$2,$3,$4) RETURNING id, session_version`, [phone, name, role, `u${rand()}@x.test`])
    return { id: rows[0].id, phone, token: jwt.sign({ id: rows[0].id, role, session_version: rows[0].session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const mkVendor = async (key, lat, lng) => {
    const n = rand()
    const v = await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [`Buyer ${key} ${n}`, `df-${n}`, `d${n}@x.test`, `7${n}`])
    T[key] = await mkToken('CUSTOMER', `Owner ${key}`)
    T[key].vendorId = v.rows[0].id
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [T[key].vendorId, T[key].id])
    await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, is_active)
             VALUES ($1,$2,$3,'1 Main Rd','Kolkata','WB','700001',$4,$5,$6,TRUE)`, [`Store ${key}`, `df-s-${n}`, `D${n.slice(0, 8)}`, lat, lng, T[key].vendorId])
  }
  const qa = { ageMonths: 12, screenScratches: 'NONE', bodyDents: false, screenReplaced: false, skinReplaced: false, billAvailable: true, boxAvailable: true, chargerAvailable: true, batteryHealth: 90, powersOn: true }
  const set = (section, body) => ok('PUT', `${A}/settings/${section}`, T.admin, body)
  const wallet = async (who, amount) => q(`INSERT INTO wallets (user_id, balance) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET balance = $2`, [who.id, amount])

  /** A sell request the customer accepted `vendor`'s offer on. */
  async function accepted(vendor, amount = 20000, extra = {}) {
    const i = imei()
    const chk = await ok('POST', `${S}/verify-imei`, T.cust, { imei: i })
    const r = await ok('POST', S, T.cust, { type: 'SELL_TO_AB', model: 'iPhone 14', variant: '128GB', color: 'White', imei: i, imeiCheckId: chk.checkId, qa, location: { lat: 22.5726, lng: 88.3639, pincode: '700001' }, description: 'Call me on 98765 43210', ...extra })
    await ok('POST', `${M}/${r.id}/offers`, vendor, { amount })
    const offers = (await ok('GET', `${S}/${r.id}/offers`, T.cust)).offers
    await ok('POST', `${S}/${r.id}/offers/${offers.find((o) => o.vendorId === vendor.vendorId).id}/accept`, T.cust)
    return r.id
  }

  const R = { orders: new Map(), payments: new Map(), seq: 0 }
  const RUN = crypto.randomBytes(4).toString('hex')
  const sign = (o, p) => crypto.createHmac('sha256', 'stub_secret_value').update(`${o}|${p}`).digest('hex')

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deal-fees-'))
    Object.assign(process.env, { RAZORPAY_KEY_ID: 'rzp_test_stub', RAZORPAY_KEY_SECRET: 'stub_secret_value', NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', PRIVATE_UPLOAD_DIR: path.join(tmp, 'private'), UPLOAD_DIR: path.join(tmp, 'public'), SELL_DEMO_SEED: '1', REPAIR_NO_NOTIFY: '1' })
    q = (await import('../../src/config/database.js')).query
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    const rz = (await import('../../src/config/razorpay.js')).razorpay
    rz.orders.create = async (b) => { const id = `order_${RUN}_${++R.seq}`; R.orders.set(id, b); return { id } }
    rz.orders.fetchPayments = async (id) => ({ items: [...R.payments.values()].filter((p) => p.order_id === id) })
    rz.payments.fetch = async (id) => R.payments.get(id)
    rz.payments.capture = async (id) => { const p = R.payments.get(id); p.status = 'captured'; return p }
    await app.ready()
    await q(`UPDATE sell_settings SET enabled = TRUE, require_vendor_funding = FALSE, offer_window_minutes = 60, pickup_enabled = TRUE, dropoff_enabled = TRUE, qc_required_for_approval = FALSE WHERE id = TRUE`)
    await q(`UPDATE repair_settings SET enabled = TRUE, b2c_enabled = TRUE, b2b_enabled = TRUE, marketplace_enabled = TRUE, auto_quote_enabled = FALSE, search_radius_km = 15, offer_window_hours = 24, max_offers = 12, tax_pct = 0 WHERE id = TRUE`)
    await q(`UPDATE vendors SET is_active = FALSE WHERE slug LIKE 'df-%'`)
    T.admin = await mkToken('ADMIN', 'Admin')
    T.cust = await mkToken('CUSTOMER', 'Rahul Sharma')
    await mkVendor('buyA', 22.5800, 88.3700)
    await mkVendor('buyB', 22.6200, 88.3900)
    for (const s of ['SELL', 'REPAIR', 'BULK_REPAIR', 'AUCTION']) await set(s, { enabled: false })
  }, 120000)
  afterAll(async () => {
    for (const s of ['SELL', 'REPAIR', 'BULK_REPAIR', 'AUCTION']) await set(s, { enabled: false }).catch(() => {})
    await app?.close(); fs.rmSync(tmp, { recursive: true, force: true })
  })

  const secrets = () => [T.cust.phone, T.cust.phone.slice(0, 5), 'Rahul', '98765 43210', 'Green Valley', 'rahul@okaxis']
  const noContact = (value, extra = []) => { const s = JSON.stringify(value); for (const w of [...secrets(), ...extra]) expect(s.includes(w), `leaks ${w}: ${s.slice(Math.max(0, s.indexOf(w) - 120), s.indexOf(w) + 60)}`).toBe(false) }

  let before, locked

  describe('switched off', () => {
    it('keeps today’s behaviour and records nothing', async () => {
      before = await accepted(T.buyA)
      const v = await ok('GET', `${M}/${before}`, T.buyA)
      expect(v.customer.phone).toBe(T.cust.phone)
      expect(v.lead).toBeUndefined()
      expect((await q('SELECT 1 FROM deal_charges WHERE deal_id = $1', [before])).rows).toHaveLength(0)
    })
  })

  describe('sell: lead fee', () => {
    beforeAll(async () => {
      await set('SELL', { enabled: true, leadSlabs: [{ upTo: 10000, fee: 99 }, { upTo: null, fee: 200 }], commissionSlabs: [{ upTo: null, type: 'PERCENT', value: 5 }], graceDays: 7 })
    })

    it('does not lock a deal accepted before it was switched on', async () => {
      expect((await ok('GET', `${M}/${before}`, T.buyA)).customer.phone).toBe(T.cust.phone)
    })

    it('hides the customer from open requests', async () => {
      const i = imei()
      const chk = await ok('POST', `${S}/verify-imei`, T.cust, { imei: i })
      const r = await ok('POST', S, T.cust, { type: 'SELL_TO_AB', model: 'iPhone 14', variant: '128GB', color: 'White', imei: i, imeiCheckId: chk.checkId, qa, location: { lat: 22.5726, lng: 88.3639, pincode: '700001' } })
      noContact(await ok('GET', `${M}/${r.id}`, T.buyA))
    })

    it('hides every contact detail after acceptance until the fee is paid', async () => {
      locked = await accepted(T.buyA, 20000)
      const detail = await ok('GET', `${M}/${locked}`, T.buyA)
      expect(detail.lead).toMatchObject({ locked: true, fee: 200, status: 'DUE' })
      expect(detail.customer).toMatchObject({ name: 'Seller', phone: '', email: '' })
      noContact(detail)
      const list = await ok('GET', `${M}?limit=100`, T.buyA)
      noContact(list.items.find((x) => x.id === locked))
      for (const url of [`${M}/stats`, `${M}/${locked}/qc`, `${M}/${locked}/messages`]) noContact((await call('GET', url, T.buyA)).body)
    })

    it('cannot be searched by name or number', async () => {
      const byName = await ok('GET', `${M}?q=Rahul&limit=100`, T.buyA)
      expect(byName.items.map((x) => x.id)).not.toContain(locked)
      expect(byName.items.map((x) => x.id)).toContain(before)
    })

    it('keeps the address and UPI id back, and blocks every step', async () => {
      // a booking made before the lock existed must still stay hidden from the vendor
      await set('SELL', { enabled: false })
      await ok('POST', `${S}/${locked}/fulfilment`, T.cust, { fulfilment: 'PICKUP', address: 'A-101, Green Valley Apt, Sector 45, Noida', pincode: '201301', date: tomorrow(), window: '9 AM - 12 PM', note: 'ring 9876543210' })
      await call('POST', `${S}/${locked}/deal/upi`, T.cust, { upiId: 'rahul@okaxis' })
      await set('SELL', { enabled: true })
      noContact(await ok('GET', `${M}/${locked}`, T.buyA))
      for (const [url, body] of [['pickup', { provider: 'PORTER' }], ['received', {}], ['deal/complete', { method: 'CASH' }], ['pickup/status', { status: 'PICKED_UP' }], ['qc/start', {}], ['qc/decision', { result: 'PASSED' }]]) {
        const res = await call('POST', `${M}/${locked}/${url}`, T.buyA, body)
        expect(res.status, `${url} ${JSON.stringify(res.body)}`).toBe(409)
        expect(res.body.code, url).toBe('LEAD_FEE_REQUIRED')
      }
    })

    it('has no chat at all, either side, until the fee is paid', async () => {
      for (const [who, url] of [[T.buyA, `${M}/${locked}/messages`], [T.cust, `${S}/${locked}/threads/${T.buyA.vendorId}`]]) {
        expect((await call('GET', url, who)).body.code).toBe('CHAT_LOCKED')
      }
      for (const [who, url] of [[T.buyA, `${M}/${locked}/messages`], [T.cust, `${S}/${locked}/threads/${T.buyA.vendorId}/messages`]]) {
        expect((await call('POST', url, who, { body: 'hello' })).body.code).toBe('CHAT_LOCKED')
      }
      expect((await ok('GET', `${S}/${locked}/threads`, T.cust)).threads).toHaveLength(0)
      expect((await ok('GET', `${M}/${locked}`, T.buyA)).chatOpen).toBe(false)
    })

    it('leaves the customer waiting: no booking, no payout, no location', async () => {
      const mine = await ok('GET', `${S}/${locked}`, T.cust)
      expect(mine).toMatchObject({ awaitingVendor: true, chatOpen: false })
      const j = await ok('GET', `${S}/${locked}/journey`, T.cust)
      expect(j).toMatchObject({ awaitingVendor: true, chatOpen: false })
      expect(j.buyer.address).toBeUndefined()
      const offers = await ok('GET', `${S}/${locked}/offers`, T.cust)
      expect(offers.offers.every((o) => !o.address && o.chatOpen === false)).toBe(true)
      for (const path of ['fulfilment', 'payout', 'deal/upi']) {
        expect((await call('POST', `${S}/${locked}/${path}`, T.cust, {})).body.code, path).toBe('AWAITING_VENDOR')
      }
    })

    it('hides the shop from the customer until it pays', async () => {
      const j = await ok('GET', `${S}/${locked}/journey`, T.cust)
      expect(j.awaitingBuyer).toBe(true)
      expect(j.buyer.phone).toBeUndefined()
    })

    it('a later price change does not move an accepted deal', async () => {
      await set('SELL', { leadSlabs: [{ upTo: null, fee: 999 }] })
      expect((await ok('GET', `${M}/${locked}`, T.buyA)).lead.fee).toBe(200)
    })

    it('takes wallet payment once, then shows the customer', async () => {
      const due = await ok('GET', F, T.buyA)
      const charge = due.items.find((c) => c.dealId === locked)
      expect(charge).toMatchObject({ locked: true, leadFee: 200 })
      await wallet(T.buyA, 50)
      expect((await call('POST', `${F}/pay/wallet`, T.buyA, { chargeIds: [charge.id], kind: 'LEAD' })).body.code).toBe('INSUFFICIENT_WALLET')
      await wallet(T.buyA, 1000)
      const both = await Promise.all([1, 2].map(() => call('POST', `${F}/pay/wallet`, T.buyA, { chargeIds: [charge.id], kind: 'LEAD' })))
      expect(both.map((r) => r.status).sort()).toEqual([200, 409])
      expect(Number((await q('SELECT balance FROM wallets WHERE user_id = $1', [T.buyA.id])).rows[0].balance)).toBe(800)
      const detail = await ok('GET', `${M}/${locked}`, T.buyA)
      expect(detail.customer).toMatchObject({ name: 'Rahul Sharma', phone: T.cust.phone })
      expect(detail.journey.fulfilment.address).toContain('Green Valley')
      expect((await ok('GET', `${S}/${locked}`, T.cust))).toMatchObject({ awaitingVendor: false, chatOpen: true })
      expect(detail.chatOpen).toBe(true)
      await ok('POST', `${M}/${locked}/messages`, T.buyA, { body: 'On the way' })
      await ok('GET', `${S}/${locked}/threads/${T.buyA.vendorId}`, T.cust)
    })

    it('another vendor cannot pay or read it', async () => {
      const { rows } = await q('SELECT id FROM deal_charges WHERE deal_id = $1', [locked])
      await wallet(T.buyB, 1000)
      expect((await call('POST', `${F}/pay/wallet`, T.buyB, { chargeIds: [rows[0].id], kind: 'LEAD' })).status).toBe(404)
      expect((await call('GET', `${M}/${locked}`, T.buyB)).status).toBe(404)
    })

    it('takes a Razorpay payment once, even when the callback and webhook both arrive', async () => {
      await set('SELL', { leadSlabs: [{ upTo: null, fee: 1 }] })
      const id = await accepted(T.buyA, 30000)
      const { rows } = await q('SELECT id FROM deal_charges WHERE deal_id = $1', [id])
      const order = await ok('POST', `${F}/pay/razorpay/order`, T.buyA, { chargeIds: [rows[0].id], kind: 'LEAD' })
      expect(order.amount).toBe(100)
      const bad = await call('POST', `${F}/pay/razorpay/verify`, T.buyA, { razorpayOrderId: order.orderId, razorpayPaymentId: 'pay_x', razorpaySignature: 'nope' })
      expect(bad.body.code).toBe('PAYMENT_VERIFICATION_FAILED')
      const pid = `pay_${RUN}_1`
      R.payments.set(pid, { id: pid, order_id: order.orderId, amount: 100, status: 'authorized', method: 'upi' })
      const body = { razorpayOrderId: order.orderId, razorpayPaymentId: pid, razorpaySignature: sign(order.orderId, pid) }
      const pay = await import('../../src/modules/deal-fees/deal-fees.pay.js')
      await Promise.all([ok('POST', `${F}/pay/razorpay/verify`, T.buyA, body), pay.completeByOrder(order.orderId, pid)])
      await ok('POST', `${F}/pay/razorpay/verify`, T.buyA, body)
      await ok('POST', `${F}/pay/razorpay/sync`, T.buyA, { razorpayOrderId: order.orderId })
      const { rows: ev } = await q(`SELECT 1 FROM deal_charge_events WHERE charge_id = $1 AND action = 'LEAD_PAID'`, [rows[0].id])
      expect(ev).toHaveLength(1)
      expect((await ok('GET', `${M}/${id}`, T.buyA)).customer.phone).toBe(T.cust.phone)
    })

    it('switching the section off lifts the lock', async () => {
      const id = await accepted(T.buyA, 30000)
      await set('SELL', { enabled: false })
      expect((await ok('GET', `${M}/${id}`, T.buyA)).customer.phone).toBe(T.cust.phone)
      await set('SELL', { enabled: true })
      expect((await ok('GET', `${M}/${id}`, T.buyA)).customer.phone).toBe('')
    })
  })

  describe('commission', () => {
    it('falls due when the deal completes, at the rate agreed then', async () => {
      await set('SELL', { commissionSlabs: [{ upTo: null, type: 'PERCENT', value: 50 }] })
      await ok('POST', `${S}/${before}/fulfilment`, T.cust, { fulfilment: 'MEET_UP', address: 'Gate 2, City Centre Mall, Kolkata', pincode: '700001', date: tomorrow(), window: '9 AM - 12 PM' }).catch(() => {})
      // `locked` was accepted at 5 %: finish it (the lead fee is paid).
      await q(`UPDATE sell_requests SET status = 'COMPLETED', stage = 'PAID', payout_amount = 18000 WHERE id = $1`, [locked])
      const due = await ok('GET', F, T.buyA)
      const c = due.items.find((x) => x.dealId === locked)
      expect(c).toMatchObject({ commissionStatus: 'DUE', commission: 900, commissionBase: 18000, overdue: false })
      expect(due.commissionDue).toBe(900)
    })

    it('blocks new unlocks while overdue, until paid', async () => {
      await set('SELL', { leadSlabs: [{ upTo: null, fee: 99 }] })
      await q(`UPDATE deal_charges SET commission_due_at = NOW() - INTERVAL '1 day' WHERE deal_id = $1`, [locked])
      const id = await accepted(T.buyA, 25000)
      const { rows } = await q('SELECT id FROM deal_charges WHERE deal_id = $1', [id])
      await wallet(T.buyA, 5000)
      const blocked = await call('POST', `${F}/pay/wallet`, T.buyA, { chargeIds: [rows[0].id], kind: 'LEAD' })
      expect(blocked.body.code).toBe('COMMISSION_OVERDUE')
      const { rows: old } = await q('SELECT id FROM deal_charges WHERE deal_id = $1', [locked])
      await ok('POST', `${F}/pay/wallet`, T.buyA, { chargeIds: [old[0].id], kind: 'COMMISSION' })
      await ok('POST', `${F}/pay/wallet`, T.buyA, { chargeIds: [rows[0].id], kind: 'LEAD' })
    })

    it('admin can waive and record a lead fee refund; no money moves', async () => {
      const id = await accepted(T.buyB, 12000)
      const { rows } = await q('SELECT id FROM deal_charges WHERE deal_id = $1', [id])
      expect((await call('POST', `${A}/charges/${rows[0].id}`, T.admin, { action: 'WAIVE', part: 'LEAD' })).status).toBe(422)
      await ok('POST', `${A}/charges/${rows[0].id}`, T.admin, { action: 'WAIVE', part: 'LEAD', note: 'goodwill' })
      expect((await ok('GET', `${M}/${id}`, T.buyB)).customer.phone).toBe(T.cust.phone)
      const paid = (await q(`SELECT id FROM deal_charges WHERE deal_id = $1`, [locked])).rows[0].id
      const before2 = (await q('SELECT balance FROM wallets WHERE user_id = $1', [T.buyA.id])).rows[0].balance
      expect((await ok('POST', `${A}/charges/${paid}`, T.admin, { action: 'REFUND', part: 'LEAD', note: 'customer cancelled' })).leadStatus).toBe('REFUNDED')
      expect((await q('SELECT balance FROM wallets WHERE user_id = $1', [T.buyA.id])).rows[0].balance).toBe(before2)
      const list = await ok('GET', `${A}/charges`, T.admin)
      expect(list.summary.leadCollected).toBeGreaterThan(0)
    })

    it('a cancelled deal owes nothing', async () => {
      const id = await accepted(T.buyB, 12000)
      await ok('POST', `${S}/${id}/cancel`, T.cust, {})
      const due = await ok('GET', F, T.buyB)
      expect(due.items.find((x) => x.dealId === id)).toBeUndefined()
    })
  })

  const repairBody = (extra = {}) => ({
    channel: 'B2C', description: 'Display broken, WhatsApp 98765 43210',
    items: [{ brand: 'Apple', model: 'iPhone 14 Pro', imeiSerial: `DF${rand()}`, problemCategories: ['SCREEN'], problemDescription: 'call 9876543210', warrantyStatus: 'OUT_OF_WARRANTY' }],
    location: { lat: 22.5726, lng: 88.3639, pincode: '700001' }, ...extra,
  })
  async function repairWon(body, amounts) {
    const r = await ok('POST', C, T.cust, body)
    const inc = await ok('GET', `${RM}/market/incoming/${r.id}`, T.buyA)
    noContact(inc)
    const offer = await ok('POST', `${RM}/market/incoming/${r.id}/offer`, T.buyA, { lines: r.items.map((it, n) => ({ itemId: it.id, kind: 'LABOUR', description: 'Screen', qty: 1, unitPrice: amounts[n] })), pickupDelivery: true, shopVisit: true })
    await ok('POST', `${C}/${r.id}/offers/${offer.id}/select`, T.cust, { fulfilment: 'PICKUP_DELIVERY', pickupAddress: 'A-101, Green Valley Apt, Sector 45, Noida' })
    return r.id
  }

  describe('repair and bulk repair', () => {
    beforeAll(async () => {
      await set('REPAIR', { enabled: true, leadSlabs: [{ upTo: null, fee: 99 }], commissionSlabs: [{ upTo: null, type: 'PERCENT', value: 10 }] })
      await set('BULK_REPAIR', { enabled: true, leadSlabs: [{ upTo: 2000, fee: 50 }, { upTo: null, fee: 80 }], commissionSlabs: [{ upTo: null, type: 'FLAT', value: 100 }] })
    })

    it('hides the customer, blocks work and chat, then unlocks on payment', async () => {
      const id = await repairWon(repairBody(), [4000])
      const job = await ok('GET', `${RM}/${id}`, T.buyA)
      expect(job.lead).toMatchObject({ locked: true, fee: 99, section: 'REPAIR' })
      expect(job.customer).toMatchObject({ name: 'Customer', phone: '' })
      expect(job.pickupAddress).toBeNull()
      noContact(job)
      noContact(await ok('GET', `${RM}?limit=100`, T.buyA))
      for (const url of ['stats', 'market/incoming', `market/incoming/${id}`, `${id}/tracking`, `${id}/messages`, `${id}/recheck`, `${id}/suggested-quote`]) {
        noContact((await call('GET', `${RM}/${url}`, T.buyA)).body)
      }
      expect((await ok('GET', `${RM}?q=Rahul`, T.buyA)).items.map((x) => x.id)).not.toContain(id)
      for (const [url, body] of [['schedule-pickup', {}], ['create-pickup', { partner: 'PORTER' }], ['picked-up', {}], ['receive', {}], ['quotes', { lines: [] }], ['update', { note: 'x' }]]) {
        expect((await call('POST', `${RM}/${id}/${url}`, T.buyA, body)).body.code, url).toBe('LEAD_FEE_REQUIRED')
      }
      expect((await call('POST', `${RM}/${id}/messages`, T.buyA, { body: 'hi' })).body.code).toBe('LEAD_FEE_REQUIRED')
      expect((await call('POST', `${C}/${id}/messages`, T.cust, { body: '9876543210' })).status).toBe(409)
      // until the shop pays, the customer learns NOTHING about it — not its name, phone, address, technician, rating or a timeline line
      const shop = `Store buyA`
      const hidden = async () => {
        const mine = await ok('GET', `${C}/${id}`, T.cust)
        expect(mine.awaitingVendor).toBe(true)
        expect(mine).toMatchObject({ serviceCenter: null, technician: null, technicianPhone: null })
        const offers = await ok('GET', `${C}/${id}/offers`, T.cust)
        expect(offers.offers.every((o) => !o.vendor.address && o.vendor.name === 'Repair shop' && o.vendor.shopName === 'Repair shop' && o.vendor.rating == null)).toBe(true)
        const trk = await ok('GET', `${C}/${id}/tracking`, T.cust)
        expect(trk.serviceCenter).toBeNull()
        const listed = (await ok('GET', `${C}/mine?limit=100`, T.cust)).items.find((x) => x.id === id)
        expect(listed).toMatchObject({ awaitingVendor: true, serviceCenter: null })
        const names = [shop, 'Buyer buyA', 'Owner buyA']
        for (const w of names) for (const v of [mine, offers, trk, listed]) expect(JSON.stringify(v).includes(w), `customer sees "${w}": ${JSON.stringify(v).slice(0, 200)}`).toBe(false)
      }
      await hidden()
      expect((await call('POST', `${C}/${id}/pay/wallet`, T.cust, {})).body.code).toBe('AWAITING_VENDOR')

      const due = await ok('GET', F, T.buyA)
      const charge = due.items.find((c) => c.dealId === id)
      await wallet(T.buyA, 5000)
      await ok('POST', `${F}/pay/wallet`, T.buyA, { chargeIds: [charge.id], kind: 'LEAD' })
      const shown = await ok('GET', `${C}/${id}`, T.cust)
      expect(shown.awaitingVendor).toBe(false)
      expect(shown.serviceCenter).toMatch(/Buyer buyA/)
      const open = await ok('GET', `${RM}/${id}`, T.buyA)
      expect(open.customer.phone).toBe(T.cust.phone)
      expect(open.pickupAddress).toContain('Green Valley')
      await ok('POST', `${RM}/${id}/messages`, T.buyA, { body: 'On the way' })

      await q(`UPDATE repair_items SET item_status = 'REPAIRED' WHERE request_id = $1`, [id])
      await q(`UPDATE repair_requests SET status = 'COMPLETED', approved_total = 4000 WHERE id = $1`, [id])
      const after = (await ok('GET', F, T.buyA)).items.find((c) => c.dealId === id)
      expect(after).toMatchObject({ commission: 400, commissionStatus: 'DUE' })
    })

    it('charges bulk repair per device; a device not repaired carries no commission', async () => {
      const item = (n) => ({ brand: 'Apple', model: 'iPhone 14 Pro', imeiSerial: `DFB${rand()}${n}`, problemCategories: ['SCREEN'], problemDescription: 'cracked', warrantyStatus: 'OUT_OF_WARRANTY' })
      const id = await repairWon(repairBody({ channel: 'B2B', businessName: 'Green Valley Mobiles', gstin: '29ABCDE1234F1Z5', contactPerson: 'Rahul', serviceMode: 'PICKUP', marketplace: true, items: [item(1), item(2), item(3)] }), [1500, 3000, 5000])
      const job = await ok('GET', `${RM}/${id}`, T.buyA)
      expect(job.lead).toMatchObject({ section: 'BULK_REPAIR', fee: 210, devices: 3 })
      expect(job.business).toMatchObject({ name: 'Business customer', gstin: '', contactPerson: '' })
      noContact(job, ['29ABCDE1234F1Z5'])
      await q(`UPDATE repair_items SET item_status = CASE WHEN line_no = 3 THEN 'FAILED' ELSE 'REPAIRED' END WHERE request_id = $1`, [id])
      await q(`UPDATE repair_requests SET status = 'COMPLETED', approved_total = 4500 WHERE id = $1`, [id])
      const c = (await ok('GET', F, T.buyA)).items.find((x) => x.dealId === id)
      expect(c.commission).toBe(200)
    })
  })

  describe('a paid lead fee comes back when the customer cancels', () => {
    const balance = async (who) => Number((await q('SELECT balance FROM wallets WHERE user_id = $1', [who.id])).rows[0].balance)
    const payLead = async (id, who = T.buyA) => {
      const charge = (await ok('GET', F, who)).items.find((c) => c.dealId === id)
      await ok('POST', `${F}/pay/wallet`, who, { chargeIds: [charge.id], kind: 'LEAD' })
      return charge
    }
    const state = async (id) => (await q('SELECT lead_status FROM deal_charges WHERE deal_id = $1', [id])).rows[0].lead_status
    const refunds = async (id) => (await q(`SELECT e.* FROM deal_charge_events e JOIN deal_charges c ON c.id = e.charge_id WHERE c.deal_id = $1 AND e.action = 'LEAD_REFUNDED'`, [id])).rows
    beforeAll(async () => {
      await set('REPAIR', { enabled: true, leadSlabs: [{ upTo: null, fee: 99 }] })
      process.env.LEAD_REFUND_FROM = '2000-01-01T00:00:00Z'   // the real default is "from the day this shipped"
    })
    afterAll(() => { delete process.env.LEAD_REFUND_FROM })

    it('customer cancels after the shop paid: the fee goes back to the vendor wallet, once', async () => {
      const id = await repairWon(repairBody(), [4000])
      await wallet(T.buyA, 1000)
      await payLead(id)
      expect(await balance(T.buyA)).toBe(901)
      await ok('POST', `${C}/${id}/cancel`, T.cust, { reason: 'Changed my mind' })
      expect(await balance(T.buyA)).toBe(1000)
      expect(await state(id)).toBe('REFUNDED')
      expect(await refunds(id)).toHaveLength(1)
      const tx = (await q(`SELECT type, amount, sub_type FROM wallet_transactions WHERE wallet_id = (SELECT id FROM wallets WHERE user_id = $1) ORDER BY created_at DESC LIMIT 1`, [T.buyA.id])).rows[0]
      expect(tx).toMatchObject({ type: 'CREDIT', sub_type: 'REFUND' })
      expect(Number(tx.amount)).toBe(99)
      const svc = await import('../../src/modules/deal-fees/deal-fees.service.js')
      await Promise.all([svc.refundLeads(), svc.refundLeads({ dealId: id }), svc.reconcileDeal(id)])
      expect(await balance(T.buyA)).toBe(1000)
      expect(await refunds(id)).toHaveLength(1)
    })

    it('customer declines the price after the shop has the phone: the fee goes back too', async () => {
      const id = await repairWon(repairBody(), [4000])
      await wallet(T.buyA, 1000)
      await payLead(id)
      await q(`UPDATE repair_requests SET status = 'ESTIMATE_SENT', device_received_at = NOW() WHERE id = $1`, [id])
      await ok('POST', `${C}/${id}/reject-estimate`, T.cust, { reason: 'Too expensive' })
      expect(await balance(T.buyA)).toBe(1000)
      expect(await state(id)).toBe('REFUNDED')
    })

    it('a repair that completes is not refunded, and nothing is refunded when the shop never paid', async () => {
      const done = await repairWon(repairBody(), [4000])
      await wallet(T.buyA, 1000)
      await payLead(done)
      await q(`UPDATE repair_items SET item_status = 'REPAIRED' WHERE request_id = $1`, [done])
      await q(`UPDATE repair_requests SET status = 'COMPLETED', approved_total = 4000 WHERE id = $1`, [done])
      const svc = await import('../../src/modules/deal-fees/deal-fees.service.js')
      await svc.refundLeads()
      expect(await state(done)).toBe('PAID')
      expect(await balance(T.buyA)).toBe(901)

      const unpaid = await repairWon(repairBody(), [4000])
      await ok('POST', `${C}/${unpaid}/cancel`, T.cust, { reason: 'Cancelled while waiting for the shop' })
      expect(await state(unpaid)).toBe('DUE')
      expect(await refunds(unpaid)).toHaveLength(0)
      expect(await balance(T.buyA)).toBe(901)
    })

    it('a cancel from before the start date is never refunded by the sweep (no back-pay of old deals)', async () => {
      const id = await repairWon(repairBody(), [4000])
      await wallet(T.buyA, 1000)
      await payLead(id)
      process.env.LEAD_REFUND_FROM = new Date(Date.now() + 3600_000).toISOString()   // "this shipped an hour from now"
      try {
        await ok('POST', `${C}/${id}/cancel`, T.cust, { reason: 'Changed my mind' })
        const svc = await import('../../src/modules/deal-fees/deal-fees.service.js')
        await svc.refundLeads(); await svc.reconcileDeal(id)
        await ok('GET', F, T.buyA)   // opening the fees page runs reconcile too
        expect(await state(id)).toBe('PAID')
        expect(await balance(T.buyA)).toBe(901)
        expect(await refunds(id)).toHaveLength(0)
      } finally {
        process.env.LEAD_REFUND_FROM = '2000-01-01T00:00:00Z'
        await q(`UPDATE deal_charges SET lead_status = 'WAIVED' WHERE deal_id = $1`, [id])   // keep this old deal out of the next tests' sweeps
      }
    })

    it('a decline whose job has already moved on to COMPLETED is still refunded — exactly once', async () => {
      const id = await repairWon(repairBody(), [4000])
      await wallet(T.buyA, 1000)
      await payLead(id)
      // as if the refund right after the decline had failed: the job went on (phone returned → completed) before any sweep ran
      await q(`INSERT INTO repair_events (request_id, kind, label, from_status, to_status) VALUES ($1, 'ESTIMATE_REJECTED', 'Estimate rejected', 'ESTIMATE_SENT', 'ESTIMATE_REJECTED')`, [id])
      await q(`UPDATE repair_requests SET status = 'COMPLETED' WHERE id = $1`, [id])
      const svc = await import('../../src/modules/deal-fees/deal-fees.service.js')
      await Promise.all([svc.refundLeads(), svc.refundLeads({ dealId: id })])
      await svc.refundLeads()
      expect(await state(id)).toBe('REFUNDED')
      expect(await balance(T.buyA)).toBe(1000)
      expect(await refunds(id)).toHaveLength(1)
    })

    it('a fee paid online (Razorpay) is refunded to the wallet as well', async () => {
      const id = await repairWon(repairBody(), [4000])
      const charge = (await ok('GET', F, T.buyA)).items.find((c) => c.dealId === id)
      await q(`UPDATE deal_charges SET lead_status = 'PAID', lead_paid_at = NOW() WHERE id = $1`, [charge.id])
      await q(`INSERT INTO deal_charge_events (charge_id, action, amount, actor_id, note) VALUES ($1,'LEAD_PAID',99,$2,'RAZORPAY pay_x')`, [charge.id, T.buyA.id])
      const before = await balance(T.buyA)
      await ok('POST', `${C}/${id}/cancel`, T.cust, { reason: 'Changed my mind' })
      expect(await balance(T.buyA)).toBe(before + 99)
    })
  })

  describe('a waiting customer can always get out', () => {
    const gone = async (id) => {
      expect((await ok('GET', F, T.buyA)).items.map((c) => c.dealId)).not.toContain(id)
      expect((await q('SELECT cancelled_at FROM deal_charges WHERE deal_id = $1', [id])).rows[0].cancelled_at).not.toBeNull()
    }
    it('cancels a sale while waiting', async () => {
      await set('SELL', { enabled: true })
      await q(`UPDATE deal_charges SET commission_status = 'WAIVED' WHERE commission_status = 'DUE'`)
      const id = await accepted(T.buyA)
      expect((await ok('GET', `${S}/${id}`, T.cust)).awaitingVendor).toBe(true)
      await ok('POST', `${S}/${id}/cancel`, T.cust, { reason: 'Cancelled while waiting for the buyer' })
      await gone(id)
    })
    it('cancels a repair while waiting', async () => {
      await set('REPAIR', { enabled: true })
      const id = await repairWon(repairBody(), [4000])
      expect((await ok('GET', `${C}/${id}`, T.cust)).awaitingVendor).toBe(true)
      await ok('POST', `${C}/${id}/cancel`, T.cust, { reason: 'Cancelled while waiting for the shop' })
      await gone(id)
    })
  })

  describe('settings', () => {
    it('validates and needs commission.manage', async () => {
      expect((await call('PUT', `${A}/settings/SELL`, T.admin, { leadSlabs: [{ upTo: null, fee: -1 }] })).status).toBe(422)
      expect((await call('PUT', `${A}/settings/SELL`, T.buyA, { enabled: false })).status).toBe(403)
      const all = await ok('GET', `${A}/settings`, T.admin)
      expect(all.map((s) => s.section)).toEqual(['SELL', 'REPAIR', 'BULK_REPAIR', 'AUCTION', 'DEMAND'])
    })
    it('auction override applies only when on', async () => {
      const svc = await import('../../src/modules/deal-fees/deal-fees.service.js')
      expect(await svc.auctionCommission(null, 10000)).toBeNull()
      await set('AUCTION', { enabled: true, commissionSlabs: [{ upTo: null, type: 'PERCENT', value: 8 }] })
      expect(await svc.auctionCommission(null, 10000)).toBe(800)
    })
  })
})
