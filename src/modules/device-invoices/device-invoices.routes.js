import fs from 'node:fs'
import { requireVendorScope } from '../../middlewares/vendor-scope.js'
import { MAX_BYTES, getStored, invoicePath, saveInvoice, urlFor, verifySig } from './device-invoices.service.js'

const wrap = (fn) => async (req, reply) => {
  try { return await fn(req, reply) } catch (e) {
    if (e?.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ success: false, message: e.message, code: e.code })
    throw e
  }
}
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } }

/** Vendor — /api/v1/vendor/device-invoices */
export async function vendorDeviceInvoiceRoutes(fastify) {
  const pre = [fastify.authenticate, requireVendorScope({ requireVendor: true })]
  fastify.post('/', { preHandler: pre }, wrap(async (req, reply) => {
    if (!req.isMultipart()) return reply.code(415).send({ success: false, code: 'NOT_MULTIPART', message: 'Send the invoice as multipart/form-data (field "file")' })
    const part = await req.file({ limits: { fileSize: MAX_BYTES, files: 1 } })
    if (!part) return reply.code(400).send({ success: false, code: 'NO_FILE', message: 'No file received' })
    const buffer = await part.toBuffer()
    if (part.file.truncated) return reply.code(413).send({ success: false, code: 'TOO_LARGE', message: 'The invoice is larger than 10 MB' })
    const data = await saveInvoice(req.vendorId, req.userId || req.user.id, buffer)
    return reply.code(201).send({ success: true, data })
  }))
  fastify.get('/:id/url', { preHandler: pre, schema: { params: idParams } }, wrap(async (req) => ({ success: true, data: await urlFor(req.params.id, req.vendorId) })))
}

/** Admin — /api/v1/admin/device-invoices */
export async function adminDeviceInvoiceRoutes(fastify) {
  const pre = [fastify.authenticate, fastify.requireAdmin]
  fastify.get('/:id/url', { preHandler: pre, schema: { params: idParams } }, wrap(async (req) => ({ success: true, data: await urlFor(req.params.id, null) })))
}

/** Signed file — /api/v1/media/device-invoice/:id?exp&sig */
export async function deviceInvoiceFileRoutes(fastify) {
  fastify.get('/device-invoice/:id', { schema: { params: idParams } }, async (req, reply) => {
    const { exp, sig } = req.query || {}
    if (!verifySig(req.params.id, exp, sig)) return reply.code(403).send({ success: false, code: 'LINK_INVALID', message: 'This link is invalid or has expired' })
    const m = await getStored(req.params.id)
    if (!m) return reply.code(404).send({ success: false, code: 'NOT_FOUND', message: 'File not found' })
    let abs
    try { abs = invoicePath(m.storage_key); await fs.promises.stat(abs) } catch { return reply.code(404).send({ success: false, code: 'FILE_MISSING', message: 'File not found' }) }
    return reply
      .header('Content-Type', m.content_type)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', 'inline')
      .send(fs.createReadStream(abs))
  })
}
