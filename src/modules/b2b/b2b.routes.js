import { vendorShops, vendorShopFollow } from './vendor-shops.service.js'
import { markPacked } from '../listing-units/units.service.js'
import { b2b } from './b2b.service.js'
import { b2bHomeAds } from './home-ads.js'
import { remindBalance } from '../balance-reminders/balance-reminders.service.js'
import { demandLeadGate } from './demand-lock.js'
import { loadWholesaleCart, saveWholesaleCart } from './wholesale-cart.service.js'
import { requireVendorScope } from '../../middlewares/vendor-scope.js'
import { readInvoiceUpload, attachOrderInvoice, sendOrderInvoice } from '../invoices/order-invoice.js'

const uuid = { type: 'string', format: 'uuid' }
const wrap = (fn) => async (req, reply) => {
  try { return await fn(req, reply) } catch (e) {
    // 502/503 are deliberate (payment gateway down / refund could not be sent): show their message instead of a generic error
    if (e?.statusCode && (e.statusCode < 500 || [502, 503].includes(e.statusCode))) {
      const wallet = e.required != null ? { required: e.required, balance: e.balance, shortfall: e.shortfall } : {}
      const priceChanged = e.code === 'PRICE_CHANGED' && e.data ? { data: e.data } : {}
      return reply.code(e.statusCode).send({ success: false, message: e.message, code: e.code, ...wallet, ...priceChanged })
    }
    throw e
  }
}

const requirementBody = {
  type: 'object', required: ['productName', 'quantity', 'responseDeadline'],
  properties: {
    title: { type: 'string', maxLength: 200 }, productName: { type: 'string', minLength: 2, maxLength: 200 }, brand: { type: 'string', maxLength: 100 },
    categoryId: uuid, conditionPref: { enum: ['ANY', 'NEW', 'USED_OR_REFURBISHED'] }, quantity: { type: 'integer', minimum: 1, maximum: 100000 },
    targetPrice: { type: ['number', 'null'], minimum: 0 }, description: { type: 'string', maxLength: 3000 }, deliveryCity: { type: 'string', maxLength: 100 },
    deliveryPincode: { type: 'string', maxLength: 10 }, responseDeadline: { type: 'string' }, requiredBy: { type: 'string' },
    storage: { type: 'string', maxLength: 20 }, targetPriceMax: { type: ['number', 'null'], minimum: 0 },
    minBatteryHealth: { type: ['integer', 'null'], minimum: 1, maximum: 100 }, displayPref: { enum: ['ANY', 'ORIGINAL', 'GRADE_AB'] },
    fulfilmentPref: { enum: ['ANY', 'PICKUP', 'DELIVERY'] }, isUrgent: { type: 'boolean' },
  }, additionalProperties: false,
}
const quoteBody = {
  type: 'object', required: ['quantity', 'listingId', 'unitNos', 'devicePrices'],
  properties: {
    quantity: { type: 'integer', minimum: 1 }, unitPrice: { type: 'number', minimum: 0 },
    condition: { enum: ['NEW', 'OPEN_BOX', 'REFURBISHED', 'USED_LIKE_NEW', 'USED_GOOD', 'USED_FAIR'] },
    deliveryDays: { type: 'integer', minimum: 0, maximum: 60 }, note: { type: 'string', maxLength: 1000 }, photos: { type: 'array', items: { type: 'string' }, maxItems: 6 },
    listingId: uuid,
    unitNos: { type: 'array', minItems: 1, maxItems: 2000, uniqueItems: true, items: { type: 'integer', minimum: 1 } },
    devicePrices: { type: 'array', minItems: 1, maxItems: 2000, items: {
      type: 'object', required: ['unitNo', 'unitPrice'], additionalProperties: false,
      properties: { unitNo: { type: 'integer', minimum: 1 }, unitPrice: { type: 'number', minimum: 0.01 } },
    } },
  }, additionalProperties: false,
}

