/**
 * Vendor KYC: GST *or* MSME (Udyam) business proof — real Postgres.
 *   VBP_TEST_DB=1 DB_HOST=… DB_PORT=… DB_NAME=… DB_USER=… DB_PASSWORD=… npx vitest run tests/integration/vendor-business-proof.integration.test.js
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'

const d = process.env.VBP_TEST_DB ? describe : describe.skip

d('vendor business proof: GST or MSME (real database)', () => {
  let q, svc, VendorsService
  const rand = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '0')
  const mkVendor = async () => {
    const n = rand()
    return (await q(`INSERT INTO vendors (name, slug, email, phone) VALUES ($1,$2,$3,$4) RETURNING id`, ['V ' + n, 'v-' + n, `v${n}@t.test`, '9' + n])).rows[0].id
  }
  const profile = (id, p) => q(
    `INSERT INTO vendor_profiles (vendor_id, legal_name, pan_number, address_line1, city, pincode, gstin, udyam_number, business_proof_type)
     VALUES ($1,'Legal Co','ABCDE1234F','1 Street','Kolkata','700001',$2,$3,$4)
     ON CONFLICT (vendor_id) DO UPDATE SET gstin = $2, udyam_number = $3, business_proof_type = $4`, [id, p.gstin ?? null, p.udyam ?? null, p.type ?? null])
  const doc = (id, type, status = 'PENDING') => q(
    `INSERT INTO vendor_documents (vendor_id, document_type, file_key, status) VALUES ($1,$2,'k',$3)`, [id, type, status])
  const submit = (id) => svc.submitForReview(id).then((r) => r, (e) => e)

  beforeAll(async () => {
    Object.assign(process.env, { JWT_ACCESS_SECRET: 'x'.repeat(64), JWT_REFRESH_SECRET: 'y'.repeat(64), NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000' })
    q = (await import('../../src/config/database.js')).query
    svc = await import('../../src/modules/vendor-kyc-files/vendor-kyc-files.service.js')
    ;({ VendorsService } = await import('../../src/modules/vendors/vendors.service.js'))
  })

  it('MSME vendor: Udyam number + certificate + PAN is enough, no GST needed', async () => {
    const id = await mkVendor()
    await profile(id, { udyam: 'UDYAM-WB-00-1234567', type: 'MSME' })
    await doc(id, 'PAN_CARD'); await doc(id, 'UDYAM_CERTIFICATE')
    expect(await submit(id)).toEqual({ status: 'KYC_SUBMITTED' })
  })

  it('GST vendor: no Udyam needed', async () => {
    const id = await mkVendor()
    await profile(id, { gstin: '29ABCDE1234F1Z5', type: 'GST' })
    await doc(id, 'PAN_CARD'); await doc(id, 'GSTIN_CERTIFICATE')
    expect(await submit(id)).toEqual({ status: 'KYC_SUBMITTED' })
  })

  it('MSME vendor without the Udyam certificate is told exactly what is missing', async () => {
    const id = await mkVendor()
    await profile(id, { udyam: 'UDYAM-WB-00-1234567', type: 'MSME' })
    await doc(id, 'PAN_CARD'); await doc(id, 'GSTIN_CERTIFICATE') // a GST cert does not satisfy MSME
    const e = await submit(id)
    expect(e.code).toBe('INCOMPLETE')
    expect(e.missing).toEqual(['Udyam (MSME) certificate'])
  })

  it('no choice yet and nothing GST on file: asks them to choose', async () => {
    const id = await mkVendor()
    await profile(id, {})
    await doc(id, 'PAN_CARD')
    expect((await submit(id)).missing).toContain('GST or MSME choice')
  })

  it('vendors from before the choice (GSTIN on file, no choice) still count as GST', async () => {
    const id = await mkVendor()
    await profile(id, { gstin: '29ABCDE1234F1Z5' })
    await doc(id, 'PAN_CARD'); await doc(id, 'GSTIN_CERTIFICATE')
    expect(await submit(id)).toEqual({ status: 'KYC_SUBMITTED' })
  })

  it('rejects a malformed Udyam number and accepts a good one (upper-cased)', async () => {
    const { VendorsRepository } = await import('../../src/modules/vendors/vendors.repository.js')
    const service = new VendorsService(new VendorsRepository())
    const id = await mkVendor()
    await expect(service.updateProfile(id, { udyam_number: 'UDYAM-12' })).rejects.toThrow(/Udyam/)
    const v = await service.updateProfile(id, { udyam_number: 'udyam-wb-00-1234567', business_proof_type: 'MSME' })
    expect(v.profile.udyam_number).toBe('UDYAM-WB-00-1234567')
    expect(v.profile.business_proof_type).toBe('MSME')
  })

  it('Udyam certificate is an accepted document type', async () => {
    const id = await mkVendor()
    await expect(doc(id, 'UDYAM_CERTIFICATE')).resolves.toBeDefined()
    await expect(doc(id, 'NOT_A_TYPE')).rejects.toThrow()
  })
})
