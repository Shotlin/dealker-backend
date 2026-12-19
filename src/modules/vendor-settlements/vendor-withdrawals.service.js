/**
 * Vendor wallet withdrawals — the vendor OWNER saves a bank account, asks to withdraw part of the wallet, an admin
 * approves with the bank transfer reference (UTR) or rejects.
 *
 * Money rule: the wallet is debited when the request is made (so the same rupee cannot be requested twice) and credited
 * back if the request is rejected or cancelled. Each move is a wallet_transactions row that the database allows only once
 * per withdrawal (uq_wallet_tx_payout_withdrawal), and every status change is a conditional UPDATE from REQUESTED, so a
 * double click or two admins acting together can only win once.
 *
 * @module modules/vendor-settlements/vendor-withdrawals.service
 */

import { query, getClient } from '../../config/database.js'
import { holdState, withdrawableOf } from '../vendor-wallet/vendor-money.js'

const fail = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code })
const round2 = (x) => Number(Number(x).toFixed(2))
export const MIN_WITHDRAWAL = 100
export const MAX_WITHDRAWAL = 500000

export const maskAccount = (n) => (n ? `${'•'.repeat(Math.max(0, String(n).length - 4))}${String(n).slice(-4)}` : null)

function present(r, { full = false } = {}) {
  return {
    id: r.id, withdrawal_number: r.withdrawal_number, amount: Number(r.amount), status: r.status,
    bank: { holder_name: r.holder_name, account_number: full ? r.account_number : maskAccount(r.account_number), ifsc: r.ifsc, bank_name: r.bank_name },
    utr_number: r.utr_number || null,
    admin_note: r.admin_note || null,
    requested_at: r.created_at, reviewed_at: r.reviewed_at,
    ...(r.vendor_name ? { vendor_id: r.vendor_id, vendor_name: r.vendor_name } : {}),
  }
}

export class VendorWithdrawalsService {
  /** True only for an active VENDOR_OWNER of this vendor. Operators and customers are refused. */
  async isOwner(userId, vendorId) {
    if (!userId || !vendorId) return false
    const { rows } = await query(
      `SELECT 1 FROM vendor_users WHERE user_id = $1 AND vendor_id = $2 AND role = 'VENDOR_OWNER' AND is_active AND deleted_at IS NULL`,
      [userId, vendorId])
    return !!rows[0]
  }

  async getBankAccount(vendorId, { full = false } = {}) {
    const { rows } = await query(`SELECT * FROM vendor_bank_accounts WHERE vendor_id = $1`, [vendorId])
    const r = rows[0]
    if (!r) return null
    return { holder_name: r.holder_name, account_number: full ? r.account_number : maskAccount(r.account_number), ifsc: r.ifsc, bank_name: r.bank_name, updated_at: r.updated_at }
  }

