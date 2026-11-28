/**
 * Vendor wallet withdrawals — vendor-owner surface (/api/v1/settlements/...) and admin surface (/api/v1/admin/settlements/withdrawals).
 *
 * @module modules/vendor-settlements/vendor-withdrawals.routes
 */

import { requireVendorScope } from '../../middlewares/vendor-scope.js'
import { VendorWithdrawalsService } from './vendor-withdrawals.service.js'

const service = new VendorWithdrawalsService()

const guard = (fn) => async (request, reply) => {
  try {
    return { success: true, ...(await fn(request)) }
  } catch (err) {
    if (err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ success: false, message: err.message, code: err.code, ...(err.balance != null ? { balance: err.balance } : {}) })
    }
    throw err
  }
}

// Bank details and withdrawals belong to the vendor's OWNER only — operators/staff and customers get 403.
const ownerOnly = async (request, reply) => {
  if (!(await service.isOwner(request.user?.id, request.vendorId))) {
    return reply.code(403).send({ success: false, message: 'Only the vendor owner can manage withdrawals', code: 'OWNER_ONLY' })
  }
}

export const vendorWithdrawalRoutes = async function vendorWithdrawalRoutes(fastify) {
  const pre = [fastify.authenticate, requireVendorScope({ requireVendor: true }), ownerOnly]

  fastify.get('/bank-account', { preHandler: pre, handler: guard(async (r) => ({ data: await service.getBankAccount(r.vendorId) })) })

  fastify.put('/bank-account', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['holderName', 'accountNumber', 'ifsc'], additionalProperties: false,
      properties: { holderName: { type: 'string', maxLength: 120 }, accountNumber: { type: 'string', maxLength: 30 }, ifsc: { type: 'string', maxLength: 20 }, bankName: { type: 'string', maxLength: 120 } } } },
    handler: guard(async (r) => ({ data: await service.saveBankAccount(r.vendorId, r.user.id, r.body) })),
  })

  fastify.get('/withdrawals', {
    preHandler: pre,
    handler: guard(async (r) => {
      const { status = '', page = 1, limit = 20 } = r.query || {}
      return { ...(await service.list(r.vendorId, { status: String(status), page, limit })), wallet_balance: await service.walletBalance(r.user.id) }
    }),
  })

  fastify.post('/withdrawals', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['amount'], additionalProperties: false, properties: { amount: { type: 'number' }, idempotencyKey: { type: 'string', maxLength: 80 } } } },
    handler: guard(async (r) => ({ data: await service.request(r.vendorId, r.user.id, r.body) })),
  })

  fastify.post('/withdrawals/:id/cancel', {
    preHandler: pre,
    handler: guard(async (r) => ({ data: await service.cancel(r.vendorId, r.params.id, r.user.id) })),
  })
}

export const adminWithdrawalRoutes = async function adminWithdrawalRoutes(fastify) {
  const view = [fastify.authenticate, fastify.requirePermission('settlements.view')]
  const manage = [fastify.authenticate, fastify.requirePermission('settlements.manage')]

  fastify.get('/withdrawals', {
    preHandler: view,
    handler: guard(async (r) => service.adminList({ status: String(r.query?.status || ''), page: r.query?.page, limit: r.query?.limit })),
  })
  fastify.get('/vendors/:vendorId/bank-account', {
    preHandler: view,
    handler: guard(async (r) => ({ data: await service.getBankAccount(r.params.vendorId, { full: true }) })),
  })
  fastify.post('/withdrawals/:id/approve', { preHandler: manage, handler: guard(async (r) => ({ data: await service.approve(r.params.id, r.body || {}, r.user.id) })) })
  fastify.post('/withdrawals/:id/reject', { preHandler: manage, handler: guard(async (r) => ({ data: await service.reject(r.params.id, r.body || {}, r.user.id) })) })
}
