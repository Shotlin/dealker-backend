/**
 * Quality recheck at final check: new problems priced, customer approves or declines.
 * Real app over HTTP, real Postgres.
 *
 *   SELL_TEST_DB=1 DB_HOST=localhost DB_PORT=5434 DB_NAME=repair_recheck_test DB_USER=dealker_user \
 *   DB_PASSWORD=dealker_password_dev REDIS_HOST=localhost REDIS_PORT=6380 \
 *   JWT_ACCESS_SECRET=… JWT_REFRESH_SECRET=… COOKIE_SECRET=… SETTINGS_ENCRYPTION_KEY=… \
 *   npx vitest run tests/integration/repairs-recheck.integration.test.js
 * The database must be fully migrated (npm run db:migrate). Do not set LOG_LEVEL=silent.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jwt from 'jsonwebtoken'

const d = process.env.SELL_TEST_DB ? describe : describe.skip
const C = '/api/v1/repairs'
const M = '/api/v1/manage/repairs'
const tomorrow = () => new Date(Date.now() + 86400_000).toISOString()

d('repair quality recheck', () => {
  let app, q, tmp
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const imei = () => `MK${Date.now().toString(36)}${Math.floor(Math.random() * 1e6)}`.toUpperCase()
  const call = async (method, url, who, payload) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${who.token}` }, payload })
    let body; try { body = res.json() } catch { body = null }
    return { status: res.statusCode, body, data: body?.data }
  }
  const mkToken = async (role, name) => {
    const { rows } = await q(`INSERT INTO users (phone, name, role) VALUES ($1,$2,$3) RETURNING id, session_version`, [`9${rand()}`, name, role])
    return { id: rows[0].id, token: jwt.sign({ id: rows[0].id, role, session_version: rows[0].session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const mkVendor = async (key, { lat, lng, pincode = '700001', price = null, brand = 'Apple' } = {}) => {
    const n = rand()
    const v = await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [`Shop ${key} ${n}`, `mk-${n}`, `m${n}@x.test`, `7${n}`])
    T[key] = await mkToken('CUSTOMER', `Owner ${key}`)
    T[key].vendorId = v.rows[0].id
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [T[key].vendorId, T[key].id])
    await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, is_active)
             VALUES ($1,$2,$3,'1 Main Rd','Kolkata','WB',$4,$5,$6,$7,TRUE)`, [`Shop ${key}`, `s-${n}`, `B${n.slice(0, 8)}`, pincode, lat, lng, T[key].vendorId])
    if (price) {
      const r = await call('POST', `${M}/market/services/bulk`, T[key], {
        deviceCategory: 'Smartphone', brand, model: 'iPhone 14 Pro', services: [
          { problemCategory: 'SCREEN', partsPrice: price.screenParts, labourPrice: price.screenLabour, estDaysMin: 1, estDaysMax: 2, warrantyDays: 90 },
          { problemCategory: 'BATTERY', partsPrice: price.batParts, labourPrice: 300, estDaysMin: 1, estDaysMax: 1, warrantyDays: 60 },
        ],
      })
      expect(r.status, JSON.stringify(r.body)).toBe(201)
    }
  }
  const body = (extra = {}) => ({
    channel: 'B2C', description: 'Display not working',
    items: [{ brand: 'Apple', model: 'iPhone 14 Pro', imeiSerial: imei(), problemCategories: ['SCREEN'], problemDescription: 'Display not working, touch not responding', warrantyStatus: 'OUT_OF_WARRANTY' }],
    location: { lat: 22.5726, lng: 88.3639, pincode: '700001' }, ...extra,
  })

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-market-'))
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', PRIVATE_UPLOAD_DIR: path.join(tmp, 'private'), UPLOAD_DIR: path.join(tmp, 'public'), REPAIR_NO_NOTIFY: '1' })
    q = (await import('../../src/config/database.js')).query
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    await app.ready()
    await q(`UPDATE repair_settings SET enabled = TRUE, b2c_enabled = TRUE, marketplace_enabled = TRUE, auto_quote_enabled = TRUE, search_radius_km = 15, offer_window_hours = 24,
             max_offers = 12, require_advance = TRUE, advance_pct = 30, tax_pct = 18, platform_commission_pct = 10, default_warranty_days = 90 WHERE id = TRUE`)
    // earlier runs leave vendors behind; park them so only this run's shops are in range
    await q(`UPDATE vendors SET is_active = FALSE WHERE slug LIKE 'mk-%'`)
    T.admin = await mkToken('ADMIN', 'Admin')
    T.cust = await mkToken('CUSTOMER', 'Rahul Sharma')
    T.other = await mkToken('CUSTOMER', 'Someone Else')
    // A ≈ 1 km, B ≈ 5 km (both near); C is ~600 km away; D is near but sells nothing the customer needs.
    await mkVendor('vendA', { lat: 22.5800, lng: 88.3700, price: { screenParts: 3200, screenLabour: 800, batParts: 1500 } })
    await mkVendor('vendB', { lat: 22.6200, lng: 88.3900, price: { screenParts: 2500, screenLabour: 600, batParts: 1200 } })
    await mkVendor('vendC', { lat: 28.6139, lng: 77.2090, pincode: '110001', price: { screenParts: 1000, screenLabour: 100, batParts: 900 } })
    await mkVendor('vendD', { lat: 22.5700, lng: 88.3600 })
  }, 90000)
  afterAll(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

  let w
  /** A battery repair that has been paid ₹18, done, and is waiting at the final check. */
  async function toFinalCheck() {
    const made = await call('POST', C, T.cust, body({ items: [{ brand: 'Apple', model: 'iPhone 14 Pro', imeiSerial: imei(), problemCategories: ['BATTERY'], problemDescription: 'Battery drains very fast', warrantyStatus: 'OUT_OF_WARRANTY' }] }))
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    const id = made.data.id
    const itemId = made.data.items[0].id
    const offer = (await call('GET', `${C}/${id}/offers`, T.cust)).data.offers.find((o) => o.vendorId === T.vendA.vendorId)
    expect((await call('POST', `${C}/${id}/offers/${offer.id}/select`, T.cust, { fulfilment: 'SHOP_VISIT', appointmentAt: tomorrow() })).status).toBe(200)
    for (const step of ['receive', 'confirm-price']) expect((await call('POST', `${M}/${id}/${step}`, w)).status).toBe(200)
    const adv = (await call('GET', `${M}/${id}`, w)).data.money.advanceRequired
    await call('POST', `${M}/${id}/payments`, w, { kind: 'ADVANCE', method: 'CASH', amount: adv, idempotencyKey: crypto.randomUUID() })
    expect((await call('POST', `${M}/${id}/start`, w)).status).toBe(200)
    await call('POST', `${M}/${id}/update`, w, { stage: 'REPAIR_IN_PROGRESS', issue: 'BATTERY', issueStatus: 'DONE', itemId })
    expect((await call('POST', `${M}/${id}/send-to-qc`, w)).data.status).toBe('QC_PENDING')
    return { id, itemId, paid: adv, total: offer.total }
  }
  const problems = (itemId) => [
    { itemId, key: 'touch', ok: true },
    { itemId, key: 'rear_camera', ok: false, price: 100, note: 'Blurred' },
    { itemId, key: 'front_camera', ok: false, price: 50.5 },
  ]
  const pass = (id, itemId) => call('POST', `${M}/${id}/qc`, w, { results: [{ itemId, passed: true }] })

  it('approve: only the new problems join the repair, money follows, then recheck and deliver', async () => {
    w = T.vendA
    const j = await toFinalCheck()
    const form = (await call('GET', `${M}/${j.id}/recheck`, w)).data
    expect(form.sections.map((s) => s.key)).toEqual(['display', 'controls', 'battery', 'camera', 'audio', 'security', 'network', 'body'])
    expect(form).toMatchObject({ taxPct: 18, previousTotal: j.total })
    expect((await call('POST', `${M}/${j.id}/recheck`, w, { checks: [{ itemId: j.itemId, key: 'touch', ok: false }] })).status).toBe(422)   // no price
    expect((await call('POST', `${M}/${j.id}/recheck`, T.cust, { checks: problems(j.itemId) })).status).toBe(403)

    const sent = await call('POST', `${M}/${j.id}/recheck`, w, { checks: problems(j.itemId) })
    expect(sent.status, JSON.stringify(sent.body)).toBe(200)
    expect(sent.data.status).toBe('QC_PENDING')
    expect(sent.data.money.approvedTotal).toBe(j.total)   // nothing changes before the answer
    const mine = (await call('GET', `${C}/${j.id}`, T.cust)).data.recheck
    expect(mine).toMatchObject({ status: 'PENDING', totals: { extraSubtotal: 150.5, extraTax: 27.09, extraTotal: 177.59 } })
    expect((await pass(j.id, j.itemId)).body.code).toBe('RECHECK_PENDING')
    expect((await call('POST', `${M}/${j.id}/recheck`, w, { checks: problems(j.itemId) })).body.code).toBe('RECHECK_PENDING')
    expect((await call('POST', `${C}/${j.id}/recheck/respond`, T.other, { recheckId: mine.id, choice: 'APPROVE' })).status).toBe(404)

    const ok = await call('POST', `${C}/${j.id}/recheck/respond`, T.cust, { recheckId: mine.id, choice: 'APPROVE' })
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(ok.data.status).toBe('IN_REPAIR')
    const newTotal = Math.round((j.total + 177.59) * 100) / 100
    expect(ok.data.money).toMatchObject({ approvedTotal: newTotal, amountPaid: j.paid, amountDue: Math.round((newTotal - j.paid) * 100) / 100 })
    const quotes = ok.data.quotes
    expect(quotes[0]).toMatchObject({ status: 'APPROVED', total: newTotal })
    expect(quotes[1].status).toBe('SUPERSEDED')
    const extras = quotes[0].lines.filter((l) => l.extra)
    expect(extras.map((l) => l.checkKey)).toEqual(['rear_camera', 'front_camera'])
    expect(ok.data.timeline.some((e) => e.progress?.issue === 'BATTERY' && e.progress.issueStatus === 'DONE')).toBe(true)
    expect((await call('GET', `${C}/${j.id}/tracking`, T.cust)).data.steps.find((s) => s.key === 'QC_PENDING').done).toBe(false)
    expect((await call('POST', `${C}/${j.id}/recheck/respond`, T.cust, { recheckId: mine.id, choice: 'APPROVE' })).status).toBe(409)

    expect((await call('POST', `${M}/${j.id}/update`, w, { stage: 'REPAIR_IN_PROGRESS', extra: 'nope', issueStatus: 'DONE' })).status).toBe(422)
    for (const l of extras) {
      const u = await call('POST', `${M}/${j.id}/update`, w, { stage: 'REPAIR_IN_PROGRESS', extra: l.extra, issueStatus: 'DONE', itemId: j.itemId })
      expect(u.status, JSON.stringify(u.body)).toBe(200)
      expect(u.data.timeline.at(-1).progress).toMatchObject({ extra: l.extra, issueStatus: 'DONE' })
    }
    expect((await call('POST', `${M}/${j.id}/send-to-qc`, w)).data.status).toBe('QC_PENDING')
    expect((await pass(j.id, j.itemId)).data.status).toBe('REPAIRED')
    expect((await call('POST', `${M}/${j.id}/ready`, w)).status).toBe(200)
    const due = (await call('GET', `${M}/${j.id}`, w)).data.money.amountDue
    await call('POST', `${M}/${j.id}/payments`, w, { kind: 'BALANCE', method: 'CASH', amount: due, idempotencyKey: crypto.randomUUID() })
    const fin = await call('POST', `${M}/${j.id}/deliver`, w)
    expect(fin.status, JSON.stringify(fin.body)).toBe(200)
    expect(fin.data.status).toBe('COMPLETED')
    expect(fin.data.money.amountDue).toBe(0)
    const { rows: inv } = await q(`SELECT grand_total FROM sales_documents WHERE source_type = 'REPAIR' AND source_id = $1`, [j.id])
    if (inv[0]) expect(Math.abs(Number(inv[0].grand_total) - newTotal)).toBeLessThan(1)
    console.log('INVOICE', inv[0]?.grand_total ?? 'none', newTotal)
  })

  it('decline or withdraw: the original repair is still completed at the original price', async () => {
    w = T.vendA
    const j = await toFinalCheck()
    await call('POST', `${M}/${j.id}/recheck`, w, { checks: problems(j.itemId) })
    expect((await call('POST', `${M}/${j.id}/recheck-withdraw`, w)).data.recheck.status).toBe('WITHDRAWN')
    const again = (await call('POST', `${M}/${j.id}/recheck`, w, { checks: problems(j.itemId) })).data.recheck
    const no = await call('POST', `${C}/${j.id}/recheck/respond`, T.cust, { recheckId: again.id, choice: 'DECLINE' })
    expect(no.status, JSON.stringify(no.body)).toBe(200)
    expect(no.data).toMatchObject({ status: 'QC_PENDING', recheck: { status: 'DECLINED' } })
    expect(no.data.money.approvedTotal).toBe(j.total)
    expect((await pass(j.id, j.itemId)).data.status).toBe('REPAIRED')
  })

  it('bulk B2B: different problems per phone, two rounds, only the new work is added, then delivery', async () => {
    w = T.vendA
    await q(`UPDATE repair_settings SET b2b_enabled = TRUE, max_b2b_devices = 50 WHERE id = TRUE`)
    const phone = (model) => ({ brand: 'Apple', model, imeiSerial: imei(), problemCategories: ['BATTERY'], problemDescription: 'Drains fast' })
    const made = await call('POST', C, T.cust, {
      channel: 'B2B', serviceMode: 'PICKUP', marketplace: true, businessName: 'Bulk Mobiles', gstin: '29ABCDE1234F1Z5', contactPerson: 'Bulk Buyer',
      location: { lat: 22.5726, lng: 88.3639, pincode: '700001' }, items: [phone('iPhone 14 Pro'), phone('iPhone 14 Pro'), phone('iPhone 15')],
    })
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    const id = made.data.id
    const [a, b, c] = made.data.items.map((i) => i.id)
    const offered = await call('POST', `${M}/market/incoming/${id}/offer`, w, {
      lines: [a, b, c].map((itemId) => ({ itemId, kind: 'PART', description: 'Battery', qty: 1, unitPrice: 1000, problemCategory: 'BATTERY' })), estDaysMin: 1, estDaysMax: 3,
    })
    expect(offered.status, JSON.stringify(offered.body)).toBe(201)
    const picked = await call('POST', `${C}/${id}/offers/${offered.data.id}/select`, T.cust, { fulfilment: 'SHOP_VISIT', appointmentAt: tomorrow() })
    expect(picked.status, JSON.stringify(picked.body)).toBe(200)
    for (const step of ['receive', 'confirm-price']) {
      const r = await call('POST', `${M}/${id}/${step}`, w)
      expect(r.status, JSON.stringify(r.body)).toBe(200)
    }
    const money = async () => (await call('GET', `${M}/${id}`, w)).data.money
    const advance = (await money()).advanceRequired
    if (advance) await call('POST', `${M}/${id}/payments`, w, { kind: 'ADVANCE', method: 'CASH', amount: advance, idempotencyKey: crypto.randomUUID() })
    const started = await call('POST', `${M}/${id}/start`, w)
    expect(started.status, JSON.stringify(started.body)).toBe(200)
    expect((await call('POST', `${M}/${id}/send-to-qc`, w)).data.status).toBe('QC_PENDING')
    const base = (await money()).approvedTotal

    expect((await call('POST', `${M}/${id}/recheck`, w, { checks: [{ key: 'touch', ok: false, price: 100 }] })).status).toBe(422) // which phone?

    const round = async (checks) => {
      const sent = await call('POST', `${M}/${id}/recheck`, w, { checks })
      expect(sent.status, JSON.stringify(sent.body)).toBe(200)
      const mine = (await call('GET', `${C}/${id}`, T.cust)).data.recheck
      expect(mine.lines.map((l) => l.itemId)).toEqual(checks.map((x) => x.itemId))
      const ok = await call('POST', `${C}/${id}/recheck/respond`, T.cust, { recheckId: mine.id, choice: 'APPROVE' })
      expect(ok.status, JSON.stringify(ok.body)).toBe(200)
      expect(ok.data.status).toBe('IN_REPAIR')
      return { total: mine.totals.extraTotal, extras: ok.data.quotes[0].lines.filter((l) => l.extra) }
    }
    const finishNew = async (lines) => {
      for (const l of lines) expect((await call('POST', `${M}/${id}/update`, w, { stage: 'REPAIR_IN_PROGRESS', extra: l.extra, issueStatus: 'DONE', itemId: l.itemId })).status).toBe(200)
      expect((await call('POST', `${M}/${id}/send-to-qc`, w)).data.status).toBe('QC_PENDING')
    }
    // same part on two phones, a different one on the third
    const one = await round([
      { itemId: a, key: 'rear_camera', ok: false, price: 100 }, { itemId: b, key: 'rear_camera', ok: false, price: 200 }, { itemId: c, key: 'front_camera', ok: false, price: 300 },
    ])
    expect(one.extras.map((l) => [l.itemId, l.checkKey])).toEqual([[a, 'rear_camera'], [b, 'rear_camera'], [c, 'front_camera']])
    expect(new Set(one.extras.map((l) => l.extra)).size).toBe(3)
    await finishNew(one.extras)

    const two = await round([{ itemId: b, key: 'touch', ok: false, price: 400 }])
    expect(two.extras).toHaveLength(4)
    expect(two.extras.at(-1)).toMatchObject({ itemId: b, checkKey: 'touch' })
    await finishNew(two.extras.slice(3))
    // third round: take one of two
    expect((await call('POST', `${M}/${id}/recheck`, w, { checks: [{ itemId: a, key: 'touch', ok: false, price: 500 }, { itemId: c, key: 'touch', ok: false, price: 600 }] })).status).toBe(200)
    const asked = (await call('GET', `${C}/${id}`, T.cust)).data.recheck
    const answer = (lines) => call('POST', `${C}/${id}/recheck/respond`, T.cust, { recheckId: asked.id, choice: 'APPROVE', lines })
    expect((await answer([])).status).toBe(422)
    expect((await answer(['nope'])).status).toBe(422)
    const some = await answer([asked.lines[1].extra])
    expect(some.status, JSON.stringify(some.body)).toBe(200)
    expect(some.data.recheck.lines.map((l) => l.approved)).toEqual([false, true])
    const extras = some.data.quotes[0].lines.filter((l) => l.extra)
    expect(extras).toHaveLength(5)
    expect(extras.at(-1)).toMatchObject({ itemId: c, checkKey: 'touch' })
    await finishNew(extras.slice(4))
    const total = Math.round((base + one.total + two.total + 600 * (1 + asked.totals.taxPct / 100)) * 100) / 100
    expect((await money()).approvedTotal).toBe(total)

    const passed = await call('POST', `${M}/${id}/qc`, w, { results: [a, b, c].map((itemId) => ({ itemId, passed: true })) })
    expect(passed.data?.status, JSON.stringify(passed.body)).toBe('REPAIRED')
    expect((await call('POST', `${M}/${id}/ready`, w)).status).toBe(200)
    const due = (await money()).amountDue
    if (due) await call('POST', `${M}/${id}/payments`, w, { kind: 'BALANCE', method: 'CASH', amount: due, idempotencyKey: crypto.randomUUID() })
    const fin = await call('POST', `${M}/${id}/deliver`, w)
    expect(fin.data?.status, JSON.stringify(fin.body)).toBe('COMPLETED')
  })
})
