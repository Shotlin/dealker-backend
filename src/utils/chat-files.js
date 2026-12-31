/**
 * Chat photos and files are private. Apps still upload through the normal upload endpoints; when the message
 * is sent the file is moved into private storage and the public copy is queued for removal. Readers get a
 * signed link that expires, so a copied link stops working.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { env } from '../config/env.js'
import { logger } from '../config/logger.js'
import { query } from '../config/database.js'
import { PRIVATE_DIR } from '../modules/invoices/invoice-storage.js'
import { UPLOAD_DIR, PUBLIC_BASE } from '../modules/uploads/local-uploads.routes.js'
import { PREFIX, chatKeyOf } from './chat-links.js'

export { chatKeyOf, openAttachments, signedChatUrl, verifyChatLink } from './chat-links.js'

const MAX_BYTES = 10 * 1024 * 1024
export const CHAT_FILE_TYPES = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heic: 'image/heic',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}

const root = () => path.join(PRIVATE_DIR, 'chat')
export function chatFilePath(key) {
  const abs = path.resolve(root(), key)
  if (!abs.startsWith(path.resolve(root()) + path.sep)) throw new Error('Invalid chat file path')
  return abs
}

/** The upload this link points at, if it is one a chat may take over. */
function source(url) {
  if (typeof url !== 'string') return null
  if (url.startsWith(`${PUBLIC_BASE}/`)) {
    const rel = decodeURIComponent(url.slice(PUBLIC_BASE.length + 1).split(/[?#]/)[0])
    const abs = path.resolve(UPLOAD_DIR, rel)
    return abs.startsWith(path.resolve(UPLOAD_DIR) + path.sep) ? { local: abs } : null
  }
  const cloud = env.CLOUDINARY_CLOUD_NAME
  return cloud && url.startsWith(`https://res.cloudinary.com/${cloud}/`) ? { remote: url } : null
}

async function read(from) {
  if (from.local) {
    if ((await fs.promises.stat(from.local)).size > MAX_BYTES) throw new Error('File too large')
    return fs.promises.readFile(from.local)
  }
  const res = await fetch(from.remote, { redirect: 'error', signal: AbortSignal.timeout(15_000) })
  if (!res.ok || Number(res.headers.get('content-length') || 0) > MAX_BYTES) throw new Error(`Download failed (${res.status})`)
  const buffer = Buffer.from(await res.arrayBuffer())
  if (buffer.length > MAX_BYTES) throw new Error('File too large')
  return buffer
}

function extensionOf(url, buffer) {
  const head = buffer.subarray(0, 12).toString('latin1')
  if (head.startsWith('%PDF-')) return 'pdf'
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'jpg'
  if (buffer[0] === 0x89 && head.slice(1, 4) === 'PNG') return 'png'
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp'
  const ext = path.extname(url.split(/[?#]/)[0]).slice(1).toLowerCase()
  return CHAT_FILE_TYPES[ext] ? ext : null
}

// Only the folders chat uploads land in: a product or banner picture must never be queued for removal.
const removable = (url) => url.startsWith(`${PUBLIC_BASE}/`) || url.includes(`/${env.CLOUDINARY_FOLDER}/misc/`) || url.includes(`/${env.CLOUDINARY_FOLDER}/support/`)

async function protectOne(file) {
  const url = typeof file === 'string' ? file : file?.url
  // A sender may never name a private file themselves.
  if (chatKeyOf(url)) return null
  const from = source(url)
  if (!from) return file
  try {
    const buffer = await read(from)
    const ext = extensionOf(url, buffer)
    if (!ext) return file
    const key = `${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.${ext}`
    await fs.promises.mkdir(path.dirname(chatFilePath(key)), { recursive: true })
    await fs.promises.writeFile(chatFilePath(key), buffer, { flag: 'wx', mode: 0o600 })
    // The cleanup job deletes it only if no other record still uses it.
    if (removable(url)) await query(`INSERT INTO media_deletion_queue (url, source) VALUES ($1, 'chat.upload')`, [url])
    return typeof file === 'string' ? `${PREFIX}${key}` : { ...file, url: `${PREFIX}${key}` }
  } catch (err) {
    // The message must still be delivered; the file then stays where it was uploaded.
    logger.warn({ err: err.message }, 'Chat file could not be made private')
    return file
  }
}

/** Attachments as they will be stored. */
export async function protectAttachments(files) {
  if (!Array.isArray(files)) return []
  return (await Promise.all(files.map(protectOne))).filter(Boolean)
}
