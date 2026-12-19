/**
 * Vendor store-name change with document check.
 *
 * Once a vendor has sent its KYC, the store name customers see can no longer be changed directly. The vendor sends a
 * request (new name, reason, at least one supporting document such as the GST / Udyam certificate or shop licence in
 * the new name). The admin gets a notification (trigger in migration 281), checks the documents and:
 *   APPROVE  → vendors.name (and the shop names that were the old name) change at once; the request keeps old + new
 *   REJECT   → name stays; note says why
 *   RESUBMIT → name stays; note says which documents to send again — the vendor sends a new request
 * The vendor is told each decision by push + in-app notification.
 *
 * @module modules/vendor-name-changes/vendor-name-changes.service
 */

import { query, getClient } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { cacheDeletePattern } from '../../utils/cache.js'
import { pingVendors } from '../../utils/vendor-live.js'
import { fileExists, isOwnKey, signDoc, verifyDoc, privateFile } from '../vendor-kyc-files/vendor-kyc-files.service.js'

export const STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'RESUBMIT', 'CANCELLED']
/** Before KYC is sent the name is part of the application, so it can still be edited directly. */
export const FREE_EDIT_STATUSES = ['PENDING_ONBOARDING', 'CORRECTION_REQUIRED']
export const MAX_DOCS = 5

const err = (statusCode, message, code = 'NAME_CHANGE_ERROR') => Object.assign(new Error(message), { statusCode, code })
const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

/** Does a rename by this vendor need an admin's approval? */
export const nameChangeNeedsReview = (vendorStatus) => !FREE_EDIT_STATUSES.includes(vendorStatus)

const docId = (requestId, i) => `name-change:${requestId}:${i}`
const apiOrigin = () => (process.env.UPLOADS_PUBLIC_URL || 'http://localhost:4500/uploads').replace(/\/uploads\/?$/, '')
const signedLink = (requestId, i, ttl = 30 * 60) => {
  const { exp, sig } = signDoc(docId(requestId, i), ttl)
  return `${apiOrigin()}/api/v1/vendor-name-change/file/${requestId}/${i}?exp=${exp}&sig=${sig}`
}

export function serialize(r) {
  const docs = Array.isArray(r.documents) ? r.documents : []
  return {
    id: r.id, vendorId: r.vendor_id, vendorPhone: r.vendor_phone ?? undefined, vendorEmail: r.vendor_email ?? undefined,
    vendorStatus: r.vendor_status ?? undefined, currentName: r.current_name ?? undefined,
    oldName: r.old_name, newName: r.new_name, reason: r.reason || '', status: r.status, adminNote: r.admin_note || '',
    reviewedBy: r.reviewer_name || null, reviewedAt: r.reviewed_at, createdAt: r.created_at,
    documents: docs.map((d, i) => ({ index: i, label: d.label || `Document ${i + 1}`, url: signedLink(r.id, i), type: /\.pdf$/i.test(d.key) ? 'pdf' : 'image' })),
  }
}

const SELECT = `
  SELECT n.*, v.name AS current_name, v.phone AS vendor_phone, v.email AS vendor_email, v.status AS vendor_status, u.name AS reviewer_name
    FROM vendor_name_change_requests n
    JOIN vendors v ON v.id = n.vendor_id
    LEFT JOIN users u ON u.id = n.reviewed_by`

// ── vendor side ─────────────────────────────────────────────────────────

export async function vendorView(vendorId) {
  const { rows: [v] } = await query('SELECT id, name, status FROM vendors WHERE id = $1 AND deleted_at IS NULL', [vendorId])
  if (!v) throw err(404, 'Vendor not found', 'VENDOR_NOT_FOUND')
  const { rows } = await query(`${SELECT} WHERE n.vendor_id = $1 ORDER BY n.created_at DESC LIMIT 20`, [vendorId])
  const history = rows.map(serialize)
  return {
    currentName: v.name,
    needsReview: nameChangeNeedsReview(v.status),
    pending: history.find((h) => h.status === 'PENDING') || null,
    latest: history[0] || null,
    history,
  }
}

