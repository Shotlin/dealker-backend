import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const realDb = process.env.PRIVACY_TEST_DB === '1' ? describe : describe.skip

realDb('privacy (DPDP) on a real database', () => {
  let app
  let query
  const users = {}
  const call = (who, method, url, payload) =>
    app.inject({ method, url: `/api/v1/privacy${url}`, payload, headers: { authorization: `Bearer ${users[who].token}` } })

  beforeAll(async () => {
    const { buildApp } = await import('../../src/app.js')
    ;({ query } = await import('../../src/config/database.js'))
    const { signAccessToken } = await import('../../src/utils/jwt.js')
    app = await buildApp()
    await app.ready()
    for (const [who, role] of [['a', 'CUSTOMER'], ['b', 'CUSTOMER'], ['admin', 'ADMIN']]) {
      const phone = `8${String(Math.random()).slice(2, 11)}`
      const { rows: [u] } = await query('INSERT INTO users (phone, role) VALUES ($1, $2) RETURNING id', [phone, role])
      users[who] = { id: u.id, phone, token: signAccessToken({ id: u.id, phone, role }) }
    }
  })
  afterAll(async () => { await app?.close() })

  it('needs terms and age before consent counts, and keeps the proof', async () => {
    expect((await call('a', 'GET', '/status')).json().data.needs_consent).toBe(true)
    expect((await call('a', 'POST', '/consent', { app: 'CUSTOMER', accepted: true, age_18: false })).statusCode).toBe(400)
    const done = await call('a', 'POST', '/consent', { app: 'CUSTOMER', accepted: true, age_18: true, language: 'hi' })
    expect(done.json().data).toMatchObject({ needs_consent: false, marketing: false })
    const { rows } = await query('SELECT purpose, language FROM consent_records WHERE user_id = $1', [users.a.id])
    expect(rows).toHaveLength(3)
    expect(rows[0].language).toBe('hi')
  })

  it('stops offers after withdrawal, and only for that person', async () => {
    await call('a', 'PUT', '/marketing', { app: 'CUSTOMER', granted: false })
    const { marketingOptOuts } = await import('../../src/modules/privacy/privacy.service.js')
    expect([...(await marketingOptOuts([users.a.id, users.b.id]))]).toEqual([users.a.id])
    await call('a', 'PUT', '/marketing', { app: 'CUSTOMER', granted: true })
    expect((await marketingOptOuts([users.a.id])).size).toBe(0)
  })

  it('keeps requests and nominee private and lets admin answer', async () => {
    const created = await call('a', 'POST', '/requests', { type: 'GRIEVANCE', details: 'wrong address saved' })
    expect(created.statusCode).toBe(201)
    await call('a', 'PUT', '/nominee', { name: 'Test Person', phone: '9876500000', relation: 'sibling' })
    expect((await call('b', 'GET', '/requests')).json().data).toEqual([])
    expect((await call('b', 'GET', '/my-data')).json().data.nominee).toBeNull()

    const url = `/api/v1/admin/privacy/requests/${created.json().data.id}`
    const patch = (who) => app.inject({ method: 'PATCH', url, payload: { status: 'RESOLVED', response: 'Fixed' }, headers: { authorization: `Bearer ${users[who].token}` } })
    expect((await patch('b')).statusCode).toBe(403)
    expect((await patch('admin')).statusCode).toBe(200)
    expect((await call('a', 'GET', '/requests')).json().data[0]).toMatchObject({ status: 'RESOLVED', response: 'Fixed' })
  })

  it('gives a data summary', async () => {
    const res = await call('a', 'GET', '/my-data')
    expect(res.statusCode).toBe(200)
    expect(res.json().data.profile.phone).toBe(users.a.phone)
  })
})
