/**
 * Vendor Settlements routes — admin + vendor surfaces.
 *
 * @module modules/vendor-settlements/vendor-settlements.routes
 */

import { requireVendorScope } from '../../middlewares/vendor-scope.js'
import { ownerUserId, walletSummary, moneyOnHold } from '../vendor-wallet/vendor-money.js'
import { query } from '../../config/database.js'
import { VendorSettlementsService } from './vendor-settlements.service.js'

const service = new VendorSettlementsService()

/** Admin routes — mounted at /api/v1/admin/settlements */
export const adminSettlementsRoutes = async function settlementsAdminRoutes(fastify) {
  fastify.get('/overview', {
    preHandler: [fastify.authenticate, fastify.requirePermission('settlements.view')],
    handler: async () => ({ success: true, data: await service.adminOverview() }),
  })

  fastify.get('/vendors/:vendorId/statement', {
    preHandler: [fastify.authenticate, fastify.requirePermission('settlements.view')],
    handler: async (request) => {
      const { page = 1, limit = 20, entryType = '' } = request.query || {}
      return service.vendorStatement(request.params.vendorId, {
        page: Number(page), limit: Math.min(100, Number(limit)), entryType: String(entryType || ''),
      })
    },
  })

  fastify.post('/vendors/:vendorId/adjust', {
    preHandler: [fastify.authenticate, fastify.requirePermission('settlements.manage')],
    handler: async (request, reply) => {
      const { amount, reason } = request.body || {}
      const value = Number(amount)
      if (!Number.isFinite(value) || value === 0) {
        return reply.status(400).send({ success: false, message: 'amount must be a non-zero number (negative for deductions)' })
      }
      await service.adminAdjust(request.params.vendorId, value, String(reason || ''), request.user?.id)
      return { success: true }
    },
  })

  fastify.post('/vendors/:vendorId/payouts', {
    preHandler: [fastify.authenticate, fastify.requirePermission('settlements.manage')],
    handler: async (request, reply) => {
      try {
        const payout = await service.createPayout(request.params.vendorId, {
          amount: request.body?.amount,
          notes: request.body?.notes,
          createdBy: request.user?.id,
          destination: request.body?.destination || 'WALLET',
        })
        return { success: true, data: payout }
      } catch (err) {
        if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ success: false, message: err.message, code: err.code })
        throw err
      }
    },
  })

  fastify.get('/payouts', {
    preHandler: [fastify.authenticate, fastify.requirePermission('settlements.view')],
    handler: async (request) => {
      const { page = 1, limit = 20 } = request.query || {}
      return service.listPayouts({ page: Number(page), limit: Math.min(100, Number(limit)) })
    },
  })

  fastify.post('/payouts/:id/mark-paid', {
    preHandler: [fastify.authenticate, fastify.requirePermission('settlements.manage')],
    handler: async (request, reply) => {
      try {
        const payout = await service.markPayoutPaid(request.params.id, {
          utrNumber: request.body?.utrNumber, actorId: request.user?.id,
        })
        if (!payout) return reply.status(404).send({ success: false, message: 'Payout not found' })
        return { success: true, data: payout }
      } catch (err) {
        if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ success: false, message: err.message, code: err.code })
        throw err
      }
    },
  })
}

/** Vendor routes — mounted at /api/v1/settlements (vendor-scoped) */
export const vendorSettlementsRoutes = async function settlementsVendorRoutes(fastify) {
  fastify.get('/summary', {
    preHandler: [fastify.authenticate, requireVendorScope({ requireVendor: true })],
    handler: async (request) => ({
      success: true,
      data: await service.vendorSummary(request.vendorId),
    }),
  })

  // The one number the vendor sees: wallet balance, what is held, what can be withdrawn, and earnings still in a return window.
  fastify.get('/wallet-summary', {
    preHandler: [fastify.authenticate, requireVendorScope({ requireVendor: true })],
    handler: async (request) => {
      const owner = await ownerUserId({ query }, request.vendorId)
      return { success: true, data: await walletSummary(request.vendorId, owner || request.user.id) }
    },
  })

  // Every delivered order whose money is still on hold: product, sale, commission, amount and the day it comes.
  fastify.get('/on-hold', {
    preHandler: [fastify.authenticate, requireVendorScope({ requireVendor: true })],
    handler: async (request) => ({ success: true, data: await moneyOnHold(request.vendorId) }),
  })

  fastify.get('/statement', {
    preHandler: [fastify.authenticate, requireVendorScope({ requireVendor: true })],
    handler: async (request) => {
      const { page = 1, limit = 20, entryType = '' } = request.query || {}
      return service.vendorStatement(request.vendorId, {
        page: Number(page), limit: Math.min(100, Number(limit)), entryType: String(entryType || ''),
      })
    },
  })

  fastify.get('/payouts', {
    preHandler: [fastify.authenticate, requireVendorScope({ requireVendor: true })],
    handler: async (request) => {
      const { status = '', page = 1, limit = 20 } = request.query || {}
      return { success: true, ...(await service.vendorPayouts(request.vendorId, { status: String(status), page: Number(page), limit: Number(limit) })) }
    },
  })

  fastify.post('/transfer-to-wallet', {
    preHandler: [fastify.authenticate, requireVendorScope({ requireVendor: true })],
    schema: { body: { type: 'object', required: ['amount'], properties: { amount: { type: 'number' }, idempotencyKey: { type: 'string', maxLength: 60 } }, additionalProperties: false } },
    handler: async (request, reply) => {
      try {
        const data = await service.transferToWallet(request.vendorId, request.user.id, request.body)
        return { success: true, data }
      } catch (err) {
        if (err.statusCode && err.statusCode < 500) {
          const extra = err.required != null ? { required: err.required, balance: err.balance, shortfall: err.shortfall } : {}
          return reply.code(err.statusCode).send({ success: false, message: err.message, code: err.code, ...extra })
        }
        throw err
      }
    },
  })
}
