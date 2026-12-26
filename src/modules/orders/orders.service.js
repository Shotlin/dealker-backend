/**
 * Orders Service — 17-State Machine Engine & Fulfilment Workflow
 * Source of truth: Blueprint §06.7, Phase 8
 *
 * @module modules/orders/orders.service
 */

import { planCancelRefund, processCancelRefunds } from './order-refund.js'
import { hasPaidOnline } from '../../utils/payment-state.js'
import { orderDelivered } from '../../utils/live-alerts.js'
import { resolvePartial } from '../partial-payment/partial-payment.service.js'
import crypto from 'node:crypto'
import { logger } from '../../config/logger.js'
import { publishOrderStatus } from './order-events.js'
import { pingVendors } from '../../utils/vendor-live.js'
import { getClient } from '../../config/database.js'
import { CartRepository } from '../cart/cart.repository.js'
import { CartService } from '../cart/cart.service.js'
import { BillSummaryService } from '../cart/bill-summary.service.js'
import { markCartConverted } from '../abandoned-carts/abandoned-carts.hooks.js'
import { AddressesRepository } from '../addresses/addresses.repository.js'
import { ShopProductsRepository } from '../shop-products/shop-products.repository.js'
import { CouponsRepository } from '../coupons/coupons.repository.js'
import { CouponsService } from '../coupons/coupons.service.js'
import { WalletRepository } from '../wallet/wallet.repository.js'
import * as orderExchanges from '../order-exchanges/order-exchanges.service.js'

const ALLOWED_TRANSITIONS = {
  CART_CREATED: ['ORDER_PLACED', 'CANCELLED'],
  ORDER_PLACED: ['PAYMENT_PENDING', 'CANCELLED', 'PAYMENT_FAILED'],
  PAYMENT_PENDING: ['PAYMENT_CONFIRMED', 'PAYMENT_FAILED', 'CANCELLED'],
  PAYMENT_CONFIRMED: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['ALLOCATING_STOCK', 'CANCELLED'],
  ALLOCATING_STOCK: ['STOCK_RESERVED', 'CANCELLED'],
  STOCK_RESERVED: ['PICKING', 'CANCELLED'],
  PICKING: ['PACKING', 'CANCELLED'],
  PACKING: ['READY_FOR_DISPATCH', 'CANCELLED'],
  READY_FOR_DISPATCH: ['DISPATCHED', 'CANCELLED'],
  DISPATCHED: ['OUT_FOR_DELIVERY', 'CANCELLED'],
  OUT_FOR_DELIVERY: ['DELIVERED', 'CANCELLED'],
  DELIVERED: ['COMPLETED', 'RETURN_REQUESTED'],
  COMPLETED: [],
  CANCELLED: [],
  PAYMENT_FAILED: ['PAYMENT_PENDING', 'CANCELLED'],
  RETURN_REQUESTED: ['RETURNED', 'COMPLETED'],
  RETURNED: [],
}

export class OrdersService {
  /**
   * @param {import('./orders.repository.js').OrdersRepository} repository
   * @param {import('../cart-quote/cart-quote.repository.js').CartQuoteRepository} quoteRepository
   */
  constructor(repository, quoteRepository, deps = {}) {
    this.repository = repository
    this.quoteRepository = quoteRepository
    this.fastify = deps?.fastify || null
    this.storeStatusService = deps?.storeStatusService || null
    this.deliveryCalendarService = deps?.deliveryCalendarService || null
    this.paymentSettingsService = deps?.paymentSettingsService || deps?.configService || null
    this.billSummaryService = deps?.billSummaryService || null
    this._pricingService = null
    this.cartRepo = deps?.cartRepository || new CartRepository()
    this.cartService = deps?.cartService || new CartService(this.cartRepo)
    this.addressRepo = deps?.addressesRepository || new AddressesRepository()
    this.shopProductsRepo = deps?.shopProductsRepository || new ShopProductsRepository()
    this.couponsRepo = deps?.couponsRepository || new CouponsRepository()
    this.couponsService = deps?.couponsService || new CouponsService(this.couponsRepo)
    this.walletRepo = deps?.walletRepository || new WalletRepository()
  }

