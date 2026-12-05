// Products an admin adds to a home section must all show, even past its limit.
import { describe, expect, it, vi } from 'vitest'

const databaseMock = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('../../../src/config/database.js', () => databaseMock)
vi.mock('../../../src/config/redis.js', () => ({ redis: { get: vi.fn(), set: vi.fn(), del: vi.fn() } }))
vi.mock('../../../src/config/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../../../src/utils/product-card-fields.js', () => ({ withCardFields: async (rows) => rows }))

import { resolveManifestSection } from '../../../src/modules/themes/public.controller.js'

const ids = Array.from({ length: 15 }, (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`)

describe('resolveManifestSection — hand-picked products', () => {
  it('returns every pick and raises the limit the app trims to', async () => {
    databaseMock.query.mockResolvedValue({ rows: ids.map((id) => ({ id })) })
    const out = await resolveManifestSection(
      { type: 'deal_of_day', config: {}, merch_binding: { product_ids: ids, limit: 8 } },
      null
    )
    expect(out.products).toHaveLength(15)
    expect(out.merch_binding.limit).toBe(15)
  })

  it('leaves the binding alone when the picks fit', async () => {
    databaseMock.query.mockResolvedValue({ rows: ids.slice(0, 3).map((id) => ({ id })) })
    const binding = { product_ids: ids.slice(0, 3), limit: 8 }
    const out = await resolveManifestSection({ type: 'deal_of_day', config: {}, merch_binding: binding }, null)
    expect(out.products).toHaveLength(3)
    expect(out.merch_binding).toBe(binding)
  })
})
