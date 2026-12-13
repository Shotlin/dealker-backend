/**
 * Packing photos / videos a seller uploads for a product order (marketplace seller order or vendor-to-vendor
 * order). Files are private: list calls check who is asking and hand back short-lived signed links.
 * Big files arrive in small chunks so a dropped connection only re-sends one piece.
 *
 * @module modules/packing-proofs/packing-proofs.service
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { query } from '../../config/database.js'
import { env } from '../../config/env.js'
import { PRIVATE_DIR, sniffMime } from '../invoices/invoice-storage.js'

export const SETTING_KEY = 'packing_proof_required'
export const CHUNK_BYTES = 4 * 1024 * 1024
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024
export const MAX_FILES = 10
const MAX_CHUNKS = Math.ceil(MAX_VIDEO_BYTES / CHUNK_BYTES) + 1
const LINK_SECONDS = 60 * 60
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' }
const SHIPPED = new Set(['SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CLOSED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'DISPATCHED', 'COMPLETED', 'DISPUTED'])

const fail = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code })
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const assertUuid = (v) => { if (!UUID.test(String(v || ''))) throw fail(404, 'NOT_FOUND', 'Order not found') }

// table and columns are fixed here, never taken from input
const KINDS = {
  seller: { column: 'seller_order_id', sql: `SELECT so.id, so.status, so.vendor_id AS seller_id, o.customer_id, NULL::uuid AS buyer_vendor_id
      FROM seller_orders so JOIN orders o ON o.id = so.order_id WHERE so.id = $1` },
  b2b: { column: 'b2b_order_id', sql: `SELECT id, status, seller_vendor_id AS seller_id, NULL::uuid AS customer_id, buyer_vendor_id
      FROM b2b_orders WHERE id = $1` },
}

export async function isRequired(db = { query }) {
  const { rows } = await db.query(`SELECT value FROM app_settings WHERE key = $1`, [SETTING_KEY])
  return rows[0]?.value === true || rows[0]?.value === 'true'
}

export async function setRequired(required, actorId = null) {
  await query(
    `INSERT INTO app_settings (key, value, description) VALUES ($1, $2::jsonb, 'Sellers must upload a packing photo or video before an order can ship')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [SETTING_KEY, JSON.stringify(!!required)])
  return { required: !!required, updatedBy: actorId }
}

/** Refuses to let a parcel leave without proof of packing. Platform-store orders have no seller to upload one. */
export async function assertPackingProof(kind, orderId, db = { query }) {
  if (!(await isRequired(db))) return
  const k = KINDS[kind]
  const o = (await db.query(k.sql, [orderId])).rows[0]
  if (!o?.seller_id) return
  const n = await db.query(`SELECT 1 FROM packing_proofs WHERE ${k.column} = $1 LIMIT 1`, [orderId])
  if (!n.rows[0]) throw fail(409, 'PACKING_PROOF_REQUIRED', 'Upload a packing photo or video for this order before shipping it')
}

async function loadOrder(kind, orderId) {
  const k = KINDS[kind]
  if (!k) throw fail(404, 'NOT_FOUND', 'Order not found')
  assertUuid(orderId)
  const o = (await query(k.sql, [orderId])).rows[0]
  if (!o) throw fail(404, 'NOT_FOUND', 'Order not found')
  return o
}

/** viewer = { userId, vendorId, isAdmin }. Strangers get the same 404 as a missing order. */
function roleOf(o, viewer) {
  if (viewer.vendorId && o.seller_id === viewer.vendorId) return 'SELLER'
  if (o.customer_id && o.customer_id === viewer.userId) return 'BUYER'
  if (viewer.vendorId && o.buyer_vendor_id && o.buyer_vendor_id === viewer.vendorId) return 'BUYER'
  if (viewer.isAdmin) return 'ADMIN'
  throw fail(404, 'NOT_FOUND', 'Order not found')
}

const sign = (id, exp) => crypto.createHmac('sha256', env.JWT_ACCESS_SECRET).update(`packing:${id}:${exp}`).digest('base64url')

export function verifyLink(id, exp, sig) {
  const seconds = Number(exp)
  if (!UUID.test(String(id)) || !Number.isFinite(seconds) || seconds * 1000 < Date.now()) return false
  const want = Buffer.from(sign(id, seconds))
  const got = Buffer.from(String(sig || ''))
  return want.length === got.length && crypto.timingSafeEqual(want, got)
}

