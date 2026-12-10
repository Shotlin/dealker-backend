import * as svc from './sms-settings.service.js'
import { success, error } from '../../utils/apiResponse.js'

/**
 * SMS OTP admin routes. Prefix: /api/v1/admin/sms-settings. Admin only.
 *   GET  /               settings (key masked)
 *   PUT  /               save key / template / on-off / demo numbers
 *   POST /test           check a key against 2Factor (balance), no SMS sent
 *   POST /test-otp/send  send a real OTP SMS to a phone
 *   POST /test-otp/verify  type the code back
 */
export default async function smsSettingsRoutes(fastify) {
  const pre = [fastify.authenticate, fastify.requireAdmin]
  const limit = { rateLimit: { max: 10, timeWindow: '10 minutes' } }
  const guard = (fn, message) => async (request, reply) => {
    try {
      return reply.send(success(await fn(request), message))
    } catch (err) {
      if (err instanceof svc.SmsSettingsError) return reply.code(err.statusCode).send(error(err.message, err.code))
      throw err
    }
  }
  fastify.get('/', { preHandler: pre }, guard(() => svc.getAdminSettings(), 'SMS settings fetched'))
  fastify.put('/', { preHandler: pre }, guard((r) => svc.saveSettings(r.body || {}, r.user?.id), 'SMS settings saved'))
  fastify.post('/test', { preHandler: pre, config: limit }, guard((r) => svc.testKey(r.body || {}), 'Test complete'))
  fastify.post('/test-otp/send', { preHandler: pre, config: limit }, guard((r) => svc.sendTestOtp(r.body || {}, r.user?.id), 'Test OTP request done'))
  fastify.post('/test-otp/verify', { preHandler: pre, config: limit }, guard((r) => svc.verifyTestOtp(r.body || {}, r.user?.id), 'Test OTP checked'))
}
