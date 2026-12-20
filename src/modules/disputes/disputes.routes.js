/**
 * Disputes & complaints — /api/v1/admin/disputes. Reading needs alerts.view, recording a vendor's answer alerts.manage.
 *
 * @module modules/disputes/disputes.routes
 */
import { addVendorNote, ENTITY_TYPES, getDispute, listDisputes } from './disputes.service.js'

const params = {
  type: 'object', required: ['type', 'id'],
  properties: { type: { type: 'string', enum: ENTITY_TYPES }, id: { type: 'string', format: 'uuid' } },
}

export async function adminDisputesRoutes(fastify) {
  const view = [fastify.authenticate, fastify.requirePermission('alerts.view')]
  const manage = [fastify.authenticate, fastify.requirePermission('alerts.manage')]
  const guard = (fn) => async (request, reply) => {
    try { return await fn(request) } catch (e) {
      if (e.statusCode) return reply.status(e.statusCode).send({ success: false, message: e.message, code: e.code })
      throw e
    }
  }

  fastify.get('/', { preHandler: view }, guard(async (r) => {
    const { source = '', state = 'open', vendorId = '', search = '', page = 1, limit = 20 } = r.query || {}
    return { success: true, ...(await listDisputes({ source: String(source).toUpperCase(), state: String(state), vendorId: String(vendorId), search, page, limit })) }
  }))
  fastify.get('/:type/:id', { preHandler: view, schema: { params } }, guard(async (r) => ({ success: true, data: await getDispute(r.params.type, r.params.id) })))
  fastify.post('/:type/:id/vendor-note', {
    preHandler: manage,
    schema: { params, body: { type: 'object', required: ['note'], properties: { note: { type: 'string', maxLength: 2000 }, vendorId: { type: 'string', format: 'uuid' } } } },
  }, guard(async (r) => ({ success: true, data: await addVendorNote(r.params.type, r.params.id, r.body, r.user.id) })))
}
