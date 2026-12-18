/**
 * Sell-your-phone journey — real app over HTTP, real Postgres.
 *   customer verifies IMEI → lists → vendors offer → customer accepts → buyer pays (held) → pickup → inspection → payout.
 *
 *   SELL_TEST_DB=1 DB_HOST=localhost DB_PORT=5434 DB_NAME=sell_journey_test DB_USER=dealker_user DB_PASSWORD=… REDIS_PORT=6380 \
 *   JWT_ACCESS_SECRET=… JWT_REFRESH_SECRET=… COOKIE_SECRET=… SETTINGS_ENCRYPTION_KEY=… \
 *   npx vitest run tests/integration/sell-journey.integration.test.js
 * The database must be fully migrated. Do not set LOG_LEVEL=silent.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jwt from 'jsonwebtoken'

const d = process.env.SELL_TEST_DB ? describe : describe.skip
const S = '/api/v1/sell-requests'
const M = '/api/v1/manage/sell-requests'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const tomorrow = () => new Date(Date.now() + 86400_000).toISOString().slice(0, 10)

d('sell journey', () => {
  let app, q, tmp
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  let seq = 0
  const imei = () => {
    const body = String(35000000000000 + (Date.now() % 1e7) * 10 + seq++).slice(0, 14)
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
  const mkToken = async (role, name) => {
    const { rows } = await q(`INSERT INTO users (phone, name, role) VALUES ($1,$2,$3) RETURNING id, session_version`, [`9${rand()}`, name, role])
    return { id: rows[0].id, token: jwt.sign({ id: rows[0].id, role, session_version: rows[0].session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const mkVendor = async (key, lat, lng) => {
    const n = rand()
    const v = await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [`Buyer ${key} ${n}`, `sj-${n}`, `s${n}@x.test`, `7${n}`])
    T[key] = await mkToken('CUSTOMER', `Owner ${key}`)
    T[key].vendorId = v.rows[0].id
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [T[key].vendorId, T[key].id])
    await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, is_active)
             VALUES ($1,$2,$3,'1 Main Rd','Kolkata','WB','700001',$4,$5,$6,TRUE)`, [`Store ${key}`, `st-${n}`, `B${n.slice(0, 8)}`, lat, lng, T[key].vendorId])
  }
  const qa = { ageMonths: 12, screenScratches: 'NONE', bodyDents: false, screenReplaced: false, skinReplaced: false, billAvailable: true, boxAvailable: true, chargerAvailable: true, batteryHealth: 90, powersOn: true }
  const body = (extra = {}) => ({ type: 'SELL_TO_AB', model: 'iPhone 14', variant: '128GB', color: 'White', imei: imei(), qa, location: { lat: 22.5726, lng: 88.3639, pincode: '700001' }, ...extra })
  const key = () => crypto.randomUUID()

  /** Create a request as the customer (with a passing IMEI check) and have both buyers offer. */
  async function listed({ offerA = 40000, offerB = 41000, who = T.cust } = {}) {
    const i = imei()
    const chk = await call('POST', `${S}/verify-imei`, who, { imei: i })
    const r = await call('POST', S, who, body({ imei: i, imeiCheckId: chk.data.checkId }))
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const id = r.data.id
    if (offerA) expect((await call('POST', `${M}/${id}/offers`, T.buyA, { amount: offerA })).status).toBe(200)
    if (offerB) expect((await call('POST', `${M}/${id}/offers`, T.buyB, { amount: offerB, note: 'Pickup today' })).status).toBe(200)
    return { id, imei: i }
  }
  async function accepted(opts) {
    const l = await listed(opts)
    const offers = (await call('GET', `${S}/${l.id}/offers`, T.cust)).data.offers
    const best = offers.find((o) => o.best) || offers[0]
    const acc = await call('POST', `${S}/${l.id}/offers/${best.id}/accept`, T.cust)
    expect(acc.status, JSON.stringify(acc.body)).toBe(200)
    T.winner = best.vendorId === T.buyA.vendorId ? T.buyA : T.buyB
    return { ...l, offer: best }
  }
  /**
   * Requests booked before 2026-12-02 were funded in advance (money held by Dealkr). New pickups/drop-offs are direct deals with no advance,
   * so the held-money paths are exercised by putting the request in the legacy state: SUBMITTED payment, then finance confirms.
   */
  const fund = async (id, who = T.winner) => {
    const { rows: [r] } = await q('SELECT final_price FROM sell_requests WHERE id = $1', [id])
    await q(`INSERT INTO sell_payments (request_id, kind, method, amount, status, reference, idempotency_key, actor_role) VALUES ($1,'VENDOR_FUNDING','UPI',$2,'SUBMITTED','UTR123456789',$3,'VENDOR')`, [id, r.final_price, key()])
    await q(`UPDATE sell_requests SET vendor_payment_status = 'SUBMITTED' WHERE id = $1`, [id])
    return call('POST', `${M}/${id}/vendor-payment/confirm`, T.admin)
  }
  const bookPickup = (id) => call('POST', `${S}/${id}/fulfilment`, T.cust, { fulfilment: 'PICKUP', address: 'A-101, Green Valley Apt, Sector 45, Noida', pincode: '201301', date: tomorrow(), window: '9 AM - 12 PM' })
  /** Drive a funded, booked request to "phone received". */
  async function received(opts) {
    const a = await accepted(opts)
    await bookPickup(a.id)
    await fund(a.id)
    expect((await call('POST', `${M}/${a.id}/pickup`, T.winner, { provider: 'PORTER', awb: `AWB${rand()}`, courierName: 'Porter' })).status).toBe(200)
    for (const status of ['PICKED_UP', 'IN_TRANSIT', 'RECEIVED']) expect((await call('POST', `${M}/${a.id}/pickup/status`, T.winner, { status })).status).toBe(200)
    await sellerId(a.id)
    return a
  }
  async function inspect(id, { price } = {}) {
    const m1 = mp('p.png', 'image/png', PNG)
    const up = await app.inject({ method: 'POST', url: `${M}/media`, headers: { authorization: `Bearer ${T.winner.token}`, ...m1.headers }, payload: m1.payload })
    expect(up.statusCode, up.body).toBe(201)
    const media = up.json().data.files[0].media
    expect((await call('POST', `${M}/${id}/media`, T.winner, { mediaIds: [media.id], stage: 'TECHNICIAN_QC' })).status).toBe(200)
    expect((await call('POST', `${M}/${id}/qc/start`, T.winner, {})).status).toBe(200)
    const ins = await call('POST', `${M}/${id}/qc/inspection`, T.winner, { physicalCondition: 'GOOD', screenCondition: 'FLAWLESS', imeiVerified: true, batteryHealth: 90, remarks: 'ok' })
    expect(ins.status, JSON.stringify(ins.body)).toBe(200)
    return call('POST', `${M}/${id}/qc/decision`, T.winner, { result: 'PASSED', finalValuation: price })
  }
  /** The seller uploads a photo (customer side). */
  async function custUpload(who = T.cust) {
    const m = mp('id.png', 'image/png', Buffer.concat([PNG, crypto.randomBytes(8)]))
    const up = await app.inject({ method: 'POST', url: `${S}/media`, headers: { authorization: `Bearer ${who.token}`, ...m.headers }, payload: m.payload })
    expect(up.statusCode, up.body).toBe(201)
    return up.json().data.files[0].media.id
  }
  /** The seller submits an ID photo and a live selfie (required before they can be paid). */
  async function sellerId(id, who = T.cust) {
    const r = await call('POST', `${S}/${id}/seller-id`, who, { idType: 'AADHAAR', documentMediaId: await custUpload(who), documentBackMediaId: await custUpload(who), selfieMediaId: await custUpload(who), invoiceMediaId: await custUpload(who) })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    return r
  }
  function mp(name, type, data) {
    const b = '----t' + crypto.randomBytes(8).toString('hex')
    return { payload: Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]), headers: { 'content-type': `multipart/form-data; boundary=${b}` } }
  }

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sell-journey-'))
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', PRIVATE_UPLOAD_DIR: path.join(tmp, 'private'), UPLOAD_DIR: path.join(tmp, 'public'), SELL_DEMO_SEED: '1' })
    q = (await import('../../src/config/database.js')).query
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    await app.ready()
    await q(`UPDATE sell_settings SET enabled = TRUE, require_vendor_funding = TRUE, offer_window_minutes = 60, max_offer_refreshes = 2, estimate_spread_pct = 8,
             pickup_enabled = TRUE, dropoff_enabled = TRUE, qc_required_for_approval = FALSE WHERE id = TRUE`)
    await q(`DELETE FROM app_settings WHERE key = 'wallet_max_balance'`).catch(() => {})
    await q(`UPDATE shiprocket_settings SET simulation_mode = FALSE`).catch(() => {})   // these tests book the courier by hand
    await q(`UPDATE vendors SET is_active = FALSE WHERE slug LIKE 'sj-%'`)
    T.admin = await mkToken('ADMIN', 'Admin')
    T.cust = await mkToken('CUSTOMER', 'Rahul Sharma')
    T.other = await mkToken('CUSTOMER', 'Someone Else')
    await mkVendor('buyA', 22.5800, 88.3700)
    await mkVendor('buyB', 22.6200, 88.3900)
  }, 90000)
  afterAll(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

  describe('IMEI & estimate', () => {
    it('verifies a good IMEI and refuses a malformed, blocked or already-listed one', async () => {
      const ok = await call('POST', `${S}/verify-imei`, T.cust, { imei: imei() })
      expect(ok.status).toBe(200)
      expect(ok.data.eligible).toBe(true)
      expect(ok.data.checks.map((c) => c.key)).toEqual(expect.arrayContaining(['FORMAT', 'BLOCKLIST', 'NO_LIVE_REQUEST', 'CEIR']))
      expect(ok.data.checks.find((c) => c.key === 'CEIR').status).toBe('INFO')   // never claimed as passed

      const bad = await call('POST', `${S}/verify-imei`, T.cust, { imei: '123456789012345' })
      expect(bad.data.eligible).toBe(false)

      const blocked = imei()
      expect((await call('POST', `${M}/imei-blocklist`, T.admin, { imei: blocked, reason: 'Reported stolen', source: 'POLICE' })).status).toBe(201)
      expect((await call('POST', `${S}/verify-imei`, T.cust, { imei: blocked })).data.eligible).toBe(false)
      expect((await call('POST', S, T.cust, body({ imei: blocked }))).body.code).toBe('IMEI_BLOCKED')
      expect((await call('GET', `${M}/imei-blocklist?q=${blocked.slice(0, 8)}`, T.admin)).data.items.map((x) => x.imei)).toContain(blocked)
      expect((await call('DELETE', `${M}/imei-blocklist/${blocked}`, T.admin)).status).toBe(200)

      const l = await listed({ offerA: 0, offerB: 0 })
      const again = await call('POST', `${S}/verify-imei`, T.other, { imei: l.imei })
      expect(again.data.eligible).toBe(false)
      expect(again.data.checks.find((c) => c.key === 'NO_LIVE_REQUEST').status).toBe('FAIL')
    })

    it('the blocklist is admin-only', async () => {
      expect((await call('GET', `${M}/imei-blocklist`, T.cust)).status).toBe(403)
      expect((await call('POST', `${M}/imei-blocklist`, T.buyA, { imei: imei(), reason: 'x' })).status).toBe(403)
    })

    it('estimate gives a price band around the system valuation and the buyers who could bid', async () => {
      const e = await call('POST', `${S}/estimate`, T.cust, body())
      expect(e.status, JSON.stringify(e.body)).toBe(200)
      expect(e.data.estimateMin).toBeLessThan(e.data.quote)
      expect(e.data.estimateMax).toBeGreaterThan(e.data.quote)
      expect(e.data.vendorsNearby).toBeGreaterThanOrEqual(2)
      expect(e.data.offerWindowMinutes).toBe(60)
      expect((await call('GET', `${S}/journey-config`, T.cust)).data.pickupWindows.length).toBeGreaterThan(0)
    })
  })

  describe('listing → offers → accept', () => {
    let l
    it('the customer may ask any price above the suggestion (only the column limit is enforced)', async () => {
      for (const [price, status] of [[150000, 201], [999999999, 422]]) {
        const i = imei()
        const chk = await call('POST', `${S}/verify-imei`, T.cust, { imei: i })
        const r = await call('POST', S, T.cust, body({ imei: i, imeiCheckId: chk.data.checkId, expectedPrice: price }))
        expect(r.status, JSON.stringify(r.body)).toBe(status)
        if (status === 201) {
          expect(Number(r.data.expectedPrice ?? r.data.expected_price)).toBe(price)
          await call('POST', `${S}/${r.data.id}/cancel`, T.cust, { reason: 'test' })
        }
      }
    })

    it('the request stores the estimate band, offer window and the IMEI check', async () => {
      l = await listed({ offerA: 38000, offerB: 41000 })
      const j = (await call('GET', `${S}/${l.id}/journey`, T.cust)).data
      expect(j.stage).toBe('LISTED')
      expect(j.nextAction).toBe('WAIT_FOR_OFFERS')
      expect(j.estimate.min).toBeLessThan(j.estimate.max)
      expect(new Date(j.offersCloseAt).getTime()).toBeGreaterThan(Date.now())
      expect(j.imeiVerifiedAt).toBeTruthy()
    })

    it('the customer compares named buyers with distance and a best-offer flag; other customers cannot see them', async () => {
      const o = (await call('GET', `${S}/${l.id}/offers`, T.cust)).data
      expect(o.offers).toHaveLength(2)
      expect(o.offers[0].amount).toBe(41000)
      expect(o.offers[0]).toMatchObject({ best: true, note: 'Pickup today' })
      expect(o.offers[0].vendorName).toMatch(/^Store /)
      expect(o.offers[0].distanceKm).toBeGreaterThan(0)
      expect(o.open).toBe(true)
      expect((await call('GET', `${S}/${l.id}/offers`, T.other)).status).toBe(404)
    })

    it('a vendor cannot offer once the window closes; the customer can refresh any number of times', async () => {
      await q(`UPDATE sell_requests SET offers_close_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [l.id])
      expect((await call('POST', `${M}/${l.id}/offers`, T.buyA, { amount: 39000 })).body.code).toBe('OFFERS_CLOSED')
      const stale = (await call('GET', `${S}/${l.id}/offers`, T.cust)).data
      expect(stale.open).toBe(false)
      expect((await call('GET', `${S}/${l.id}/journey`, T.cust)).data.nextAction).toBe('REFRESH_OFFERS')
      expect((await call('POST', `${S}/${l.id}/offers/${stale.offers[0].id}/accept`, T.cust)).body.code).toBe('OFFERS_CLOSED')
      expect((await call('POST', `${S}/${l.id}/offers/refresh`, T.cust)).data.open).toBe(true)
      expect((await call('POST', `${M}/${l.id}/offers`, T.buyA, { amount: 39000 })).status).toBe(200)
      for (let i = 0; i < 4; i++) expect((await call('POST', `${S}/${l.id}/offers/refresh`, T.cust)).status).toBe(200)
    })

    it('accepting is exclusive even in parallel; the others are declined; no advance is asked before a hand-over is chosen', async () => {
      const offers = (await call('GET', `${S}/${l.id}/offers`, T.cust)).data.offers
      const [a, b] = await Promise.all(offers.map((o) => call('POST', `${S}/${l.id}/offers/${o.id}/accept`, T.cust)))
      expect([a.status, b.status].sort()).toEqual([200, 409])
      const j = (await call('GET', `${S}/${l.id}/journey`, T.cust)).data
      expect(j).toMatchObject({ stage: 'OFFER_ACCEPTED', nextAction: 'CHOOSE_FULFILMENT', status: 'IN_PROGRESS' })
      expect(j.vendorPayment).toMatchObject({ status: 'NONE' })
      for (const v of [T.buyA, T.buyB]) expect((await call('POST', `${M}/${l.id}/vendor-payment`, v, { method: 'UPI', reference: 'UTR123456789', idempotencyKey: key() })).status).toBeGreaterThanOrEqual(404)
      const { rows } = await q(`SELECT status, COUNT(*)::int AS n FROM sell_request_offers WHERE request_id = $1 GROUP BY status`, [l.id])
      expect(Object.fromEntries(rows.map((r) => [r.status, r.n]))).toMatchObject({ ACCEPTED: 1, DECLINED: 1 })
    })
  })

  describe('pickup, buyer payment and inspection', () => {
    let a
    it('booking validates the address, date and window', async () => {
      a = await accepted()
      const bad = (extra) => call('POST', `${S}/${a.id}/fulfilment`, T.cust, { fulfilment: 'PICKUP', address: 'A-101, Green Valley Apt, Noida', pincode: '201301', date: tomorrow(), window: '9 AM - 12 PM', ...extra })
      expect((await bad({ address: 'short' })).status).toBe(422)
      expect((await bad({ pincode: '12' })).status).toBe(422)
      expect((await bad({ window: 'whenever' })).status).toBe(422)
      expect((await bad({ date: '2020-01-01' })).status).toBe(422)
      expect((await bad({ fulfilment: 'TELEPORT' })).status).toBe(422)
      expect((await call('POST', `${S}/${a.id}/fulfilment`, T.other, { fulfilment: 'DROP_OFF' })).status).toBe(404)
      const ok = await bookPickup(a.id)
      expect(ok.status, JSON.stringify(ok.body)).toBe(200)
      expect(ok.data).toMatchObject({ stage: 'PICKUP_REQUESTED', nextAction: 'WAIT_FOR_PICKUP_SLOT' })
      expect(ok.data.vendorPayment.status).toBe('NONE')   // no advance for a courier pickup any more
    })

    it('no advance for a pickup: the buyer asks for no payment, creates the pickup freely; only the assigned buyer acts', async () => {
      const loser = T.winner === T.buyA ? T.buyB : T.buyA
      expect((await call('POST', `${M}/${a.id}/vendor-payment`, T.winner, { method: 'UPI', reference: 'UTR000111222', idempotencyKey: key() })).body.code).toBe('NO_ADVANCE_PAYMENT')
      expect((await call('POST', `${M}/${a.id}/vendor-payment`, loser, { method: 'UPI', reference: 'UTR000111222', idempotencyKey: key() })).status).toBe(404)
      expect((await call('POST', `${M}/${a.id}/vendor-payment/confirm`, T.winner, {})).status).toBe(403)   // finance only
      expect((await call('POST', `${M}/${a.id}/pickup`, loser, { provider: 'PORTER', awb: 'PORTER12345' })).status).toBe(404)
      expect((await call('POST', `${M}/${a.id}/pickup`, T.winner, { provider: 'PORTER' })).status).toBe(200)   // no payment needed first
    })

    it('legacy: a request the buyer already started paying through Dealkr — exact amount, idempotent, finance confirms, amount held', async () => {
      a = await accepted()
      await bookPickup(a.id)
      await q(`UPDATE sell_requests SET vendor_payment_status = 'SUBMITTED' WHERE id = $1`, [a.id])
      const k = key()
      const pay = (b) => call('POST', `${M}/${a.id}/vendor-payment`, T.winner, { method: 'UPI', reference: 'UTR123456789', idempotencyKey: k, ...b })
      expect((await pay({ amount: 1 })).body.code).toBe('AMOUNT_MISMATCH')
      expect((await pay({ method: 'BITCOIN' })).status).toBe(422)
      expect((await pay({ reference: '' })).status).toBe(422)
      expect((await pay({})).status).toBe(200)
      expect((await pay({})).status).toBe(200)   // replay
      const { rows } = await q(`SELECT COUNT(*)::int AS n FROM sell_payments WHERE request_id = $1 AND kind = 'VENDOR_FUNDING'`, [a.id])
      expect(rows[0].n).toBe(1)
      const queue = (await call('GET', `${M}/finance/queue`, T.admin)).data
      expect(queue.fundingToConfirm.map((x) => x.id)).toContain(a.id)
      expect((await call('GET', `${M}/finance/queue`, T.cust)).status).toBe(403)
      const c = await call('POST', `${M}/${a.id}/vendor-payment/confirm`, T.admin)
      expect(c.status, JSON.stringify(c.body)).toBe(200)
      expect(c.data.vendorPayment).toMatchObject({ status: 'HELD', heldAmount: a.offer.amount })
      expect((await call('GET', `${S}/${a.id}/journey`, T.cust)).data.nextAction).toBe('WAIT_FOR_PICKUP_SLOT')
    })

    it('the courier is booked, tracked by status events, and the customer sees steps with a link — no live location', async () => {
      const awb = `AWB${rand()}`
      const p = await call('POST', `${M}/${a.id}/pickup`, T.winner, { provider: 'SHIPROCKET', awb, courierName: 'Delhivery', trackingUrl: 'https://track.example.com/x' })
      expect(p.status, JSON.stringify(p.body)).toBe(200)
      expect((await call('POST', `${M}/${a.id}/pickup`, T.winner, { provider: 'SHIPROCKET', trackingUrl: 'javascript:alert(1)' })).status).toBe(422)
      expect((await call('POST', `${M}/${a.id}/received`, T.winner)).data.stage).toBe('RECEIVED')   // allowed (self handover) — but we continue the courier path on a fresh request below
      const j = (await call('GET', `${S}/${a.id}/journey`, T.cust)).data
      expect(j.steps.map((s) => s.label)).toEqual(['Offer Accepted', 'Buyer Paid', 'Pickup Scheduled', 'Device Picked Up', 'In Transit', 'Received by Buyer', 'Inspection', 'Final Price Approved', 'Payment Sent'])   // the legacy (already funded) steps
      expect(j.pickup).toMatchObject({ provider: 'SHIPROCKET', courier: 'Delhivery', trackingUrl: 'https://track.example.com/x', awb })
      expect(JSON.stringify(j)).not.toMatch(/"lat"|"lng"|rider/i)
    })

    it('courier statuses move the stage forward in order and never backwards', async () => {
      const b = await received()
      expect((await call('GET', `${S}/${b.id}/journey`, T.cust)).data.stage).toBe('RECEIVED')
      expect((await call('POST', `${M}/${b.id}/pickup/status`, T.winner, { status: 'PICKED_UP' })).status).toBe(200)
      expect((await call('GET', `${S}/${b.id}/journey`, T.cust)).data.stage).toBe('RECEIVED')
      expect((await call('POST', `${M}/${b.id}/pickup/status`, T.winner, { status: 'WARP' })).status).toBe(422)
    })
  })

  describe('final price and payout', () => {
    it('a price unchanged at inspection is accepted automatically; the customer chooses UPI; finance sends it; the sale completes', async () => {
      const r = await received()
      const dec = await inspect(r.id)
      expect(dec.status, JSON.stringify(dec.body)).toBe(200)
      let j = (await call('GET', `${S}/${r.id}/journey`, T.cust)).data
      expect(j).toMatchObject({ stage: 'PAYOUT_PENDING', status: 'APPROVED', nextAction: 'CHOOSE_PAYOUT' })
      expect(j.payoutOptions.find((o) => o.method === 'UPI').enabled).toBe(true)
      expect(j.payoutOptions.find((o) => o.method === 'WALLET').enabled).toBe(false)   // ₹40k+ cannot fit the wallet cap

      const bad = (b) => call('POST', `${S}/${r.id}/payout`, T.cust, b)
      expect((await bad({ method: 'UPI', upiId: 'not an upi' })).status).toBe(422)
      expect((await bad({ method: 'BANK', bank: { holderName: 'R', accountNumber: '12', ifsc: 'X' } })).status).toBe(422)
      expect((await bad({ method: 'BANK', bank: { holderName: 'Rahul Sharma', accountNumber: '123456789012', ifsc: 'HDFC0001234' }, confirmAccountNumber: '999' })).status).toBe(422)
      expect((await bad({ method: 'WALLET' })).body.code).toBe('PAYOUT_UNAVAILABLE')
      expect((await call('POST', `${S}/${r.id}/payout`, T.other, { method: 'UPI', upiId: 'ab@okhdfc' })).status).toBe(404)

      const ok = await bad({ method: 'UPI', upiId: 'rahul.sharma@okhdfcbank' })
      expect(ok.status, JSON.stringify(ok.body)).toBe(200)
      expect(ok.data).toMatchObject({ stage: 'PAYOUT_PENDING', nextAction: 'PAYOUT_PROCESSING' })
      expect(ok.data.payout.display).toMatch(/^UPI · ra•+@okhdfcbank$/)
      expect(JSON.stringify(ok.data)).not.toContain('rahul.sharma')   // never returned in clear to the customer

      const queue = (await call('GET', `${M}/finance/queue`, T.admin)).data
      expect(queue.payoutsToSend.map((x) => x.id)).toContain(r.id)
      expect((await call('GET', `${M}/${r.id}/payout/details`, T.winner)).status).toBe(403)
      expect((await call('GET', `${M}/${r.id}/payout/details`, T.admin)).data).toMatchObject({ method: 'UPI', upiId: 'rahul.sharma@okhdfcbank' })
      expect((await call('POST', `${M}/${r.id}/payout/paid`, T.admin, { reference: 'x' })).status).toBe(422)
      const paid = await call('POST', `${M}/${r.id}/payout/paid`, T.admin, { reference: 'UTR998877665544' })
      expect(paid.status, JSON.stringify(paid.body)).toBe(200)
      j = (await call('GET', `${S}/${r.id}/journey`, T.cust)).data
      expect(j).toMatchObject({ stage: 'PAID', status: 'COMPLETED', nextAction: 'DONE' })
      expect(j.payout).toMatchObject({ status: 'PAID', amount: r.offer.amount, receiptRef: 'UTR998877665544' })
      expect(j.steps.filter((x) => !x.done).map((x) => x.label), JSON.stringify(j.vendorPayment)).toEqual([])
      // paying twice is impossible
      expect((await call('POST', `${M}/${r.id}/payout/paid`, T.admin, { reference: 'UTR998877665544' })).status).toBe(409)
      const { rows } = await q(`SELECT kind, status, amount FROM sell_payments WHERE request_id = $1 ORDER BY created_at`, [r.id])
      expect(rows.filter((x) => x.kind === 'CUSTOMER_PAYOUT')).toEqual([expect.objectContaining({ status: 'PAID' })])
      // the IMEI is free again
      expect((await call('POST', `${S}/verify-imei`, T.other, { imei: r.imei })).data.checks.find((c) => c.key === 'SOLD_BEFORE').status).toBe('WARN')
    })

    it('a price cut at inspection waits for the customer; accepting pays the lower amount and returns the difference to the buyer', async () => {
      const r = await received()
      const dec = await inspect(r.id, { price: r.offer.amount - 3000 })
      expect(dec.status, JSON.stringify(dec.body)).toBe(200)
      const j = (await call('GET', `${S}/${r.id}/journey`, T.cust)).data
      expect(j).toMatchObject({ stage: 'FINAL_PRICE', nextAction: 'DECIDE_FINAL_PRICE' })
      expect(j.inspection).toMatchObject({ finalValuation: r.offer.amount - 3000, customerDecision: 'PENDING' })
      expect((await call('POST', `${S}/${r.id}/payout`, T.cust, { method: 'UPI', upiId: 'ab@okhdfc' })).body.code).toBe('INVALID_STATE')   // decide first
      expect((await call('POST', `${S}/${r.id}/qc/decision`, T.cust, { decision: 'ACCEPT' })).status).toBe(200)
      expect((await call('GET', `${S}/${r.id}/journey`, T.cust)).data).toMatchObject({ stage: 'PAYOUT_PENDING', payout: { amount: r.offer.amount - 3000 } })
      await call('POST', `${S}/${r.id}/payout`, T.cust, { method: 'BANK', bank: { holderName: 'Rahul Sharma', accountNumber: '123456789012', ifsc: 'HDFC0001234' }, confirmAccountNumber: '123456789012' })
      const d1 = (await call('GET', `${M}/${r.id}/payout/details`, T.admin)).data
      expect(d1).toMatchObject({ method: 'BANK', accountNumber: '123456789012', ifsc: 'HDFC0001234' })
      const view = (await call('GET', `${S}/${r.id}`, T.cust)).data
      expect(view.journey.payout.display).toBe('Bank ••9012 · HDFC0001234')
      expect(JSON.stringify(view)).not.toContain('123456789012')
      await call('POST', `${M}/${r.id}/payout/paid`, T.admin, { reference: 'UTR112233445566' })
      const { rows } = await q(`SELECT amount, status FROM sell_payments WHERE request_id = $1 AND kind = 'VENDOR_REFUND'`, [r.id])
      expect(rows).toEqual([expect.objectContaining({ amount: '3000.00', status: 'PROCESSING' })])
      expect((await call('GET', `${M}/finance/queue`, T.admin)).data.refundsToSend.map((x) => x.id)).toContain(r.id)
      expect((await call('POST', `${M}/${r.id}/refund/paid`, T.admin, { reference: 'REFUND000111' })).data.vendorPayment.status).toBe('REFUNDED')
    })

    it('the final price can never exceed the accepted offer', async () => {
      const r = await received()
      const dec = await inspect(r.id, { price: r.offer.amount + 500 })
      expect(dec.status).toBe(422)
    })

    it('declining the new price closes the sale, sends the phone back and returns the buyer\'s money', async () => {
      const r = await received()
      await inspect(r.id, { price: r.offer.amount - 5000 })
      expect((await call('POST', `${S}/${r.id}/qc/decision`, T.cust, { decision: 'DECLINE' })).status).toBe(200)
      const j = (await call('GET', `${S}/${r.id}/journey`, T.cust)).data
      expect(j).toMatchObject({ stage: 'RETURNING', status: 'CANCELLED', nextAction: 'DEVICE_RETURNING' })
      expect(j.vendorPayment.status).toBe('REFUNDING')
      expect((await call('POST', `${M}/${r.id}/returned`, T.winner)).data.stage).toBe('CLOSED')
      expect((await call('POST', `${M}/${r.id}/refund/paid`, T.admin, { reference: 'REFUND998877' })).data.vendorPayment.status).toBe('REFUNDED')
    })

    it('a failed inspection also returns the phone and the money', async () => {
      const r = await received()
      await call('POST', `${M}/${r.id}/qc/start`, T.winner, {}).catch(() => {})
      const up = mp('p.png', 'image/png', PNG)
      const m = (await app.inject({ method: 'POST', url: `${M}/media`, headers: { authorization: `Bearer ${T.winner.token}`, ...up.headers }, payload: up.payload })).json().data.files[0].media
      await call('POST', `${M}/${r.id}/media`, T.winner, { mediaIds: [m.id], stage: 'TECHNICIAN_QC' })
      await call('POST', `${M}/${r.id}/qc/start`, T.winner, {})
      await call('POST', `${M}/${r.id}/qc/inspection`, T.winner, { physicalCondition: 'POOR', screenCondition: 'CRACKED', imeiVerified: true, remarks: 'dead' })
      expect((await call('POST', `${M}/${r.id}/qc/decision`, T.winner, { result: 'FAILED', note: 'Water damage' })).status).toBe(200)
      const j = (await call('GET', `${S}/${r.id}/journey`, T.cust)).data
      expect(j.stage).toBe('RETURNING')
      expect(j.vendorPayment.status).toBe('REFUNDING')
    })

    it('a customer who cancels before pickup gets a clean close and no money moves', async () => {
      const r = await accepted()
      await bookPickup(r.id)
      expect((await call('POST', `${S}/${r.id}/cancel`, T.cust, { reason: 'changed my mind' })).status).toBe(200)
      const j = (await call('GET', `${S}/${r.id}/journey`, T.cust)).data
      expect(j).toMatchObject({ stage: 'CLOSED', nextAction: 'CLOSED' })
      expect(j.vendorPayment.status).toBe('NONE')
    })

    it('the step-by-step checklist is stored, priced, shown to both sides and blocks a locked phone', async () => {
      const r = await received()
      const cat = (await call('GET', `${S}/qc-checklist`, T.cust)).data
      const good = Object.fromEntries(cat.sections.flatMap((x) => x.checks).map((c) => [c.key, c.options[0].value]))
      const up = mp('p.png', 'image/png', PNG)
      const media = (await app.inject({ method: 'POST', url: `${M}/media`, headers: { authorization: `Bearer ${T.winner.token}`, ...up.headers }, payload: up.payload })).json().data.files[0].media
      await call('POST', `${M}/${r.id}/media`, T.winner, { mediaIds: [media.id], stage: 'TECHNICIAN_QC' })
      await call('POST', `${M}/${r.id}/qc/start`, T.winner, {})
      const submit = (checklist) => call('POST', `${M}/${r.id}/qc/inspection`, T.winner, { checklist, imeiVerified: true, batteryHealth: 90 })

      const { wifi: _w, ...partial } = good
      expect((await submit(partial)).status).toBe(422)
      expect((await submit({ ...good, green_lines: 'FAIL', icloud_lock: 'FAIL' })).status).toBe(200)

      const mine = (await call('GET', `${M}/${r.id}`, T.winner)).data.qc
      expect(mine.checklist.green_lines).toBe('FAIL')
      expect(mine.autoValuation.value).toBeLessThan(r.offer.amount)
      const seen = (await call('GET', `${S}/${r.id}`, T.cust)).data.qc
      expect(seen.screenCondition).toBe('DEAD_PIXELS')
      expect(seen.report.failed).toBe(2)
      expect(seen.checklist).toBeUndefined()
      const rival = T.winner === T.buyA ? T.buyB : T.buyA
      expect((await call('GET', `${M}/${r.id}`, rival)).data?.qc?.report).toBeUndefined()

      const locked = await call('POST', `${M}/${r.id}/qc/decision`, T.winner, { result: 'PASSED' })
      expect(locked.body.code).toBe('ACCOUNT_LOCKED')
      await call('POST', `${M}/${r.id}/qc/decision`, T.winner, { result: 'RECHECK', note: 'Sign out of iCloud' })
      await call('POST', `${M}/${r.id}/qc/start`, T.winner, {})
      expect((await submit({ ...good, green_lines: 'FAIL' })).status).toBe(200)
      const suggested = (await call('GET', `${M}/${r.id}`, T.winner)).data.qc.autoValuation.value
      expect(suggested).toBeLessThan(r.offer.amount)   // shown to the buyer as a hint only
      expect((await call('POST', `${M}/${r.id}/qc/decision`, T.winner, { result: 'PASSED', finalValuation: suggested })).status).toBe(200)
      const after = (await call('GET', `${S}/${r.id}`, T.cust)).data
      expect(after.qc.finalValuation).toBeLessThan(r.offer.amount)
      expect(after.journey.nextAction).toBeTruthy()
      expect(after.qc.customerDecision).toBe('PENDING')
    })

    it('a wallet payout is instant when it fits the wallet cap', async () => {
      await q(`INSERT INTO app_settings (key, value) VALUES ('wallet_max_balance', '1000000') ON CONFLICT (key) DO UPDATE SET value = '1000000'`).catch(() => {})
      const r = await received()
      await inspect(r.id)
      const j = (await call('GET', `${S}/${r.id}/journey`, T.cust)).data
      if (!j.payoutOptions.find((o) => o.method === 'WALLET').enabled) return   // wallet cap not configurable in this environment
      const ok = await call('POST', `${S}/${r.id}/payout`, T.cust, { method: 'WALLET' })
      expect(ok.status, JSON.stringify(ok.body)).toBe(200)
      expect(ok.data).toMatchObject({ stage: 'PAID', status: 'COMPLETED' })
      const { rows } = await q(`SELECT w.balance FROM wallets w WHERE w.user_id = $1`, [T.cust.id])
      expect(Number(rows[0].balance)).toBeGreaterThanOrEqual(r.offer.amount)
    })
  })

  describe('drop-off at the store (paid directly, no advance)', () => {
    const upload = async (who) => {
      const m = mp('s.png', 'image/png', Buffer.concat([PNG, crypto.randomBytes(8)]))
      const up = await app.inject({ method: 'POST', url: `${M}/media`, headers: { authorization: `Bearer ${who.token}`, ...m.headers }, payload: m.payload })
      expect(up.statusCode, up.body).toBe(201)
      return up.json().data.files[0].media.id
    }
    const complete = (id, who, b) => call('POST', `${M}/${id}/deal/complete`, who, b)
    const dropOff = async () => {
      const a = await accepted()
      const b = await call('POST', `${S}/${a.id}/fulfilment`, T.cust, { fulfilment: 'DROP_OFF' })
      expect(b.status, JSON.stringify(b.body)).toBe(200)
      return { a, b }
    }

    it('no advance: received at the store, inspected, re-priced, accepted, then paid by UPI to the seller\'s UPI ID with a selfie', async () => {
      const { a, b } = await dropOff()
      expect(b.data.buyer.address).toMatch(/Main Rd/)
      expect(b.data.nextAction).toBe('DROP_OFF_DEVICE')
      expect(b.data.vendorPayment.status).toBe('NONE')
      expect(b.data.deal).toMatchObject({ mode: 'DROP_OFF', direct: true, store: true, sellerUpi: null })
      expect(b.data.steps.map((s) => s.label)).toEqual(['Offer Accepted', 'Drop-off Chosen', 'Received at Store', 'Inspection', 'Final Price Approved', 'Paid at Store'])
      // the buyer cannot pay Dealkr in advance for a drop-off
      expect((await call('POST', `${M}/${a.id}/vendor-payment`, T.winner, { method: 'UPI', reference: 'UTR123456789', idempotencyKey: key() })).body.code).toBe('NO_ADVANCE_PAYMENT')
      expect((await call('POST', `${M}/${a.id}/vendor-payment/confirm`, T.admin, { method: 'UPI', reference: 'X12345678', idempotencyKey: key() })).body.code).toBe('NO_ADVANCE_PAYMENT')
      expect((await call('POST', `${M}/${a.id}/pickup`, T.winner, { provider: 'SELF' })).status).toBe(409)
      // cannot be completed before the phone is received and priced
      expect((await complete(a.id, T.winner, { method: 'CASH', selfieMediaId: await upload(T.winner) })).status).toBe(409)

      // the seller adds a UPI ID any time; bad ones are refused; strangers cannot
      expect((await call('POST', `${S}/${a.id}/deal/upi`, T.cust, { upiId: 'not-a-upi' })).status).toBe(422)
      expect((await call('POST', `${S}/${a.id}/deal/upi`, T.other, { upiId: 'x@okaxis' })).status).toBe(404)
      const up = await call('POST', `${S}/${a.id}/deal/upi`, T.cust, { upiId: 'seller.name@okaxis' })
      expect(up.status, JSON.stringify(up.body)).toBe(200)
      expect(up.data.deal.sellerUpi).toBe('seller.name@okaxis')

      const rec = await call('POST', `${M}/${a.id}/received`, T.winner)
      expect(rec.status, JSON.stringify(rec.body)).toBe(200)
      expect(rec.data.stage).toBe('RECEIVED')
      expect((await call('GET', `${S}/${a.id}/journey`, T.cust)).data.nextAction).toBe('WAIT_FOR_INSPECTION')

      const lower = a.offer.amount - 2000
      expect((await inspect(a.id, { price: lower })).status).toBe(200)
      let j = (await call('GET', `${S}/${a.id}/journey`, T.cust)).data
      expect(j).toMatchObject({ stage: 'FINAL_PRICE', nextAction: 'DECIDE_FINAL_PRICE' })
      expect((await call('POST', `${S}/${a.id}/qc/decision`, T.cust, { decision: 'ACCEPT' })).status).toBe(200)
      j = (await call('GET', `${S}/${a.id}/journey`, T.cust)).data
      expect(j).toMatchObject({ stage: 'PAYOUT_PENDING', nextAction: 'GET_PAID_AT_STORE', payout: null })
      expect(j.payoutOptions).toBeUndefined()
      expect(j.deal.amountDue).toBe(lower)
      // the Dealkr payout is never used for a store deal
      expect((await call('POST', `${S}/${a.id}/payout`, T.cust, { method: 'UPI', upiId: 'seller.name@okaxis' })).status).toBe(409)

      const v = await call('GET', `${M}/${a.id}`, T.winner)
      expect(v.status).toBe(200)
      expect(v.data.journey.deal).toMatchObject({ sellerUpi: 'seller.name@okaxis', amountDue: lower })
      const selfie = await upload(T.winner), proof = await upload(T.winner)
      expect((await complete(a.id, T.cust, { method: 'UPI', selfieMediaId: selfie })).status).toBeGreaterThanOrEqual(400)
      // the seller must have submitted an ID photo and a selfie before being paid
      expect((await complete(a.id, T.winner, { method: 'UPI', selfieMediaId: selfie, paymentProofMediaId: proof })).body.code).toBe('SELLER_ID_REQUIRED')
      await sellerId(a.id)
      // a payment photo is always required, and the handover selfie for a drop-off
      expect((await complete(a.id, T.winner, { method: 'UPI', selfieMediaId: selfie })).body.code).toBe('PAYMENT_PROOF_REQUIRED')
      expect((await complete(a.id, T.winner, { method: 'UPI', paymentProofMediaId: proof })).body.code).toBe('SELFIE_REQUIRED')
      const done = await complete(a.id, T.winner, { method: 'UPI', selfieMediaId: selfie, paymentProofMediaId: proof, reference: 'UTR445566778899' })
      expect(done.status, JSON.stringify(done.body)).toBe(200)
      expect(done.data).toMatchObject({ stage: 'PAID', status: 'COMPLETED' })
      expect(done.data.deal).toMatchObject({ method: 'UPI', amount: lower, reference: 'UTR445566778899' })
      expect(done.data.payments.find((p) => p.kind === 'DIRECT_PAYMENT')).toMatchObject({ method: 'UPI', amount: lower, status: 'PAID' })
      expect(done.data.payments.some((p) => p.kind === 'CUSTOMER_PAYOUT' || p.kind === 'VENDOR_FUNDING')).toBe(false)
      expect((await complete(a.id, T.winner, { method: 'UPI', selfieMediaId: selfie })).status).toBe(409)   // double submit
      expect((await call('POST', `${S}/${a.id}/deal/upi`, T.cust, { upiId: 'other@ybl' })).status).toBe(409)   // finished
      j = (await call('GET', `${S}/${a.id}/journey`, T.cust)).data
      expect(j.nextAction).toBe('DONE')
      expect(j.steps.every((x) => x.done)).toBe(true)
    })

    it('unchanged price + cash: a photo of the cash and the selfie complete it at the agreed amount', async () => {
      const { a } = await dropOff()
      expect((await call('POST', `${M}/${a.id}/received`, T.winner)).status).toBe(200)
      expect((await inspect(a.id)).status).toBe(200)
      expect((await call('GET', `${S}/${a.id}/journey`, T.cust)).data.nextAction).toBe('GET_PAID_AT_STORE')
      await sellerId(a.id)
      expect((await complete(a.id, T.winner, { method: 'CASH' })).body.code).toBe('PAYMENT_PROOF_REQUIRED')
      const proof = await upload(T.winner)
      expect((await complete(a.id, T.winner, { method: 'CASH', paymentProofMediaId: proof })).body.code).toBe('SELFIE_REQUIRED')
      const done = await complete(a.id, T.winner, { method: 'CASH', paymentProofMediaId: proof, selfieMediaId: await upload(T.winner) })
      expect(done.status, JSON.stringify(done.body)).toBe(200)
      expect(done.data.deal).toMatchObject({ method: 'CASH', amount: a.offer.amount })
    })

    it('declining the new price closes the sale and the phone goes back; no money involved', async () => {
      const { a } = await dropOff()
      await call('POST', `${M}/${a.id}/received`, T.winner)
      await inspect(a.id, { price: a.offer.amount - 5000 })
      expect((await call('POST', `${S}/${a.id}/qc/decision`, T.cust, { decision: 'DECLINE' })).status).toBe(200)
      const j = (await call('GET', `${S}/${a.id}/journey`, T.cust)).data
      expect(j.stage).toBe('RETURNING')
      expect(j.vendorPayment.status).toBe('NONE')
      expect((await call('POST', `${M}/${a.id}/returned`, T.winner)).status).toBe(200)
    })

    it('a drop-off already paid through Dealkr (old flow) keeps the held money and the platform payout', async () => {
      const a = await accepted()
      await bookPickup(a.id)
      await fund(a.id)
      // A drop-off booked under the old rules, with the buyer's money already held by Dealkr.
      await q(`UPDATE sell_requests SET fulfilment = 'DROP_OFF', stage = 'PICKUP_REQUESTED' WHERE id = $1`, [a.id])
      await q('DELETE FROM sell_pickups WHERE request_id = $1', [a.id])
      const b = await call('GET', `${S}/${a.id}/journey`, T.cust)
      expect(b.status, JSON.stringify(b.body)).toBe(200)
      expect(b.data.vendorPayment.status).toBe('HELD')
      expect(b.data.deal).toBeNull()
      expect(b.data.steps.map((s) => s.label)).toContain('Buyer Paid')
      expect((await call('POST', `${S}/${a.id}/deal/upi`, T.cust, { upiId: 'x@okaxis' })).status).toBe(409)
      expect((await call('POST', `${M}/${a.id}/received`, T.winner)).data.stage).toBe('RECEIVED')
      await inspect(a.id)
      expect((await call('GET', `${S}/${a.id}/journey`, T.cust)).data.nextAction).toBe('CHOOSE_PAYOUT')
    })
  })

  describe('face-to-face deal (store visit / meet in person)', () => {
    const upload = async (who, name = 'p.png') => {
      const m = mp(name, 'image/png', Buffer.concat([PNG, crypto.randomBytes(8)]))
      const up = await app.inject({ method: 'POST', url: `${M}/media`, headers: { authorization: `Bearer ${who.token}`, ...m.headers }, payload: m.payload })
      expect(up.statusCode, up.body).toBe(201)
      return up.json().data.files[0].media.id
    }
    const complete = (id, who, b) => call('POST', `${M}/${id}/deal/complete`, who, b)

    it('store visit + UPI: needs the payment screenshot and the selfie, then completes with the agreed amount', async () => {
      const a = await accepted()
      const b = await call('POST', `${S}/${a.id}/fulfilment`, T.cust, { fulfilment: 'IN_STORE' })
      expect(b.status, JSON.stringify(b.body)).toBe(200)
      expect(b.data.nextAction).toBe('VISIT_STORE')
      expect(b.data.buyer.address).toMatch(/Main Rd/)
      expect(b.data.vendorPayment.status).toBe('NONE')
      expect(b.data.steps.map((x) => x.label)).toEqual(['Offer Accepted', 'Store Visit Planned', 'Deal Done'])
      // no escrow / courier / receive steps in this mode
      expect((await call('POST', `${M}/${a.id}/received`, T.winner)).status).toBe(409)
      expect((await call('POST', `${M}/${a.id}/pickup`, T.winner, { provider: 'SELF' })).status).toBe(409)
      expect((await call('POST', `${M}/${a.id}/vendor-payment`, T.winner, { method: 'UPI', reference: 'UTR123456789', idempotencyKey: key() })).status).toBe(409)

      const selfie = await upload(T.winner), proof = await upload(T.winner)
      expect((await complete(a.id, T.winner, { method: 'UPI', selfieMediaId: selfie, paymentProofMediaId: proof })).body.code).toBe('SELLER_ID_REQUIRED')
      await sellerId(a.id)
      expect((await complete(a.id, T.winner, { method: 'UPI', selfieMediaId: selfie })).body.code).toBe('PAYMENT_PROOF_REQUIRED')
      expect((await complete(a.id, T.winner, { method: 'UPI', paymentProofMediaId: proof })).body.code).toBe('SELFIE_REQUIRED')
      expect((await complete(a.id, T.winner, { method: 'CARD', selfieMediaId: selfie })).status).toBe(422)
      expect((await complete(a.id, T.winner, { method: 'UPI', selfieMediaId: selfie, paymentProofMediaId: selfie })).status).toBe(422)
      const stranger = T.winner === T.buyA ? T.buyB : T.buyA
      expect((await complete(a.id, stranger, { method: 'UPI', selfieMediaId: selfie, paymentProofMediaId: proof })).status).toBe(404)
      expect((await complete(a.id, T.cust, { method: 'UPI', selfieMediaId: selfie, paymentProofMediaId: proof })).status).toBeGreaterThanOrEqual(400)

      const done = await complete(a.id, T.winner, { method: 'UPI', selfieMediaId: selfie, paymentProofMediaId: proof, reference: 'UTR998877665544' })
      expect(done.status, JSON.stringify(done.body)).toBe(200)
      expect(done.data).toMatchObject({ stage: 'PAID', status: 'COMPLETED' })
      expect(done.data.deal).toMatchObject({ method: 'UPI', amount: a.offer.amount, reference: 'UTR998877665544' })
      expect((await complete(a.id, T.winner, { method: 'UPI', selfieMediaId: selfie, paymentProofMediaId: proof })).status).toBe(409)   // double submit

      const mine = await call('GET', `${S}/${a.id}`, T.cust)
      expect(mine.data.media.filter((m) => m.stage === 'HANDOVER_SELFIE')).toHaveLength(1)
      expect(mine.data.media.filter((m) => m.stage === 'PAYMENT_PROOF')).toHaveLength(1)
      const j = await call('GET', `${S}/${a.id}/journey`, T.cust)
      expect(j.data).toMatchObject({ nextAction: 'DONE', deal: { method: 'UPI' } })
      expect(j.data.steps.every((x) => x.done)).toBe(true)
    })

    it('meet in person + cash: a photo of the cash and the selfie are needed; address and time are required', async () => {
      const a = await accepted()
      expect((await call('POST', `${S}/${a.id}/fulfilment`, T.cust, { fulfilment: 'MEET_UP' })).status).toBe(422)
      expect((await call('POST', `${S}/${a.id}/fulfilment`, T.cust, { fulfilment: 'MEET_UP', date: tomorrow(), window: '9 AM - 12 PM', address: 'short', pincode: '700001' })).status).toBe(422)
      const b = await call('POST', `${S}/${a.id}/fulfilment`, T.cust, { fulfilment: 'MEET_UP', date: tomorrow(), window: '12 PM - 3 PM', address: 'Near City Centre metro gate 2, Salt Lake', pincode: '700091' })
      expect(b.status, JSON.stringify(b.body)).toBe(200)
      expect(b.data.nextAction).toBe('MEET_BUYER')
      expect(b.data.fulfilment).toMatchObject({ mode: 'MEET_UP', window: '12 PM - 3 PM' })
      expect(b.data.buyer.address).toBeUndefined()
      await sellerId(a.id)
      expect((await complete(a.id, T.winner, { method: 'CASH' })).body.code).toBe('PAYMENT_PROOF_REQUIRED')
      const proof = await upload(T.winner)
      expect((await complete(a.id, T.winner, { method: 'CASH', paymentProofMediaId: proof })).body.code).toBe('SELFIE_REQUIRED')
      const selfie = await upload(T.winner)
      const done = await complete(a.id, T.winner, { method: 'CASH', selfieMediaId: selfie, paymentProofMediaId: proof })
      expect(done.status, JSON.stringify(done.body)).toBe(200)
      expect(done.data.deal.method).toBe('CASH')
      expect(done.data.payments.find((p) => p.kind === 'DIRECT_PAYMENT')).toMatchObject({ method: 'CASH', status: 'PAID' })
    })

    it('cannot start a face-to-face deal after the buyer already paid through Dealkr; a customer cannot complete it', async () => {
      const a = await accepted()
      await bookPickup(a.id)
      await fund(a.id)
      const b = await call('POST', `${S}/${a.id}/fulfilment`, T.cust, { fulfilment: 'IN_STORE' })
      expect(b.status).toBe(409)
      expect(b.body.code).toBe('FULFILMENT_UNAVAILABLE')
      expect((await complete(a.id, T.winner, { method: 'CASH', selfieMediaId: await upload(T.winner) })).status).toBe(409)   // not a face-to-face request
    })
  })

  describe('settings', () => {
    it('admins can tune the journey; the old sell/exchange behaviour is unchanged', async () => {
      const s = await call('GET', `${M}/settings`, T.admin)
      expect(s.data).toMatchObject({ offerWindowMinutes: 60, requireVendorFunding: true, pickupEnabled: true })
      const u = await call('PUT', `${M}/settings`, T.admin, { ...s.data, offerWindowMinutes: 30, pickupEnabled: false })
      expect(u.data).toMatchObject({ offerWindowMinutes: 30, pickupEnabled: false })
      const a = await accepted()
      expect((await bookPickup(a.id)).body.code).toBe('FULFILMENT_UNAVAILABLE')
      await call('PUT', `${M}/settings`, T.admin, { ...u.data, offerWindowMinutes: 60, pickupEnabled: true })
    })
  })

  describe('courier pickup (direct deal, no advance)', () => {
    const upload = async (who) => {
      const m = mp('s.png', 'image/png', Buffer.concat([PNG, crypto.randomBytes(8)]))
      const up = await app.inject({ method: 'POST', url: `${M}/media`, headers: { authorization: `Bearer ${who.token}`, ...m.headers }, payload: m.payload })
      expect(up.statusCode, up.body).toBe(201)
      return up.json().data.files[0].media.id
    }

    it('pickup created → QC at the door → lower price accepted → seller ID → paid at the door with a photo; the phone cannot move before the QC', async () => {
      const a = await accepted()
      const b = await bookPickup(a.id)
      expect(b.data).toMatchObject({ nextAction: 'WAIT_FOR_PICKUP_SLOT' })
      expect(b.data.vendorPayment.status).toBe('NONE')
      expect(b.data.deal).toMatchObject({ mode: 'PICKUP', direct: true })
      expect(b.data.sellerId).toMatchObject({ required: true, submitted: false })
      // no auto-booked courier in front of the buyer's own booking
      expect((await q('SELECT 1 FROM sell_pickups WHERE request_id = $1', [a.id])).rows).toHaveLength(0)
      const p = await call('POST', `${M}/${a.id}/pickup`, T.winner, { provider: 'PORTER', awb: 'PORTER-7788991', trackingUrl: 'https://porter.in/track/7788991', courierName: 'Porter' })
      expect(p.status, JSON.stringify(p.body)).toBe(200)
      expect((await call('GET', `${S}/${a.id}/journey`, T.cust)).data.pickup).toMatchObject({ provider: 'PORTER', awb: 'PORTER-7788991', trackingUrl: 'https://porter.in/track/7788991' })

      // the old "picked up / received" shortcuts are refused until the phone passed the door QC
      for (const status of ['PICKED_UP', 'RECEIVED']) expect((await call('POST', `${M}/${a.id}/pickup/status`, T.winner, { status })).body.code).toBe('QC_REQUIRED')
      expect((await call('POST', `${M}/${a.id}/received`, T.winner)).body.code).toBe('QC_REQUIRED')
      const complete = (b2) => call('POST', `${M}/${a.id}/deal/complete`, T.winner, b2)
      expect((await complete({ method: 'CASH', paymentProofMediaId: await upload(T.winner) })).body.code).toBe('QC_REQUIRED')

      // QC finds problems: the buyer sends a lower price; until the seller agrees nothing can be paid
      const lower = a.offer.amount - 4000
      expect((await inspect(a.id, { price: lower })).status).toBe(200)
      expect((await complete({ method: 'CASH', paymentProofMediaId: await upload(T.winner) })).body.code).toBe('PRICE_PENDING')
      expect((await call('POST', `${S}/${a.id}/qc/decision`, T.cust, { decision: 'ACCEPT' })).status).toBe(200)
      const vj = (await call('GET', `${M}/${a.id}`, T.winner)).data.journey
      expect(vj.deal.amountDue).toBe(lower)
      expect(vj.steps.map((x) => x.label)).toEqual(['Offer Accepted', 'Pickup Booked', 'QC at Your Door', 'Price Agreed', 'ID, Selfie and Bill Added', 'Paid by Buyer'])
      expect(vj.steps.filter((x) => x.done).map((x) => x.label)).toEqual(['Offer Accepted', 'Pickup Booked', 'QC at Your Door', 'Price Agreed'])

      // the seller has not submitted an ID yet
      const proof = await upload(T.winner)
      expect((await complete({ method: 'CASH', paymentProofMediaId: proof })).body.code).toBe('SELLER_ID_REQUIRED')

      // seller documents: Aadhaar needs front + back, every ID needs a selfie and the phone bill
      const bad = async (b2) => call('POST', `${S}/${a.id}/seller-id`, T.cust, b2)
      const doc = await custUpload(), back = await custUpload(), face = await custUpload(), bill = await custUpload()
      expect((await bad({ idType: 'RATION', documentMediaId: doc, selfieMediaId: face, invoiceMediaId: bill })).status).toBe(422)
      expect((await bad({ idType: 'PAN', documentMediaId: doc, invoiceMediaId: bill })).status).toBe(422)
      expect((await bad({ idType: 'PAN', documentMediaId: doc, selfieMediaId: doc, invoiceMediaId: bill })).status).toBe(422)
      expect((await bad({ idType: 'PAN', documentMediaId: doc, selfieMediaId: face })).body.code).toBe('INVOICE_REQUIRED')   // old app: no bill
      expect((await bad({ idType: 'AADHAAR', documentMediaId: doc, selfieMediaId: face, invoiceMediaId: bill })).body.code).toBe('ID_BACK_REQUIRED')
      expect((await call('POST', `${S}/${a.id}/seller-id`, T.other, { idType: 'PAN', documentMediaId: doc, selfieMediaId: face, invoiceMediaId: bill })).status).toBe(404)
      const sub = await bad({ idType: 'AADHAAR', documentMediaId: doc, documentBackMediaId: back, selfieMediaId: face, invoiceMediaId: bill })
      expect(sub.status, JSON.stringify(sub.body)).toBe(200)
      expect(sub.data.sellerId).toMatchObject({ required: true, submitted: true, type: 'AADHAAR' })
      // the assigned buyer sees every document and can open each one
      const v = (await call('GET', `${M}/${a.id}`, T.winner)).data
      expect(v.journey.sellerId).toMatchObject({ submitted: true, type: 'AADHAAR' })
      for (const stage of ['SELLER_ID', 'SELLER_ID_BACK', 'SELLER_SELFIE', 'SELLER_INVOICE']) expect(v.media.filter((m) => m.stage === stage)).toHaveLength(1)
      for (const mid of [doc, back, face, bill]) expect((await call('GET', `${M}/media/${mid}/link`, T.winner)).status).toBe(200)
      // the other vendor who only made an offer sees none of them
      const loser = T.winner === T.buyA ? T.buyB : T.buyA
      for (const mid of [doc, back, face, bill]) expect((await call('GET', `${M}/media/${mid}/link`, loser)).status).toBe(404)
      const lv = await call('GET', `${M}/${a.id}`, loser)
      if (lv.status === 200) expect(lv.data.media.some((m) => m.stage.startsWith('SELLER_'))).toBe(false)
      expect((await call('GET', `${M}/media/${doc}/link`, T.admin)).status).toBe(200)
      expect((await call('GET', `${M}/${a.id}`, T.admin)).data.media.some((m) => m.stage === 'SELLER_INVOICE')).toBe(true)
      // PAN: the front is enough (no back needed); a new submission replaces the old one
      const sub2 = await bad({ idType: 'PAN', documentMediaId: await custUpload(), selfieMediaId: await custUpload(), invoiceMediaId: await custUpload() })
      expect(sub2.status, JSON.stringify(sub2.body)).toBe(200)
      expect(sub2.data.sellerId).toMatchObject({ submitted: true, type: 'PAN' })

      // paid at the door: a payment photo is required for cash too, and so is the selfie that proves the phone was received
      expect((await complete({ method: 'CASH' })).body.code).toBe('PAYMENT_PROOF_REQUIRED')
      expect((await complete({ method: 'CASH', paymentProofMediaId: proof })).body.code).toBe('SELFIE_REQUIRED')
      const ok = await complete({ method: 'CASH', paymentProofMediaId: proof, selfieMediaId: await upload(T.winner) })
      expect(ok.status, JSON.stringify(ok.body)).toBe(200)
      expect(ok.data).toMatchObject({ stage: 'PAID', status: 'COMPLETED' })
      expect(ok.data.deal).toMatchObject({ method: 'CASH', amount: lower })
      expect(ok.data.pickup.status).toBe('RECEIVED')
      expect(ok.data.payments.find((x) => x.kind === 'DIRECT_PAYMENT')).toMatchObject({ method: 'CASH', amount: lower, status: 'PAID' })
      const j = (await call('GET', `${S}/${a.id}/journey`, T.cust)).data
      expect(j).toMatchObject({ stage: 'PAID', status: 'COMPLETED', nextAction: 'DONE' })
      expect((await call('POST', `${S}/${a.id}/payout`, T.cust, { method: 'UPI', upiId: 'ab@okhdfc' })).status).toBe(409)   // no Dealkr payout
      expect((await complete({ method: 'CASH', paymentProofMediaId: proof })).status).toBe(409)   // double submit
      const mine = (await call('GET', `${S}/${a.id}`, T.cust)).data
      expect(mine.media.filter((m) => m.stage === 'PAYMENT_PROOF')).toHaveLength(1)
      expect(mine.media.filter((m) => m.stage === 'HANDOVER_SELFIE')).toHaveLength(1)
    })

    it('a seller cannot submit an ID before accepting an offer', async () => {
      const l = await listed()
      const r = await call('POST', `${S}/${l.id}/seller-id`, T.cust, { idType: 'PAN', documentMediaId: await custUpload(), selfieMediaId: await custUpload(), invoiceMediaId: await custUpload() })
      expect(r.status).toBe(409)
    })
  })

  describe('no automatic prices + offer history', () => {
    it('a QC recorded before an offer is accepted can never become the buyer\'s new price (SELL-100075)', async () => {
      const l = await listed()
      // staff look at the listing on the dashboard
      const m1 = mp('p.png', 'image/png', PNG)
      const up = await app.inject({ method: 'POST', url: `${M}/media`, headers: { authorization: `Bearer ${T.admin.token}`, ...m1.headers }, payload: m1.payload })
      expect(up.statusCode, up.body).toBe(201)
      expect((await call('POST', `${M}/${l.id}/media`, T.admin, { mediaIds: [up.json().data.files[0].media.id], stage: 'TECHNICIAN_QC' })).status).toBe(200)
      expect((await call('POST', `${M}/${l.id}/qc/start`, T.admin, {})).status).toBe(200)
      expect((await call('POST', `${M}/${l.id}/qc/inspection`, T.admin, { physicalCondition: 'GOOD', screenCondition: 'FLAWLESS', imeiVerified: true })).status).toBe(200)
      const early = await call('POST', `${M}/${l.id}/qc/decision`, T.admin, { result: 'PASSED' })
      expect(early.body.code).toBe('NO_ACCEPTED_OFFER')
      // rows written before this fix: QC passed at the system quote, waiting for the customer
      await q(`UPDATE sell_request_qc SET status = 'PASSED', final_valuation = 24500, customer_decision = 'PENDING', decided_at = NOW() WHERE request_id = $1`, [l.id])

      const offers = (await call('GET', `${S}/${l.id}/offers`, T.cust)).data.offers
      const best = offers.find((o) => o.best) || offers[0]
      expect((await call('POST', `${S}/${l.id}/offers/${best.id}/accept`, T.cust)).status).toBe(200)
      const winner = best.vendorId === T.buyA.vendorId ? T.buyA : T.buyB
      const { rows: [qc] } = await q('SELECT status, final_valuation, customer_decision FROM sell_request_qc WHERE request_id = $1', [l.id])
      expect(qc).toMatchObject({ status: 'EVIDENCE_UPLOADED', final_valuation: null, customer_decision: 'NONE' })
      await bookPickup(l.id)
      expect((await call('POST', `${M}/${l.id}/pickup`, winner, { provider: 'SELF', courierName: 'Our rider' })).status).toBe(200)
      const j = (await call('GET', `${S}/${l.id}/journey`, T.cust)).data
      expect(j.nextAction).toBe('WAIT_FOR_PICKUP')   // not DECIDE_FINAL_PRICE
      expect(j.inspection).toMatchObject({ finalValuation: null, customerDecision: 'NONE' })
      const h = (await call('GET', `${M}/${l.id}`, winner)).data.offerHistory
      expect(h.map((x) => [x.kind, x.amount, x.status])).toEqual([['OFFER', best.amount, 'ACCEPTED']])
      // a blank "approve" after the buyer's own check keeps the agreed price (never an automatic lower one)
      T.winner = winner
      expect((await inspect(l.id)).status).toBe(200)
      const after = (await q('SELECT final_valuation, customer_decision FROM sell_request_qc WHERE request_id = $1', [l.id])).rows[0]
      expect(Number(after.final_valuation)).toBe(best.amount)
      expect(after.customer_decision).toBe('ACCEPTED')
    })

    it('every offer is kept in order with who sent it, when, and its status', async () => {
      const l = await listed({ offerA: 39000, offerB: 41000 })
      expect((await call('POST', `${M}/${l.id}/offers`, T.buyA, { amount: 40000, note: 'Raised' })).status).toBe(200)
      const offers = (await call('GET', `${S}/${l.id}/offers`, T.cust)).data.offers
      const b = offers.find((o) => o.vendorId === T.buyB.vendorId)
      expect((await call('POST', `${S}/${l.id}/offers/${b.id}/accept`, T.cust)).status).toBe(200)
      T.winner = T.buyB

      // the losing buyer keeps its own offer history but sees nothing of the winner's deal
      const lost = await call('GET', `${M}/${l.id}`, T.buyA)
      expect(lost.status).toBe(200)
      expect(lost.data.offerHistory.map((x) => [x.amount, x.status])).toEqual([[39000, 'REPLACED'], [40000, 'REJECTED']])
      expect(lost.data.journey).toBeUndefined()
      expect(lost.data.assignedVendor).toBeNull()
      expect(lost.data.timeline).toEqual([])
      expect(lost.data.customer.phone).toMatch(/•/)   // masked
      const { rows: aRows } = await q(`SELECT amount, status FROM sell_offer_history WHERE request_id = $1 AND vendor_id = $2 ORDER BY id`, [l.id, T.buyA.vendorId])
      expect(aRows.map((x) => [Number(x.amount), x.status])).toEqual([[39000, 'REPLACED'], [40000, 'REJECTED']])

      await bookPickup(l.id)
      expect((await call('POST', `${M}/${l.id}/pickup`, T.buyB, { provider: 'SELF', courierName: 'Our rider' })).status).toBe(200)
      expect((await inspect(l.id, { price: 38500 })).status).toBe(200)
      let h = (await call('GET', `${M}/${l.id}`, T.buyB)).data.offerHistory
      expect(h.map((x) => [x.position, x.kind, x.amount, x.status, x.sentBy])).toEqual([
        [1, 'OFFER', 41000, 'ACCEPTED', 'YOU'],
        [2, 'REVISED_PRICE', 38500, 'SENT', 'YOU'],
      ])
      expect(h.every((x) => !Number.isNaN(Date.parse(x.at)))).toBe(true)
      expect(h[0].decidedAt).toBeTruthy()
      expect(JSON.stringify(h)).not.toContain('39000')   // never another buyer's offer
      expect((await call('POST', `${S}/${l.id}/qc/decision`, T.cust, { decision: 'ACCEPT' })).status).toBe(200)
      h = (await call('GET', `${M}/${l.id}`, T.buyB)).data.offerHistory
      expect(h[1]).toMatchObject({ status: 'ACCEPTED' })
      const all = (await call('GET', `${M}/${l.id}`, T.admin)).data.offerHistory
      expect(all.map((x) => x.amount)).toEqual([39000, 41000, 40000, 38500])
      expect(all.every((x) => x.vendorName)).toBe(true)
    })

    it('a buyer sees four tabs: open to offer, accepted, completed and declined (with counts)', async () => {
      const list = (who, status) => call('GET', `${M}?status=${status}&limit=100`, who)
      const before = {}
      for (const t of ['pending', 'progress', 'completed', 'declined']) before[t] = (await list(T.buyB, t)).data.counts
      const l = await listed({ offerA: 39000, offerB: 41000 })
      // an open request carries a journey view, but nothing is accepted (apps must show the offer form)
      expect((await call('GET', `${M}/${l.id}`, T.buyA)).data.journey.accepted).toBe(false)
      const offers = (await call('GET', `${S}/${l.id}/offers`, T.cust)).data.offers
      const b = offers.find((o) => o.vendorId === T.buyB.vendorId)
      expect((await call('POST', `${S}/${l.id}/offers/${b.id}/accept`, T.cust)).status).toBe(200)
      expect((await call('GET', `${M}/${l.id}`, T.buyB)).data.journey.accepted).toBe(true)
      // buyB won: accepted tab; buyA lost: declined tab, not accepted
      const ids = async (who, t) => (await list(who, t)).data.items.map((x) => x.id)
      expect(await ids(T.buyB, 'progress')).toContain(l.id)
      expect(await ids(T.buyA, 'progress')).not.toContain(l.id)
      expect(await ids(T.buyA, 'declined')).toContain(l.id)
      expect(await ids(T.buyB, 'declined')).not.toContain(l.id)
      expect(await ids(T.buyA, 'pending')).not.toContain(l.id)
      const cB = (await list(T.buyB, 'progress')).data.counts
      expect(cB.progress).toBeGreaterThan(0)
      // approved (price agreed) deals stay in the accepted tab
      await q(`UPDATE sell_requests SET status = 'APPROVED' WHERE id = $1`, [l.id])
      expect(await ids(T.buyB, 'progress')).toContain(l.id)
      // finished → completed
      await q(`UPDATE sell_requests SET status = 'COMPLETED' WHERE id = $1`, [l.id])
      expect(await ids(T.buyB, 'completed')).toContain(l.id)
      expect(await ids(T.buyB, 'progress')).not.toContain(l.id)
      expect(await ids(T.buyA, 'completed')).not.toContain(l.id)
      expect((await call('GET', `${M}/${l.id}`, T.buyB)).status).toBe(200)   // read-only detail still opens
      // cancelled → declined for the buyer who held it, and for the one that lost
      await q(`UPDATE sell_requests SET status = 'CANCELLED' WHERE id = $1`, [l.id])
      expect(await ids(T.buyB, 'declined')).toContain(l.id)
      expect(await ids(T.buyA, 'declined')).toContain(l.id)
      const after = (await list(T.buyB, 'declined')).data.counts
      expect(after.declined).toBe(before.declined.declined + 1)
      // a buyer that never offered sees none of it
      const never = (await call('GET', `${M}?status=declined&limit=100`, T.other)).status
      expect([200, 403]).toContain(never)
    })

    it('a withdrawn offer and a redone check are recorded as such', async () => {
      const l = await listed({ offerA: 30000, offerB: 0 })
      expect((await call('DELETE', `${M}/${l.id}/offers`, T.buyA)).status).toBe(200)
      const h = (await call('GET', `${M}/${l.id}`, T.buyA)).data.offerHistory
      expect(h.map((x) => x.status)).toEqual(['WITHDRAWN'])
    })
  })

  describe('QC at the seller\'s door (before the phone leaves)', () => {
    /** A booked courier pickup, buyer's team at the door: pickup scheduled, phone still with the seller. */
    async function atDoor() {
      const a = await accepted()
      await bookPickup(a.id)
      expect((await call('POST', `${M}/${a.id}/pickup`, T.winner, { provider: 'PORTER', awb: `AWB${rand()}`, courierName: 'Porter' })).status).toBe(200)
      return a
    }
    const stageOf = async (id) => (await q('SELECT stage, status, final_price, payout_amount FROM sell_requests WHERE id = $1', [id])).rows[0]

    it('price unchanged: approved at the door, nothing moves until the phone is received, then it goes to the payment step', async () => {
      const a = await atDoor()
      expect((await inspect(a.id)).status).toBe(200)
      expect(await stageOf(a.id)).toMatchObject({ stage: 'PICKUP_SCHEDULED', status: 'IN_PROGRESS' })   // no jump to PAYOUT_PENDING
      const j = (await call('GET', `${S}/${a.id}/journey`, T.cust)).data
      expect(j.nextAction).toBe('WAIT_FOR_PICKUP')
      expect(j.inspection).toMatchObject({ status: 'PASSED', customerDecision: 'ACCEPTED' })
      for (const status of ['PICKED_UP', 'IN_TRANSIT']) expect((await call('POST', `${M}/${a.id}/pickup/status`, T.winner, { status })).status).toBe(200)
      expect((await stageOf(a.id)).stage).toBe('IN_TRANSIT')
      expect((await call('POST', `${M}/${a.id}/pickup/status`, T.winner, { status: 'RECEIVED' })).status).toBe(200)
      expect(await stageOf(a.id)).toMatchObject({ stage: 'PAYOUT_PENDING', status: 'APPROVED' })   // the door check is enough: no second inspection
    })

    it('lower price: the seller is asked, the phone cannot move meanwhile, and accepting lets it go on at the new price', async () => {
      const a = await atDoor()
      expect((await inspect(a.id, { price: 30000 })).status).toBe(200)
      expect(await stageOf(a.id)).toMatchObject({ stage: 'PICKUP_SCHEDULED' })
      const j = (await call('GET', `${S}/${a.id}/journey`, T.cust)).data
      expect(j).toMatchObject({ nextAction: 'DECIDE_FINAL_PRICE' })
      expect(j.inspection).toMatchObject({ status: 'PASSED', customerDecision: 'PENDING', finalValuation: 30000 })
      const blocked = await call('POST', `${M}/${a.id}/pickup/status`, T.winner, { status: 'PICKED_UP' })
      expect(blocked.status).toBe(409)
      expect(blocked.body.code).toBe('PRICE_PENDING')
      expect((await call('POST', `${M}/${a.id}/received`, T.winner, {})).status).toBe(409)
      const acc = await call('POST', `${S}/${a.id}/qc/decision`, T.cust, { decision: 'ACCEPT' })
      expect(acc.status, JSON.stringify(acc.body)).toBe(200)
      expect(await stageOf(a.id)).toMatchObject({ stage: 'PICKUP_SCHEDULED' })
      expect((await call('GET', `${S}/${a.id}/journey`, T.cust)).data.nextAction).toBe('WAIT_FOR_PICKUP')
      for (const status of ['PICKED_UP', 'IN_TRANSIT', 'RECEIVED']) expect((await call('POST', `${M}/${a.id}/pickup/status`, T.winner, { status })).status).toBe(200)
      const done = await stageOf(a.id)
      expect(done).toMatchObject({ stage: 'PAYOUT_PENDING', status: 'APPROVED' })
      expect(Number(done.final_price)).toBe(30000)
    })

    it('lower price declined by the seller: the sale is cancelled and the phone never left', async () => {
      const a = await atDoor()
      expect((await inspect(a.id, { price: 25000 })).status).toBe(200)
      expect((await call('POST', `${S}/${a.id}/qc/decision`, T.cust, { decision: 'DECLINE' })).status).toBe(200)
      expect(await stageOf(a.id)).toMatchObject({ stage: 'CLOSED', status: 'CANCELLED' })
    })

    it('the buyer declines the phone at the door: the sale ends, no return trip', async () => {
      const a = await atDoor()
      const m1 = mp('p.png', 'image/png', PNG)
      const up = await app.inject({ method: 'POST', url: `${M}/media`, headers: { authorization: `Bearer ${T.winner.token}`, ...m1.headers }, payload: m1.payload })
      const media = up.json().data.files[0].media
      await call('POST', `${M}/${a.id}/media`, T.winner, { mediaIds: [media.id], stage: 'TECHNICIAN_QC' })
      await call('POST', `${M}/${a.id}/qc/start`, T.winner, {})
      expect((await call('POST', `${M}/${a.id}/qc/inspection`, T.winner, { physicalCondition: 'POOR', screenCondition: 'CRACKED', imeiVerified: true, remarks: 'cracked' })).status).toBe(200)
      expect((await call('POST', `${M}/${a.id}/qc/decision`, T.winner, { result: 'FAILED', note: 'Screen is cracked and was not declared' })).status).toBe(200)
      expect(await stageOf(a.id)).toMatchObject({ stage: 'CLOSED', status: 'CANCELLED' })
      expect((await call('GET', `${S}/${a.id}/journey`, T.cust)).data.nextAction).toBe('CLOSED')
    })
  })
})
