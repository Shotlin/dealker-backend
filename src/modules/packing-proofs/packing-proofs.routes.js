/**
 * Packing photos / videos — /api/v1/packing-proofs
 * @module modules/packing-proofs/packing-proofs.routes
 */

import fs from 'node:fs'
import { requireVendorScope, isPlatformUser } from '../../middlewares/vendor-scope.js'
import * as proofs from './packing-proofs.service.js'

const wrap = (fn) => async (req, reply) => {
  try { return await fn(req, reply) } catch (e) {
    if (e?.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ success: false, code: e.code, message: e.message })
    throw e
  }
}

const viewerOf = (req) => ({
  userId: req.user?.id,
  vendorId: req.vendorId || null,
  isAdmin: isPlatformUser(req.user) && !!req.permissions?.includes('orders.view'),
})

export default async function packingProofRoutes(fastify) {
  const signedIn = [fastify.authenticate, requireVendorScope()]
  const vendor = [fastify.authenticate, requireVendorScope({ requireVendor: true })]
  const kinds = { type: 'object', required: ['kind', 'orderId'], properties: { kind: { enum: ['seller', 'b2b'] }, orderId: { type: 'string', format: 'uuid' } } }

  fastify.get('/settings', { preHandler: [fastify.authenticate, fastify.requirePermission('orders.view')] },
    wrap(async () => ({ success: true, data: { required: await proofs.isRequired() } })))
  fastify.put('/settings', {
    preHandler: [fastify.authenticate, fastify.requirePermission('orders.override')],
    schema: { body: { type: 'object', required: ['required'], properties: { required: { type: 'boolean' } } } },
  }, wrap(async (req) => ({ success: true, data: await proofs.setRequired(req.body.required, req.user.id) })))

  fastify.get('/order/:orderId', { preHandler: signedIn },
    wrap(async (req) => ({ success: true, data: await proofs.listForParentOrder(req.params.orderId, viewerOf(req)) })))

  fastify.get('/:kind/:orderId', { preHandler: signedIn, schema: { params: kinds } },
    wrap(async (req) => ({ success: true, data: await proofs.listForOrder(req.params.kind, req.params.orderId, viewerOf(req)) })))

  /** multipart: uploadId, index (fields first), then file. Pieces stay under the proxy's body limit. */
  fastify.post('/:kind/:orderId/chunk', { preHandler: vendor, schema: { params: kinds } }, wrap(async (req) => {
    const fields = {}
    let buffer = null
    for await (const part of req.parts({ limits: { files: 1, fileSize: proofs.CHUNK_BYTES } })) {
      if (part.type !== 'file') { fields[part.fieldname] = String(part.value ?? ''); continue }
      const pieces = []
      for await (const c of part.file) pieces.push(c)
      if (part.file.truncated) throw Object.assign(new Error('Upload piece is too large'), { statusCode: 413, code: 'FILE_TOO_LARGE' })
      buffer = Buffer.concat(pieces)
    }
    return { success: true, data: await proofs.saveChunk(req.params.kind, req.params.orderId, req.vendorId, { uploadId: fields.uploadId, index: fields.index, buffer }) }
  }))

  fastify.post('/:kind/:orderId/complete', {
    preHandler: vendor,
    schema: { params: kinds, body: { type: 'object', required: ['uploadId', 'total'], properties: { uploadId: { type: 'string', format: 'uuid' }, total: { type: 'integer', minimum: 1 } } } },
  }, wrap(async (req) => ({ success: true, data: await proofs.completeUpload(req.params.kind, req.params.orderId, req.vendorId, req.body, req.user.id) })))

  fastify.delete('/:id', { preHandler: signedIn },
    wrap(async (req) => ({ success: true, data: await proofs.remove(req.params.id, req.vendorId || null, isPlatformUser(req.user) && !!req.permissions?.includes('orders.override')) })))

  // The signed, expiring link is the permission: video players and <img> cannot send an Authorization header.
  fastify.get('/file/:id', wrap(async (req, reply) => {
    const { exp, sig } = req.query || {}
    if (!proofs.verifyLink(req.params.id, exp, sig)) return reply.code(403).send({ success: false, code: 'LINK_EXPIRED', message: 'This link has expired. Open the order again.' })
    const f = await proofs.fileFor(req.params.id)
    reply.header('Content-Type', f.mime)
      .header('Accept-Ranges', 'bytes')
      .header('Cache-Control', 'private, max-age=3600')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cross-Origin-Resource-Policy', 'cross-origin')
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''))
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, f.size - Number(range[2]))
      const end = range[1] && range[2] ? Math.min(Number(range[2]), f.size - 1) : f.size - 1
      if (start > end || start >= f.size) return reply.code(416).header('Content-Range', `bytes */${f.size}`).send()
      return reply.code(206).header('Content-Range', `bytes ${start}-${end}/${f.size}`).header('Content-Length', end - start + 1)
        .send(fs.createReadStream(f.abs, { start, end }))
    }
    return reply.header('Content-Length', f.size).send(fs.createReadStream(f.abs))
  }))
}
