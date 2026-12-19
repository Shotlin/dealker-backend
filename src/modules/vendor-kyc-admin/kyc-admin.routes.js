import { kycAdmin } from './kyc-admin.service.js'
import { saveDocumentFile } from '../vendor-kyc-files/vendor-kyc-files.service.js'

const wrap = (fn) => async (req, reply) => {
  try { return await fn(req, reply) } catch (e) {
    if (e?.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ success: false, message: e.message, code: e.code })
    throw e
  }
}

/** Admin vendor-KYC review — /api/v1/admin/vendor-kyc */
export default async function kycAdminRoutes(fastify) {
  const pre = [fastify.authenticate, fastify.requireAdmin]
  const me = (req) => req.userId || req.user.id
  const uuid = { type: 'string', format: 'uuid' }

  fastify.get('/summary', { preHandler: pre }, wrap(async () => ({ success: true, data: await kycAdmin.summary() })))
  fastify.get('/', { preHandler: pre }, wrap(async (req) => ({ success: true, ...(await kycAdmin.list(req.query || {})) })))
  fastify.get('/:vendorId', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await kycAdmin.detail(req.params.vendorId) })))
  fastify.post('/:vendorId/review', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['action'], properties: {
      action: { enum: ['START_REVIEW', 'APPROVE', 'ACTIVATE', 'REQUEST_CORRECTION', 'REJECT', 'SUSPEND', 'REINSTATE'] },
      comments: { type: 'string', maxLength: 500 }, override: { type: 'boolean' } }, additionalProperties: false } },
  }, wrap(async (req) => ({ success: true, data: await kycAdmin.review(req.params.vendorId, req.body, me(req)) })))
  // Admin changes store name / legal name / GSTIN / PAN directly — no vendor approval; old and new values are logged.
  fastify.patch('/:vendorId/details', {
    preHandler: pre,
    schema: { params: { type: 'object', properties: { vendorId: uuid } },
      body: { type: 'object', minProperties: 1, additionalProperties: false, properties: {
        name: { type: 'string', maxLength: 120 }, legal_name: { type: 'string', maxLength: 200 },
        gstin: { type: 'string', maxLength: 30 }, pan_number: { type: 'string', maxLength: 20 } } } },
  }, wrap(async (req) => ({ success: true, data: await kycAdmin.editDetails(req.params.vendorId, req.body, me(req)) })))
  fastify.post('/:vendorId/documents/:docId/review', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['status'], properties: { status: { enum: ['VERIFIED', 'REJECTED', 'PENDING'] }, reason: { type: 'string', maxLength: 300 } }, additionalProperties: false },
      params: { type: 'object', properties: { vendorId: uuid, docId: uuid } } },
  }, wrap(async (req) => ({ success: true, data: await kycAdmin.reviewDocument(req.params.vendorId, req.params.docId, req.body, me(req)) })))
  fastify.patch('/:vendorId/documents/:docId', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['document_number'], properties: { document_number: { type: ['string', 'null'], maxLength: 100 } }, additionalProperties: false },
      params: { type: 'object', properties: { vendorId: uuid, docId: uuid } } },
  }, wrap(async (req) => ({ success: true, data: await kycAdmin.editDocument(req.params.vendorId, req.params.docId, req.body, me(req)) })))
  // "Edit": the admin uploads the right file for the vendor (multipart, field `file`).
  fastify.post('/:vendorId/documents/:docId/replace', {
    preHandler: pre, config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { params: { type: 'object', properties: { vendorId: uuid, docId: uuid } } },
  }, wrap(async (req, reply) => {
    const part = await Promise.race([req.file({ limits: { files: 1, fileSize: 9 * 1024 * 1024 } }), new Promise((resolve) => setTimeout(() => resolve(null), 15000))])
    if (!part) return reply.code(400).send({ success: false, code: 'NO_FILE', message: 'No file received' })
    const saved = await saveDocumentFile(req.params.vendorId, part)
    return { success: true, data: await kycAdmin.replaceDocument(req.params.vendorId, req.params.docId, saved, me(req)) }
  }))
  // The "Active" switch for a vendor, and for one of its shops.
  fastify.post('/:vendorId/active', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['active'], properties: { active: { type: 'boolean' }, comments: { type: 'string', maxLength: 500 } }, additionalProperties: false } },
  }, wrap(async (req) => ({ success: true, data: await kycAdmin.setActive(req.params.vendorId, req.body.active, req.body.comments, me(req)) })))
  fastify.post('/:vendorId/shops/:shopId/active', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['active'], properties: { active: { type: 'boolean' } }, additionalProperties: false },
      params: { type: 'object', properties: { vendorId: uuid, shopId: uuid } } },
  }, wrap(async (req) => ({ success: true, data: await kycAdmin.setShopActive(req.params.vendorId, req.params.shopId, req.body.active) })))
}
