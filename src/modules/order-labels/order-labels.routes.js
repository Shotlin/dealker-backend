/**
 * Shipping labels — /api/v1/manage/order-labels (vendor app)
 * @module modules/order-labels/order-labels.routes
 */
import { requireVendorScope } from '../../middlewares/vendor-scope.js'
import * as labels from './order-labels.service.js'
import * as devices from './device-ids.js'

const wrap = (fn) => async (req, reply) => {
  try { return await fn(req, reply) } catch (e) {
    if (e?.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ success: false, code: e.code, message: e.message })
    throw e
  }
}

export default async function orderLabelRoutes(fastify) {
  const pre = [fastify.authenticate, requireVendorScope({ requireVendor: true })]
  fastify.get('/:kind/:orderId', { preHandler: pre },
    wrap(async (req) => ({ success: true, data: await labels.listLabels(req.params.kind, req.params.orderId, req.vendorId) })))
  // IMEI / serial of every device, entered at packing time.
  fastify.get('/:kind/:orderId/devices', { preHandler: pre },
    wrap(async (req) => ({ success: true, data: await devices.listDevices(req.params.kind, req.params.orderId, req.vendorId) })))
  fastify.put('/:kind/:orderId/devices', { preHandler: pre },
    wrap(async (req) => ({ success: true, data: await devices.saveDevices(req.params.kind, req.params.orderId, req.vendorId, req.body?.devices, req.user.id) })))
  // Opening the PDF is what ticks the label off.
  fastify.get('/:kind/:orderId/:key/pdf', { preHandler: pre }, wrap(async (req, reply) => {
    const { pdf, fileName } = await labels.downloadLabel(req.params.kind, req.params.orderId, req.vendorId, req.params.key)
    return reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `inline; filename="${fileName}"`)
      .header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').send(pdf)
  }))
}
