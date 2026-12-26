/** GET /api/v1/manage/pending-work — vendor app: what waits for me (home card and the pop-up on opening the app). */
import { requireVendorScope } from '../../middlewares/vendor-scope.js'
import { pendingWork } from './pending-work.service.js'

export default async function pendingWorkRoutes(fastify) {
  fastify.get('/', { preHandler: [fastify.authenticate, requireVendorScope({ requireVendor: true })] },
    async (request) => ({ success: true, data: await pendingWork({ vendorId: request.vendorId, userId: request.user.id }) }))
}
