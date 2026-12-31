/**
 * Disputes and complaints, one shape for every flow: what the customer said (dashboard shows it red) and what the
 * vendor said (yellow). Nothing is copied — both are read live from the source tables, so a later answer shows up
 * on the original notification too.
 *
 * Keys are `<entityType>:<uuid>`: refund_request (retail + auction returns), b2b_order, repair, ticket
 * (a customer support ticket about an order).
 *
 * @module modules/disputes/disputes.service
 */
import { openAttachments } from '../../utils/chat-links.js'
import { returnStep, STEP_LABEL } from '../refund-requests/return-steps.js'
import { query } from '../../config/database.js'

export const ENTITY_TYPES = ['refund_request', 'b2b_order', 'repair', 'ticket']
export const SOURCES = ['RETAIL', 'AUCTION', 'REPAIR', 'B2B', 'SUPPORT']

const httpError = (statusCode, message, code = 'DISPUTE_ERROR') => Object.assign(new Error(message), { statusCode, code })
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const REASONS = {
  PRODUCT_NOT_WORKING: 'Product not working', SCREEN_DISPLAY: 'Screen / display problem', BATTERY: 'Battery problem',
  CAMERA: 'Camera problem', WRONG_PRODUCT: 'Wrong product received', DEFECTIVE_DAMAGED: 'Defective or damaged', OTHER: 'Other',
}

/** A support ticket counts as a complaint when the order's own customer raised it about that order. */
const TICKET_IS_COMPLAINT = `t.order_id IS NOT NULL AND t.refund_request_id IS NULL AND t.channel <> 'VENDOR_APP'
  AND t.category IN ('ORDER','DELIVERY','PRODUCT','RETURN_REFUND','PAYMENT')
  AND EXISTS (SELECT 1 FROM orders o WHERE o.id = t.order_id AND o.customer_id = t.user_id)`

/** One row per dispute: (source, entity_type, id, raised_at, is_open). The filters run over this. */
const INDEX = `
  SELECT CASE WHEN EXISTS (SELECT 1 FROM auctions a WHERE a.order_id = rr.order_id) THEN 'AUCTION' ELSE 'RETAIL' END AS source,
         'refund_request' AS entity_type, rr.id, rr.created_at AS raised_at, rr.status IN ('PENDING','PROCESSING') AS is_open
    FROM refund_requests rr
  UNION ALL
  SELECT 'B2B', 'b2b_order', o.id,
         COALESCE((SELECT MIN(e.created_at) FROM b2b_events e WHERE e.order_id = o.id AND e.type = 'DISPUTED'), o.updated_at),
         o.dispute_status = 'OPEN'
    FROM b2b_orders o WHERE o.dispute_status IS NOT NULL
  UNION ALL
  SELECT 'REPAIR', 'repair', r.id, c.raised_at, r.status NOT IN ('COMPLETED','CANCELLED','REJECTED')
    FROM (SELECT e.request_id, MAX(e.created_at) AS raised_at FROM repair_events e WHERE e.kind IN ('IN_REPAIR','QC_MISMATCH_RESPONSE','EVIDENCE_ADDED') AND is_repair_complaint(e) GROUP BY e.request_id) c
    JOIN repair_requests r ON r.id = c.request_id
  UNION ALL
  SELECT 'SUPPORT', 'ticket', t.id, t.created_at, t.status NOT IN ('RESOLVED','CLOSED')
    FROM support_tickets t WHERE ${TICKET_IS_COMPLAINT}`


