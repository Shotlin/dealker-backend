import { query } from '../../config/database.js'
import { NotificationsService } from '../notifications/notifications.service.js'
import { NotificationsRepository } from '../notifications/notifications.repository.js'
import { RefundRequestsService } from './refund-requests.service.js'
import { returnStep } from './return-steps.js'
import * as refunds from './return-refund.service.js'

/**
 * Admin refund-request review — mounted at /api/v1/admin/refund-requests.
 * Maps the refund_requests table onto the shape the dashboard's Returns page
 * expects (see dealker-dashboard/src/types/refund-request.types.ts).
 */
const SELECT = `
  SELECT r.*, o.order_number, o.created_at AS order_created_at, o.total_payable AS order_total, o.wallet_amount AS order_wallet_amount,
         u.name AS customer_name, u.phone AS customer_phone, io.name AS investigation_owner_name, rp.status AS pickup_status
    FROM refund_requests r
    JOIN orders o ON o.id = r.order_id
    LEFT JOIN users u ON u.id = r.customer_id
    LEFT JOIN refund_pickups rp ON rp.refund_request_id = r.id
    LEFT JOIN users io ON io.id = r.investigation_owner`

const toView = (r) => ({
  id: r.id,
  order_id: r.order_id,
  order_number: r.order_number,
  order_created_at: r.order_created_at,
  user_id: r.customer_id,
  customer_name: r.customer_name,
  customer_phone: r.customer_phone,
  item_scope: r.scope === 'ITEMS' ? 'SPECIFIC' : 'ALL',
  items: r.items,
  description: r.reason,
  status: r.status === 'PROCESSING' ? 'PENDING' : r.status,
  step: returnStep(r),
  admin_note: r.admin_notes,
  processed_by: r.resolved_by,
  processed_at: r.resolved_at,
  refund_amount: r.resolved_amount != null ? Number(r.resolved_amount) : null,
  refund_to: r.status === 'APPROVED' ? ({ WALLET: 'wallet', UPI: 'upi' }[r.refund_destination] ?? 'original') : null,
  total_amount: Number(r.order_total),
  wallet_amount_used: Number(r.order_wallet_amount || 0),
  investigation_status: r.investigation_status,
  investigation_owner_name: r.investigation_owner_name ?? null,
  investigation_due_at: r.investigation_due_at ?? null,
  created_at: r.created_at,
  updated_at: r.updated_at,
})

