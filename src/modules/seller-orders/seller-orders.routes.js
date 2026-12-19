/**
 * Seller Orders routes — vendor + platform surfaces.
 * Mounted at /api/v1/seller-orders.
 *
 * Vendor requests are scoped by requireVendorScope → request.vendorId.
 * Platform users (vendorId null) need the seller_orders.view/manage
 * permissions to list across the marketplace.
 *
 * @module modules/seller-orders/seller-orders.routes
 */

import fs from 'node:fs'
import { query } from '../../config/database.js'
import { MAX_INVOICE_BYTES, sniffMime, saveInvoiceFile, resolveInvoicePath } from '../invoices/invoice-storage.js'
import { assertImeisRecorded } from '../order-labels/device-ids.js'
import { assertLabelsDownloaded } from '../order-labels/order-labels.service.js'
import { sellerCanAct } from '../../utils/payment-state.js'
import { requireVendorScope, isPlatformUser } from '../../middlewares/vendor-scope.js'
import { SellerOrdersService } from './seller-orders.service.js'
import { shipmentTracking } from '../order-overview/order-overview.service.js'
import { readInvoiceUpload, attachOrderInvoice, sendOrderInvoice } from '../invoices/order-invoice.js'

const service = new SellerOrdersService()

/**
 * requireVendorScope() lets any non-vendor user through with vendorId = null,
 * which the service reads as "platform-wide". Without this guard a plain
 * customer could list and change every vendor's orders (found in live QA 2026-10-14).
 */
const guard = (permission) => async (request, reply) => {
  if (request.vendorId) return
  if (isPlatformUser(request.user) && request.permissions?.includes(permission)) return
  return reply.code(403).send({ success: false, code: 'FORBIDDEN', message: 'Vendor or platform access required' })
}

