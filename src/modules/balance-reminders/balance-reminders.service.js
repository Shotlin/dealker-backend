/**
 * Payment reminders for unpaid partial-payment balances — B2B wholesale and B2C.
 *
 * One reminder = one atomic `UPDATE … RETURNING` on the order row that bumps `balance_reminder_count` and
 * `last_balance_reminder_at`. Only the caller whose UPDATE returns a row sends anything, so the hourly sweep and a
 * manual "Send reminder" tap can never both fire for the same window.
 *
 * Manual sends count towards `balance_reminder_count` but ignore the automatic cap (a person chasing a debt is not
 * throttled by the robot's limit). Manual sends are rate-limited to one per 6 hours per order; the sweep sends at most
 * one per 24 hours and stops after MAX_AUTO_REMINDERS.
 *
 * This module must not import config/bullmq.js (tests call the sweep directly, without Redis).
 *
 * @module modules/balance-reminders
 */
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { vendorUserIds } from '../../utils/vendor-live.js'

export const MAX_AUTO_REMINDERS = 5
export const AUTO_GAP_HOURS = 24
export const MANUAL_GAP_HOURS = 6
/** B2B: a dispatched order whose buyer has not confirmed receipt after this long is treated as received. */
export const B2B_DISPATCHED_GRACE_DAYS = 3
/** B2C: wait this long after delivery before nagging (the rider may still be collecting the cash). */
export const B2C_DELIVERY_GRACE_HOURS = 2

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
const err = (statusCode, message, code) => Object.assign(new Error(message), { statusCode, code })

// ── Eligibility (SQL fragments, alias `o`) ───────────────────────────────────────────────────────────────────────
/** B2B: balance owed to the seller, not yet paid, and the goods are with (or long since sent to) the buyer. */
const B2B_BASE = `o.balance_due > 0 AND o.balance_paid_at IS NULL`
const B2B_AUTO = `${B2B_BASE} AND (o.status = 'DELIVERED' OR (o.status = 'DISPATCHED' AND o.dispatched_at < NOW() - interval '${B2B_DISPATCHED_GRACE_DAYS} days'))`
const B2B_MANUAL = `${B2B_BASE} AND o.status IN ('DISPATCHED', 'DELIVERED')`

/** B2C: a part-paid order (the platform has the advance), balance still open. `payment_status` flips to PAID on collection. */
const B2C_BASE = `o.payment_plan = 'PARTIAL' AND o.payment_status = 'PARTIALLY_PAID' AND o.amount_due > 0 AND o.status NOT IN ('CANCELLED', 'REFUNDED')`
const B2C_DELIVERED = `(o.status = 'DELIVERED' OR o.delivered_at IS NOT NULL OR EXISTS (SELECT 1 FROM seller_orders so WHERE so.order_id = o.id AND so.status = 'DELIVERED'))`
const B2C_AUTO = `${B2C_BASE} AND ${B2C_DELIVERED} AND COALESCE(o.delivered_at, o.updated_at) < NOW() - interval '${B2C_DELIVERY_GRACE_HOURS} hours'`
const B2C_MANUAL = B2C_BASE

const KINDS = {
  B2B: { table: 'b2b_orders', auto: B2B_AUTO, manual: B2B_MANUAL, amount: 'balance_due' },
  B2C: { table: 'orders', auto: B2C_AUTO, manual: B2C_MANUAL, amount: 'amount_due' },
}

/** Atomically take the next reminder slot of an order. Returns the updated row, or null when it is not due / throttled. */
async function claim(kind, orderId, { eligible, gapHours, cap, extra = '', params = [] }) {
  const k = KINDS[kind]
  const { rows } = await query(
    `UPDATE ${k.table} o SET balance_reminder_count = o.balance_reminder_count + 1, last_balance_reminder_at = NOW()
      WHERE o.id = $1 AND ${eligible} ${extra}
        AND (o.last_balance_reminder_at IS NULL OR o.last_balance_reminder_at < NOW() - interval '${gapHours} hours')
        AND o.balance_reminder_count < $2
      RETURNING o.*`, [orderId, cap, ...params])
  return rows[0] || null
}