  /**
   * Checkout endpoint used by the mobile app.  This intentionally bridges
   * the current Redis, store-aware cart to the Phase-8 orders tables; the
   * previous handler only accepted a legacy checkout quote and therefore
   * rejected every real mobile order before any checkout logic ran.
   */
  async placeOrder(customerId, rawPayload) {
    // PARTIAL = advance paid online now + remainder collected as COD. It rides
    // the ONLINE flow (Razorpay charges the advance only); the order keeps
    // payment_plan = 'PARTIAL' so admin/delivery see Paid vs Remaining.
    const isPartial = rawPayload.paymentMethod === 'PARTIAL'
    const payload = isPartial ? { ...rawPayload, paymentMethod: 'ONLINE' } : rawPayload
    const priceMode = payload.priceMode === 'wholesale' ? 'wholesale' : 'retail'

    // Idempotency: a retried request for the same checkout attempt (a
    // double-tap that slipped past the client's own isPlacingOrder guard,
    // or a network retry of a response that never arrived) returns the
    // order(s) already created instead of placing a duplicate order or
    // debiting the wallet twice.
    if (payload.clientOrderRef) {
      const existing = await this.repository.findByClientOrderRef(customerId, payload.clientOrderRef)
      if (existing.length > 0) {
        logger.info({ customerId, clientOrderRef: payload.clientOrderRef }, 'placeOrder: idempotent replay, returning existing order(s)')
        return { order: existing[0], orders: existing }
      }
    }

    // Optional (older app builds don't send them): the cart version + total the customer last saw.
    const expectedCartVersion = payload.cartVersion != null ? Number(payload.cartVersion) : null
    const expectedTotal = payload.expectedTotal != null ? Number(payload.expectedTotal) : null
    const versionBefore = typeof this.cartRepo.getVersion === 'function'
      ? await this.cartRepo.getVersion(customerId, priceMode)
      : null
    if (expectedCartVersion != null && versionBefore != null && expectedCartVersion !== versionBefore) {
      throw await this._priceChanged(customerId, payload, priceMode, { reason: 'CART_CHANGED', expectedTotal })
    }

    const validation = await this.cartService.validateCart(customerId, priceMode)
    if (!validation.valid) {
      const err = new Error(validation.warnings?.[0] || 'Your cart cannot be checked out')
      err.statusCode = 400
      err.code = validation.failed?.[0]?.code || 'CART_INVALID'
      throw err
    }

    const address = await this.addressRepo.findByIdAndUser(payload.addressId, customerId)
    if (!address) {
      const err = new Error('Delivery address not found')
      err.statusCode = 404
      err.code = 'ADDRESS_NOT_FOUND'
      throw err
    }

    if (isPartial) {
      const cfg = this.paymentSettingsService?.getConfig ? await this.paymentSettingsService.getConfig() : {}
      if (cfg.codEnabled === false) {
        const err = new Error('Partial payment needs COD for the remaining amount, and COD is disabled')
        err.statusCode = 400
        err.code = 'PARTIAL_UNAVAILABLE'
        throw err
      }
      if (cfg.partialPaymentEnabled === false) {
        const err = new Error('Partial payment is disabled')
        err.statusCode = 400
        err.code = 'PARTIAL_DISABLED'
        throw err
      }
    }
    const methodCheck = await this._checkPaymentMethodAllowed(customerId, payload.addressId, payload.paymentMethod)
    if (methodCheck) {
      const err = new Error(methodCheck.message)
      err.statusCode = 400
      err.code = methodCheck.code
      throw err
    }

    const groups = [...validation.groupedByShop.entries()]

    // ── Coupon — validated once against the whole cart via the exact same
    // CouponsService.validate() the mobile app's own "Apply Coupon" sheet
    // already calls (same function, same inputs), so the discount charged
    // here can never disagree with what was already shown/applied.
    // Previously `couponCode` was only ever stored on the order — never
    // actually validated or subtracted from the total.
    let couponResult = null
    const allCartItems = groups.flatMap(([, items]) => items)

    // A vendor can switch Cash on Delivery off per product: COD and partial payment (balance in cash) are refused for it.
    if (rawPayload.paymentMethod === 'COD' || isPartial) {
      const chk = await resolvePartial(allCartItems.map((l) => ({ shopProductId: l.shopProductId, name: l.name, total: Number(l.lineTotal), quantity: Number(l.quantity) })), Number.MAX_SAFE_INTEGER)
      if (chk.codBlocked.length) {
        const err = new Error(`Cash on Delivery is not available for ${chk.codBlocked[0]}`)
        err.statusCode = 400
        err.code = 'COD_NOT_OFFERED'
        throw err
      }
    }
    const combinedSubtotal = Number(
      allCartItems.reduce((sum, item) => sum + Number(item.lineTotal), 0).toFixed(2)
    )
    if (payload.couponCode) {
      couponResult = await this.couponsService.validate(
        customerId, payload.couponCode, combinedSubtotal, allCartItems
      )
      if (!couponResult.valid) {
        const err = new Error(couponResult.message || 'This coupon could not be applied.')
        err.statusCode = 400
        err.code = couponResult.code || 'COUPON_INVALID'
        throw err
      }
    }
    const couponDiscount = couponResult?.discount || 0
    const couponFreeDelivery = couponResult?.freeDelivery || false

    // ── Wallet — read the real balance once. The actual debit below
    // re-checks it atomically inside the transaction via the same
    // `WHERE balance >= $1` guard WalletRepository.debit() always uses, so
    // a balance that changes between this read and the debit can only ever
    // make the debit fail safely, never overdraw.
    let walletBalance = 0
    if (payload.useWallet) {
      const wallet = await this.walletRepo.getOrCreate(customerId)
      walletBalance = Number(wallet?.balance || 0)
    }

    // ── Price the whole cart with the SAME function the cart bill uses (fees, GST, tip, coupon, exchange).
    const bill = await this._pricing().getBillSummary(customerId, payload.addressId, {
      quickDeliverySelected: !!payload.quickDeliverySelected,
      priceMode,
      couponResult,
    })
    const pricing = bill.pricing || {}
    const cartMoved =
      (versionBefore != null && Number(bill.cartVersion) !== versionBefore) ||
      Math.abs(Number(bill.itemTotal?.discounted ?? NaN) - combinedSubtotal) > 0.001
    if (cartMoved) {
      throw await this._priceChanged(customerId, payload, priceMode, { reason: 'CART_CHANGED', couponResult, expectedTotal })
    }
    const billTotal = Number(bill.totalPayable)
    if (expectedTotal != null && Math.abs(billTotal - expectedTotal) > 0.001) {
      throw await this._priceChanged(customerId, payload, priceMode, { reason: 'TOTAL_CHANGED', couponResult, expectedTotal })
    }

    const feeByShop = new Map((pricing.perShop || []).map((f) => [f.shopId, f]))
    const groupCharges = groups.map(([shopId, cartItems]) => {
      const items = cartItems.map((line) => ({
        productId: line.productId,
        shopProductId: line.shopProductId,
        name: line.name,
        price: Number(line.effectivePrice),
        quantity: Number(line.quantity),
        unit: line.unit || null,
        total: Number(line.lineTotal),
        thumbnailUrl: line.thumbnailUrl || null,
        pricingMode: priceMode,
        brand: line.brand || null,
        // Captured at checkout time, not re-derived later — a "was ₹X /
        // Y% off" shown on a past order must reflect the discount that was
        // actually true when the customer bought it, not today's price
        // (which may have since changed). `originalPrice` is only ever set
        // when the item genuinely had one (a real sale_price < list price
        // at the moment of purchase) — never invented.
        originalPrice: line.originalPrice != null ? Number(line.originalPrice) : null,
        discountPercent: line.discountPercent ? Number(line.discountPercent) : 0,
      }))
      const subtotal = Number(items.reduce((sum, item) => sum + item.total, 0).toFixed(2))
      const f = feeByShop.get(shopId) || {}
      const deliveryFee = Number(f.deliveryFee || 0)
      const platformFee = Number(f.platformFee || 0)
      // handling + small-cart + surge + packaging
      const otherFees = Number((Number(f.handlingFee || 0) + Number(f.smallCartFee || 0) + Number(f.surgeFee || 0) + Number(f.packagingFee || 0)).toFixed(2))
      return { shopId, items, subtotal, deliveryFee, platformFee, otherFees }
    })

    const discountShares = this._splitProportional(couponDiscount, groupCharges.map((g) => g.subtotal))
    groupCharges.forEach((g, i) => {
      g.discount = discountShares[i]
      g.payableBeforeWallet = Number((g.subtotal - g.discount + g.deliveryFee + g.platformFee + g.otherFees).toFixed(2))
    })

    // Order-level charges (quick-delivery surcharge, GST, tip) live on the parent order only.
    const combinedPayableBeforeWallet = Number(pricing.preExchangeTotal)

    // ── Exchange (trade-in) credit — the bill already deducted it (same resolver); here we only need the entries
    // to freeze against the order. Platform-funded: vendor price/commission/payout untouched.
    const exchangeResolved = await orderExchanges.resolveForCart(customerId, allCartItems, { priceMode, addressId: payload.addressId })
    const exchangeCredit = Number(pricing.exchangeCredit || 0)
    if (Math.abs(Math.min(exchangeResolved.total, Math.max(0, combinedPayableBeforeWallet)) - exchangeCredit) > 0.001) {
      throw await this._priceChanged(customerId, payload, priceMode, { reason: 'EXCHANGE_CHANGED', couponResult, expectedTotal })
    }
    const exchangeByProduct = new Map(exchangeResolved.entries.map((e) => [e.productId, e]))
    groupCharges.forEach((g) => {
      g.exchangeCredit = Number(g.items.reduce((sum, it) => sum + (exchangeByProduct.get(it.productId)?.credit || 0), 0).toFixed(2))
    })

    // ── Loyalty points — requested by the customer, clamped by the
    // backend to the admin-configured cap (spec §41). Applied at PARENT
    // level; per-seller ledger effects are reconciled in settlements.
    let pointsRedeemed = 0
    let loyaltyRedeemedAmount = 0
    let loyaltyMaxPoints = 0
    const requestedPoints = Math.floor(Number(payload.loyaltyPointsToRedeem || 0))
    if (requestedPoints > 0) {
      const { LoyaltyService } = await import('../loyalty/loyalty.service.js')
      const loyalty = this.loyaltyService || new LoyaltyService()
      const eligibleSubtotal = Math.max(0, combinedSubtotal - couponDiscount - exchangeCredit)
      const { maxPoints, pointValue } = await loyalty.computeMaxRedeemable(customerId, eligibleSubtotal)
      loyaltyMaxPoints = maxPoints
      pointsRedeemed = Math.min(requestedPoints, maxPoints)
      loyaltyRedeemedAmount = Number((pointsRedeemed * pointValue).toFixed(2))
    }

    // Wallet + loyalty are PARENT-level tenders now: one customer order,
    // one payment. Seller orders only carry their commercial slice
    // (item subtotal, seller-funded discount share, commission).
    const payableAfterLoyalty = Number((combinedPayableBeforeWallet - exchangeCredit - loyaltyRedeemedAmount).toFixed(2))
    // walletApplied = min(availableWalletBalance, currentPayableAmount) —
    // never more than the customer actually has, never more than the bill.
    const walletApplied = payload.useWallet ? Math.min(walletBalance, Math.max(0, payableAfterLoyalty)) : 0
    const walletShares = this._splitProportional(walletApplied, groupCharges.map((g) => g.payableBeforeWallet))
    groupCharges.forEach((g, i) => {
      g.walletAmount = walletShares[i]
    })
    const combinedPayable = Number(
      (payableAfterLoyalty - walletApplied).toFixed(2)
    )

    // Partial payment: validate the advance against the final payable.
    let paymentPlan = payload.paymentMethod === 'COD' ? 'COD' : 'FULL_ONLINE'
    let advanceAmount = 0
    if (isPartial) {
      const cfg = this.paymentSettingsService?.getConfig ? await this.paymentSettingsService.getConfig() : {}
      // The server computes the advance from each product's own rule; the client amount is ignored.
      const partial = await resolvePartial(
        groupCharges.flatMap((g) => g.items).map((i) => ({ shopProductId: i.shopProductId, name: i.name, total: i.total, quantity: i.quantity })),
        combinedPayable
      )
      if (!partial.available) {
        const err = new Error('Partial payment is not available for these items')
        err.statusCode = 400
        err.code = 'PARTIAL_ADVANCE_INVALID'
        throw err
      }
      advanceAmount = partial.payNow
      paymentPlan = 'PARTIAL'
    }

    // Final guard on what is actually collected now: the remainder after wallet + points (full payment / COD), or the
    // advance (partial). Both are optional — the app sends them only when it knows the exact number its Pay button showed.
    const expectedPayable = payload.expectedPayable != null ? Number(payload.expectedPayable) : null
    const expectedAdvance = payload.expectedAdvance != null ? Number(payload.expectedAdvance) : null
    if (!isPartial && expectedPayable != null && Math.abs(expectedPayable - combinedPayable) > 0.001) {
      throw await this._priceChanged(customerId, payload, priceMode, { reason: 'PAYABLE_CHANGED', couponResult, expectedTotal: expectedPayable })
    }
    if (isPartial && expectedAdvance != null && Math.abs(expectedAdvance - advanceAmount) > 0.001) {
      throw await this._priceChanged(customerId, payload, priceMode, { reason: 'ADVANCE_CHANGED', couponResult, expectedTotal: expectedAdvance })
    }

    const client = await getClient()
    const created = []
    const sellerOrders = []
    const sellerOrderByProduct = new Map()
    try {
      await client.query('BEGIN')

      // Wallet fully covering the bill is the same "nothing left to
      // collect" outcome whether the customer picked COD or ONLINE.
      const walletCoversInFull = combinedPayable <= 0 && walletApplied > 0
      const debitNow = payload.paymentMethod === 'COD' || walletCoversInFull

      // ── 1. PARENT customer order (shop_id NULL, is_marketplace TRUE) ──
      const orderNumber = await this.repository.generateMarketplaceOrderNumber(client)
      const parentRow = await this.repository.createParentCheckoutOrder(client, {
        orderNumber,
        customerId,
        status: 'ORDER_PLACED',
        items: groupCharges.flatMap((g) => g.items),
        subtotal: combinedSubtotal,
        discountAmount: couponDiscount,
        couponDiscountAmount: couponDiscount,
        couponAbsorber: couponResult?.absorber || (couponResult?.valid ? 'PLATFORM' : null),
        loyaltyRedeemedAmount,
        pointsRedeemed,
        deliveryFee: Number(groupCharges.reduce((s, g) => s + g.deliveryFee, 0).toFixed(2)),
        platformFee: Number(groupCharges.reduce((s, g) => s + g.platformFee, 0).toFixed(2)),
        // handling + small-cart + surge + packaging + quick-delivery: stored so the parts always add up to the total
        handlingFee: Number((groupCharges.reduce((s, g) => s + g.otherFees, 0) + Number(pricing.quickDeliverySurcharge || 0)).toFixed(2)),
        taxAmount: Number(pricing.gst || 0),
        tipAmount: Number(pricing.tip || 0),
        totalPayable: combinedPayable,
        paymentMethod: payload.paymentMethod,
        paymentStatus: walletCoversInFull ? 'PAID' : 'PENDING',
        couponCode: payload.couponCode,
        deliveryAddress: address,
        deliveryNotes: payload.deliveryNotes,
        estimatedDelivery: payload.deliveryMode === 'SCHEDULED'
          ? payload.scheduledDeliveryAt || null
          : null,
        walletAmount: walletApplied,
        walletDebited: debitNow,
        clientOrderRef: payload.clientOrderRef || null,
        paymentPlan,
        advanceAmount,
        // COD / partial: the wallet slice is the only thing paid so far.
        amountPaid: walletApplied,
        amountDue: combinedPayable,
      })

      if (exchangeCredit > 0) {
        await client.query('UPDATE orders SET exchange_discount_amount = $2 WHERE id = $1', [parentRow.id, exchangeCredit])
        parentRow.exchange_discount_amount = exchangeCredit
      }

      // ── 2. Loyalty redemption ledger (idempotent per parent order) ────
      if (pointsRedeemed > 0) {
        const { LoyaltyService } = await import('../loyalty/loyalty.service.js')
        const loyalty = this.loyaltyService || new LoyaltyService()
        await loyalty.redeemForOrder(
          client, customerId, parentRow.id, pointsRedeemed,
          Math.max(0, combinedSubtotal - couponDiscount - exchangeCredit)
        )
      }

      // ── 3. Wallet debit — ONCE at parent level ────────────────────────
      if (walletApplied > 0 && debitNow) {
        const wallet = await this.walletRepo.getForUpdate(client, customerId)
        if (!wallet || Number(wallet.balance) < walletApplied) {
          const err = new Error('Your wallet balance changed just now — please try again.')
          err.statusCode = 409
          err.code = 'WALLET_BALANCE_CHANGED'
          throw err
        }
        await this.walletRepo.debit(
          client, wallet.id, walletApplied,
          `Payment for order ${orderNumber}`, parentRow.id, { orderId: parentRow.id }
        )
      }

      // ── 4. Seller orders + items + stock (one per vendor/shop group) ──
      for (const group of groupCharges) {
        const { rows: shopRows } = await client.query(
          `SELECT vendor_id, commission_rate FROM shops WHERE id = $1`,
          [group.shopId]
        )
        const shop = shopRows[0] || {}
        const suffix = await this.repository.nextSellerOrderSuffix(client, parentRow.id)
        const { CommissionService } = await import('../commission/commission.service.js')
        const fees = await (this.commissionService || new CommissionService()).forCheckoutGroup(client, {
          vendorId: shop.vendor_id || null,
          shopCommissionRate: shop.commission_rate,
          items: group.items,
          discount: group.discount,
          shippingCharge: group.deliveryFee,
        })
        const commissionRate = fees.effectiveRate
        const commissionAmount = fees.commission
        // A Dealkr-funded (PLATFORM) coupon is paid by Dealkr, not the seller: the share is added back to the seller as
        // platform_discount (ledger PLATFORM_DISCOUNT). A SHOP coupon stays the seller's own discount.
        const platformAbsorbed = couponDiscount > 0 && (couponResult?.absorber || 'PLATFORM') === 'PLATFORM'
        const platformDiscount = platformAbsorbed ? Number(group.discount || 0) : 0
        const payableToSeller = Math.max(0, Number((fees.sellingPrice - fees.commission - fees.platformCharge - fees.tax + platformDiscount).toFixed(2)))

        const sellerOrder = await this.repository.createSellerOrder(client, {
          orderId: parentRow.id,
          sellerOrderNumber: `${orderNumber}-${suffix}`,
          vendorId: shop.vendor_id || null,
          shopId: group.shopId,
          status: 'ORDER_PLACED',
          itemSubtotal: group.subtotal,
          sellerDiscount: group.discount,
          platformDiscount,
          commissionRate,
          commissionAmount,
          platformCharge: fees.platformCharge,
          feeTaxAmount: fees.tax,
          feeBreakdown: { sellingPrice: fees.sellingPrice, lines: fees.lines },
          channel: 'B2C',
          shippingCharge: group.deliveryFee,
          payableToSeller,
          estimatedDelivery: payload.deliveryMode === 'SCHEDULED'
            ? payload.scheduledDeliveryAt || null
            : null,
        })
        sellerOrders.push(sellerOrder)
        for (const it of group.items) sellerOrderByProduct.set(it.productId, { id: sellerOrder.id, vendorId: shop.vendor_id || null })

        const row = await this.repository.createCheckoutOrder(client, {
          // Marketplace mode: snapshot items against the parent order +
          // this seller order; no legacy single-shop orders row is created.
          itemsOnly: true,
          parentOrderId: parentRow.id,
          orderNumber: parentRow.order_number,
          customerId,
          shopId: group.shopId,
          status: 'ORDER_PLACED',
          items: group.items,
          subtotal: group.subtotal,
          discountAmount: group.discount,
          deliveryFee: group.deliveryFee,
          platformFee: group.platformFee,
          totalPayable: group.totalPayable ?? group.subtotal,
          paymentMethod: payload.paymentMethod,
          paymentStatus: walletCoversInFull ? 'PAID' : 'PENDING',
          couponCode: payload.couponCode,
          deliveryAddress: address,
          walletAmount: group.walletAmount,
          walletDebited: false,
          sellerOrderId: sellerOrder.id,
          itemsOnly: true,
        })

        const orderItemIds = row._orderItemIds || []
        for (let i = 0; i < group.items.length; i++) {
          const item = group.items[i]
          await this.shopProductsRepo.applyStockChange(client, {
            shopProductId: item.shopProductId,
            delta: -item.quantity,
            type: 'ORDER_DEDUCTION',
            source: 'ORDER',
            orderId: parentRow.id,
            reason: `Order ${orderNumber}`,
          })
        }
        await this.repository.logStatusTransition(
          parentRow.id, null, 'ORDER_PLACED', customerId, `Seller order ${sellerOrder.seller_order_number} created`, client
        )
      }

      // ── 5. Freeze the exchange(s) against this order → creates the pickup-with-delivery task ──
      if (exchangeResolved.entries.length) {
        const priceOf = new Map(allCartItems.map((l) => [l.productId, Number(l.effectivePrice)]))
        await orderExchanges.createForOrder(client, {
          orderId: parentRow.id, orderNumber, customerId, sellerOrderByProduct,
          entries: exchangeResolved.entries.map((e) => ({ ...e, unitPrice: priceOf.get(e.productId) ?? 0 })),
        })
      }

      await client.query('COMMIT')
      created.push(this.repository._formatCheckoutOrder(parentRow))
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }

    // COD is confirmed (and, same as before, paid-in-full-by-wallet orders
    // of either method) clears the cart immediately. A genuinely
    // outstanding ONLINE balance keeps the cart until Razorpay verification
    // succeeds, so a cancelled payment is retryable.
    const walletCoveredInFull = created[0]?.paymentStatus === 'PAID'
    if (payload.paymentMethod === 'COD' || walletCoveredInFull) {
      await this.cartRepo.clearCart(customerId, priceMode)
      await this.cartRepo.clearExtras(customerId, priceMode)
      await markCartConverted({ userId: customerId, orderId: created[0].id, priceMode, fastify: this.fastify })

      if (payload.couponCode && couponResult?.valid) {
        try {
          await this.couponsService.recordUsageForOrder(created[0].id)
        } catch (err) {
          logger.warn({ err: err.message, orderId: created[0].id }, 'Coupon usage recording failed at placement (non-critical)')
        }
      }
    }

    // Referral attribution hook: the referred customer's first order placed.
    try {
      const { ReferralsService } = await import('../referrals/referrals.service.js')
      const referrals = this.referralsService || new ReferralsService()
      await referrals.markOrderPlaced(created[0].id, customerId, combinedSubtotal)
    } catch (err) {
      logger.warn({ err: err.message }, 'Referral order hook failed (non-critical)')
    }

    // Real-time dashboard alert for genuinely confirmed orders only.
    if (created[0].paymentMethod === 'COD' || created[0].paymentStatus === 'PAID') {
      try {
        this.fastify?.emitDashboardNewOrder?.({
          id: created[0].id,
          order_number: created[0].orderNumber,
          total: created[0].totalAmount,
          payment_method: created[0].paymentMethod,
          shop_id: null,
          created_at: created[0].createdAt,
        })
      } catch (err) {
        logger.warn({ err: err.message }, 'Dashboard new-order socket emit failed (non-critical)')
      }
    }

    // The customer's "order placed" ring (online payments get theirs once the payment is verified).
    if (created[0].paymentMethod === 'COD' || created[0].paymentStatus === 'PAID') {
      try {
        const { NotificationsService } = await import('../notifications/notifications.service.js')
        const { NotificationsRepository } = await import('../notifications/notifications.repository.js')
        const { buildCustomerOrderEventNotification } = await import('../notifications/customer-order-event.helper.js')
        await new NotificationsService(new NotificationsRepository(), this.fastify).sendNotification(
          customerId,
          buildCustomerOrderEventNotification({
            orderId: created[0].id, orderNumber: created[0].orderNumber, timelineType: 'ORDER_PLACED', status: 'ORDER_PLACED',
          })
        )
      } catch (err) {
        logger.warn({ err: err.message, orderId: created[0].id }, 'Order-placed notification failed (non-critical)')
      }
    }

    // Tell the vendors' apps right away (live refresh; push only once the order is genuinely confirmed).
    {
      const confirmed = created[0].paymentMethod === 'COD' || created[0].paymentStatus === 'PAID'
      pingVendors(sellerOrders.map((so) => so.vendor_id), {
        kind: 'order',
        title: confirmed ? 'New order received' : undefined,
        body: confirmed ? `Order ${created[0].orderNumber} is waiting for you — accept it to start packing.` : undefined,
        data: { orderId: created[0].id },
        push: confirmed,
      })
    }

    logger.info({ customerId, orderId: created[0]?.id, sellerOrders: sellerOrders.length }, 'Marketplace checkout completed')
    return { order: created[0], orders: created, sellerOrders, loyaltyMaxPoints }
  }

