import { env } from '../config/env.js'
import { openAttachments } from './chat-links.js'

/**
 * Photos and files that ride along with a chat message (sale, repair, auction).
 *
 * The client uploads first (/uploads/local for photos, /uploads/support-file for PDF/DOC/DOCX) and sends only the
 * resulting links. We never trust the client's link blindly: only files that came from our own upload endpoints
 * (Cloudinary, or our /uploads path) are accepted, so a chat cannot be used to push arbitrary links at the other side.
 *
 * @module utils/chat-attachments
 */
export const MAX_CHAT_ATTACHMENTS = 5
const IMAGE_EXT = /\.(jpe?g|png|webp|gif|heic)(\?.*)?$/i

function ownUpload(url) {
  let u
  try { u = new URL(url) } catch { return false }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
  // our own Cloudinary account only — any other account's files are not ours
  if (u.hostname === 'res.cloudinary.com') return Boolean(env.CLOUDINARY_CLOUD_NAME) && u.pathname.startsWith(`/${env.CLOUDINARY_CLOUD_NAME}/`)
  const base = (process.env.UPLOADS_PUBLIC_URL || 'http://localhost:4500/uploads').replace(/\/$/, '')
  return url.startsWith(`${base}/`)
}

/** Clean list of {url, name, type, size}; throws {statusCode:422} on a link we did not issue. */
export function cleanAttachments(raw, makeError) {
  if (raw == null) return []
  if (!Array.isArray(raw)) throw makeError('Attachments must be a list')
  if (raw.length > MAX_CHAT_ATTACHMENTS) throw makeError(`You can attach up to ${MAX_CHAT_ATTACHMENTS} files`)
  return raw.map((a) => {
    const url = String(a?.url ?? '').trim()
    if (!url || url.length > 1000 || !ownUpload(url)) throw makeError('That attachment could not be used. Please upload it again.')
    const name = String(a?.name ?? 'File').replace(/[\r\n]+/g, ' ').trim().slice(0, 200) || 'File'
    const type = a?.type === 'IMAGE' || (a?.type == null && IMAGE_EXT.test(url)) ? 'IMAGE' : 'FILE'
    const out = { url, name, type }
    if (Number.isInteger(a?.size) && a.size >= 0) out.size = a.size
    return out
  })
}

/** One-line stand-in for the list/notification preview when a message has no text. */
export function attachmentPreview(files) {
  if (!files?.length) return ''
  if (files.length === 1) return files[0].type === 'IMAGE' ? '📷 Photo' : `📎 ${files[0].name || 'File'}`
  return `📎 ${files.length} attachments`
}

/** Attachments column → API shape (always an array). */
export const viewAttachments = (v) => openAttachments(v)
