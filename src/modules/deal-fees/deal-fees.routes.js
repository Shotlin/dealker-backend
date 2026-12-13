/**
 * Lead fees and commissions.
 *   Vendor  /api/v1/manage/deal-fees  — what I owe, and paying it
 *   Admin   /api/v1/admin/deal-fees   — the price rules (commission.view / commission.manage) and each deal's charges
 *
 * @module modules/deal-fees/deal-fees.routes
 */
import { requireVendorScope } from '../../middlewares/vendor-scope.js'
import * as fees from './deal-fees.service.js'
import * as pay from './deal-fees.pay.js'

const wrap = (fn) => async (request, reply) => {
  try {
    return { success: true, data: await fn(request, reply) }
  } catch (err) {
    if (err instanceof fees.DealFeeError) {
      return reply.code(err.statusCode).send({ success: false, code: err.code, message: err.message, ...err.details })
    }
    throw err
  }
}

export const vendorDealFeeRoutes = async function (fastify) {
  const needVendor = async (request, reply) => {
    if (!request.vendorId) return reply.code(403).send({ success: false, code: 'FORBIDDEN', message: 'Vendor access required' })
  }
  const pre = [fastify.authenticate, requireVendorScope(), needVendor]
  const post = (path, fn) => fastify.post(path, { preHandler: pre }, wrap(fn))

  fastify.get('/', { preHandler: pre }, wrap(async (r) => ({ ...(await fees.vendorDues(r.vendorId)), payment: await pay.options(r.vendorId, r.user.id) })))
  post('/pay/wallet', async (r) => pay.payWallet(r.vendorId, r.user.id, r.body || {}))
  post('/pay/razorpay/order', async (r) => pay.createOrder(r.vendorId, r.user.id, r.body || {}))
  post('/pay/razorpay/verify', async (r) => pay.verify(r.vendorId, r.body || {}))
  post('/pay/razorpay/sync', async (r) => pay.sync(r.vendorId, r.body || {}))
}

const idParams = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } }, required: ['id'] }

export const adminDealFeeRoutes = async function (fastify) {
  const view = [fastify.authenticate, fastify.requirePermission('commission.view')]
  const manage = [fastify.authenticate, fastify.requirePermission('commission.manage')]

  fastify.get('/settings', { preHandler: view }, wrap(async () => fees.getSettings()))
  fastify.put('/settings/:section', { preHandler: manage }, wrap(async (r) => fees.updateSettings(r.user.id, String(r.params.section).toUpperCase(), r.body || {})))
  fastify.get('/charges', { preHandler: view }, wrap(async (r) => fees.adminCharges(r.query || {})))
  fastify.post('/charges/:id', { preHandler: manage, schema: { params: idParams } }, wrap(async (r) => fees.adminAction(r.user.id, r.params.id, r.body || {})))
}
