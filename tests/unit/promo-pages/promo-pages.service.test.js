import { describe, it, expect, vi } from 'vitest'

vi.mock('../../../src/config/database.js', () => ({ query: vi.fn() }))

const { query } = await import('../../../src/config/database.js')
const { PromoPagesService, cleanBlocks, cleanSlug } = await import('../../../src/modules/promo-pages/promo-pages.service.js')

describe('promo pages', () => {
  it('keeps block options it does not know about', () => {
    const blocks = [{ type: 'grid', id: 'g', somethingNew: 1 }]
    expect(cleanBlocks(blocks)).toEqual(blocks)
  })

  it('rejects unknown types, repeated ids and bad addresses', () => {
    expect(() => cleanBlocks([{ type: 'video', id: 'a' }])).toThrow('unknown type')
    expect(() => cleanBlocks([{ type: 'text', id: 'a' }, { type: 'text', id: 'a' }])).toThrow('share the id')
    expect(() => cleanSlug('Vivo Week')).toThrow()
    expect(cleanSlug('vivo-week')).toBe('vivo-week')
  })

  it('marks a page that was never published or was taken down as not live', async () => {
    query.mockResolvedValueOnce({ rows: [{ slug: 'x', published: null }] })
    await expect(new PromoPagesService().publicPage('x')).rejects.toMatchObject({ statusCode: 404, code: 'PROMO_NOT_LIVE' })
  })
})