/** Vendor app — /api/v1/vendor/b2b (same mobile app as customers; vendor mode) */
export async function vendorB2bRoutes(fastify) {
  const pre = [fastify.authenticate, requireVendorScope({ requireVendor: true }), demandLeadGate]
  const actor = (req) => ({ userId: req.userId || req.user.id, vendorId: req.vendorId, label: 'Vendor' })

  fastify.get('/requirements', { preHandler: pre }, wrap(async (req) => ({ success: true, ...(await b2b.listForVendor(req.vendorId, req.query || {})) })))
  fastify.get('/shops', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await vendorShops(req.vendorId) })))
  fastify.get('/shops/:id', { preHandler: pre, schema: { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } }, wrap(async (req, reply) => {
    const shop = (await vendorShops(req.vendorId, req.params.id))[0]
    return shop ? { success: true, data: shop } : reply.code(404).send({ success: false, message: 'Shop not found' })
  }))
  fastify.get('/shops/:id/products', { preHandler: pre, schema: { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } }, wrap(async (req, reply) => {
    if (!(await vendorShops(req.vendorId, req.params.id)).length) return reply.code(404).send({ success: false, message: 'Shop not found' })
    return { success: true, ...(await b2b.wholesaleList(req.vendorId, { ...req.query, shopId: req.params.id })) }
  }))
  for (const [method, following] of [['POST', true], ['DELETE', false]]) {
    fastify.route({ method, url: '/shops/:id/follow', preHandler: pre, schema: { params: { type: 'object', properties: { id: uuid }, required: ['id'] } }, handler: wrap(async (req, reply) => {
      const data = await vendorShopFollow(req.vendorId, req.params.id, following)
      return data ? { success: true, data } : reply.code(404).send({ success: false, message: 'Shop not found' })
    }) })
  }
  // Wholesale shelf: other vendors' B2B listings (browse → buy at the listed price)
  // The B2B cart, mirrored for Abandoned Cart · B2B and restored after an app restart
  fastify.get('/wholesale-cart', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await loadWholesaleCart(actor(req).userId, req.vendorId) })))
  fastify.put('/wholesale-cart', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['lines'], additionalProperties: false, properties: { lines: { type: 'array', maxItems: 50, items: { type: 'object', required: ['listingId', 'quantity'], properties: { listingId: uuid, quantity: { type: 'integer', minimum: 1, maximum: 100000 }, unitNos: { type: 'array', maxItems: 500, items: { type: 'integer', minimum: 1 } } } } } } } },
  }, wrap(async (req) => ({ success: true, data: await saveWholesaleCart(actor(req).userId, req.vendorId, req.body.lines, fastify) })))
  fastify.get('/wholesale', { preHandler: pre }, wrap(async (req) => ({ success: true, ...(await b2b.wholesaleList(req.vendorId, req.query || {})) })))
  fastify.get('/home-ads', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2bHomeAds.forVendor(req.vendorId) })))
  fastify.get('/wholesale/categories', { preHandler: pre }, wrap(async (req) => ({ success: true, ...(await b2b.wholesaleCategories(req.vendorId)) })))
  fastify.get('/wholesale/:id', { preHandler: pre, schema: { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } },
    wrap(async (req) => ({ success: true, data: await b2b.wholesaleDetail(req.vendorId, req.params.id) })))
  fastify.post('/wholesale/:id/order', {
    preHandler: pre,
    schema: { params: { type: 'object', properties: { id: uuid }, required: ['id'] }, body: { type: 'object', required: ['quantity'], properties: { quantity: { type: 'integer', minimum: 1, maximum: 100000 }, unitNos: { type: 'array', maxItems: 500, items: { type: 'integer', minimum: 1 } }, expectedUnitPrice: { type: 'number', minimum: 0 } }, additionalProperties: false } },
  }, wrap(async (req, reply) => reply.code(201).send({ success: true, data: await b2b.wholesaleBuy(req.params.id, req.body.quantity, actor(req), req.body.unitNos, { expectedUnitPrice: req.body.expectedUnitPrice }) })))
  // Razorpay Checkout for one or many wholesale orders (the cart pays once)
  fastify.post('/pay/razorpay/order', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['requirementIds'], properties: { requirementIds: { type: 'array', items: uuid, minItems: 1, maxItems: 25 }, partial: { type: 'boolean' }, expectedAmount: { type: 'number', minimum: 0 } }, additionalProperties: false } },
  }, wrap(async (req) => ({ success: true, data: await b2b.razorpayOrder(req.body.requirementIds, actor(req), { partial: req.body.partial === true, expectedAmount: req.body.expectedAmount }) })))
  fastify.post('/pay/razorpay/verify', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['razorpayOrderId', 'razorpayPaymentId', 'razorpaySignature'], properties: { razorpayOrderId: { type: 'string', maxLength: 64 }, razorpayPaymentId: { type: 'string', maxLength: 64 }, razorpaySignature: { type: 'string', maxLength: 128 } }, additionalProperties: false } },
  }, wrap(async (req) => ({ success: true, data: await b2b.razorpayVerify(req.body, actor(req)) })))
  fastify.post('/pay/razorpay/sync', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['razorpayOrderId'], properties: { razorpayOrderId: { type: 'string', maxLength: 64 } }, additionalProperties: false } },
  }, wrap(async (req) => ({ success: true, data: await b2b.razorpaySync(req.body.razorpayOrderId, actor(req)) })))
  fastify.get('/demand/summary', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2b.demandSummary(req.vendorId) })))
  fastify.get('/wallet', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2b.walletFor(req.vendorId) })))
  fastify.get('/requirements/:id/match', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2b.matchFor(req.params.id, req.vendorId) })))
  fastify.post('/requirements/:id/stock', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['quantity'], additionalProperties: false, properties: { quantity: { type: 'integer', minimum: 1, maximum: 100000 }, condition: { type: 'string', maxLength: 20 } } } },
  }, wrap(async (req) => ({ success: true, data: await b2b.addDemandStock(req.params.id, req.vendorId, req.body) })))
  fastify.post('/requirements/:id/dismiss', { preHandler: pre }, wrap(async (req) => { await b2b.dismiss(req.params.id, req.vendorId); return { success: true } }))
  fastify.post('/requirements', { preHandler: pre, schema: { body: requirementBody } }, wrap(async (req, reply) =>
    reply.code(201).send({ success: true, data: await b2b.createRequirement(req.body, actor(req)) })))
  fastify.get('/requirements/:id', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2b.detail(req.params.id, { vendorId: req.vendorId }) })))
  fastify.post('/requirements/:id/cancel', { preHandler: pre }, wrap(async (req) => { await b2b.cancelRequirement(req.params.id, actor(req), req.body?.reason); return { success: true } }))

  fastify.post('/requirements/:id/quote', { preHandler: pre, schema: { body: quoteBody } }, wrap(async (req) =>
    ({ success: true, data: await b2b.upsertQuote(req.params.id, req.vendorId, req.body, actor(req)) })))
  fastify.post('/quotes/:quoteId/withdraw', { preHandler: pre }, wrap(async (req) => { await b2b.withdrawQuote(req.params.quoteId, req.vendorId); return { success: true } }))

  fastify.post('/requirements/:id/award', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['selections'], properties: { selections: { type: 'array', minItems: 1, items: { type: 'object', required: ['quoteId', 'quantity'], properties: { quoteId: uuid, quantity: { type: 'integer', minimum: 1 } } } } } } },
  }, wrap(async (req) => ({ success: true, data: await b2b.award(req.params.id, req.body.selections, actor(req)) })))
  fastify.post('/requirements/:id/pay', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2b.pay(req.params.id, req.body || {}, actor(req)) })))

  fastify.get('/orders', { preHandler: pre }, wrap(async (req) =>
    ({ success: true, ...(await b2b.listOrders({ vendorId: req.vendorId, role: req.query?.role === 'selling' ? 'selling' : 'buying', status: req.query?.status, bucket: req.query?.bucket, page: req.query?.page, limit: req.query?.limit })) })))
  fastify.post('/orders/:id/status', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['status'], properties: { status: { enum: ['PACKED', 'DISPATCHED', 'DELIVERED'] }, courierName: { type: 'string' }, awb: { type: 'string' }, trackingUrl: { type: 'string' },
      fulfilmentType: { enum: ['DELIVERY', 'PICKUP'] }, pickupAt: { type: 'string' }, pickupNote: { type: 'string', maxLength: 500 } } } },
  }, wrap(async (req) => { await b2b.sellerUpdate(req.params.id, req.vendorId, req.body, actor(req)); return { success: true } }))
  // The seller ticks a device of a paid order as packed (it is then locked for everybody else, shown blurred).
  fastify.post('/orders/:id/devices/:unitNo/pack', {
    preHandler: pre,
    schema: { body: { type: 'object', properties: { packed: { type: 'boolean' } }, additionalProperties: false } },
  }, wrap(async (req) => ({ success: true, data: await markPacked(req.params.id, req.vendorId, req.params.unitNo, req.body?.packed !== false) })))
  fastify.get('/orders/:id', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2b.orderDetail(req.params.id, { vendorId: req.vendorId }) })))
  // The seller nudges the buyer to pay the balance of a partial payment (one per 6 hours per order).
  fastify.post('/orders/:id/remind-balance', {
    preHandler: pre,
    schema: { params: { type: 'object', properties: { id: uuid }, required: ['id'] } },
  }, wrap(async (req) => ({ success: true, message: 'Reminder sent', data: await remindBalance('B2B', req.params.id, { sellerVendorId: req.vendorId }) })))
  // The buyer pays the balance of a partial payment in the app (held in escrow, released to the seller with the advance).
  const idParams = { type: 'object', properties: { id: uuid }, required: ['id'] }
  fastify.post('/orders/:id/balance/razorpay/order', { preHandler: pre, schema: { params: idParams } },
    wrap(async (req) => ({ success: true, data: await b2b.balanceRazorpayOrder(req.params.id, actor(req)) })))
  fastify.post('/orders/:id/balance/razorpay/verify', {
    preHandler: pre,
    schema: { params: idParams, body: { type: 'object', required: ['razorpayOrderId', 'razorpayPaymentId', 'razorpaySignature'], properties: { razorpayOrderId: { type: 'string', maxLength: 64 }, razorpayPaymentId: { type: 'string', maxLength: 64 }, razorpaySignature: { type: 'string', maxLength: 128 } }, additionalProperties: false } },
  }, wrap(async (req) => ({ success: true, data: await b2b.balanceRazorpayVerify(req.params.id, req.body, actor(req)) })))
  fastify.post('/orders/:id/balance/razorpay/sync', {
    preHandler: pre,
    schema: { params: idParams, body: { type: 'object', required: ['razorpayOrderId'], properties: { razorpayOrderId: { type: 'string', maxLength: 64 } }, additionalProperties: false } },
  }, wrap(async (req) => ({ success: true, data: await b2b.balanceRazorpaySync(req.params.id, req.body.razorpayOrderId, actor(req)) })))
  fastify.post('/orders/:id/balance/wallet', { preHandler: pre, schema: { params: idParams } },
    wrap(async (req) => ({ success: true, data: await b2b.payBalanceWallet(req.params.id, actor(req)) })))
  // The seller's own invoice for the order — required before packing / dispatching.
  fastify.post('/orders/:id/invoice', { preHandler: pre }, wrap(async (req) =>
    ({ success: true, data: await attachOrderInvoice('B2B_ORDER', req.params.id, req.vendorId, await readInvoiceUpload(req)) })))
  fastify.get('/orders/:id/invoice', { preHandler: pre }, wrap(async (req, reply) => {
    // the buyer may view it too, once the seller has uploaded it
    const d = await b2b.orderDetail(req.params.id, { vendorId: req.vendorId })
    return sendOrderInvoice('B2B_ORDER', d.order.id, null, reply, { download: !!req.query?.download })
  }))
  fastify.post('/orders/:id/cancel', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['reason'], properties: { reason: { type: 'string', minLength: 3, maxLength: 500 } } } },
  }, wrap(async (req) => ({ success: true, data: await b2b.cancelPaidOrder(req.params.id, req.vendorId, req.body.reason, actor(req)) })))
  // Direct deals: the buyer checks every device, the seller answers lowered prices, the buyer pays the seller directly.
  fastify.get('/orders/:id/devices', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2b.orderDevicesFor(req.params.id, { vendorId: req.vendorId }) })))
  fastify.post('/orders/:id/qc', { preHandler: pre, schema: { body: { type: 'object', required: ['devices'], properties: { devices: { type: 'array', maxItems: 500, items: { type: 'object' } } } } } },
    wrap(async (req) => { await b2b.submitQc(req.params.id, req.body, actor(req)); return { success: true, data: await b2b.orderDevicesFor(req.params.id, { vendorId: req.vendorId }) } }))
  fastify.post('/orders/:id/qc/decision', { preHandler: pre, schema: { body: { type: 'object', required: ['decisions'], properties: { decisions: { type: 'array', maxItems: 500, items: { type: 'object' } } } } } },
    wrap(async (req) => { await b2b.decideQc(req.params.id, req.vendorId, req.body, actor(req)); return { success: true, data: await b2b.orderDevicesFor(req.params.id, { vendorId: req.vendorId }) } }))
  fastify.put('/orders/:id/upi', { preHandler: pre, schema: { body: { type: 'object', required: ['upiId'], properties: { upiId: { type: 'string', maxLength: 80 } } } } },
    wrap(async (req) => { await b2b.setSellerUpi(req.params.id, req.vendorId, req.body.upiId, actor(req)); return { success: true } }))
  fastify.post('/orders/:id/pay-direct', { preHandler: pre, schema: { body: { type: 'object', required: ['method'], properties: { method: { enum: ['UPI', 'CASH'] }, reference: { type: 'string', maxLength: 80 } } } } },
    wrap(async (req) => { await b2b.payDirect(req.params.id, req.body, actor(req)); return { success: true } }))
  fastify.post('/orders/:id/receive', {
    preHandler: pre,
    schema: { body: { type: 'object', properties: { receivedQuantity: { type: 'integer', minimum: 0 }, ok: { type: 'boolean' }, balancePaid: { type: 'boolean' }, note: { type: 'string', maxLength: 1000 } } } },
  }, wrap(async (req) => { await b2b.receive(req.params.id, req.body || {}, actor(req)); return { success: true } }))
}

