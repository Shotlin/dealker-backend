/**
 * Dashboard "SMS OTP" settings + real-SMS login — real app over HTTP, real Postgres/Redis, a local FAKE of 2Factor.in
 * (no real SMS is ever sent).
 *
 *   SMS_TEST_DB=1 DB_NAME=sms_settings_test … npx vitest run tests/integration/sms-settings.integration.test.js
 * The database must be fully migrated (migration 260). Do not set LOG_LEVEL=silent.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import http from 'node:http'
import jwt from 'jsonwebtoken'

const d = process.env.SMS_TEST_DB ? describe : describe.skip
const A = '/api/v1/admin/sms-settings'
const CODE = '482913'

d('SMS OTP settings', () => {
  let app, q, fake, admin, customer, env, AuthService
  const sent = []                      // every SMS the fake "sent": { phone, template, session }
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

  beforeAll(async () => {
    // A fake 2Factor: BAL, SMS/<phone>/AUTOGEN/<template>, SMS/VERIFY/<session>/<otp>
    fake = http.createServer((req, res) => {
      const parts = req.url.split('/').filter(Boolean).map(decodeURIComponent)   // API V1 <key> SMS <phone> AUTOGEN <template>
      const key = parts[2] || ''
      const out = (o) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)) }
      if (key !== 'GOODKEY') return out({ Status: 'Error', Details: 'Invalid API Key' })
      if (parts[3] === 'BAL') return out({ Status: 'Success', Details: '1234' })
      if (parts[5] === 'AUTOGEN') {
        if (parts[6] === 'BADTEMPLATE') return out({ Status: 'Error', Details: 'Template not found' })
        sent.push({ phone: parts[4], template: parts[6] })
        return out({ Status: 'Success', Details: `sess-${parts[4]}` })
      }
      if (parts[4] === 'VERIFY') return out(parts[6] === CODE ? { Status: 'Success', Details: 'OTP Matched' } : { Status: 'Error', Details: 'OTP Mismatch' })
      return out({ Status: 'Error', Details: 'Unknown' })
    })
    await new Promise((r) => fake.listen(0, '127.0.0.1', r))
    process.env.TWO_FACTOR_BASE_URL = `http://127.0.0.1:${fake.address().port}/API/V1`
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000' })
    q = (await import('../../src/config/database.js')).query
    env = (await import('../../src/config/env.js')).env
    ;({ AuthService } = await import('../../src/modules/auth/auth.service.js'))
    const { buildApp } = await import('../../src/app.js')
    app = await buildApp()
    await app.ready()
    admin = await mkToken('ADMIN')
    customer = await mkToken('CUSTOMER')
  }, 90000)
  afterAll(async () => { await app?.close(); fake?.close() })

  it('is admin only and starts off, with the demo numbers seeded', async () => {
    expect((await call('GET', A, null)).status).toBe(401)
    expect((await call('GET', A, customer)).status).toBe(403)
    const g = await call('GET', A, admin)
    expect(g.status).toBe(200)
    expect(g.data).toMatchObject({ configured: false, isEnabled: false, maskedKey: null })
    expect(g.data.demoPhones).toEqual(['9000000001', '9000000003', '9700020101', '9700020102', '9700020103', '9700020104'])
  })

  it('a wrong key is stored but never switched on; a good key + template switches on and is never shown back', async () => {
    const bad = await call('PUT', A, admin, { apiKey: 'WRONGKEY', templateName: 'DealkrOTP', isEnabled: true })
    expect(bad.status).toBe(200)
    expect(bad.data.test).toMatchObject({ success: false })
    expect(bad.data.settings.isEnabled).toBe(false)
    const ok = await call('PUT', A, admin, { apiKey: 'GOODKEY', templateName: 'DealkrOTP', isEnabled: true })
    expect(ok.data.test).toMatchObject({ success: true, balance: 1234 })
    expect(ok.data.settings).toMatchObject({ configured: true, isEnabled: true, templateName: 'DealkrOTP' })
    expect(JSON.stringify(ok.body)).not.toContain('GOODKEY')
    expect(ok.data.settings.maskedKey.endsWith('KEY')).toBe(true)
    const { rows } = await q('SELECT api_key FROM sms_settings')
    expect(rows[0].api_key).not.toContain('GOODKEY')          // encrypted at rest
    expect((await call('POST', `${A}/test`, admin, {})).data).toMatchObject({ success: true })   // stored key
    expect((await call('POST', `${A}/test`, admin, { apiKey: 'NOPE' })).data).toMatchObject({ success: false })
  })

  it('validates the demo numbers and the template name', async () => {
    expect((await call('PUT', A, admin, { demoPhones: ['*'] })).status).toBe(400)
    expect((await call('PUT', A, admin, { demoPhones: ['12345'] })).status).toBe(400)
    expect((await call('PUT', A, admin, { templateName: 'bad/name?' })).status).toBe(400)
    const r = await call('PUT', A, admin, { demoPhones: ['9000000001', '+919000000003', '9000000001'] })
    expect(r.data.settings.demoPhones).toEqual(['9000000001', '9000000003'])
    await call('PUT', A, admin, { demoPhones: ['9000000001', '9000000003', '9700020101', '9700020102', '9700020103', '9700020104'] })
  })

  it('login: demo numbers keep the demo code, everyone else gets a real SMS (a wildcard is ignored in production)', async () => {
    const svc = new AuthService({})
    const keep = { NODE_ENV: env.NODE_ENV, ALLOW_DEMO_OTP: env.ALLOW_DEMO_OTP, DEMO_OTP_PHONES: env.DEMO_OTP_PHONES }
    try {
      env.NODE_ENV = 'production'; env.ALLOW_DEMO_OTP = true; env.DEMO_OTP_PHONES = '*'       // what the live server has today
      const { refreshRuntime, invalidateRuntime } = await import('../../src/modules/sms-settings/sms-settings.runtime.js')
      invalidateRuntime(); await refreshRuntime()
      expect(svc._isDemoOtpPhone('9000000001')).toBe(true)
      expect(svc._isDemoOtpPhone('9700020103')).toBe(true)
      expect(svc._isDemoOtpPhone('9811111111')).toBe(false)                                  // wildcard has no effect in production
      expect(await svc.sendOtp('9000000001')).toMatchObject({ otp: '123456', isDemoOtp: true })
      expect((await svc.verifyPhoneOtp('9000000001', '123456')).success).toBe(true)
      expect((await svc.verifyPhoneOtp('9000000001', '000000')).success).toBe(false)
      // a normal number: real SMS through the fake 2Factor
      const phone = '9811111111'
      const r = await svc.sendOtp(phone)
      expect(r).toMatchObject({ smsOtp: true })
      expect(sent.at(-1)).toMatchObject({ phone, template: 'DealkrOTP' })
      expect((await svc.verifyPhoneOtp(phone, '123456')).success).toBe(false)               // the demo code does NOT work here
      expect((await svc.verifyPhoneOtp(phone, CODE)).success).toBe(true)                    // the code that came by SMS does
    } finally { Object.assign(env, keep) }
  })

  it('the test-OTP flow: send a real SMS, type it back, and the result is recorded', async () => {
    const bad = await call('POST', `${A}/test-otp/send`, admin, { phone: '98', templateName: 'DealkrOTP' })
    expect(bad.status).toBe(400)
    const noSession = await call('POST', `${A}/test-otp/verify`, admin, { phone: '9822222222', otp: CODE })
    expect(noSession.status).toBe(409)
    const s = await call('POST', `${A}/test-otp/send`, admin, { phone: '9822222222' })
    expect(s.data).toMatchObject({ sent: true })
    const wrong = await call('POST', `${A}/test-otp/verify`, admin, { phone: '9822222222', otp: '000000' })
    expect(wrong.data.success).toBe(false)
    const right = await call('POST', `${A}/test-otp/verify`, admin, { phone: '9822222222', otp: CODE })
    expect(right.data.success).toBe(true)
    expect((await call('GET', A, admin)).data).toMatchObject({ lastOtpTestStatus: 'SUCCESS' })
    const tpl = await call('POST', `${A}/test-otp/send`, admin, { phone: '9822222222', templateName: 'BADTEMPLATE' })
    expect(tpl.data).toMatchObject({ sent: false })
  })

  it('production: if the SMS cannot be sent the person is told, never silently left waiting', async () => {
    const svc = new AuthService({})
    const keep = env.NODE_ENV
    try {
      env.NODE_ENV = 'production'
      await call('PUT', A, admin, { templateName: 'BADTEMPLATE' })                           // 2Factor will refuse this template
      const { invalidateRuntime } = await import('../../src/modules/sms-settings/sms-settings.runtime.js')
      invalidateRuntime()
      await expect(svc.sendOtp('9833333333')).rejects.toMatchObject({ code: 'OTP_SEND_FAILED', statusCode: 400 })
    } finally { env.NODE_ENV = keep; await call('PUT', A, admin, { templateName: 'DealkrOTP' }) }
  })
})