/** Vendors of the order lines a return covers; an auction order without seller parcels falls back to the auction's vendor. */
async function returnVendors(ids) {
  const { rows } = await query(
    `WITH rr AS (SELECT * FROM refund_requests WHERE id = ANY($1::uuid[])),
     parcel AS (
       SELECT rr.id AS rid, so.vendor_id
         FROM rr JOIN seller_orders so ON so.order_id = rr.order_id
        WHERE so.vendor_id IS NOT NULL AND (rr.scope = 'FULL_ORDER' OR EXISTS (
              SELECT 1 FROM order_items oi WHERE oi.seller_order_id = so.id AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(rr.items) = 'array' THEN rr.items ELSE '[]'::jsonb END) e
                 WHERE e->>'orderItemId' = oi.id::text OR e->>'productId' = oi.product_id::text)))),
     fallback AS (
       SELECT rr.id AS rid, a.vendor_id FROM rr JOIN auctions a ON a.order_id = rr.order_id
        WHERE a.vendor_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM parcel p WHERE p.rid = rr.id))
     SELECT DISTINCT x.rid, v.id, v.name AS name, v.phone
       FROM (SELECT * FROM parcel UNION ALL SELECT * FROM fallback) x JOIN vendors v ON v.id = x.vendor_id`, [ids])
  return rows
}

const group = (rows, key) => rows.reduce((m, r) => ((m[r[key]] ||= []).push(r), m), {})
const vendorRef = (v) => ({ id: v.id, name: v.name, phone: v.phone })

async function returns(ids) {
  const [{ rows }, vendors, { rows: answers }, { rows: decisions }, { rows: chats }] = await Promise.all([
    query(
      `SELECT rr.id, rr.order_id, rr.status, rr.reason, rr.reason_code, rr.evidence, rr.computed_amount, rr.created_at, o.order_number, rr.return_approved_at, rr.receive_problem, rr.receive_problem_at,
              (SELECT p.status FROM refund_pickups p WHERE p.refund_request_id = rr.id) AS pickup_status,
              u.name AS customer_name, u.phone AS customer_phone, EXISTS (SELECT 1 FROM auctions a WHERE a.order_id = rr.order_id) AS auction
         FROM refund_requests rr JOIN orders o ON o.id = rr.order_id JOIN users u ON u.id = rr.customer_id
        WHERE rr.id = ANY($1::uuid[])`, [ids]),
    returnVendors(ids),
    query(
      `SELECT r.refund_request_id AS rid, r.vendor_id, v.name AS name, r.stance, r.note, r.evidence, r.updated_at AS at
         FROM refund_vendor_responses r JOIN vendors v ON v.id = r.vendor_id
        WHERE r.refund_request_id = ANY($1::uuid[]) ORDER BY r.updated_at`, [ids]),
    query(
      `SELECT e.refund_request_id AS rid, (e.metadata->>'vendorId')::uuid AS vendor_id, v.name AS name, e.metadata->>'kind' AS kind, e.body AS note, e.created_at AS at
         FROM refund_case_events e LEFT JOIN vendors v ON v.id = (e.metadata->>'vendorId')::uuid
        WHERE e.refund_request_id = ANY($1::uuid[]) AND e.metadata->>'kind' IN ('VENDOR_APPROVED','VENDOR_REJECTED') ORDER BY e.created_at`, [ids]),
    // the last thing each side wrote in its private chat about this return
    query(
      `SELECT DISTINCT ON (t.refund_request_id, t.user_id, t.channel = 'VENDOR_APP') t.refund_request_id AS rid, t.channel = 'VENDOR_APP' AS by_vendor, t.agent_unread, m.body, m.created_at AS at
         FROM support_tickets t JOIN support_messages m ON m.ticket_id = t.id AND m.sender_type = 'CUSTOMER' AND NOT m.is_internal
        WHERE t.refund_request_id = ANY($1::uuid[]) ORDER BY t.refund_request_id, t.user_id, t.channel = 'VENDOR_APP', m.created_at DESC`, [ids]),
  ])
  const byChats = group(chats, 'rid')
  const wrote = (id, vendor) => (byChats[id] || []).filter((c) => c.by_vendor === vendor).map((c) => ({ text: c.body || 'Sent a file', label: 'In chat', evidence: [], at: c.at }))
  const byVendors = group(vendors, 'rid'), byAnswers = group(answers, 'rid'), byDecisions = group(decisions, 'rid')
  return rows.map((r) => ({
    entity_type: 'refund_request', id: r.id, source: r.auction ? 'AUCTION' : 'RETAIL', reference: r.order_number, order_id: r.order_id,
    step: returnStep(r), step_label: STEP_LABEL[returnStep(r)],
    title: 'Return request', link: `/refund-requests/${r.id}`, status: r.status, is_open: ['PENDING', 'PROCESSING'].includes(r.status),
    raised_at: r.created_at, amount: Number(r.computed_amount),
    customer: { name: r.customer_name, phone: r.customer_phone },
    vendors: (byVendors[r.id] || []).map(vendorRef),
    customer_says: [{ text: r.reason, label: REASONS[r.reason_code] || null, evidence: r.evidence || [], at: r.created_at }, ...wrote(r.id, false)],
    unread: (byChats[r.id] || []).reduce((s, c) => s + Number(c.agent_unread || 0), 0),
    vendor_says: [
      ...(byAnswers[r.id] || []).map((a) => ({ vendor_name: a.name, text: a.note, label: a.stance === 'AGREE' ? 'Agrees to the return' : 'Disputes the return', evidence: a.evidence || [], at: a.at })),
      ...(byDecisions[r.id] || []).map((d) => ({ vendor_name: d.name, text: d.note, label: d.kind === 'VENDOR_APPROVED' ? 'Approved the return' : 'Rejected the return', evidence: [], at: d.at })),
      ...(r.receive_problem ? [{ text: r.receive_problem, label: 'Problem with the returned item', evidence: [], at: r.receive_problem_at }] : []),
      ...wrote(r.id, true),
    ],
  }))
}

