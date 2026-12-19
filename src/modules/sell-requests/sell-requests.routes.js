/**
 * Sell requests and Exchange requests — two separate sections, one shared valuation engine.
 *
 *   SELL      customer sells an old device          /api/v1/sell-requests      /api/v1/manage/sell-requests
 *   EXCHANGE  customer buys new + trades the old    /api/v1/exchange-requests  /api/v1/manage/exchange-requests
 *
 * Each section only ever sees its own rows (the service scopes every query by `scopeKind`), has its
 * own number range (SELL-… / EXCH-…) and its own permissions (sell_requests.* / exchange_requests.*).
 * The manage surface is one set of endpoints per section; the actor (admin vs vendor) decides scope
 * inside the service, so a vendor can only see open requests and the ones assigned to them.
 *
 * @module modules/sell-requests/sell-requests.routes
 */

import { customerWaitGate, lockedCharge, lockMessage } from '../deal-fees/deal-fees.service.js'
import { requireVendorScope, isPlatformUser } from '../../middlewares/vendor-scope.js'
import fs from 'node:fs'
import * as svc from './sell-requests.service.js'
import * as xp from './exchange-programs.service.js'
import { assertExchangeNearby, resolveCoords, vendorExchangeNearby, radiusKm, productIsVendorOwned, exchangeReach } from './exchange-radius.js'
import * as evidence from './evidence.service.js'
import * as qc from './request-qc.service.js'
import { catalogue } from './qc-checklist.js'
import * as journey from './sell-journey.service.js'
import * as rzp from './sell-razorpay.service.js'
import * as autoPickup from './sell-pickup-booking.service.js'
import * as chat from './sell-chat.service.js'
import { evidencePath, verifyEvidence } from './evidence-storage.js'

const idParams = {
  type: 'object',
  properties: { id: { type: 'string', format: 'uuid' } },
  required: ['id'],
}

const wrap = (fn) => async (request, reply) => {
  try {
    return await fn(request, reply)
  } catch (err) {
    if (err instanceof svc.SellError) {
      return reply.code(err.statusCode).send({ success: false, code: err.code, message: err.message, ...err.details })
    }
    throw err
  }
}

const ok = (data) => ({ success: true, data })

const mediaIdParams = {
  type: 'object',
  properties: { id: { type: 'string', format: 'uuid' }, mediaId: { type: 'string', format: 'uuid' } },
  required: ['mediaId'],
}

/** Multipart upload → one result per file, so a bad file never discards the good ones. */
async function handleUpload(request, reply, actor) {
  if (!request.isMultipart()) return reply.code(415).send({ success: false, code: 'NOT_MULTIPART', message: 'Send the files as multipart/form-data' })
  const parts = request.files({ limits: { files: 10, fileSize: 600 * 1024 * 1024 } })
  const files = await evidence.uploadParts(actor, parts)
  if (!files.length) return reply.code(400).send({ success: false, code: 'NO_FILE', message: 'No file received' })
  const good = files.filter((f) => f.ok).length
  const status = good === files.length ? 201 : good === 0 ? files[0].status || 400 : 207
  return reply.code(status).send({ success: good > 0, data: { files } })
}

// ── customer ────────────────────────────────────────────────────────────

