/** Vendor chat inbox — GET /api/v1/manage/chats (vendors only). */
import { isPlatformUser, requireVendorScope } from '../../middlewares/vendor-scope.js'
import { listVendorChats } from './vendor-chats.service.js'

export default async function vendorChatsRoutes(fastify) {
  const vendorOnly = async (request, reply) => {
    if (!request.vendorId || isPlatformUser(request.user)) return reply.code(403).send({ success: false, code: 'FORBIDDEN', message: 'Only vendors can do this' })
  }
  fastify.get('/', { preHandler: [fastify.authenticate, requireVendorScope(), vendorOnly] }, async (request) => ({
    success: true,
    data: await listVendorChats({ vendorId: request.vendorId, userId: request.userId || request.user?.id }),
  }))
}
