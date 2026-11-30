// The vendor's product video (products.video_url, saved by the listing create/update
// endpoints) must be returned by the public product detail endpoints, or the
// customer app can never show it.
import { describe, expect, it, vi } from 'vitest'

const queryMock = vi.fn(async () => ({ rows: [{ id: 'p1', video_url: 'https://cdn.example/v.mp4' }] }))
vi.mock('../../../src/config/database.js', () => ({
  query: (...args) => queryMock(...args),
  getClient: vi.fn(),
}))
vi.mock('../../../src/utils/cache.js', () => ({
  cacheGet: vi.fn(async () => null),
  cacheSet: vi.fn(async () => {}),
  cacheDeletePattern: vi.fn(async () => {}),
}))

const { ProductsRepository } = await import('../../../src/modules/products/products.repository.js')

describe('product detail SQL', () => {
  it.each([
    ['findById', (r) => r.findById('p1')],
    ['findBySlug', (r) => r.findBySlug('some-slug')],
  ])('%s selects video_url', async (_name, call) => {
    queryMock.mockClear()
    const row = await call(new ProductsRepository())
    const sql = queryMock.mock.calls.map((c) => c[0]).find((q) => /FROM products p/.test(q) && /p\.description/.test(q))
    expect(sql).toMatch(/p\.video_url/)
    expect(row.video_url).toBe('https://cdn.example/v.mp4')
  })
})
