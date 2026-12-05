import { describe, it, expect } from 'vitest'
import { resolveAlertProfile } from '../../src/utils/alert-profiles.js'

const channel = (args) => resolveAlertProfile(args).channelId

describe('live / order / auction alert sounds', () => {
  it('rings the congratulations channel when a vendor item goes live', () => {
    for (const target of ['product', 'campaign', 'auction']) {
      expect(resolveAlertProfile({ app: 'vendor', type: 'VENDOR_LIVE', data: { kind: 'live', target } }))
        .toEqual({ channelId: 'vendor_celebrate', sound: 'celebration_alert' })
    }
  })
  it('rings the order channel for a completed vendor order', () => {
    expect(channel({ app: 'vendor', type: 'VENDOR_ORDER', data: { kind: 'order' } })).toBe('vendor_orders')
  })
  it('rings the customer for placed and delivered only', () => {
    for (const timelineType of ['ORDER_PLACED', 'DELIVERED']) {
      expect(channel({ type: 'ORDER_STATUS', data: { timelineType } })).toBe('customer_orders')
    }
    expect(channel({ type: 'ORDER_STATUS', data: { timelineType: 'PACKED' } })).toBe('dealker_notifications')
  })
  it('rings a new live auction in the app that bids on it', () => {
    const data = { event: 'auction:started' }
    expect(channel({ type: 'AUCTION', data })).toBe('customer_auctions')
    expect(channel({ app: 'vendor', type: 'AUCTION', data })).toBe('vendor_auctions')
  })
})
