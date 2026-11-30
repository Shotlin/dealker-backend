import { describe, expect, it, vi } from 'vitest'
import { readDeletionBlockers } from '../../../src/modules/auth/account-deletion-blockers.js'

describe('account deletion blockers', () => {
  it('returns no blockers for a zero-balance account with no open obligations', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{
      active_orders: '0', open_returns: '0', wallet_balance: '0.00', open_auctions: '0',
      pending_payouts: '0', open_requests: '0', vendor_activity: '0',
    }] })
    expect(await readDeletionBlockers(query, 'customer', '8990000000', [])).toEqual([])
  })

  it('maps all obligations to the API contract and includes actionable wallet guidance', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{
      active_orders: '2', open_returns: '1', wallet_balance: '34.20', open_auctions: '3',
      pending_payouts: '4', open_requests: '5', vendor_activity: '6',
    }] })
    const blockers = await readDeletionBlockers(query, 'owner', '8990000000', ['vendor'])
    expect(query).toHaveBeenCalledWith(expect.any(String), ['owner', ['vendor'], '8990000000'])
    expect(blockers).toMatchObject([
      { type: 'ACTIVE_ORDERS', count: 2 },
      { type: 'OPEN_RETURNS_OR_DISPUTES', count: 1 },
      { type: 'WALLET_BALANCE', amount: 34.2, message: expect.stringMatching(/use or withdraw/i) },
      { type: 'OPEN_AUCTION_BID_OR_WIN', count: 3 },
      { type: 'PENDING_PAYOUT', count: 4 },
      { type: 'OPEN_SELL_OR_REPAIR', count: 5 },
      { type: 'VENDOR_ACTIVE_LISTINGS_ORDERS', count: 6 },
    ])
    expect(blockers[2]).not.toHaveProperty('count')
  })
})
