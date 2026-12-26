/**
 * Vendor money — ONE balance for the vendor: the owner's Dealkr wallet.
 *
 * `settlement_ledger` stays the accounting record (sale value, commission, refunds…). Whenever an earning is released
 * (retail parcel after its return window, wholesale order, repair, auction fee share, admin credit) this module moves the
 * net into the vendor OWNER's wallet in the same transaction, with a wallet transaction that says what it was.
 * Admin can hold part (or all) of a vendor's wallet; held money cannot be withdrawn.
 *
 * Every move is idempotent: the ledger debit has a unique key and the wallet credit is unique per (sub_type, source_id).
 *
 * @module modules/vendor-wallet/vendor-money
 */

import crypto from 'node:crypto'
import { query, getClient } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { emitInTx } from '../../utils/audit-log.js'

const round2 = (x) => Math.round(Number(x) * 100) / 100
export const fail = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code })

const lockSettlement = (client, vendorId) => client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`settlement:${vendorId}`])

export async function ledgerBalance(client, vendorId) {
  const { rows } = await client.query('SELECT COALESCE(SUM(amount), 0) AS b FROM settlement_ledger WHERE vendor_id = $1', [vendorId])
  return round2(rows[0].b)
}

/** The vendor OWNER's user id (their wallet is the vendor wallet), or null. */
export async function ownerUserId(client, vendorId) {
  const { rows } = await client.query(
    `SELECT user_id FROM vendor_users WHERE vendor_id = $1 AND role = 'VENDOR_OWNER' AND is_active AND deleted_at IS NULL ORDER BY created_at LIMIT 1`,
    [vendorId])
  return rows[0]?.user_id || null
}

/** Parcels delivered on/after this moment are released to the wallet automatically (NULL = never). */
export async function autoReleaseFrom(client = { query }) {
  const { rows } = await client.query('SELECT auto_release_from FROM vendor_wallet_settings WHERE id = TRUE')
  return rows[0]?.auto_release_from || null
}

/**
 * Ledger money belonging to parcels that will be released on their own once the return window is over (so it must not be
 * moved early). Parcels delivered before the switch-on date are treated as released already (as they always were).
 */
export async function pendingParcelAmount(client, vendorId) {
  const from = await autoReleaseFrom(client)
  if (!from) return 0
  const { rows } = await client.query(
    `SELECT COALESCE(SUM(l.amount), 0) AS pending
       FROM settlement_ledger l
       JOIN seller_orders so ON so.id = l.seller_order_id
      WHERE l.vendor_id = $1 AND so.delivered_at >= $2
        AND NOT EXISTS (SELECT 1 FROM seller_order_payouts lp JOIN settlement_payouts p ON p.id = lp.payout_id
                         WHERE lp.seller_order_id = so.id AND p.status IN ('PENDING', 'PROCESSING', 'PAID'))`,
    [vendorId, from])
  return Math.max(0, round2(rows[0].pending))
}

/** Held amount on the vendor's wallet: { whole, amount, holds }. */
export async function holdState(client, vendorId) {
  const { rows } = await client.query(
    `SELECT id, amount, reason, created_at FROM vendor_wallet_holds WHERE vendor_id = $1 AND status = 'ACTIVE' ORDER BY created_at`, [vendorId])
  const whole = rows.some((h) => h.amount == null)
  return {
    whole,
    amount: round2(rows.reduce((s, h) => s + Number(h.amount || 0), 0)),
    holds: rows.map((h) => ({ id: h.id, amount: h.amount == null ? null : Number(h.amount), reason: h.reason, created_at: h.created_at })),
  }
}

/** What the vendor can take out of the wallet right now. */
export function withdrawableOf(balance, hold) {
  if (hold.whole) return 0
  return Math.max(0, round2(Number(balance) - hold.amount))
}

/**
 * Moves up to [amount] of the vendor's ledger balance into the owner's wallet. Idempotent per [key] (the ledger key is
 * unique) and per [sourceId] (the wallet transaction is unique). Returns { credited, balance } or null when nothing moved.
 * Runs on the caller's client, so it commits or rolls back with the caller.
 */
