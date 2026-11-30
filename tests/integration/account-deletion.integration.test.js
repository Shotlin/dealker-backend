import { randomInt, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Use explicitly supplied scratch connections. Do not load credentials from the local .env.
vi.mock('../../src/config/env.js', () => ({
  env: {
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    DB_HOST: process.env.DB_HOST,
    DB_PORT: Number(process.env.DB_PORT),
    DB_NAME: process.env.DB_NAME,
    DB_USER: process.env.DB_USER,
    DB_PASSWORD: process.env.DB_PASSWORD,
    REDIS_HOST: process.env.REDIS_HOST,
    REDIS_PORT: Number(process.env.REDIS_PORT),
    REDIS_DB: Number(process.env.REDIS_DB ?? 15),
  },
}))
vi.mock('../../src/config/bullmq.js', () => ({ orderQueue: { add: vi.fn() } }))

const realDb = process.env.ACCOUNT_DELETION_TEST_DB === '1' ? describe : describe.skip

realDb('account deletion (real Postgres and Redis)', () => {
  let query, pool, redis, service, auth
  const users = []
  const products = []
  const vendors = []
  const order = async (userId, status) => (await query(
    `INSERT INTO orders (order_number, customer_id, status, payment_method, payment_status,
                         subtotal, total_payable, order_channel, items, delivery_address)
     VALUES ($1,$2,$3,'COD','PAID',100,100,'B2C','[]','{"phone":"fixture","address_line1":"fixture"}')
     RETURNING id`,
    [`DELETE-${randomUUID().slice(0, 18)}`, userId, status]
  )).rows[0].id
  const customer = async () => {
    const phone = `8${randomInt(1_000_000_000).toString().padStart(9, '0')}`
    const user = (await query(
      `INSERT INTO users (phone, name, email, fcm_token, birthday, last_location)
       VALUES ($1,'Deletion fixture',$2,'fixture-token','2000-01-01',point(1,2))
       RETURNING id, phone`,
      [phone, `${randomUUID()}@test.invalid`]
    )).rows[0]
    users.push(user.id)
    return user
  }

  beforeAll(async () => {
    const loopback = ['127.0.0.1', 'localhost', '::1']
    if (!loopback.includes(process.env.DB_HOST) || !loopback.includes(process.env.REDIS_HOST)
        || !process.env.DB_PORT || !process.env.REDIS_PORT || !process.env.DB_USER
        || !/scratch|test/i.test(process.env.DB_NAME ?? '')) {
      throw new Error('Specify loopback Postgres and Redis connections and a scratch/test database name')
    }
    ;({ query, pool } = await import('../../src/config/database.js'))
    ;({ redis } = await import('../../src/config/redis.js'))
    service = new (await import('../../src/modules/auth/account-deletion.service.js')).AccountDeletionService()
    auth = new (await import('../../src/modules/auth/auth.repository.js')).AuthRepository()
  })

  afterAll(async () => {
    try {
      if (!query) return
      for (const userId of users) {
        await redis.del(`refresh:${userId}`, `refresh:${userId}:RIDER`)
        await query('DELETE FROM account_deletion_audit WHERE user_id = $1', [userId])
        await query('DELETE FROM orders WHERE customer_id = $1', [userId])
        await query('DELETE FROM wallets WHERE user_id = $1', [userId])
        await query('DELETE FROM users WHERE id = $1', [userId])
      }
      for (const productId of products) await query('DELETE FROM products WHERE id = $1', [productId])
      for (const vendorId of vendors) await query('DELETE FROM vendors WHERE id = $1', [vendorId])
    } finally {
      await pool?.end()
      redis?.disconnect()
    }
  })

  it('erases private data, retains the delivered order and allows a fresh registration', async () => {
    const { id, phone } = await customer()
    const productId = (await query(
      "INSERT INTO products (name, slug, price) VALUES ('Fixture', $1, 100) RETURNING id",
      [`delete-${randomUUID()}`]
    )).rows[0].id
    products.push(productId)
    const orderId = await order(id, 'DELIVERED')
    await query(`INSERT INTO addresses (user_id, address_line1, city, pincode) VALUES ($1,'Fixture','Fixture','123456')`, [id])
    await query('INSERT INTO wishlist (user_id, product_id) VALUES ($1,$2)', [id, productId])
    const cartId = (await query('INSERT INTO customer_carts (customer_id) VALUES ($1) RETURNING id', [id])).rows[0].id
    await query('INSERT INTO cart_items (cart_id, product_id, quantity, unit_price) VALUES ($1,$2,1,100)', [cartId, productId])
    await redis.mset(`refresh:${id}`, 'fixture-customer-or-vendor-token', `refresh:${id}:RIDER`, 'fixture-rider-token')

    expect(await service.checkDeletion(id)).toEqual({ can_delete: true, blockers: [] })
    const result = await service.deleteAccount(id, { reason: phone, via: 'app' })
    expect(result).toMatchObject({ deleted: true })
    const tombstone = (await query('SELECT * FROM users WHERE id = $1', [id])).rows[0]
    expect(tombstone).toMatchObject({
      phone: `deleted:${id}`, deleted_at: expect.any(Date), phone_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      name: null, email: null, fcm_token: null, birthday: null, last_location: null, is_active: false,
    })
    for (const [table, column, key] of [
      ['addresses', 'user_id', id], ['wishlist', 'user_id', id],
      ['customer_carts', 'customer_id', id], ['cart_items', 'cart_id', cartId],
    ]) {
      expect((await query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [key])).rowCount).toBe(0)
    }
    expect((await query('SELECT customer_id, status, delivery_address FROM orders WHERE id = $1', [orderId])).rows[0])
      .toEqual({ customer_id: id, status: 'DELIVERED', delivery_address: {} })
    expect(await redis.mget(`refresh:${id}`, `refresh:${id}:RIDER`)).toEqual([null, null])
    expect(await auth.hasBlockedDeletedPhone(tombstone.phone_hash)).toBe(false)
    expect(await auth.findByPhone(phone)).toBeNull()
    const fresh = await auth.createUser(phone)
    users.push(fresh.id)
    expect(fresh.id).not.toBe(id)
    expect(await service.deleteAccount(id)).toEqual(result)
    const audits = (await query('SELECT result, role, requested_via, reason FROM account_deletion_audit WHERE user_id = $1', [id])).rows
    expect(audits).toEqual([{ result: 'deleted', role: 'CUSTOMER', requested_via: 'app', reason: 'provided' }])
  })

  it('returns both active-order and wallet blockers without mutating the account', async () => {
    const { id, phone } = await customer()
    await order(id, 'ORDER_PLACED')
    await query('INSERT INTO wallets (user_id, balance) VALUES ($1,25.50)', [id])
    const check = await service.checkDeletion(id)
    expect(check).toMatchObject({
      can_delete: false,
      blockers: [{ type: 'ACTIVE_ORDERS', count: 1 }, { type: 'WALLET_BALANCE', amount: 25.5 }],
    })
    await expect(service.deleteAccount(id)).rejects.toMatchObject({
      statusCode: 409, code: 'DELETION_BLOCKED', blockers: check.blockers,
    })
    expect((await query('SELECT phone, deleted_at FROM users WHERE id = $1', [id])).rows[0])
      .toEqual({ phone, deleted_at: null })
  })

  it('closes a sole-owner vendor profile and keeps the KYC record', async () => {
    const { id, phone } = await customer()
    const vendorId = (await query(`
      INSERT INTO vendors (name, slug, phone, email, status)
      VALUES ('Fixture vendor',$1,$2,$3,'ACTIVE') RETURNING id
    `, [`delete-${randomUUID()}`, phone, `${randomUUID()}@test.invalid`])).rows[0].id
    vendors.push(vendorId)
    await query("INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')", [vendorId, id])
    await query("INSERT INTO vendor_profiles (vendor_id, legal_name, latitude, longitude) VALUES ($1,'Fixture vendor',1,2)", [vendorId])
    await query("INSERT INTO vendor_bank_accounts (vendor_id, holder_name, account_number, ifsc) VALUES ($1,'Fixture','123456789','TEST0000001')", [vendorId])

    expect(await service.checkDeletion(id)).toEqual({ can_delete: true, blockers: [] })
    await expect(service.deleteAccount(id)).resolves.toMatchObject({ deleted: true })
    expect((await query('SELECT phone, is_active, status FROM vendors WHERE id = $1', [vendorId])).rows[0])
      .toEqual({ phone: `deleted:${vendorId}`, is_active: false, status: 'DEACTIVATED' })
    expect((await query('SELECT legal_name, latitude, longitude FROM vendor_profiles WHERE vendor_id = $1', [vendorId])).rows[0])
      .toEqual({ legal_name: 'Fixture vendor', latitude: null, longitude: null })
    expect((await query('SELECT 1 FROM vendor_bank_accounts WHERE vendor_id = $1', [vendorId])).rowCount).toBe(0)
  })

  it('rejects a privileged account before touching its profile', async () => {
    const { id, phone } = await customer()
    await query("UPDATE users SET role = 'ADMIN', platform_role = 'ADMIN' WHERE id = $1", [id])
    const denied = { statusCode: 403, code: 'ACCOUNT_DELETION_NOT_ALLOWED' }
    await expect(service.checkDeletion(id)).rejects.toMatchObject(denied)
    await expect(service.deleteAccount(id, { via: 'web', expectedPhone: phone })).rejects.toMatchObject(denied)
    expect((await query('SELECT phone, deleted_at FROM users WHERE id = $1', [id])).rows[0])
      .toEqual({ phone, deleted_at: null })
  })
})
