/**
 * Exchange pickup — /api/v1/order-exchanges (vendor + platform staff).
 * The customer sees the exchange inside their order (GET /orders/:id); the cart apply lives under /cart/exchange.
 *
 * @module modules/order-exchanges/order-exchanges.routes
 */
import { requireVendorScope, isPlatformUser } from '../../middlewares/vendor-scope.js'
import { SellError } from '../sell-requests/sell-requests.service.js'
import * as svc from './order-exchanges.service.js'

const guard = (permission) => async (request, reply) => {
  if (request.vendorId) return
  if (isPlatformUser(request.user) && request.permissions?.includes(permission)) return
  return reply.code(403).send({ success: false, code: 'FORBIDDEN', message: 'Vendor or platform access required' })
}

const idParams = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } }, required: ['id'] }

export async function orderExchangesRoutes(fastify) {
  const actorOf = (request) => ({ userId: request.user?.id, vendorId: request.vendorId || null })
  const wrap = (fn) => async (request, reply) => {
    try { return { success: true, data: await fn(request) } } catch (err) {
      if (err instanceof SellError) return reply.code(err.statusCode).send({ success: false, code: err.code, message: err.message })
      throw err
    }
  }
  const pre = (permission) => [fastify.authenticate, requireVendorScope(), guard(permission)]

  fastify.get('/:id', { preHandler: pre('seller_orders.view'), schema: { params: idParams } }, wrap((r) => svc.detailFor(actorOf(r), r.params.id)))
  fastify.post('/:id/collect', { preHandler: pre('seller_orders.manage'), schema: { params: idParams } }, wrap((r) => svc.collect(actorOf(r), r.params.id, r.body || {})))
  fastify.post('/:id/verify', { preHandler: pre('seller_orders.manage'), schema: { params: idParams } }, wrap((r) => svc.verify(actorOf(r), r.params.id, r.body || {})))
  fastify.post('/:id/complete', { preHandler: pre('seller_orders.manage'), schema: { params: idParams } }, wrap((r) => svc.complete(actorOf(r), r.params.id)))
  fastify.post('/:id/revalue', { preHandler: pre('seller_orders.manage'), schema: { params: idParams } }, wrap((r) => svc.revalue(actorOf(r), r.params.id, r.body || {})))
  fastify.post('/:id/reject', { preHandler: pre('seller_orders.manage'), schema: { params: idParams } }, wrap((r) => svc.reject(actorOf(r), r.params.id, r.body || {})))
}
