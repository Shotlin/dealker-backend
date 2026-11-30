/**
 * Bulk repair: ONE request with many devices, each with its own problems, notes, IMEI and photos.
 * Shops see every device (and its own photos) and must price every device.
 *
 *   SELL_TEST_DB=1 DB_*=… npx vitest run tests/integration/repairs-bulk-devices.integration.test.js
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

d('bulk repair — every device on its own', () => {
  let app, q, tmp
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const call = async (method, url, who, payload) => {
    const res = await app.inject({ method, url, headers: { authorization: `Bearer ${who.token}` }, payload })
    let body; try { body = res.json() } catch { body = null }
    return { status: res.statusCode, body, data: body?.data }
  }
  const mkUser = async (role, name) => {
    const { rows } = await q(`INSERT INTO users (phone, name, role) VALUES ($1,$2,$3) RETURNING id, session_version`, [`9${rand()}`, name, role])
    return { id: rows[0].id, token: jwt.sign({ id: rows[0].id, role, session_version: rows[0].session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const mkShop = async (key, lat, lng) => {
    const n = rand()
    const v = await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [`Shop ${key} ${n}`, `bk-${n}`, `b${n}@x.test`, `7${n}`])
    T[key] = await mkUser('CUSTOMER', `Owner ${key}`)
    T[key].vendorId = v.rows[0].id
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [T[key].vendorId, T[key].id])
    await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, is_active)
             VALUES ($1,$2,$3,'1 Main Rd','Kolkata','WB','700001',$4,$5,$6,TRUE)`, [`Shop ${key}`, `s-${n}`, `B${n.slice(0, 8)}`, lat, lng, T[key].vendorId])
  }
  // An upload that is not attached to any request yet (what POST /repairs/media leaves behind).
  const upload = async (who) => {
    const key = crypto.randomBytes(8).toString('hex')
    const { rows } = await q(
      `INSERT INTO repair_media (media_type, storage_key, original_filename, mime_type, byte_size, checksum, uploaded_by) VALUES ('IMAGE',$1,'a.jpg','image/jpeg',100,$2,$3) RETURNING id`,
      [key, crypto.createHash('sha256').update(key).digest('hex'), who.id])
    return rows[0].id
  }

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-bulk-'))
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', PRIVATE_UPLOAD_DIR: path.join(tmp, 'private'), UPLOAD_DIR: path.join(tmp, 'public'), REPAIR_NO_NOTIFY: '1' })
    q = (await import('../../src/config/database.js')).query
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp(); await app.ready()
    await q(`UPDATE repair_settings SET enabled = TRUE, b2c_enabled = TRUE, b2b_enabled = TRUE, max_b2b_devices = 50, marketplace_enabled = TRUE, auto_quote_enabled = FALSE,
             search_radius_km = 15, offer_window_hours = 24, max_offers = 12, tax_pct = 18, default_warranty_days = 90 WHERE id = TRUE`)
    await q(`UPDATE vendors SET is_active = FALSE WHERE slug LIKE 'bk-%'`)
    T.buyer = await mkUser('CUSTOMER', 'Bulk Buyer')
    await mkShop('shop', 22.58, 88.37)
  }, 90000)
  afterAll(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

  let id, items
  it('creates one request with different devices, each with its own problems and photos', async () => {
    const [p1, p2, p3] = [await upload(T.buyer), await upload(T.buyer), await upload(T.buyer)]
    const created = await call('POST', C, T.buyer, {
      channel: 'B2B', serviceMode: 'PICKUP', marketplace: true, businessName: 'Bulk Mobiles', gstin: '29ABCDE1234F1Z5', contactPerson: 'Bulk Buyer',
      location: { lat: 22.5726, lng: 88.3639, pincode: '700001' },
      items: [
        { brand: 'Apple', model: 'iPhone 16 Pro', problemCategories: ['SCREEN'], problemDescription: 'Cracked corner', mediaIds: [p1] },
        { brand: 'Apple', model: 'iPhone 17', problemCategories: ['BATTERY', 'CHARGING'], problemDescription: 'Drains in 2h' },
        { brand: 'Samsung', model: 'Galaxy S24', problemCategories: ['CAMERA'], problemDescription: 'Blurry rear camera', mediaIds: [p2, p3] },
      ],
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    id = created.data.id
    items = created.data.items
    expect(items).toHaveLength(3)
    expect(items.map((i) => i.problemCategories)).toEqual([['SCREEN'], ['BATTERY', 'CHARGING'], ['CAMERA']])
    const media = (await q(`SELECT item_id, count(*)::int n FROM repair_media WHERE entity_id = $1 GROUP BY item_id`, [id])).rows
    expect(Object.fromEntries(media.map((m) => [m.item_id, m.n]))).toEqual({ [items[0].id]: 1, [items[2].id]: 2 })
  })
  it('the nearby shop sees every device with its own problems and its own photos', async () => {
    const list = await call('GET', `${M}/market/incoming?tab=new`, T.shop)
    const card = list.data.items.find((r) => r.id === id)
    expect(card).toMatchObject({ channel: 'B2B', deviceCount: 3 })
    const detail = await call('GET', `${M}/market/incoming/${id}`, T.shop)
    expect(detail.status, JSON.stringify(detail.body)).toBe(200)
    expect(detail.data.items.map((i) => `${i.brand} ${i.model}`)).toEqual(['Apple iPhone 16 Pro', 'Apple iPhone 17', 'Samsung Galaxy S24'])
    const byItem = {}
    for (const m of detail.data.media) byItem[m.itemId] = (byItem[m.itemId] || 0) + 1
    expect(byItem).toEqual({ [items[0].id]: 1, [items[2].id]: 2 })
  })
  it('a quote must price every device, then carries one set of lines per device', async () => {
    const line = (itemId, problemCategory, unitPrice) => ({ itemId, kind: 'PART', description: 'Repair', qty: 1, unitPrice, problemCategory })
    const missing = await call('POST', `${M}/market/incoming/${id}/offer`, T.shop, { lines: [line(items[0].id, 'SCREEN', 5000), line(items[1].id, 'BATTERY', 2000)], estDaysMin: 2, estDaysMax: 4 })
    expect(missing.status).toBe(422); expect(missing.body.code).toBe('UNPRICED_DEVICE')
    const ok = await call('POST', `${M}/market/incoming/${id}/offer`, T.shop, {
      lines: [line(items[0].id, 'SCREEN', 5000), line(items[1].id, 'BATTERY', 2000), line(items[1].id, 'CHARGING', 800), line(items[2].id, 'CAMERA', 3000)], estDaysMin: 2, estDaysMax: 4,
    })
    expect(ok.status, JSON.stringify(ok.body)).toBe(201)
    expect(ok.data.subtotal).toBe(10800)
    expect(ok.data.lines.filter((l) => l.itemId === items[1].id)).toHaveLength(2)
  })
})
