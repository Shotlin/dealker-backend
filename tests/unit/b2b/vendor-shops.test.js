import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/config/database.js', () => ({ query: vi.fn() }))
import { query } from '../../../src/config/database.js'
import { vendorShops, vendorShopFollow } from '../../../src/modules/b2b/vendor-shops.service.js'

describe('vendor shop directory', () => {
  beforeEach(() => vi.resetAllMocks())
  it('scopes the directory to other vendors with eligible wholesale stock', async () => {
    query.mockResolvedValue({ rows: [{ id: 'shop' }] })
    expect(await vendorShops('vendor')).toEqual([{ id: 'shop' }])
    expect(query.mock.calls[0][0]).toContain('s.vendor_id <> $1')
    expect(query.mock.calls[0][0]).toContain('sp.sell_b2b = TRUE')
    expect(query.mock.calls[0][1]).toEqual(['vendor', null])
  })
  it('does not follow an ineligible or own shop', async () => {
    query.mockResolvedValue({ rows: [] })
    expect(await vendorShopFollow('vendor', 'shop', true)).toBeNull()
  })
  it('returns following state for an eligible shop and scopes unfollow', async () => {
    query.mockResolvedValue({ rows: [{ shop_id: 'shop' }] })
    expect(await vendorShopFollow('vendor', 'shop', true)).toEqual({ shop_id: 'shop', is_following: true })
    expect(await vendorShopFollow('vendor', 'shop', false)).toEqual({ shop_id: 'shop', is_following: false })
    expect(query.mock.calls[1][1]).toEqual(['vendor', 'shop'])
  })
})