async function b2bDisputes(ids) {
  const { rows } = await query(
    `SELECT o.id, o.order_number, o.status, o.dispute_status, o.dispute_reason, o.dispute_resolution, o.subtotal, o.quantity, o.received_quantity,
            COALESCE((SELECT MIN(e.created_at) FROM b2b_events e WHERE e.order_id = o.id AND e.type = 'DISPUTED'), o.updated_at) AS raised_at,
            b.id AS buyer_id, b.name AS buyer_name, b.phone AS buyer_phone,
            v.id AS seller_id, v.name AS seller_name, v.phone AS seller_phone
       FROM b2b_orders o JOIN vendors v ON v.id = o.seller_vendor_id
       LEFT JOIN vendors b ON b.id = o.buyer_vendor_id
      WHERE o.id = ANY($1::uuid[]) AND o.dispute_status IS NOT NULL`, [ids])
  return rows.map((o) => ({
    entity_type: 'b2b_order', id: o.id, source: 'B2B', reference: o.order_number, order_id: o.id,
    title: 'Wholesale order dispute', link: '/orders/b2b', status: o.dispute_status, is_open: o.dispute_status === 'OPEN',
    raised_at: o.raised_at, amount: Number(o.subtotal), resolution: o.dispute_resolution,
    customer: { name: o.buyer_name || 'Buyer', phone: o.buyer_phone },
    vendors: [{ id: o.seller_id, name: o.seller_name, phone: o.seller_phone }],
    customer_says: [{ text: o.dispute_reason, label: o.received_quantity != null ? `Received ${o.received_quantity} of ${o.quantity}` : null, evidence: [], at: o.raised_at }],
    vendor_says: [],
  }))
}

const REPAIR_LABEL = { IN_REPAIR: 'Warranty claim', QC_MISMATCH_RESPONSE: 'Asked to replace the device', EVIDENCE_ADDED: 'Added dispute proof' }

