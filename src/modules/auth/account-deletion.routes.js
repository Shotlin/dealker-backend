import { env } from '../../config/env.js'
import { redis } from '../../config/redis.js'
import { validatePhone } from '../../middlewares/validatePhone.js'
import { AccountDeletionError, AccountDeletionService } from './account-deletion.service.js'
import { AuthRepository } from './auth.repository.js'
import { AuthService } from './auth.service.js'
import { otpRateLimit } from './otp-rate-limit.js'

const errorSchema = {
  type: 'object',
  required: ['code'],
  properties: { code: { type: 'string' }, message: { type: 'string' } },
}
const blockersSchema = {
  type: 'array',
  items: {
    type: 'object',
    required: ['type', 'message'],
    properties: {
      type: { type: 'string', enum: [
        'ACTIVE_ORDERS', 'OPEN_RETURNS_OR_DISPUTES', 'WALLET_BALANCE', 'OPEN_AUCTION_BID_OR_WIN',
        'PENDING_PAYOUT', 'OPEN_SELL_OR_REPAIR', 'VENDOR_ACTIVE_LISTINGS_ORDERS',
      ] },
      message: { type: 'string' },
      count: { type: 'integer', minimum: 1 },
      amount: { type: 'number', exclusiveMinimum: 0 },
    },
  },
}
const blockedSchema = { ...errorSchema, properties: { ...errorSchema.properties, blockers: blockersSchema } }
const deletedSchema = { type: 'object', required: ['deleted'], properties: { deleted: { type: 'boolean', const: true } } }
const authSchema = { tags: ['Auth'], security: [{ bearerAuth: [] }] }
const phoneSchema = { type: 'string', minLength: 10, maxLength: 15 }
const otpNamespace = userId => `account-deletion:${userId}`
const challengeKey = phone => `account-deletion:challenge:${phone}`
const consumeChallenge = `
  if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
  return 0
`

function sendDeletionError(reply, error) {
  if (!(error instanceof AccountDeletionError)) throw error
  const body = { code: error.code, message: error.message }
  if (error.blockers) body.blockers = error.blockers
  return reply.code(error.statusCode).send(body)
}

function disconnect(fastify, userId) {
  fastify.io?.in(`user:${userId}`).disconnectSockets(true)
}

export function registerAuthenticatedDeletion(fastify) {
  const deletion = new AccountDeletionService()
  fastify.get('/account/deletion-check', {
    preHandler: [fastify.authenticate],
    config: { accountDeletion: true },
    schema: {
      ...authSchema,
      summary: 'Check account deletion eligibility',
      response: {
        200: {
          type: 'object',
          required: ['can_delete', 'blockers'],
          properties: { can_delete: { type: 'boolean' }, blockers: blockersSchema },
        },
        403: errorSchema,
      },
    },
  }, async (request, reply) => {
    try {
      return await deletion.checkDeletion(request.user.id)
    } catch (error) {
      return sendDeletionError(reply, error)
    }
  })

  fastify.delete('/account', {
    preValidation: async request => { request.body ??= {} },
    preHandler: [fastify.authenticate],
    config: { accountDeletion: true, allowDeletedAccountReplay: true, rateLimit: { max: 5, timeWindow: '1 hour' } },
    schema: {
      ...authSchema,
      summary: 'Delete an account',
      body: { type: 'object', additionalProperties: false, properties: { reason: { type: 'string', maxLength: 500 } } },
      response: {
        200: {
          ...deletedSchema,
          required: ['deleted', 'scheduled_purge_at', 'success', 'message'],
          properties: {
            ...deletedSchema.properties,
            scheduled_purge_at: { type: ['string', 'null'], format: 'date-time' },
            success: { type: 'boolean', const: true },
            message: { type: 'string' },
          },
        },
        403: errorSchema,
        409: blockedSchema,
      },
    },
  }, async (request, reply) => {
    try {
      const result = await deletion.deleteAccount(request.user.id, { via: 'app', reason: request.body.reason })
      disconnect(fastify, request.user.id)
      reply.clearCookie('refreshToken', { path: '/api/v1/auth' })
      reply.clearCookie('accessToken', { path: '/' })
      return { ...result, success: true, message: 'Account deleted successfully' }
    } catch (error) {
      return sendDeletionError(reply, error)
    }
  })
}

export default async function publicAccountDeletionRoutes(fastify) {
  const repository = new AuthRepository()
  const auth = new AuthService(repository)
  const deletion = new AccountDeletionService()
  fastify.post('/request', {
    preHandler: [validatePhone],
    config: { rateLimit: otpRateLimit(auth, 5) },
    schema: {
      tags: ['Auth'],
      security: [],
      summary: 'Request an account deletion verification code',
      body: { type: 'object', required: ['phone'], additionalProperties: false, properties: { phone: phoneSchema } },
      response: { 200: { type: 'object', properties: { message: { type: 'string' } } } },
    },
  }, async request => {
    const { phone } = request.body
    try {
      const user = await repository.findByPhone(phone)
      const userId = user?.id ?? 'missing'
      await auth.sendOtp(phone, { namespace: otpNamespace(userId) })
      await redis.set(challengeKey(phone), userId, 'EX', env.OTP_EXPIRY_SECONDS)
    } catch {
      request.log.warn('Could not issue account deletion verification code')
    }
    return { message: 'If an account exists, follow the instructions sent to your phone.' }
  })

  fastify.post('/confirm', {
    preHandler: [validatePhone],
    config: { rateLimit: otpRateLimit(auth, 10) },
    schema: {
      tags: ['Auth'],
      security: [],
      summary: 'Verify a code and delete an existing account',
      body: {
        type: 'object',
        required: ['phone', 'otp'],
        additionalProperties: false,
        properties: { phone: phoneSchema, otp: { type: 'string', minLength: 4, maxLength: 8 } },
      },
      response: { 200: deletedSchema, 400: errorSchema, 403: errorSchema, 409: blockedSchema },
    },
  }, async (request, reply) => {
    const { phone, otp } = request.body
    const pendingId = await redis.get(challengeKey(phone))
    const verification = await auth.verifyPhoneOtp(phone, otp, { namespace: otpNamespace(pendingId ?? 'missing') })
    if (!verification.success) return reply.code(400).send({ code: 'INVALID_OTP', message: verification.message })

    if (!pendingId || pendingId === 'missing' || !await redis.eval(consumeChallenge, 1, challengeKey(phone), pendingId)) {
      return reply.code(400).send({ code: 'INVALID_OTP', message: 'Request a new account deletion code.' })
    }
    try {
      await deletion.deleteAccount(pendingId, { via: 'web', expectedPhone: phone })
      disconnect(fastify, pendingId)
      return { deleted: true }
    } catch (error) {
      return sendDeletionError(reply, error)
    }
  })
}
