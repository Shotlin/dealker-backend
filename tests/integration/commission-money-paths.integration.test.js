/**
 * Commission audit 2026-12-19: every vendor money path takes the right commission and credits the vendor wallet exactly once.
 * Real app, real Postgres + Redis. Opt-in:
 *   MONEY_PATHS_TEST_DB=1 DB_* REDIS_* JWT_* COOKIE_SECRET SETTINGS_ENCRYPTION_KEY npx vitest run tests/integration/commission-money-paths.integration.test.js
 * Run from a copy of the backend WITHOUT a .env (src/config/env.js lets .env override these variables).
 */
import crypto from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import jwt from 'jsonwebtoken'

const d = process.env.MONEY_PATHS_TEST_DB ? describe : describe.skip

d('commission & vendor wallet money paths (real database)', () => {
  let app, q, getClient, money, settlements, commission
  const T = {}
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const RUN = rand()
  const call = async (method, url, token, payload) => {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, payload })
    let body = null; try { body = res.json() } catch { /* not json */ }
    return { status: res.statusCode, body, data: body?.data }
  }
  const login = async (phone) => {
    await call('POST', '/auth/send-otp', null, { phone })
    const r = await call('POST', '/auth/verify-otp', null, { phone, otp: '123456' })
    if (!r.data) throw new Error('login failed ' + JSON.stringify(r.body))
    return r.data.accessToken
  }
  const mkUser = async (phone, name, role = 'CUSTOMER') => {
    const { rows } = await q(`INSERT INTO users (phone, name, role, is_active) VALUES ($1,$2,$3,TRUE) RETURNING id, session_version`, [phone, name, role])
    return { id: rows[0].id, token: jwt.sign({ id: rows[0].id, role, session_version: rows[0].session_version }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1h' }) }
  }
  const mkVendor = async (name, { shopRate = 10 } = {}) => {
    const n = rand()
    const v = (await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, `mp-${n}`, `mp${n}@x.test`, `7${n}`])).rows[0].id
    const owner = await mkUser(`6${rand()}`, `${name} owner`)
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [v, owner.id])
    const shop = (await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, commission_rate, is_active)
      VALUES ($1,$2,$3,'1 St','Kolkata','West Bengal','700001',22.57,88.36,$4,$5,TRUE) RETURNING id`, [`${name} shop`, `mp-s-${n}`, `M${n.slice(0, 8)}`, v, shopRate])).rows[0].id
    return { vendorId: v, ownerId: owner.id, ownerToken: owner.token, shopId: shop }
  }
  const wallet = async (userId) => Number((await q(`SELECT COALESCE((SELECT balance FROM wallets WHERE user_id = $1), 0) AS b`, [userId])).rows[0].b)
  const ledger = async (vendorId) => Number((await q(`SELECT COALESCE(SUM(amount),0) s FROM settlement_ledger WHERE vendor_id = $1`, [vendorId])).rows[0].s)
  const saleCredits = async (userId) => (await q(
    `SELECT t.sub_type, t.amount::float AS amount, t.source_id FROM wallet_transactions t JOIN wallets w ON w.id = t.wallet_id
      WHERE w.user_id = $1 AND t.type = 'CREDIT' ORDER BY t.created_at`, [userId])).rows
  const inTx = async (fn) => {
    const c = await getClient()
    try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e } finally { c.release() }
  }

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000', ALLOW_DEMO_OTP: 'true' })
    T.custPhone = `9${rand()}`
    process.env.DEMO_OTP_PHONES = T.custPhone
    const db = await import('../../src/config/database.js')
    q = db.query; getClient = db.getClient
    app = await (await import('../../src/app.js')).buildApp()
    await app.ready()
    money = await import('../../src/modules/vendor-wallet/vendor-money.js')
    const { VendorSettlementsService } = await import('../../src/modules/vendor-settlements/vendor-settlements.service.js')
    settlements = new VendorSettlementsService()
    const { CommissionService } = await import('../../src/modules/commission/commission.service.js')
    commission = new CommissionService()
    // Same set-up as live: one GLOBAL 2% rule, shop rates as a fallback only.
    await q(`UPDATE commission_rules SET is_active = FALSE`)
    await q(`INSERT INTO commission_rules (scope, channel, commission_pct, is_active) VALUES ('GLOBAL','ALL',2,TRUE)`)
    await q(`UPDATE vendor_wallet_settings SET auto_release_from = NOW() - INTERVAL '365 days'`)
    T.admin = await mkUser(`5${rand()}`, 'Admin', 'ADMIN')
    T.v = await mkVendor('Money Seller')
    T.cust = (await q(`INSERT INTO users (phone, name, is_active) VALUES ($1,'Money Buyer',TRUE) RETURNING id`, [T.custPhone])).rows[0].id
    const cat = (await q(`INSERT INTO categories (name, slug) VALUES ('MP phones',$1) RETURNING id`, [`mp-${RUN}`])).rows[0].id
    T.product = (await q(`INSERT INTO products (name, slug, price, category_id, owner_type, owner_vendor_id, return_policy_days) VALUES ('MP Phone',$1,1000,$2,'VENDOR',$3,0) RETURNING id`, [`mp-${RUN}`, cat, T.v.vendorId])).rows[0].id
    await q(`INSERT INTO shop_products (shop_id, product_id, price, stock_quantity) VALUES ($1,$2,1000,100)`, [T.v.shopId, T.product])
    await q(`INSERT INTO user_shop_allocations (user_id, shop_id, distance_km, matched_pincode, is_primary) VALUES ($1,$2,1,'700001',TRUE)`, [T.cust, T.v.shopId])
    T.address = (await q(`INSERT INTO addresses (user_id,label,address_line1,city,state,pincode,lat,lng,is_default) VALUES ($1,'Home','12 Park St','Kolkata','West Bengal','700001',22.57,88.36,TRUE) RETURNING id`, [T.cust])).rows[0].id
    T.custToken = await login(T.custPhone)
    const mkCoupon = (code, type, absorber, shopId) => q(
      `INSERT INTO coupons (code, discount_type, discount_value, valid_from, valid_until, is_active, coupon_type, absorber, shop_id)
       VALUES ($1,'FLAT',100,NOW() - INTERVAL '1 day',NOW() + INTERVAL '30 days',TRUE,$2,$3,$4)`, [code, type, absorber, shopId])
    T.platformCode = `MPPLAT${RUN}`; T.shopCode = `MPSHOP${RUN}`
    await mkCoupon(T.platformCode, 'PLATFORM_COUPON', 'PLATFORM', null)
    await mkCoupon(T.shopCode, 'SHOP_COUPON', 'SHOP', T.v.shopId)
  }, 120000)
  afterAll(async () => { await app?.close() })

  /** Place a real ₹1,000 order for the test phone with a coupon; returns its one seller order (parcel). */
  async function checkout(couponCode) {
    await call('DELETE', '/cart', T.custToken)
    const add = await call('POST', '/cart/items', T.custToken, { productId: T.product, quantity: 1 })
    expect(add.status, JSON.stringify(add.body)).toBeLessThan(300)
    const o = await call('POST', '/orders', T.custToken, { addressId: T.address, paymentMethod: 'ONLINE', couponCode, clientOrderRef: crypto.randomUUID() })
    expect(o.status, JSON.stringify(o.body)).toBeLessThan(300)
    const orderId = o.data?.id || o.data?.order?.id || o.data?.orders?.[0]?.id || o.data?.orderId
    const parent = (await q(`SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 1`, [T.cust])).rows[0]
    if (orderId) expect([parent.id, parent.parent_order_id]).toContain(orderId)
    const so = (await q(`SELECT * FROM seller_orders WHERE order_id = $1`, [parent.id])).rows
    expect(so).toHaveLength(1)
    return { parent, so: so[0] }
  }

  /** Deliver a parcel (return window 0) and release it to the wallet, the way the delivery hook does. */
  async function deliverAndRelease(soId) {
    await q(`UPDATE seller_orders SET status = 'DELIVERED', delivered_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [soId])
    await settlements.postSellerOrderEntries(soId)
    // delivery hook, hourly sweep and a retry all at once: one credit only
    await Promise.all([money.releaseParcelIfReady(soId), money.releaseParcelIfReady(soId), money.releaseReadyParcels({ vendorId: T.v.vendorId })])
  }

  // ── Commission rule resolution ─────────────────────────────────────────

  it('a GLOBAL rule beats the shop fallback rate; a VENDOR rule beats GLOBAL; B2B follows the same rules', async () => {
    const items = [{ productId: T.product, total: 1000 }]
    const fees = await inTx((c) => commission.forCheckoutGroup(c, { vendorId: T.v.vendorId, shopCommissionRate: 10, items, discount: 0, shippingCharge: 0 }))
    expect(fees).toMatchObject({ commission: 20, effectiveRate: 2 })
    const vr = (await q(`INSERT INTO commission_rules (scope, vendor_id, channel, commission_pct, tax_pct, is_active) VALUES ('VENDOR',$1,'B2C',5,18,TRUE) RETURNING id`, [T.v.vendorId])).rows[0].id
    const f2 = await inTx((c) => commission.forCheckoutGroup(c, { vendorId: T.v.vendorId, shopCommissionRate: 10, items, discount: 0, shippingCharge: 0 }))
    expect(f2).toMatchObject({ commission: 50, tax: 9 }) // GST 18% on the commission
    const { commissionFor } = await import('../../src/modules/b2b/b2b.service.js')
    expect(await commissionFor(T.v.vendorId)).toBe(2) // the B2C-only vendor rule does not apply to B2B
    await q(`DELETE FROM commission_rules WHERE id = $1`, [vr])
  })

  // ── Retail (B2C) ──────────────────────────────────────────────────────

  it('a Dealkr-funded (PLATFORM) coupon is not taken from the seller: the discount is added back', async () => {
    const { parent, so } = await checkout(T.platformCode)
    expect(parent.coupon_absorber).toBe('PLATFORM')
    expect(Number(so.seller_discount)).toBe(100)
    expect(Number(so.platform_discount)).toBe(100)
    expect(Number(so.commission_amount)).toBe(18) // 2% of what the customer paid for the goods (₹900)
    expect(Number(so.payable_to_seller)).toBe(982) // 1000 − 18: the seller is not charged Dealkr's coupon
    const before = await wallet(T.v.ownerId)
    await deliverAndRelease(so.id)
    expect(await wallet(T.v.ownerId)).toBe(before + 982)
    T.platformSo = so.id
  })

  it('a seller-funded (SHOP) coupon stays the seller\'s discount and is labelled SHOP on the order', async () => {
    const { parent, so } = await checkout(T.shopCode)
    expect(parent.coupon_absorber).toBe('SHOP')
    expect(Number(so.seller_discount)).toBe(100)
    expect(Number(so.platform_discount)).toBe(0)
    expect(Number(so.payable_to_seller)).toBe(882) // 900 − 18
    const before = await wallet(T.v.ownerId)
    const credits = (await saleCredits(T.v.ownerId)).length
    await deliverAndRelease(so.id)
    expect(await wallet(T.v.ownerId)).toBe(before + 882)
    expect((await saleCredits(T.v.ownerId)).length).toBe(credits + 1)
    T.shopParcel = so
  })

  it('a full refund takes back exactly what the parcel earned (not gross × (1 − rate))', async () => {
    const so = T.shopParcel
    const lBefore = await ledger(T.v.vendorId)
    await q(`UPDATE orders SET payment_status = 'PAID' WHERE id = $1`, [so.order_id])
    const rr = (await q(`INSERT INTO refund_requests (order_id, customer_id, scope, reason, refund_destination, computed_amount, status)
      VALUES ($1,$2,'FULL_ORDER','Damaged','WALLET',900,'PENDING') RETURNING id`, [so.order_id, T.cust])).rows[0].id
    const r = await call('POST', `/admin/refund-requests/${rr}/refund`, T.admin.token, { refundTo: 'wallet', withoutReturn: 'Test: nothing to send back' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    // old formula: 1000 × 0.98 = 980 (₹98 more than the vendor was ever credited)
    expect(await ledger(T.v.vendorId)).toBe(Number((lBefore - 882).toFixed(2)))
    // KNOWN GAP (reported, not changed): the ₹882 already sits in the wallet; the claw-back leaves the ledger negative and
    // is netted from the vendor's next earnings rather than taken from the wallet.
    const again = await call('POST', `/admin/refund-requests/${rr}/refund`, T.admin.token, { refundTo: 'wallet', withoutReturn: 'Test: nothing to send back' })
    expect(again.status).toBe(409)
    expect(await ledger(T.v.vendorId)).toBe(Number((lBefore - 882).toFixed(2)))
  })

  it('a partial refund before release lowers the parcel payout: the wallet gets only what is left', async () => {
    const V = await mkVendor('MP Partial')
    // two lines in one parcel: ₹600 + ₹400, 2% commission → ₹980 net; refund the ₹400 line before the window ends
    const no = `MP${rand()}`
    const o = (await q(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, status, payment_method, payment_status, is_marketplace)
      VALUES ($1,$2,'[]',1000,1000,'{"pincode":"700001"}','DELIVERED','ONLINE','PAID',TRUE) RETURNING id`, [no, T.cust])).rows[0]
    const so = (await q(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status, item_subtotal, commission_rate, commission_amount, payable_to_seller, delivered_at)
      VALUES ($1,$2,$3,$4,'DELIVERED',1000,2,20,980,NOW()) RETURNING id`, [o.id, `${no}-S1`, V.vendorId, V.shopId])).rows[0]
    const items = []
    for (const amt of [600, 400]) {
      items.push((await q(`INSERT INTO order_items (order_id, seller_order_id, product_id, product_name, quantity, unit_price, subtotal)
        VALUES ($1,$2,$3,'MP Phone',1,$4,$4) RETURNING id`, [o.id, so.id, T.product, amt])).rows[0].id)
    }
    await q(`UPDATE products SET return_policy_days = 7 WHERE id = $1`, [T.product])
    await settlements.postSellerOrderEntries(so.id)
    const rr = (await q(`INSERT INTO refund_requests (order_id, customer_id, scope, items, reason, refund_destination, computed_amount, status)
      VALUES ($1,$2,'ITEMS',$3,'Wrong colour','WALLET',400,'PENDING') RETURNING id`, [o.id, T.cust, JSON.stringify([{ orderItemId: items[1], total: 400 }])])).rows[0].id
    expect((await call('POST', `/admin/refund-requests/${rr}/refund`, T.admin.token, { refundTo: 'wallet', withoutReturn: 'Test: nothing to send back' })).status).toBe(200)
    const row = (await q(`SELECT payable_to_seller FROM seller_orders WHERE id = $1`, [so.id])).rows[0]
    expect(Number(row.payable_to_seller)).toBe(588) // 980 × 0.6
    await q(`UPDATE seller_orders SET delivered_at = NOW() - INTERVAL '8 days' WHERE id = $1`, [so.id])
    const out = await money.releaseParcelIfReady(so.id)
    expect(out, JSON.stringify(out)).toMatchObject({ released: true, amount: 588 })
    expect(await wallet(V.ownerId)).toBe(588)
    expect(await ledger(V.vendorId)).toBe(0)
    await q(`UPDATE products SET return_policy_days = 0 WHERE id = $1`, [T.product])
  })

  it('a cash-on-delivery parcel the seller delivered: commission becomes a due; a refund takes back the whole cash', async () => {
    const V = await mkVendor('MP Cash')
    const no = `MP${rand()}`
    const o = (await q(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, status, payment_method, payment_status, is_marketplace)
      VALUES ($1,$2,'[]',1000,1000,'{"pincode":"700001"}','DELIVERED','COD','PAID',TRUE) RETURNING id`, [no, T.cust])).rows[0]
    const so = (await q(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status, item_subtotal, commission_rate, commission_amount, payable_to_seller, delivered_at)
      VALUES ($1,$2,$3,$4,'DELIVERED',1000,2,20,980,NOW()) RETURNING id`, [o.id, `${no}-S1`, V.vendorId, V.shopId])).rows[0]
    await q(`INSERT INTO shipments (seller_order_id, provider, status) VALUES ($1,'SELF','DELIVERED')`, [so.id])
    const l0 = await ledger(V.vendorId)
    await settlements.postSellerOrderEntries(so.id)
    await settlements.postSellerOrderEntries(so.id) // a re-run adds nothing
    expect(await ledger(V.vendorId)).toBe(l0) // 1000 − 20 − 980 cash kept by the seller
    const due = (await q(`SELECT commission_amount, commission_status FROM deal_charges WHERE section = 'PRODUCT' AND deal_id = $1`, [so.id])).rows
    expect(due).toHaveLength(1)
    expect(Number(due[0].commission_amount)).toBe(20)
    const rr = (await q(`INSERT INTO refund_requests (order_id, customer_id, scope, reason, refund_destination, computed_amount, status)
      VALUES ($1,$2,'FULL_ORDER','Not working','WALLET',1000,'PENDING') RETURNING id`, [o.id, T.cust])).rows[0].id
    expect((await call('POST', `/admin/refund-requests/${rr}/refund`, T.admin.token, { refundTo: 'wallet', withoutReturn: 'Test: nothing to send back' })).status).toBe(200)
    expect(await ledger(V.vendorId)).toBe(Number((l0 - 1000).toFixed(2))) // the seller hands back the ₹1,000 cash
    expect((await q(`SELECT commission_status FROM deal_charges WHERE section = 'PRODUCT' AND deal_id = $1`, [so.id])).rows[0].commission_status).toBe('WAIVED')
  })

  // ── Delivery charge ───────────────────────────────────────────────────

  it('the delivery charge is never taken from the seller nor added to them, whoever delivers', async () => {
    for (const [provider, earned] of [['SELF', 980], ['SHIPROCKET', 980]]) {
      const V = await mkVendor(`MP Delivery ${provider}`)
      const no = `MP${rand()}`
      const o = (await q(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address, status, payment_method, payment_status, is_marketplace)
        VALUES ($1,$2,'[]',1000,1199,'{"pincode":"700001"}','DELIVERED','ONLINE','PAID',TRUE) RETURNING id`, [no, T.cust])).rows[0]
      const so = (await q(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id, shop_id, status, item_subtotal, commission_rate, commission_amount, shipping_charge, payable_to_seller, delivered_at)
        VALUES ($1,$2,$3,$4,'DELIVERED',1000,2,20,199,980,NOW()) RETURNING id`, [o.id, `${no}-S1`, V.vendorId, V.shopId])).rows[0]
      await q(`INSERT INTO shipments (seller_order_id, provider, status) VALUES ($1,$2,'DELIVERED')`, [so.id, provider])
      await settlements.postSellerOrderEntries(so.id)
      await settlements.postSellerOrderEntries(so.id) // a re-run adds nothing
      expect(await ledger(V.vendorId), provider).toBe(earned)
      expect(Number((await q(`SELECT payable_to_seller FROM seller_orders WHERE id = $1`, [so.id])).rows[0].payable_to_seller)).toBe(earned)
      // a refund takes back exactly what was earned
      const rr = (await q(`INSERT INTO refund_requests (order_id, customer_id, scope, reason, refund_destination, computed_amount, status)
        VALUES ($1,$2,'FULL_ORDER','Damaged','WALLET',1000,'PENDING') RETURNING id`, [o.id, T.cust])).rows[0].id
      expect((await call('POST', `/admin/refund-requests/${rr}/refund`, T.admin.token, { refundTo: 'wallet', withoutReturn: 'Test: nothing to send back' })).status).toBe(200)
      expect(await ledger(V.vendorId), provider).toBe(earned - 980)
    }
  })

  // ── Repairs ───────────────────────────────────────────────────────────

  async function repair(V, { withCharge, inApp = 1000, legacyCommission = null }) {
    const id = (await q(`INSERT INTO repair_requests (code, channel, customer_name, customer_phone, status, flow, assigned_vendor_id, approved_total, commission_amount)
      VALUES ($1,'B2C','Rita','9000000000','COMPLETED','MARKETPLACE',$2,1000,$3) RETURNING id`, [`RP-${rand()}`, V.vendorId, legacyCommission])).rows[0].id
    if (inApp) {
      await q(`INSERT INTO repair_payments (request_id, kind, method, amount, idempotency_key) VALUES ($1,'BALANCE','UPI',$2,$3)`, [id, inApp, `rzp-${rand()}`])
    }
    if (withCharge) {
      await q(`INSERT INTO deal_charges (section, deal_id, vendor_id, deal_code, rules, lead_fee, lead_status, commission_base, commission_amount, commission_status)
        VALUES ('REPAIR',$1,$2,'RP','{}'::jsonb,0,'PAID',1000,20,'DUE')`, [id, V.vendorId])
    }
    return id
  }

  it('repair paid in the app: commission (deal fee) taken once, the net credited to the wallet once', async () => {
    const { payShopForRepair } = await import('../../src/modules/repairs/repairs.payout.js')
    const V = await mkVendor('MP Repair')
    const id = await repair(V, { withCharge: true })
    const before = await wallet(V.ownerId)
    const [a, b] = await Promise.all([payShopForRepair(id), payShopForRepair(id)])
    expect([a, b].filter(Boolean)).toHaveLength(1)
    expect([a, b].find(Boolean)).toMatchObject({ gross: 1000, commission: 20, net: 980 })
    expect(await wallet(V.ownerId)).toBe(Number((before + 980).toFixed(2)))
    expect(await payShopForRepair(id)).toBeNull()
    expect((await q(`SELECT commission_status FROM deal_charges WHERE deal_id = $1`, [id])).rows[0].commission_status).toBe('PAID')
    expect((await q(`SELECT COUNT(*)::int n FROM wallet_transactions WHERE sub_type = 'SALE_CREDIT' AND source_id = $1`, [id])).rows[0].n).toBe(1)
  })

  it('repair with no deal charge uses the repair\'s own commission figure; paid outside the app posts nothing', async () => {
    const { payShopForRepair } = await import('../../src/modules/repairs/repairs.payout.js')
    const V = await mkVendor('MP Repair 2')
    const id = await repair(V, { withCharge: false, legacyCommission: 100 })
    expect(await payShopForRepair(id)).toMatchObject({ gross: 1000, commission: 100, net: 900 })
    const cash = await repair(V, { withCharge: true, inApp: 0 })
    expect(await payShopForRepair(cash)).toBeNull()
    expect((await q(`SELECT commission_status FROM deal_charges WHERE deal_id = $1`, [cash])).rows[0].commission_status).toBe('DUE') // the shop pays it as a due
  })

  // ── Wholesale / demand (B2B escrow) ───────────────────────────────────

  async function b2bOrder(V, { advance = null } = {}) {
    const buyer = await mkVendor('MP Buyer')
    const req = (await q(`INSERT INTO b2b_requirements (requirement_number, title, product_name, quantity_needed, response_deadline, buyer_vendor_id, status)
      VALUES ($1,'Need phones','MP Phone',2,NOW() + INTERVAL '2 days',$2,'AWARDED') RETURNING id`, [`RQ-${rand()}`, buyer.vendorId])).rows[0].id
    const quote = (await q(`INSERT INTO b2b_quotes (requirement_id, seller_vendor_id, quantity_offered, unit_price, status) VALUES ($1,$2,2,5000,'SELECTED') RETURNING id`, [req, V.vendorId])).rows[0].id
    const o = (await q(`INSERT INTO b2b_orders (order_number, requirement_id, quote_id, buyer_vendor_id, seller_vendor_id, quantity, unit_price, subtotal, commission_percent, commission_amount, seller_payable, status, payment_status, advance_amount)
      VALUES ($1,$2,$3,$4,$5,2,5000,10000,2,200,9800,'DISPATCHED','ESCROW_HELD',$6) RETURNING *`, [`B2BO-${rand()}`, req, quote, buyer.vendorId, V.vendorId, advance])).rows[0]
    return { o, buyer }
  }

  it('wholesale order: buyer receipt releases subtotal − commission to the seller wallet once', async () => {
    const { b2b } = await import('../../src/modules/b2b/b2b.service.js')
    const V = await mkVendor('MP Wholesale')
    const { o, buyer } = await b2bOrder(V)
    const before = await wallet(V.ownerId)
    await b2b.receive(o.id, { receivedQuantity: 2, ok: true }, { vendorId: buyer.vendorId, userId: buyer.ownerId })
    await expect(b2b.receive(o.id, { receivedQuantity: 2, ok: true }, { vendorId: buyer.vendorId, userId: buyer.ownerId })).rejects.toMatchObject({ statusCode: 409 })
    expect(await wallet(V.ownerId)).toBe(Number((before + 9800).toFixed(2)))
    const row = (await q(`SELECT released_amount, status FROM b2b_orders WHERE id = $1`, [o.id])).rows[0]
    expect(row).toMatchObject({ status: 'COMPLETED' })
    expect(Number(row.released_amount)).toBe(9800)
  })

  it('part-paid wholesale order: commission on the whole order comes out of the advance; the rest is a due', async () => {
    const { b2b } = await import('../../src/modules/b2b/b2b.service.js')
    const V = await mkVendor('MP Wholesale 2')
    const { o, buyer } = await b2bOrder(V, { advance: 150 })
    await q(`UPDATE b2b_orders SET balance_due = 9850, balance_paid_at = NOW() WHERE id = $1`, [o.id])
    const before = await wallet(V.ownerId)
    await b2b.receive(o.id, { receivedQuantity: 2, ok: true, balancePaid: true }, { vendorId: buyer.vendorId, userId: buyer.ownerId })
    expect(await wallet(V.ownerId)).toBe(before) // 150 advance − 150 commission = 0 credited
    const due = (await q(`SELECT commission_amount FROM deal_charges WHERE section = 'PRODUCT' AND deal_id = $1`, [o.id])).rows
    expect(Number(due[0].commission_amount)).toBe(50) // 200 − 150
  })

  // ── Auction entry-fee share ───────────────────────────────────────────

  it('a forfeited auction fee: the vendor share is credited once', async () => {
    const { settleAsSold } = await import('../../src/modules/auctions/auction-settlement.service.js')
    const V = await mkVendor('MP Auction')
    const winner = await mkUser(`4${rand()}`, 'Winner'); const loser = await mkUser(`4${rand()}`, 'Loser')
    const a = (await q(`INSERT INTO auctions (auction_number, product_id, owner_type, title, start_price, registration_fee, starts_at, ends_at, original_ends_at, vendor_id, status, winner_id, winning_bid, fee_vendor_share_pct, loser_fee_refund_pct)
      VALUES ($1,$2,'VENDOR','Lot',1000,100,NOW() - INTERVAL '2 hours',NOW() - INTERVAL '1 hour',NOW() - INTERVAL '1 hour',$3,'AWAITING_PAYMENT',$4,1500,50,0) RETURNING *`,
    [`AU-${rand()}`, T.product, V.vendorId, winner.id])).rows[0]
    await q(`INSERT INTO auction_registrations (auction_id, user_id, bidder_no, fee_amount, status) VALUES ($1,$2,1,100,'ACTIVE'),($1,$3,2,100,'ACTIVE')`, [a.id, winner.id, loser.id])
    await inTx((c) => settleAsSold(c, a, []))
    await inTx((c) => settleAsSold(c, a, [])) // a retry finds no ACTIVE registration left
    expect(await wallet(V.ownerId)).toBe(50)
    expect((await q(`SELECT COUNT(*)::int n FROM settlement_ledger WHERE idempotency_key LIKE 'auc:%' AND vendor_id = $1`, [V.vendorId])).rows[0].n).toBe(1)
  })

  // ── Sell your phone: customer payout to the wallet ───────────────────

  it('sell payout to the wallet is credited once even when two callers release it together', async () => {
    const journey = await import('../../src/modules/sell-requests/sell-journey.service.js')
    const id = (await q(`INSERT INTO sell_requests (code, type, customer_name, customer_phone, model_name, variant, color, category, imei, qa, condition, base_price, quote, expected_price,
        user_id, stage, payout_status, payout_method, payout_amount, vendor_payment_status, vendor_held_amount, fulfilment, assigned_vendor_id, seller_id_submitted_at)
      VALUES ($1,'SELL_TO_AB','Sam','9000000000','Phone','128GB','Black','PHONE','111111111111111','{}'::jsonb,'GOOD',5000,5000,5000,
        $2,'PAYOUT_PENDING','PENDING','WALLET',1500,'HELD',1500,'PICKUP',$3,NOW()) RETURNING id`, [`SR-${rand()}`, T.cust, T.v.vendorId])).rows[0].id
    await q(`UPDATE wallet_settings SET value = '100000' WHERE key = 'wallet_max_balance'`).catch(() => {})
    await q(`UPDATE app_settings SET value = '100000' WHERE key = 'wallet_max_balance'`).catch(() => {})
    const before = await wallet(T.cust)
    const res = await Promise.allSettled([journey.releasePayout(null, id, { system: true }), journey.releasePayout(null, id, { system: true })])
    expect(res.filter((r) => r.status === 'rejected').map((r) => r.reason?.message)).toEqual([])
    expect((await q(`SELECT COUNT(*)::int n FROM wallet_transactions WHERE sub_type = 'SELL_PAYOUT' AND source_id = $1`, [id])).rows[0].n).toBe(1)
    expect(await wallet(T.cust)).toBe(Number((before + 1500).toFixed(2)))
    expect((await q(`SELECT payout_status FROM sell_requests WHERE id = $1`, [id])).rows[0].payout_status).toBe('PAID')
  })
})