async function repairs(ids) {
  const [{ rows }, { rows: events }, { rows: chat }] = await Promise.all([
    query(
      `SELECT r.id, r.code, r.status, r.approved_total, r.customer_name, r.customer_phone,
              v.id AS vendor_id, v.name AS vendor_name, v.phone AS vendor_phone
         FROM repair_requests r LEFT JOIN vendors v ON v.id = r.assigned_vendor_id WHERE r.id = ANY($1::uuid[])`, [ids]),
    query(
      `SELECT e.id, e.request_id, e.kind, e.label, e.meta, e.created_at, is_repair_complaint(e) AS complaint
         FROM repair_events e WHERE e.request_id = ANY($1::uuid[]) ORDER BY e.id`, [ids]),
    query(`SELECT request_id, sender_role, body, created_at FROM repair_messages WHERE request_id = ANY($1::uuid[]) ORDER BY id`, [ids]),
  ])
  const byEvents = group(events, 'request_id'), byChat = group(chat, 'request_id')
  return rows.flatMap((r) => {
    const all = byEvents[r.id] || []
    const complaints = all.filter((e) => e.complaint)
    if (!complaints.length) return []
    const first = complaints[0].created_at
    const said = complaints.map((e) => ({ text: e.meta?.reason || e.meta?.note || null, label: REPAIR_LABEL[e.kind] || e.label, evidence: [], at: e.created_at }))
    // What the shop says: the problem it reported that the customer answered, and its chat messages after the complaint.
    const shop = []
    for (const e of complaints) {
      const prompt = e.kind === 'QC_MISMATCH_RESPONSE' ? all.find((x) => x.kind === 'QC_MISMATCH' && Number(x.id) === Number(e.meta?.mismatchId)) : null
      if (prompt) shop.push({ text: [prompt.meta?.title, prompt.meta?.note].filter(Boolean).join(' — ') || prompt.label, label: 'Problem the shop reported', at: prompt.created_at })
    }
    for (const m of (byChat[r.id] || []).filter((m) => m.sender_role === 'VENDOR' && m.created_at >= first).slice(-3)) {
      shop.push({ text: m.body, label: 'Chat reply', at: m.created_at })
    }
    return [{
      entity_type: 'repair', id: r.id, source: 'REPAIR', reference: r.code, order_id: r.id,
      title: 'Repair complaint', link: '/repairs', status: r.status, is_open: !['COMPLETED', 'CANCELLED', 'REJECTED'].includes(r.status),
      raised_at: complaints[complaints.length - 1].created_at, amount: Number(r.approved_total),
      customer: { name: r.customer_name, phone: r.customer_phone },
      vendors: r.vendor_id ? [{ id: r.vendor_id, name: r.vendor_name, phone: r.vendor_phone }] : [],
      customer_says: [
        ...said,
        ...(byChat[r.id] || []).filter((m) => m.sender_role === 'CUSTOMER' && m.created_at >= first).slice(-3).map((m) => ({ text: m.body, label: 'Chat message', evidence: [], at: m.created_at })),
      ],
      vendor_says: shop.map((s) => ({ vendor_name: r.vendor_name, evidence: [], ...s })),
    }]
  })
}

