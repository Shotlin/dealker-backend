/**
 * Vendor payout → wallet → bank withdrawal, end to end on a real (scratch) Postgres.
 *
 *   VW_TEST_DB=1 DB_HOST=localhost DB_PORT=5499 DB_NAME=dkscratch DB_USER=dk DB_PASSWORD=x REDIS_PORT=6399 \
 *   npx vitest run tests/integration/vendor-wallet-withdrawals.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const d = process.env.VW_TEST_DB ? describe : describe.skip

d('vendor wallet payout + withdrawal (real database)', () => {
  let q, app, settle, sign
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const one = async (sql, p) => (await q(sql, p)).rows[0]
  const walletBal = async (uid) => Number((await one('SELECT balance FROM wallets WHERE user_id = $1', [uid]))?.balance || 0)
  const ledgerBal = async (vid) => Number((await one('SELECT COALESCE(SUM(amount),0) b FROM settlement_ledger WHERE vendor_id = $1', [vid])).b)
  const U = {}
  const call = (token, method, url, payload, headers = {}) =>
    app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}`, ...headers } })

  beforeAll(async () => {
    Object.assign(process.env, { JWT_ACCESS_SECRET: 'x'.repeat(64), JWT_REFRESH_SECRET: 'y'.repeat(64), NODE_ENV: 'test' })
    q = (await import('../../src/config/database.js')).query
    settle = new (await import('../../src/modules/vendor-settlements/vendor-settlements.service.js')).VendorSettlementsService()
    sign = (await import('../../src/utils/jwt.js')).signAccessToken
    const Fastify = (await import('fastify')).default
    app = Fastify()
    await app.register((await import('../../src/plugins/auth.plugin.js')).default)
    const w = await import('../../src/modules/vendor-settlements/vendor-withdrawals.routes.js')
    const s = await import('../../src/modules/vendor-settlements/vendor-settlements.routes.js')
    await app.register(w.vendorWithdrawalRoutes, { prefix: '/api/v1/settlements' })
    await app.register(s.vendorSettlementsRoutes, { prefix: '/api/v1/settlements' })
    await app.register(w.adminWithdrawalRoutes, { prefix: '/api/v1/admin/settlements' })
    await app.register(s.adminSettlementsRoutes, { prefix: '/api/v1/admin/settlements' })
    await app.ready()

    const mkUser = async (name, role = 'CUSTOMER') => (await one(`INSERT INTO users (phone, name, role) VALUES ($1,$2,$3) RETURNING id`, ['9' + rand(), name, role])).id
    const mkVendor = async (name) => (await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'ACTIVE') RETURNING id`, [name, 'vw-' + rand(), `v${rand()}@t.io`, '63' + rand()])).id
    U.vendor = await mkVendor('Vendor A'); U.other = await mkVendor('Vendor B')
    U.owner = await mkUser('Owner A'); U.operator = await mkUser('Operator A'); U.customer = await mkUser('Customer'); U.otherOwner = await mkUser('Owner B')
    U.admin = await mkUser('Admin', 'ADMIN')
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER'),($1,$3,'VENDOR_OPERATOR'),($4,$5,'VENDOR_OWNER')`, [U.vendor, U.owner, U.operator, U.other, U.otherOwner])
    const tok = (id, role = 'CUSTOMER') => sign({ id, role })
    U.t = { owner: tok(U.owner), operator: tok(U.operator), customer: tok(U.customer), otherOwner: tok(U.otherOwner), admin: tok(U.admin, 'ADMIN') }
    await settle.adminAdjust(U.vendor, 10000, 'test earnings', U.admin)
  })
  afterAll(async () => { await app?.close() })

  it('historic BANK payout never touches the wallet and can be marked paid exactly once', async () => {
    const p = await settle.createPayout(U.vendor, { amount: 1000, destination: 'BANK', createdBy: U.admin })
    expect(p.status).toBe('PROCESSING'); expect(p.destination).toBe('BANK')
    expect(await walletBal(U.owner)).toBe(0)
    await expect(settle.markPayoutPaid(p.id, { utrNumber: '' })).rejects.toMatchObject({ statusCode: 400 })
    expect((await settle.markPayoutPaid(p.id, { utrNumber: 'UTR123456' })).status).toBe('PAID')
    await expect(settle.markPayoutPaid(p.id, { utrNumber: 'OVERWRITE1' })).rejects.toMatchObject({ statusCode: 409 })
    expect((await one('SELECT utr_number FROM settlement_payouts WHERE id=$1', [p.id])).utr_number).toBe('UTR123456')
    expect(await walletBal(U.owner)).toBe(0)
    expect(await ledgerBal(U.vendor)).toBe(9000)
  })

  it('a pre-existing payout row (no destination given) defaults to BANK', async () => {
    const r = await one(`INSERT INTO settlement_payouts (vendor_id, payout_number, amount, status) VALUES ($1,$2,50,'PAID') RETURNING destination`, [U.vendor, 'PO-L' + rand()])
    expect(r.destination).toBe('BANK')
  })

  it('new payout credits the owner wallet atomically, once, and cannot be bank-marked', async () => {
    const p = await settle.createPayout(U.vendor, { amount: 5000, createdBy: U.admin })
    expect(p.destination).toBe('WALLET'); expect(p.status).toBe('PAID')
    expect(await walletBal(U.owner)).toBe(5000)
    expect(await ledgerBal(U.vendor)).toBe(4000)
    await expect(settle.markPayoutPaid(p.id, { utrNumber: 'UTR999999' })).rejects.toMatchObject({ statusCode: 409 })
    expect(await walletBal(U.owner)).toBe(5000)
    // the DB itself refuses a second wallet credit for the same payout
    await expect(q(`INSERT INTO wallet_transactions (wallet_id,type,amount,sub_type,source_id) SELECT id,'CREDIT',5000,'PAYOUT_CREDIT',$2 FROM wallets WHERE user_id=$1`, [U.owner, p.id])).rejects.toThrow()
    // bad amounts are rejected, not written
    for (const bad of ['abc', -5, 0]) await expect(settle.createPayout(U.vendor, { amount: bad, createdBy: U.admin })).rejects.toMatchObject({ statusCode: 400 })
    expect(await ledgerBal(U.vendor)).toBe(4000)
  })

  it('concurrent payouts can never pay out more than the ledger balance', async () => {
    const res = await Promise.allSettled([1, 2, 3, 4].map(() => settle.createPayout(U.vendor, { amount: 3000, createdBy: U.admin })))
    const ok = res.filter((r) => r.status === 'fulfilled')
    expect(await ledgerBal(U.vendor)).toBeGreaterThanOrEqual(0)
    expect(await ledgerBal(U.vendor)).toBe(0)
    expect(await walletBal(U.owner)).toBe(5000 + 4000)
    expect(ok.length).toBeGreaterThanOrEqual(2)
    await expect(settle.createPayout(U.vendor, { createdBy: U.admin })).rejects.toMatchObject({ code: 'NOTHING_TO_PAY' })
    await expect(settle.createPayout(U.other, { amount: 10, createdBy: U.admin })).rejects.toMatchObject({ code: 'NOTHING_TO_PAY' })
  })

  it('a parcel can be paid only once, even when two admins click at the same moment', async () => {
    const v = (await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ('ParcelV',$1,$2,$3,'ACTIVE') RETURNING id`, ['vw-' + rand(), `p${rand()}@t.io`, '63' + rand()])).id
    const owner = await one(`INSERT INTO users (phone, name, role) VALUES ($1,'PO','CUSTOMER') RETURNING id`, ['9' + rand()])
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [v, owner.id])
    await settle.adminAdjust(v, 3000, 'seed', U.admin)
    const o = await one(`INSERT INTO orders (order_number, customer_id, items, subtotal, total_payable, delivery_address) VALUES ($1,$2,'[]',1,1,'{}') RETURNING id`, ['ORD-' + rand(), U.customer])
    const so = await one(`INSERT INTO seller_orders (order_id, seller_order_number, vendor_id) VALUES ($1,$2,$3) RETURNING id`, [o.id, 'SO-' + rand(), v])
    const res = await Promise.allSettled([1, 2, 3].map(() => settle.createPayout(v, { amount: 1000, createdBy: U.admin, sellerOrderId: so.id })))
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(res.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'DUPLICATE')).toBe(true)
    expect(await ledgerBal(v)).toBe(2000)
    expect(await walletBal(owner.id)).toBe(1000)
    expect((await one('SELECT payout_status FROM seller_orders WHERE id=$1', [so.id])).payout_status).toBe('PAID')
    await expect(settle.createPayout(U.other, { amount: 1, createdBy: U.admin, sellerOrderId: so.id })).rejects.toMatchObject({ statusCode: 404 })
  })

  it('a vendor with no active owner cannot be paid to a wallet (no money lost)', async () => {
    const v = (await one(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ('NoOwner',$1,$2,$3,'ACTIVE') RETURNING id`, ['vw-' + rand(), `n${rand()}@t.io`, '63' + rand()])).id
    await settle.adminAdjust(v, 500, 'seed', U.admin)
    await expect(settle.createPayout(v, { amount: 100, createdBy: U.admin })).rejects.toMatchObject({ code: 'NO_WALLET_OWNER' })
    expect(await ledgerBal(v)).toBe(500)
  })

  it('only the vendor owner can see or change bank details', async () => {
    const body = { holderName: 'Owner A', accountNumber: '123456789012', ifsc: 'hdfc0001234', bankName: 'HDFC' }
    for (const who of ['operator', 'customer']) {
      expect((await call(U.t[who], 'GET', '/api/v1/settlements/bank-account')).statusCode).toBe(403)
      expect((await call(U.t[who], 'PUT', '/api/v1/settlements/bank-account', body)).statusCode).toBe(403)
      expect((await call(U.t[who], 'POST', '/api/v1/settlements/withdrawals', { amount: 500 })).statusCode).toBe(403)
    }
    expect((await app.inject({ method: 'GET', url: '/api/v1/settlements/bank-account' })).statusCode).toBe(401)
    // another vendor's owner cannot reach vendor A's data by passing its id
    const cross = await call(U.t.otherOwner, 'GET', '/api/v1/settlements/bank-account', undefined, { 'x-vendor-id': U.vendor })
    expect(await one('SELECT COUNT(*)::int n FROM vendor_bank_accounts WHERE vendor_id=$1', [U.vendor])).toMatchObject({ n: 0 })
    expect(JSON.parse(cross.body).data ?? null).toBeNull()
    // validation
    for (const bad of [{ ...body, ifsc: 'BAD' }, { ...body, accountNumber: '12ab' }, { ...body, holderName: ' ' }]) {
      expect((await call(U.t.owner, 'PUT', '/api/v1/settlements/bank-account', bad)).statusCode).toBe(422)
    }
    // withdrawal before bank details
    const early = await call(U.t.owner, 'POST', '/api/v1/settlements/withdrawals', { amount: 500 })
    expect(early.statusCode).toBe(409); expect(JSON.parse(early.body).code).toBe('BANK_ACCOUNT_REQUIRED')
    const saved = await call(U.t.owner, 'PUT', '/api/v1/settlements/bank-account', body)
    expect(saved.statusCode).toBe(200)
    const got = JSON.parse((await call(U.t.owner, 'GET', '/api/v1/settlements/bank-account')).body).data
    expect(got.ifsc).toBe('HDFC0001234'); expect(got.account_number).toBe('••••••••9012')
  })

  let wd
  it('owner requests a withdrawal: wallet is debited once, replay is idempotent, limits enforced', async () => {
    const url = '/api/v1/settlements/withdrawals'
    expect((await call(U.t.owner, 'POST', url, { amount: 50 })).statusCode).toBe(422)
    expect((await call(U.t.owner, 'POST', url, { amount: 100.555 })).statusCode).toBe(422)
    const tooMuch = await call(U.t.owner, 'POST', url, { amount: 9000.01 })
    expect(tooMuch.statusCode).toBe(402); expect(await walletBal(U.owner)).toBe(9000)
    const a = await call(U.t.owner, 'POST', url, { amount: 2000, idempotencyKey: 'k1' })
    expect(a.statusCode).toBe(200); wd = JSON.parse(a.body).data
    expect(wd.status).toBe('REQUESTED'); expect(wd.withdrawal_number).toMatch(/^WD-/)
    const b = await call(U.t.owner, 'POST', url, { amount: 2000, idempotencyKey: 'k1' })
    expect(JSON.parse(b.body).data.id).toBe(wd.id)
    expect(await walletBal(U.owner)).toBe(7000)
    expect((await one('SELECT COUNT(*)::int n FROM vendor_withdrawals WHERE vendor_id=$1', [U.vendor])).n).toBe(1)
    const list = JSON.parse((await call(U.t.owner, 'GET', url)).body)
    expect(list.data).toHaveLength(1); expect(list.wallet_balance).toBe(7000); expect(list.summary.pending).toBe(2000)
  })

  it('concurrent withdrawal requests cannot overdraw the wallet', async () => {
    const res = await Promise.all(Array.from({ length: 6 }, () => call(U.t.owner, 'POST', '/api/v1/settlements/withdrawals', { amount: 3000 })))
    const ok = res.filter((r) => r.statusCode === 200).length
    expect(ok).toBe(2) // 7000 → two of 3000 fit, the rest get 402
    expect(res.filter((r) => r.statusCode === 402)).toHaveLength(4)
    expect(await walletBal(U.owner)).toBe(1000)
    // same idempotency key fired in parallel → one row, one debit
    const par = await Promise.all(Array.from({ length: 4 }, () => call(U.t.owner, 'POST', '/api/v1/settlements/withdrawals', { amount: 100, idempotencyKey: 'par' })))
    expect(par.every((r) => r.statusCode === 200)).toBe(true)
    expect(await walletBal(U.owner)).toBe(900)
  })

  it('admin approval: permission, UTR required, once only, visible to the vendor', async () => {
    const ap = `/api/v1/admin/settlements/withdrawals/${wd.id}/approve`
    for (const who of ['owner', 'operator', 'customer']) expect((await call(U.t[who], 'POST', ap, { utrNumber: 'UTRABC1234' })).statusCode).toBe(403)
    expect((await call(U.t.admin, 'POST', ap, {})).statusCode).toBe(400)
    expect((await call(U.t.admin, 'POST', ap, { utrNumber: 'x y' })).statusCode).toBe(400)
    expect((await call(U.t.admin, 'POST', `/api/v1/admin/settlements/withdrawals/${'0'.repeat(8)}-0000-4000-8000-000000000000/approve`, { utrNumber: 'UTRABC1234' })).statusCode).toBe(404)
    const bank = JSON.parse((await call(U.t.admin, 'GET', '/api/v1/admin/settlements/withdrawals?status=REQUESTED')).body)
    const mine = bank.data.find((x) => x.id === wd.id)
    expect(mine.bank.account_number).toBe('123456789012') // admin sees the full number
    expect((await call(U.t.owner, 'GET', '/api/v1/admin/settlements/withdrawals')).statusCode).toBe(403)
    const ok = await call(U.t.admin, 'POST', ap, { utrNumber: 'UTRABC1234', note: 'IMPS' })
    expect(ok.statusCode).toBe(200)
    expect((await call(U.t.admin, 'POST', ap, { utrNumber: 'SECOND1234' })).statusCode).toBe(409)
    expect((await call(U.t.admin, 'POST', `/api/v1/admin/settlements/withdrawals/${wd.id}/reject`, { reason: 'too late' })).statusCode).toBe(409)
    expect((await call(U.t.owner, 'POST', `/api/v1/settlements/withdrawals/${wd.id}/cancel`)).statusCode).toBe(409)
    const seen = JSON.parse((await call(U.t.owner, 'GET', '/api/v1/settlements/withdrawals?status=PAID')).body)
    expect(seen.data[0]).toMatchObject({ status: 'PAID', utr_number: 'UTRABC1234' })
    expect(seen.data[0].bank.account_number).toBe('••••••••9012')
    expect(await walletBal(U.owner)).toBe(900) // paid → no refund
  })

  it('reject / cancel return the money exactly once, even under racing actions', async () => {
    const pend = (await call(U.t.owner, 'GET', '/api/v1/settlements/withdrawals?status=REQUESTED')).body
    const rows = JSON.parse(pend).data
    expect(rows.length).toBeGreaterThanOrEqual(3)
    const [r1, r2, r3] = rows
    const before = await walletBal(U.owner)
    // admin reject twice in parallel
    const rej = await Promise.all([1, 2].map(() => call(U.t.admin, 'POST', `/api/v1/admin/settlements/withdrawals/${r1.id}/reject`, { reason: 'wrong account' })))
    expect(rej.map((r) => r.statusCode).sort()).toEqual([200, 409])
    expect(await walletBal(U.owner)).toBe(before + r1.amount)
    // approve vs reject racing on r2: exactly one wins; wallet refunded iff reject won
    const race = await Promise.all([
      call(U.t.admin, 'POST', `/api/v1/admin/settlements/withdrawals/${r2.id}/approve`, { utrNumber: 'RACEUTR001' }),
      call(U.t.admin, 'POST', `/api/v1/admin/settlements/withdrawals/${r2.id}/reject`, { reason: 'racing' }),
    ])
    expect(race.map((r) => r.statusCode).sort()).toEqual([200, 409])
    const st = (await one('SELECT status FROM vendor_withdrawals WHERE id=$1', [r2.id])).status
    expect(await walletBal(U.owner)).toBe(before + r1.amount + (st === 'REJECTED' ? r2.amount : 0))
    // owner cancel: other vendor's owner cannot, the real owner can once
    expect((await call(U.t.otherOwner, 'POST', `/api/v1/settlements/withdrawals/${r3.id}/cancel`)).statusCode).toBe(404)
    const c = await Promise.all([1, 2].map(() => call(U.t.owner, 'POST', `/api/v1/settlements/withdrawals/${r3.id}/cancel`)))
    expect(c.map((r) => r.statusCode).sort()).toEqual([200, 409])
    expect((await one(`SELECT COUNT(*)::int n FROM wallet_transactions WHERE sub_type='WITHDRAWAL_REFUND' AND source_id=$1`, [r3.id])).n).toBe(1)
    expect((await call(U.t.admin, 'POST', `/api/v1/admin/settlements/withdrawals/${r3.id}/reject`, { reason: 'after cancel' })).statusCode).toBe(409)
  })

  it('books balance: wallet == sum of its transactions, and nothing negative', async () => {
    const w = await one(`SELECT id, balance FROM wallets WHERE user_id=$1`, [U.owner])
    const t = await one(`SELECT COALESCE(SUM(CASE WHEN type='CREDIT' THEN amount ELSE -amount END),0) s FROM wallet_transactions WHERE wallet_id=$1`, [w.id])
    expect(Number(w.balance)).toBe(Number(t.s))
    const open = await one(`SELECT COALESCE(SUM(amount),0) s FROM vendor_withdrawals WHERE vendor_id=$1 AND status IN ('REQUESTED','PAID')`, [U.vendor])
    // credits 9000 from payouts − money still held or sent out = wallet balance
    expect(9000 - Number(open.s)).toBe(Number(w.balance))
  })
})
