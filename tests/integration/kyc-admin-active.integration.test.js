/**
 * Admin vendor KYC: the Active switch, shop switch, and document edit (number fix + replace the file) — real app over HTTP, real Postgres.
 *
 *   KYC_TEST_DB=1 DB_NAME=… npx vitest run tests/integration/kyc-admin-active.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import jwt from 'jsonwebtoken'

const d = process.env.KYC_TEST_DB ? describe : describe.skip
const K = '/api/v1/admin/vendor-kyc'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

d('admin vendor KYC controls', () => {
  let app, q, tmp, admin, customer
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const call = async (method, url, who, payload) => {
    const res = await app.inject({ method, url, headers: who ? { authorization: `Bearer ${who.token}` } : {}, payload })
    let body; try { body = res.json() } catch { body = null }
    return { status: res.statusCode, body, data: body?.data }
  }
  const mkToken = async (role) => {
    const { rows } = await q(`INSERT INTO users (phone, name, role) VALUES ($1,$2,$3) RETURNING id, session_version`, [`9${rand()}`, `T ${role}`, role])
    return { id: rows[0].id, token: jwt.sign({ id: rows[0].id, role, session_version: rows[0].session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  /** A vendor that registered but never pressed Submit: onboarding, complete business profile, three verified documents. */
  async function onboardingVendor(status = 'PENDING_ONBOARDING') {
    const n = rand()
    const v = (await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [`KYC Vendor ${n}`, `kv-${n}`, `k${n}@x.test`, `7${n}`, status])).rows[0]
    await q(`INSERT INTO vendor_profiles (vendor_id, legal_name, address_line1, city, state, pincode, latitude, longitude) VALUES ($1,'KYC Legal','1 Main Rd','Kolkata','West Bengal','700001',22.57,88.36)`, [v.id])
    const docs = {}
    for (const t of ['PAN_CARD', 'BANK_CANCELLED_CHEQUE']) {
      docs[t] = (await q(`INSERT INTO vendor_documents (vendor_id, document_type, document_number, file_key, status) VALUES ($1,$2,'N-1',$3,'VERIFIED') RETURNING id`, [v.id, t, `${v.id}/${crypto.randomUUID()}.png`])).rows[0].id
    }
    return { id: v.id, docs }
  }
  const row = async (id) => (await q('SELECT status, is_active FROM vendors WHERE id = $1', [id])).rows[0]
  const shops = async (id) => (await q('SELECT id, is_active FROM shops WHERE vendor_id = $1 AND deleted_at IS NULL', [id])).rows
  const multipart = (name, data) => {
    const b = '----t' + crypto.randomBytes(8).toString('hex')
    return { payload: Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: image/png\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]), headers: { 'content-type': `multipart/form-data; boundary=${b}` } }
  }

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kyc-admin-'))
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', PRIVATE_UPLOAD_DIR: path.join(tmp, 'private'), UPLOAD_DIR: path.join(tmp, 'public') })
    q = (await import('../../src/config/database.js')).query
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    await app.ready()
    admin = await mkToken('ADMIN')
    customer = await mkToken('CUSTOMER')
  }, 90000)
  afterAll(async () => { await app?.close(); fs.rmSync(tmp, { recursive: true, force: true }) })

  it('is admin only', async () => {
    const v = await onboardingVendor()
    expect((await call('POST', `${K}/${v.id}/active`, null, { active: true })).status).toBe(401)
    expect((await call('POST', `${K}/${v.id}/active`, customer, { active: true })).status).toBe(403)
  })

  it('Active switch ON gets an onboarding vendor live (approve with override, then activate, shop created) and notes the history', async () => {
    const v = await onboardingVendor()
    const r = await call('POST', `${K}/${v.id}/active`, admin, { active: true })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await row(v.id)).toMatchObject({ status: 'ACTIVE', is_active: true })
    const s = await shops(v.id)
    expect(s).toHaveLength(1)
    expect(s[0].is_active).toBe(true)
    const acts = (await q('SELECT action FROM vendor_kyc_reviews WHERE vendor_id = $1 ORDER BY created_at', [v.id])).rows.map((x) => x.action)
    expect(acts).toEqual(['APPROVE', 'ACTIVATE'])
  })

  it('Active switch OFF suspends (reversible) and switches the shop off; ON brings it back', async () => {
    const v = await onboardingVendor()
    await call('POST', `${K}/${v.id}/active`, admin, { active: true })
    const off = await call('POST', `${K}/${v.id}/active`, admin, { active: false, comments: 'Paused while we check the shop' })
    expect(off.status, JSON.stringify(off.body)).toBe(200)
    expect(await row(v.id)).toMatchObject({ status: 'SUSPENDED', is_active: false })
    expect((await shops(v.id)).every((x) => x.is_active === false)).toBe(true)
    expect((await call('POST', `${K}/${v.id}/active`, admin, { active: false })).status).toBe(409)      // already off
    const on = await call('POST', `${K}/${v.id}/active`, admin, { active: true })
    expect(on.status, JSON.stringify(on.body)).toBe(200)
    expect(await row(v.id)).toMatchObject({ status: 'ACTIVE', is_active: true })
    expect((await shops(v.id)).every((x) => x.is_active === true)).toBe(true)
  })

  it('a DEACTIVATED vendor can be switched back on', async () => {
    const v = await onboardingVendor('DEACTIVATED')
    const on = await call('POST', `${K}/${v.id}/active`, admin, { active: true })
    expect(on.status, JSON.stringify(on.body)).toBe(200)
    expect(await row(v.id)).toMatchObject({ status: 'ACTIVE' })
  })

  it('an incomplete business profile cannot go live and says what is missing', async () => {
    const v = await onboardingVendor()
    await q('UPDATE vendor_profiles SET latitude = NULL, longitude = NULL WHERE vendor_id = $1', [v.id])
    const r = await call('POST', `${K}/${v.id}/active`, admin, { active: true })
    expect(r.status).toBe(422)
    expect(r.body.message).toContain('map location')
    expect((await row(v.id)).status).toBe('PENDING_ONBOARDING')                                          // nothing half-done
  })

  it('shop switch turns one shop on or off', async () => {
    const v = await onboardingVendor()
    await call('POST', `${K}/${v.id}/active`, admin, { active: true })
    const [shop] = await shops(v.id)
    const off = await call('POST', `${K}/${v.id}/shops/${shop.id}/active`, admin, { active: false })
    expect(off.status).toBe(200)
    expect((await shops(v.id))[0].is_active).toBe(false)
    expect((await call('POST', `${K}/${v.id}/shops/${crypto.randomUUID()}/active`, admin, { active: true })).status).toBe(404)
  })

  it('document edit: fix the number, or replace the file (goes back to pending for a fresh verify)', async () => {
    const v = await onboardingVendor()
    const docId = v.docs.PAN_CARD
    const num = await call('PATCH', `${K}/${v.id}/documents/${docId}`, admin, { document_number: 'ABCDE1234F' })
    expect(num.status).toBe(200)
    expect((await q('SELECT document_number FROM vendor_documents WHERE id = $1', [docId])).rows[0].document_number).toBe('ABCDE1234F')

    const m = multipart('pan.png', PNG)
    const res = await app.inject({ method: 'POST', url: `${K}/${v.id}/documents/${docId}/replace`, headers: { authorization: `Bearer ${admin.token}`, ...m.headers }, payload: m.payload })
    expect(res.statusCode, res.body).toBe(200)
    const doc = (await q('SELECT file_key, status, reviewed_at FROM vendor_documents WHERE id = $1', [docId])).rows[0]
    expect(doc).toMatchObject({ status: 'PENDING', reviewed_at: null })
    expect(doc.file_key.startsWith(`${v.id}/`)).toBe(true)
    expect(fs.existsSync(path.join(tmp, 'private', 'vendor-kyc', doc.file_key))).toBe(true)
    // not an image: refused, document untouched
    const bad = multipart('x.png', Buffer.from('not an image at all, just text bytes'))
    const r2 = await app.inject({ method: 'POST', url: `${K}/${v.id}/documents/${docId}/replace`, headers: { authorization: `Bearer ${admin.token}`, ...bad.headers }, payload: bad.payload })
    expect(r2.statusCode).toBe(422)
    expect((await q('SELECT file_key FROM vendor_documents WHERE id = $1', [docId])).rows[0].file_key).toBe(doc.file_key)
    expect((await call('POST', `${K}/${v.id}/documents/${crypto.randomUUID()}/replace`, admin)).status).not.toBe(200)
  })
})