async function tickets(ids) {
  const [{ rows }, { rows: msgs }, { rows: vendors }] = await Promise.all([
    query(
      `SELECT t.id, t.ticket_number, t.status, t.subject, t.description, t.created_at, t.order_id, o.order_number, u.name, u.phone
         FROM support_tickets t JOIN orders o ON o.id = t.order_id JOIN users u ON u.id = t.user_id
        WHERE t.id = ANY($1::uuid[]) AND ${TICKET_IS_COMPLAINT}`, [ids]),
    query(
      `SELECT ticket_id, body, attachments, created_at FROM support_messages
        WHERE ticket_id = ANY($1::uuid[]) AND sender_type = 'CUSTOMER' AND NOT is_internal ORDER BY created_at`, [ids]),
    query(
      `SELECT DISTINCT t.id AS tid, v.id, v.name AS name, v.phone
         FROM support_tickets t JOIN seller_orders so ON so.order_id = t.order_id JOIN vendors v ON v.id = so.vendor_id
        WHERE t.id = ANY($1::uuid[])`, [ids]),
  ])
  const byMsg = group(msgs, 'ticket_id'), byVendor = group(vendors, 'tid')
  return rows.map((t) => ({
    entity_type: 'ticket', id: t.id, source: 'SUPPORT', reference: t.order_number, order_id: t.order_id,
    title: `Support ${t.ticket_number} · ${t.subject}`, link: '/support', status: t.status, is_open: !['RESOLVED', 'CLOSED'].includes(t.status),
    raised_at: t.created_at, amount: null,
    customer: { name: t.name, phone: t.phone },
    vendors: (byVendor[t.id] || []).map(vendorRef),
    customer_says: (byMsg[t.id] || []).slice(-3).map((m) => ({ text: m.body, label: null, evidence: openAttachments(m.attachments), at: m.created_at })),
    vendor_says: [],
  }))
}

const LOADERS = { refund_request: returns, b2b_order: b2bDisputes, repair: repairs, ticket: tickets }

/** @returns {Promise<Map<string, object>>} key `<entityType>:<id>` → dispute; keys that are not disputes are absent. */
export async function disputesFor(refs) {
  const byType = {}
  for (const r of refs) {
    if (LOADERS[r.entity_type] && UUID.test(String(r.id))) (byType[r.entity_type] ||= new Set()).add(String(r.id).toLowerCase())
  }
  const out = new Map()
  await Promise.all(Object.entries(byType).map(async ([type, set]) => {
    const ids = [...set]
    const [found, { rows: notes }] = await Promise.all([
      LOADERS[type](ids),
      query(
        `SELECT n.entity_id, n.note, n.created_at, v.name AS name, u.name AS recorded_by
           FROM dispute_vendor_notes n LEFT JOIN vendors v ON v.id = n.vendor_id LEFT JOIN users u ON u.id = n.recorded_by
          WHERE n.entity_type = $1 AND n.entity_id = ANY($2::uuid[]) ORDER BY n.id`, [type, ids]),
    ])
    const byNote = group(notes, 'entity_id')
    for (const d of found) {
      for (const n of byNote[d.id] || []) {
        d.vendor_says.push({ vendor_name: n.name, text: n.note, label: `Recorded by ${n.recorded_by || 'the team'}`, evidence: [], at: n.created_at })
      }
      out.set(`${type}:${d.id}`, d)
    }
  }))
  return out
}

export async function getDispute(entityType, id) {
  const d = (await disputesFor([{ entity_type: entityType, id }])).get(`${entityType}:${String(id).toLowerCase()}`)
  if (!d) throw httpError(404, 'No dispute on this record', 'NOT_FOUND')
  return d
}