export async function submitRequest(vendorId, input = {}) {
  const { rows: [v] } = await query('SELECT id, name, status FROM vendors WHERE id = $1 AND deleted_at IS NULL', [vendorId])
  if (!v) throw err(404, 'Vendor not found', 'VENDOR_NOT_FOUND')
  if (['REJECTED', 'DEACTIVATED'].includes(v.status)) throw err(409, 'This account cannot change its name. Contact support.', 'NOT_ALLOWED')
  if (!nameChangeNeedsReview(v.status)) throw err(409, 'Your KYC is not sent yet — edit the store name directly in Store details.', 'EDIT_DIRECTLY')
  const newName = clean(input.newName, 100)
  if (newName.length < 2) throw err(422, 'Enter the new store name (at least 2 characters).', 'VALIDATION')
  if (newName.toLowerCase() === String(v.name).trim().toLowerCase()) throw err(422, 'The new name is the same as the current one.', 'VALIDATION')
  const reason = clean(input.reason, 500)
  if (reason.length < 3) throw err(422, 'Say why the name is changing (for example: new GST registration).', 'VALIDATION')
  const docs = Array.isArray(input.documents) ? input.documents : []
  if (!docs.length) throw err(422, 'Attach at least one document that shows the new name (GST / Udyam certificate, shop licence …).', 'DOCUMENTS_REQUIRED')
  if (docs.length > MAX_DOCS) throw err(422, `Attach at most ${MAX_DOCS} documents.`, 'VALIDATION')
  const cleanDocs = []
  for (const d of docs) {
    const key = String(d?.key ?? d?.fileKey ?? '')
    if (!isOwnKey(vendorId, key) || !(await fileExists(key))) throw err(400, 'Upload each document first, then send the request.', 'FILE_NOT_FOUND')
    cleanDocs.push({ key, label: clean(d?.label, 60) || 'Document' })
  }
  try {
    const { rows: [row] } = await query(
      `INSERT INTO vendor_name_change_requests (vendor_id, old_name, new_name, reason, documents) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [vendorId, v.name, newName, reason, JSON.stringify(cleanDocs)])
    const { rows } = await query(`${SELECT} WHERE n.id = $1`, [row.id])
    return serialize(rows[0])
  } catch (e) {
    if (e.code === '23505') throw err(409, 'You already have a name change waiting for review.', 'ALREADY_PENDING')
    throw e
  }
}

export async function cancelRequest(vendorId, id) {
  const { rows } = await query(
    `UPDATE vendor_name_change_requests SET status = 'CANCELLED', updated_at = NOW() WHERE id = $1 AND vendor_id = $2 AND status = 'PENDING' RETURNING id`, [id, vendorId])
  if (!rows[0]) throw err(404, 'No waiting request to cancel', 'NOT_FOUND')
  return vendorView(vendorId)
}

// ── admin side ──────────────────────────────────────────────────────────

export async function adminList({ status = 'PENDING', search = '', page = 1, limit = 20 } = {}) {
  const where = []
  const params = []
  if (status && status !== 'ALL') {
    if (!STATUSES.includes(status)) throw err(422, 'Unknown status', 'VALIDATION')
    params.push(status); where.push(`n.status = $${params.length}`)
  }
  if (search) {
    params.push(`%${clean(search, 80)}%`)
    where.push(`(n.old_name ILIKE $${params.length} OR n.new_name ILIKE $${params.length} OR v.name ILIKE $${params.length} OR v.phone ILIKE $${params.length})`)
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const lim = Math.min(100, Math.max(1, Number(limit) || 20))
  const pg = Math.max(1, Number(page) || 1)
  const [{ rows }, { rows: [c] }, { rows: counts }] = await Promise.all([
    query(`${SELECT} ${w} ORDER BY (n.status = 'PENDING') DESC, n.created_at DESC LIMIT ${lim} OFFSET ${(pg - 1) * lim}`, params),
    query(`SELECT COUNT(*)::int n FROM vendor_name_change_requests n JOIN vendors v ON v.id = n.vendor_id ${w}`, params),
    query(`SELECT status, COUNT(*)::int n FROM vendor_name_change_requests GROUP BY status`),
  ])
  return {
    data: rows.map(serialize),
    counts: Object.fromEntries(counts.map((x) => [x.status, x.n])),
    meta: { page: pg, limit: lim, total: c.n, totalPages: Math.max(1, Math.ceil(c.n / lim)) },
  }
}

export async function adminGet(id) {
  const { rows } = await query(`${SELECT} WHERE n.id = $1`, [id])
  if (!rows[0]) throw err(404, 'Request not found', 'NOT_FOUND')
  return serialize(rows[0])
}

/** For the vendor's page in the dashboard: every name change it asked for. */
export async function adminForVendor(vendorId) {
  const { rows } = await query(`${SELECT} WHERE n.vendor_id = $1 ORDER BY n.created_at DESC LIMIT 50`, [vendorId])
  return rows.map(serialize)
}

const COPY = {
  APPROVE: (r) => ({ title: 'Store name changed', body: `Your store is now “${r.new_name}”.` }),
  REJECT: (r, note) => ({ title: 'Name change not approved', body: `“${r.new_name}” was not approved${note ? `: ${note}` : '.'}` }),
  RESUBMIT: (r, note) => ({ title: 'Send new documents for your name change', body: note || `Upload documents that show “${r.new_name}” and send the request again.` }),
}

export async function decide(id, { action, note } = {}, adminId = null) {
  if (!['APPROVE', 'REJECT', 'RESUBMIT'].includes(action)) throw err(422, 'Choose approve, reject or ask for new documents', 'VALIDATION')
  const why = clean(note, 500)
  if (action !== 'APPROVE' && why.length < 3) throw err(422, 'Write a short note for the vendor (what is wrong / what to send).', 'VALIDATION')
  const client = await getClient()
  let r
  try {
    await client.query('BEGIN')
    const { rows } = await client.query('SELECT * FROM vendor_name_change_requests WHERE id = $1 FOR UPDATE', [id])
    r = rows[0]
    if (!r) throw err(404, 'Request not found', 'NOT_FOUND')
    if (r.status !== 'PENDING') throw err(409, `This request is already ${r.status.toLowerCase()}.`, 'INVALID_STATE')
    const status = { APPROVE: 'APPROVED', REJECT: 'REJECTED', RESUBMIT: 'RESUBMIT' }[action]
    await client.query(
      `UPDATE vendor_name_change_requests SET status = $2, admin_note = $3, reviewed_by = $4, reviewed_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [id, status, why || null, adminId])
    if (action === 'APPROVE') {
      const { rows: [cur] } = await client.query('SELECT name FROM vendors WHERE id = $1 FOR UPDATE', [r.vendor_id])
      await client.query('UPDATE vendors SET name = $2, updated_at = NOW() WHERE id = $1', [r.vendor_id, r.new_name])
      // Shops that carried the store name (the usual case: the shop is created from the vendor name) follow it.
      await client.query(
        `UPDATE shops SET name = $2, updated_at = NOW() WHERE vendor_id = $1 AND deleted_at IS NULL AND lower(trim(name)) IN (lower(trim($3)), lower(trim($4)))`,
        [r.vendor_id, r.new_name, r.old_name, cur?.name ?? r.old_name])
    }
    await client.query('COMMIT')
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    client.release()
  }
  if (action === 'APPROVE') {
    await Promise.allSettled(['bakaloo:shops:active:*', 'bakaloo:shop-products:v1:*', 'bakaloo:tab_home:*', 'bakaloo:sections:*', 'products:*'].map((p) => cacheDeletePattern(p)))
  }
  try {
    const c = COPY[action](r, why)
    pingVendors([r.vendor_id], { kind: 'kyc', title: c.title, body: c.body, data: { event: 'vendor_name_change', requestId: id, status: action }, push: true })
  } catch (e) { logger.warn({ err: e.message, id }, 'name-change notification failed (non-critical)') }
  return adminGet(id)
}

// ── signed file read ────────────────────────────────────────────────────

export async function fileForRead(id, index, exp, sig) {
  const i = Number(index)
  if (!Number.isInteger(i) || i < 0 || i >= MAX_DOCS) return { error: 404 }
  if (!verifyDoc(docId(id, i), exp, sig)) return { error: 403 }
  const { rows } = await query('SELECT documents FROM vendor_name_change_requests WHERE id = $1', [id])
  const d = Array.isArray(rows[0]?.documents) ? rows[0].documents[i] : null
  const f = d && privateFile(d.key)
  return f ? f : { error: 404 }
}

export async function pendingCount() {
  const { rows } = await query(`SELECT COUNT(*)::int n FROM vendor_name_change_requests WHERE status = 'PENDING'`)
  return rows[0].n
}