export default async function adminRefundRequestRoutes(fastify) {
  const pre = [fastify.authenticate, fastify.requireAdmin]
  const idParams = { type: 'object', properties: { id: { type: 'string', format: 'uuid' } }, required: ['id'] }
  const service = new RefundRequestsService({ fastify, notifier: new NotificationsService(new NotificationsRepository(), fastify) })

  fastify.get('/', { preHandler: pre }, async (req) => {
    const { page = 1, limit = 20, status, search, startDate, endDate } = req.query || {}
    const where = []
    const params = []
    if (status) { params.push(status); where.push(`r.status = $${params.length}`) }
    if (search) { params.push(`%${search}%`); where.push(`(o.order_number ILIKE $${params.length} OR u.name ILIKE $${params.length} OR u.phone ILIKE $${params.length})`) }
    if (startDate) { params.push(startDate); where.push(`r.created_at >= $${params.length}`) }
    if (endDate) { params.push(endDate); where.push(`r.created_at < ($${params.length}::date + interval '1 day')`) }
    const w = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const lim = Math.min(100, Number(limit) || 20)
    const off = (Math.max(1, Number(page)) - 1) * lim
    const { rows: cnt } = await query(
      `SELECT COUNT(*)::int AS n FROM refund_requests r JOIN orders o ON o.id = r.order_id LEFT JOIN users u ON u.id = r.customer_id ${w}`, params)
    const { rows } = await query(`${SELECT} ${w} ORDER BY r.created_at DESC LIMIT ${lim} OFFSET ${off}`, params)
    const total = cnt[0].n
    return {
      success: true,
      data: { requests: rows.map(toView), pagination: { page: Number(page), limit: lim, total, totalPages: Math.ceil(total / lim) } },
    }
  })

  fastify.get('/:id', { preHandler: pre }, async (req, reply) => {
    const { rows } = await query(`${SELECT} WHERE r.id = $1`, [req.params.id])
    if (!rows[0]) return reply.code(404).send({ success: false, message: 'Refund request not found' })
    return { success: true, data: toView(rows[0]) }
  })

  const wrap = (fn) => async (req, reply) => {
    try {
      const out = await fn(req)
      const { rows } = await query(`${SELECT} WHERE r.id = $1`, [req.params.id])
      return { success: true, data: { ...toView(rows[0]), refunded: Boolean(out?.refunded) } }
    } catch (e) {
      if (e?.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ success: false, message: e.message, code: e.code })
      throw e
    }
  }
  const actor = (req) => req.user?.id ?? null
  const DEST = { wallet: 'WALLET', original: 'RAZORPAY', upi: 'UPI' }
  const moneyProps = { refundTo: { enum: ['wallet', 'original', 'upi'] }, upiId: { type: 'string', maxLength: 320 }, note: { type: 'string', maxLength: 1000 } }

  // Approve the RETURN. No money moves until the item is received (or it is already back).
  fastify.post('/:id/approve', { preHandler: pre, schema: { params: idParams, body: { type: ['object', 'null'], properties: moneyProps } } },
    wrap((req) => refunds.approveReturn(req.params.id, { destination: DEST[req.body?.refundTo], upiId: req.body?.upiId, note: req.body?.note, actorId: actor(req), ip: req.ip })))

  // Send the refund now: the item is back and the team decided (problem reported, exchange order), or — with a written
  // reason — although nothing was sent back.
  fastify.post('/:id/refund', { preHandler: pre, schema: { params: idParams, body: { type: ['object', 'null'], properties: { ...moneyProps, withoutReturn: { type: 'string', maxLength: 500 } } } } },
    wrap((req) => refunds.startRefund(req.params.id, {
      actorId: actor(req), team: true, overrideProblem: true, destination: DEST[req.body?.refundTo], upiId: req.body?.upiId,
      ...(req.body?.withoutReturn !== undefined ? { withoutReturn: req.body.withoutReturn } : {}),
    })))

  fastify.post('/:id/refund/retry', { preHandler: pre, schema: { params: idParams } }, wrap((req) => refunds.retryRefund(req.params.id)))

  fastify.post('/:id/refund/upi-paid', { preHandler: pre, schema: { params: idParams, body: { type: 'object', required: ['utr'], properties: { utr: { type: 'string', maxLength: 60 } } } } },
    wrap((req) => refunds.upiPaid(req.params.id, req.body.utr, actor(req))))

  // Admin starts a return/refund on the customer's behalf (e.g. after a phone call or chat)
  fastify.post('/', {
    preHandler: pre,
    schema: { body: { type: 'object', required: ['orderId', 'scope', 'reason'], properties: {
      orderId: { type: 'string', format: 'uuid' }, scope: { enum: ['FULL_ORDER', 'ITEMS'] }, reason: { type: 'string', minLength: 3, maxLength: 500 },
      orderItemIds: { type: 'array', items: { type: 'string', format: 'uuid' } }, destination: { enum: ['WALLET', 'RAZORPAY'] } }, additionalProperties: false } },
  }, async (req, reply) => {
    const { orderId, scope, reason, orderItemIds = [], destination = 'WALLET' } = req.body
    const o = (await query(`SELECT id, customer_id, total_payable + CASE WHEN wallet_debited THEN COALESCE(wallet_amount, 0) ELSE 0 END AS total_payable, payment_status FROM orders WHERE id = $1`, [orderId])).rows[0]
    if (!o) return reply.code(404).send({ success: false, message: 'Order not found' })
    const open = await query(`SELECT 1 FROM refund_requests WHERE order_id = $1 AND status IN ('PENDING','PROCESSING','APPROVED') LIMIT 1`, [orderId])
    if (open.rows[0]) return reply.code(409).send({ success: false, message: 'This order already has an active return or refund' })
    let amount = Number(o.total_payable); let items = null
    if (scope === 'ITEMS') {
      if (!orderItemIds.length) return reply.code(400).send({ success: false, message: 'Choose at least one item' })
      const rows = (await query(`SELECT id, product_id, product_name, quantity, subtotal FROM order_items WHERE order_id = $1 AND id = ANY($2::uuid[])`, [orderId, orderItemIds])).rows
      if (!rows.length) return reply.code(400).send({ success: false, message: 'Those items are not part of this order' })
      amount = rows.reduce((t, x) => t + Number(x.subtotal), 0)
      items = rows.map((x) => ({ orderItemId: x.id, productId: x.product_id, name: x.product_name, quantity: Number(x.quantity), total: Number(x.subtotal) }))
    }
    const { rows } = await query(
      `INSERT INTO refund_requests (order_id, customer_id, scope, items, reason, status, refund_destination, computed_amount, source, requested_by)
       VALUES ($1,$2,$3,$4,$5,'PENDING',$6,$7,'ADMIN',$8) RETURNING id`,
      [orderId, o.customer_id, scope, items ? JSON.stringify(items) : null, reason.trim(), destination, amount, req.user?.id ?? null])
    const r = (await query(`${SELECT} WHERE r.id = $1`, [rows[0].id])).rows[0]
    return reply.code(201).send({ success: true, data: toView(r) })
  })

  fastify.post('/:id/reject', { preHandler: pre, schema: { params: idParams } }, wrap(async (req) => {
    await service.reject(req.params.id, { userId: actor(req), role: 'ADMIN', adminNotes: req.body?.adminNote ?? null, ip: req.ip })
  }))
}
