/**
 * Partial payment on auctions — same module/behaviour as products (per-auction switch + PERCENT/FLAT + value).
 * Bid ₹10,000, registration fee ₹10 → amount due ₹9,990. 20% → advance ₹1,998, balance ₹7,992.
 * Real Postgres + Redis; Razorpay stubbed.
 *
 *   AUCPART_TEST_DB=1 REDIS_PORT=6399 DB_HOST=localhost DB_PORT=5499 DB_NAME=… DB_USER=… DB_PASSWORD=… LOG_LEVEL=error \
 *   npx vitest run tests/integration/auction-partial-payment.integration.test.js
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const d = process.env.AUCPART_TEST_DB ? describe : describe.skip

d('auction partial payment (real database)', () => {
  let q, pool, svc, redis, payments, balance, rz
  const U = {}
  const R = { seq: 0, run: Math.random().toString(36).slice(2, 8) }
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const one = async (sql, p) => (await q(sql, p)).rows[0]
  const setGlobal = (key, v) => q(`INSERT INTO app_settings (key, value) VALUES ($1, to_jsonb($2::boolean)) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, v])

  beforeAll(async () => {
    Object.assign(process.env, {
      JWT_ACCESS_SECRET: 'x'.repeat(64), JWT_REFRESH_SECRET: 'y'.repeat(64), NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000',
      RAZORPAY_KEY_ID: 'rzp_test_stub', RAZORPAY_KEY_SECRET: 'stub_secret_value',
    })
    const db = await import('../../src/config/database.js')
    q = db.query; pool = db.pool
    svc = {
      admin: await import('../../src/modules/auctions/auction-admin.service.js'),
      bid: await import('../../src/modules/auctions/auction-bidding.service.js'),
      settle: await import('../../src/modules/auctions/auction-settlement.service.js'),
      checkout: await import('../../src/modules/auctions/auction-checkout.service.js'),
      shared: await import('../../src/modules/auctions/auction.shared.js'),
    }
    const { PaymentsService } = await import('../../src/modules/payments/payments.service.js')
    const { PaymentsRepository } = await import('../../src/modules/payments/payments.repository.js')
    payments = new PaymentsService(new PaymentsRepository(), null)
    balance = (await import('../../src/modules/partial-payment/order-balance.service.js')).orderBalance
    rz = (await import('../../src/config/razorpay.js')).razorpay
    rz.orders.create = async (b) => ({ id: `order_aucpart_${R.run}_${++R.seq}`, ...b })
    redis = (await import('../../src/config/redis.js')).redis

    U.adminUser = await one(`INSERT INTO users (phone, name, role) VALUES ($1,'Admin','ADMIN') RETURNING id`, ['9' + rand()])
    U.admin = { kind: 'ADMIN', userId: U.adminUser.id, vendorId: null }
    const mkVendor = async (name) => {
      const v = await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, 'ap-' + rand(), `a${rand()}@t.io`, '63' + rand()])
      const user = await one(`INSERT INTO users (phone, name, role) VALUES ($1,$2,'CUSTOMER') RETURNING id`, ['6' + rand(), name + ' owner'])
      await q(`INSERT INTO vendor_users (vendor_id, user_id, role, is_active) VALUES ($1,$2,'VENDOR_OWNER',true)`, [v.id, user.id])
      await q(`INSERT INTO wallets (user_id, balance) VALUES ($1, 500000) ON CONFLICT (user_id) DO UPDATE SET balance = 500000`, [user.id])
      return { id: v.id, userId: user.id }
    }
    U.seller = await mkVendor('Seller V')
    U.buyer = await mkVendor('Buyer V')
    await q(`INSERT INTO vendor_profiles (vendor_id, address_line1, city, state, pincode) VALUES ($1,'12 Trade Rd','Kolkata','West Bengal','700020')`, [U.buyer.id])
    U.sellerActor = { kind: 'VENDOR', userId: U.seller.userId, vendorId: U.seller.id }
    U.shop = await one(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, commission_rate, is_active)
      VALUES ('Seller Shop',$1,$2,'1 St','Kolkata','West Bengal','700001',22.5,88.3,$3,10,true) RETURNING id`, ['aps-' + rand(), 'P' + rand().slice(0, 6), U.seller.id])
    U.customer = (await one(`INSERT INTO users (phone, name, role) VALUES ($1,'Retail Customer','CUSTOMER') RETURNING id`, ['8' + rand()])).id
    U.address = (await one(`INSERT INTO addresses (user_id, address_line1, city, state, pincode, is_default) VALUES ($1,'1 Road','Kolkata','West Bengal','700001',true) RETURNING id`, [U.customer])).id
  })

  afterAll(async () => { await setGlobal('partial_payment_enabled', true); await redis?.quit().catch(() => {}); await pool?.end().catch(() => {}) })

  beforeEach(async () => {
    await q('DELETE FROM auctions')
    await redis.flushdb()
    await setGlobal('partial_payment_enabled', true)
    await q(`UPDATE wallets SET balance = 500000 WHERE user_id = ANY($1::uuid[])`, [[U.customer, U.buyer.userId]])
    await q(`INSERT INTO wallets (user_id, balance) VALUES ($1, 500000) ON CONFLICT (user_id) DO UPDATE SET balance = 500000`, [U.customer])
    await q(`UPDATE auction_settings SET enabled = TRUE, loser_fee_refund_pct = 0, vendor_fee_share_pct = 50, vendor_auctions_require_approval = FALSE,
             bid_rate_limit_per_minute = 1000, blocked_states = '{}' WHERE id = TRUE`)
    svc.shared.invalidateSettingsCache()
  })

  const makeProduct = async (sp = {}) => {
    const { rows: [p] } = await q(`INSERT INTO products (name, slug, price, owner_type, owner_vendor_id, is_active) VALUES ('Phone',$1,50000,'VENDOR',$2,true) RETURNING id`, ['ap-' + rand(), U.seller.id])
    const { rows: [s] } = await q(`INSERT INTO shop_products (shop_id, product_id, price, stock_quantity, is_available, cod_eligible, partial_payment_enabled, partial_type, partial_value)
      VALUES ($1,$2,50000,5,true,$3,$4,$5,$6) RETURNING id`, [U.shop.id, p.id, sp.cod ?? true, !!sp.partial, sp.type || 'PERCENT', sp.value || 0])
    return { productId: p.id, shopProductId: s.id }
  }
  const join = (uid, id) => svc.bid.register(uid, id, { consent: true, ip: '10.0.0.1' })
  const bid = (uid, id, amount) => svc.bid.placeBid(uid, id, { maxAmount: amount, ip: '10.0.0.1', userAgent: 'vitest' })
  const finish = async (id) => { await q(`UPDATE auctions SET starts_at = NOW() - INTERVAL '3 hours', ends_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [id]); await svc.settle.closeEndedAuctions() }
  const mine = async (uid, id) => (await svc.bid.getPublic(uid, id)).my
  const walletOf = async (uid) => Number((await q('SELECT balance FROM wallets WHERE user_id = $1', [uid])).rows[0].balance)
  const orderRow = (id) => one('SELECT status, payment_status, payment_plan, total_payable, wallet_amount, wallet_debited, advance_amount, amount_paid, amount_due FROM orders WHERE id = $1', [id])
  const aucRow = (id) => one('SELECT status, order_id, partial_payment_enabled, partial_type, partial_value FROM auctions WHERE id = $1', [id])

  const create = async (over = {}, { product = {}, actor = U.admin } = {}) => {
    const prod = await makeProduct(product)
    const a = await svc.admin.createAuction(actor, {
      productId: prod.productId, startPrice: 10000, registrationFee: 10, bidIncrement: 500,
      startsAt: new Date(Date.now() - 1000).toISOString(), durationHours: 2, ...over,
    })
    return { prod, a }
  }
  const win = async (uid, over = {}, opts = {}) => {
    const { prod, a } = await create(over, opts)
    await join(uid, a.id); await bid(uid, a.id, 10000); await finish(a.id)
    expect((await aucRow(a.id)).status).toBe('AWAITING_PAYMENT')
    return { prod, id: a.id, created: a }
  }
  /** the winner pays the advance online: Razorpay order for the advance only, then the verified-payment finaliser */
  const payAdvanceOnline = async (uid, orderId, advance) => {
    const c = await payments.createPaymentOrder(uid, orderId)
    expect(c.success).toBe(true)
    expect(c.data.amount).toBe(advance)               // Razorpay is asked for the advance only
    const done = await payments.completeVerifiedPayment(c.data.razorpayOrderId, { razorpayPaymentId: `pay_${R.run}_${++R.seq}`, method: 'upi' })
    expect(done.skipped).toBeFalsy()
    expect(done.success).toBe(true)
  }

  const scenario = async (uid, over = {}) => {
    const addr = over.audience === 'B2B' ? undefined : U.address
    // ── online advance ──
    const w1 = await win(uid, { partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 20, ...over })
    expect(w1.created).toMatchObject({ partial_payment_enabled: true, partial_type: 'PERCENT', partial_value: 20 })
    expect(await mine(uid, w1.id)).toMatchObject({ amount_due: 9990, partial_advance: 1998, partial_balance: 7992 })
    const pub = await svc.bid.getPublic(uid, w1.id)
    expect(pub).toMatchObject({ partial_payment_enabled: true, partial_type: 'PERCENT', partial_value: 20 })

    // price guard on the advance
    await expect(svc.checkout.checkout(uid, w1.id, { addressId: addr, paymentMethod: 'ONLINE', partial: true, expectedAdvance: 1000 })).rejects.toMatchObject({ code: 'PRICE_CHANGED' })
    const c1 = await svc.checkout.checkout(uid, w1.id, { addressId: addr, paymentMethod: 'ONLINE', partial: true, expectedAmount: 9990, expectedAdvance: 1998 })
    expect(c1).toMatchObject({ partial: true, advance_paid_now: 1998, balance_due: 7992, amount_due: 9990, paid: false, payment_required: true })
    expect(await orderRow(c1.order_id)).toMatchObject({ payment_plan: 'PARTIAL', payment_status: 'PENDING' })
    expect(Number((await orderRow(c1.order_id)).advance_amount)).toBe(1998)
    // dead-order logic: nothing paid + still pending → resume the same partial order
    const again = await svc.checkout.checkout(uid, w1.id, { addressId: addr, paymentMethod: 'ONLINE', partial: true })
    expect(again).toMatchObject({ order_id: c1.order_id, resumed: true, partial: true, advance_paid_now: 1998, balance_due: 7992 })
    expect((await svc.settle.processPaymentDeadlines()).released).toBe(0)

    await payAdvanceOnline(uid, c1.order_id, 1998)
    const afterAdv = await orderRow(c1.order_id)
    expect(afterAdv).toMatchObject({ payment_plan: 'PARTIAL', payment_status: 'PARTIALLY_PAID' })
    expect(Number(afterAdv.amount_paid)).toBe(1998); expect(Number(afterAdv.amount_due)).toBe(7992)
    // advance paid = winner paid: the sweep marks the auction SOLD
    expect((await svc.settle.processPaymentDeadlines()).sold).toBe(1)
    expect(await aucRow(w1.id)).toMatchObject({ status: 'SOLD', order_id: c1.order_id })
    // the payload the apps read
    const { OrdersRepository } = await import('../../src/modules/orders/orders.repository.js')
    const payload = await new OrdersRepository().findByIdAndUser(c1.order_id, uid)
    expect(payload).toMatchObject({ paymentPlan: 'PARTIAL', amountDue: 7992, balance_due: 7992, amountPaid: 1998 })

    // pay the balance in the app (wallet)
    const before = await walletOf(uid)
    expect(await balance.payWithWallet(uid, c1.order_id)).toMatchObject({ balancePaid: true, amount: 7992 })
    expect(await walletOf(uid)).toBe(before - 7992)
    const paid = await orderRow(c1.order_id)
    expect(paid).toMatchObject({ payment_status: 'PAID' }); expect(Number(paid.amount_due)).toBe(0); expect(Number(paid.amount_paid)).toBe(9990)

    // ── wallet advance ──
    const w2 = await win(uid, { partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 20, ...over })
    const w0 = await walletOf(uid)
    const c2 = await svc.checkout.checkout(uid, w2.id, { addressId: addr, paymentMethod: 'WALLET', partial: true, expectedAdvance: 1998 })
    expect(c2).toMatchObject({ partial: true, paid: true, advance_paid_now: 1998, balance_due: 7992, amount_due: 9990 })
    expect(await walletOf(uid)).toBe(w0 - 1998)
    const o2 = await orderRow(c2.order_id)
    expect(o2).toMatchObject({ payment_plan: 'PARTIAL', payment_status: 'PARTIALLY_PAID', wallet_debited: true })
    expect(Number(o2.amount_paid)).toBe(1998); expect(Number(o2.amount_due)).toBe(7992); expect(Number(o2.total_payable)).toBe(7992)
    expect((await aucRow(w2.id)).status).toBe('SOLD')                                  // immediately, no sweep needed
    // balance in the app: Razorpay path starts too
    const rzpO = await balance.razorpayOrder(uid, c2.order_id)
    expect(rzpO).toBeTruthy()
    expect(await balance.payWithWallet(uid, c2.order_id)).toMatchObject({ amount: 7992 })
    expect(await orderRow(c2.order_id)).toMatchObject({ payment_status: 'PAID' })
    // the seller's slice is untouched by the plan: payable still follows the full winning bid
    const so = await one('SELECT item_subtotal, status FROM seller_orders WHERE order_id = $1', [c2.order_id])
    expect(Number(so.item_subtotal)).toBe(10000)
  }

  it('B2C: 20% partial — advance online then balance in app; advance by wallet then balance in app', async () => { await scenario(U.customer) })

  it('B2B: vendor winner, same partial flow', async () => { await scenario(U.buyer.userId, { audience: 'B2B', quantity: 1 }) })

  it('FLAT type: ₹2,500 per unit, capped; advance ₹2,500, balance ₹7,490', async () => {
    const w = await win(U.customer, { partialPaymentEnabled: true, partialType: 'FLAT', partialValue: 2500 })
    expect(await mine(U.customer, w.id)).toMatchObject({ partial_advance: 2500, partial_balance: 7490 })
    const c = await svc.checkout.checkout(U.customer, w.id, { addressId: U.address, paymentMethod: 'WALLET', partial: true })
    expect(c).toMatchObject({ partial: true, advance_paid_now: 2500, balance_due: 7490 })
    expect((await orderRow(c.order_id)).payment_status).toBe('PARTIALLY_PAID')
  })

  it('non-partial checkout is unchanged (full wallet / full online), and a partial auction can still be paid in full', async () => {
    const w = await win(U.customer, { partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 20 })
    const full = await svc.checkout.checkout(U.customer, w.id, { addressId: U.address, paymentMethod: 'WALLET', expectedAmount: 9990 })
    expect(full).toMatchObject({ paid: true, partial: false, advance_paid_now: 9990, balance_due: 0, amount_due: 9990 })
    expect(await orderRow(full.order_id)).toMatchObject({ payment_plan: 'FULL_ONLINE', payment_status: 'PAID' })
    expect(Number((await orderRow(full.order_id)).wallet_amount)).toBe(9990)
    const w2 = await win(U.customer)
    expect(await mine(U.customer, w2.id)).toMatchObject({ partial_advance: null, partial_balance: null })
    const o = await svc.checkout.checkout(U.customer, w2.id, { addressId: U.address, paymentMethod: 'ONLINE' })
    expect(o).toMatchObject({ partial: false, payment_required: true })
    expect(await orderRow(o.order_id)).toMatchObject({ payment_plan: 'FULL_ONLINE', payment_status: 'PENDING' })
  })

  it('switching between full and partial on a pending online order builds a fresh order (no duplicate live order)', async () => {
    const w = await win(U.customer, { partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 20 })
    const full = await svc.checkout.checkout(U.customer, w.id, { addressId: U.address, paymentMethod: 'ONLINE' })
    const part = await svc.checkout.checkout(U.customer, w.id, { addressId: U.address, paymentMethod: 'ONLINE', partial: true })
    expect(part.order_id).not.toBe(full.order_id)
    expect(part).toMatchObject({ partial: true, advance_paid_now: 1998 })
    expect((await orderRow(full.order_id)).status).toBe('CANCELLED')
    expect(Number((await one(`SELECT COUNT(*) AS n FROM seller_orders WHERE order_id = ANY($1::uuid[]) AND status <> 'CANCELLED'`, [[full.order_id, part.order_id]])).n)).toBe(1)
  })

  it('a failed online advance is dead → winner can retry the partial payment at the right amount', async () => {
    const w = await win(U.customer, { partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 20 })
    const c = await svc.checkout.checkout(U.customer, w.id, { addressId: U.address, paymentMethod: 'ONLINE', partial: true })
    await q(`UPDATE orders SET payment_status = 'FAILED' WHERE id = $1`, [c.order_id])
    expect(await mine(U.customer, w.id)).toMatchObject({ can_retry_payment: true, partial_advance: 1998, order_id: null })
    expect((await svc.settle.processPaymentDeadlines()).released).toBe(1)
    const retry = await svc.checkout.checkout(U.customer, w.id, { addressId: U.address, paymentMethod: 'WALLET', partial: true, expectedAmount: 9990 })
    expect(retry).toMatchObject({ partial: true, paid: true, advance_paid_now: 1998 })
    expect((await aucRow(w.id)).status).toBe('SOLD')
  })

  it('partial is refused when the seller did not offer it, the global switch is off, or COD is off for the product', async () => {
    const none = await win(U.customer)
    await expect(svc.checkout.checkout(U.customer, none.id, { addressId: U.address, paymentMethod: 'WALLET', partial: true })).rejects.toMatchObject({ code: 'PARTIAL_UNAVAILABLE' })

    const on = await win(U.customer, { partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 20 })
    await setGlobal('partial_payment_enabled', false)
    await expect(svc.checkout.checkout(U.customer, on.id, { addressId: U.address, paymentMethod: 'WALLET', partial: true })).rejects.toMatchObject({ code: 'PARTIAL_DISABLED' })
    expect(await mine(U.customer, on.id)).toMatchObject({ partial_advance: null, partial_balance: null })   // not offered while the switch is off
    await setGlobal('partial_payment_enabled', true)
    expect(await mine(U.customer, on.id)).toMatchObject({ partial_advance: 1998 })
    await q(`UPDATE shop_products SET cod_eligible = FALSE WHERE id = $1`, [on.prod.shopProductId])   // seller switches COD off later
    await expect(svc.checkout.checkout(U.customer, on.id, { addressId: U.address, paymentMethod: 'WALLET', partial: true })).rejects.toMatchObject({ code: 'PARTIAL_UNAVAILABLE' })
    expect(await mine(U.customer, on.id)).toMatchObject({ partial_advance: null })
    // the full price can still be paid
    expect(await svc.checkout.checkout(U.customer, on.id, { addressId: U.address, paymentMethod: 'WALLET' })).toMatchObject({ paid: true, partial: false })
  })

  describe('create / update validation', () => {
    it('vendor create: stored, shown in the public JSON and lists; update changes it; invalid values refused', async () => {
      const { a, prod } = await create({ partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 25, saveAsDraft: true })
      expect(a).toMatchObject({ partial_payment_enabled: true, partial_type: 'PERCENT', partial_value: 25 })
      const upd = await svc.admin.updateAuction(U.admin, a.id, { partialType: 'FLAT', partialValue: 1000 })
      expect(upd).toMatchObject({ partial_type: 'FLAT', partial_value: 1000, partial_payment_enabled: true })
      await svc.admin.updateAuction(U.admin, a.id, { partialType: 'PERCENT', partialValue: 25 })
      await svc.admin.submitAuction(U.sellerActor, a.id)
      const detail = await svc.bid.getPublic(U.customer, a.id)
      expect(detail).toMatchObject({ partial_payment_enabled: true, partial_type: 'PERCENT', partial_value: 25 })
      const list = await svc.bid.listPublic(U.customer, { tab: 'live', page: 1, limit: 20 })
      expect(list.data.find((x) => x.id === a.id)).toMatchObject({ partial_payment_enabled: true, partial_value: 25 })
      await svc.admin.cancel(U.admin, a.id, 'x')
      const { a: d2 } = await create({ partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 25, saveAsDraft: true })
      const off = await svc.admin.updateAuction(U.admin, d2.id, { partialPaymentEnabled: false })
      expect(off.partial_payment_enabled).toBe(false)
      expect((await svc.bid.getPublic(U.customer, d2.id).catch(() => ({ partial_value: null }))).partial_value).toBeNull()
      void prod
    })

    it('rejects a zero value, percent ≥ 100, a flat amount not below the start price, and a bad type', async () => {
      await expect(create({ partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 0 })).rejects.toMatchObject({ code: 'PARTIAL_VALUE_REQUIRED', statusCode: 422 })
      await expect(create({ partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 100 })).rejects.toMatchObject({ code: 'PARTIAL_VALUE_INVALID' })
      await expect(create({ partialPaymentEnabled: true, partialType: 'FLAT', partialValue: 10000 })).rejects.toMatchObject({ code: 'PARTIAL_VALUE_INVALID' })
      await expect(create({ partialPaymentEnabled: true, partialType: 'WEIRD', partialValue: 5 })).rejects.toMatchObject({ code: 'VALIDATION' })
      // disabled with junk is simply stored off
      const { a } = await create({ partialPaymentEnabled: false })
      expect(a.partial_payment_enabled).toBe(false)
    })

    it('refused when the global switch is off or COD is off for the product', async () => {
      await setGlobal('partial_payment_enabled', false)
      await expect(create({ partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 20 })).rejects.toMatchObject({ code: 'PARTIAL_DISABLED' })
      await setGlobal('partial_payment_enabled', true)
      await expect(create({ partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 20 }, { product: { cod: false } })).rejects.toMatchObject({ code: 'PARTIAL_UNAVAILABLE' })
    })

    it('copies the product\'s partial rule when the request omits the fields; explicit fields win; unusable product rule is ignored', async () => {
      const { a } = await create({}, { product: { partial: true, type: 'PERCENT', value: 30 } })
      expect(a).toMatchObject({ partial_payment_enabled: true, partial_type: 'PERCENT', partial_value: 30 })
      const { a: b } = await create({ partialPaymentEnabled: false }, { product: { partial: true, type: 'PERCENT', value: 30 } })
      expect(b.partial_payment_enabled).toBe(false)
      const { a: c } = await create({}, { product: { partial: true, type: 'PERCENT', value: 30, cod: false } })
      expect(c.partial_payment_enabled).toBe(false)
      const { a: e } = await create({}, {})
      expect(e.partial_payment_enabled).toBe(false)
    })

    it('partial cannot change once bidders have registered; relist keeps the rule', async () => {
      const { a } = await create({ partialPaymentEnabled: true, partialType: 'PERCENT', partialValue: 20 })
      await join(U.customer, a.id)
      await expect(svc.admin.updateAuction(U.admin, a.id, { partialValue: 50 })).rejects.toMatchObject({ code: 'PRICING_LOCKED' })
      await svc.admin.cancel(U.admin, a.id, 'test')
      const re = await svc.admin.relist(U.admin, a.id, { durationHours: 2 })
      expect(re).toMatchObject({ partial_payment_enabled: true, partial_type: 'PERCENT', partial_value: 20 })
    })
  })
})