function customerRoutes(scopeKind) {
  return async function (fastify) {
    const auth = [fastify.authenticate, ...(scopeKind === 'SELL' ? [customerWaitGate('sell_requests')] : [])]
    const customer = (request) => ({ kind: 'CUSTOMER', scopeKind, userId: request.user.id })

    // Public (guests see it on the product page): is trade-in on, and the best value a customer could get.
    fastify.get('/summary', wrap(async () => ok(await svc.publicSummary())))

    fastify.get('/catalog', { preHandler: auth }, wrap(async () => ok(await svc.listModels())))

    if (scopeKind === 'EXCHANGE') {
      const prodParams = { type: 'object', properties: { productId: { type: 'string', format: 'uuid' } }, required: ['productId'] }
      // Public: is exchange offered on this product, which old devices count, and what they normally fetch.
      const tryAuth = async (request) => { try { await (fastify.optionalAuth ? fastify.optionalAuth(request) : request.jwtVerify()) } catch { /* guest */ } }
      const coordQuery = { type: 'object', properties: { lat: { type: 'number', minimum: -90, maximum: 90 }, lng: { type: 'number', minimum: -180, maximum: 180 } } }
      // Public: is an exchange offer live near this customer? (hides the home "Exchange" chip; radius is sell_settings.exchange_radius_km, default 5 km)
      fastify.get('/nearby', { preHandler: tryAuth, schema: { querystring: coordQuery } }, wrap(async (request) => {
        const coords = await resolveCoords(request)
        return ok({ available: await vendorExchangeNearby(coords), radiusKm: await radiusKm() })
      }))
      fastify.get('/for-product/:productId', { preHandler: tryAuth, schema: { params: prodParams, querystring: coordQuery } }, wrap(async (request) => {
        const info = await xp.forProduct(request.params.productId)
        if (!info.eligible) return ok({ ...info, reason: info.reason || 'NOT_OFFERED' })
        if (!(await productIsVendorOwned(request.params.productId))) return ok(info)
        // Vendor product: the exchange offer only shows within the radius (default 5 km) of a live seller of it.
        // `reason` + `nearestKm` say why it is hidden, so "exchange missing on X" can be checked in one request.
        const reach = await exchangeReach(request.params.productId, await resolveCoords(request))
        if (!reach.ok) return ok({ eligible: false, types: [], maxValue: 0, reason: reach.reason, nearestKm: reach.nearestKm ?? null, radiusKm: reach.radiusKm })
        return ok({ ...info, nearestKm: reach.nearestKm, radiusKm: reach.radiusKm })
      }))
      // The exchange flow's data: accepted device types (with the questions each needs) and their models.
      fastify.get('/options/:productId', { preHandler: auth, schema: { params: prodParams, querystring: coordQuery } }, wrap(async (request) => {
        await assertExchangeNearby(request.params.productId, await resolveCoords(request))
        const o = await xp.optionsForProduct(request.params.productId)
        return ok({ eligible: true, price: o.price, maxValue: o.maxValue, types: o.types, models: o.models.map(svc.serializeModel) })
      }))
    }

    if (scopeKind === 'SELL') {
      // ── sell-your-phone journey ──
      /** Windows, switches and limits the app needs to render the journey. */
      fastify.get('/journey-config', { preHandler: auth }, wrap(async () => {
        const s = await svc.getSettings()
        return ok({ hubBannerUrl: s.hub_banner_url || null, hubStepIcons: Array.isArray(s.hub_step_icons) ? s.hub_step_icons : [],
          enabled: s.enabled, offerWindowMinutes: s.offer_window_minutes, maxOfferRefreshes: s.max_offer_refreshes, pickupEnabled: s.pickup_enabled,
          dropoffEnabled: s.dropoff_enabled, pickupWindows: journey.PICKUP_WINDOWS, maxImages: s.max_images, maxVideos: s.max_videos })
      }))
      fastify.post('/verify-imei', { preHandler: auth }, wrap(async (request) => ok(await journey.verifyImei(request.user.id, request.body || {}))))
      /** Price band + how many verified buyers could bid. Same engine as /quote; the final price always comes from a buyer's offer. */
      fastify.post('/estimate', { preHandler: auth }, wrap(async (request) => {
        const q = await svc.quote(request.body || {}, null, { requireFullCheck: true })
        const loc = request.body?.location || {}
        const range = journey.estimateRange(q.value, q.settings.estimate_spread_pct)
        return ok({ quote: q.value, condition: q.condition, base: q.base, deductions: q.deductions, estimateMin: range.min, estimateMax: range.max,
          vendorsNearby: await journey.countNearbyVendors({ city: request.body?.customer?.city || null, pincode: loc.pincode || null, lat: loc.lat ?? null, lng: loc.lng ?? null }), offerWindowMinutes: q.settings.offer_window_minutes })
      }))
      fastify.get('/:id/offers', { preHandler: auth, schema: { params: idParams } }, wrap(async (request) => ok(await journey.listOffersForCustomer(request.user.id, request.params.id))))
      fastify.post('/:id/offers/refresh', { preHandler: auth, schema: { params: idParams } }, wrap(async (request) => ok(await journey.refreshOffers(request.user.id, request.params.id))))
      fastify.post('/:id/offers/:offerId/accept', { preHandler: auth, schema: { params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, offerId: { type: 'string', format: 'uuid' } }, required: ['id', 'offerId'] } } },
        wrap(async (request) => ok(await journey.acceptOffer(request.user.id, request.params.id, request.params.offerId))))
      // negotiation: one chat thread per buyer
      const threadParams = { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, vendorId: { type: 'string', format: 'uuid' } }, required: ['id', 'vendorId'] }
      fastify.get('/:id/threads', { preHandler: auth, schema: { params: idParams } }, wrap(async (request) => ok(await chat.customerThreads(request.user.id, request.params.id))))
      fastify.get('/:id/threads/:vendorId', { preHandler: auth, schema: { params: threadParams } }, wrap(async (request) => ok(await chat.customerThread(request.user.id, request.params.id, request.params.vendorId))))
      fastify.post('/:id/threads/:vendorId/messages', { preHandler: auth, schema: { params: threadParams } },
        wrap(async (request) => ok(await chat.customerSend(request.user.id, request.params.id, request.params.vendorId, request.body?.body, request.body?.attachments))))
      fastify.post('/:id/fulfilment', { preHandler: auth, schema: { params: idParams } }, wrap(async (request) => ok(await journey.bookFulfilment(request.user.id, request.params.id, request.body || {}))))
      fastify.get('/:id/journey', { preHandler: auth, schema: { params: idParams } }, wrap(async (request) => ok(await journey.getJourney(request.user.id, request.params.id))))
      fastify.post('/:id/payout', { preHandler: auth, schema: { params: idParams } }, wrap(async (request) => ok(await journey.choosePayout(request.user.id, request.params.id, request.body || {}))))
      fastify.post('/:id/seller-id', { preHandler: auth, schema: { params: idParams } }, wrap(async (request) => ok(await journey.submitSellerId(request.user.id, request.params.id, request.body || {}))))
      fastify.post('/:id/deal/upi', { preHandler: auth, schema: { params: idParams } }, wrap(async (request) => ok(await journey.saveDealUpi(request.user.id, request.params.id, request.body || {}))))
    }

    fastify.post('/quote', { preHandler: auth }, wrap(async (request) => {
      if (scopeKind === 'EXCHANGE' && request.body?.productId) await assertExchangeNearby(request.body.productId, await resolveCoords(request))
      const q = await svc.quote(request.body || {})
      // With a productId the answer is also capped to what that product accepts as credit.
      const info = scopeKind === 'EXCHANGE' && request.body?.productId ? await xp.creditInfo(request.body.productId, q.model.category) : null
      const credit = info == null ? q.value : Math.min(q.value, info.limit, info.price)
      // netPrice = what this product costs after the credit (server-made so the app never subtracts money itself).
      return ok({ quote: q.value, credit, ...(info ? { price: info.price, netPrice: Math.max(0, info.price - credit) } : {}), condition: q.condition, base: q.base, deductions: q.deductions })
    }))

    fastify.post('/', { preHandler: auth }, wrap(async (request, reply) => {
      const exProductId = request.body?.exchange?.productId
      if (scopeKind === 'EXCHANGE' && exProductId) await assertExchangeNearby(exProductId, await resolveCoords(request))
      const created = await svc.createRequest(customer(request), { ...(request.body || {}), customer: undefined })
      return reply.code(201).send(ok(created))
    }))

    fastify.get('/mine', { preHandler: auth }, wrap(async (request) => svc.mine(request.user.id, scopeKind, request.query || {})))

    // The inspection checklist both apps render (the seller's self-check uses the entries marked `self`).
    fastify.get('/qc-checklist', { preHandler: auth }, wrap(async () => ok(catalogue())))

    fastify.get('/:id', { preHandler: auth, schema: { params: idParams } }, wrap(async (request) => ok(await svc.getMine(request.user.id, request.params.id, scopeKind))))

    fastify.post('/:id/cancel', { preHandler: auth, schema: { params: idParams } }, wrap(async (request) => ok(await svc.cancel(customer(request), request.params.id, request.body?.reason))))

    // ── evidence: upload first (progress/retry per file), then attach ids to a request ──
    fastify.post('/media', { preHandler: auth }, wrap(async (request, reply) => handleUpload(request, reply, customer(request))))
    fastify.delete('/media/:mediaId', { preHandler: auth, schema: { params: mediaIdParams } }, wrap(async (request) => {
      await evidence.discardPending(customer(request), request.params.mediaId)
      return ok({ deleted: true })
    }))
    fastify.post('/:id/media', { preHandler: auth, schema: { params: idParams } }, wrap(async (request) => {
      const b = request.body || {}
      await evidence.attachToRequest(customer(request), request.params.id, b.mediaIds, b.stage || 'CUSTOMER_SUBMISSION')
      return ok(await svc.getMine(request.user.id, request.params.id, scopeKind))
    }))
    fastify.get('/media/:mediaId/link', { preHandler: auth, schema: { params: mediaIdParams } }, wrap(async (request) =>
      ok(await evidence.signedLinkFor(customer(request), request.params.mediaId, (rid) => svc.getMine(request.user.id, rid, scopeKind)))))
    fastify.post('/:id/qc/decision', { preHandler: auth, schema: { params: idParams } }, wrap(async (request) =>
      ok(await qc.customerDecision(request.user.id, scopeKind, request.params.id, request.body?.decision))))
  }
}