// ── Delivery of the reminder ─────────────────────────────────────────────────────────────────────────────────────
let notifSvc = null
async function notifications() {
  if (notifSvc) return notifSvc
  const { NotificationsService } = await import('../notifications/notifications.service.js')
  const { NotificationsRepository } = await import('../notifications/notifications.repository.js')
  notifSvc = new NotificationsService(new NotificationsRepository(), null)
  return notifSvc
}

async function notifyUsers(userIds, { title, body, type, data, app }) {
  if (!userIds.length) return
  const n = await notifications()
  const results = await Promise.allSettled(userIds.map((id) => n.sendNotification(id, { title, body, type, data, app })))
  for (const r of results) if (r.status === 'rejected') logger.warn({ err: r.reason?.message, type }, 'Balance reminder notification failed')
}

async function alertAdmin(kind, row, { amount, count, severity = null, source = null }) {
  const label = kind === 'B2B' ? 'B2B' : 'B2C'
  const last = count >= MAX_AUTO_REMINDERS
  await query(
    `SELECT emit_admin_alert($1, $2, $3, $4, $5, $6, $7, NULL, $8)`,
    [`BALANCE_REMINDER_${label}`,
      `Balance unpaid · ${label} · ${inr(amount)}`,
      `${row.order_number} · reminder ${count}${last ? ' (final automatic reminder)' : ''}${source ? ` · sent by ${source}` : ''}`,
      kind === 'B2B' ? 'b2b_order' : 'order', String(row.id),
      kind === 'B2B' ? '/orders/b2b' : `/orders/${row.id}`,
      `balance-reminder:${kind.toLowerCase()}:${row.id}:${count}`,
      severity || (last ? 'CRITICAL' : null)])
}

async function deliverB2B(row, { source }) {
  const amount = Number(row.balance_due)
  const data = { orderId: row.id, kind: 'B2B_BALANCE_REMINDER' }
  if (row.buyer_vendor_id) {
    await notifyUsers(await vendorUserIds([row.buyer_vendor_id]), {
      title: 'Balance payment due',
      body: `Balance of ${inr(amount)} due for ${row.order_number}. Pay it in the app now.`,
      type: 'B2B', data, app: 'vendor',
    })
  }
  await notifyUsers(await vendorUserIds([row.seller_vendor_id]), {
    title: 'Buyer balance unpaid',
    body: `Buyer has not yet paid the balance of ${inr(amount)} for ${row.order_number}.`,
    type: 'B2B', data, app: 'vendor',
  })
  const count = row.balance_reminder_count
  if (count === 1 || count >= MAX_AUTO_REMINDERS || source === 'SELLER') await alertAdmin('B2B', row, { amount, count, source: source === 'SELLER' ? 'seller' : null })
}

async function deliverB2C(row, { source }) {
  const amount = Number(row.amount_due)
  const data = { orderId: row.id, kind: 'ORDER_BALANCE_REMINDER' }
  if (row.customer_id) {
    await notifyUsers([row.customer_id], {
      title: 'Balance payment due',
      body: `Balance of ${inr(amount)} is due for order ${row.order_number}. Pay it in the app now.`,
      type: 'ORDER_BALANCE_REMINDER', data, app: 'customer',
    })
  }
  const vendors = (await query(`SELECT DISTINCT vendor_id FROM seller_orders WHERE order_id = $1 AND vendor_id IS NOT NULL AND status <> 'CANCELLED'`, [row.id])).rows.map((r) => r.vendor_id)
  await notifyUsers(await vendorUserIds(vendors), {
    title: 'Customer balance unpaid',
    body: `Customer has not yet paid the balance of ${inr(amount)} for order ${row.order_number}.`,
    type: 'ORDER_BALANCE_REMINDER', data, app: 'vendor',
  })
  const count = row.balance_reminder_count
  if (count === 1 || count >= MAX_AUTO_REMINDERS || source === 'SELLER') await alertAdmin('B2C', row, { amount, count })
}

