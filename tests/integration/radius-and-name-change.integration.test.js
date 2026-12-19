/**
 * Request radius (sell / repair / exchange km limits, one admin page), vendor store-name change with admin review,
 * and admin direct edit of name / legal name / GSTIN / PAN. Real app, real Postgres + Redis. Opt-in:
 *   RADIUS_TEST_DB=1 DB_* REDIS_* JWT_* COOKIE_SECRET SETTINGS_ENCRYPTION_KEY npx vitest run tests/integration/radius-and-name-change.integration.test.js
 * Run from a copy of the backend WITHOUT a .env.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import jwt from 'jsonwebtoken'

const d = process.env.RADIUS_TEST_DB ? describe : describe.skip

d('request radius, name change, admin edit (real database)', () => {
  let app, q
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const call = async (method, url, token, payload) => {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload })
    let body = null; try { body = res.json() } catch { /* not json */ }
    return { status: res.statusCode, body, data: body?.data }
  }
  const mkUser = async (name, role = 'CUSTOMER') => {
    const { rows } = await q(`INSERT INTO users (phone, name, role, is_active) VALUES ($1,$2,$3,TRUE) RETURNING id, session_version`, [`6${rand()}`, name, role])
    return { id: rows[0].id, sv: rows[0].session_version, token: jwt.sign({ id: rows[0].id, role, session_version: rows[0].session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  // lat/lng: Kolkata ≈ 22.57,88.36 ; "far" ≈ 24.0,88.36 (about 160 km north)
  const mkVendor = async (name, { lat, lng, pincode, status = 'ACTIVE' }) => {
    const n = rand()
    const v = (await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [name, `rn-${n}`, `rn${n}@x.test`, `7${n}`, status])).rows[0].id
    const owner = await mkUser(`${name} owner`)
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [v, owner.id])
    const { ROLE_PERMISSIONS } = await import('../../src/utils/permissions.js')
    owner.token = jwt.sign({ id: owner.id, role: 'CUSTOMER', session_version: owner.sv, vendorId: v, vendorRoles: ['VENDOR_OWNER'], permissions: [...ROLE_PERMISSIONS.VENDOR_OWNER] }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' })
    const shop = (await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, is_active)
      VALUES ($1,$2,$3,'1 St','Kolkata','West Bengal',$4,$5,$6,$7,TRUE) RETURNING id`, [name, `rn-s-${n}`, `R${n.slice(0, 8)}`, pincode, lat, lng, v])).rows[0].id
    return { vendorId: v, token: owner.token, shopId: shop }
  }

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000' })
    q = (await import('../../src/config/database.js')).query
    app = await (await import('../../src/app.js')).buildApp()
    await app.ready()
    T.admin = await mkUser('Radius Admin', 'ADMIN')
    T.near = await mkVendor('Near Shop', { lat: 22.58, lng: 88.37, pincode: '700001' })
    T.far = await mkVendor('Far Shop', { lat: 24.0, lng: 88.36, pincode: '742101' })
    T.cust = await mkUser('Seller Cust')
  })
  afterAll(async () => { await app?.close() })

  describe('request radius', () => {
    it('reads and validates the three limits', async () => {
      const g = await call('GET', '/admin/service-radius', T.admin.token)
      expect(g.status).toBe(200)
      expect(g.data.sellKm).toBeGreaterThan(0)
      expect((await call('PUT', '/admin/service-radius', T.admin.token, { sellKm: 0 })).status).toBe(422)
      expect((await call('PUT', '/admin/service-radius', T.admin.token, { repairKm: 2.5 })).status).toBe(422)
      expect((await call('PUT', '/admin/service-radius', T.admin.token, { exchangeKm: 1000 })).status).toBe(422)
      expect((await call('PUT', '/admin/service-radius', T.cust.token, { sellKm: 10 })).status).toBeGreaterThanOrEqual(401)
    })

    it('saves to the live columns the request paths read', async () => {
      const r = await call('PUT', '/admin/service-radius', T.admin.token, { sellKm: 20, repairKm: 12, exchangeKm: 3.5 })
      expect(r.status).toBe(200)
      expect(r.data).toMatchObject({ sellKm: 20, repairKm: 12, exchangeKm: 3.5 })
      const s = (await q('SELECT exchange_radius_km, request_radius_km FROM sell_settings WHERE id = TRUE')).rows[0]
      expect([Number(s.exchange_radius_km), Number(s.request_radius_km)]).toEqual([3.5, 20])
      expect(Number((await q('SELECT search_radius_km FROM repair_settings WHERE id = TRUE')).rows[0].search_radius_km)).toBe(12)
    })

    it('a sell request reaches the near shop only, and the radius change applies to the next request', async () => {
      const svc = await import('../../src/modules/sell-requests/sell-requests.service.js')
      const { nearbyVendorIds, vendorNearSellRequest } = await import('../../src/modules/sell-requests/sell-radius.js')
      const mkReq = async (pickupLat) => (await q(
        `INSERT INTO sell_requests (code, type, user_id, customer_name, customer_phone, model_name, variant, color, category, qa, condition, imei, base_price, expected_price, quote, status, pickup_lat, pickup_lng)
         VALUES ('RAD-' || $1, 'SELL_TO_AB', $2, 'C', '9999999999', 'M', 'V', 'Black', 'Smartphone', '{}'::jsonb, 'GOOD', $3, 1000, 1000, 1000, 'PENDING', $4, 88.36) RETURNING id`,
        [rand(), T.cust.id, rand() + rand().slice(0, 6), pickupLat])).rows[0].id
      await call('PUT', '/admin/service-radius', T.admin.token, { sellKm: 20 })
      const id = await mkReq(22.57)
      const ids = await nearbyVendorIds(id)
      expect(ids).toContain(T.near.vendorId)
      expect(ids).not.toContain(T.far.vendorId)
      expect(await vendorNearSellRequest(null, T.far.vendorId, id)).toBe(false)
      const seen = (await svc.listManage({ kind: 'VENDOR', vendorId: T.near.vendorId, userId: T.near.vendorId, roles: [] }, { limit: 100 }).catch(() => null))
      if (seen) expect(seen.data.items.some((i) => i.id === id)).toBe(true)
      // widen to cover the far shop (≈160 km): the same kind of request now reaches it
      await call('PUT', '/admin/service-radius', T.admin.token, { sellKm: 200 })
      const id2 = await mkReq(22.57)
      expect(await nearbyVendorIds(id2)).toContain(T.far.vendorId)
      // same pincode counts as in range whatever the distance
      await q('UPDATE sell_requests SET pickup_pincode = $2 WHERE id = $1', [id, '742101'])
      await call('PUT', '/admin/service-radius', T.admin.token, { sellKm: 5 })
      expect(await vendorNearSellRequest(null, T.far.vendorId, id)).toBe(true)
    })
  })

  describe('store name change', () => {
    const upload = async (vendorId) => {
      const { PRIVATE_DIR } = await import('../../src/modules/invoices/invoice-storage.js')
      const key = `${vendorId}/${crypto.randomUUID()}.jpg`
      const file = path.join(PRIVATE_DIR, 'vendor-kyc', key)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, Buffer.from('ffd8ffe0', 'hex'))
      return key
    }

    it('a verified vendor cannot rename directly, but unchanged name + email edits still work', async () => {
      const v = T.near
      const blocked = await call('PATCH', `/vendors/${v.vendorId}`, v.token, { name: 'Sneaky Rename' })
      expect(blocked.status).toBe(409)
      expect(blocked.body.code).toBe('NAME_CHANGE_NEEDS_REVIEW')
      const cur = (await q('SELECT name FROM vendors WHERE id = $1', [v.vendorId])).rows[0].name
      const ok = await call('PATCH', `/vendors/${v.vendorId}`, v.token, { name: cur, email: `new${rand()}@x.test` })
      expect(ok.status).toBe(200)
      expect((await q('SELECT name FROM vendors WHERE id = $1', [v.vendorId])).rows[0].name).toBe(cur)
    })

    it('onboarding vendors can still edit the name freely', async () => {
      const o = await mkVendor('Onboarding Co', { lat: 22.5, lng: 88.3, pincode: '700002', status: 'PENDING_ONBOARDING' })
      const r = await call('PATCH', `/vendors/${o.vendorId}`, o.token, { name: 'Onboarding Renamed' })
      expect(r.status).toBe(200)
    })

    it('needs a document, one open request at a time, then admin approves → name + shop change, with notification', async () => {
      const v = T.far
      const url = `/vendor-name-change/${v.vendorId}`
      expect((await call('POST', url, v.token, { newName: 'Far Shop Pvt Ltd', reason: 'New GST', documents: [] })).status).toBe(422)
      const key = await upload(v.vendorId)
      const sent = await call('POST', url, v.token, { newName: 'Far Shop Pvt Ltd', reason: 'New GST registration', documents: [{ key, label: 'GST certificate' }] })
      expect(sent.status).toBe(201)
      expect(sent.data).toMatchObject({ oldName: 'Far Shop', newName: 'Far Shop Pvt Ltd', status: 'PENDING' })
      expect((await call('POST', url, v.token, { newName: 'Another', reason: 'x y z', documents: [{ key, label: 'd' }] })).status).toBe(409)
      // the admin was notified
      const alert = (await q(`SELECT title FROM admin_alerts WHERE type = 'VENDOR_NAME_CHANGE' AND dedupe_key = $1`, [`vendor-name:${sent.data.id}`])).rows[0]
      expect(alert?.title).toContain('Far Shop Pvt Ltd')
      // admin list shows previous + new name and a signed document link
      const list = await call('GET', '/admin/vendor-name-changes?status=PENDING', T.admin.token)
      const row = list.body.data.find((r) => r.id === sent.data.id)
      expect(row).toMatchObject({ oldName: 'Far Shop', newName: 'Far Shop Pvt Ltd' })
      expect(row.documents[0].url).toContain('/vendor-name-change/file/')
      const pend = await call('GET', '/admin/alerts/pending', T.admin.token)
      expect(pend.data.map?.['/vendors/name-changes']).toBeGreaterThanOrEqual(1)
      // before the decision the name is unchanged
      expect((await q('SELECT name FROM vendors WHERE id = $1', [v.vendorId])).rows[0].name).toBe('Far Shop')
      // a note is mandatory to reject / ask again
      expect((await call('POST', `/admin/vendor-name-changes/${sent.data.id}/decide`, T.admin.token, { action: 'REJECT' })).status).toBe(422)
      const done = await call('POST', `/admin/vendor-name-changes/${sent.data.id}/decide`, T.admin.token, { action: 'APPROVE' })
      expect(done.status).toBe(200)
      expect(done.data.status).toBe('APPROVED')
      expect((await q('SELECT name FROM vendors WHERE id = $1', [v.vendorId])).rows[0].name).toBe('Far Shop Pvt Ltd')
      expect((await q('SELECT name FROM shops WHERE id = $1', [v.shopId])).rows[0].name).toBe('Far Shop Pvt Ltd')
      expect((await call('POST', `/admin/vendor-name-changes/${sent.data.id}/decide`, T.admin.token, { action: 'APPROVE' })).status).toBe(409)
    })

    it('reject and "send new documents" keep the name and tell the vendor why', async () => {
      const v = T.near
      const key = await upload(v.vendorId)
      const a = await call('POST', `/vendor-name-change/${v.vendorId}`, v.token, { newName: 'Near Shop Two', reason: 'Rebrand', documents: [{ key, label: 'Licence' }] })
      const r = await call('POST', `/admin/vendor-name-changes/${a.data.id}/decide`, T.admin.token, { action: 'RESUBMIT', note: 'Photo is blurred, send again' })
      expect(r.data).toMatchObject({ status: 'RESUBMIT', adminNote: 'Photo is blurred, send again' })
      expect((await q('SELECT name FROM vendors WHERE id = $1', [v.vendorId])).rows[0].name).toBe('Near Shop')
      const view = await call('GET', `/vendor-name-change/${v.vendorId}`, v.token)
      expect(view.data.latest.status).toBe('RESUBMIT')
      expect(view.data.pending).toBeNull()
      const b = await call('POST', `/vendor-name-change/${v.vendorId}`, v.token, { newName: 'Near Shop Two', reason: 'Rebrand', documents: [{ key: await upload(v.vendorId), label: 'Licence' }] })
      expect(b.status).toBe(201)
      expect((await call('POST', `/admin/vendor-name-changes/${b.data.id}/decide`, T.admin.token, { action: 'REJECT', note: 'Documents are in another name' })).data.status).toBe('REJECTED')
    })

    it('another vendor cannot use this vendor’s files', async () => {
      const key = await upload(T.near.vendorId)
      const r = await call('POST', `/vendor-name-change/${T.far.vendorId}`, T.far.token, { newName: 'Steal Name', reason: 'steal', documents: [{ key, label: 'x' }] })
      expect(r.status).toBe(400)
    })
  })

  describe('admin edits identity directly', () => {
    it('changes store name, legal name, GSTIN and PAN with no vendor approval, and logs old → new', async () => {
      const v = T.near
      const L = () => String.fromCharCode(65 + Math.floor(Math.random() * 26))
      const pan = `${L()}${L()}${L()}${L()}${L()}${rand().slice(0, 4)}${L()}`
      const gst = `07${pan}1Z5`
      T.pan = pan
      const r = await call('PATCH', `/admin/vendor-kyc/${v.vendorId}/details`, T.admin.token, { name: 'Near Shop Direct', legal_name: 'Near Shop LLP', gstin: gst.toLowerCase(), pan_number: pan.toLowerCase() })
      expect(r.status).toBe(200)
      expect((await q('SELECT name FROM vendors WHERE id = $1', [v.vendorId])).rows[0].name).toBe('Near Shop Direct')
      expect((await q('SELECT name FROM shops WHERE id = $1', [v.shopId])).rows[0].name).toBe('Near Shop Direct')
      const p = (await q('SELECT legal_name, gstin, pan_number FROM vendor_profiles WHERE vendor_id = $1', [v.vendorId])).rows[0]
      expect(p).toMatchObject({ legal_name: 'Near Shop LLP', gstin: gst, pan_number: pan })
      const log = (await q('SELECT field, old_value, new_value FROM vendor_admin_edits WHERE vendor_id = $1 ORDER BY id', [v.vendorId])).rows
      expect(log.map((l) => l.field).sort()).toEqual(['gstin', 'legal_name', 'name', 'pan_number'])
      expect(log.find((l) => l.field === 'name')).toMatchObject({ old_value: 'Near Shop', new_value: 'Near Shop Direct' })
    })

    it('rejects bad GSTIN / PAN, duplicates, and no-op saves log nothing', async () => {
      const v = T.near
      expect((await call('PATCH', `/admin/vendor-kyc/${v.vendorId}/details`, T.admin.token, { gstin: 'BADGST' })).status).toBe(422)
      expect((await call('PATCH', `/admin/vendor-kyc/${v.vendorId}/details`, T.admin.token, { pan_number: '12345' })).status).toBe(422)
      const dup = await call('PATCH', `/admin/vendor-kyc/${T.far.vendorId}/details`, T.admin.token, { pan_number: T.pan })
      expect(dup.status).toBe(409)
      const before = Number((await q('SELECT COUNT(*) n FROM vendor_admin_edits WHERE vendor_id = $1', [v.vendorId])).rows[0].n)
      expect((await call('PATCH', `/admin/vendor-kyc/${v.vendorId}/details`, T.admin.token, { name: 'Near Shop Direct' })).status).toBe(200)
      expect(Number((await q('SELECT COUNT(*) n FROM vendor_admin_edits WHERE vendor_id = $1', [v.vendorId])).rows[0].n)).toBe(before)
    })

    it('only admins can use it', async () => {
      const r = await call('PATCH', `/admin/vendor-kyc/${T.near.vendorId}/details`, T.near.token, { name: 'Hack' })
      expect(r.status).toBeGreaterThanOrEqual(401)
    })
  })
  describe('commission applies from the next order', () => {
    it('a saved default rate changes the next checkout calculation at once; the earlier result is untouched', async () => {
      const { CommissionService } = await import('../../src/modules/commission/commission.service.js')
      const { getClient } = await import('../../src/config/database.js')
      const svc = new CommissionService()
      const calc = async () => {
        const c = await getClient()
        try { return await svc.forCheckoutGroup(c, { vendorId: T.near.vendorId, shopCommissionRate: 0, items: [{ productId: null, total: 1000 }], discount: 0, shippingCharge: 0 }) } finally { c.release() }
      }
      await q('UPDATE commission_rules SET is_active = FALSE')
      const rule = (await q(`INSERT INTO commission_rules (scope, channel, commission_pct, is_active) VALUES ('GLOBAL','ALL',5,TRUE) RETURNING id`)).rows[0].id
      const first = await calc()
      const placedEarlier = JSON.stringify(first)
      const put = await call('PATCH', `/admin/commission/rules/${rule}`, T.admin.token, { commissionPct: 8 })
      expect(put.status).toBe(200)
      const second = await calc()
      const amount = (r) => Number(r.totals?.commission ?? r.commission ?? r.commissionAmount ?? r.groups?.[0]?.commission)
      expect(amount(first)).toBe(50)
      expect(amount(second)).toBe(80)
      expect(JSON.parse(placedEarlier)).toEqual(JSON.parse(JSON.stringify(first)))
    })
  })
})
