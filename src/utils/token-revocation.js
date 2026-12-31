import crypto from 'node:crypto'
import { redis } from '../config/redis.js'
import { logger } from '../config/logger.js'

/** Logged-out access tokens, remembered until they would have expired anyway. */
const keyFor = (token) => `revoked:${crypto.createHash('sha256').update(token).digest('base64url')}`

export const tokenOf = (request) =>
  /^Bearer (.+)$/.exec(request.headers.authorization || '')?.[1] || request.cookies?.accessToken || null

export async function revokeAccessToken(request) {
  const token = tokenOf(request)
  const seconds = Math.ceil((request.user?.exp ?? 0) - Date.now() / 1000)
  if (token && seconds > 0) await redis.set(keyFor(token), '1', 'EX', seconds)
}

export async function isRevoked(request) {
  const token = tokenOf(request)
  if (!token) return false
  try {
    return Boolean(await redis.get(keyFor(token)))
  } catch (err) {
    // Redis down must not sign everybody out.
    logger.warn({ err: err.message }, 'Could not check for a logged-out token')
    return false
  }
}
