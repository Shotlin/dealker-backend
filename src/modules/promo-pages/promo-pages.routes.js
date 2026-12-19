/**
 * Promo page routes.
 *   admin  → /api/v1/admin/promo-pages
 *   public → /api/v1/promo-pages/:slug
 *
 * Bodies carry no Fastify schema on purpose: the app-wide `removeAdditional`
 * setting would silently strip block options. The service validates them.
 *
 * @module modules/promo-pages/promo-pages.routes
 */

import { PromoPagesService } from './promo-pages.service.js'

const service = new PromoPagesService()

function send(reply, err) {
  if (err.statusCode) return reply.status(err.statusCode).send({ success: false, message: err.message, code: err.code })
  throw err
}

export const adminPromoPagesRoutes = async function promoPagesAdminRoutes(fastify) {
  // Same guard as the storefront theme screens.
  const admin = [fastify.authenticate, fastify.requireAdmin]
  const guard = (fn, status = 200) => async (request, reply) => {
    try { return reply.status(status).send({ success: true, data: await fn(request) }) } catch (e) { return send(reply, e) }
  }

  fastify.get('/', { preHandler: admin, handler: guard(() => service.list()) })
  fastify.post('/', { preHandler: admin, handler: guard((r) => service.create(r.body || {}, r.user?.id), 201) })
  fastify.get('/:id', { preHandler: admin, handler: guard((r) => service.get(r.params.id)) })
  fastify.put('/:id', { preHandler: admin, handler: guard((r) => service.update(r.params.id, r.body || {}, r.user?.id)) })
  fastify.delete('/:id', { preHandler: admin, handler: guard(async (r) => { await service.remove(r.params.id); return { deleted: true } }) })
  fastify.post('/:id/publish', { preHandler: admin, handler: guard((r) => service.publish(r.params.id, r.user?.id)) })
  fastify.post('/:id/unpublish', { preHandler: admin, handler: guard((r) => service.unpublish(r.params.id, r.user?.id)) })
}

export const publicPromoPagesRoutes = async function promoPagesPublicRoutes(fastify) {
  fastify.get('/:slug', async (request, reply) => {
    try {
      const data = await service.publicPage(request.params.slug)
      return reply.header('Cache-Control', 'no-cache').send({ success: true, data })
    } catch (e) { return send(reply, e) }
  })
}
