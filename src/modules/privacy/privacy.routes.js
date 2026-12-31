import * as privacy from './privacy.service.js'

const str = (maxLength, minLength = 0) => ({ type: 'string', minLength, maxLength })
const app = { type: 'string', enum: ['CUSTOMER', 'VENDOR', 'WEB'] }
const language = str(8, 2)
// removeAdditional: every accepted field must be declared here.
const body = (required, properties) => ({ body: { type: 'object', required, properties, additionalProperties: false } })
const ok = (data) => ({ success: true, data })

export async function privacyRoutes(fastify) {
  const auth = { preHandler: [fastify.authenticate] }
  const me = (request) => request.user.id

  fastify.get('/status', auth, async (request) => ok(await privacy.getStatus(me(request))))
  fastify.get('/my-data', auth, async (request) => ok(await privacy.dataSummary(me(request))))

  fastify.post('/consent', {
    ...auth,
    schema: body(['app', 'accepted', 'age_18'], {
      app, language, accepted: { type: 'boolean' }, age_18: { type: 'boolean' }, marketing: { type: 'boolean' },
    }),
  }, async (request) => ok(await privacy.giveConsent(me(request), request.body)))

  fastify.put('/marketing', {
    ...auth, schema: body(['app', 'granted'], { app, language, granted: { type: 'boolean' } }),
  }, async (request) => ok(await privacy.setMarketing(me(request), request.body)))

  fastify.put('/nominee', {
    ...auth,
    schema: body(['name', 'phone'], { name: str(120, 2), phone: { type: 'string', pattern: '^[6-9][0-9]{9}$' }, relation: str(60) }),
  }, async (request) => ok(await privacy.setNominee(me(request), request.body)))

  fastify.delete('/nominee', auth, async (request) => { await privacy.removeNominee(me(request)); return { success: true } })

  fastify.get('/requests', auth, async (request) => ok(await privacy.listRequests(me(request))))

  fastify.post('/requests', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 10, timeWindow: '1 hour' } },
    schema: body(['type'], { type: { type: 'string', enum: privacy.REQUEST_TYPES }, details: str(2000) }),
  }, async (request, reply) => reply.code(201).send(ok(await privacy.createRequest(me(request), request.body))))
}

export async function adminPrivacyRoutes(fastify) {
  const auth = { preHandler: [fastify.authenticate, fastify.requireAdmin] }

  fastify.get('/requests', {
    ...auth, schema: { querystring: { type: 'object', properties: { status: { type: 'string', enum: privacy.REQUEST_STATUSES } } } },
  }, async (request) => ok(await privacy.adminListRequests(request.query)))

  fastify.patch('/requests/:id', {
    ...auth,
    schema: {
      params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
      ...body(['status'], { status: { type: 'string', enum: privacy.REQUEST_STATUSES }, response: str(4000) }),
    },
  }, async (request) => ok(await privacy.adminUpdateRequest(request.params.id, request.user.id, request.body)))
}
