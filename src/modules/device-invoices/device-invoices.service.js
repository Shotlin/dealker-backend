/**
 * Purchase invoices of the devices a vendor sells (supplier GST / personal data).
 * Private: stored outside the public uploads tree, read only through short-lived HMAC-signed links
 * minted for the owning vendor or an admin. Buyers only ever see a "has invoice" flag.
 * @module modules/device-invoices/device-invoices.service
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { query } from '../../config/database.js'
import { PRIVATE_DIR, sniffMime } from '../invoices/invoice-storage.js'

export const MAX_BYTES = 10 * 1024 * 1024
const EXT = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic' }
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ROOT = () => path.join(PRIVATE_DIR, 'device-invoices')

export const invoiceError = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code })

/** Real bytes decide the type: JPEG, PNG, WebP, PDF or HEIC. */
export function sniffInvoice(buf) {
  const m = sniffMime(buf)
  if (m) return m
  if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp' && HEIF_BRANDS.has(buf.subarray(8, 12).toString('latin1'))) return 'image/heic'
  return null
}

export async function saveInvoice(vendorId, userId, buffer) {
  if (!buffer?.length) throw invoiceError(422, 'EMPTY', 'The file is empty')
  if (buffer.length > MAX_BYTES) throw invoiceError(413, 'TOO_LARGE', 'The invoice is larger than 10 MB')
  const mime = sniffInvoice(buffer)
  if (!mime) throw invoiceError(422, 'UNSUPPORTED_MEDIA', 'Upload the invoice as a JPG, PNG, WebP, HEIC or PDF file')
  const key = path.join(new Date().toISOString().slice(0, 7), `${crypto.randomUUID()}.${EXT[mime]}`)
  const abs = path.join(ROOT(), key)
  await fs.promises.mkdir(path.dirname(abs), { recursive: true })
  await fs.promises.writeFile(abs, buffer, { flag: 'wx', mode: 0o600 })
  const { rows } = await query(
    `INSERT INTO device_invoices (vendor_id, storage_key, content_type, size_bytes, uploaded_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, content_type, size_bytes`,
    [vendorId, key, mime, buffer.length, userId || null])
  return { id: rows[0].id, contentType: rows[0].content_type, sizeBytes: rows[0].size_bytes }
}

export function invoicePath(key) {
  const abs = path.resolve(ROOT(), key)
  if (!abs.startsWith(path.resolve(ROOT()) + path.sep)) throw new Error('Invalid invoice path')
  return abs
}

// ── signed links (own HMAC namespace so a sell-evidence signature can never open an invoice) ──
const secret = () => {
  const s = process.env.JWT_ACCESS_SECRET
  if (!s) throw new Error('JWT_ACCESS_SECRET is required to sign invoice URLs')
  return `device-invoice:${s}`
}
const mac = (id, exp) => crypto.createHmac('sha256', secret()).update(`${id}.${exp}`).digest('base64url')
const TTL = 10 * 60

export function signedPath(id) {
  const exp = Math.floor(Date.now() / 1000) + TTL
  return { url: `/api/v1/media/device-invoice/${id}?exp=${exp}&sig=${mac(id, exp)}`, expiresAt: new Date(exp * 1000).toISOString() }
}
export function verifySig(id, exp, sig) {
  const e = Number(exp)
  if (!Number.isInteger(e) || e < Math.floor(Date.now() / 1000) || typeof sig !== 'string') return false
  const want = Buffer.from(mac(id, e)), got = Buffer.from(sig)
  return want.length === got.length && crypto.timingSafeEqual(want, got)
}

/** Signed link for an invoice. A vendor may only open their own; `vendorId` null = admin. */
export async function urlFor(id, vendorId = null) {
  if (!UUID.test(String(id))) throw invoiceError(404, 'NOT_FOUND', 'Invoice not found')
  const { rows } = await query('SELECT vendor_id FROM device_invoices WHERE id = $1', [id])
  if (!rows[0] || (vendorId && rows[0].vendor_id !== vendorId)) throw invoiceError(404, 'NOT_FOUND', 'Invoice not found')
  return signedPath(id)
}

/** Same, but null for a missing id (list views). */
export const urlOrNull = (id) => (id ? signedPath(id).url : null)

export async function getStored(id) {
  if (!UUID.test(String(id))) return null
  return (await query('SELECT storage_key, content_type FROM device_invoices WHERE id = $1', [id])).rows[0] || null
}

/**
 * Every id must be an invoice of this vendor (vendorId null = admin: only existence is checked).
 * Returns the unique set of ids.
 */
export async function assertOwned(vendorId, ids, client = null) {
  const list = [...new Set(ids.filter(Boolean).map(String))]
  if (!list.length) return list
  if (list.some((i) => !UUID.test(i))) throw invoiceError(422, 'INVALID_INVOICE', 'Invalid invoice')
  const run = client ? client.query.bind(client) : query
  const { rows } = await run('SELECT id FROM device_invoices WHERE id = ANY($1::uuid[]) AND ($2::uuid IS NULL OR vendor_id = $2)', [list, vendorId || null])
  if (rows.length !== list.length) throw invoiceError(422, 'INVALID_INVOICE', 'Upload the purchase invoice again — one of the invoices was not found')
  return list
}
