import { describe, expect, it, vi } from 'vitest'

// An in-memory stand-in for the ioredis calls the cart repository makes. Every command yields to the event loop
// first, so parallel requests really do interleave (that is what loses updates without the cart lock).
const { store, zsets, fakeRedis } = vi.hoisted(() => {
const store = new Map()
const zsets = new Map()
const tick = () => new Promise((r) => setImmediate(r))
const fakeRedis = {
  async get(k) { await tick(); return store.has(k) ? store.get(k) : null },
  async set(k, v, ...args) {
    await tick()
    if (args.includes('NX') && store.has(k)) return null
    store.set(k, String(v))
    return 'OK'
  },
  async del(k) { await tick(); store.delete(k); return 1 },
  async incr(k) { await tick(); const n = Number(store.get(k) || 0) + 1; store.set(k, String(n)); return n },
  async expire() { return 1 },
  async zadd(k, score, member) { await tick(); if (!zsets.has(k)) zsets.set(k, new Map()); zsets.get(k).set(member, score); return 1 },
  async zrem(k, member) { await tick(); zsets.get(k)?.delete(member); return 1 },
  async eval(_script, _n, key, token) { await tick(); if (store.get(key) === token) { store.delete(key); return 1 } return 0 },
}
return { store, zsets, fakeRedis }
})
const tick = () => new Promise((r) => setImmediate(r))
vi.mock('../../../src/config/redis.js', () => ({ redis: fakeRedis }))
vi.mock('../../../src/config/database.js', () => ({
  pool: { query: vi.fn() }, query: vi.fn(async () => ({ rows: [] })), getClient: vi.fn(), closePool: vi.fn(),
}))
vi.mock('../../../src/config/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('../../../src/modules/abandoned-carts/abandoned-carts.hooks.js', () => ({
  markCartConverted: vi.fn(async () => {}), markCartCleared: vi.fn(async () => {}),
}))

import { CartRepository } from '../../../src/modules/cart/cart.repository.js'
import { CartService } from '../../../src/modules/cart/cart.service.js'

const SP = {
  shop_product_id: 'sp1', shop_id: 'shop-1', product_id: 'p1', sp_price: 100, sp_sale_price: null, stock_quantity: 1000, max_order_qty: 1000,
  is_available: true, name: 'Phone', slug: 'phone', unit: 'pc', thumbnail_url: null, product_active: true, shop_active: true, shop_name: 'Shop',
  product_price: 100, product_sale_price: null,
}

function build() {
  store.clear(); zsets.clear()
  const repo = new CartRepository()
  repo.findShopProductForUser = vi.fn(async () => { await tick(); return SP })
  repo.findShopProductByIdForUser = vi.fn(async () => SP)
  repo.findShopProductsForProduct = vi.fn(async () => [SP])
  repo.findShopProductsForCart = vi.fn(async (_u, pairs) => { await tick(); return pairs.map(() => SP) })
  const service = new CartService(repo, { allocationService: {}, abandonedCartsRepository: { markRecoveredByUserId: vi.fn(async () => null) } })
  return { repo, service }
}

describe('cart writes are serialised and versioned', () => {
  it('20 parallel PUTs of the same line end consistent, with the version up exactly 20 times', async () => {
    const { repo, service } = build()
    await service.addItem('u1', { productId: 'p1', shopId: 'shop-1', quantity: 1 })
    const v0 = await repo.getVersion('u1', 'retail')

    const qtys = Array.from({ length: 20 }, (_, i) => i + 2)
    const results = await Promise.all(qtys.map((q) => service.updateItem('u1', 'p1', q, 'shop-1')))
    expect(results.every((r) => r.success)).toBe(true)

    const v1 = await repo.getVersion('u1', 'retail')
    expect(v1 - v0).toBe(20)
    // the stored quantity is one of the requested values (a whole write, never a torn mix) and the cart read back agrees with it
    const cart = await service.getCart('u1')
    expect(qtys).toContain(cart.items[0].quantity)
    expect(cart.items).toHaveLength(1)
    expect(cart.cartVersion).toBe(v1)
    // every response was a snapshot of the cart as of its own write: versions are all distinct
    const versions = results.map((r) => r.cart.cartVersion)
    expect(new Set(versions).size).toBe(20)
  })

  it('20 parallel +1 adds lose no update (final quantity 20)', async () => {
    const { repo, service } = build()
    const results = await Promise.all(Array.from({ length: 20 }, () => service.addItem('u1', { productId: 'p1', shopId: 'shop-1', quantity: 1 })))
    expect(results.every((r) => r.success)).toBe(true)
    const cart = await service.getCart('u1')
    expect(cart.items[0].quantity).toBe(20)
    expect(await repo.getVersion('u1', 'retail')).toBe(20)
  })

  it('a clean validateCart does not change the version; removing a line does', async () => {
    const { repo, service } = build()
    await service.addItem('u1', { productId: 'p1', shopId: 'shop-1', quantity: 2 })
    const v = await repo.getVersion('u1', 'retail')
    const res = await service.validateCart('u1')
    expect(res.valid).toBe(true)
    expect(await repo.getVersion('u1', 'retail')).toBe(v)
    await service.removeItem('u1', 'p1', 'shop-1')
    expect(await repo.getVersion('u1', 'retail')).toBe(v + 1)
  })

  it('retail and wholesale carts keep separate versions and locks', async () => {
    const { repo, service } = build()
    await service.addItem('u1', { productId: 'p1', shopId: 'shop-1', quantity: 1 })
    expect(await repo.getVersion('u1', 'wholesale')).toBe(0)
    expect(await repo.getVersion('u1', 'retail')).toBe(1)
  })
})