  /** Splits `amount` across `weights`' proportional shares in paise, summing back to exactly `amount` (largest-remainder method). */
  /**
   * The ONE pricing source: the same BillSummaryService GET /cart/summary uses.
   * (Falls back to a service built from this order service's own cart deps.)
   */
  _pricing() {
    if (this.billSummaryService) return this.billSummaryService
    if (!this._pricingService) {
      this._pricingService = new BillSummaryService({
        cartService: this.cartService,
        cartRepository: this.cartRepo,
        paymentSettingsService: this.paymentSettingsService || undefined,
        couponsService: this.couponsService,
      })
    }
    return this._pricingService
  }

  /**
   * 409 PRICE_CHANGED — the customer confirmed one price, the server would charge another (or the cart changed).
   * Nothing has been created yet. The response carries the fresh bill so the app can show it and ask again.
   */
  async _priceChanged(customerId, payload, priceMode, { reason, couponResult = null, expectedTotal = null }) {
    let bill = null
    try {
      bill = await this._pricing().getBillSummary(customerId, payload.addressId, {
        quickDeliverySelected: !!payload.quickDeliverySelected,
        priceMode,
        couponResult,
        couponCode: couponResult ? null : (payload.couponCode || null),
      })
    } catch (err) {
      logger.warn({ err: err.message, customerId }, 'placeOrder: could not build fresh bill for PRICE_CHANGED')
    }
    const err = new Error('The price changed since you last looked. Please review the new total and confirm again.')
    err.statusCode = 409
    err.code = 'PRICE_CHANGED'
    err.data = {
      reason,
      expectedTotal: expectedTotal ?? null,
      newTotal: bill ? Number(bill.totalPayable) : null,
      cartVersion: bill ? Number(bill.cartVersion) : null,
      bill,
    }
    logger.warn({ customerId, reason, expectedTotal, newTotal: err.data.newTotal }, 'placeOrder refused: PRICE_CHANGED')
    return err
  }

