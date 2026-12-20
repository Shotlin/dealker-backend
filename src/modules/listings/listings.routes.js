import { listingsService as svc } from './listings.service.js'
import { requireVendorScope } from '../../middlewares/vendor-scope.js'
import * as units from '../listing-units/units.service.js'
import { assertOwned } from '../device-invoices/device-invoices.service.js'

const wrap = (fn) => async (req, reply) => {
  try { return await fn(req, reply) } catch (e) {
    if (e?.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ success: false, message: e.message, code: e.code })
    throw e
  }
}

const bodySchema = {
  type: 'object',
  properties: {
    name: { type: 'string', minLength: 3, maxLength: 200 }, brand: { type: 'string', maxLength: 100 },
    categoryId: { type: 'string', format: 'uuid' }, ownerVendorId: { type: 'string', format: 'uuid' }, description: { type: 'string', maxLength: 5000 },
    condition: { enum: ['NEW', 'OPEN_BOX', 'REFURBISHED', 'USED_LIKE_NEW', 'USED_GOOD', 'USED_FAIR'] },
    conditionNotes: { type: 'string', maxLength: 1000 }, usageDuration: { type: 'string', maxLength: 100 },
    warrantyInfo: { type: 'string', maxLength: 200 }, accessoriesIncluded: { type: 'string', maxLength: 300 },
    batteryHealth: { type: ['integer', 'null'], minimum: 1, maximum: 100 }, serialNumber: { type: 'string', maxLength: 100 }, imei: { type: 'string', maxLength: 20 },
    hasInvoice: { type: 'boolean' }, images: { type: 'array', items: { type: 'string' }, maxItems: 8 },
    price: { type: 'number', minimum: 0 }, mrp: { type: ['number', 'null'], minimum: 0 }, stock: { type: 'integer', minimum: 0, maximum: 100000 },
    sku: { type: 'string', maxLength: 80 }, hsnCode: { type: 'string', maxLength: 20 }, gstRate: { type: ['number', 'null'] },
    specifications: { type: 'object' }, handlingTimeDays: { type: 'integer', minimum: 0, maximum: 30 }, returnPolicyDays: { type: 'integer', minimum: 0, maximum: 60 },
    codEligible: { type: 'boolean' },
    partialPaymentEnabled: { type: 'boolean' }, partialType: { enum: ['PERCENT', 'FLAT'] }, partialValue: { type: 'number', minimum: 0 }, partialAdminLocked: { type: 'boolean' }, nationwide: { type: 'boolean' }, localDelivery: { type: 'boolean' }, weightGrams: { type: ['integer', 'null'], minimum: 1 },
    exchangeEnabled: { type: 'boolean' }, sellB2c: { type: 'boolean' }, sellB2b: { type: 'boolean' },
    wholesalePrice: { type: ['number', 'null'], minimum: 0 }, moq: { type: 'integer', minimum: 1, maximum: 10000 },
    b2bDiscountPct: { type: ['number', 'null'], minimum: 0, maximum: 50 }, b2bNotes: { type: ['string', 'null'], maxLength: 500 },
    videoUrl: { type: ['string', 'null'], maxLength: 2048 }, vendorQc: { type: ['object', 'null'] },
    highlights: { type: ['array', 'null'], items: { type: 'string', maxLength: 120 }, maxItems: 6 },
    unitQc: { type: 'array', maxItems: 500, items: { type: 'object' } }, unitImeis: { type: 'array', maxItems: 500, items: { type: ['string', 'null'] } },
    // Optional purchase invoice (NEW devices: listing level; used phones: per device, null where none) and one visual checklist per device.
    invoiceId: { type: 'string', format: 'uuid' },
    unitInvoiceIds: { type: 'array', maxItems: 500, items: { type: ['string', 'null'], format: 'uuid' } },
    // `answers` has no declared properties on purpose: the answers are validated against the checklist and a declared
    // sub-schema would make the server's removeAdditional strip them.
    unitChecklists: { type: 'array', maxItems: 500, items: { type: 'object', properties: { answers: { type: 'object' }, batteryHealth: { type: 'integer', minimum: 1, maximum: 100 }, notes: { type: 'string', maxLength: 300 } } } },
  },
  additionalProperties: false,
}