function view(r) {
  const exp = Math.floor(Date.now() / 1000) + LINK_SECONDS
  // relative to the API base, so each client prefixes its own host
  return { id: r.id, kind: r.kind, mimeType: r.mime_type, size: Number(r.size_bytes), createdAt: r.created_at, path: `/packing-proofs/file/${r.id}?exp=${exp}&sig=${sign(r.id, exp)}` }
}

const filesOf = async (column, orderId) =>
  (await query(`SELECT * FROM packing_proofs WHERE ${column} = $1 ORDER BY created_at, id`, [orderId])).rows.map(view)

export async function listForOrder(kind, orderId, viewer) {
  const o = await loadOrder(kind, orderId)
  const role = roleOf(o, viewer)
  return {
    files: await filesOf(KINDS[kind].column, orderId),
    required: !!o.seller_id && await isRequired(),
    canUpload: role === 'SELLER' && !SHIPPED.has(o.status),
    maxFiles: MAX_FILES, maxPhotoBytes: MAX_PHOTO_BYTES, maxVideoBytes: MAX_VIDEO_BYTES, chunkBytes: CHUNK_BYTES,
  }
}

/** Every parcel of a customer order, for the buyer's order screen and the dashboard order page. */
export async function listForParentOrder(orderId, viewer) {
  assertUuid(orderId)
  const o = (await query(`SELECT id, customer_id FROM orders WHERE id = $1`, [orderId])).rows[0]
  if (!o || (o.customer_id !== viewer.userId && !viewer.isAdmin)) throw fail(404, 'NOT_FOUND', 'Order not found')
  const { rows } = await query(
    `SELECT p.*, so.seller_order_number, v.name AS seller_name FROM packing_proofs p
       JOIN seller_orders so ON so.id = p.seller_order_id LEFT JOIN vendors v ON v.id = so.vendor_id
      WHERE so.order_id = $1 ORDER BY so.created_at, p.created_at, p.id`, [orderId])
  return { files: rows.map((r) => ({ ...view(r), sellerOrderId: r.seller_order_id, sellerOrderNumber: r.seller_order_number, sellerName: r.seller_name })) }
}

async function assertCanUpload(kind, orderId, vendorId) {
  const o = await loadOrder(kind, orderId)
  if (!vendorId || o.seller_id !== vendorId) throw fail(404, 'NOT_FOUND', 'Order not found')
  if (SHIPPED.has(o.status)) throw fail(409, 'INVALID_STATE', 'This order has already left or was cancelled')
  const { rows } = await query(`SELECT COUNT(*)::int AS n FROM packing_proofs WHERE ${KINDS[kind].column} = $1`, [orderId])
  if (rows[0].n >= MAX_FILES) throw fail(409, 'TOO_MANY_FILES', `You can add at most ${MAX_FILES} files to an order`)
}

const tmpRoot = () => path.join(PRIVATE_DIR, 'packing-tmp')
function tmpDir(vendorId, uploadId) {
  if (!UUID.test(String(uploadId || ''))) throw fail(400, 'VALIDATION_ERROR', 'Invalid upload id')
  return path.join(tmpRoot(), vendorId, uploadId)
}

/** Abandoned uploads are removed after a day. */
async function sweep() {
  const cutoff = Date.now() - 24 * 3600 * 1000
  for (const vendor of await fs.promises.readdir(tmpRoot()).catch(() => [])) {
    for (const id of await fs.promises.readdir(path.join(tmpRoot(), vendor)).catch(() => [])) {
      const dir = path.join(tmpRoot(), vendor, id)
      const s = await fs.promises.stat(dir).catch(() => null)
      if (s && s.mtimeMs < cutoff) await fs.promises.rm(dir, { recursive: true, force: true })
    }
  }
}

/** Save one piece. Sending the same index again overwrites it, so retries are safe. */
export async function saveChunk(kind, orderId, vendorId, { uploadId, index, buffer }) {
  await assertCanUpload(kind, orderId, vendorId)
  const i = Number(index)
  if (!Number.isInteger(i) || i < 0 || i >= MAX_CHUNKS) throw fail(400, 'VALIDATION_ERROR', 'Invalid piece number')
  if (!buffer?.length || buffer.length > CHUNK_BYTES) throw fail(413, 'FILE_TOO_LARGE', 'Upload piece is too large')
  const dir = tmpDir(vendorId, uploadId)
  if (i === 0) sweep().catch(() => {})
  await fs.promises.mkdir(dir, { recursive: true })
  await fs.promises.writeFile(path.join(dir, String(i)), buffer, { mode: 0o600 })
  return { received: i }
}

