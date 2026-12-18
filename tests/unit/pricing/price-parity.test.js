import { beforeEach, describe, expect, it, vi } from 'vitest'

// GET /cart/summary and POST /orders must price a cart with the SAME function.
// These tests run the real BillSummaryService + real TotalsEngine + real OrdersService.placeOrder against fakes
// for the database, and require the bill's totalPayable to equal what placeOrder stores/charges, to the paisa.
const mockClient = { query: vi.fn(async () => ({ rows: [] })), release: vi.fn() }
vi.mock('../../../src/config/database.js', () => ({
  pool: { query: vi.fn() },
  query: vi.fn(async () => ({ rows: [] })),
  getClient: vi.fn(async () => mockClient),
  closePool: vi.fn(),
}))
vi.mock('../../../src/config/redis.js', () => ({ redis: {} }))
vi.mock('../../../src/config/bullmq.js', () => ({
  notificationQueue: { add: vi.fn() }, orderQueue: { add: vi.fn() }, smsQueue: { add: vi.fn() },
  themeQueue: { add: vi.fn() }, allocationQueue: { add: vi.fn() }, settlementQueue: { add: vi.fn() },
  payoutQueue: { add: vi.fn() }, stockNotificationsQueue: { add: vi.fn() }, scheduledOrdersQueue: { add: vi.fn() },
  reportPrecomputeQueue: { add: vi.fn() },
}))
vi.mock('../../../src/config/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
vi.mock('../../../src/modules/abandoned-carts/abandoned-carts.hooks.js', () => ({
  markCartConverted: vi.fn(async () => {}), markCartCleared: vi.fn(async () => {}),
}))
vi.mock('../../../src/modules/partial-payment/partial-payment.service.js', () => ({
  resolvePartial: vi.fn(async (_lines, total) => ({
    available: true, payNow: Math.round(total * 30) / 100, payOnDelivery: total - Math.round(total * 30) / 100, items: [], codBlocked: [],
  })),
}))
vi.mock('../../../src/modules/order-exchanges/order-exchanges.service.js', () => ({
  resolveForCart: vi.fn(async () => ({ entries: [], total: 0 })),
  billBlock: vi.fn(() => null),
  createForOrder: vi.fn(async () => {}),
}))

import { OrdersService } from '../../../src/modules/orders/orders.service.js'
import { BillSummaryService } from '../../../src/modules/cart/bill-summary.service.js'
import { TotalsEngine } from '../../../src/modules/cart/totals-engine.service.js'
import { FeeSettingsService } from '../../../src/modules/fee-settings/fee-settings.service.js'

const OFF = {
  delivery_fee_enabled: false, handling_fee_enabled: false, platform_fee_enabled: false, small_cart_fee_enabled: false,
  surge_fee_enabled: false, packaging_fee_enabled: false, quick_delivery_surcharge_enabled: false, gst_enabled: false,
  free_delivery_enabled: false,
}
const base = new FeeSettingsService({})._safeDefault()

const SCENARIOS = {
  'no fees': { cfg: { ...base, ...OFF } },
  'handling + platform (live default)': { cfg: base },
  'GST on': { cfg: { ...base, gst_enabled: true, gst_rate: 18 } },
  'tip': { cfg: base, tip: 40 },
  'small cart': { cfg: { ...base, small_cart_fee_enabled: true, small_cart_threshold: 100000, small_cart_fee: 17.5 } },
  'surge': { cfg: { ...base, surge_fee_enabled: true, surge_fee_value: 11.11 } },
  'quick delivery': { cfg: { ...base, quick_delivery_surcharge_enabled: true, quick_delivery_surcharge_amount: 29 }, quick: true },
  'coupon': { cfg: { ...base, gst_enabled: true, gst_rate: 18 }, coupon: { valid: true, discount: 333.33, freeDelivery: false } },
  'coupon free delivery + GST': { cfg: { ...base, gst_enabled: true, gst_rate: 5 }, coupon: { valid: true, discount: 0, freeDelivery: true } },
  'wallet': { cfg: { ...base, gst_enabled: true, gst_rate: 18 }, wallet: 500.5 },
  'partial payment': { cfg: { ...base, gst_enabled: true, gst_rate: 18 }, partial: true },
  'everything on': {
    cfg: { ...base, gst_enabled: true, gst_rate: 12, surge_fee_enabled: true, surge_fee_value: 3.33, packaging_fee_enabled: true, packaging_fee_value: 4.44,
      small_cart_fee_enabled: true, small_cart_threshold: 100000, small_cart_fee: 9.99, quick_delivery_surcharge_enabled: true, quick_delivery_surcharge_amount: 15 },
    tip: 25, quick: true, coupon: { valid: true, discount: 100.1, freeDelivery: false }, wallet: 200,
  },
}

const LINES_A = [
  { productId: 'p1', shopId: 'shop-1', shopProductId: 'sp1', name: 'iPhone 15', effectivePrice: 12999, price: 12999, quantity: 2, lineTotal: 25998,
    isAvailable: true, stockQuantity: 5, shopName: 'Dmmobileshop' },
  { productId: 'p2', shopId: 'shop-1', shopProductId: 'sp2', name: 'Case', effectivePrice: 199.99, price: 199.99, quantity: 3, lineTotal: 599.97,
    isAvailable: true, stockQuantity: 5, shopName: 'Dmmobileshop' },
  { productId: 'p3', shopId: 'shop-2', shopProductId: 'sp3', name: 'Cable', effectivePrice: 49, price: 49, quantity: 1, lineTotal: 49,
    isAvailable: true, stockQuantity: 5, shopName: 'Other' },
]

function harness({ cfg, tip = 0, coupon = null, wallet = 0, version = 7 }) {
  const lines = LINES_A
  const shopGroups = ['shop-1', 'shop-2'].map((shopId) => {
    const items = lines.filter((l) => l.shopId === shopId)
    return { shopId, shopName: items[0].shopName, items, subtotal: Number(items.reduce((s, l) => s + l.lineTotal, 0).toFixed(2)) }
  })
  const subtotal = Number(lines.reduce((s, l) => s + l.lineTotal, 0).toFixed(2))
  const state = { version }
  const cartData = () => ({ items: lines, subtotal, totalMrp: subtotal, tipAmount: tip, count: 6, shopGroups, cartVersion: state.version })
  const cartService = {
    getCart: vi.fn(async () => cartData()),
    validateCart: vi.fn(async () => ({
      valid: true, items: lines, subtotal, failed: [], warnings: [],
      groupedByShop: new Map(shopGroups.map((g) => [g.shopId, g.items])),
    })),
  }
  const cartRepository = {
    getVersion: vi.fn(async () => state.version),
    clearCart: vi.fn(async () => {}), clearExtras: vi.fn(async () => {}),
  }
  const feeSettingsService = { resolveForShop: vi.fn(async () => ({ config: cfg, source: 'default' })) }
  const paymentSettingsService = {
    getConfig: vi.fn(async () => ({ codEnabled: true, codMinOrderAmount: 0, codMaxOrderAmount: null, razorpayEnabled: true, walletEnabled: true, partialPaymentEnabled: true })),
  }
  const couponResult = coupon ? { couponId: 'c1', cashbackAmount: 0, ...coupon } : null
  const couponsService = { validate: vi.fn(async () => couponResult ?? { valid: true, discount: 0, freeDelivery: false }), recordUsageForOrder: vi.fn() }
  const billSummaryService = new BillSummaryService({
    cartService, cartRepository, feeSettingsService,
    totalsEngine: new TotalsEngine({ feeSettingsService }),
    paymentSettingsService, couponsService,
    cartMilestonesService: { getProgress: vi.fn(async () => ({ unlocked: null, next: null })), getEligibleTiers: vi.fn(async () => []) },
  })

  const created = []
  const repository = {
    findByClientOrderRef: vi.fn(async () => []),
    generateMarketplaceOrderNumber: vi.fn(async () => 'FC-1'),
    createParentCheckoutOrder: vi.fn(async (_c, data) => { created.push(data); return { id: 'o1', order_number: 'FC-1', ...data } }),
    createSellerOrder: vi.fn(async () => ({ id: 's1', seller_order_number: 'FC-1-S1' })),
    createCheckoutOrder: vi.fn(async () => ({ _orderItemIds: [] })),
    nextSellerOrderSuffix: vi.fn(async () => 'S1'),
    logStatusTransition: vi.fn(async () => {}),
    _formatCheckoutOrder: (row) => ({ id: row.id, orderNumber: row.order_number, totalAmount: Number(row.totalPayable), paymentMethod: row.paymentMethod, paymentStatus: row.paymentStatus }),
  }
  const service = new OrdersService(repository, null, {
    billSummaryService, cartService, cartRepository,
    paymentSettingsService,
    addressesRepository: { findByIdAndUser: vi.fn(async () => ({ id: 'a1', label: 'Home' })) },
    shopProductsRepository: { applyStockChange: vi.fn(async () => {}) },
    couponsService,
    walletRepository: {
      getOrCreate: vi.fn(async () => ({ id: 'w1', balance: wallet })),
      getForUpdate: vi.fn(async () => ({ id: 'w1', balance: wallet })),
      debit: vi.fn(async () => ({})),
    },
  })
  return { service, billSummaryService, created, state, cartRepository }
}

const payloadFor = (s, extra = {}) => ({
  addressId: 'a1',
  paymentMethod: s.partial ? 'PARTIAL' : 'COD',
  quickDeliverySelected: !!s.quick,
  useWallet: !!s.wallet,
  couponCode: s.coupon ? 'SAVE' : undefined,
  ...extra,
})

describe('price parity — GET /cart/summary totalPayable === what placeOrder charges', () => {
  beforeEach(() => { mockClient.query.mockClear() })

  for (const [name, s] of Object.entries(SCENARIOS)) {
    it(`${name}: bill total equals stored order total (+ wallet slice), to the paisa`, async () => {
      const h = harness(s)
      const bill = await h.billSummaryService.getBillSummary('u1', 'a1', {
        quickDeliverySelected: !!s.quick, priceMode: 'retail', couponCode: s.coupon ? 'SAVE' : null,
      })
      expect(bill.totalPayable).toBeGreaterThan(0)
      await h.service.placeOrder('u1', payloadFor(s, { expectedTotal: bill.totalPayable, cartVersion: bill.cartVersion }))
      const order = h.created[0]
      const wallet = order.walletAmount || 0
      // charged now + wallet slice === the bill total the customer saw
      expect(Math.round((order.totalPayable + wallet) * 100)).toBe(Math.round(bill.totalPayable * 100))
      // the parts stored on the order add up too (nothing is charged that isn't itemised)
      const parts = order.subtotal - order.discountAmount + order.deliveryFee + order.platformFee + order.handlingFee + order.taxAmount + order.tipAmount
      expect(Math.round(parts * 100)).toBe(Math.round(bill.totalPayable * 100))
      if (s.partial) expect(order.advanceAmount).toBeCloseTo(Math.round(order.totalPayable * 30) / 100, 2)
    })
  }
})

describe('placeOrder price guard — 409 PRICE_CHANGED creates nothing', () => {
  it('stale cartVersion → 409 with the fresh bill, no order created', async () => {
    const h = harness({ cfg: base })
    const err = await h.service.placeOrder('u1', payloadFor({}, { cartVersion: 3, expectedTotal: 1 })).catch((e) => e)
    expect(err.statusCode).toBe(409)
    expect(err.code).toBe('PRICE_CHANGED')
    expect(err.data.bill.totalPayable).toBeGreaterThan(0)
    expect(err.data.cartVersion).toBe(7)
    expect(h.created).toHaveLength(0)
  })

  it('right version but wrong expectedTotal → 409, no order', async () => {
    const h = harness({ cfg: base })
    const err = await h.service.placeOrder('u1', payloadFor({}, { cartVersion: 7, expectedTotal: 26008 })).catch((e) => e)
    expect(err.code).toBe('PRICE_CHANGED')
    expect(err.data.reason).toBe('TOTAL_CHANGED')
    expect(err.data.expectedTotal).toBe(26008)
    expect(err.data.newTotal).not.toBe(26008)
    expect(h.created).toHaveLength(0)
  })

  it('off by one paisa is refused', async () => {
    const h = harness({ cfg: base })
    const bill = await h.billSummaryService.getBillSummary('u1', 'a1', {})
    const err = await h.service.placeOrder('u1', payloadFor({}, { expectedTotal: bill.totalPayable + 0.01 })).catch((e) => e)
    expect(err.code).toBe('PRICE_CHANGED')
    expect(h.created).toHaveLength(0)
  })

  it('the cart changing while the order is being priced is refused', async () => {
    const h = harness({ cfg: base })
    // version moves between the first read (before validateCart) and the pricing read
    let calls = 0
    h.cartRepository.getVersion.mockImplementation(async () => (calls++ === 0 ? 7 : 8))
    h.state.version = 8
    const err = await h.service.placeOrder('u1', payloadFor({})).catch((e) => e)
    expect(err.code).toBe('PRICE_CHANGED')
    expect(h.created).toHaveLength(0)
  })

  it('old apps that send neither field still order (fields are optional)', async () => {
    const h = harness({ cfg: base })
    await h.service.placeOrder('u1', payloadFor({}))
    expect(h.created).toHaveLength(1)
  })

  it('matching version + total places the order', async () => {
    const h = harness({ cfg: base, tip: 10 })
    const bill = await h.billSummaryService.getBillSummary('u1', 'a1', {})
    await h.service.placeOrder('u1', payloadFor({}, { cartVersion: bill.cartVersion, expectedTotal: bill.totalPayable }))
    expect(h.created).toHaveLength(1)
  })

  it('wallet: the remainder the Pay button showed must match, else 409 and nothing is created', async () => {
    const h = harness({ cfg: base, wallet: 500 })
    const bill = await h.billSummaryService.getBillSummary('u1', 'a1', {})
    const remainder = Math.round((bill.totalPayable - 500) * 100) / 100
    const bad = await h.service.placeOrder('u1', payloadFor({ wallet: 500 }, { expectedTotal: bill.totalPayable, expectedPayable: bill.totalPayable })).catch((e) => e)
    expect(bad.code).toBe('PRICE_CHANGED')
    expect(bad.data.reason).toBe('PAYABLE_CHANGED')
    expect(h.created).toHaveLength(0)
    await h.service.placeOrder('u1', payloadFor({ wallet: 500 }, { expectedTotal: bill.totalPayable, expectedPayable: remainder }))
    expect(h.created[0].totalPayable).toBe(remainder)
  })

  it('partial: the advance the screen showed must match the server advance', async () => {
    const h = harness({ cfg: base })
    const bill = await h.billSummaryService.getBillSummary('u1', 'a1', {})
    const advance = Math.round(bill.totalPayable * 30) / 100
    const bad = await h.service.placeOrder('u1', payloadFor({ partial: true }, { expectedAdvance: advance + 1 })).catch((e) => e)
    expect(bad.data.reason).toBe('ADVANCE_CHANGED')
    expect(h.created).toHaveLength(0)
    await h.service.placeOrder('u1', payloadFor({ partial: true }, { expectedAdvance: advance }))
    expect(h.created[0].advanceAmount).toBe(advance)
  })
})