  _splitProportional(amount, weights) {
    const total = weights.reduce((sum, w) => sum + w, 0)
    if (amount <= 0 || total <= 0) {
      return weights.map(() => 0)
    }
    const totalCents = Math.round(amount * 100)
    const idealCents = weights.map((w) => (w / total) * totalCents)
    const flooredCents = idealCents.map((c) => Math.floor(c))
    const remainders = idealCents.map((c, i) => c - flooredCents[i])
    const distributed = flooredCents.reduce((sum, c) => sum + c, 0)
    const residue = totalCents - distributed
    const order = remainders.map((r, i) => ({ r, i })).sort((a, b) => b.r - a.r)
    for (let k = 0; k < residue; k++) {
      flooredCents[order[k % order.length].i] += 1
    }
    return flooredCents.map((c) => Number((c / 100).toFixed(2)))
  }

  /** Most recent order still in progress — powers the mobile "track your order" banner. */
  async getActiveOrder(customerId) {
    const order = await this.repository.getActiveOrder(customerId)
    return this._withDeliveryOtp(order)
  }

  /**
   * Attaches the proof-of-delivery OTP to an order object handed to its
   * OWNER while the rider is on the way, so the customer app can show it
   * (the rider's app never receives it). Best-effort: a lookup failure
   * just means no OTP is shown, never a failed order fetch.
   */
  async _withDeliveryOtp(order) {
    if (!order || !this.repository.getActiveDeliveryOtp) return order
    const status = `${order.status || ''}`.toUpperCase()
    if (!['OUT_FOR_DELIVERY', 'PICKED_UP', 'IN_TRANSIT'].includes(status)) return order
    try {
      const otp = await this.repository.getActiveDeliveryOtp(order.id)
      return otp ? { ...order, deliveryOtp: otp } : order
    } catch {
      return order
    }
  }