/** Admin dashboard — /api/v1/admin/b2b */
export async function adminB2bRoutes(fastify) {
  const pre = [fastify.authenticate, fastify.requireAdmin]
  const actor = (req) => ({ userId: req.userId || req.user.id, isAdmin: true, label: 'Dealkr admin' })

  fastify.get('/stats', { preHandler: pre }, wrap(async () => ({ success: true, data: await b2b.stats() })))
  // Ad blocks on the vendors' B2B market home (banner + hand-picked listings)
  fastify.get('/home-ads', { preHandler: pre }, wrap(async () => ({ success: true, data: await b2bHomeAds.adminList() })))
  fastify.get('/home-ads/listings', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2bHomeAds.searchListings(req.query?.search) })))
  fastify.post('/home-ads', { preHandler: pre }, wrap(async (req, reply) => reply.code(201).send({ success: true, data: await b2bHomeAds.create(req.body || {}, actor(req).userId) })))
  fastify.put('/home-ads/:id', { preHandler: pre, schema: { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } }, wrap(async (req) => ({ success: true, data: await b2bHomeAds.update(req.params.id, req.body || {}) })))
  fastify.delete('/home-ads/:id', { preHandler: pre, schema: { params: { type: 'object', properties: { id: uuid }, required: ['id'] } } }, wrap(async (req) => { await b2bHomeAds.remove(req.params.id); return { success: true } }))
  fastify.get('/insights', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2b.demandInsights({ days: req.query?.days }) })))
  fastify.get('/requirements', { preHandler: pre }, wrap(async (req) => ({ success: true, ...(await b2b.adminRequirements(req.query || {})) })))
  fastify.get('/requirements/:id', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2b.detail(req.params.id, { isAdmin: true }) })))
  fastify.post('/requirements/:id/cancel', { preHandler: pre }, wrap(async (req) => { await b2b.cancelRequirement(req.params.id, actor(req), req.body?.reason); return { success: true } }))
  fastify.get('/orders', { preHandler: pre }, wrap(async (req) => ({ success: true, ...(await b2b.listOrders({ ...(req.query || {}) })) })))
  fastify.get('/vendors', { preHandler: pre }, wrap(async () => ({ success: true, data: await b2b.vendorOptions() })))

  // ── Admin acts on behalf of vendors ───────────────────────────────────
  fastify.post('/requirements', {
    preHandler: pre,
    schema: { body: { ...requirementBody, properties: { ...requirementBody.properties, buyerVendorId: { anyOf: [uuid, { type: 'null' }] } } } },
  }, wrap(async (req, reply) => {
    const { buyerVendorId = null, ...input } = req.body
    return reply.code(201).send({ success: true, data: await b2b.createRequirement(input, { ...actor(req), vendorId: buyerVendorId }) })
  }))
  fastify.post('/requirements/:id/quote', {
    preHandler: pre,
    schema: { body: { ...quoteBody, required: ['sellerVendorId', 'quantity', 'listingId', 'unitNos', 'devicePrices'], properties: { ...quoteBody.properties, sellerVendorId: uuid } } },
  }, wrap(async (req) => {
    const { sellerVendorId, ...input } = req.body
    return { success: true, data: await b2b.upsertQuote(req.params.id, sellerVendorId, input, actor(req)) }
  }))
  fastify.post('/quotes/:quoteId/withdraw', { preHandler: pre }, wrap(async (req) => { await b2b.withdrawQuote(req.params.quoteId, null, true); return { success: true } }))
  fastify.post('/requirements/:id/award', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['selections'], properties: { selections: { type: 'array', minItems: 1, items: { type: 'object', required: ['quoteId', 'quantity'], properties: { quoteId: uuid, quantity: { type: 'integer', minimum: 1 } } } } } } },
  }, wrap(async (req) => ({ success: true, data: await b2b.award(req.params.id, req.body.selections, actor(req)) })))
  fastify.post('/requirements/:id/pay', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2b.pay(req.params.id, req.body || {}, actor(req)) })))
  fastify.post('/orders/:id/status', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['status'], properties: { status: { enum: ['PACKED', 'DISPATCHED', 'DELIVERED'] }, courierName: { type: 'string' }, awb: { type: 'string' }, trackingUrl: { type: 'string' },
      fulfilmentType: { enum: ['DELIVERY', 'PICKUP'] }, pickupAt: { type: 'string' }, pickupNote: { type: 'string', maxLength: 500 } } } },
  }, wrap(async (req) => { await b2b.sellerUpdate(req.params.id, null, req.body, actor(req)); return { success: true } }))
  fastify.post('/orders/:id/receive', {
    preHandler: pre,
    schema: { body: { type: 'object', properties: { receivedQuantity: { type: 'integer', minimum: 0 }, ok: { type: 'boolean' }, balancePaid: { type: 'boolean' }, note: { type: 'string', maxLength: 1000 } } } },
  }, wrap(async (req) => { await b2b.receive(req.params.id, req.body || {}, actor(req)); return { success: true } }))
  fastify.get('/orders/:id', { preHandler: pre }, wrap(async (req) => ({ success: true, data: await b2b.orderDetail(req.params.id, { isAdmin: true }) })))
  // Admin nudges the buyer to pay the balance of a partial payment (one per 6 hours per order).
  fastify.post('/orders/:id/remind-balance', {
    preHandler: pre,
    schema: { params: { type: 'object', properties: { id: uuid }, required: ['id'] } },
  }, wrap(async (req) => ({ success: true, message: 'Reminder sent', data: await remindBalance('B2B', req.params.id, {}) })))
  fastify.post('/orders/:id/invoice', { preHandler: pre }, wrap(async (req) =>
    ({ success: true, data: await attachOrderInvoice('B2B_ORDER', req.params.id, null, await readInvoiceUpload(req)) })))
  fastify.get('/orders/:id/invoice', { preHandler: pre }, wrap(async (req, reply) =>
    sendOrderInvoice('B2B_ORDER', req.params.id, null, reply, { download: !!req.query?.download })))
  fastify.post('/orders/:id/cancel', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['reason'], properties: { reason: { type: 'string', minLength: 3, maxLength: 500 } } } },
  }, wrap(async (req) => ({ success: true, data: await b2b.cancelPaidOrder(req.params.id, null, req.body.reason, actor(req)) })))
  fastify.post('/orders/:id/resolve', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['decision'], properties: { decision: { enum: ['RELEASE', 'REFUND', 'PARTIAL'] }, releaseQuantity: { type: 'integer', minimum: 1 }, note: { type: 'string', maxLength: 500 } } } },
  }, wrap(async (req) => { await b2b.resolveDispute(req.params.id, req.body, actor(req)); return { success: true } }))
  fastify.get('/settings', { preHandler: pre }, wrap(async () => ({ success: true, data: await b2b.getSettings() })))
  fastify.put('/settings', { preHandler: pre, schema: { body: { type: 'object', required: ['defaultPercent'], properties: { defaultPercent: { type: 'number' } } } } },
    wrap(async (req) => { await b2b.setDefaultCommission(Number(req.body.defaultPercent)); return { success: true, data: await b2b.getSettings() } }))
  fastify.put('/vendors/:vendorId/commission', { preHandler: pre, schema: { body: { type: 'object', required: ['percent'], properties: { percent: { type: ['number', 'null'] } } } } },
    wrap(async (req) => { await b2b.setVendorCommission(req.params.vendorId, req.body.percent); return { success: true, data: await b2b.getSettings() } }))
}
