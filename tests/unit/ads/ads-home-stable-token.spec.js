import { describe, expect, it, vi } from 'vitest'

// Home sections are re-fetched in the background; the app reloads whenever the body changes.
// A new random ad token per request made the home screen reload every ~2 s (2026-12-19).

vi.mock('../../../src/config/env.js', () => ({ env: { JWT_ACCESS_SECRET: 'x'.repeat(64) } }))
vi.mock('../../../src/config/database.js', () => ({
  query: vi.fn(async (sql) => {
    if (/FROM categories/i.test(sql)) return { rows: [] }
    if (/ad_campaign/i.test(sql)) {
      return { rows: [{ campaign_id: 'c1', vendor_id: 'v1', product_id: 'p1', shop_id: 's1', bid: '5', brand: 'apple', category_id: 'cat', quality: 1 }] }
    }
    return { rows: [] }
  }),
  getClient: vi.fn(),
}))

const shared = await import('../../../src/modules/ads/ads.shared.js')

describe('home ad tokens', () => {
  it('give the same nonce for the same viewer, ad and window, and differ otherwise', () => {
    const a = shared.windowNonce(1, 'c1', 'p1', 'u:1')
    expect(shared.windowNonce(1, 'c1', 'p1', 'u:1')).toBe(a)
    expect(shared.windowNonce(2, 'c1', 'p1', 'u:1')).not.toBe(a)
    expect(shared.windowNonce(1, 'c1', 'p1', 'u:2')).not.toBe(a)
    expect(shared.windowNonce(1, 'c1', 'p1', 'ip:1.2.3.4')).not.toBe(a)
  })

  it('signs to the same token twice in a row', () => {
    const payload = { n: shared.windowNonce(9, 'c1', 'p1', 'ip:1.2.3.4'), c: 'c1', e: 123 }
    expect(shared.signImpression(payload)).toBe(shared.signImpression({ ...payload }))
  })
})
