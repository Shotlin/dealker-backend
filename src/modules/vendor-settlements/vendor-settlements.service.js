/**
 * Vendor Settlements Service — append-only settlement ledger (spec §23).
 *
 * For every seller order:
 *   GMV − seller-funded discount ± platform discount reimbursement
 *       − commission − refunds/penalties + incentives + delivery charge (only when the seller delivered)
 *       = net vendor payable
 *
 * The customer pays delivery to Dealkr, so it is never deducted from the seller.
 *
 * The ledger is authoritative; `seller_orders.payable_to_seller` is a cache.
 * Every entry carries a UNIQUE idempotency key so re-posting an order is a
 * no-op, and balances are reconstructable by summing entries.
 *
 * @module modules/vendor-settlements/vendor-settlements.service
 */

import { query, getClient } from '../../config/database.js'
import { recordProductDue } from '../commission/product-dues.js'
import { pendingParcelAmount } from '../vendor-wallet/vendor-money.js'

export class VendorSettlementsService {
  /**
   * Post the financial entries for a seller order (idempotent). Called when
   * an order is confirmed/paid and amended by refund/adjustment entries.
   */
  async postSellerOrderEntries(sellerOrderId) {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const { rows } = await client.query(
        `SELECT * FROM seller_orders WHERE id = $1 FOR UPDATE`, [sellerOrderId]
      )
      const so = rows[0]
      if (!so) {
        const err = new Error('Seller order not found')
        err.code = 'NOT_FOUND'
        throw err
      }
      const vendorId = so.vendor_id
      if (!vendorId) {
        const err = new Error('Seller order has no vendor — nothing to settle')
        err.code = 'NO_VENDOR'
        throw err
      }

      const entries = [
        { type: 'GROSS_SALES', amount: Number(so.item_subtotal || 0), key: `st:${sellerOrderId}:GROSS` },
        { type: 'SELLER_DISCOUNT', amount: -Number(so.seller_discount || 0), key: `st:${sellerOrderId}:SDISC` },
        { type: 'PLATFORM_DISCOUNT', amount: Number(so.platform_discount || 0), key: `st:${sellerOrderId}:PDISC` },
        { type: 'COMMISSION', amount: -Number(so.commission_amount || 0), key: `st:${sellerOrderId}:COMM` },
        { type: 'PLATFORM_CHARGE', amount: -Number(so.platform_charge || 0), key: `st:${sellerOrderId}:PCHG` },
        { type: 'TAX', amount: -Number(so.fee_tax_amount || 0), key: `st:${sellerOrderId}:FTAX` },
      ].filter((e) => e.amount !== 0)

      // Exchange (trade-in): the customer paid less because the vendor receives their old device. The credit is not
      // money the platform owes the vendor, so it comes off the vendor's earnings (commission is still charged).
      const { rows: ex } = await client.query(
        `SELECT COALESCE(SUM(credit_amount), 0) AS credit FROM order_exchanges
          WHERE seller_order_id = $1 AND status <> 'CANCELLED'`, [sellerOrderId])
      const exchangeCredit = Number(ex[0]?.credit || 0)
      if (exchangeCredit > 0) {
        entries.push({ type: 'ADJUSTMENT', amount: -exchangeCredit, key: `st:${sellerOrderId}:EXCH`, reason: 'Exchange: value of the old device received from the customer' })
      }

      let balance = await this.#vendorBalance(client, vendorId)
      // Cash on the doorstep is decided only when the order is first posted: a later re-run never adds to an old order.
      const { rows: posted } = await client.query(`SELECT 1 FROM settlement_ledger WHERE idempotency_key = $1 LIMIT 1`, [`st:${sellerOrderId}:GROSS`])
      if (!posted[0]) {
        // A parcel returned or cancelled before it was ever posted earns nothing.
        if (['CANCELLED', 'RETURNED', 'REFUNDED'].includes(so.status) || so.payout_status === 'REVERSED') {
          await client.query('ROLLBACK')
          return { sellerOrderId, net: 0 }
        }
        // The customer's delivery charge belongs to whoever delivered: the seller when they did it themselves, otherwise
        // Dealkr (which pays the courier). Decided only at first posting, so an old order is never topped up by a re-run.
        const delivery = Number(so.shipping_charge || 0)
        if (delivery > 0 && await this.#deliveredBySeller(client, so.id)) {
          entries.push({ type: 'ADJUSTMENT', amount: delivery, key: `st:${sellerOrderId}:DELIV`, code: 'ORDER_PAYMENT_RECEIVED', reason: 'Delivery charge paid by the customer (you delivered this order)' })
        }
        const cash = await this.#cashKeptBySeller(client, so)
        if (cash > 0) {
          const earned = entries.reduce((s, e) => s + e.amount, 0)
          const taken = Number(Math.min(cash, Math.max(0, earned)).toFixed(2))
          if (taken > 0) entries.push({ type: 'ADJUSTMENT', amount: -taken, key: `st:${sellerOrderId}:CASH`, reason: 'Cash collected from the customer on delivery' })
          await recordProductDue(client, {
            orderRef: sellerOrderId, vendorId, code: so.seller_order_number, title: 'Commission on a cash order',
            orderAmount: so.item_subtotal, amount: cash - taken,
          })
        }
      }
      for (const entry of entries) {
        const { rows: dupe } = await client.query(
          `SELECT id FROM settlement_ledger WHERE idempotency_key = $1 LIMIT 1`, [entry.key]
        )
        if (dupe[0]) continue
        balance = Number((balance + entry.amount).toFixed(2))
        await client.query(
          `INSERT INTO settlement_ledger (seller_order_id, vendor_id, entry_type, amount, balance_after, idempotency_key, reason, reason_code)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [sellerOrderId, vendorId, entry.type, entry.amount, balance, entry.key, entry.reason ?? null, entry.code ?? null]
        )
      }
      // Cache the derived payable on the seller order (ledger is source of truth).
      const { rows: netRows } = await client.query(
        `SELECT COALESCE(SUM(amount), 0) AS net FROM settlement_ledger
          WHERE seller_order_id = $1 AND entry_type NOT IN ('PAYOUT')`,
        [sellerOrderId]
      )
      await client.query(
        `UPDATE seller_orders SET payable_to_seller = $2, updated_at = NOW() WHERE id = $1`,
        [sellerOrderId, Math.max(0, Number(netRows[0]?.net || 0))]
      )
      await client.query('COMMIT')
      return { sellerOrderId, net: Number(netRows[0]?.net || 0) }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  async #deliveredBySeller(client, sellerOrderId) {
    const { rows } = await client.query(
      `SELECT 1 FROM shipments WHERE seller_order_id = $1 AND provider = 'SELF' AND status NOT IN ('CANCELLED', 'FAILED') LIMIT 1`, [sellerOrderId])
    return rows.length > 0
  }

  /**
   * Cash the seller took from the customer for this parcel. The balance of a COD or part-paid order reaches the
   * seller only when they delivered it themselves; couriers Dealkr books remit it to Dealkr.
   */
  async #cashKeptBySeller(client, so) {
    const { rows } = await client.query(
      `SELECT o.total_payable, o.payment_method, o.payment_plan, o.payment_status, o.advance_amount, o.balance_paid_at,
              (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.order_id = o.id AND p.status = 'PAID') AS online,
              EXISTS (SELECT 1 FROM order_stage_overrides x WHERE x.order_id = o.id AND x.stage = 'PAYMENT') AS marked_paid,
              EXISTS (SELECT 1 FROM shipments s WHERE s.seller_order_id = $2 AND s.provider = 'SELF' AND s.status NOT IN ('CANCELLED', 'FAILED')) AS by_seller,
              (SELECT COALESCE(SUM(x.item_subtotal - x.seller_discount + x.shipping_charge), 0) FROM seller_orders x WHERE x.order_id = o.id AND x.status <> 'CANCELLED') AS all_parcels
         FROM orders o WHERE o.id = $1`, [so.order_id, so.id])
    const o = rows[0]
    if (!o?.by_seller || o.marked_paid) return 0
    if (o.balance_paid_at) return 0 // the customer paid the balance in the app: Dealkr holds it, the seller kept no cash
    if (o.payment_method !== 'COD' && o.payment_plan !== 'PARTIAL') return 0
    let online = Number(o.online)
    if (!online && o.payment_plan === 'PARTIAL') online = Number(o.advance_amount || 0)
    const due = Math.max(0, Number(o.total_payable) - online)
    const all = Number(o.all_parcels)
    const share = all > 0 ? (Number(so.item_subtotal) - Number(so.seller_discount) + Number(so.shipping_charge)) / all : 1
    return Number((due * share).toFixed(2))
  }

  async #vendorBalance(client, vendorId) {
    // Same key as ads / b2b / auctions: every ledger writer serialises per vendor, so balance_after never goes stale.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`settlement:${vendorId}`])
    const { rows } = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS bal FROM settlement_ledger WHERE vendor_id = $1`,
      [vendorId]
    )
    return Number(rows[0]?.bal || 0)
  }

  /** Refund/return deduction against a seller order (negative entry). */
  async postRefund(sellerOrderId, amount, reason, actorId = null) {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const { rows } = await client.query(`SELECT * FROM seller_orders WHERE id = $1 FOR UPDATE`, [sellerOrderId])
      const so = rows[0]
      if (!so) { const err = new Error('Seller order not found'); err.code = 'NOT_FOUND'; throw err }
      const key = `st:${sellerOrderId}:REFUND:${reason || 'default'}`
      const { rows: dupe } = await client.query(`SELECT id FROM settlement_ledger WHERE idempotency_key = $1 LIMIT 1`, [key])
      if (!dupe[0]) {
        const balance = await this.#vendorBalance(client, so.vendor_id)
        const amt = -Math.abs(Number(amount || 0))
        await client.query(
          `INSERT INTO settlement_ledger (seller_order_id, vendor_id, entry_type, amount, balance_after, reason, actor_id, idempotency_key)
           VALUES ($1, $2, 'REFUND', $3, $4, $5, $6, $7)`,
          [sellerOrderId, so.vendor_id, amt, Number((balance + amt).toFixed(2)), reason, actorId, key]
        )
      }
      await client.query('COMMIT')
      return { success: true }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  async adminAdjust(vendorId, amount, reason, actorId = null) {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const balance = await this.#vendorBalance(client, vendorId)
      await client.query(
        `INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, actor_id, idempotency_key)
         VALUES ($1, 'ADJUSTMENT', $2, $3, $4, $5, $6)`,
        [vendorId, amount, Number((balance + Number(amount)).toFixed(2)), reason, actorId,
         `st:adj:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`]
      )
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  // ── Reads ─────────────────────────────────────────────────────────────

  /**
   * Vendor: move money from the settlement balance into the vendor user's Dealkr wallet.
   * Auction registration fees and winning-bid payments are charged to that wallet, and the
   * vendor app has no card/UPI top-up, so this is how earnings fund auctions.
   */
  async transferToWallet(vendorId, userId, { amount, idempotencyKey = null }) {
    const value = Number(amount)
    if (!Number.isFinite(value) || value < 1) {
      const err = new Error('Enter an amount of at least ₹1'); err.statusCode = 422; err.code = 'VALIDATION'; throw err
    }
    if (value > 500000) {
      const err = new Error('Maximum transfer is ₹5,00,000'); err.statusCode = 422; err.code = 'VALIDATION'; throw err
    }
    const amountRounded = Number(value.toFixed(2))
    const key = idempotencyKey ? `wtx:${vendorId}:${String(idempotencyKey).slice(0, 60)}` : null
    const client = await getClient()
    try {
      await client.query('BEGIN')
      if (key) {
        const { rows } = await client.query('SELECT 1 FROM settlement_ledger WHERE idempotency_key = $1', [key])
        if (rows[0]) { await client.query('ROLLBACK'); return { replayed: true } }
      }
      // Earnings still inside a return window reach the wallet on their own, so they cannot be moved early.
      const ledgerTotal = await this.#vendorBalance(client, vendorId) // takes the settlement lock
      const balance = Math.max(0, Number((ledgerTotal - await pendingParcelAmount(client, vendorId)).toFixed(2)))
      const { rows: holds } = await client.query(
        'SELECT 1 FROM settlement_holds WHERE vendor_id = $1 AND is_active = TRUE LIMIT 1', [vendorId]
      )
      if (holds[0]) {
        const err = new Error('Your settlements are on hold. Contact support.'); err.statusCode = 409; err.code = 'SETTLEMENT_HOLD'; throw err
      }
      if (balance < amountRounded) {
        const err = new Error('Not enough settlement balance to move this amount')
        err.statusCode = 402; err.code = 'INSUFFICIENT_SETTLEMENT'; err.required = amountRounded; err.balance = balance; err.shortfall = Number((amountRounded - balance).toFixed(2))
        throw err
      }
      const ref = key || `wtx:${vendorId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`
      await client.query(
        `INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, actor_id, idempotency_key)
         VALUES ($1, 'ADJUSTMENT', $2, $3, 'Moved to Dealkr wallet', $4, $5)`,
        [vendorId, -amountRounded, Number((ledgerTotal - amountRounded).toFixed(2)), userId || null, ref]
      )
      await client.query('INSERT INTO wallets (user_id, balance) VALUES ($1, 0) ON CONFLICT (user_id) DO NOTHING', [userId])
      const { rows: w } = await client.query('SELECT id, balance FROM wallets WHERE user_id = $1 FOR UPDATE', [userId])
      const credited = await client.query(
        'UPDATE wallets SET balance = balance + $1, updated_at = NOW() WHERE id = $2 RETURNING balance', [amountRounded, w[0].id]
      )
      await client.query(
        `INSERT INTO wallet_transactions (wallet_id, type, amount, description, reference_id, balance_after, sub_type, source_id)
         VALUES ($1, 'CREDIT', $2, 'Moved from vendor settlement balance', $3, $4, 'VENDOR_TRANSFER', $5)`,
        [w[0].id, amountRounded, vendorId, credited.rows[0].balance, vendorId]
      )
      await client.query('COMMIT')
      return { moved: amountRounded, settlement_balance: Number((balance - amountRounded).toFixed(2)), wallet_balance: Number(credited.rows[0].balance) }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  async vendorSummary(vendorId) {
    // `available` is the true ledger balance: payouts are negative entries and must reduce what the vendor can spend
    // (it used to ignore them, so the app showed ₹1L+ more than the wallet could actually pay).
    const { rows } = await query(
      `SELECT
         COALESCE(SUM(amount), 0) AS available,
         COALESCE(ABS(SUM(amount) FILTER (WHERE entry_type = 'PAYOUT')), 0) AS payout_debits,
         (SELECT COALESCE(SUM(p.amount), 0) FROM settlement_payouts p WHERE p.vendor_id = $1 AND p.status IN ('PENDING', 'PROCESSING')) AS payouts_in_progress,
         (SELECT COUNT(*) FROM seller_orders so WHERE so.vendor_id = $1 AND so.payout_status = 'PENDING' AND so.status = 'DELIVERED') AS pending_orders,
         (SELECT COALESCE(SUM(so.payable_to_seller), 0) FROM seller_orders so WHERE so.vendor_id = $1 AND so.payout_status = 'PENDING' AND so.status = 'DELIVERED') AS next_payout
       FROM settlement_ledger WHERE vendor_id = $1`,
      [vendorId]
    )
    return {
      available: Number(rows[0]?.available || 0),
      // The ledger debit happens when a payout is created, so money still on its way is not "paid" yet.
      paid: Math.max(0, Number((Number(rows[0]?.payout_debits || 0) - Number(rows[0]?.payouts_in_progress || 0)).toFixed(2))),
      payoutsInProgress: Number(rows[0]?.payouts_in_progress || 0),
      pendingOrders: Number(rows[0]?.pending_orders || 0),
      nextPayout: Number(rows[0]?.next_payout || 0),
    }
  }

  async vendorStatement(vendorId, { page = 1, limit = 20, entryType = '' } = {}) {
    const params = [vendorId]
    let where = ''
    if (entryType) {
      params.push(entryType)
      where = `AND l.entry_type = $${params.length}`
    }
    const offset = (Math.max(1, page) - 1) * limit
    const { rows } = await query(
      `SELECT l.*, so.seller_order_number, o.order_number AS parent_order_number
         FROM settlement_ledger l
         LEFT JOIN seller_orders so ON so.id = l.seller_order_id
         LEFT JOIN orders o ON o.id = so.order_id
        WHERE l.vendor_id = $1 ${where}
        ORDER BY l.created_at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    )
    const { rows: count } = await query(
      `SELECT COUNT(*) AS total FROM settlement_ledger l WHERE l.vendor_id = $1 ${where}`,
      params
    )
    return { data: rows, summary: await this.vendorSummary(vendorId), pagination: { page: Number(page), limit, total: Number(count[0]?.total || 0) } }
  }

  async adminOverview() {
    const { rows } = await query(
      `SELECT
         (SELECT COUNT(DISTINCT vendor_id) FROM settlement_ledger) AS vendors_with_activity,
         ABS(COALESCE(SUM(amount) FILTER (WHERE entry_type = 'COMMISSION'), 0)) AS commission_earned,
         COALESCE(SUM(amount) FILTER (WHERE entry_type = 'GROSS_SALES'), 0) AS gmv_posted,
         COALESCE(ABS(SUM(amount) FILTER (WHERE entry_type = 'PAYOUT')), 0) AS total_paid_out,
         COALESCE(SUM(amount), 0) AS total_liability
       FROM settlement_ledger`
    )
    return {
      vendorsWithActivity: Number(rows[0]?.vendors_with_activity || 0),
      commissionEarned: Number(rows[0]?.commission_earned || 0),
      gmvPosted: Number(rows[0]?.gmv_posted || 0),
      totalPaidOut: Number(rows[0]?.total_paid_out || 0),
      totalLiability: Number(rows[0]?.total_liability || 0),
    }
  }

  /**
   * Pay a vendor out of their settlement balance.
   *  - destination 'WALLET' (default, new money): the amount is credited to the vendor OWNER's Dealkr wallet in the same
   *    transaction as the ledger debit, and the payout is PAID at once. The owner then withdraws to a bank (see withdrawals).
   *  - destination 'BANK': the old manual flow — PROCESSING until an admin records the bank reference (markPayoutPaid).
   * Payouts created before destinations existed are 'BANK' and are never credited to a wallet.
   * With sellerOrderId the payout is tied to that parcel and a second payout for the same parcel is refused.
   */
  async createPayout(vendorId, { amount, notes, createdBy, destination = 'WALLET', sellerOrderId = null } = {}) {
    const fail = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code })
    if (!['WALLET', 'BANK'].includes(destination)) throw fail(400, 'destination must be WALLET or BANK', 'VALIDATION')
    if (amount != null && amount !== '' && (!Number.isFinite(Number(amount)) || Number(amount) <= 0)) {
      throw fail(400, 'amount must be a number greater than 0', 'VALIDATION')
    }
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const { rows: vendorCheck } = await client.query(`SELECT id FROM vendors WHERE id = $1`, [vendorId])
      if (!vendorCheck[0]) { const err = new Error('Vendor not found'); err.code = 'NOT_FOUND'; err.statusCode = 404; throw err }
      const balance = await this.#vendorBalance(client, vendorId)
      if (sellerOrderId) {
        const { rows: so } = await client.query(`SELECT id FROM seller_orders WHERE id = $1 AND vendor_id = $2 FOR UPDATE`, [sellerOrderId, vendorId])
        if (!so[0]) throw fail(404, 'Parcel not found for this vendor', 'NOT_FOUND')
        const { rows: dupe } = await client.query(
          `SELECT 1 FROM seller_order_payouts l JOIN settlement_payouts p ON p.id = l.payout_id
            WHERE l.seller_order_id = $1 AND p.status IN ('PENDING', 'PROCESSING', 'PAID') LIMIT 1`, [sellerOrderId])
        if (dupe[0]) throw fail(409, 'A payout already exists for this parcel', 'DUPLICATE')
      }
      const payoutAmount = Number(Math.min(amount ? Number(amount) : balance, balance).toFixed(2))
      if (payoutAmount <= 0) {
        const err = new Error('Nothing to pay out for this vendor')
        err.code = 'NOTHING_TO_PAY'
        err.statusCode = 400
        throw err
      }
      let ownerId = null
      if (destination === 'WALLET') {
        const { rows: o } = await client.query(
          `SELECT user_id FROM vendor_users WHERE vendor_id = $1 AND role = 'VENDOR_OWNER' AND is_active AND deleted_at IS NULL
            ORDER BY created_at LIMIT 1`, [vendorId])
        if (!o[0]) throw fail(409, 'This vendor has no active owner account to receive the payout', 'NO_WALLET_OWNER')
        ownerId = o[0].user_id
      }
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('payout-number'))`)
      const { rows: seq } = await client.query(
        `SELECT COALESCE(MAX(NULLIF(regexp_replace(payout_number, '\\D', '', 'g'), '')::int), 0) + 1 AS n FROM settlement_payouts`
      )
      const payoutNumber = `PO-${String(seq[0].n).padStart(6, '0')}`
      const { rows: payout } = await client.query(
        `INSERT INTO settlement_payouts (vendor_id, payout_number, amount, status, notes, created_by, destination, paid_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, ${destination === 'WALLET' ? 'NOW()' : 'NULL'}) RETURNING *`,
        [vendorId, payoutNumber, payoutAmount, destination === 'WALLET' ? 'PAID' : 'PROCESSING', notes, createdBy, destination]
      )
      await client.query(
        `INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, actor_id, idempotency_key)
         VALUES ($1, 'PAYOUT', $2, $3, $4, $5, $6)`,
        [vendorId, -payoutAmount, Number((balance - payoutAmount).toFixed(2)),
         `Payout ${payoutNumber}`, createdBy, `payout:${payout[0].id}`]
      )
      if (destination === 'WALLET') {
        await client.query('INSERT INTO wallets (user_id, balance) VALUES ($1, 0) ON CONFLICT (user_id) DO NOTHING', [ownerId])
        const { rows: w } = await client.query('SELECT id FROM wallets WHERE user_id = $1 FOR UPDATE', [ownerId])
        const credited = await client.query('UPDATE wallets SET balance = balance + $1, updated_at = NOW() WHERE id = $2 RETURNING balance', [payoutAmount, w[0].id])
        let walletNote = `Payout ${payoutNumber}`
        if (sellerOrderId) {
          const { rows: on } = await client.query(
            `SELECT o.order_number, so.seller_order_number FROM seller_orders so JOIN orders o ON o.id = so.order_id WHERE so.id = $1`, [sellerOrderId])
          if (on[0]) walletNote = `Sale earnings: order ${on[0].order_number || on[0].seller_order_number}`
        }
        await client.query(
          `INSERT INTO wallet_transactions (wallet_id, type, amount, description, reference_id, balance_after, sub_type, source_id)
           VALUES ($1, 'CREDIT', $2, $3, $4, $5, 'PAYOUT_CREDIT', $6)`,
          [w[0].id, payoutAmount, walletNote, payoutNumber, credited.rows[0].balance, payout[0].id]
        )
      }
      if (sellerOrderId) {
        await client.query(`INSERT INTO seller_order_payouts (payout_id, seller_order_id, amount) VALUES ($1,$2,$3)`, [payout[0].id, sellerOrderId, payoutAmount])
        await client.query(`UPDATE seller_orders SET payout_status = $2, updated_at = NOW() WHERE id = $1`, [sellerOrderId, destination === 'WALLET' ? 'PAID' : 'PROCESSING'])
      }
      await client.query('COMMIT')
      return payout[0]
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  /** Record the bank reference for a BANK payout. Only PENDING/PROCESSING bank payouts can move to PAID, once. */
  async markPayoutPaid(payoutId, { utrNumber, actorId } = {}) {
    const utr = String(utrNumber || '').trim()
    if (!utr) throw Object.assign(new Error('Enter the bank transfer reference (UTR)'), { statusCode: 400, code: 'VALIDATION' })
    const { rows } = await query(
      `UPDATE settlement_payouts SET status = 'PAID', utr_number = $2, paid_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND destination = 'BANK' AND status IN ('PENDING', 'PROCESSING') RETURNING *`,
      [payoutId, utr]
    )
    if (rows[0]) return rows[0]
    const { rows: cur } = await query(`SELECT status, destination FROM settlement_payouts WHERE id = $1`, [payoutId])
    if (!cur[0]) return null
    const why = cur[0].destination === 'WALLET' ? 'This payout was credited to the vendor wallet; there is no bank transfer to record' : `This payout is already ${cur[0].status}`
    throw Object.assign(new Error(why), { statusCode: 409, code: 'INVALID_TRANSITION' })
  }

  /** A vendor's own payouts (what Dealkr sent or is sending to their bank). Internal notes and staff ids are never exposed. */
  async vendorPayouts(vendorId, { status = '', page = 1, limit = 20 } = {}) {
    const lim = Math.min(100, Math.max(1, Number(limit) || 20))
    const pg = Math.max(1, Number(page) || 1)
    const params = [vendorId]
    let where = 'WHERE p.vendor_id = $1'
    const st = String(status || '').toUpperCase()
    if (['PENDING', 'PROCESSING', 'PAID', 'FAILED', 'CANCELLED'].includes(st)) { params.push(st); where += ` AND p.status = $${params.length}` }
    const [{ rows }, { rows: agg }, { rows: cnt }] = await Promise.all([
      query(
        `SELECT p.id, p.payout_number, p.amount, p.status, p.destination, p.utr_number, p.paid_at, p.created_at
           FROM settlement_payouts p ${where} ORDER BY p.created_at DESC, p.id DESC LIMIT ${lim} OFFSET ${(pg - 1) * lim}`, params),
      query(
        `SELECT COALESCE(SUM(amount) FILTER (WHERE status = 'PAID'), 0) AS paid,
                COALESCE(SUM(amount) FILTER (WHERE status IN ('PENDING', 'PROCESSING')), 0) AS in_progress,
                COUNT(*) FILTER (WHERE status = 'PAID')::int AS paid_count,
                COUNT(*) FILTER (WHERE status IN ('PENDING', 'PROCESSING'))::int AS in_progress_count
           FROM settlement_payouts WHERE vendor_id = $1`, [vendorId]),
      query(`SELECT COUNT(*)::int AS n FROM settlement_payouts p ${where}`, params),
    ])
    return {
      data: rows.map((r) => ({
        id: r.id, payout_number: r.payout_number, amount: Number(r.amount), status: r.status, destination: r.destination,
        utr_number: r.utr_number || null, paid_at: r.paid_at, created_at: r.created_at,
      })),
      summary: {
        paid: Number(agg[0].paid), in_progress: Number(agg[0].in_progress),
        paid_count: agg[0].paid_count, in_progress_count: agg[0].in_progress_count,
      },
      pagination: { page: pg, limit: lim, total: cnt[0].n },
    }
  }

  async listPayouts({ vendorId = null, page = 1, limit = 20 } = {}) {
    const params = []
    let where = ''
    if (vendorId) { params.push(vendorId); where = `WHERE p.vendor_id = $${params.length}` }
    const offset = (Math.max(1, page) - 1) * limit
    const { rows } = await query(
      `SELECT p.*, v.name AS vendor_name FROM settlement_payouts p JOIN vendors v ON v.id = p.vendor_id
        ${where} ORDER BY p.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    )
    return { data: rows, pagination: { page: Number(page), limit } }
  }
}