  async saveBankAccount(vendorId, userId, body = {}) {
    const holder = String(body.holderName || '').trim()
    const acct = String(body.accountNumber || '').replace(/\s+/g, '')
    const ifsc = String(body.ifsc || '').trim().toUpperCase()
    const bank = String(body.bankName || '').trim() || null
    if (holder.length < 2 || holder.length > 120) throw fail(422, 'Enter the account holder name', 'VALIDATION')
    if (!/^\d{9,18}$/.test(acct)) throw fail(422, 'Account number must be 9 to 18 digits', 'VALIDATION')
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw fail(422, 'Enter a valid 11-character IFSC code', 'VALIDATION')
    if (bank && bank.length > 120) throw fail(422, 'Bank name is too long', 'VALIDATION')
    await query(
      `INSERT INTO vendor_bank_accounts (vendor_id, holder_name, account_number, ifsc, bank_name, updated_by)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (vendor_id) DO UPDATE SET holder_name = EXCLUDED.holder_name, account_number = EXCLUDED.account_number,
         ifsc = EXCLUDED.ifsc, bank_name = EXCLUDED.bank_name, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [vendorId, holder, acct, ifsc, bank, userId])
    return this.getBankAccount(vendorId)
  }

  async walletBalance(userId) {
    const { rows } = await query(`SELECT balance FROM wallets WHERE user_id = $1`, [userId])
    return Number(rows[0]?.balance || 0)
  }

  async list(vendorId, { status = '', page = 1, limit = 20 } = {}) {
    const lim = Math.min(100, Math.max(1, Number(limit) || 20))
    const pg = Math.max(1, Number(page) || 1)
    const params = [vendorId]
    let where = 'WHERE w.vendor_id = $1'
    const st = String(status || '').toUpperCase()
    if (['REQUESTED', 'PAID', 'REJECTED', 'CANCELLED'].includes(st)) { params.push(st); where += ` AND w.status = $${params.length}` }
    const [{ rows }, { rows: agg }] = await Promise.all([
      query(`SELECT w.* FROM vendor_withdrawals w ${where} ORDER BY w.created_at DESC, w.id DESC LIMIT ${lim} OFFSET ${(pg - 1) * lim}`, params),
      query(`SELECT COALESCE(SUM(amount) FILTER (WHERE status = 'PAID'), 0) AS paid, COALESCE(SUM(amount) FILTER (WHERE status = 'REQUESTED'), 0) AS pending
               FROM vendor_withdrawals WHERE vendor_id = $1`, [vendorId]),
    ])
    return { data: rows.map((r) => present(r)), summary: { withdrawn: Number(agg[0].paid), pending: Number(agg[0].pending) }, pagination: { page: pg, limit: lim } }
  }

  async request(vendorId, userId, { amount, idempotencyKey = null } = {}) {
    const value = Number(amount)
    if (!Number.isFinite(value) || value <= 0) throw fail(422, 'Enter an amount', 'VALIDATION')
    const amt = round2(value)
    if (amt !== value) throw fail(422, 'Amount can have at most 2 decimal places', 'VALIDATION')
    if (amt < MIN_WITHDRAWAL) throw fail(422, `Minimum withdrawal is ₹${MIN_WITHDRAWAL}`, 'VALIDATION')
    if (amt > MAX_WITHDRAWAL) throw fail(422, `Maximum withdrawal is ₹${MAX_WITHDRAWAL.toLocaleString('en-IN')}`, 'VALIDATION')
    const key = idempotencyKey ? String(idempotencyKey).slice(0, 80) : null

    const client = await getClient()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`withdraw:${vendorId}`])
      if (key) {
        const { rows } = await client.query(`SELECT * FROM vendor_withdrawals WHERE vendor_id = $1 AND idempotency_key = $2`, [vendorId, key])
        if (rows[0]) { await client.query('ROLLBACK'); return { replayed: true, ...present(rows[0]) } }
      }
      const { rows: bank } = await client.query(`SELECT * FROM vendor_bank_accounts WHERE vendor_id = $1`, [vendorId])
      if (!bank[0]) throw fail(409, 'Add your bank account details first', 'BANK_ACCOUNT_REQUIRED')
      // A vendor-wide payout hold (no parcel) still freezes everything; a hold on one parcel only stops that parcel's release.
      const { rows: holds } = await client.query('SELECT 1 FROM settlement_holds WHERE vendor_id = $1 AND is_active = TRUE AND seller_order_id IS NULL LIMIT 1', [vendorId])
      if (holds[0]) throw fail(409, 'Your payments are on hold. Contact support.', 'SETTLEMENT_HOLD')

      const { rows: w } = await client.query('SELECT id, balance FROM wallets WHERE user_id = $1 FOR UPDATE', [userId])
      if (!w[0] || Number(w[0].balance) < amt) {
        throw Object.assign(fail(402, 'Not enough balance in your wallet', 'INSUFFICIENT_BALANCE'), { balance: Number(w[0]?.balance || 0) })
      }
      // Money Dealkr has put on hold cannot be withdrawn (admin holds are taken under this same lock).
      const hold = await holdState(client, vendorId)
      const free = withdrawableOf(w[0].balance, hold)
      if (free < amt) {
        throw Object.assign(fail(409, hold.whole ? 'Your wallet is on hold. Contact support.' : `₹${hold.amount.toFixed(2)} of your wallet is on hold, so you can withdraw up to ₹${free.toFixed(2)}.`, 'WALLET_HOLD'), { balance: free })
      }
      const { rows: n } = await client.query(`SELECT nextval('vendor_withdrawal_seq') AS n`)
      const number = `WD-${String(n[0].n).padStart(6, '0')}`
      const { rows: ins } = await client.query(
        `INSERT INTO vendor_withdrawals (withdrawal_number, vendor_id, user_id, amount, holder_name, account_number, ifsc, bank_name, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [number, vendorId, userId, amt, bank[0].holder_name, bank[0].account_number, bank[0].ifsc, bank[0].bank_name, key])
      const after = await client.query('UPDATE wallets SET balance = balance - $1, updated_at = NOW() WHERE id = $2 RETURNING balance', [amt, w[0].id])
      await client.query(
        `INSERT INTO wallet_transactions (wallet_id, type, amount, description, reference_id, balance_after, sub_type, source_id)
         VALUES ($1,'DEBIT',$2,$3,$4,$5,'WITHDRAWAL',$6)`,
        [w[0].id, amt, `Withdrawal ${number}`, number, after.rows[0].balance, ins[0].id])
      await client.query('COMMIT')
      return { ...present(ins[0]), wallet_balance: Number(after.rows[0].balance) }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  /** REQUESTED → CANCELLED (owner) or REJECTED (admin); the held money goes back to the wallet exactly once. */
  async #release(id, { to, actorId, note, vendorId = null }) {
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const { rows } = await client.query(
        `UPDATE vendor_withdrawals SET status = $2, admin_note = $3, reviewed_by = $4, reviewed_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND status = 'REQUESTED' AND ($5::uuid IS NULL OR vendor_id = $5) RETURNING *`,
        [id, to, note || null, actorId || null, vendorId])
      if (!rows[0]) {
        const { rows: cur } = await client.query(`SELECT status, vendor_id FROM vendor_withdrawals WHERE id = $1`, [id])
        if (!cur[0] || (vendorId && cur[0].vendor_id !== vendorId)) throw fail(404, 'Withdrawal not found', 'NOT_FOUND')
        throw fail(409, `This withdrawal is already ${cur[0].status}`, 'INVALID_TRANSITION')
      }
      const w = rows[0]
      const { rows: wal } = await client.query('SELECT id FROM wallets WHERE user_id = $1 FOR UPDATE', [w.user_id])
      const after = await client.query('UPDATE wallets SET balance = balance + $1, updated_at = NOW() WHERE id = $2 RETURNING balance', [w.amount, wal[0].id])
      await client.query(
        `INSERT INTO wallet_transactions (wallet_id, type, amount, description, reference_id, balance_after, sub_type, source_id)
         VALUES ($1,'CREDIT',$2,$3,$4,$5,'WITHDRAWAL_REFUND',$6)`,
        [wal[0].id, w.amount, `Withdrawal ${w.withdrawal_number} ${to === 'REJECTED' ? 'rejected' : 'cancelled'}`, w.withdrawal_number, after.rows[0].balance, w.id])
      await client.query('COMMIT')
      return present(w)
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }

  cancel(vendorId, id, actorId) { return this.#release(id, { to: 'CANCELLED', actorId, vendorId }) }

  reject(id, { reason }, actorId) {
    const note = String(reason || '').trim()
    if (note.length < 3) throw fail(400, 'Give a reason for rejecting', 'VALIDATION')
    return this.#release(id, { to: 'REJECTED', actorId, note })
  }

  /** Admin: REQUESTED → PAID with the bank reference. Money already left the wallet at request time. */
  async approve(id, { utrNumber, note }, actorId) {
    const utr = String(utrNumber || '').trim()
    if (!/^[A-Za-z0-9\-/]{6,40}$/.test(utr)) throw fail(400, 'Enter the bank transfer reference (UTR), 6 to 40 letters or digits', 'VALIDATION')
    const { rows } = await query(
      `UPDATE vendor_withdrawals SET status = 'PAID', utr_number = $2, admin_note = $3, reviewed_by = $4, reviewed_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND status = 'REQUESTED' RETURNING *`,
      [id, utr, String(note || '').trim() || null, actorId || null])
    if (rows[0]) return present(rows[0], { full: true })
    const { rows: cur } = await query(`SELECT status FROM vendor_withdrawals WHERE id = $1`, [id])
    if (!cur[0]) throw fail(404, 'Withdrawal not found', 'NOT_FOUND')
    throw fail(409, `This withdrawal is already ${cur[0].status}`, 'INVALID_TRANSITION')
  }

  /** Admin: every vendor's requests with full bank details. */
  async adminList({ status = '', page = 1, limit = 20 } = {}) {
    const lim = Math.min(100, Math.max(1, Number(limit) || 20))
    const pg = Math.max(1, Number(page) || 1)
    const params = []
    let where = ''
    const st = String(status || '').toUpperCase()
    if (['REQUESTED', 'PAID', 'REJECTED', 'CANCELLED'].includes(st)) { params.push(st); where = `WHERE w.status = $1` }
    const { rows } = await query(
      `SELECT w.*, v.name AS vendor_name FROM vendor_withdrawals w JOIN vendors v ON v.id = w.vendor_id ${where}
        ORDER BY (w.status = 'REQUESTED') DESC, w.created_at DESC LIMIT ${lim} OFFSET ${(pg - 1) * lim}`, params)
    return { data: rows.map((r) => present(r, { full: true })), pagination: { page: pg, limit: lim } }
  }
}
