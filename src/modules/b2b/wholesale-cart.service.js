/**
 * The vendor app's B2B (wholesale) cart, mirrored on the server so an untouched one shows up under
 * Abandoned Cart · B2B and can be restored after the app restarts.
 *
 * Kept apart from the customer cart (`cart:*`): that one only accepts listings sold to customers, so
 * B2B-only lots would silently vanish from it.
 *
 * @module modules/b2b/wholesale-cart.service
 */

import { redis } from '../../config/redis.js'
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { AbandonedCartsRepository } from '../abandoned-carts/abandoned-carts.repository.js'
import { markCartCleared } from '../abandoned-carts/abandoned-carts.hooks.js'
import { computeRecoveryPriorityScore } from '../abandoned-carts/priority-score.js'
import { b2b } from './b2b.service.js'

const TTL = 60 * 60 * 24 * 7
const ACTIVITY = 'cart-activity-b2b'
const key = (userId) => `cart:b2b:${userId}`
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const abandoned = new AbandonedCartsRepository()

async function read(userId) {
  try {
    const v = JSON.parse((await redis.get(key(userId))) || 'null')
    return v && Array.isArray(v.lines) ? v : null
  } catch { return null }
}

export async function saveWholesaleCart(userId, vendorId, lines, fastify = null) {
  const clean = (lines || [])
    .filter((l) => l && UUID.test(String(l.listingId)) && Number(l.quantity) >= 1)
    .slice(0, 50)
    .map((l) => ({
      listingId: l.listingId,
      quantity: Math.floor(Number(l.quantity)),
      ...(Array.isArray(l.unitNos) && l.unitNos.length ? { unitNos: l.unitNos.slice(0, 500) } : {}),
    }))
  if (!clean.length) {
    await redis.del(key(userId))
    await redis.zrem(ACTIVITY, userId)
    await markCartCleared({ userId, priceMode: 'wholesale', fastify })
    return { lines: 0 }
  }
  await redis.set(key(userId), JSON.stringify({ vendorId, lines: clean }), 'EX', TTL)
  await redis.zadd(ACTIVITY, Date.now(), userId)
  return { lines: clean.length }
}

/** Saved lines with the current listing details; listings that are no longer on sale are left out. */
export async function loadWholesaleCart(userId, vendorId) {
  const cart = await read(userId)
  if (!cart || cart.vendorId !== vendorId) return []
  const out = []
  for (const l of cart.lines) {
    try {
      out.push({ item: await b2b.wholesaleDetail(vendorId, l.listingId), quantity: l.quantity, unitNos: l.unitNos ?? null })
    } catch (e) {
      if (e.statusCode !== 404) throw e
    }
  }
  return out
}

async function snapshot(userId) {
  const cart = await read(userId)
  if (!cart) return null
  const { rows } = await query(
    `SELECT sp.id, sp.shop_id, sp.product_id, sp.wholesale_price, p.name, p.thumbnail_url, p.unit, p.price AS list_price
       FROM shop_products sp JOIN products p ON p.id = sp.product_id
      WHERE sp.id = ANY($1::uuid[]) AND sp.deleted_at IS NULL AND p.deleted_at IS NULL AND sp.sell_b2b = TRUE AND sp.wholesale_price > 0`,
    [cart.lines.map((l) => l.listingId)],
  )
  const byId = new Map(rows.map((r) => [r.id, r]))
  const items = cart.lines.filter((l) => byId.has(l.listingId)).map((l) => {
    const r = byId.get(l.listingId)
    const price = Number(r.wholesale_price)
    return {
      productId: r.product_id, shopId: r.shop_id, name: r.name, thumbnailUrl: r.thumbnail_url, unit: r.unit,
      quantity: l.quantity, effectivePrice: price, price: Number(r.list_price) || price, lineTotal: Math.round(price * l.quantity * 100) / 100,
    }
  })
  if (!items.length) return null
  return { items, subtotal: Math.round(items.reduce((n, i) => n + i.lineTotal, 0) * 100) / 100 }
}

/** What is in the saved B2B cart right now, as {productId, shopId} (for "is this still in their cart" checks). */
export async function liveWholesaleLines(userId) {
  return (await snapshot(userId))?.items ?? []
}

/** Called by the abandoned-cart sweep: turn every idle B2B cart into (or refresh) its OPEN episode. */
export async function sweepWholesaleCarts(cutoffMs, limit, fastify = null) {
  const flat = await redis.zrangebyscore(ACTIVITY, 0, cutoffMs, 'WITHSCORES', 'LIMIT', 0, limit)
  for (let i = 0; i < flat.length; i += 2) {
    const userId = flat[i]
    const at = Number(flat[i + 1])
    try {
      const cart = await snapshot(userId)
      if (cart) {
        const [{ ltv }, recoveryRate] = await Promise.all([abandoned.getCustomerLTV(userId), abandoned.getUserRecoveryRate(userId)])
        const score = computeRecoveryPriorityScore({
          cartValue: cart.subtotal, itemCount: cart.items.length, ltv, minutesSinceAbandonment: (Date.now() - at) / 60000, recoveryRate,
        })
        const { id, isNew } = await abandoned.recordAbandonment(userId, cart, at, score, 'wholesale')
        if (isNew) fastify?.emitAbandonedCartUpdate?.({ userId, abandonedCartId: id, status: 'DETECTED', priceMode: 'wholesale' })
      }
      // A change made while we were working re-adds the user with a newer score; keep that one.
      if (Number(await redis.zscore(ACTIVITY, userId)) === at) await redis.zrem(ACTIVITY, userId)
    } catch (err) {
      logger.error({ userId, err: err.message }, 'B2B abandoned cart: failed to process')
    }
  }
}
