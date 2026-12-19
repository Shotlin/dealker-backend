/**
 * App diagnostics.
 *   public → POST /api/v1/app-diagnostics/events   (customer app, signed in or not)
 *   admin  → GET  /api/v1/admin/app-diagnostics/devices
 *            GET  /api/v1/admin/app-diagnostics/devices/:deviceId/events
 *
 * @module modules/app-diagnostics/app-diagnostics.routes
 */

import { AppDiagnosticsService, isUuid } from './app-diagnostics.service.js'

const service = new AppDiagnosticsService()

function send(reply, err) {
  if (err.statusCode) return reply.status(err.statusCode).send({ success: false, message: err.message, code: err.code })
  throw err
}

export const publicAppDiagnosticsRoutes = async function appDiagnosticsPublic(fastify) {
  const tryAttachUser = async (request) => {
    try {
      if (typeof fastify.optionalAuth === 'function') await fastify.optionalAuth(request)
      else await request.jwtVerify()
    } catch { /* signed out */ }
  }
  fastify.post('/events', {
    preHandler: [tryAttachUser],
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
    bodyLimit: 256 * 1024,
    handler: async (request, reply) => {
      try {
        // APP_DIAGNOSTICS=off on the server tells every app to stop sending.
        if (process.env.APP_DIAGNOSTICS === 'off') return { success: true, data: { stored: 0, enabled: false } }
        const userId = isUuid(request.user?.id) ? request.user.id : null
        const out = await service.record(request.body || {}, { userId, ip: request.ip })
        return { success: true, data: { ...out, enabled: true } }
      } catch (e) { return send(reply, e) }
    },
  })
}

export const adminAppDiagnosticsRoutes = async function appDiagnosticsAdmin(fastify) {
  const admin = [fastify.authenticate, fastify.requireAdmin]
  fastify.get('/devices', {
    preHandler: admin,
    handler: async (r, reply) => {
      try { return { success: true, data: await service.devices(r.query || {}) } } catch (e) { return send(reply, e) }
    },
  })
  fastify.get('/devices/:deviceId/events', {
    preHandler: admin,
    handler: async (r, reply) => {
      try { return { success: true, data: await service.events(r.params.deviceId, r.query || {}) } } catch (e) { return send(reply, e) }
    },
  })
}