export async function moveLedgerToWallet(client, vendorId, amount, { key, sourceId, description, orderRef = null }) {
  if (!vendorId || !key) return null
  await lockSettlement(client, vendorId)
  const ledgerKey = `wsweep:${key}`
  if ((await client.query('SELECT 1 FROM settlement_ledger WHERE idempotency_key = $1', [ledgerKey])).rows[0]) return null
  const balance = await ledgerBalance(client, vendorId)
  const amt = round2(Math.min(Number(amount), balance))
  if (!(amt > 0)) return null
  const owner = await ownerUserId(client, vendorId)
  if (!owner) { logger.warn({ vendorId, key }, 'vendor wallet credit skipped: no active owner'); return null }

  await client.query(
    `INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, reason_code, reference_type, idempotency_key)
     VALUES ($1, 'ADJUSTMENT', $2, $3, $4, 'WALLET_CREDIT', 'WALLET', $5)`,
    [vendorId, -amt, round2(balance - amt), `Credited to your wallet: ${description}`, ledgerKey])
  await client.query('INSERT INTO wallets (user_id, balance) VALUES ($1, 0) ON CONFLICT (user_id) DO NOTHING', [owner])
  const { rows: w } = await client.query('SELECT id FROM wallets WHERE user_id = $1 FOR UPDATE', [owner])
  const after = await client.query('UPDATE wallets SET balance = balance + $1, updated_at = NOW() WHERE id = $2 RETURNING balance', [amt, w[0].id])
  await client.query(
    `INSERT INTO wallet_transactions (wallet_id, type, amount, description, reference_id, balance_after, sub_type, source_id)
     VALUES ($1, 'CREDIT', $2, $3, $4, $5, 'SALE_CREDIT', $6)`,
    [w[0].id, amt, description, orderRef, after.rows[0].balance, sourceId || crypto.randomUUID()])
  return { credited: amt, balance: Number(after.rows[0].balance) }
}

/**
 * Wholesale buyer paying from the wallet: when the ledger is short, pull the missing amount out of the owner's wallet
 * into the ledger (so the payment code, which spends the ledger, keeps working). Held money is never pulled.
 */
export async function pullWalletToLedger(client, vendorId, shortfall, { key, description }) {
  const need = round2(shortfall)
  if (!(need > 0)) return 0
  await lockSettlement(client, vendorId)
  const ledgerKey = `wpull:${key}`
  if ((await client.query('SELECT 1 FROM settlement_ledger WHERE idempotency_key = $1', [ledgerKey])).rows[0]) return 0
  const owner = await ownerUserId(client, vendorId)
  if (!owner) return 0
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`withdraw:${vendorId}`])
  const { rows: w } = await client.query('SELECT id, balance FROM wallets WHERE user_id = $1 FOR UPDATE', [owner])
  if (!w[0]) return 0
  const spendable = withdrawableOf(w[0].balance, await holdState(client, vendorId))
  const amt = round2(Math.min(need, spendable))
  if (!(amt > 0)) return 0
  const bal = await ledgerBalance(client, vendorId)
  await client.query(
    `INSERT INTO settlement_ledger (vendor_id, entry_type, amount, balance_after, reason, reason_code, reference_type, idempotency_key)
     VALUES ($1, 'ADJUSTMENT', $2, $3, $4, 'WALLET_PULL', 'WALLET', $5)`,
    [vendorId, amt, round2(bal + amt), `Taken from your wallet: ${description}`, ledgerKey])
  const after = await client.query('UPDATE wallets SET balance = balance - $1, updated_at = NOW() WHERE id = $2 RETURNING balance', [amt, w[0].id])
  await client.query(
    `INSERT INTO wallet_transactions (wallet_id, type, amount, description, reference_id, balance_after, sub_type, source_id)
     VALUES ($1, 'DEBIT', $2, $3, NULL, $4, 'WALLET_PULL', $5)`,
    [w[0].id, amt, description, after.rows[0].balance, crypto.randomUUID()])
  return amt
}

// ── Retail: release a parcel to the wallet once its return window is over ───────────────────────────────────────────

async function payoutBlockFor(sellerOrderId) {
  const { payoutBlocks } = await import('../order-overview/order-payout.service.js')
  const so = (await query('SELECT * FROM seller_orders WHERE id = $1', [sellerOrderId])).rows[0]
  if (!so) return null
  return { so, block: (await payoutBlocks([so]))[so.id] }
}