export async function listDisputes({ source = '', state = 'open', vendorId = '', search = '', page = 1, limit = 20 } = {}) {
  const params = []
  const p = (v) => { params.push(v); return `$${params.length}` }
  const where = []
  if (SOURCES.includes(source)) where.push(`d.source = ${p(source)}`)
  if (state === 'open') where.push('d.is_open')
  if (state === 'closed') where.push('NOT d.is_open')
  if (vendorId) {
    if (!UUID.test(vendorId)) throw httpError(400, 'Invalid vendor', 'VALIDATION')
    const v = p(vendorId)
    where.push(`(
         (d.entity_type = 'refund_request' AND EXISTS (SELECT 1 FROM refund_requests rr JOIN seller_orders so ON so.order_id = rr.order_id WHERE rr.id = d.id AND so.vendor_id = ${v}
            UNION SELECT 1 FROM refund_requests rr JOIN auctions a ON a.order_id = rr.order_id WHERE rr.id = d.id AND a.vendor_id = ${v}))
      OR (d.entity_type = 'b2b_order' AND EXISTS (SELECT 1 FROM b2b_orders o WHERE o.id = d.id AND ${v} IN (o.seller_vendor_id, o.buyer_vendor_id)))
      OR (d.entity_type = 'repair' AND EXISTS (SELECT 1 FROM repair_requests r WHERE r.id = d.id AND r.assigned_vendor_id = ${v}))
      OR (d.entity_type = 'ticket' AND EXISTS (SELECT 1 FROM support_tickets t JOIN seller_orders so ON so.order_id = t.order_id WHERE t.id = d.id AND so.vendor_id = ${v})))`)
  }
  const s = String(search || '').trim()
  if (s) {
    const like = p(`%${s}%`)
    where.push(`(
         (d.entity_type = 'refund_request' AND EXISTS (SELECT 1 FROM refund_requests rr JOIN orders o ON o.id = rr.order_id JOIN users u ON u.id = rr.customer_id WHERE rr.id = d.id AND (o.order_number ILIKE ${like} OR u.name ILIKE ${like} OR u.phone ILIKE ${like})))
      OR (d.entity_type = 'b2b_order' AND EXISTS (SELECT 1 FROM b2b_orders o WHERE o.id = d.id AND o.order_number ILIKE ${like}))
      OR (d.entity_type = 'repair' AND EXISTS (SELECT 1 FROM repair_requests r WHERE r.id = d.id AND (r.code ILIKE ${like} OR r.customer_name ILIKE ${like} OR r.customer_phone ILIKE ${like})))
      OR (d.entity_type = 'ticket' AND EXISTS (SELECT 1 FROM support_tickets t JOIN orders o ON o.id = t.order_id WHERE t.id = d.id AND (t.ticket_number ILIKE ${like} OR o.order_number ILIKE ${like}))))`)
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const lim = Math.min(100, Math.max(1, Number(limit) || 20))
  const pg = Math.max(1, Number(page) || 1)
  const total = (await query(`SELECT COUNT(*)::int AS n FROM (${INDEX}) d ${w}`, params)).rows[0].n
  const { rows } = await query(
    `SELECT d.entity_type, d.id FROM (${INDEX}) d ${w} ORDER BY d.is_open DESC, d.raised_at DESC, d.id LIMIT ${lim} OFFSET ${(pg - 1) * lim}`, params)
  const map = await disputesFor(rows)
  return {
    data: rows.map((r) => map.get(`${r.entity_type}:${r.id}`)).filter(Boolean),
    meta: { page: pg, limit: lim, total, totalPages: Math.ceil(total / lim) },
  }
}

/** `returns` = the open disputes the /refund-requests badge already counts (PENDING only), so the bell total is not doubled. */
export async function openCount() {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n,
            (SELECT COUNT(*)::int FROM refund_requests WHERE status = 'PENDING') AS returns
       FROM (${INDEX}) d WHERE d.is_open`)
  return rows[0]
}

export async function addVendorNote(entityType, id, { note, vendorId = null }, userId) {
  const d = await getDispute(entityType, id)
  const text = String(note || '').trim()
  if (text.length < 3 || text.length > 2000) throw httpError(400, 'Write what the vendor said (3 to 2000 characters)', 'VALIDATION')
  const vendor = vendorId ? d.vendors.find((v) => v.id === vendorId) : d.vendors.length === 1 ? d.vendors[0] : null
  if (vendorId && !vendor) throw httpError(400, 'That vendor is not part of this dispute', 'VALIDATION')
  if (!vendor && d.vendors.length > 1) throw httpError(400, 'Choose which vendor said this', 'VALIDATION')
  await query(
    `INSERT INTO dispute_vendor_notes (entity_type, entity_id, vendor_id, note, recorded_by) VALUES ($1,$2,$3,$4,$5)`,
    [entityType, d.id, vendor?.id ?? null, text, userId])
  return getDispute(entityType, id)
}
