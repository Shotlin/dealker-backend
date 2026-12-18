/**
 * Live catalogue: when listings, products or shops change in Postgres
 * (any code path, a vendor app, an auction, a DB script), clear the cached
 * product lists and home sections so every account sees the change on its
 * next request instead of up to 10-30 minutes later.
 *
 * Migration 268 adds statement-level triggers that `pg_notify('dealkr_catalog')`.
 * One dedicated connection LISTENs; bursts are coalesced (debounced) so a big
 * import or an order with many lines clears the caches once.
 */
import pg from 'pg'
import { pool } from '../config/database.js'
import { logger } from '../config/logger.js'
import { cacheDeletePattern } from './cache.js'

// Lazy so tests (and a Redis outage) never break the cache clear itself.
async function tellOpenApps() {
  const now = Date.now()
  const wait = BROADCAST_EVERY_MS - (now - lastBroadcastAt)
  if (wait > 0) {
    // Too soon after the last push: send one more when the window ends, so
    // the latest change still reaches open apps.
    if (!trailingTimer) {
      trailingTimer = setTimeout(() => { trailingTimer = null; tellOpenApps() }, wait)
      trailingTimer.unref?.()
    }
    return
  }
  lastBroadcastAt = now
  try {
    const { getSocketEmitter } = await import('../plugins/socket-emitter.js')
    // Customer apps already refetch a tab's sections (with its products) on
    // this event — the home tab is what an open app is showing; other tabs
    // refetch when opened, now that the server cache is clean.
    getSocketEmitter().to('themes:live').emit('section:update', {
      tab_key: 'all', store_key: null, shop_id: null, action: 'catalog', timestamp: now,
    })
  } catch (err) {
    logger.warn({ err: err.message }, 'catalog change broadcast failed')
  }
}

export const CATALOG_CACHE_PATTERNS = [
  'products:*', // lists, featured, detail, marketplace-shops
  'categories:*',
  'bakaloo:sections:*', // home sections (SWR)
  'bakaloo:tab_home:*', // tab home (SWR)
  'bakaloo:product-families:*',
  'bakaloo:shop-products:*',
]

const DEBOUNCE_MS = 1500
const RECONNECT_MS = 5000
const BROADCAST_EVERY_MS = 20000 // at most one live refresh push per 20 s
let lastBroadcastAt = 0
let trailingTimer = null

let client = null
let timer = null
let stopped = false
let reconnectTimer = null

export async function clearCatalogCaches() {
  for (const p of CATALOG_CACHE_PATTERNS) await cacheDeletePattern(p)
}

function schedule(source) {
  if (timer) return
  timer = setTimeout(async () => {
    timer = null
    try {
      await clearCatalogCaches()
      if (source !== 'reconnect') await tellOpenApps()
      logger.debug({ source }, 'catalog caches cleared after DB change')
    } catch (err) {
      logger.warn({ err: err.message }, 'catalog cache clear failed')
    }
  }, DEBOUNCE_MS)
  timer.unref?.()
}

async function connect() {
  if (stopped) return
  try {
    // Same settings as the pool, but a long-lived connection of its own.
    client = new pg.Client(pool.options)
    client.on('notification', (msg) => schedule(msg.payload))
    client.on('error', (err) => {
      logger.warn({ err: err.message }, 'catalog listener connection lost; reconnecting')
      reconnect()
    })
    client.on('end', () => reconnect())
    await client.connect()
    await client.query('LISTEN dealkr_catalog')
    logger.info('catalog change listener ready')
    // Anything that changed while we were disconnected: start clean.
    schedule('reconnect')
  } catch (err) {
    logger.warn({ err: err.message }, 'catalog listener failed to start; retrying')
    reconnect()
  }
}

function reconnect() {
  if (stopped || reconnectTimer) return
  const old = client
  client = null
  if (old) {
    old.removeAllListeners?.()
    old.on?.('error', () => {}) // never crash on a late error from a dead connection
    old.end?.().catch?.(() => {})
  }
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect() }, RECONNECT_MS)
  reconnectTimer.unref?.()
}

export function startCatalogChangeListener() {
  stopped = false
  if (!client) connect()
}

export async function stopCatalogChangeListener() {
  stopped = true
  if (timer) clearTimeout(timer)
  if (reconnectTimer) clearTimeout(reconnectTimer)
  if (trailingTimer) clearTimeout(trailingTimer)
  trailingTimer = null
  reconnectTimer = null
  const c = client
  client = null
  if (c) {
    c.removeAllListeners?.()
    c.on?.('error', () => {})
    await c.end().catch(() => {})
  }
}