/** Releases ONE parcel to the vendor wallet when it is READY (delivered, window over, not on hold). Never throws. */
export async function releaseParcelIfReady(sellerOrderId, { actorId = null, force = false } = {}) {
  try {
    const from = await autoReleaseFrom()
    if (!from) return { released: false, reason: 'AUTO_RELEASE_OFF' }
    const found = await payoutBlockFor(sellerOrderId)
    if (!found) return { released: false, reason: 'NOT_FOUND' }
    const { so, block } = found
    if (!so.vendor_id) return { released: false, reason: 'NO_VENDOR' }
    if (!force && (!so.delivered_at || new Date(so.delivered_at) < new Date(from))) return { released: false, reason: 'BEFORE_SWITCH_ON' }
    if (block.state !== 'READY') return { released: false, reason: block.state }
    const net = Number(so.payable_to_seller)
    if (!(net > 0)) return { released: false, reason: 'NOTHING_TO_PAY' }
    const { VendorSettlementsService } = await import('../vendor-settlements/vendor-settlements.service.js')
    const payout = await new VendorSettlementsService().createPayout(so.vendor_id, {
      amount: net, notes: `Sale earnings for parcel ${so.seller_order_number}`, createdBy: actorId, sellerOrderId,
    })
    try {
      const { pingVendors } = await import('../../utils/vendor-live.js')
      pingVendors([so.vendor_id], {
        kind: 'wallet', push: true, title: `₹${Number(payout.amount).toLocaleString('en-IN')} added to your Dealkr wallet`,
        body: `Sale earnings for ${so.seller_order_number}.`, data: { event: 'wallet:credit', sellerOrderId },
      })
    } catch { /* a notification problem never undoes the credit */ }
    return { released: true, payoutId: payout.id, amount: Number(payout.amount) }
  } catch (err) {
    if (err.code === 'DUPLICATE' || err.code === 'NOTHING_TO_PAY' || err.code === 'NO_WALLET_OWNER') return { released: false, reason: err.code }
    logger.warn({ err: err.message, sellerOrderId }, 'releasing a parcel to the vendor wallet failed')
    return { released: false, reason: 'ERROR' }
  }
}

/** Sweeps every parcel that has become READY (cron + backfill). One failure never stops the rest. */
export async function releaseReadyParcels({ vendorId = null, limit = 500, dryRun = false } = {}) {
  const from = await autoReleaseFrom()
  if (!from) return { scanned: 0, released: 0, amount: 0, skipped: 'AUTO_RELEASE_OFF' }
  const { rows } = await query(
    `SELECT so.id, so.payable_to_seller FROM seller_orders so
      WHERE so.status IN ('DELIVERED', 'CLOSED') AND so.vendor_id IS NOT NULL AND so.delivered_at >= $1
        AND so.payable_to_seller > 0 AND COALESCE(so.payout_status, 'PENDING') NOT IN ('PAID', 'PROCESSING', 'ON_HOLD', 'REVERSED')
        AND ($2::uuid IS NULL OR so.vendor_id = $2)
        AND NOT EXISTS (SELECT 1 FROM seller_order_payouts lp JOIN settlement_payouts p ON p.id = lp.payout_id
                         WHERE lp.seller_order_id = so.id AND p.status IN ('PENDING', 'PROCESSING', 'PAID'))
      ORDER BY so.delivered_at LIMIT $3`, [from, vendorId, limit])
  let released = 0
  let amount = 0
  for (const r of rows) {
    if (dryRun) {
      const f = await payoutBlockFor(r.id)
      if (f?.block.state === 'READY') { released += 1; amount += Number(r.payable_to_seller) }
      continue
    }
    const out = await releaseParcelIfReady(r.id)
    if (out.released) { released += 1; amount += out.amount }
  }
  return { scanned: rows.length, released, amount: round2(amount), dryRun }
}

// ── Backfill (script only): move the lump of already-released settlement money into wallets ────────────────────────

/** Ledger balance that is NOT waiting for a return window = what the vendor could already move by hand. */
export async function releasableLedger(client, vendorId) {
  return Math.max(0, round2((await ledgerBalance(client, vendorId)) - (await pendingParcelAmount(client, vendorId))))
}