export const sellRequestsRoutes = customerRoutes('SELL')
export const exchangeRequestsRoutes = customerRoutes('EXCHANGE')

// ── dashboard (admin + vendor) ──────────────────────────────────────────

function manageRoutes(scopeKind) {
  const P = scopeKind === 'SELL' ? 'sell_requests' : 'exchange_requests'
  const VIEW = `${P}.view`
  const MANAGE = `${P}.manage`

  return async function (fastify) {
    const actorOf = (request) => ({
      kind: isPlatformUser(request.user) ? 'ADMIN' : 'VENDOR',
      scopeKind,
      userId: request.user.id,
      vendorId: request.vendorId || null,
    })

    /** Platform users need `permission`; vendors pass if vendor scope resolved. */
    const guard = (permission) => async (request, reply) => {
      if (isPlatformUser(request.user)) {
        if (!request.permissions?.includes(permission)) {
          return reply.code(403).send({ success: false, code: 'PERMISSION_DENIED', message: `Forbidden — requires '${permission}' permission` })
        }
        return
      }
      if (!request.vendorId) return reply.code(403).send({ success: false, code: 'FORBIDDEN', message: 'Vendor access required' })
    }
    const platformOnly = (permission) => async (request, reply) => {
      if (!isPlatformUser(request.user) || !request.permissions?.includes(permission)) {
        return reply.code(403).send({ success: false, code: 'PERMISSION_DENIED', message: `Forbidden — requires '${permission}' permission` })
      }
    }
    /** Vendors only (offers are placed by a vendor on their own behalf). */
    const vendorOnly = async (request, reply) => {
      if (isPlatformUser(request.user) || !request.vendorId) {
        return reply.code(403).send({ success: false, code: 'FORBIDDEN', message: 'Only vendors can place offers' })
      }
    }
    /** A vendor cannot move a deal it has not paid the lead fee for. Offers and (filtered) chat stay open. */
    const leadGate = async (request, reply) => {
      const id = request.params?.id
      if (scopeKind !== 'SELL' || isPlatformUser(request.user) || !request.vendorId || !id || request.method === 'GET') return
      if (/\/(offers|messages)$/.test(request.routeOptions.url)) return
      const charge = await lockedCharge(id, request.vendorId)
      if (charge) return reply.code(409).send({ success: false, code: 'LEAD_FEE_REQUIRED', message: lockMessage(charge.lead_fee), chargeId: charge.id, fee: Number(charge.lead_fee) })
    }
    const pre = (g) => [fastify.authenticate, requireVendorScope(), g, leadGate]
    const params = { params: idParams }

    fastify.get('/stats', { preHandler: pre(guard(VIEW)) }, wrap(async (request) => ok(await svc.stats(actorOf(request)))))

    // Device catalogue is shared by both sections (readable here, edited under sell settings).
    fastify.get('/models', { preHandler: pre(guard(VIEW)) }, wrap(async (request) => ok(await svc.listModels({ includeInactive: isPlatformUser(request.user) }))))

    if (scopeKind === 'EXCHANGE') {
      // Which products can be bought with an exchange, and which old devices count — edited from the dashboard.
      const pid = { params: idParams }
      fastify.get('/types', { preHandler: pre(guard(VIEW)) }, wrap(async (request) => ok(await xp.listTypes({ includeInactive: isPlatformUser(request.user) }))))
      fastify.post('/types', { preHandler: pre(platformOnly(MANAGE)) }, wrap(async (request, reply) => reply.code(201).send(ok(await xp.saveType(request.body || {})))))
      fastify.put('/types/:key', { preHandler: pre(platformOnly(MANAGE)) }, wrap(async (request) => ok(await xp.saveType(request.body || {}, decodeURIComponent(request.params.key)))))
      fastify.get('/programs', { preHandler: pre(platformOnly(VIEW)) }, wrap(async () => ok(await xp.listPrograms())))
      fastify.post('/programs', { preHandler: pre(platformOnly(MANAGE)) }, wrap(async (request, reply) => reply.code(201).send(ok(await xp.createProgram(request.body || {})))))
      fastify.put('/programs/:id', { preHandler: pre(platformOnly(MANAGE)), schema: pid }, wrap(async (request) => ok(await xp.updateProgram(request.params.id, request.body || {}))))
      fastify.delete('/programs/:id', { preHandler: pre(platformOnly(MANAGE)), schema: pid }, wrap(async (request) => ok(await xp.deleteProgram(request.params.id))))
    }

    if (scopeKind === 'SELL') {
      // Valuation settings + catalogue editing are one shared place, owned by the sell section.
      fastify.get('/settings', { preHandler: pre(platformOnly('sell_requests.settings')) }, wrap(async () => ok(await svc.getSettingsForAdmin())))
      fastify.put('/settings', { preHandler: pre(platformOnly('sell_requests.settings')) }, wrap(async (request) => ok(await svc.updateSettings(actorOf(request), request.body || {}))))
      fastify.post('/models', { preHandler: pre(platformOnly('sell_requests.settings')) }, wrap(async (request, reply) => reply.code(201).send(ok(await svc.createModel(request.body || {})))))
      fastify.put('/models/:id', { preHandler: pre(platformOnly('sell_requests.settings')), schema: params }, wrap(async (request) => ok(await svc.updateModel(request.params.id, request.body || {}))))
    }

    // Live valuation for the create wizard — same engine the customer app uses.
    fastify.post('/quote', { preHandler: pre(platformOnly(MANAGE)) }, wrap(async (request) => {
      const q = await svc.quote(request.body || {})
      return ok({ quote: q.value, condition: q.condition, base: q.base, totalPct: q.totalPct, deductions: q.deductions })
    }))

    fastify.get('/', { preHandler: pre(guard(VIEW)) }, wrap(async (request) => {
      const { status = 'all', q = '', category, condition, type, page = 1, limit = 14 } = request.query || {}
      return svc.listManage(actorOf(request), { status, q: String(q).slice(0, 100), category, condition, type, page, limit })
    }))

    fastify.get('/:id', { preHandler: pre(guard(VIEW)), schema: params }, wrap(async (request) => ok(await svc.getManage(actorOf(request), request.params.id))))

    // Admin keys in a request on behalf of a walk-in / phone customer.
    fastify.post('/', { preHandler: pre(platformOnly(MANAGE)) }, wrap(async (request, reply) =>
      reply.code(201).send(ok(await svc.createRequest(actorOf(request), request.body || {})))))

    const action = (name, fn) =>
      fastify.post(`/:id/${name}`, { preHandler: pre(platformOnly(MANAGE)), schema: params },
        wrap(async (request) => ok(await fn(actorOf(request), request.params.id, request.body || {}))))

    action('approve', (a, id) => svc.approve(a, id))
    action('reject', (a, id, b) => svc.reject(a, id, b.reason ?? b.note))
    action('request-info', (a, id, b) => svc.requestInfo(a, id, b.message ?? b.note))
    action('assign-vendor', (a, id, b) => svc.assignVendor(a, id, b.vendorId))
    if (scopeKind === 'EXCHANGE') action('link-order', (a, id, b) => svc.linkOrder(a, id, b.orderNumber ?? b.orderId))
    action('complete', (a, id) => svc.complete(a, id))
    action('cancel', (a, id, b) => svc.cancel(a, id, b.reason ?? b.note))

    // ── evidence & request-level QC ──
    const QC = `${P}.qc`
    /** Platform staff need manage or qc; vendors pass when vendor scope resolved (the service limits them to assigned requests). */
    const uploader = async (request, reply) => {
      if (isPlatformUser(request.user)) {
        if (!request.permissions?.includes(MANAGE) && !request.permissions?.includes(QC)) {
          return reply.code(403).send({ success: false, code: 'PERMISSION_DENIED', message: `Forbidden — requires '${MANAGE}' or '${QC}' permission` })
        }
        return
      }
      if (!request.vendorId) return reply.code(403).send({ success: false, code: 'FORBIDDEN', message: 'Vendor access required' })
    }
    const qcGuard = async (request, reply) => {
      if (scopeKind === 'SELL' && !isPlatformUser(request.user) && request.vendorId) return   // the assigned buyer inspects (checked in the service)
      if (!isPlatformUser(request.user) || !(request.permissions?.includes(QC) || request.permissions?.includes(MANAGE))) {
        return reply.code(403).send({ success: false, code: 'PERMISSION_DENIED', message: `Forbidden — requires '${QC}' permission` })
      }
    }
    const qcAction = (name, fn) =>
      fastify.post(`/:id/qc/${name}`, { preHandler: pre(qcGuard), schema: params },
        wrap(async (request) => ok(await fn(actorOf(request), request.params.id, request.body || {}))))

    fastify.post('/media', { preHandler: pre(uploader) }, wrap(async (request, reply) => handleUpload(request, reply, actorOf(request))))
    fastify.delete('/media/:mediaId', { preHandler: pre(uploader), schema: { params: mediaIdParams } }, wrap(async (request) => {
      await evidence.discardPending(actorOf(request), request.params.mediaId)
      return ok({ deleted: true })
    }))
    fastify.post('/:id/media', { preHandler: pre(uploader), schema: params }, wrap(async (request) => {
      const b = request.body || {}
      await evidence.attachToRequest(actorOf(request), request.params.id, b.mediaIds, b.stage || 'TECHNICIAN_QC')
      return ok(await svc.getManage(actorOf(request), request.params.id))
    }))
    fastify.get('/media/:mediaId/link', { preHandler: pre(guard(VIEW)), schema: { params: mediaIdParams } }, wrap(async (request) => {
      const actor = actorOf(request)
      return ok(await evidence.signedLinkFor(actor, request.params.mediaId, (rid) => svc.fetchOne(actor, rid)))
    }))
    fastify.post('/media/:mediaId/verify', { preHandler: pre(qcGuard), schema: { params: mediaIdParams } }, wrap(async (request) =>
      ok(await evidence.verifyMedia(actorOf(request), request.params.mediaId, request.body?.status, request.body?.note))))

    fastify.get('/:id/qc', { preHandler: pre(guard(VIEW)), schema: params }, wrap(async (request) => {
      const actor = actorOf(request)
      const row = await svc.fetchOne(actor, request.params.id) // visibility check
      if (actor.kind !== 'VENDOR') return ok(await qc.getQc(request.params.id))
      if (scopeKind === 'SELL' && actor.vendorId && row.assigned_vendor_id === actor.vendorId) return ok(await qc.getQcForBuyer(request.params.id))
      return ok({ status: (await qc.getQc(request.params.id)).status })
    }))
    qcAction('start', (a, id, b) => qc.startInspection(a, id, { inspectorId: b.inspectorId }))
    qcAction('inspection', (a, id, b) => qc.submitInspection(a, id, b))
    qcAction('decision', (a, id, b) => qc.decide(a, id, { result: b.result, note: b.note, finalValuation: b.finalValuation }))
    qcAction('reopen', (a, id, b) => qc.reopen(a, id, b.reason ?? b.note))

    if (scopeKind === 'SELL') {
      const FIN = 'sell_requests.finance'
      const act = (name, g, fn) => fastify.post(`/:id/${name}`, { preHandler: pre(g), schema: params }, wrap(async (request) => ok(await fn(actorOf(request), request.params.id, request.body || {}))))
      const vendorOrStaff = guard(MANAGE)
      // blocklist (stolen / disputed devices can never be listed)
      fastify.get('/imei-blocklist', { preHandler: pre(platformOnly('sell_requests.settings')) }, wrap(async (request) => ok(await journey.listBlocklist(request.query || {}))))
      fastify.post('/imei-blocklist', { preHandler: pre(platformOnly('sell_requests.settings')) }, wrap(async (request, reply) => reply.code(201).send(ok(await journey.addToBlocklist(actorOf(request), request.body || {})))))
      fastify.delete('/imei-blocklist/:imei', { preHandler: pre(platformOnly('sell_requests.settings')) }, wrap(async (request) => ok(await journey.removeFromBlocklist(request.params.imei))))
      fastify.get('/finance/queue', { preHandler: pre(platformOnly(FIN)) }, wrap(async () => ok(await journey.financeQueue())))
      // buyer (vendor) steps
      act('vendor-payment', vendorOrStaff, (a, id, b) => (a.kind === 'VENDOR' ? journey.submitVendorFunding(a, id, b) : journey.confirmVendorFunding(a, id, b)))
      act('vendor-payment/razorpay/order', vendorOnly, (a, id) => rzp.createFundingOrder(a, id))
      act('vendor-payment/razorpay/verify', vendorOnly, (a, id, b) => rzp.verifyFunding(a, id, b))
      act('vendor-payment/razorpay/sync', vendorOnly, (a, id) => rzp.syncFunding(a, id))
      act('vendor-payment/confirm', platformOnly(FIN), (a, id, b) => journey.confirmVendorFunding(a, id, b))
      act('pickup', vendorOrStaff, (a, id, b) => journey.savePickup(a, id, b))
      act('pickup/status', vendorOrStaff, (a, id, b) => journey.setPickupStatus(a, id, b.status, { note: b.note, providerStatus: b.providerStatus }))
      act('pickup/sync', vendorOrStaff, async (a, id) => journey.syncPickup(a, id, await (async () => { const { ShippingService } = await import('../shipping/shipping.service.js'); return new ShippingService() })()))
      act('pickup/simulate', vendorOrStaff, (a, id) => autoPickup.advanceSimulation(a, id))
      act('pickup/store-closed', vendorOrStaff, (a, id, b) => autoPickup.storeClosed(a, id, b))
      act('deal/complete', vendorOnly, (a, id, b) => journey.completeInPersonDeal(a, id, b))
      act('received', vendorOrStaff, (a, id) => journey.markReceived(a, id))
      act('returned', vendorOrStaff, (a, id) => journey.markReturned(a, id))
      // finance
      act('payout/paid', platformOnly(FIN), (a, id, b) => journey.markPayoutPaid(a, id, b))
      act('payout/failed', platformOnly(FIN), (a, id, b) => journey.failPayout(a, id, b.reason))
      act('payout/sync', platformOnly(FIN), async (a, id) => { await rzp.syncPayout(id); return journey.getManageJourney(a, id) })
      act('payout/release', platformOnly(FIN), async (a, id) => { await journey.releasePayout(a, id); return journey.getManageJourney(a, id) })
      act('refund/paid', platformOnly(FIN), (a, id, b) => journey.markVendorRefunded(a, id, b))
      fastify.get('/:id/payout/details', { preHandler: pre(platformOnly(FIN)), schema: params }, wrap(async (request) => ok(await journey.revealPayoutDetails(actorOf(request), request.params.id))))
    }

    fastify.post('/:id/offers', { preHandler: pre(vendorOnly), schema: params }, wrap(async (request) =>
      ok(await svc.placeOffer(actorOf(request), request.params.id, request.body || {}))))
    fastify.get('/:id/messages', { preHandler: pre(vendorOnly), schema: params }, wrap(async (request) => ok(await chat.vendorThread(actorOf(request), request.params.id))))
    fastify.post('/:id/messages', { preHandler: pre(vendorOnly), schema: params }, wrap(async (request) => ok(await chat.vendorSend(actorOf(request), request.params.id, request.body?.body, request.body?.attachments))))
    fastify.delete('/:id/offers', { preHandler: pre(vendorOnly), schema: params }, wrap(async (request) =>
      ok(await svc.withdrawOffer(actorOf(request), request.params.id))))
  }
}

