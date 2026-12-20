/**
 * Winner checkout — turns an AWAITING_PAYMENT auction into a real marketplace
 * order (parent order + one seller order), so settlements, shipping, returns
 * and loyalty all work exactly as for a normal purchase.
 *
 * Pricing:  subtotal (item) = winning bid
 *           discount        = the winner's registration fee (already paid)
 *           payable now     = winning bid − fee
 * The vendor is settled on the FULL winning bid (minus commission); the
 * discount is funded by the winner's own escrowed fee, so it is net-zero for
 * the platform. No platform_discount is booked on the seller order — that
 * would make the settlement ledger reimburse the vendor twice.
 *
 * Stock was already taken off sale when the auction was scheduled
 * (reserveStock), so checkout does not deduct it again.
 *
 * @module modules/auctions/auction-checkout.service
 */

import { OrdersRepository } from '../orders/orders.repository.js'
import { WalletRepository } from '../wallet/wallet.repository.js'
import { logger } from '../../config/logger.js'
import { toPaise, fromPaise } from './auction-engine.js'
import { AuctionError, logEvent } from './auction.shared.js'
import { lockAuction, onWinnerPaid, withTx } from './auction-settlement.service.js'
import { isDeadOrder, isPaidOrder, loadOrder, retireOrder } from './auction-order.js'
import { auctionAdvance } from '../partial-payment/partial-payment.service.js'
import { PaymentSettingsService } from '../payment-settings/payment-settings.service.js'

const ordersRepo = new OrdersRepository()
const walletRepo = new WalletRepository()

/** The winner vendor's profile address as an `addresses` row (created once, reused after). */
async function businessAddressId(client, userId) {
  const { rows } = await client.query(
    `SELECT vp.address_line1, vp.address_line2, vp.city, vp.state, vp.pincode, vp.latitude, vp.longitude
       FROM vendor_users vu JOIN vendor_profiles vp ON vp.vendor_id = vu.vendor_id
      WHERE vu.user_id = $1 AND vu.is_active = TRUE AND vu.deleted_at IS NULL LIMIT 1`, [userId])
  const p = rows[0]
  if (!p || !p.address_line1 || !p.city || !p.pincode) {
    throw new AuctionError('ADDRESS_REQUIRED', 'Add your business address in Business Profile so we know where to deliver this lot', 422)
  }
  const { rows: ex } = await client.query(
    `SELECT id FROM addresses WHERE user_id = $1 AND label = 'Business' AND address_line1 = $2 AND pincode = $3 AND deleted_at IS NULL LIMIT 1`,
    [userId, p.address_line1, p.pincode])
  if (ex[0]) return ex[0].id
  const { rows: ins } = await client.query(
    `INSERT INTO addresses (user_id, label, address_line1, address_line2, city, state, pincode, lat, lng, is_default)
     VALUES ($1,'Business',$2,$3,$4,$5,$6,$7,$8,FALSE) RETURNING id`,
    [userId, p.address_line1, p.address_line2 || null, p.city, p.state || null, p.pincode, p.latitude, p.longitude])
  return ins[0].id
}

/** Who won decides the channel: a B2B lot always goes to a business, a BOTH auction goes by the winner's own account. */
async function winnerIsVendor(client, userId, a) {
  if (a.audience === 'B2B') return true
  if (a.audience !== 'BOTH') return false
  const { rows } = await client.query(
    `SELECT 1 FROM vendor_users vu JOIN vendors v ON v.id = vu.vendor_id
      WHERE vu.user_id = $1 AND vu.is_active = TRUE AND vu.deleted_at IS NULL AND v.deleted_at IS NULL AND v.status IN ('VERIFIED','ACTIVE') LIMIT 1`, [userId])
  return !!rows[0]
}