export async function backfillVendor(vendorId, { dryRun = true } = {}) {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await lockSettlement(client, vendorId)
    const amount = await releasableLedger(client, vendorId)
    if (dryRun || !(amount > 0)) { await client.query('ROLLBACK'); return { vendorId, amount, moved: 0 } }
    const out = await moveLedgerToWallet(client, vendorId, amount, {
      key: `backfill:v1:${vendorId}`, sourceId: crypto.randomUUID(), description: 'Earlier sales earnings moved to your wallet',
    })
    await client.query('COMMIT')
    return { vendorId, amount, moved: out?.credited || 0 }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

// ── What the vendor sees ──────────────────────────────────────────────────────────────────────────────────────────

export async function walletSummary(vendorId, userId) {
  const client = { query }
  const bal = Number((await query('SELECT balance FROM wallets WHERE user_id = $1', [userId])).rows[0]?.balance || 0)
  const hold = await holdState(client, vendorId)
  const ledger = await ledgerBalance(client, vendorId)
  const pending = await pendingParcelAmount(client, vendorId)
  return {
    balance: bal,
    held: hold.whole ? bal : Math.min(bal, hold.amount),
    withdrawable: withdrawableOf(bal, hold),
    onHold: hold.whole || hold.amount > 0,
    holdReason: hold.holds[0]?.reason || null,
    pending, // sales earnings waiting for the return window; they reach the wallet on their own
    // Below zero: money of returned cash orders the vendor still has. The next sales pay it back by themselves.
    owed: Math.max(0, round2(pending - ledger)),
    earnings: Math.max(0, round2(ledger - pending)), // older earnings still on the settlement side (movable by hand)
  }
}

/**
 * Sales that are delivered but not in the wallet yet: which order, what Dealkr takes, how much is coming and when.
 * Same dates and amounts as the automatic release (payoutBlocks), so nothing here can promise something else.
 */
export async function moneyOnHold(vendorId) {
  const from = await autoReleaseFrom()
  if (!from) return { total: 0, items: [] }
  const { rows } = await query(
    `SELECT so.*, o.order_number, o.payment_method, o.payment_plan,
            (SELECT json_agg(i.product_name ORDER BY i.created_at) FROM order_items i WHERE i.seller_order_id = so.id) AS products
       FROM seller_orders so JOIN orders o ON o.id = so.order_id
      WHERE so.vendor_id = $1 AND so.status IN ('DELIVERED', 'CLOSED') AND so.delivered_at >= $2
        AND EXISTS (SELECT 1 FROM settlement_ledger l WHERE l.seller_order_id = so.id)
        AND NOT EXISTS (SELECT 1 FROM seller_order_payouts lp JOIN settlement_payouts p ON p.id = lp.payout_id
                         WHERE lp.seller_order_id = so.id AND p.status IN ('PENDING', 'PROCESSING', 'PAID'))
      ORDER BY so.delivered_at LIMIT 200`, [vendorId, from])
  if (!rows.length) return { total: 0, items: [] }
  const { payoutBlocks } = await import('../order-overview/order-payout.service.js')
  const { ledgerLines } = await import('../wallet/wallet-explain.js')
  const blocks = await payoutBlocks(rows)
  const items = rows.map((so) => {
    const b = blocks[so.id]
    const names = so.products || []
    return {
      sellerOrderId: so.id, orderNumber: so.order_number, product: names[0] ? `${names[0]}${names.length > 1 ? ` +${names.length - 1} more` : ''}` : null,
      amount: round2(b.ledger.filter((l) => l.type !== 'PAYOUT').reduce((s, l) => s + l.amount, 0)),
      lines: ledgerLines(b.ledger.filter((l) => l.type !== 'PAYOUT').map((l) => ({ entry_type: l.type, amount: l.amount, reason: l.reason })), so.item_subtotal, Number(so.commission_rate) * 100),
      state: b.state, // RETURN_WINDOW | RETURN_OPEN | ON_HOLD | READY
      releaseOn: b.eligible_on, returnDays: b.window_days, holdReason: b.hold?.reason || null, returnId: b.open_return?.id || null,
    }
  })
  // A cash order the seller already holds the money of brings nothing: its commission is in "Lead fees and commission".
  const coming = items.filter((i) => i.amount > 0 || i.returnId)
  return { total: round2(coming.reduce((s, i) => s + Math.max(0, i.amount), 0)), items: coming }
}

// ── Admin: hold / release ─────────────────────────────────────────────────────────────────────────────────────────

/** Hold [amount] (or the whole wallet when amount is null) with a written reason. */
export async function placeHold(vendorId, { amount = null, reason }, actorId) {
  const text = String(reason || '').trim()
  if (text.length < 3) throw fail(400, 'Give a reason for the hold', 'REASON_REQUIRED')
  let amt = null
  if (amount != null && amount !== '') {
    amt = round2(amount)
    if (!Number.isFinite(amt) || amt <= 0) throw fail(400, 'Enter an amount greater than 0', 'VALIDATION')
  }
  const client = await getClient()
  try {
    await client.query('BEGIN')
    if (!(await client.query('SELECT 1 FROM vendors WHERE id = $1', [vendorId])).rows[0]) throw fail(404, 'Vendor not found', 'NOT_FOUND')
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`withdraw:${vendorId}`])
    const owner = await ownerUserId(client, vendorId)
    const bal = owner ? Number((await client.query('SELECT balance FROM wallets WHERE user_id = $1', [owner])).rows[0]?.balance || 0) : 0
    const cur = await holdState(client, vendorId)
    if (amt != null && round2(cur.amount + amt) > bal) {
      throw fail(409, `Only ₹${Math.max(0, round2(bal - cur.amount)).toFixed(2)} of the wallet is free to hold`, 'EXCEEDS_BALANCE')
    }
    const { rows } = await client.query(
      `INSERT INTO vendor_wallet_holds (vendor_id, amount, reason, created_by) VALUES ($1,$2,$3,$4) RETURNING *`, [vendorId, amt, text, actorId || null])
    await client.query(
      `INSERT INTO vendor_wallet_hold_log (hold_id, vendor_id, action, amount, reason, actor_id) VALUES ($1,$2,'HOLD',$3,$4,$5)`,
      [rows[0].id, vendorId, amt, text, actorId || null])
    await emitInTx(client, 'vendor_wallet_hold', { actor_user_id: actorId || null, target_type: 'vendor', target_id: vendorId, after: { holdId: rows[0].id, amount: amt, reason: text } })
    await client.query('COMMIT')
    return { id: rows[0].id, amount: amt, whole: amt == null }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export async function releaseHold(vendorId, holdId, { note = '' } = {}, actorId) {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`withdraw:${vendorId}`])
    const { rows } = await client.query(
      `UPDATE vendor_wallet_holds SET status = 'RELEASED', released_by = $3, released_at = NOW(), release_note = $4
        WHERE id = $1 AND vendor_id = $2 AND status = 'ACTIVE' RETURNING *`, [holdId, vendorId, actorId || null, String(note || '').trim() || null])
    if (!rows[0]) throw fail(409, 'This hold is already released or does not exist', 'INVALID_TRANSITION')
    await client.query(
      `INSERT INTO vendor_wallet_hold_log (hold_id, vendor_id, action, amount, reason, actor_id) VALUES ($1,$2,'RELEASE',$3,$4,$5)`,
      [holdId, vendorId, rows[0].amount, String(note || '').trim() || null, actorId || null])
    await emitInTx(client, 'vendor_wallet_hold_released', { actor_user_id: actorId || null, target_type: 'vendor', target_id: vendorId, after: { holdId, amount: rows[0].amount } })
    await client.query('COMMIT')
    return { id: holdId, released: true }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export async function listHolds(vendorId) {
  const { rows } = await query(
    `SELECT h.id, h.amount, h.reason, h.status, h.created_at, h.released_at, h.release_note, u.name AS created_by_name
       FROM vendor_wallet_holds h LEFT JOIN users u ON u.id = h.created_by
      WHERE h.vendor_id = $1 ORDER BY h.created_at DESC LIMIT 50`, [vendorId])
  return rows.map((h) => ({ ...h, amount: h.amount == null ? null : Number(h.amount) }))
}
