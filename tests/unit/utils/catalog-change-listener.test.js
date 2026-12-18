// Opt-in real-DB test: CATALOG_LISTENER_PG="host=... port=..." against any Postgres
// with migration 268 applied (or the stub tables below).
import { afterAll, describe, expect, it, vi } from 'vitest'
import pg from 'pg'

const cfg = process.env.CATALOG_LISTENER_PG ? JSON.parse(process.env.CATALOG_LISTENER_PG) : null
const deleted = []
vi.mock('../../../src/config/database.js', () => ({ pool: { options: cfg || {} } }))
vi.mock('../../../src/config/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() } }))
const emitted = []
vi.mock('../../../src/plugins/socket-emitter.js', () => ({ getSocketEmitter: () => ({ to: (room) => ({ emit: (ev, data) => emitted.push({ room, ev, data }) }) }) }))
vi.mock('../../../src/utils/cache.js', () => ({ cacheDeletePattern: vi.fn(async (p) => { deleted.push(p) }) }))

const { startCatalogChangeListener, stopCatalogChangeListener, CATALOG_CACHE_PATTERNS } = await import('../../../src/utils/catalog-change-listener.js')

describe.skipIf(!cfg)('catalog change listener', () => {
  afterAll(() => stopCatalogChangeListener())

  it('clears product + home caches once per burst of listing changes', async () => {
    startCatalogChangeListener()
    await new Promise((r) => setTimeout(r, 2500)) // connect + initial clean clear
    deleted.length = 0
    const w = new pg.Client(cfg); await w.connect()
    for (let i = 0; i < 5; i++) await w.query('UPDATE shop_products SET updated_at = NOW()')
    await w.end()
    await new Promise((r) => setTimeout(r, 2200))
    expect(deleted).toEqual(CATALOG_CACHE_PATTERNS) // one clear, not five
    // open apps are told to refetch the home tab, once
    expect(emitted).toEqual([expect.objectContaining({ room: 'themes:live', ev: 'section:update', data: expect.objectContaining({ tab_key: 'all' }) })])
  }, 10000)
})
