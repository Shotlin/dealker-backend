/** Admin KYC decisions → in-app row + push + deep-link data for the vendor. SELL_TEST_DB=1 npx vitest run tests/integration/vendor-kyc-notify.integration.test.js */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const pushes = []
vi.mock('../../src/utils/pushNotification.js', () => ({ sendPush: vi.fn(async (token, opts) => { pushes.push({ token, ...opts }); return { ok: true } }) }))

const d = process.env.SELL_TEST_DB ? describe : describe.skip

d('vendor KYC notifications', () => {
  let q, kycAdmin, vendorId, userId, adminId, docId
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const rows = async () => (await q(`SELECT title, body, type, data FROM notifications WHERE user_id = $1 ORDER BY created_at, id`, [userId])).rows
  const last = async () => (await rows()).at(-1)

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'test' })
    q = (await import('../../src/config/database.js')).query
    kycAdmin = (await import('../../src/modules/vendor-kyc-admin/kyc-admin.service.js')).kycAdmin
    const n = rand()
    userId = (await q(`INSERT INTO users (phone, name, role) VALUES ($1,'Owner','CUSTOMER') RETURNING id`, [`9${n}`])).rows[0].id
    adminId = (await q(`INSERT INTO users (phone, name, role) VALUES ($1,'Admin','ADMIN') RETURNING id`, [`8${n}`])).rows[0].id
    vendorId = (await q(`INSERT INTO vendors (name, slug, email, phone, status) VALUES ($1,$2,$3,$4,'KYC_SUBMITTED') RETURNING id`, [`KYC ${n}`, `kn-${n}`, `k${n}@x.test`, `7${n}`])).rows[0].id
    await q(`INSERT INTO vendor_users (vendor_id, user_id, role) VALUES ($1,$2,'VENDOR_OWNER')`, [vendorId, userId])
    await q(`INSERT INTO fcm_tokens (user_id, token, platform, app, is_active) VALUES ($1,$2,'android','vendor',true)`, [userId, `tok-${n}`])
    await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, vendor_id, is_active)
      VALUES ('S',$1,$2,'1 Main','Kolkata','WB','700001',22.5,88.3,$3,FALSE)`, [`s-${n}`, `B${n.slice(0, 8)}`, vendorId])
    docId = (await q(`INSERT INTO vendor_documents (vendor_id, document_type, file_key, file_url, status) VALUES ($1,'PAN_CARD','k/x','x','PENDING') RETURNING id`, [vendorId])).rows[0].id
  }, 60000)
  afterAll(async () => { await (await import('../../src/config/database.js')).pool?.end?.().catch(() => {}) })

  const expectKyc = async (target, status, bodyHas) => {
    const n = await last()
    expect(n.type).toBe('KYC')
    expect(n.data).toMatchObject({ kind: 'KYC', vendorId, target, status })
    if (bodyHas) expect(n.body).toContain(bodyHas)
    return n
  }

  it('document rejected → row + push with reason', async () => {
    await kycAdmin.reviewDocument(vendorId, docId, { status: 'REJECTED', reason: 'PAN is blurry' }, adminId)
    const n = await expectKyc('business-profile', 'REJECTED', 'PAN is blurry')
    expect(n.data.event).toBe('kyc:document_rejected')
    expect(n.data.documentId).toBe(docId)
    expect(pushes.at(-1)).toMatchObject({ body: expect.stringContaining('PAN is blurry'), data: expect.objectContaining({ kind: 'KYC', target: 'business-profile' }) })
  })
  it('document verified → row + push', async () => {
    const before = pushes.length
    await kycAdmin.reviewDocument(vendorId, docId, { status: 'VERIFIED' }, adminId)
    await expectKyc('business-profile', 'VERIFIED')
    expect(pushes.length).toBe(before + 1)
  })
  it('correction requested carries the note', async () => {
    await kycAdmin.review(vendorId, { action: 'REQUEST_CORRECTION', comments: 'Upload a clearer GST' }, adminId)
    await expectKyc('business-profile', 'CORRECTION_REQUIRED', 'Upload a clearer GST')
  })
  it('rejected carries the note', async () => {
    await kycAdmin.review(vendorId, { action: 'REJECT', comments: 'Fake documents' }, adminId)
    await expectKyc('business-profile', 'REJECTED', 'Fake documents')
  })
  it('reinstate, suspend, approve and activate each notify with a target', async () => {
    const count = (await rows()).length
    await kycAdmin.review(vendorId, { action: 'REINSTATE', comments: 'Sorted' }, adminId)
    await expectKyc('home', 'ACTIVE', 'Sorted')
    await kycAdmin.review(vendorId, { action: 'SUSPEND', comments: 'Policy breach' }, adminId)
    await expectKyc('business-profile', 'SUSPENDED', 'Policy breach')
    await kycAdmin.review(vendorId, { action: 'REINSTATE' }, adminId)
    await q(`UPDATE vendors SET status = 'UNDER_REVIEW' WHERE id = $1`, [vendorId])
    await kycAdmin.review(vendorId, { action: 'APPROVE', override: true, comments: 'ok' }, adminId)
    await expectKyc('business-profile', 'VERIFIED')
    await kycAdmin.review(vendorId, { action: 'ACTIVATE' }, adminId)
    const n = await expectKyc('home', 'ACTIVE')
    expect(n.title).toBe('Your store is live')
    expect((await rows()).length).toBe(count + 5) // exactly one row per action, no duplicates
  })
  it('the Active switch off suspends and notifies', async () => {
    await kycAdmin.setActive(vendorId, false, 'Paused by admin', adminId)
    await expectKyc('business-profile', 'SUSPENDED', 'Paused by admin')
  })
})
