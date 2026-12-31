import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const realDb = process.env.OWNERSHIP_TEST_DB === '1' ? describe : describe.skip
const MARK = 'OWNERMARK-7f3a'
const rand = () => String(Math.random()).slice(2, 11)

// Customer B (and a stranger vendor) use the ids of customer A's records. None may be read or changed.
realDb('one user cannot reach another user\'s records', () => {
  let app
  let query
  const who = {}
  const ids = {}

  const insert = async (sql, params) => (await query(`${sql} RETURNING id`, params)).rows[0].id

  beforeAll(async () => {
    const { buildApp } = await import('../../src/app.js')
    ;({ query } = await import('../../src/config/database.js'))
    const { signAccessToken } = await import('../../src/utils/jwt.js')
    app = await buildApp()
    await app.ready()
    for (const key of ['a', 'b']) {
      const phone = `8${rand()}`
      const id = await insert('INSERT INTO users (phone, role) VALUES ($1, \'CUSTOMER\')', [phone])
      who[key] = { id, phone, token: signAccessToken({ id, phone, role: 'CUSTOMER' }) }
    }
    const a = who.a
    ids.address = await insert('INSERT INTO addresses (user_id, address_line1, city, pincode) VALUES ($1, $2, \'Kolkata\', \'700001\')', [a.id, MARK])
    ids.order = await insert(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address)
      VALUES ($1, $2, '[]', 100, 100, $3)`, [`T${rand()}`, a.id, JSON.stringify({ line: MARK })])
    ids.ticket = await insert('INSERT INTO support_tickets (ticket_number, user_id, subject, description) VALUES ($1, $2, $3, $4)', [`T${rand()}`, a.id, MARK, MARK])
    ids.sell = await insert(`INSERT INTO sell_requests (code, type, status, user_id, customer_name, customer_phone, model_name, variant, color, category, imei, qa, condition, base_price, quote, expected_price)
      VALUES ($1, 'SELL_TO_AB', 'PENDING', $2, $3, $4, $6, '128', 'Black', 'Smartphone', $5, '{}', 'GOOD', 1000, 1000, 1000)`,
    [`S-${rand()}`, a.id, MARK, a.phone, `35${rand()}1234`, MARK])
    ids.repair = await insert('INSERT INTO repair_requests (code, channel, customer_name, customer_phone, user_id) VALUES ($1, \'B2C\', $2, $3, $4)', [`R-${rand()}`, MARK, a.phone, a.id])
    ids.refund = await insert(`INSERT INTO refund_requests (order_id, customer_id, scope, reason, refund_destination, computed_amount)
      VALUES ($1, $2, 'FULL_ORDER', $3, 'WALLET', 100)`, [ids.order, a.id, MARK])
    ids.notification = await insert('INSERT INTO notifications (user_id, title, body) VALUES ($1, $2, $3)', [a.id, MARK, MARK])
  })
  afterAll(async () => { await app?.close() })

  const X = '00000000-0000-4000-8000-000000000000'
  const attacks = () => [
    ['PUT', `/addresses/${ids.address}`, { address_line1: 'taken' }],
    ['PUT', `/addresses/${ids.address}/default`],
    ['DELETE', `/addresses/${ids.address}`],
    ['GET', `/orders/${ids.order}`],
    ['GET', `/orders/${ids.order}/invoice`],
    ['GET', `/orders/${ids.order}/shipments`],
    ['POST', `/orders/${ids.order}/cancel`, { reason: 'x' }],
    ['POST', `/orders/${ids.order}/reorder`],
    ['POST', `/orders/${ids.order}/balance/razorpay/order`, {}],
    ['POST', `/orders/${ids.order}/balance/wallet`, {}],
    ['GET', `/refund-requests/${ids.refund}`],
    ['GET', `/refund-requests/order/${ids.order}`],
    ['POST', `/refund-requests/${ids.refund}/cancel`, {}],
    ['GET', `/support/tickets/${ids.ticket}`],
    ['POST', `/support/tickets/${ids.ticket}/messages`, { body: 'hi' }],
    ['GET', `/sell-requests/${ids.sell}`],
    ['GET', `/sell-requests/${ids.sell}/offers`],
    ['GET', `/sell-requests/${ids.sell}/threads`],
    ['GET', `/sell-requests/${ids.sell}/threads/${X}`],
    ['GET', `/sell-requests/${ids.sell}/journey`],
    ['POST', `/sell-requests/${ids.sell}/cancel`, {}],
    ['POST', `/sell-requests/${ids.sell}/seller-id`, {}],
    ['GET', `/repairs/${ids.repair}`],
    ['GET', `/repairs/${ids.repair}/offers`],
    ['GET', `/repairs/${ids.repair}/messages`],
    ['GET', `/repairs/${ids.repair}/tracking`],
    ['GET', `/repairs/${ids.repair}/pickup-label.pdf`],
    ['GET', `/repairs/${ids.repair}/pay`],
    ['POST', `/repairs/${ids.repair}/cancel`, {}],
    ['PATCH', `/notifications/${ids.notification}/read`],
    ['DELETE', `/notifications/${ids.notification}`],
  ]

  const call = (as, method, url, payload) =>
    app.inject({ method, url: `/api/v1${url}`, payload, headers: { authorization: `Bearer ${who[as].token}` } })

  const snapshot = async () => JSON.stringify(await Promise.all(
    ['addresses', 'orders', 'support_tickets', 'sell_requests', 'repair_requests', 'refund_requests', 'notifications']
      .map(async (t) => (await query(`SELECT * FROM ${t} WHERE ${t === 'orders' || t === 'refund_requests' ? 'customer_id' : 'user_id'} = $1`, [who.a.id])).rows)))

  it('the owner can read them (the test data is reachable)', async () => {
    for (const url of [`/orders/${ids.order}`, `/support/tickets/${ids.ticket}`, `/sell-requests/${ids.sell}`, `/repairs/${ids.repair}`]) {
      const res = await call('a', 'GET', url)
      expect([url, res.statusCode]).toEqual([url, 200])
    }
  })

  it('another customer gets nothing and changes nothing', async () => {
    const before = await snapshot()
    const leaks = []
    for (const [method, url, payload] of attacks()) {
      const res = await call('b', method, url, payload)
      const empty = res.statusCode < 300 && !res.body.includes(MARK)
      if (res.body.includes(MARK) || (res.statusCode < 300 && !(empty && method === 'GET'))) leaks.push(`${res.statusCode} ${method} ${url}`)
      else if (res.statusCode >= 500 && !res.body.includes('PAYMENTS_UNAVAILABLE')) leaks.push(`${res.statusCode} ${method} ${url}`)
    }
    expect(await snapshot()).toBe(before)
    expect(leaks).toEqual([])
  })
})