/** Admin: every listing (admin + vendor) — /api/v1/admin/listings */
export async function adminListingRoutes(fastify) {
  const pre = [fastify.authenticate, fastify.requireAdmin]
  const scope = (req) => ({ vendorId: null, actorId: req.userId || req.user.id })

  fastify.get('/', { preHandler: pre }, wrap(async (req) => ({ success: true, ...(await svc.list(scope(req), req.query || {})) })))
  fastify.get('/stats', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await svc.stats(scope(req)) })))
  fastify.get('/vendors', { preHandler: pre }, wrap(async () => ({ success: true, data: await svc.vendorsFilter() })))
  fastify.get('/:id', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await svc.detail(req.params.id, scope(req)) })))
  fastify.post('/', { preHandler: pre, schema: { body: bodySchema } }, wrap(async (req, reply) =>
    reply.code(201).send({ success: true, data: await svc.create(req.body, scope(req)) })))
  fastify.patch('/:id', { preHandler: pre, schema: { body: bodySchema } }, wrap(async (req) =>
    ({ success: true, data: await svc.update(req.params.id, req.body, scope(req)) })))
  // Per-device reports, so staff can watch the videos a seller added for each device.
  fastify.get('/:id/units', { preHandler: pre }, wrap(async (req) => {
    await svc.detail(req.params.id, scope(req))
    return { success: true, data: await units.vendorUnits(req.params.id) }
  }))
  fastify.post('/:id/approve', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await svc.approve(req.params.id, scope(req).actorId) })))
  fastify.post('/:id/reject', { preHandler: pre, schema: { body: { type: 'object', required: ['reason'], properties: { reason: { type: 'string', maxLength: 500 } } } } },
    wrap(async (req) => ({ success: true, data: await svc.reject(req.params.id, req.body.reason, scope(req).actorId) })))
  fastify.patch('/:id/status', { preHandler: pre, schema: { body: { type: 'object', required: ['listingStatus'], properties: { listingStatus: { enum: ['ACTIVE', 'PAUSED'] } } } } },
    wrap(async (req) => ({ success: true, data: await svc.setStatus(req.params.id, req.body.listingStatus, scope(req)) })))
  fastify.delete('/:id', { preHandler: pre }, wrap(async (req) => { await svc.remove(req.params.id, scope(req)); return { success: true } }))
}

