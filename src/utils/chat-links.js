/** Signed, expiring links to private chat files. Kept free of the database so any reader can use it. */
import crypto from 'node:crypto'

import { env } from '../config/env.js'

export const PREFIX = 'private:'
export const chatKeyOf = (url) => (typeof url === 'string' && url.startsWith(PREFIX) ? url.slice(PREFIX.length) : null)
const origin = () => new URL(process.env.UPLOADS_PUBLIC_URL || 'http://localhost:4500/uploads').origin

// ── Signed, expiring links ──────────────────────────────────────────────

const mac = (key, exp) => crypto.createHmac('sha256', `chat-files:${env.JWT_ACCESS_SECRET}`).update(`${key}.${exp}`).digest('base64url')
const DAY = 86_400

export function signedChatUrl(key, now = Date.now()) {
  // Rounded to the day so a phone can reuse its cached copy; valid for 24 to 48 hours.
  const exp = (Math.floor(now / 1000 / DAY) + 2) * DAY
  return `${origin()}/api/v1/media/chat/${key}?exp=${exp}&sig=${mac(key, exp)}`
}

export function verifyChatLink(key, exp, sig, now = Date.now()) {
  if (!sig || !exp || Number(exp) * 1000 < now) return false
  const expected = Buffer.from(mac(key, Number(exp)))
  const given = Buffer.from(String(sig))
  return expected.length === given.length && crypto.timingSafeEqual(expected, given)
}

/** Stored attachments as a reader gets them. */
export function openAttachments(files) {
  if (!Array.isArray(files)) return []
  return files.map((file) => {
    const key = chatKeyOf(typeof file === 'string' ? file : file?.url)
    if (!key) return file
    return typeof file === 'string' ? signedChatUrl(key) : { ...file, url: signedChatUrl(key) }
  })
}