/** Is partial payment open for this auction right now? Throws a clear error when the winner asked for it and it is not. */
async function assertPartial(client, a, amountDue) {
  const bad = (code, m) => new AuctionError(code, m, 400)
  if (!a.partial_payment_enabled) throw bad('PARTIAL_UNAVAILABLE', 'The seller did not offer partial payment for this auction')
  const cfg = await new PaymentSettingsService().getConfig()
  if (cfg.partialPaymentEnabled === false) throw bad('PARTIAL_DISABLED', 'Partial payment is disabled')
  if (cfg.codEnabled === false) throw bad('PARTIAL_UNAVAILABLE', 'Partial payment needs COD for the remaining amount, and COD is disabled')
  const { rows } = await client.query('SELECT cod_eligible FROM shop_products WHERE id = $1', [a.shop_product_id])
  if (rows[0]?.cod_eligible === false) throw bad('PARTIAL_UNAVAILABLE', 'Cash on Delivery is switched off for this product, so partial payment is not available')
  const split = auctionAdvance(a, amountDue)
  if (!split) throw bad('PARTIAL_ADVANCE_INVALID', 'Partial payment is not available for this amount')
  return split
}

export async function checkout(userId, auctionId, { addressId, paymentMethod = 'WALLET', notes = null, expectedAmount = null, partial = false, expectedAdvance = null }) {
  if (!['WALLET', 'ONLINE'].includes(paymentMethod)) {
    throw new AuctionError('INVALID_PAYMENT_METHOD', 'Pay from your wallet or online', 400)
  }

  return withTx(async (client, post) => {
    const a = await lockAuction(client, auctionId)
    if (!a) throw new AuctionError('NOT_FOUND', 'Auction not found', 404)
    if (a.winner_id !== userId) throw new AuctionError('NOT_WINNER', 'Only the winning bidder can check out', 403)
    if (a.status !== 'AWAITING_PAYMENT') throw new AuctionError('INVALID_STATE', `This auction is ${a.status}`, 409)
    const linked = a.order_id ? await loadOrder(client, a.order_id, { lock: true }) : null
    if (a.order_id && isPaidOrder(linked)) throw new AuctionError('ORDER_EXISTS', 'An order already exists for this auction — complete its payment', 409, { order_id: a.order_id })
    const now = (await client.query('SELECT clock_timestamp() AS now')).rows[0].now
    if (new Date(a.payment_deadline) <= now) throw new AuctionError('DEADLINE_PASSED', 'The payment window for this auction has closed', 409)
    if (a.order_id) {
      const linkedPartial = linked?.payment_plan === 'PARTIAL'
      if (!isDeadOrder(linked) && paymentMethod === 'ONLINE' && linkedPartial === !!partial) {
        // Payment still open: resume it on the same order (no duplicate order), at the auction's amount due.
        logger.info({ auctionId: a.id, orderId: a.order_id }, 'Auction checkout resumed on the pending order')
        return {
          order_id: linked.id, order_number: linked.order_number, subtotal: Number(a.winning_bid), fee_credit: Number(a.fee_credit),
          amount_due: Number(a.amount_due), paid: false, payment_required: true, resumed: true, auction_status: a.status,
          partial: linkedPartial, advance_paid_now: linkedPartial ? Number(linked.advance_amount) : Number(a.amount_due),
          balance_due: linkedPartial ? Number((Number(a.amount_due) - Number(linked.advance_amount)).toFixed(2)) : 0,
        }
      }
      // dead order (payment failed / cancelled / expired), or a pending one the winner now pays from the wallet instead:
      // retire it and build a fresh order below at the auction amount due.
      await retireOrder(client, a, { actor: { userId, kind: 'CUSTOMER' }, reason: isDeadOrder(linked) ? 'Online payment not completed' : 'Replaced by a wallet payment' })
    }

    // A business (B2B) winner has no address book in the vendor app: deliver to the business address on their profile.
    const asVendor = await winnerIsVendor(client, userId, a)
    if (!addressId && asVendor) addressId = await businessAddressId(client, userId)
    if (!addressId) throw new AuctionError('ADDRESS_REQUIRED', 'Choose a delivery address', 400)
    const { rows: addr } = await client.query('SELECT * FROM addresses WHERE id = $1 AND user_id = $2', [addressId, userId])
    if (!addr[0]) throw new AuctionError('ADDRESS_NOT_FOUND', 'Delivery address not found', 404)

    const { rows: prod } = await client.query(
      'SELECT id, name, thumbnail_url, brand, price FROM products WHERE id = $1', [a.product_id]
    )
    const p = prod[0]
    const { rows: shopRows } = await client.query('SELECT vendor_id, commission_rate FROM shops WHERE id = $1', [a.shop_id])
    const shop = shopRows[0] || {}

    const subtotal = Number(a.winning_bid)          // the whole lot for a B2B auction
    const lotQty = Number(a.quantity || 1)
    const channel = asVendor ? 'B2B' : 'B2C'
    const feeCredit = Number(a.fee_credit)
    const amountDue = Number(a.amount_due)
    // Price guard (optional so older apps keep working): the amount the winner saw on the pay sheet.
    if (expectedAmount != null && toPaise(expectedAmount) !== toPaise(amountDue)) {
      throw new AuctionError('PRICE_CHANGED', 'The amount to pay changed. Please review it and confirm again.', 409,
        { data: { expectedAmount: Number(expectedAmount), amount_due: amountDue } })
    }
    const payWithWallet = paymentMethod === 'WALLET'
    // Partial: only the advance is paid now (online, or from the wallet); the balance is paid later in the app or on delivery.
    const split = partial ? await assertPartial(client, a, amountDue) : null
    if (partial && expectedAdvance != null && toPaise(expectedAdvance) !== toPaise(split.advance)) {
      throw new AuctionError('PRICE_CHANGED', 'The amount to pay changed. Please review it and confirm again.', 409,
        { data: { expectedAdvance: Number(expectedAdvance), partial_advance: split.advance } })
    }
    const payNow = split ? split.advance : amountDue

    // wallet tender (atomic: same guarded UPDATE the normal checkout uses)
    let wallet = null
    if (payWithWallet) {
      await client.query('INSERT INTO wallets (user_id, balance) VALUES ($1, 0) ON CONFLICT (user_id) DO NOTHING', [userId])
      wallet = await walletRepo.getForUpdate(client, userId)
      if (toPaise(wallet.balance) < toPaise(payNow)) {
        throw new AuctionError('INSUFFICIENT_WALLET', asVendor ? 'Not enough wallet balance — move money from your sales earnings into your Dealkr wallet' : 'Not enough wallet balance — add money or pay online', 402, {
          required: payNow, balance: Number(wallet.balance), shortfall: fromPaise(toPaise(payNow) - toPaise(wallet.balance)),
        })
      }
    }

    const item = {
      productId: a.product_id,
      shopProductId: a.shop_product_id,
      name: a.title || p?.name,
      price: lotQty > 1 ? Number((subtotal / lotQty).toFixed(2)) : subtotal,
      quantity: lotQty,
      total: subtotal,
      thumbnailUrl: a.image_url || p?.thumbnail_url || null,
      pricingMode: 'retail',
      brand: p?.brand || null,
      originalPrice: p?.price != null && Number(p.price) > subtotal ? Number(p.price) : null,
      discountPercent: 0,
      auctionId: a.id,
      isAuctionItem: true,
    }

    const orderNumber = await ordersRepo.generateMarketplaceOrderNumber(client)
    const parent = await ordersRepo.createParentCheckoutOrder(client, {
      orderNumber,
      customerId: userId,
      status: 'ORDER_PLACED',
      items: [item],
      subtotal,
      discountAmount: feeCredit,
      couponDiscountAmount: 0,
      deliveryFee: 0,
      platformFee: 0,
      // total_payable is what is still to be paid after the wallet slice. Partial by wallet: the balance. Partial online:
      // the whole amount due (Razorpay charges only advance_amount of it now; payment confirmation sets amount_paid/amount_due).
      totalPayable: split ? (payWithWallet ? split.balance : amountDue) : (payWithWallet ? 0 : amountDue),
      paymentMethod: 'ONLINE',
      paymentStatus: payWithWallet ? (split ? 'PARTIALLY_PAID' : 'PAID') : 'PENDING',
      deliveryAddress: addr[0],
      deliveryNotes: notes,
      walletAmount: payWithWallet ? payNow : 0,
      walletDebited: payWithWallet,
      ...(split ? {
        paymentPlan: 'PARTIAL',
        // advance_amount = the part of total_payable collected online (the settlement / COD maths subtract it from total_payable)
        advanceAmount: payWithWallet ? 0 : split.advance,
        amountPaid: payWithWallet ? split.advance : 0,
        amountDue: payWithWallet ? split.balance : amountDue,
      } : {}),
    })
    await client.query('UPDATE orders SET auction_id = $2, order_channel = $3 WHERE id = $1', [parent.id, a.id, channel])

    if (payWithWallet && payNow > 0) {
      await walletRepo.debit(
        client, wallet.id, payNow, `Auction ${a.auction_number}: ${split ? 'advance' : 'payment'} for order ${orderNumber}`, parent.id,
        { subType: 'ORDER', orderId: parent.id }
      )
    }

    // Same commission engine as normal checkout (vendor / category / product rules, B2C or B2B).
    const { CommissionService } = await import('../commission/commission.service.js')
    const fees = await new CommissionService().forCheckoutGroup(client, {
      vendorId: shop.vendor_id || a.vendor_id || null, shopCommissionRate: shop.commission_rate,
      items: [{ productId: a.product_id, total: subtotal }], discount: 0, shippingCharge: 0, channel,
    })
    // The dashboard's auction commission, when switched on, replaces the rule-based one. It is stored on this order,
    // so changing it later never changes this sale.
    const { auctionCommission } = await import('../deal-fees/deal-fees.service.js')
    const set = await auctionCommission(client, subtotal)
    if (set != null) {
      const taxed = fees.commission + fees.platformCharge
      const taxRate = taxed > 0 ? fees.tax / taxed : 0
      fees.commission = set
      fees.tax = Number(((set + fees.platformCharge) * taxRate).toFixed(2))
      fees.effectiveRate = subtotal > 0 ? Number(((set / subtotal) * 100).toFixed(2)) : 0
      fees.lines = [{ base: fees.sellingPrice, commission: set, platformCharge: fees.platformCharge, tax: fees.tax, ruleId: null, productId: a.product_id, rate: fees.effectiveRate, source: 'AUCTION_SETTING' }]
    }
    const commissionRate = fees.effectiveRate
    const commissionAmount = fees.commission
    const suffix = await ordersRepo.nextSellerOrderSuffix(client, parent.id)
    const sellerOrder = await ordersRepo.createSellerOrder(client, {
      orderId: parent.id,
      sellerOrderNumber: `${orderNumber}-${suffix}`,
      vendorId: shop.vendor_id || a.vendor_id || null,
      shopId: a.shop_id,
      status: 'ORDER_PLACED',
      itemSubtotal: subtotal,
      sellerDiscount: 0,
      platformDiscount: 0,
      commissionRate,
      commissionAmount,
      platformCharge: fees.platformCharge,
      feeTaxAmount: fees.tax,
      feeBreakdown: { sellingPrice: fees.sellingPrice, lines: fees.lines },
      channel,
      shippingCharge: 0,
      payableToSeller: Math.max(0, Number((fees.sellingPrice - fees.commission - fees.platformCharge - fees.tax).toFixed(2))),
    })
    await ordersRepo.createCheckoutOrder(client, {
      itemsOnly: true,
      parentOrderId: parent.id,
      shopId: a.shop_id,
      items: [item],
      sellerOrderId: sellerOrder.id,
    })

    await client.query('UPDATE auctions SET order_id = $2, updated_at = NOW() WHERE id = $1', [a.id, parent.id])
    a.order_id = parent.id
    await logEvent(client, a.id, 'CHECKOUT', { userId, kind: 'CUSTOMER' }, {
      order_id: parent.id, method: paymentMethod, amount_due: amountDue, ...(split ? { partial: true, advance: split.advance, balance: split.balance } : {}),
    })

    if (payWithWallet) await onWinnerPaid(client, a, post)
    logger.info({ auctionId: a.id, orderId: parent.id, paymentMethod }, 'Auction checkout completed')

    return {
      order_id: parent.id,
      order_number: orderNumber,
      subtotal,
      fee_credit: feeCredit,
      amount_due: amountDue,
      paid: payWithWallet,
      partial: !!split,
      advance_paid_now: payNow,
      balance_due: split ? split.balance : 0,
      // ONLINE: the app now starts the normal Razorpay flow for this order id
      payment_required: !payWithWallet,
      auction_status: a.status,
    }
  })
}