export const sellRequestManageRoutes = manageRoutes('SELL')
export const exchangeRequestManageRoutes = manageRoutes('EXCHANGE')

/**
 * Signed, expiring read access to one evidence file (supports Range, so videos can seek).
 * No bearer token: <img>/<video> cannot send one. The link is only ever minted after the normal
 * request-visibility check, is bound to one file id and expires after 30 minutes.
 */
export async function sellEvidenceFileRoutes(fastify) {
  fastify.get('/sell-evidence/:id', { schema: { params: idParams } }, async (request, reply) => {
    const { id } = request.params
    const { exp, sig } = request.query || {}
    if (!verifyEvidence(id, exp, sig)) return reply.code(403).send({ success: false, code: 'LINK_INVALID', message: 'This link is invalid or has expired' })
    const m = await evidence.getStoredMedia(id)
    if (!m) return reply.code(404).send({ success: false, code: 'NOT_FOUND', message: 'File not found' })

    let stat
    try { stat = await fs.promises.stat(evidencePath(m.storage_key)) } catch {
      request.log.error({ mediaId: id }, 'evidence file missing from storage')
      return reply.code(404).send({ success: false, code: 'FILE_MISSING', message: 'File not found' })
    }
    reply
      .header('Content-Type', m.mime_type)
      .header('Accept-Ranges', 'bytes')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cross-Origin-Resource-Policy', 'cross-origin')
      .header('Cache-Control', 'private, max-age=300')
      .header('Content-Disposition', 'inline')

    const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.range || ''))
    if (range && (range[1] || range[2])) {
      let start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]))
      let end = range[1] && range[2] ? Number(range[2]) : stat.size - 1
      end = Math.min(end, stat.size - 1)
      if (start > end || start >= stat.size) return reply.code(416).header('Content-Range', `bytes */${stat.size}`).send()
      return reply.code(206).header('Content-Range', `bytes ${start}-${end}/${stat.size}`).header('Content-Length', end - start + 1)
        .send(fs.createReadStream(evidencePath(m.storage_key), { start, end }))
    }
    return reply.header('Content-Length', stat.size).send(fs.createReadStream(evidencePath(m.storage_key)))
  })
}
