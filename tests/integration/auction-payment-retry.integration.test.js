/**
 * Auction winner pays online, the payment fails / is abandoned → the winner can pay again at the AUCTION amount due
 * (₹10,000 bid − ₹10 fee credit = ₹9,990), never at the product's shop price. Real Postgres + Redis.
 *
 *   AUCRETRY_TEST_DB=1 REDIS_PORT=6399 DB_HOST=localhost DB_PORT=5499 DB_NAME=… DB_USER=… DB_PASSWORD=… LOG_LEVEL=error \
 *   npx vitest run tests/integration/auction-payment-retry.integration.test.js
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const d = process.env.AUCRETRY_TEST_DB ? describe : describe.skip

d('auction payment retry (real database)', () => {
  let q, pool, svc, redis, orders, stockRepo, getClient
  const U = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const one = async (sql, p) => (await q(sql, p)).rows[0]

  beforeAll(async () => {
    Object.assign(process.env, { JWT_ACCESS_SECRET: 'x'.repeat(64), JWT_REFRESH_SECRET: 'y'.repeat(64), NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000' })
    const db = await import('../../src/config/database.js')
    q = db.query; pool = db.pool; getClient = db.getClient
    svc = {
      admin: await import('../../src/modules/auctions/auction-admin.service.js'),
      bid: await import('../../src/modules/auctions/auction-bidding.service.js'),
      settle: await import('../../src/modules/auctions/auction-settlement.service.js'),
      checkout: await import('../../src/modules/auctions/auction-checkout.service.js'),
      shared: await import('../../src/modules/auctions/auction.shared.js'),
    }
    const { OrdersService } = await import('../../src/modules/orders/orders.service.js')
    const { OrdersRepository } = await import('../../src/modules/orders/orders.repository.js')
    orders = new OrdersService(new OrdersRepository(), null, {})
    stockRepo = new (await import('../../src/modules/shop-products/shop-products.repository.js')).ShopProductsRepository()
    redis = (await import('../../src/config/redis.js')).redis

    U.adminUser = await one(`INSERT INTO users (phone, name, role) VALUES ($1,'Admin','ADMIN') RETURNING id`, ['9' + rand()])
    U.admin = { kind: 'ADMIN', userId: U.adminUser.id, vendorId: null }
    const mkVendor = async (name) => {
      const v = await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, 'ar-' + rand(), `a${rand()}@t.io`, '63' + rand()])
      const user = await one(`INSERT INTO users (phone, name, role) VALUES ($1,$2,'CUSTOMER') RETURNING id`, ['6' + rand(), name + ' owner'])
      await q(`INSERT INTO vendor_users (vendor_id, user_id, role, is_active) VALUES ($1,$2,'VENDOR_OWNER',true)`, [v.id, user.id])
      await q(`INSERT INTO wallets (user_id, balance) VALUES ($1, 500000) ON CONFLICT (user_id) DO UPDATE SET balance = 500000`, [user.id])
      return { id: v.id, userId: user.id }
    }
    U.seller = await mkVendor('Seller V')
    U.buyer = await mkVendor('Buyer V')
    // the B2B winner has no address book: delivery goes to the business address on the profile
    await q(`INSERT INTO vendor_profiles (vendor_id, address_line1, city, state, pincode) VALUES ($1,'12 Trade Rd','Kolkata','West Bengal','700020')`, [U.buyer.id])
    U.shop = await one(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, commission_rate, is_active)
      VALUES ('Seller Shop',$1,$2,'1 St','Kolkata','West Bengal','700001',22.5,88.3,$3,10,true) RETURNING id`, ['ars-' + rand(), 'R' + rand().slice(0, 6), U.seller.id])
    U.customer = (await one(`INSERT INTO users (phone, name, role) VALUES ($1,'Retail Customer','CUSTOMER') RETURNING id`, ['8' + rand()])).id
    U.address = (await one(`INSERT INTO addresses (user_id, address_line1, city, state, pincode, is_default) VALUES ($1,'1 Road','Kolkata','West Bengal','700001',true) RETURNING id`, [U.customer])).id
    await q(`INSERT INTO wallets (user_id, balance) VALUES ($1, 500000) ON CONFLICT (user_id) DO UPDATE SET balance = 500000`, [U.customer])
  })

  afterAll(async () => { await redis?.quit().catch(() => {}); await pool?.end().catch(() => {}) })

  beforeEach(async () => {
    await q('DELETE FROM auctions')
    await redis.flushdb()
    await q(`UPDATE auction_settings SET enabled = TRUE, loser_fee_refund_pct = 0, vendor_fee_share_pct = 50, vendor_auctions_require_approval = TRUE,
             bid_rate_limit_per_minute = 1000, blocked_states = '{}' WHERE id = TRUE`)
    svc.shared.invalidateSettingsCache()
  })

  // shop price ₹50,000 — the wrong number the old "Try payment again" used
  const makeProduct = async (stock) => {
    const { rows: [p] } = await q(`INSERT INTO products (name, slug, price, owner_type, owner_vendor_id, is_active) VALUES ('Phone',$1,50000,'VENDOR',$2,true) RETURNING id`, ['ar-' + rand(), U.seller.id])
    const { rows: [sp] } = await q(`INSERT INTO shop_products (shop_id, product_id, price, stock_quantity, is_available) VALUES ($1,$2,50000,$3,true) RETURNING id`, [U.shop.id, p.id, stock])
    return { productId: p.id, shopProductId: sp.id }
  }
  const stockOf = async (id) => Number((await q('SELECT stock_quantity FROM shop_products WHERE id = $1', [id])).rows[0].stock_quantity)
  const walletOf = async (uid) => Number((await q('SELECT balance FROM wallets WHERE user_id = $1', [uid])).rows[0].balance)
  const join = (uid, id) => svc.bid.register(uid, id, { consent: true, ip: '10.0.0.1' })
  const bid = (uid, id, amount) => svc.bid.placeBid(uid, id, { maxAmount: amount, ip: '10.0.0.1', userAgent: 'vitest' })
  const finish = async (id) => { await q(`UPDATE auctions SET starts_at = NOW() - INTERVAL '3 hours', ends_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [id]); await svc.settle.closeEndedAuctions() }
  const mine = async (uid, id) => (await svc.bid.getPublic(uid, id)).my
  const mineList = async (uid, id) => (await svc.bid.mine(uid, { tab: 'won' })).data.find((x) => x.id === id)?.my
  const orderRow = async (id) => one('SELECT id, status, payment_status, total_payable, wallet_amount, wallet_debited, auction_id FROM orders WHERE id = $1', [id])
  const events = async (id) => (await q('SELECT event_type FROM auction_events WHERE auction_id = $1', [id])).rows.map((r) => r.event_type)

  /** win a ₹10,000 auction with a ₹10 registration fee → ₹9,990 due */
  const win = async (uid, over = {}) => {
    const prod = await makeProduct(over.quantity || 3)
    const a = await svc.admin.createAuction(U.admin, {
      productId: prod.productId, startPrice: 10000, registrationFee: 10, bidIncrement: 500,
      startsAt: new Date(Date.now() - 1000).toISOString(), durationHours: 2, ...over,
    })
    await join(uid, a.id)
    await bid(uid, a.id, 10000)
    await finish(a.id)
    const row = await one('SELECT status, winner_id, amount_due, fee_credit, winning_bid FROM auctions WHERE id = $1', [a.id])
    expect(row).toMatchObject({ status: 'AWAITING_PAYMENT', winner_id: uid })
    expect(Number(row.winning_bid)).toBe(10000); expect(Number(row.fee_credit)).toBe(10); expect(Number(row.amount_due)).toBe(9990)
    return { prod, id: a.id, qty: over.quantity || 1 }
  }

  const runScenario = async ({ uid, addressId, over, label }) => {
    const { prod, id, qty } = await win(uid, over)
    const reserved = await stockOf(prod.shopProductId)           // taken off sale once, when the auction was scheduled
    const walletBefore = await walletOf(uid)

    // 1. pay online → order at the auction amount due
    const first = await svc.checkout.checkout(uid, id, { addressId, paymentMethod: 'ONLINE' })
    expect(first).toMatchObject({ paid: false, payment_required: true, amount_due: 9990 })
    expect(Number((await orderRow(first.order_id)).total_payable)).toBe(9990)
    expect(await stockOf(prod.shopProductId)).toBe(reserved)

    // 2. still pending + unpaid → the same order resumes, no duplicate
    const resumed = await svc.checkout.checkout(uid, id, { addressId, paymentMethod: 'ONLINE' })
    expect(resumed).toMatchObject({ order_id: first.order_id, payment_required: true, paid: false, amount_due: 9990, resumed: true })
    expect(Number((await one('SELECT COUNT(*) AS n FROM orders WHERE auction_id = $1', [id])).n)).toBe(1)
    expect(await mine(uid, id)).toMatchObject({ order_id: first.order_id, can_retry_payment: false })

    // 3. the payment fails / is abandoned: the app cancels the order
    const cancelled = await orders.cancelOrder(uid, first.order_id, 'Payment failed')
    expect(cancelled.order.status).toBe('CANCELLED')
    expect(await stockOf(prod.shopProductId)).toBe(reserved)    // the auction still holds the unit — NOT back on sale
    expect((await one('SELECT order_id FROM auctions WHERE id = $1', [id])).order_id).toBeNull()
    expect(await events(id)).toContain('CHECKOUT_PAYMENT_FAILED')
    for (const my of [await mine(uid, id), await mineList(uid, id)]) {
      expect(my).toMatchObject({ order_id: null, order_status: null, order_number: null, can_retry_payment: true, amount_due: 9990, is_winner: true })
    }

    // 4. sweep must neither default nor sell it while the winner can still retry
    await svc.settle.processPaymentDeadlines()
    expect((await one('SELECT status FROM auctions WHERE id = $1', [id])).status).toBe('AWAITING_PAYMENT')

    // 5. retry online: fresh order at ₹9,990 (not ₹50,000)
    const second = await svc.checkout.checkout(uid, id, { addressId, paymentMethod: 'ONLINE', expectedAmount: 9990 })
    expect(second.order_id).not.toBe(first.order_id)
    expect(Number((await orderRow(second.order_id)).total_payable)).toBe(9990)
    expect(second).toMatchObject({ amount_due: 9990, paid: false, payment_required: true })

    // 6. Another failure, this time the order is cancelled elsewhere (admin path restores the unit and keeps the link):
    //    the account must still read "pay again", and the retry must not leave a sellable unit.
    {
      const client = await getClient()
      try {
        await client.query('BEGIN')
        await client.query(`UPDATE orders SET status = 'CANCELLED', payment_status = 'FAILED' WHERE id = $1`, [second.order_id])
        await stockRepo.restoreStockForCancelledOrder(client, { orderId: second.order_id, items: await new (await import('../../src/modules/orders/orders.repository.js')).OrdersRepository().getOrderItems(second.order_id), source: 'API' })
        await client.query('COMMIT')
      } finally { client.release() }
    }
    expect(await stockOf(prod.shopProductId)).toBe(reserved + qty)
    expect((await one('SELECT order_id FROM auctions WHERE id = $1', [id])).order_id).toBe(second.order_id)   // link still set
    expect(await mine(uid, id)).toMatchObject({ order_id: null, order_status: null, order_number: null, can_retry_payment: true })

    // 7. wallet pay completes: new order, auction SOLD, stock down ONCE overall
    const third = await svc.checkout.checkout(uid, id, { addressId, paymentMethod: 'WALLET', expectedAmount: 9990 })
    expect(third).toMatchObject({ paid: true, amount_due: 9990 })
    expect(third.order_id).not.toBe(second.order_id)
    const o3 = await orderRow(third.order_id)
    expect(o3).toMatchObject({ payment_status: 'PAID', wallet_debited: true, auction_id: id })
    expect(Number(o3.wallet_amount)).toBe(9990)
    expect((await one('SELECT status, order_id FROM auctions WHERE id = $1', [id]))).toMatchObject({ status: 'SOLD', order_id: third.order_id })
    expect(await stockOf(prod.shopProductId)).toBe(reserved)
    expect(await walletOf(uid)).toBe(walletBefore - 9990)       // charged once; the fee credit is not applied twice
    expect(await events(id)).toContain('CHECKOUT_RETRY')

    // 8. a dead/cancelled order is not counted as revenue; only the paid one has a live seller slice
    const live = await q(`SELECT so.order_id FROM seller_orders so WHERE so.status <> 'CANCELLED' AND so.order_id = ANY($1::uuid[])`, [[first.order_id, second.order_id, third.order_id]])
    expect(live.rows.map((r) => r.order_id)).toEqual([third.order_id])

    // 9. "Try payment again" on an auction order must not re-add the product at its shop price
    await expect(orders.reorder(uid, first.order_id)).rejects.toMatchObject({ code: 'AUCTION_ORDER_NO_REORDER', statusCode: 409 })
    await expect(orders.reorder(uid, third.order_id)).rejects.toMatchObject({ code: 'AUCTION_ORDER_NO_REORDER', statusCode: 409 })

    // 10. order payloads carry auction_id
    expect((await orders.getOrderById(third.order_id)).auction_id).toBe(id)
    expect((await orders.listOrders({ customerId: uid })).every((o) => o.auction_id === id)).toBe(true)
    expect((await orders.repository.findByIdAndUser(third.order_id, uid)).auctionId).toBe(id)
    void label
  }

  it('B2C: online payment fails → Pay again shows, resumes, retries at ₹9,990, wallet pay completes, stock once', async () => {
    await runScenario({ uid: U.customer, addressId: U.address, over: { quantity: 1 }, label: 'b2c' })
  })

  it('B2B: vendor winner (business address path) retries at ₹9,990 and completes', async () => {
    await runScenario({ uid: U.buyer.userId, addressId: undefined, over: { audience: 'B2B', quantity: 2 }, label: 'b2b' })
  })

  it('the sweep releases a dead linked order without defaulting while the deadline is open, and defaults after it', async () => {
    const { prod, id } = await win(U.customer)
    const reserved = await stockOf(prod.shopProductId)
    const r = await svc.checkout.checkout(U.customer, id, { addressId: U.address, paymentMethod: 'ONLINE' })
    await q(`UPDATE orders SET payment_status = 'FAILED' WHERE id = $1`, [r.order_id])      // webhook payment.failed: status stays ORDER_PLACED
    expect(await mine(U.customer, id)).toMatchObject({ order_id: null, can_retry_payment: true })
    const res = await svc.settle.processPaymentDeadlines()
    expect(res.released).toBe(1)
    expect((await one('SELECT status, order_id FROM auctions WHERE id = $1', [id]))).toMatchObject({ status: 'AWAITING_PAYMENT', order_id: null })
    expect((await orderRow(r.order_id)).status).toBe('CANCELLED')
    expect(await stockOf(prod.shopProductId)).toBe(reserved)
    await q(`UPDATE auctions SET payment_deadline = NOW() - INTERVAL '1 minute' WHERE id = $1`, [id])
    await expect(svc.checkout.checkout(U.customer, id, { addressId: U.address, paymentMethod: 'ONLINE' })).rejects.toMatchObject({ code: 'DEADLINE_PASSED' })
  })

  it('a paid order still blocks a second checkout (ORDER_EXISTS)', async () => {
    const { id } = await win(U.customer)
    await svc.checkout.checkout(U.customer, id, { addressId: U.address, paymentMethod: 'WALLET' })
    await expect(svc.checkout.checkout(U.customer, id, { addressId: U.address, paymentMethod: 'WALLET' })).rejects.toMatchObject({ code: expect.stringMatching(/ORDER_EXISTS|INVALID_STATE/) })
  })

  it('a normal (non-auction) order reports auction_id null', async () => {
    const { rows: [o] } = await q(`INSERT INTO orders (order_number, customer_id, status, items, delivery_address, subtotal, total_payable, payment_method, payment_status) VALUES ($1,$2,'ORDER_PLACED','[]'::jsonb,'{}'::jsonb,10,10,'ONLINE','PENDING') RETURNING id`, ['NA-' + rand(), U.customer])
    expect((await orders.getOrderById(o.id)).auction_id).toBeNull()
    await expect(orders.reorder(U.customer, o.id)).resolves.toBeTruthy()
    await q('DELETE FROM orders WHERE id = $1', [o.id])
  })
})