const DELIVER = { B2B: deliverB2B, B2C: deliverB2C }
const amountOf = (kind, row) => Number(kind === 'B2B' ? row.balance_due : row.amount_due)

// ── Hourly sweep ─────────────────────────────────────────────────────────────────────────────────────────────────
/** Remind every order that is due one. Safe to run any number of times: each order is claimed atomically. */
export async function sweepBalanceReminders() {
  const out = { b2b: 0, b2c: 0, failed: 0 }
  for (const kind of ['B2B', 'B2C']) {
    const k = KINDS[kind]
    const { rows } = await query(
      `SELECT o.id FROM ${k.table} o WHERE ${k.auto}
          AND o.balance_reminder_count < $1
          AND (o.last_balance_reminder_at IS NULL OR o.last_balance_reminder_at < NOW() - interval '${AUTO_GAP_HOURS} hours')
        ORDER BY o.last_balance_reminder_at NULLS FIRST LIMIT 500`, [MAX_AUTO_REMINDERS])
    for (const { id } of rows) {
      try {
        const row = await claim(kind, id, { eligible: k.auto, gapHours: AUTO_GAP_HOURS, cap: MAX_AUTO_REMINDERS })
        if (!row) continue
        await DELIVER[kind](row, { source: 'AUTO' })
        out[kind.toLowerCase()] += 1
      } catch (e) {
        out.failed += 1
        logger.warn({ err: e.message, orderId: id, kind }, 'Balance reminder failed')
      }
    }
  }
  if (out.b2b || out.b2c || out.failed) logger.info({ action: 'balance_reminders_swept', ...out }, 'Balance reminders sent')
  return out
}

// ── Manual "Send reminder" ───────────────────────────────────────────────────────────────────────────────────────
/**
 * @param {'B2B'|'B2C'} kind
 * @param {{sellerVendorId?: string, adminShopId?: string|null}} scope
 *   sellerVendorId: caller is that seller (must own the B2B order). Omit for an admin.
 *   adminShopId: the admin's selected shop (B2C), checked like the other admin order actions.
 */
export async function remindBalance(kind, orderId, { sellerVendorId = null, adminShopId = null } = {}) {
  const k = KINDS[kind]
  const cur = (await query(`SELECT * FROM ${k.table} WHERE id = $1`, [orderId])).rows[0]
  if (!cur || (sellerVendorId && cur.seller_vendor_id !== sellerVendorId)) throw err(404, 'Order not found', 'NOT_FOUND')
  if (kind === 'B2C' && adminShopId && cur.shop_id && cur.shop_id !== adminShopId) throw err(403, 'This order belongs to a different shop', 'CROSS_SHOP_ACCESS_DENIED')

  const row = await claim(kind, orderId, { eligible: k.manual, gapHours: MANUAL_GAP_HOURS, cap: 1_000_000 })
  if (!row) {
    const due = (await query(`SELECT o.id FROM ${k.table} o WHERE o.id = $1 AND ${k.manual}`, [orderId])).rows[0]
    if (!due) throw err(409, 'There is no unpaid balance to remind about on this order.', 'NOTHING_DUE')
    const mins = Math.max(1, Math.ceil(MANUAL_GAP_HOURS * 60 - (Date.now() - new Date(cur.last_balance_reminder_at).getTime()) / 60000))
    const wait = mins >= 60 ? `${Math.ceil(mins / 60)} hour(s)` : `${mins} minute(s)`
    throw err(409, `A reminder was already sent recently. You can send another in about ${wait}.`, 'REMINDER_RATE_LIMITED')
  }
  await DELIVER[kind](row, { source: sellerVendorId ? 'SELLER' : 'ADMIN' })
  return { orderId: row.id, balanceDue: amountOf(kind, row), balanceReminderCount: row.balance_reminder_count, lastBalanceReminderAt: row.last_balance_reminder_at }
}
