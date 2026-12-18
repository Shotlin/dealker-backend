import { beforeEach, describe, expect, it, vi } from 'vitest'

const getClient = vi.fn()
vi.mock('../../../src/config/database.js', () => ({ query: vi.fn(), getClient: (...a) => getClient(...a), pool: { query: vi.fn() }, closePool: vi.fn() }))
vi.mock('../../../src/config/redis.js', () => ({ redis: {} }))
vi.mock('../../../src/config/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }))
vi.mock('../../../src/config/razorpay.js', () => ({
  razorpay: { orders: { create: vi.fn(async () => ({ id: 'order_x' })) } }, getRazorpayKeyId: () => 'key', getRazorpayKeySecret: () => 'secret',
}))
vi.mock('../../../src/modules/abandoned-carts/abandoned-carts.hooks.js', () => ({ markCartConverted: vi.fn(async () => {}) }))

import { query } from '../../../src/config/database.js'
import { razorpay } from '../../../src/config/razorpay.js'
import { b2b } from '../../../src/modules/b2b/b2b.service.js'

const ACTOR = { vendorId: 'v-buyer', userId: 'u1' }
const LISTING = { name: 'iPhone', moq: 1, stock: 10, wholesale_price: 12000, condition: 'NEW', seller: { id: 'v-seller', name: 'Seller' } }

describe('wholesale buy — expectedUnitPrice guard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    query.mockResolvedValue({ rows: [{ status: 'ACTIVE' }] })
    vi.spyOn(b2b, 'wholesaleDetail').mockResolvedValue({ ...LISTING })
  })

  it('refuses with 409 PRICE_CHANGED + the live price when the seller changed it; nothing is created', async () => {
    const e = await b2b.wholesaleBuy('l1', 2, ACTOR, null, { expectedUnitPrice: 11000 }).catch((x) => x)
    expect(e.statusCode).toBe(409)
    expect(e.code).toBe('PRICE_CHANGED')
    expect(e.data).toMatchObject({ unitPrice: 12000, expectedUnitPrice: 11000, quantity: 2, total: 24000 })
    expect(getClient).not.toHaveBeenCalled()
  })

  it('without expectedUnitPrice (old app) it proceeds to create the order', async () => {
    getClient.mockRejectedValue(new Error('reached order creation'))
    const e = await b2b.wholesaleBuy('l1', 2, ACTOR, null).catch((x) => x)
    expect(e.message).toBe('reached order creation')
  })

  it('a matching expected price proceeds', async () => {
    getClient.mockRejectedValue(new Error('reached order creation'))
    const e = await b2b.wholesaleBuy('l1', 2, ACTOR, null, { expectedUnitPrice: 12000 }).catch((x) => x)
    expect(e.message).toBe('reached order creation')
  })
})

describe('razorpayOrder — expectedAmount guard', () => {
  const RID = '11111111-1111-4111-8111-111111111111'
  beforeEach(() => {
    vi.clearAllMocks()
    query.mockResolvedValueOnce({ rows: [{ id: RID, requirement_number: 'B2B-1', buyer_vendor_id: ACTOR.vendorId, due: '24000.00', n: 1 }] })
  })

  it('refuses a different amount with 409 PRICE_CHANGED and never creates the Razorpay order', async () => {
    const e = await b2b.razorpayOrder([RID], ACTOR, { expectedAmount: 12000 }).catch((x) => x)
    expect(e.statusCode).toBe(409)
    expect(e.code).toBe('PRICE_CHANGED')
    expect(e.data).toMatchObject({ amount: 24000, expectedAmount: 12000 })
    expect(razorpay.orders.create).not.toHaveBeenCalled()
  })

  it('charges exactly the confirmed amount when it matches', async () => {
    query.mockResolvedValueOnce({ rows: [] }) // no open razorpay order
    query.mockResolvedValueOnce({ rows: [{ razorpay_order_id: 'order_x' }] })
    const r = await b2b.razorpayOrder([RID], ACTOR, { expectedAmount: 24000 })
    expect(razorpay.orders.create).toHaveBeenCalledWith(expect.objectContaining({ amount: 2400000 }))
    expect(r.amountRupees).toBe(24000)
  })
})