  /**
   * Customer-initiated cancel — used by the mobile app when its own
   * Razorpay checkout fails or is dismissed by the user before payment
   * ever completed. Refuses to touch an order the backend already has
   * marked PAID (a captured payment must never be silently orphaned) —
   * the mobile app's cancel/reorder helpers already know to treat that
   * exact `{paymentConfirmed:true}` shape as "actually succeeded, go to
   * the success screen" instead of a failure (see
   * checkout_provider.dart#_tryCancelOrder).
   */
  async cancelOrder(customerId, orderId, reason) {
    const order = await this.repository.findByIdAndUser(orderId, customerId)
    if (!order) {
      const err = new Error('Order not found')
      err.statusCode = 404
      err.code = 'ORDER_NOT_FOUND'
      throw err
    }

    // An advance is real money too: marking such an order FAILED would lose track of it.
    if (hasPaidOnline(order.paymentStatus)) {
      return { alreadyCancelled: false, paymentConfirmed: true, order }
    }

    if (['OUT_FOR_DELIVERY', 'SHIPPED', 'DELIVERED', 'COMPLETED'].includes(order.status)) {
      const err = new Error('This order has already been dispatched and can no longer be cancelled')
      err.statusCode = 409
      err.code = 'ORDER_NOT_CANCELLABLE'
      throw err
    }

    if (order.status === 'CANCELLED') {
      // Idempotent — a duplicate cancel call (double tap, retry) is a
      // harmless no-op rather than an error.
      return { alreadyCancelled: true, paymentConfirmed: false, order }
    }

    const client = await getClient()
    try {
      await client.query('BEGIN')
      // An auction order: lock the auction FIRST (same order as auction checkout), and keep the unit reserved for it.
      if (order.auctionId) {
        const { rows: [auc] } = await client.query(`SELECT id, status FROM auctions WHERE id = $1 FOR UPDATE`, [order.auctionId])
        if (auc && auc.status === 'AWAITING_PAYMENT') {
          // the payment did not complete: free the link now so the winner sees Pay again straight away
          await client.query(`UPDATE auctions SET order_id = NULL, updated_at = NOW() WHERE id = $1 AND order_id = $2`, [auc.id, orderId])
          await client.query(
            `INSERT INTO auction_events (auction_id, event_type, actor_id, actor_role, payload) VALUES ($1,'CHECKOUT_PAYMENT_FAILED',$2,'CUSTOMER',$3)`,
            [auc.id, customerId, JSON.stringify({ order_id: orderId, reason: reason || null })])
        }
      }
      await client.query(
        `UPDATE orders SET status = 'CANCELLED', payment_status = 'FAILED', updated_at = NOW() WHERE id = $1`,
        [orderId]
      )
      // The vendors' slices must follow the parent, otherwise they keep seeing (and could ship) a dead order.
      await client.query(
        `UPDATE seller_orders
            SET status = 'CANCELLED', fulfilment_status = 'CANCELLED', cancelled_at = NOW(),
                cancellation_reason = COALESCE($2, cancellation_reason), updated_at = NOW()
          WHERE order_id = $1 AND status NOT IN ('CANCELLED', 'DELIVERED', 'CLOSED', 'RETURNED')`,
        [orderId, reason || 'Cancelled by customer']
      )
      await orderExchanges.release(client, { orderId })
      // The auction took this unit off sale when it was scheduled; the cancelled order must not put it back on sale.
      if (!order.auctionId) {
        const items = await this.repository.getOrderItems(orderId)
        await this.shopProductsRepo.restoreStockForCancelledOrder(client, {
          orderId,
          items,
          source: 'API',
          actor: { userId: customerId },
        })
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    } finally {
      client.release()
    }

    await this.repository.logStatusTransition(orderId, order.status, 'CANCELLED', customerId, reason || 'Cancelled by customer')
    logger.info({ customerId, orderId, reason }, 'Order cancelled by customer')

    const updated = await this.repository.findByIdAndUser(orderId, customerId)
    // Dashboards (HQ + the order's shop) learn about a customer-side cancel
    // instantly instead of on their next refresh.
    publishOrderStatus({
      id: orderId,
      order_number: order.order_number ?? order.orderNumber,
      customer_id: customerId,
      shop_id: order.shop_id ?? order.shopId,
    }, 'CANCELLED', { message: 'Order cancelled by customer', io: this.fastify?.io })
    return { alreadyCancelled: false, paymentConfirmed: false, order: updated }
  }

  /**
   * Re-adds every item from a past order back into the customer's live
   * cart. Two call patterns hit this same endpoint: the explicit "Reorder"
   * / "Buy Again" button (orders_screen.dart, order_detail_screen.dart —
   * via `ReorderUseCase`, which reads `itemCount`/`warnings` from the
   * response and navigates to the cart) and a best-effort follow-up after
   * a failed/cancelled online payment (checkout_provider.dart
   * #_tryCancelOrder, payment_provider.dart#_cancelPendingOrder) meant to
   * restore the customer's cart contents so a failed payment doesn't also
   * cost them their selection.
   *
   * Previously this was a hard no-op — `return { orderId, status }` — with
   * a comment rationalizing it as deliberate ("stock restoration already
   * happens inside cancelOrder, so this is a safe no-op rather than a
   * second restock"). That reasoning only ever covered why it shouldn't
   * touch stock; it never actually added anything to the cart either, so
   * both the "Buy Again" button and the post-cancel cart-restore did
   * nothing at all — a tap on "Buy Again" always showed the mobile
   * client's canned "Items added to cart" success toast while the cart
   * stayed exactly as it was. Stock is untouched here on purpose — adding
   * to the cart doesn't decrement it (only `placeOrder` does); that part
   * of the reasoning was correct even though the conclusion it was
   * attached to (return nothing) wasn't.
   *
   * `order.items` is the JSONB snapshot already written onto the order row
   * at checkout (`createCheckoutOrder`, `data.items`), so no join is
   * needed. Each item is added independently through the same
   * `CartService.addItem` a live `/cart/items` call uses — a product that's
   * gone out of stock or been deleted since is reported as a per-item
   * warning instead of failing the whole reorder. Price mode defaults to
   * 'retail': the order row doesn't persist which mode it was placed
   * under.
   */
  async reorder(customerId, orderId) {
    const order = await this.repository.findByIdAndUser(orderId, customerId)
    if (!order) {
      const err = new Error('Order not found')
      err.statusCode = 404
      err.code = 'ORDER_NOT_FOUND'
      throw err
    }

    // An auction win is paid for from the auction page at the auction amount due — re-adding the product to the cart would
    // sell it at its normal shop price.
    if (order.auctionId) {
      const err = new Error('This order was won in an auction. Pay for it from the auction page.')
      err.statusCode = 409
      err.code = 'AUCTION_ORDER_NO_REORDER'
      err.auction_id = order.auctionId
      throw err
    }

    const items = Array.isArray(order.items) ? order.items : []
    const warnings = []
    let itemCount = 0

    for (const item of items) {
      const productId = item?.productId
      const quantity = Number(item?.quantity) || 1
      if (!productId) continue

      const result = await this.cartService.addItem(customerId, {
        productId,
        quantity,
        priceMode: 'retail',
      })
      if (result?.success === false) {
        warnings.push(`${item?.name || 'An item'}: ${result.message || 'could not be added'}`)
      } else {
        itemCount += 1
      }
    }

    return { orderId, status: order.status, itemCount, warnings }
  }

  async _checkStoreOpenForAsap() {
    if (!this.storeStatusService) return null
    const res = await this.storeStatusService.isOpen()
    if (res && res.isOpen === false) {
      return { success: false, code: 'STORE_CLOSED_ASAP_UNAVAILABLE', message: 'Store is closed for ASAP orders' }
    }
    return null
  }

  async _resolveMaxScheduledAhead(now = new Date()) {
    if (this.deliveryCalendarService) {
      const maxDate = await this.deliveryCalendarService.getMaxGeneratedDate()
      if (maxDate) return new Date(maxDate)
    }
    const ref = new Date(now)
    return new Date(ref.getTime() + 7 * 24 * 60 * 60 * 1000)
  }

  async _checkPaymentMethodAllowed(userId, addressId, paymentMethod) {
    if (!this.paymentSettingsService) return null
    const config = this.paymentSettingsService.getConfig
      ? await this.paymentSettingsService.getConfig()
      : (this.paymentSettingsService.get ? await this.paymentSettingsService.get() : {})

    if (paymentMethod === 'COD') {
      if (config.codEnabled === false) {
        return { success: false, code: 'COD_DISABLED', message: 'COD is disabled' }
      }
      if (this.billSummaryService) {
        const summary = await this.billSummaryService.getBillSummary(userId, addressId)
        const totalPayable = summary?.totalPayable ?? summary?.total_payable
        const minAmount = config.codMinOrderAmount ?? config.minCodBill
        const maxAmount = config.codMaxOrderAmount ?? config.maxCodBill
        if (minAmount !== undefined && totalPayable < minAmount) {
          return { success: false, code: 'COD_BELOW_MIN', message: `Bill total is below minimum ${minAmount} for COD` }
        }
        if (maxAmount !== undefined && totalPayable > maxAmount) {
          return { success: false, code: 'COD_ABOVE_MAX', message: `Bill total exceeds maximum ${maxAmount} for COD` }
        }
      }
    } else if (paymentMethod === 'ONLINE' || paymentMethod === 'RAZORPAY') {
      if (config.razorpayEnabled === false) {
        return { success: false, code: 'RAZORPAY_DISABLED', message: 'Online payments disabled' }
      }
    } else if (paymentMethod === 'WALLET') {
      if (config.walletEnabled === false) {
        return { success: false, code: 'WALLET_DISABLED', message: 'Wallet payments disabled' }
      }
    }
    return null
  }

  validateStateTransition(currentStatus, nextStatus) {
    const allowed = ALLOWED_TRANSITIONS[currentStatus] || []
    if (!allowed.includes(nextStatus)) {
      const err = new Error(`Invalid order transition from ${currentStatus} to ${nextStatus}`)
      err.statusCode = 400
      err.code = 'INVALID_ORDER_TRANSITION'
      throw err
    }
  }

  async createOrderFromQuote(customerId, payload) {
    const { quote_number, warehouse_id = null } = payload
    const quote = await this.quoteRepository.findQuoteByNumber(quote_number)

    if (!quote) {
      const err = new Error('Checkout quote not found')
      err.statusCode = 404
      err.code = 'QUOTE_NOT_FOUND'
      throw err
    }

    if (quote.customer_id !== customerId) {
      const err = new Error('Forbidden — quote does not belong to your account')
      err.statusCode = 403
      err.code = 'CROSS_CUSTOMER_ACCESS_DENIED'
      throw err
    }

    if (new Date(quote.expires_at) <= new Date()) {
      const err = new Error('Checkout quote has expired. Please generate a new quote.')
      err.statusCode = 400
      err.code = 'QUOTE_EXPIRED'
      throw err
    }

    const orderNumber = `ORD-${String(Date.now()).slice(-8)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`
    const order = await this.repository.createOrder({
      order_number: orderNumber,
      quote_id: quote.id,
      customer_id: customerId,
      warehouse_id,
      status: 'ORDER_PLACED',
      subtotal: quote.subtotal,
      discount_amount: quote.discount_amount,
      loyalty_redeemed_amount: quote.loyalty_redeemed_amount,
      tax_amount: quote.tax_amount,
      total_payable: quote.total_payable,
    })

    // Copy items preserving snapshot
    const cartSnapshot = typeof quote.cart_snapshot === 'string' ? JSON.parse(quote.cart_snapshot) : quote.cart_snapshot
    const items = []
    for (const itemData of cartSnapshot.items || []) {
      const item = await this.repository.addOrderItem(order.id, {
        product_id: itemData.product_id,
        product_name: itemData.name,
        quantity: itemData.quantity,
        unit_price: itemData.unit_price,
        subtotal: itemData.subtotal,
        product_snapshot: itemData,
      })
      items.push(item)
    }

    await this.repository.logStatusTransition(order.id, null, 'ORDER_PLACED', customerId, 'Order created from checkout quote')
    await this.repository.logAudit(order.id, customerId, 'CREATE_ORDER', { quote_number, orderNumber })

    logger.info({ orderId: order.id, orderNumber, customerId }, 'Order created from quote')
    return { ...order, items }
  }

  async transitionOrderStatus(orderId, actorId, nextStatus, notes = null) {
    const order = await this.repository.findOrderById(orderId)
    if (!order) {
      const err = new Error('Order not found')
      err.statusCode = 404
      err.code = 'ORDER_NOT_FOUND'
      throw err
    }

    if (order.status === 'COMPLETED' || order.status === 'CANCELLED') {
      const err = new Error(`Order is ${order.status} and cannot be modified`)
      err.statusCode = 400
      err.code = 'ORDER_IMMUTABLE_LOCKED'
      throw err
    }

    this.validateStateTransition(order.status, nextStatus)

    const updatedOrder = await this.repository.updateOrderStatus(orderId, nextStatus)
    await this.repository.logStatusTransition(orderId, order.status, nextStatus, actorId, notes)
    if (nextStatus === 'CANCELLED') {
      // Prepaid money goes back to the customer automatically.
      const rc = await getClient()
      try {
        await rc.query('BEGIN')
        await planCancelRefund(rc, { orderId, wholeOrder: true, reason: notes || 'Order cancelled' })
        await rc.query('COMMIT')
      } catch (e) { await rc.query('ROLLBACK').catch(() => {}); logger.error({ err: e.message, orderId }, 'Could not plan the refund for a cancelled order') } finally { rc.release() }
      await processCancelRefunds(orderId)
    }
    await this.repository.logAudit(orderId, actorId, 'TRANSITION_STATUS', { from: order.status, to: nextStatus, notes })

    // Auto-create fulfilment tasks when entering PICKING or PACKING
    if (nextStatus === 'PICKING') {
      await this.repository.createFulfilmentTask(orderId, 'PICKING', null, 'Auto-created picking task')
    } else if (nextStatus === 'PACKING') {
      await this.repository.createFulfilmentTask(orderId, 'PACKING', null, 'Auto-created packing task')
    }

    await this._runMarketplaceSideEffects(orderId, nextStatus, order, actorId)

    logger.info({ orderId, fromStatus: order.status, nextStatus }, 'Order status transitioned')
    return updatedOrder
  }

  /**
   * Marketplace lifecycle hooks — loyalty, referrals, settlements. Every
   * hook is idempotent (ledger idempotency keys) and best-effort: a hook
   * failure is logged and never fails the transition itself.
   */
  async _runMarketplaceSideEffects(orderId, nextStatus, order, actorId) {
    if (['DELIVERED', 'COMPLETED'].includes(nextStatus)) await orderDelivered({ orderId })
    const customerId = order.customer_id || order.customerId
    const delivered = ['DELIVERED', 'COMPLETED'].includes(nextStatus)
    const undone = ['CANCELLED', 'RETURNED', 'REFUNDED'].includes(nextStatus)
    if (!delivered && !undone) return

    const { LoyaltyService } = await import('../loyalty/loyalty.service.js')
    const { ReferralsService } = await import('../referrals/referrals.service.js')
    const loyalty = this.loyaltyService || new LoyaltyService()
    const referrals = this.referralsService || new ReferralsService()
    const eligibleSubtotal = Math.max(0, Number(order.subtotal || 0) - Number(order.discount_amount || order.discountAmount || 0))

    try {
      if (delivered) {
        // COD / partial: the remainder is collected at the door.
        const { query: q } = await import('../../config/database.js')
        await q(
          `UPDATE orders
              SET amount_paid = amount_paid + amount_due, amount_due = 0, payment_status = 'PAID'
            WHERE id = $1 AND amount_due > 0 AND (payment_method = 'COD' OR payment_plan = 'PARTIAL')`,
          [orderId]
        )
        await loyalty.earnPendingForOrder(orderId, customerId, eligibleSubtotal)
        await referrals.checkQualification(orderId, customerId, 'ORDER_DELIVERED', Number(order.total_payable || order.totalAmount || 0))
        // Post settlement ledger entries for each seller order of the parent.
        if (order.is_marketplace) {
          const { VendorSettlementsService } = await import('../vendor-settlements/vendor-settlements.service.js')
          const settlements = this.settlementsService || new VendorSettlementsService()
          const { query } = await import('../../config/database.js')
          const { rows: sellerOrders } = await query('SELECT id, vendor_id FROM seller_orders WHERE order_id = $1 ORDER BY created_at', [orderId])
          for (const so of sellerOrders) {
            // Platform-store slices have no vendor to settle with; one failing slice must not skip the others.
            if (!so.vendor_id) continue
            try {
              await settlements.postSellerOrderEntries(so.id)
              // Credit the vendor wallet at once when there is no return window (otherwise the hourly sweep does it later).
              const { releaseParcelIfReady } = await import('../vendor-wallet/vendor-money.js')
              await releaseParcelIfReady(so.id)
            } catch (err) {
              logger.warn({ err: err.message, sellerOrderId: so.id }, 'vendor settlement posting failed (non-critical)')
            }
          }
          // Bill the customer for each vendor's slice. Billing never blocks a delivery: if it cannot be issued
          // (seller profile incomplete, tax mismatch…) the order stays delivered and staff can issue it later
          // from the dashboard — issuing is idempotent per seller order.
          const { issueForSellerOrder } = await import('../sales-invoices/sales-invoices.service.js')
          for (const so of sellerOrders) {
            try {
              await issueForSellerOrder(so.id, { kind: 'SYSTEM', userId: actorId || null })
            } catch (err) {
              logger.warn({ err: err.message, code: err.code, sellerOrderId: so.id }, 'automatic seller-order invoice could not be issued')
            }
          }
        }
      }
      if (undone) {
        await loyalty.reverseForOrder(orderId)
        await referrals.reverseForOrder(orderId)
      }
    } catch (err) {
      logger.warn({ err: err.message, orderId, nextStatus }, 'Marketplace side effects failed (non-critical)')
    }
  }

  async createFulfilmentTask(orderId, actorId, payload) {
    const order = await this.repository.findOrderById(orderId)
    if (!order) {
      const err = new Error('Order not found')
      err.statusCode = 404
      err.code = 'ORDER_NOT_FOUND'
      throw err
    }

    const task = await this.repository.createFulfilmentTask(
      orderId,
      payload.task_type,
      payload.assigned_to || null,
      payload.notes || null
    )

    await this.repository.logAudit(orderId, actorId, 'CREATE_FULFILMENT_TASK', { taskId: task.id, task_type: payload.task_type })
    return task
  }

  async updateFulfilmentTaskStatus(taskId, actorId, status, notes = null) {
    const task = await this.repository.updateFulfilmentTaskStatus(taskId, status, notes)
    if (!task) {
      const err = new Error('Fulfilment task not found')
      err.statusCode = 404
      err.code = 'TASK_NOT_FOUND'
      throw err
    }

    await this.repository.logAudit(task.order_id, actorId, 'UPDATE_FULFILMENT_TASK', { taskId, status, notes })
    return task
  }

  /**
   * `viewer` (`{ userId, roles, shopId, isStaff }`) scopes who may read the
   * order: its owner, HQ/admin staff, or staff of the order's own shop.
   * Anyone else gets a plain 404 (no existence leak). Internal callers that
   * omit `viewer` are trusted and unscoped.
   */
  async getOrderById(orderId, viewer = null) {
    const order = await this.repository.findOrderById(orderId)
    if (!order) {
      const err = new Error('Order not found')
      err.statusCode = 404
      err.code = 'ORDER_NOT_FOUND'
      throw err
    }
    if (!viewer) return order

    const isOwner = order.customer_id && order.customer_id === viewer.userId
    const isPlatformStaff = Boolean(viewer.isPlatformStaff)
    const isShopStaff = Boolean(viewer.shopId) && order.shop_id === viewer.shopId
    if (!isOwner && !isPlatformStaff && !isShopStaff) {
      const err = new Error('Order not found')
      err.statusCode = 404
      err.code = 'ORDER_NOT_FOUND'
      throw err
    }
    const withExchange = await this._withExchanges(order, isOwner ? 'customer' : 'admin')
    return isOwner ? this._withDeliveryOtp(withExchange) : withExchange
  }

  /** Adds the trade-in block (device snapshot, photos, pickup steps) — a customer only ever sees their own order's. */
  async _withExchanges(order, audience) {
    if (!order || !(Number(order.exchange_discount_amount) > 0)) return order
    const exchanges = await orderExchanges.forOrder(order.id, audience)
    return { ...order, exchangeDiscount: Number(order.exchange_discount_amount), exchanges }
  }

  async listOrders(params = {}) {
    const orders = await this.repository.listOrders(params.customerId, params.warehouseId, params.status)
    const withExchange = orders.filter((o) => Number(o.exchange_discount_amount) > 0)
    if (!withExchange.length) return orders
    const by = await orderExchanges.summariesForOrders(withExchange.map((o) => o.id))
    return orders.map((o) => (by.has(o.id) ? { ...o, exchangeDiscount: Number(o.exchange_discount_amount), exchange: by.get(o.id) } : o))
  }

  /** Who sold each part and the IMEI / serial of every device, for the buyer's invoice. */
  async #invoiceExtras(orderId) {
    try {
      const { query } = await import('../../config/database.js')
      const { rows: sellers } = await query(
        `SELECT so.seller_order_number AS number, COALESCE(vp.legal_name, v.name) AS name, vp.gstin,
                CONCAT_WS(', ', vp.address_line1, vp.address_line2, vp.city, vp.state, vp.pincode) AS address
           FROM seller_orders so JOIN vendors v ON v.id = so.vendor_id LEFT JOIN vendor_profiles vp ON vp.vendor_id = v.id
          WHERE so.order_id = $1 AND so.status <> 'CANCELLED' ORDER BY so.seller_order_number`, [orderId])
      const { rows: ids } = await query(
        `SELECT d.line_key, d.imei FROM device_identifiers d JOIN seller_orders so ON so.id = d.order_id
          WHERE d.order_kind = 'seller' AND so.order_id = $1 ORDER BY d.line_key, d.unit_no`, [orderId])
      const imeis = {}
      for (const r of ids) (imeis[r.line_key] ||= []).push(r.imei)
      return { sellers, imeis }
    } catch (err) {
      logger.warn({ err: err.message, orderId }, 'invoice seller / IMEI details unavailable')
      return {}
    }
  }

  async getInvoice(userId, orderId) {
    const order = this.repository.findById
      ? await this.repository.findById(orderId)
      : await this.repository.findOrderById(orderId)

    if (!order) {
      return { success: false, statusCode: 404, message: 'Order not found' }
    }

    const ownerId = order.userId || order.customer_id || order.user_id
    if (ownerId !== userId) {
      return { success: false, statusCode: 403, message: 'Access denied' }
    }

    const paymentStatus = order.paymentStatus || order.payment_status
    if (paymentStatus !== 'PAID') {
      return { success: false, statusCode: 400, message: 'Invoice available only for paid orders' }
    }

    const timeline = this.repository.getStatusHistory
      ? await this.repository.getStatusHistory(orderId)
      : (order.status_history || [])

    const { generateCustomerInvoicePDF } = await import('../../utils/customerInvoicePdf.js')
    const buffer = await generateCustomerInvoicePDF({ ...order, timeline }, await this.#invoiceExtras(orderId))

    return {
      success: true,
      orderNumber: order.orderNumber || order.order_number,
      buffer,
    }
  }
}