/** Vendor: own listings only — /api/v1/vendor/listings (always created as PENDING) */
export async function vendorListingRoutes(fastify) {
  const pre = [fastify.authenticate, requireVendorScope({ requireVendor: true })]
  const scope = (req) => ({ vendorId: req.vendorId, actorId: req.userId || req.user.id })

  fastify.get('/', { preHandler: pre }, wrap(async (req) => ({ success: true, ...(await svc.list(scope(req), req.query || {})) })))
  fastify.get('/stats', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await svc.stats(scope(req)) })))
  fastify.get('/:id', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await svc.detail(req.params.id, scope(req)) })))
  fastify.post('/', { preHandler: pre, schema: { body: bodySchema } }, wrap(async (req, reply) =>
    reply.code(201).send({ success: true, data: await svc.create(req.body, scope(req)) })))
  fastify.patch('/:id', { preHandler: pre, schema: { body: bodySchema } }, wrap(async (req) =>
    ({ success: true, data: await svc.update(req.params.id, req.body, scope(req)) })))
  // Per-device QC (Device 1 … N) of one of the vendor's own used / refurbished / open-box listings.
  fastify.get('/:id/units', { preHandler: pre }, wrap(async (req) => {
    await svc.detail(req.params.id, scope(req))
    return { success: true, data: await units.vendorUnits(req.params.id) }
  }))
  fastify.get('/:id/units/:unitNo', { preHandler: pre }, wrap(async (req) => {
    await svc.detail(req.params.id, scope(req))
    const all = await units.unitsOf(req.params.id)
    const u = all.find((x) => x.unit_no === Number(req.params.unitNo))
    if (!u) return { success: false, message: 'Device not found', code: 'NOT_FOUND' }
    return { success: true, data: { unit_no: u.unit_no, imei: u.imei, qc: u.qc, score: u.qc_score, sold: u.sold, battery_health: u.battery_health, invoice_id: u.invoice_id || null, checklist: u.checklist || null } }
  }))
  // Replace one device's QC: the old v2 body ({qc}) or the visual checklist ({checklist:{answers}, batteryHealth, notes}).
  fastify.put('/:id/units/:unitNo', { preHandler: pre, schema: { body: { type: 'object', properties: {
    qc: { type: 'object' }, batteryHealth: { type: 'integer', minimum: 1, maximum: 100 }, notes: { type: 'string', maxLength: 300 },
    checklist: { type: 'object', properties: { answers: { type: 'object' }, batteryHealth: { type: 'integer', minimum: 1, maximum: 100 }, notes: { type: 'string', maxLength: 300 } } },
  } } } }, wrap(async (req) => {
    await svc.detail(req.params.id, scope(req))
    const b = req.body || {}
    if (!b.qc && !b.checklist) throw Object.assign(new Error('Send the device QC'), { statusCode: 422, code: 'VALIDATION' })
    const checklist = b.checklist ? { answers: b.checklist.answers, batteryHealth: b.batteryHealth ?? b.checklist.batteryHealth, notes: b.notes ?? b.checklist.notes } : null
    return { success: true, data: await units.updateUnit(req.params.id, Number(req.params.unitNo), b.qc, scope(req).actorId, { checklist }) }
  }))
  fastify.put('/:id/units/:unitNo/invoice', { preHandler: pre, schema: { params: { type: 'object', required: ['id', 'unitNo'], properties: { id: { type: 'string', format: 'uuid' }, unitNo: { type: 'integer', minimum: 1 } } }, body: { type: 'object', required: ['invoiceId'], properties: { invoiceId: { type: 'string', format: 'uuid' } } } } }, wrap(async (req) => {
    await svc.detail(req.params.id, scope(req))
    await assertOwned(scope(req).vendorId, [req.body.invoiceId])
    return { success: true, data: await units.setUnitInvoice(req.params.id, Number(req.params.unitNo), req.body.invoiceId) }
  }))
  fastify.put('/:id/units/:unitNo/imei', { preHandler: pre, schema: { params: { type: 'object', required: ['id', 'unitNo'], properties: { id: { type: 'string', format: 'uuid' }, unitNo: { type: 'integer', minimum: 1 } } }, body: { type: 'object', required: ['imei'], additionalProperties: false, properties: { imei: { type: 'string', pattern: '^[0-9]{15}$' } } } } }, wrap(async (req) => {
    await svc.detail(req.params.id, scope(req))
    return { success: true, data: await units.setUnitImei(req.params.id, Number(req.params.unitNo), req.body.imei) }
  }))
  fastify.put('/:id/units/:unitNo/photos', { preHandler: pre, schema: { params: { type: 'object', required: ['id', 'unitNo'], properties: { id: { type: 'string', format: 'uuid' }, unitNo: { type: 'integer', minimum: 1 } } }, body: { type: 'object', required: ['photos'], additionalProperties: false, properties: { photos: { type: 'array', minItems: 2, maxItems: 8, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 2048, pattern: '^https?://' } }, videoUrl: { type: ['string', 'null'], maxLength: 2048, pattern: '^https?://' } } } } }, wrap(async (req) => {
    await svc.detail(req.params.id, scope(req))
    return { success: true, data: await units.setUnitPhotos(req.params.id, Number(req.params.unitNo), req.body.photos, req.body.videoUrl) }
  }))
  fastify.patch('/:id/status', { preHandler: pre, schema: { body: { type: 'object', required: ['listingStatus'], properties: { listingStatus: { enum: ['ACTIVE', 'PAUSED'] } } } } },
    wrap(async (req) => ({ success: true, data: await svc.setStatus(req.params.id, req.body.listingStatus, scope(req)) })))
  fastify.delete('/:id', { preHandler: pre }, wrap(async (req) => { await svc.remove(req.params.id, scope(req)); return { success: true } }))
}