const sniff = (head) => {
  const image = sniffMime(head)
  if (image && image !== 'application/pdf') return image
  if (head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp') return head.subarray(8, 10).toString('latin1') === 'qt' ? 'video/quicktime' : 'video/mp4'
  if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm'
  return null
}

/** Join the pieces, check the real file type and size, and record it. Calling it again returns the same file. */
export async function completeUpload(kind, orderId, vendorId, { uploadId, total }, userId = null) {
  const column = KINDS[kind]?.column
  if (!column) throw fail(404, 'NOT_FOUND', 'Order not found')
  assertUuid(orderId)
  const dir = tmpDir(vendorId, uploadId)
  const prior = (await query(`SELECT * FROM packing_proofs WHERE vendor_id = $1 AND upload_key = $2 AND ${column} = $3`, [vendorId, uploadId, orderId])).rows[0]
  if (prior) return view(prior)
  await assertCanUpload(kind, orderId, vendorId)
  const count = Number(total)
  if (!Number.isInteger(count) || count < 1 || count > MAX_CHUNKS) throw fail(400, 'VALIDATION_ERROR', 'Invalid upload')

  let size = 0
  for (let i = 0; i < count; i++) {
    const s = await fs.promises.stat(path.join(dir, String(i))).catch(() => null)
    if (!s) throw fail(409, 'UPLOAD_INCOMPLETE', 'Part of the file is missing — please retry')
    size += s.size
  }
  const head = Buffer.alloc(16)
  const fd = await fs.promises.open(path.join(dir, '0'), 'r')
  try { await fd.read(head, 0, 16, 0) } finally { await fd.close() }
  const mime = sniff(head)
  const drop = () => fs.promises.rm(dir, { recursive: true, force: true })
  if (!mime) { await drop(); throw fail(415, 'UNSUPPORTED_FILE', 'Only photos (JPG, PNG, WebP) and videos (MP4, MOV, WebM) are allowed') }
  const video = mime.startsWith('video/')
  const limit = video ? MAX_VIDEO_BYTES : MAX_PHOTO_BYTES
  if (size > limit) { await drop(); throw fail(413, 'FILE_TOO_LARGE', `This ${video ? 'video' : 'photo'} is larger than ${limit / 1048576} MB`) }

  const rel = path.join('packing-proofs', new Date().toISOString().slice(0, 7), `${crypto.randomUUID()}.${EXT[mime]}`)
  const abs = path.join(PRIVATE_DIR, rel)
  await fs.promises.mkdir(path.dirname(abs), { recursive: true })
  const out = await fs.promises.open(abs, 'wx', 0o600)
  try {
    for (let i = 0; i < count; i++) await out.write(await fs.promises.readFile(path.join(dir, String(i))))
  } finally { await out.close() }
  try {
    const { rows } = await query(
      `INSERT INTO packing_proofs (${column}, vendor_id, kind, file_path, mime_type, size_bytes, upload_key, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [orderId, vendorId, video ? 'VIDEO' : 'PHOTO', rel, mime, size, uploadId, userId])
    await drop()
    return view(rows[0])
  } catch (e) {
    await fs.promises.unlink(abs).catch(() => {})
    throw e
  }
}

export async function remove(id, vendorId, isAdmin) {
  assertUuid(id)
  const r = (await query(`SELECT * FROM packing_proofs WHERE id = $1`, [id])).rows[0]
  if (!r || (!isAdmin && r.vendor_id !== vendorId)) throw fail(404, 'NOT_FOUND', 'File not found')
  if (!isAdmin) {
    const kind = r.seller_order_id ? 'seller' : 'b2b'
    const o = await loadOrder(kind, r.seller_order_id || r.b2b_order_id)
    // the buyer's evidence must not disappear once the parcel is on its way
    if (SHIPPED.has(o.status)) throw fail(409, 'INVALID_STATE', 'Files cannot be removed after the order has shipped')
  }
  await query(`DELETE FROM packing_proofs WHERE id = $1`, [id])
  await fs.promises.unlink(path.join(PRIVATE_DIR, r.file_path)).catch(() => {})
  return { removed: true }
}

/** Absolute path of a stored file for streaming. Call only after verifyLink(). */
export async function fileFor(id) {
  const r = (await query(`SELECT file_path, mime_type, size_bytes FROM packing_proofs WHERE id = $1`, [id])).rows[0]
  if (!r) throw fail(404, 'NOT_FOUND', 'File not found')
  const abs = path.resolve(PRIVATE_DIR, r.file_path)
  if (!abs.startsWith(path.resolve(PRIVATE_DIR) + path.sep) || !fs.existsSync(abs)) throw fail(410, 'FILE_MISSING', 'The file is missing from storage')
  return { abs, mime: r.mime_type, size: fs.statSync(abs).size }
}