export const sellerOrdersRoutes = async function sellerOrderRoutes(fastify) {
  fastify.get('/', {
    preHandler: [fastify.authenticate, requireVendorScope(), guard('seller_orders.view')],
    handler: async (request) => {
      const { orderId, status, fulfilmentStatus, search, page = 1, limit = 20 } = request.query || {}
      return service.list({
        vendorId: request.vendorId || null,
        orderId: orderId || null,
        status: String(status || ''),
        fulfilmentStatus: String(fulfilmentStatus || ''),
        search: String(search || ''),
        page: Number(page),
        limit: Math.min(100, Number(limit)),
      })
    },
  })

  fastify.get('/:id', {
    preHandler: [fastify.authenticate, requireVendorScope(), guard('seller_orders.view')],
    handler: async (request, reply) => {
      const row = await service.getById(request.params.id, request.vendorId || null)
      if (!row) return reply.status(404).send({ success: false, message: 'Seller order not found' })
      return { success: true, data: row }
    },
  })

  fastify.post('/:id/status', {
    preHandler: [fastify.authenticate, requireVendorScope(), guard('seller_orders.manage')],
    handler: async (request, reply) => {
      const { status, reason } = request.body || {}
      try {
        const row = await service.updateStatus(
          request.params.id, request.vendorId || null, String(status || ''),
          request.user?.id, reason ? String(reason) : null
        )
        return { success: true, data: row }
      } catch (err) {
        if (err.code === 'NOT_FOUND') return reply.status(404).send({ success: false, message: err.message })
        if (err.code === 'INVALID_STATUS') return reply.status(400).send({ success: false, message: err.message })
        if (err.code === 'FORBIDDEN_TRANSITION' || err.code === 'INVOICE_REQUIRED') return reply.status(err.statusCode || 403).send({ success: false, code: err.code, message: err.message })
        throw err
      }
    },
  })

  /** Upload (or replace) the seller's invoice for this order — required before packing. multipart: file + invoiceNumber */
  fastify.post('/:id/invoice', {
    preHandler: [fastify.authenticate, requireVendorScope(), guard('seller_orders.manage')],
    handler: async (request, reply) => {
      try {
        const upload = await readInvoiceUpload(request)
        const invoice = await attachOrderInvoice('SELLER_ORDER', request.params.id, request.vendorId || null, upload)
        return { success: true, data: invoice }
      } catch (err) {
        if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ success: false, code: err.code, message: err.message })
        throw err
      }
    },
  })

  fastify.get('/:id/invoice', {
    preHandler: [fastify.authenticate, requireVendorScope(), guard('seller_orders.view')],
    handler: async (request, reply) => {
      try {
        return await sendOrderInvoice('SELLER_ORDER', request.params.id, request.vendorId || null, reply, { download: !!request.query?.download })
      } catch (err) {
        if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ success: false, code: err.code, message: err.message })
        throw err
      }
    },
  })

  /**
   * Vendor ships the parcel themselves: records the courier + tracking number and marks it on its way.
   * (Delivery itself is confirmed by Dealkr, which also releases the vendor's payout.)
   */
  fastify.post('/:id/ship', {
    preHandler: [fastify.authenticate, requireVendorScope(), guard('seller_orders.manage')],
    schema: { body: { type: 'object', required: ['courierName'], properties: {
      courierName: { type: 'string', minLength: 2, maxLength: 100 }, awb: { type: 'string', maxLength: 100 }, trackingUrl: { type: 'string', maxLength: 400 },
    }, additionalProperties: false } },
    handler: async (request, reply) => {
      const so = await service.getById(request.params.id, request.vendorId || null)
      if (!so) return reply.status(404).send({ success: false, message: 'Seller order not found' })
      if (!sellerCanAct(so)) {
        return reply.status(409).send({ success: false, code: 'NOT_PAID', message: 'The buyer has not paid yet' })
      }
      try {
        if (request.vendorId && !so.invoice) {
          return reply.status(409).send({ success: false, code: 'INVOICE_REQUIRED', message: 'Upload your invoice for this order before shipping it' })
        }
        const { courierName, awb, trackingUrl } = request.body
        const dl = await (await import('../courier-bookings/courier-bookings.service.js')).liveBooking('seller', so.id)
        // our shipping labels must be printed before a parcel leaves; a Delhivery parcel carries Delhivery's own label
        if (request.vendorId) {
          await assertImeisRecorded('seller', so.id)
          if (!dl) await assertLabelsDownloaded('seller', so.id)
        }
        if (dl) {
          // Delhivery shipment already created (and its row is in `shipments`): no manual record, just hand it over.
          if (!dl.pickup_request_id) return reply.status(409).send({ success: false, code: 'DELHIVERY_PICKUP_REQUIRED', message: 'Request the Delhivery pickup first, then mark the order shipped' })
          const { query: q } = await import('../../config/database.js')
          await q(`UPDATE seller_orders SET status = CASE WHEN status IN ('ORDER_PLACED','CONFIRMED') THEN 'PACKED' ELSE status END, fulfilment_status = CASE WHEN status IN ('ORDER_PLACED','CONFIRMED') THEN 'PACKED' ELSE fulfilment_status END, updated_at = NOW() WHERE id = $1`, [so.id])
          // "Shipped" is set by Delhivery's own pickup scan (courier-sync), not by this button.
          return { success: true, data: await service.getById(so.id, request.vendorId || null) }
        }
        await shipmentTracking.createManual(so.id, { provider: 'SELF', courierName, awb, trackingUrl }, request.user?.id)
        const sh = (await service.getById(so.id, request.vendorId || null))?.shipment
        if (sh) await shipmentTracking.addEvent(sh.id, { status: 'PICKED_UP', note: 'Handed over by the seller' }, request.user?.id)
        return { success: true, data: await service.getById(so.id, request.vendorId || null) }
      } catch (err) {
        if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ success: false, code: err.code, message: err.message })
        throw err
      }
    },
  })
  // ── Delivery steps the seller drives themselves (Porter / own rider) ─────────────────────────────────────
  /** Parcel left for the customer. */
  fastify.post('/:id/out-for-delivery', {
    preHandler: [fastify.authenticate, requireVendorScope(), guard('seller_orders.manage')],
    handler: async (request, reply) => {
      try {
        const so = await service.getById(request.params.id, request.vendorId || null)
        if (!so) return reply.status(404).send({ success: false, message: 'Seller order not found' })
        if (!so.shipment) return reply.status(409).send({ success: false, code: 'NOT_SHIPPED', message: 'Ship the order first' })
        if (request.vendorId && so.shipment.provider === 'DELHIVERY' && so.shipment.status !== 'CANCELLED') return reply.status(409).send({ success: false, code: 'COURIER_TRACKED', message: 'Delhivery updates this order by itself' })
        if (['OUT_FOR_DELIVERY', 'DELIVERED', 'CLOSED'].includes(so.status)) return { success: true, data: so }
        await shipmentTracking.addEvent(so.shipment.id, { status: 'OUT_FOR_DELIVERY', note: 'Out for delivery (marked by the seller)' }, request.user?.id)
        return { success: true, data: await service.getById(so.id, request.vendorId || null) }
      } catch (err) {
        if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ success: false, code: err.code, message: err.message })
        throw err
      }
    },
  })

  /** Parcel handed over. multipart: `file` = photo of the customer with the product / phone (required). */
  fastify.post('/:id/delivered', {
    preHandler: [fastify.authenticate, requireVendorScope(), guard('seller_orders.manage')],
    handler: async (request, reply) => {
      try {
        const so = await service.getById(request.params.id, request.vendorId || null)
        if (!so) return reply.status(404).send({ success: false, message: 'Seller order not found' })
        if (!so.shipment) return reply.status(409).send({ success: false, code: 'NOT_SHIPPED', message: 'Ship the order first' })
        if (request.vendorId && so.shipment.provider === 'DELHIVERY' && so.shipment.status !== 'CANCELLED') return reply.status(409).send({ success: false, code: 'COURIER_TRACKED', message: 'Delhivery updates this order by itself' })
        if (['DELIVERED', 'CLOSED'].includes(so.status)) return { success: true, data: so }
        let file = null
        let note = null
        for await (const part of request.parts({ limits: { files: 1, fileSize: MAX_INVOICE_BYTES } })) {
          if (part.type === 'file') {
            const chunks = []
            for await (const c of part.file) chunks.push(c)
            if (part.file.truncated) return reply.status(413).send({ success: false, code: 'FILE_TOO_LARGE', message: 'Photo is larger than 10 MB' })
            file = Buffer.concat(chunks)
          } else if (part.fieldname === 'note') note = String(part.value ?? '').trim().slice(0, 300) || null
        }
        if (!file?.length) return reply.status(400).send({ success: false, code: 'PROOF_REQUIRED', message: 'Add a photo of the delivery (the customer with the product or phone)' })
        const mime = sniffMime(file)
        if (!mime || mime === 'application/pdf') return reply.status(415).send({ success: false, code: 'UNSUPPORTED_FILE', message: 'The delivery proof must be a JPG, PNG or WebP photo' })
        const rel = await saveInvoiceFile(file, mime)
        await query(
          `UPDATE seller_orders SET delivery_proof_path = $2, delivery_proof_mime = $3, delivery_proof_at = NOW(), delivery_proof_by = $4, delivery_proof_note = $5 WHERE id = $1`,
          [so.id, rel, mime, request.user?.id || null, note])
        await shipmentTracking.addEvent(so.shipment.id, { status: 'DELIVERED', note: note || 'Delivered (marked by the seller with a delivery photo)' }, request.user?.id)
        return { success: true, data: await service.getById(so.id, request.vendorId || null) }
      } catch (err) {
        if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ success: false, code: err.code, message: err.message })
        throw err
      }
    },
  })

  /** The delivery photo (seller who uploaded it, or staff). */
  fastify.get('/:id/delivery-proof', {
    preHandler: [fastify.authenticate, requireVendorScope(), guard('seller_orders.view')],
    handler: async (request, reply) => {
      const params = [request.params.id]
      let scope = ''
      if (request.vendorId) { params.push(request.vendorId); scope = 'AND vendor_id = $2' }
      const r = (await query(`SELECT delivery_proof_path, delivery_proof_mime FROM seller_orders WHERE id = $1 ${scope}`, params)).rows[0]
      if (!r?.delivery_proof_path) return reply.status(404).send({ success: false, message: 'No delivery photo for this order' })
      const abs = resolveInvoicePath(r.delivery_proof_path)
      if (!fs.existsSync(abs)) return reply.status(410).send({ success: false, message: 'The photo is missing from storage' })
      return reply.header('Content-Type', r.delivery_proof_mime).header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'private, no-store').send(fs.createReadStream(abs))
    },
  })
}
