import { beforeEach, describe, expect, it, vi } from 'vitest'

// In-memory stand-ins: no database is touched.
const state = { refreshes: 0, maxSetting: 3, status: 'PENDING', assigned: null }
const row = () => ({ id: 'r1', user_id: 'u1', kind: 'SELL', code: 'S1', status: state.status, stage: 'LISTED', assigned_vendor_id: state.assigned,
  offer_refreshes: state.refreshes, offers_close_at: new Date(Date.now() + 60000) })

vi.mock('../../../src/config/database.js', () => ({
  query: vi.fn(async (sql) => ({ rows: /FROM sell_requests/.test(sql) ? [row()] : [] })),
}))
vi.mock('../../../src/utils/encryption.js', () => ({ decryptSecret: vi.fn(), encryptSecret: vi.fn() }))
vi.mock('../../../src/config/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('../../../src/modules/sell-requests/sell-requests.notify.js', () => ({ notifySellEvent: vi.fn() }))
vi.mock('../../../src/modules/sell-requests/sell-razorpay.service.js', () => ({ sendPayout: vi.fn(), settleVendorRefunds: vi.fn() }))
vi.mock('../../../src/modules/sell-requests/sell-pickup-booking.service.js', () => ({ autoBookPickup: vi.fn() }))
vi.mock('../../../src/modules/sell-requests/sell-requests.service.js', () => {
  class SellError extends Error { constructor(code, message, status) { super(message); this.code = code; this.status = status } }
  const client = { query: vi.fn(async (sql) => { if (/offer_refreshes = offer_refreshes \+ 1/.test(sql)) state.refreshes += 1; return { rows: [] } }) }
  return {
    SellError,
    addEvent: vi.fn(),
    getSettings: vi.fn(async () => ({ max_offer_refreshes: state.maxSetting, offer_window_minutes: 60 })),
    lock: vi.fn(async () => row()),
    tx: (fn) => fn(client),
  }
})

const { refreshOffers } = await import('../../../src/modules/sell-requests/sell-journey.service.js')

describe('refreshOffers (unlimited)', () => {
  beforeEach(() => { Object.assign(state, { refreshes: 0, maxSetting: 3, status: 'PENDING', assigned: null }) })

  it('succeeds on every one of 5 refreshes, past the old cap of 3, and reports unlimited (null)', async () => {
    for (let i = 1; i <= 5; i++) {
      const out = await refreshOffers('u1', 'r1')
      expect(out.refreshesLeft).toBeNull()
      expect(state.refreshes).toBe(i)
    }
  })

  it('ignores a low max_offer_refreshes setting, even 0', async () => {
    state.maxSetting = 0
    await expect(refreshOffers('u1', 'r1')).resolves.toMatchObject({ refreshesLeft: null })
  })

  it('still refuses once an offer is accepted', async () => {
    state.assigned = 'v1'
    await expect(refreshOffers('u1', 'r1')).rejects.toMatchObject({ code: 'INVALID_STATE' })
  })

  it("still refuses another customer's request", async () => {
    await expect(refreshOffers('other', 'r1')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })
})
