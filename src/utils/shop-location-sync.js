/**
 * One place that reacts to "a shop moved" (or its delivery area changed), so every write path stays in sync:
 *  - drops the Redis copies of the shop (by id) and the active-shops lists,
 *  - drops the marketplace-shop-ids cache and the in-process serviceable-PIN set,
 *  - queues an allocation recompute so customers inside / outside the new radius are re-matched
 *    (their own `allocation:v1:<user>` cache is cleared by the recompute itself).
 * `address_shop_distances` needs nothing: it compares the stored shop lat/lng and recomputes by itself.
 *
 * Invalidation is event-driven for this path (no waiting for TTLs). Best-effort: a Redis/queue outage is
 * logged, never thrown, so the vendor's save still succeeds.
 */
import { cacheDel, cacheDeletePattern } from './cache.js'
import { invalidateServiceablePincodeCache } from './serviceable-pincode-cache.js'
import { allocationQueue } from '../config/bullmq.js'
import { logger } from '../config/logger.js'

export const SHOP_CACHE_PREFIX = 'bakaloo:shops:v1'
const MARKETPLACE_KEY = 'products:marketplace-shops:v1'

/**
 * Queue a recompute for one shop. A finished job with the same id would make BullMQ ignore the add (finished
 * jobs are kept 24 h), so a second location change would never be recomputed — remove a finished one first.
 */
export async function enqueueShopRecompute(shopId, queue = allocationQueue) {
  const jobId = `recompute-by-shop:${shopId}`
  try {
    const existing = await queue.getJob?.(jobId)
    if (existing) {
      const state = await existing.getState()
      if (state === 'completed' || state === 'failed') await existing.remove()
      // waiting/active/delayed: it has not read the new location yet or is mid-run — add a follow-up run below
      else if (state === 'active') {
        await queue.add('recompute-by-shop', { type: 'recompute-by-shop', shopId }, { jobId: `${jobId}:next:${Date.now()}` })
        return
      }
    }
    await queue.add('recompute-by-shop', { type: 'recompute-by-shop', shopId }, { jobId })
  } catch (err) {
    logger.error({ shopId, err: err.message, action: 'allocation_enqueue_failed' }, 'Failed to enqueue allocation recompute')
  }
}

/** Call after a shop's lat/lng (or radius / pincodes) changed. */
export async function onShopLocationChanged(shopIds, { queue } = {}) {
  const ids = [...new Set((Array.isArray(shopIds) ? shopIds : [shopIds]).filter(Boolean))]
  if (!ids.length) return
  try {
    await Promise.all([
      ...ids.map((id) => cacheDel(`${SHOP_CACHE_PREFIX}:${id}`)),
      cacheDeletePattern('bakaloo:shops:active:*'),
      cacheDel(MARKETPLACE_KEY),
    ])
  } catch (err) {
    logger.warn({ err: err.message }, 'shop cache invalidation failed')
  }
  invalidateServiceablePincodeCache()
  // The recompute is background work: never let a slow/down queue hold up the vendor's save for long.
  const cap = new Promise((resolve) => setTimeout(resolve, 2000).unref?.())
  await Promise.race([Promise.all(ids.map((id) => enqueueShopRecompute(id, queue))), cap])
}
