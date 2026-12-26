/**
 * Delhivery courier routes.
 *   /api/v1/manage/courier  vendor app (own orders only)
 *   /api/v1/admin/courier   admin dashboard (any order)
 * @module modules/courier-bookings/courier-bookings.routes
 */
import { requireVendorScope } from '../../middlewares/vendor-scope.js'
import * as courier from './courier-bookings.service.js'
import { listPricing, savePricing } from './delivery-pricing.service.js'

const wrap = (fn) => async (req, reply) => {
  try { return await fn(req, reply) } catch (e) {
    if (e?.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ success: false, code: e.code, message: e.message })
    if (e?.statusCode) return reply.code(e.statusCode).send({ success: false, code: e.code, message: e.message })
    throw e
  }
}
const sendPdf = (reply, { pdf, fileName }) => reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `inline; filename="${fileName}"`)
  .header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').send(pdf)

function register(fastify, pre, scopeOf) {
  const opts = (req) => ({ vendorId: scopeOf(req), leg: req.query?.leg || req.body?.leg || null })
  fastify.get('/status', { preHandler: pre }, wrap(async () => ({ success: true, data: await courier.availability() })))
  fastify.get('/:kind/:orderId', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await courier.getBooking(req.params.kind, req.params.orderId, opts(req)),
    suggestedWeightGrams: await courier.suggestedWeight(req.params.kind, req.params.orderId, opts(req)) })))
  fastify.get('/:kind/:orderId/charge', { preHandler: pre }, wrap(async (req) => ({ success: true,
    data: await courier.bookingCharge(req.params.kind, req.params.orderId, { ...opts(req), weightGrams: Math.round(Number(req.query?.weightGrams)) || null }) })))
  // the packed weight is mandatory: Delhivery charges by it
  fastify.post('/:kind/:orderId/book', { preHandler: pre }, wrap(async (req, reply) => {
    const weightGrams = Math.round(Number(req.body?.weightGrams))
    if (!(weightGrams >= 50 && weightGrams <= 30000)) return reply.code(422).send({ success: false, code: 'WEIGHT_REQUIRED', message: 'Enter the packed parcel weight in grams (50 to 30000). If you see no weight box, update the app.' })
    return { success: true, data: await courier.book(req.params.kind, req.params.orderId, { ...opts(req), actorId: req.user.id, weightGrams }) }
  }))
  fastify.get('/:kind/:orderId/label.pdf', { preHandler: pre }, wrap(async (req, reply) => sendPdf(reply, await courier.label(req.params.kind, req.params.orderId, opts(req)))))
  fastify.post('/:kind/:orderId/pickup', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await courier.requestPickup(req.params.kind, req.params.orderId, { ...opts(req), date: req.body?.date, time: req.body?.time, packages: req.body?.packages }) })))
  fastify.post('/:kind/:orderId/track', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await courier.track(req.params.kind, req.params.orderId, opts(req)) })))
  fastify.post('/:kind/:orderId/cancel', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await courier.cancel(req.params.kind, req.params.orderId, opts(req)) })))
}

/** Vendor app — /api/v1/manage/courier */
export default async function vendorCourierRoutes(fastify) {
  register(fastify, [fastify.authenticate, requireVendorScope({ requireVendor: true })], (req) => req.vendorId)
}

/** Admin dashboard — /api/v1/admin/courier */
export async function adminCourierRoutes(fastify) {
  const view = [fastify.authenticate, fastify.requirePermission('shipping.view')]
  // which price each kind of cart order uses: Dealkr's own or Delhivery's
  fastify.get('/pricing', { preHandler: view }, wrap(async () => ({ success: true, data: { flows: await listPricing(), delhivery: await courier.availability() } })))
  fastify.put('/pricing/:flow', { preHandler: [fastify.authenticate, fastify.requirePermission('shipping_providers.manage')] }, wrap(async (req) => ({ success: true, data: await savePricing(req.params.flow, req.body || {}, req.user.id) })))
  // Delhivery's price calculator: nothing is booked
  fastify.get('/rate', { preHandler: view }, wrap(async (req) => {
    const { shopPin, customerPin, weightGrams, trip, cod } = req.query || {}
    return { success: true, data: await courier.lookupRate({ leg: trip === 'REVERSE' ? 'REVERSE' : 'FORWARD', shopPin, customerPin, weightGrams: Number(weightGrams), cod: Number(cod) || 0 }) }
  }))
  fastify.get('/:kind/:orderId/cost', { preHandler: view }, wrap(async (req) => ({ success: true,
    data: await courier.parcelCost(req.params.kind, req.params.orderId, { leg: req.query?.leg || null, weightGrams: Math.round(Number(req.query?.weightGrams)) || null }) })))
  register(fastify, [fastify.authenticate, fastify.requirePermission('shipping.manage')], () => null)
  fastify.get('/', { preHandler: [fastify.authenticate, fastify.requirePermission('shipping.view')] },
    wrap(async (req) => ({ success: true, ...(await courier.listBookings({ page: Number(req.query?.page) || 1, limit: Math.min(100, Number(req.query?.limit) || 25), status: String(req.query?.status || '') })) })))
}
