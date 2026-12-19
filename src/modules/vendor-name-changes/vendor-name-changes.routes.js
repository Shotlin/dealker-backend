/**
 * Vendor name-change routes.
 *   Vendor (own vendor only, whatever id is in the URL):
 *     GET  /api/v1/vendor-name-change/:vendorId                 current name, whether review is needed, open request, history
 *     POST /api/v1/vendor-name-change/:vendorId                 { newName, reason, documents: [{ key, label }] }
 *     POST /api/v1/vendor-name-change/:vendorId/:id/cancel      withdraw the waiting request
 *     GET  /api/v1/vendor-name-change/file/:id/:index?exp&sig   a document (signed link, no bearer token)
 *   Admin:
 *     GET  /api/v1/admin/vendor-name-changes?status=PENDING|APPROVED|REJECTED|RESUBMIT|ALL&search=
 *     GET  /api/v1/admin/vendor-name-changes/vendor/:vendorId
 *     GET  /api/v1/admin/vendor-name-changes/:id
 *     POST /api/v1/admin/vendor-name-changes/:id/decide         { action: APPROVE|REJECT|RESUBMIT, note }
 *
 * @module modules/vendor-name-changes/vendor-name-changes.routes
 */
import fs from 'node:fs'

import { requireVendorScope } from '../../middlewares/vendor-scope.js'
import { requirePermission } from '../../middlewares/permission-check.js'
import * as svc from './vendor-name-changes.service.js'

const wrap = (fn) => async (req, reply) => {
  try { return await fn(req, reply) } catch (e) {
    // 409/422 rather than 401/403: the global handler remaps thrown 401/403 from non-Fastify errors to 502.
    if (e?.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ success: false, code: e.code, message: e.message })
    throw e
  }
}
const uuid = { type: 'string', format: 'uuid' }

export async function vendorNameChangeRoutes(fastify) {
  const pre = () => [fastify.authenticate, requirePermission('vendors.update'), requireVendorScope({ allowOnboarding: true })]

  fastify.get('/file/:id/:index', { schema: { params: { type: 'object', properties: { id: uuid, index: { type: 'integer', minimum: 0, maximum: 9 } }, required: ['id', 'index'] } } }, async (req, reply) => {
    const { exp, sig } = req.query || {}
    const f = await svc.fileForRead(req.params.id, req.params.index, exp, sig)
    if (f.error === 403) return reply.code(403).send({ success: false, code: 'LINK_INVALID', message: 'This link is invalid or has expired' })
    if (f.error) return reply.code(404).send({ success: false, code: 'NOT_FOUND', message: 'File not found' })
    let stat
    try { stat = await fs.promises.stat(f.abs) } catch { return reply.code(404).send({ success: false, code: 'FILE_MISSING', message: 'File not found' }) }
    return reply
      .header('Content-Type', f.mime).header('Content-Length', stat.size)
      .header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cross-Origin-Resource-Policy', 'cross-origin').header('Cache-Control', 'private, max-age=300').header('Content-Disposition', 'inline')
      .send(fs.createReadStream(f.abs))
  })

  fastify.get('/:vendorId', { preHandler: pre() }, wrap(async (req) => ({ success: true, data: await svc.vendorView(req.vendorId) })))
  fastify.post('/:vendorId', {
    preHandler: pre(),
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['newName', 'reason', 'documents'], additionalProperties: false, properties: {
      newName: { type: 'string', maxLength: 120 }, reason: { type: 'string', maxLength: 600 },
      documents: { type: 'array', maxItems: svc.MAX_DOCS, items: { type: 'object', required: ['key'], additionalProperties: false, properties: {
        key: { type: 'string', maxLength: 255 }, label: { type: 'string', maxLength: 80 } } } },
    } } },
  }, wrap(async (req, reply) => reply.code(201).send({ success: true, data: await svc.submitRequest(req.vendorId, req.body) })))
  fastify.post('/:vendorId/:id/cancel', { preHandler: pre(), schema: { params: { type: 'object', properties: { id: uuid } } } },
    wrap(async (req) => ({ success: true, data: await svc.cancelRequest(req.vendorId, req.params.id) })))
}

export async function adminVendorNameChangeRoutes(fastify) {
  const pre = [fastify.authenticate, fastify.requireAdmin]
  fastify.get('/', { preHandler: pre }, wrap(async (req) => {
    const q = req.query || {}
    return { success: true, ...(await svc.adminList({ status: String(q.status || 'PENDING').toUpperCase(), search: String(q.search || ''), page: q.page, limit: q.limit })) }
  }))
  fastify.get('/vendor/:vendorId', { preHandler: pre, schema: { params: { type: 'object', properties: { vendorId: uuid } } } },
    wrap(async (req) => ({ success: true, data: await svc.adminForVendor(req.params.vendorId) })))
  fastify.get('/:id', { preHandler: pre, schema: { params: { type: 'object', properties: { id: uuid } } } },
    wrap(async (req) => ({ success: true, data: await svc.adminGet(req.params.id) })))
  fastify.post('/:id/decide', {
    preHandler: pre,
    schema: { params: { type: 'object', properties: { id: uuid } }, body: { type: 'object', required: ['action'], additionalProperties: false, properties: {
      action: { enum: ['APPROVE', 'REJECT', 'RESUBMIT'] }, note: { type: 'string', maxLength: 500 } } } },
  }, wrap(async (req) => ({ success: true, data: await svc.decide(req.params.id, req.body, req.userId || req.user?.id || null) })))
}
