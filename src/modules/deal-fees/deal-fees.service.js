/**
 * Dealkr lead fees and commissions on the deals a vendor wins (sell, repair, bulk repair).
 *
 *  - Demand deals: the seller whose offer the buying vendor accepts is the one charged (deal = the order).
 *  - When a customer accepts a vendor, `createCharge` records the lead fee and copies the commission rules
 *    onto the deal (rate snapshot). No row is written while the section is off, so old deals are never locked.
 *  - A vendor is "locked" out of a deal while the section is on and its lead fee is unpaid: no customer
 *    contact details, and no step that moves the deal.
 *  - When the deal completes, `reconcile` turns the snapshot into a commission due.
 *
 * @module modules/deal-fees/deal-fees.service
 */
import { getClient, query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { pingVendors } from '../../utils/vendor-live.js'
import { cleanSlabs, commissionFor, commissionTotal, leadFee, scaleTo } from './deal-fees.engine.js'
import { WalletRepository } from '../wallet/wallet.repository.js'

const walletRepo = new WalletRepository()

export const SECTIONS = ['SELL', 'REPAIR', 'BULK_REPAIR', 'AUCTION', 'DEMAND']
export const SECTION_LABEL = { SELL: 'Sell requests', REPAIR: 'Repair requests', BULK_REPAIR: 'Bulk repair', AUCTION: 'Auctions', DEMAND: 'Demand (vendor to vendor)', PRODUCT: 'Product orders' }

export class DealFeeError extends Error {
  constructor(code, message, statusCode = 400, details = {}) {
    super(message)
    this.code = code
    this.statusCode = statusCode
    this.details = details
  }
}

const num = (v) => (v == null ? null : Number(v))
const iso = (d) => (d ? new Date(d).toISOString() : null)
const inr = (n) => `₹${Number(n).toLocaleString('en-IN')}`
const run = (client) => (client ? client.query.bind(client) : query)

export async function tx(fn) {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    const out = await fn(client)
    await client.query('COMMIT')
    return out
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

// ── settings ────────────────────────────────────────────────────────────

const settingView = (r) => ({
  section: r.section, label: SECTION_LABEL[r.section], enabled: r.enabled,
  leadSlabs: r.lead_slabs, commissionSlabs: r.commission_slabs, leadCap: num(r.lead_cap), graceDays: r.grace_days,
  updatedAt: iso(r.updated_at),
})

export async function getSettings() {
  const { rows } = await query('SELECT * FROM deal_fee_settings')
  return SECTIONS.map((s) => rows.find((r) => r.section === s)).filter(Boolean).map(settingView)
}

export async function sectionSetting(section, client = null) {
  const { rows } = await run(client)('SELECT * FROM deal_fee_settings WHERE section = $1', [section])
  return rows[0] ? settingView(rows[0]) : null
}

export async function sectionOn(section, client = null) {
  return Boolean((await sectionSetting(section, client))?.enabled)
}

export async function updateSettings(actorId, section, input = {}) {
  if (!SECTIONS.includes(section)) throw new DealFeeError('NOT_FOUND', 'Unknown section', 404)
  const cur = await sectionSetting(section)
  if (!cur) throw new DealFeeError('NOT_FOUND', 'Settings not found — run the database migration', 404)
  const fail = (m) => new DealFeeError('VALIDATION', m, 422)
  const lead = section === 'AUCTION' ? [] : input.leadSlabs !== undefined ? cleanSlabs(input.leadSlabs, 'lead', fail) : cur.leadSlabs
  const comm = input.commissionSlabs !== undefined ? cleanSlabs(input.commissionSlabs, 'commission', fail) : cur.commissionSlabs
  const enabled = input.enabled !== undefined ? input.enabled === true : cur.enabled
  if (enabled && section === 'AUCTION' && !comm.length) throw fail('Add a commission before turning this on')
  let cap = input.leadCap !== undefined ? input.leadCap : cur.leadCap
  cap = cap === null || cap === '' ? null : Number(cap)
  if (cap !== null && !(cap >= 0 && cap <= 10_000_000)) throw fail('The lead fee limit must be zero or more')
  const grace = input.graceDays !== undefined ? Number(input.graceDays) : cur.graceDays
  if (!Number.isInteger(grace) || grace < 0 || grace > 90) throw fail('Days to pay must be between 0 and 90')
  await query(
    `UPDATE deal_fee_settings SET enabled = $2, lead_slabs = $3::jsonb, commission_slabs = $4::jsonb, lead_cap = $5, grace_days = $6,
            updated_by = $7, updated_at = NOW() WHERE section = $1`,
    [section, enabled, JSON.stringify(lead), JSON.stringify(comm), cap, grace, actorId || null])
  logger.info({ section, enabled, by: actorId }, 'deal fee settings updated')
  return sectionSetting(section)
}

/** Auction commission set on the dashboard, or null when that override is off (the commission rules then apply). */
export async function auctionCommission(client, amount) {
  const s = await sectionSetting('AUCTION', client)
  return s?.enabled ? commissionFor(s.commissionSlabs, amount) : null
}

// ── charges ─────────────────────────────────────────────────────────────

export async function addEvent(client, chargeId, action, amount = 0, actorId = null, note = null) {
  await run(client)('INSERT INTO deal_charge_events (charge_id, action, amount, actor_id, note) VALUES ($1,$2,$3,$4,$5)',
    [chargeId, action, amount, actorId, note ? String(note).slice(0, 500) : null])
}

/**
 * Call inside the transaction that gives a deal to a vendor. Returns the charge, or null when the section is off.
 * Any other vendor's open charge on the same deal is closed.
 */
export async function createCharge(client, { section, dealId, vendorId, code, title, amount, deviceAmounts = null }) {
  await client.query(
    `UPDATE deal_charges SET cancelled_at = NOW(), commission_status = CASE WHEN commission_status = 'PENDING' THEN 'NONE' ELSE commission_status END, updated_at = NOW()
      WHERE deal_id = $1 AND vendor_id <> $2 AND cancelled_at IS NULL`, [dealId, vendorId])
  const s = await sectionSetting(section, client)
  if (!s?.enabled) return null
  const perDevice = section === 'BULK_REPAIR' && deviceAmounts ? Object.values(deviceAmounts) : null
  const fee = leadFee(s.leadSlabs, Number(amount), { deviceAmounts: perDevice, cap: s.leadCap })
  const rules = { commissionSlabs: s.commissionSlabs, graceDays: s.graceDays }
  const { rows } = await client.query(
    `INSERT INTO deal_charges (section, deal_id, vendor_id, deal_code, title, accepted_amount, device_amounts, rules, lead_fee, lead_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10)
     ON CONFLICT (deal_id, vendor_id) DO UPDATE SET cancelled_at = NULL,
       commission_status = CASE WHEN deal_charges.commission_status = 'NONE' THEN 'PENDING' ELSE deal_charges.commission_status END, updated_at = NOW()
     RETURNING *`,
    [section, dealId, vendorId, code, String(title || '').slice(0, 200), amount, JSON.stringify(deviceAmounts || {}), JSON.stringify(rules), fee, fee > 0 ? 'DUE' : 'FREE'])
  return rows[0]
}

/** The charges that currently lock their deal for this vendor, keyed by deal id. */
export async function lockedDeals(dealIds, vendorId) {
  if (!vendorId || !dealIds.length) return new Map()
  const { rows } = await query(
    `SELECT c.* FROM deal_charges c JOIN deal_fee_settings s ON s.section = c.section
      WHERE c.deal_id = ANY($1::uuid[]) AND c.vendor_id = $2 AND c.lead_status = 'DUE' AND c.cancelled_at IS NULL AND s.enabled`,
    [dealIds, vendorId])
  return new Map(rows.map((r) => [r.deal_id, r]))
}

export const lockedCharge = async (dealId, vendorId) => (await lockedDeals([dealId], vendorId)).get(dealId) || null

export const lockMessage = (fee) => `Pay the ${inr(fee)} lead fee to see the customer and continue. No Pay button? Update the Dealkr vendor app.`

export async function assertUnlocked(dealId, vendorId) {
  const c = await lockedCharge(dealId, vendorId)
  if (c) throw new DealFeeError('LEAD_FEE_REQUIRED', lockMessage(c.lead_fee), 409, { chargeId: c.id, fee: num(c.lead_fee) })
}

/** The customer's side of the same lock: its chosen vendor has not paid yet, so there is nothing to do but wait. */
export const awaitingVendor = async (dealId, vendorId) => Boolean(vendorId && await lockedCharge(dealId, vendorId))

/**
 * Same question for a page of deals at once: `[{ id, vendorId }]` → the Set of deal ids whose chosen vendor
 * has not paid its lead fee yet (used to hide the vendor from the customer on list screens).
 */
export async function awaitingDeals(deals) {
  const list = (deals || []).filter((d) => d.id && d.vendorId)
  if (!list.length) return new Set()
  const { rows } = await query(
    `SELECT c.deal_id FROM deal_charges c JOIN deal_fee_settings s ON s.section = c.section
      WHERE c.deal_id = ANY($1::uuid[]) AND c.vendor_id = ANY($2::uuid[]) AND c.lead_status = 'DUE' AND c.cancelled_at IS NULL AND s.enabled`,
    [list.map((d) => d.id), [...new Set(list.map((d) => d.vendorId))]])
  const byDeal = new Map(list.map((d) => [d.id, d.vendorId]))
  const out = new Set()
  for (const r of rows) out.add(r.deal_id)
  // a charge of another vendor on the same deal must not count (only the chosen vendor's lock matters)
  const { rows: mine } = await query(
    `SELECT c.deal_id, c.vendor_id FROM deal_charges c WHERE c.deal_id = ANY($1::uuid[]) AND c.lead_status = 'DUE' AND c.cancelled_at IS NULL`, [list.map((d) => d.id)])
  for (const m of mine) if (byDeal.get(m.deal_id) !== m.vendor_id) out.delete(m.deal_id)
  return out
}

// ── automatic lead-fee refund ───────────────────────────────────────────

/** A repair that ends this way ended because the customer cancelled or declined it (or Dealkr refused it): the paid lead fee goes back. */
const REFUND_EVENTS = ['CANCELLED', 'ESTIMATE_REJECTED', 'REJECTED']

/**
 * Only deals that ended AT OR AFTER this moment are refunded — the owner asked for refunds from now on, so older cancelled
 * deals are never paid out by the sweep. Override with LEAD_REFUND_FROM (an ISO date); read on every run so tests can move it.
 */
const REFUND_FROM_DEFAULT = '2026-12-18T13:30:00Z'
export const refundFrom = () => {
  const d = new Date(process.env.LEAD_REFUND_FROM || REFUND_FROM_DEFAULT)
  return Number.isNaN(d.getTime()) ? new Date(REFUND_FROM_DEFAULT) : d
}

/** The wallet that paid a lead fee (the user who paid it), or the shop's owner login when that is not on record. */
async function feeWalletOwner(chargeId, vendorId) {
  const { rows: ev } = await query(
    `SELECT actor_id FROM deal_charge_events WHERE charge_id = $1 AND action = 'LEAD_PAID' AND actor_id IS NOT NULL ORDER BY id DESC LIMIT 1`, [chargeId])
  if (ev[0]?.actor_id) return ev[0].actor_id
  const { rows } = await query(
    `SELECT user_id FROM vendor_users WHERE vendor_id = $1 AND is_active AND deleted_at IS NULL ORDER BY created_at LIMIT 1`, [vendorId])
  return rows[0]?.user_id || null
}

/** Give one paid lead fee back to the vendor's Dealkr wallet. Runs once: the status flips PAID → REFUNDED in the same transaction as the credit. */
async function refundOne(chargeId) {
  const { rows: pre } = await query('SELECT vendor_id, lead_status FROM deal_charges WHERE id = $1', [chargeId])
  if (!pre[0] || pre[0].lead_status !== 'PAID') return null
  const userId = await feeWalletOwner(chargeId, pre[0].vendor_id)
  if (!userId) throw new Error('no wallet owner found for the vendor')
  await walletRepo.getOrCreate(userId)
  const done = await tx(async (client) => {
    const { rows: [c] } = await client.query('SELECT * FROM deal_charges WHERE id = $1 FOR UPDATE', [chargeId])
    if (!c || c.lead_status !== 'PAID' || !(Number(c.lead_fee) > 0)) return null
    const wallet = await walletRepo.getForUpdate(client, userId)
    if (!wallet) throw new Error('wallet missing')
    await client.query(`UPDATE deal_charges SET lead_status = 'REFUNDED', updated_at = NOW() WHERE id = $1`, [chargeId])
    await walletRepo.credit(client, wallet.id, Number(c.lead_fee), `Dealkr lead fee refunded ${c.deal_code}`.slice(0, 200), chargeId, { subType: 'REFUND', sourceId: chargeId })
    await addEvent(client, chargeId, 'LEAD_REFUNDED', c.lead_fee, null, 'The repair was cancelled or the price declined — refunded to the Dealkr wallet')
    return { vendorId: c.vendor_id, code: c.deal_code, fee: Number(c.lead_fee), dealId: c.deal_id }
  })
  if (done) {
    pingVendors([done.vendorId], {
      kind: 'fees', push: true, title: `Lead fee refunded: ${inr(done.fee)}`,
      body: `${done.code} was cancelled or the customer declined the price. ${inr(done.fee)} is back in your Dealkr wallet.`,
      data: { event: 'fees:lead_refunded', chargeId, dealId: done.dealId },
    })
  }
  return done
}

/**
 * Refund every paid lead fee of a repair deal that ended without the work (customer cancelled, declined the price, or
 * Dealkr rejected it) from refundFrom() onward. Safe to run any number of times: a refunded fee is never refunded again. Never throws.
 */
export async function refundLeads({ vendorId = null, dealId = null } = {}) {
  try {
    // Keyed off the cancel / decline EVENT (not the request's current status): a declined job moves on to "ready for delivery" and
    // "completed", and a refund that failed the first time must still be retried then. Deals that ended before refundFrom() are left alone.
    const { rows } = await query(
      `SELECT c.id FROM deal_charges c
        WHERE c.section IN ('REPAIR', 'BULK_REPAIR') AND c.lead_status = 'PAID' AND c.lead_fee > 0
          AND EXISTS (SELECT 1 FROM repair_events e WHERE e.request_id = c.deal_id AND e.kind = ANY($3::text[]) AND e.created_at >= $4)
          AND ($1::uuid IS NULL OR c.vendor_id = $1) AND ($2::uuid IS NULL OR c.deal_id = $2)
        ORDER BY c.updated_at LIMIT 100`, [vendorId, dealId, REFUND_EVENTS, refundFrom()])
    for (const { id } of rows) {
      try { await refundOne(id) } catch (err) { logger.error({ err: err.message, chargeId: id }, 'lead fee refund failed — will retry on the next sweep') }
    }
  } catch (err) {
    logger.error({ err: err.message }, 'lead fee refund sweep failed')
  }
}

export const AWAITING_MESSAGE = 'We are connecting you. This can take a few hours — we will tell you when you can continue.'

/** Route guard for a customer's own request: no next step while waiting for the vendor. Reading and cancelling stay open. */
export const customerWaitGate = (table) => async (request, reply) => {
  const id = request.params?.id
  if (request.method === 'GET' || !id || !/\/:id\//.test(request.routeOptions.url) || /\/(cancel|messages)$/.test(request.routeOptions.url)) return // chats have their own lock
  if (!['sell_requests', 'repair_requests'].includes(table) || !/^[0-9a-f-]{36}$/i.test(id)) return
  const { rows } = await query(`SELECT assigned_vendor_id FROM ${table} WHERE id = $1 AND user_id = $2`, [id, request.user.id])
  if (await awaitingVendor(id, rows[0]?.assigned_vendor_id)) return reply.code(409).send({ success: false, code: 'AWAITING_VENDOR', message: AWAITING_MESSAGE })
}

/** Tell the waiting customer that the lead fee is in and they can continue. Never fails the payment. */
export async function notifyUnlocked(chargeIds) {
  try {
    // Demand: the seller has said yes, so the buying vendor is asked to pay
    const { rows: demand } = await query(`SELECT deal_id FROM deal_charges WHERE id = ANY($1::uuid[]) AND section = 'DEMAND' AND lead_status <> 'DUE' AND cancelled_at IS NULL`, [chargeIds])
    if (demand.length) await (await import('../b2b/demand-pay.js')).sellerConfirmed(demand.map((d) => d.deal_id))
  } catch (err) {
    logger.error({ err: err.message, chargeIds }, 'the buyer could not be told that the seller confirmed')
  }
  try {
    const { rows } = await query(
      `SELECT c.section, c.deal_id, COALESCE(sr.user_id, rr.user_id) AS user_id, c.deal_code
         FROM deal_charges c
         LEFT JOIN sell_requests sr ON c.section = 'SELL' AND sr.id = c.deal_id
         LEFT JOIN repair_requests rr ON c.section IN ('REPAIR', 'BULK_REPAIR') AND rr.id = c.deal_id
        WHERE c.id = ANY($1::uuid[]) AND c.lead_status <> 'DUE' AND c.cancelled_at IS NULL`, [chargeIds])
    if (!rows.some((r) => r.user_id)) return
    const { NotificationsService } = await import('../notifications/notifications.service.js')
    const { NotificationsRepository } = await import('../notifications/notifications.repository.js')
    const notifier = new NotificationsService(new NotificationsRepository(), null)
    for (const r of rows.filter((x) => x.user_id)) {
      const sell = r.section === 'SELL'
      await notifier.sendNotification(r.user_id, {
        title: sell ? 'Your buyer is ready' : 'Your repair shop is ready',
        body: `${r.deal_code}: you can continue now.`,
        type: sell ? 'SELL_REQUEST' : 'REPAIR', app: 'customer',
        data: { event: sell ? 'sell:vendor_connected' : 'repair:vendor_connected', requestId: r.deal_id, code: r.deal_code, deepLink: sell ? `/sell/${r.deal_id}` : `/repair/${r.deal_id}` },
      })
    }
  } catch (err) {
    logger.warn({ err: err.message }, 'could not tell the customer the vendor is ready')
  }
}

/** What the vendor app is told about a deal's fee (null when the deal carries none). */
export async function leadViews(dealIds, vendorId) {
  const out = new Map()
  if (!vendorId || !dealIds.length) return out
  const { rows } = await query(
    `SELECT c.*, s.enabled FROM deal_charges c JOIN deal_fee_settings s ON s.section = c.section
      WHERE c.deal_id = ANY($1::uuid[]) AND c.vendor_id = $2 AND c.cancelled_at IS NULL`, [dealIds, vendorId])
  for (const r of rows) {
    out.set(r.deal_id, {
      chargeId: r.id, section: r.section, fee: num(r.lead_fee), status: r.lead_status, locked: r.enabled && r.lead_status === 'DUE',
      devices: r.section === 'BULK_REPAIR' ? Object.keys(r.device_amounts || {}).length : undefined,
      commissionAmount: r.commission_status === 'PENDING' ? undefined : num(r.commission_amount),
      commissionStatus: r.commission_status, commissionDueAt: iso(r.commission_due_at),
    })
  }
  return out
}

// ── completion → commission ─────────────────────────────────────────────

async function closeCharge(chargeId) {
  await query(`UPDATE deal_charges SET cancelled_at = NOW(), commission_status = 'NONE', updated_at = NOW() WHERE id = $1 AND commission_status = 'PENDING'`, [chargeId])
}

/** Move finished deals to "commission due" and closed deals out of the way. Safe to run any number of times. */
export async function reconcile({ vendorId = null, dealId = null } = {}) {
  await refundLeads({ vendorId, dealId })   // a cancelled / declined repair gives the paid lead fee back first
  const { rows } = await query(
    `SELECT c.*,
            sr.status AS sell_status, sr.assigned_vendor_id AS sell_vendor, COALESCE(sr.payout_amount, sr.final_price) AS sell_amount,
            rr.status AS repair_status, rr.assigned_vendor_id AS repair_vendor, rr.approved_total,
            (SELECT array_agg(i.id::text ORDER BY i.line_no) FROM repair_items i WHERE i.request_id = rr.id AND i.item_status = 'REPAIRED') AS repaired,
            bo.status AS demand_status, bo.seller_vendor_id AS demand_vendor, COALESCE(bo.final_amount, bo.subtotal) AS demand_amount
       FROM deal_charges c
       LEFT JOIN sell_requests sr ON c.section = 'SELL' AND sr.id = c.deal_id
       LEFT JOIN repair_requests rr ON c.section IN ('REPAIR', 'BULK_REPAIR') AND rr.id = c.deal_id
       LEFT JOIN b2b_orders bo ON c.section = 'DEMAND' AND bo.id = c.deal_id
      WHERE c.commission_status = 'PENDING' AND c.cancelled_at IS NULL AND c.section IN ('SELL', 'REPAIR', 'BULK_REPAIR', 'DEMAND')
        AND ($1::uuid IS NULL OR c.vendor_id = $1) AND ($2::uuid IS NULL OR c.deal_id = $2)
      ORDER BY c.created_at LIMIT 500`, [vendorId, dealId])
  for (const c of rows) {
    const sell = c.section === 'SELL'
    const demand = c.section === 'DEMAND'
    const status = sell ? c.sell_status : demand ? c.demand_status : c.repair_status
    const assigned = sell ? c.sell_vendor : demand ? c.demand_vendor : c.repair_vendor
    if (!status || ['CANCELLED', 'REJECTED', 'REFUNDED'].includes(status) || assigned !== c.vendor_id) { await closeCharge(c.id); continue }
    if (status !== 'COMPLETED') continue
    const slabs = c.rules.commissionSlabs
    let base = Number(sell ? c.sell_amount : demand ? c.demand_amount : c.approved_total) || 0
    let amount = 0
    if (sell || demand) amount = commissionFor(slabs, base)
    else if (!c.repaired?.length) base = 0 // returned unrepaired: no commission
    else if (c.section === 'BULK_REPAIR') amount = commissionTotal(slabs, scaleTo(base, c.repaired.map((id) => Number(c.device_amounts?.[id]) || 0)))
    else amount = commissionFor(slabs, base)
    const upd = await query(
      `UPDATE deal_charges SET commission_base = $2, commission_amount = $3, commission_status = $4::text, completed_at = NOW(),
              commission_due_at = CASE WHEN $4::text = 'DUE' THEN NOW() + ($5 || ' days')::interval END, updated_at = NOW()
        WHERE id = $1 AND commission_status = 'PENDING' RETURNING *`,
      [c.id, base, amount, amount > 0 ? 'DUE' : 'NONE', String(c.rules.graceDays ?? 7)])
    if (!upd.rows[0]) continue
    // Keep the repair's own settlement figures in step with what Dealkr actually charges.
    if (!sell && !demand && c.repaired?.length) {
      await query(
        `UPDATE repair_requests SET commission_amount = $2, commission_pct = ROUND($2 / NULLIF(approved_total, 0) * 100, 2),
                vendor_payable = GREATEST(approved_total - $2, 0) WHERE id = $1`, [c.deal_id, amount])
    }
    if (amount > 0) {
      await addEvent(null, c.id, 'COMMISSION_DUE', amount)
      pingVendors([c.vendor_id], {
        kind: 'fees', push: true, title: `Commission due: ${inr(amount)}`,
        body: `${c.deal_code} is complete. Pay the Dealkr commission within ${c.rules.graceDays ?? 7} days.`,
        data: { event: 'fees:commission_due', chargeId: c.id },
      })
    }
  }
}

/** After a deal step commits: never let fee bookkeeping fail the step itself. */
export const reconcileDeal = (dealId) => reconcile({ dealId }).catch((err) => logger.warn({ err: err.message, dealId }, 'deal fee reconcile failed'))

export async function overdue(vendorId, client = null) {
  const { rows } = await run(client)(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(commission_amount), 0) AS total FROM deal_charges
      WHERE vendor_id = $1 AND commission_status = 'DUE' AND commission_due_at < NOW()`, [vendorId])
  return { count: rows[0].n, total: Number(rows[0].total) }
}

// ── lists ───────────────────────────────────────────────────────────────

export const chargeView = (c) => ({
  id: c.id, section: c.section, sectionLabel: SECTION_LABEL[c.section], dealId: c.deal_id, dealCode: c.deal_code, title: c.product || c.title,
  // a product order: the seller took the cash, so the commission could not be kept back from a payout
  why: c.section === 'PRODUCT' ? 'You collected the cash for this order, so Dealkr’s commission is paid separately.' : null,
  dealAmount: num(c.accepted_amount), leadFee: num(c.lead_fee), leadStatus: c.lead_status, leadPaidAt: iso(c.lead_paid_at),
  locked: Boolean(c.section_on) && c.lead_status === 'DUE' && !c.cancelled_at,
  commissionBase: num(c.commission_base), commission: num(c.commission_amount), commissionStatus: c.commission_status,
  commissionDueAt: iso(c.commission_due_at), commissionPaidAt: iso(c.commission_paid_at),
  overdue: c.commission_status === 'DUE' && !!c.commission_due_at && new Date(c.commission_due_at).getTime() < Date.now(),
  cancelled: Boolean(c.cancelled_at), createdAt: iso(c.created_at),
  ...(c.vendor_name !== undefined ? { vendorId: c.vendor_id, vendorName: c.vendor_name, paidInApp: num(c.paid_in_app) } : {}),
})

const SELECT = `SELECT c.*, s.enabled AS section_on,
  CASE WHEN c.section = 'PRODUCT' THEN (SELECT i.product_name FROM order_items i WHERE i.seller_order_id = c.deal_id ORDER BY i.created_at LIMIT 1) END AS product
  FROM deal_charges c JOIN deal_fee_settings s ON s.section = c.section`

/** The vendor's "Dealkr fees" page. */
export async function vendorDues(vendorId) {
  await reconcile({ vendorId })
  const [{ rows }, late, { rows: tot }] = await Promise.all([
    query(`${SELECT} WHERE c.vendor_id = $1
             AND NOT (c.cancelled_at IS NOT NULL AND c.lead_status = 'DUE')
           ORDER BY (c.commission_status = 'DUE' OR (c.lead_status = 'DUE' AND c.cancelled_at IS NULL)) DESC, c.created_at DESC LIMIT 200`, [vendorId]),
    overdue(vendorId),
    query(`SELECT COALESCE(SUM(commission_amount) FILTER (WHERE commission_status = 'DUE'), 0) AS commission,
                  COALESCE(SUM(lead_fee) FILTER (WHERE c.lead_status = 'DUE' AND c.cancelled_at IS NULL AND s.enabled), 0) AS lead
             FROM deal_charges c JOIN deal_fee_settings s ON s.section = c.section WHERE c.vendor_id = $1`, [vendorId]),
  ])
  return { commissionDue: Number(tot[0].commission), leadDue: Number(tot[0].lead), overdue: late, items: rows.map(chargeView) }
}

export async function adminCharges({ status = 'all', section = '', q = '', page = 1, limit = 25 } = {}) {
  await reconcile()
  const where = []; const params = []
  const p = (v) => { params.push(v); return `$${params.length}` }
  if (section && SECTION_LABEL[section]) where.push(`c.section = ${p(section)}`)
  if (status === 'commission_due') where.push(`c.commission_status = 'DUE'`)
  if (status === 'overdue') where.push(`c.commission_status = 'DUE' AND c.commission_due_at < NOW()`)
  if (status === 'lead_unpaid') where.push(`c.lead_status = 'DUE' AND c.cancelled_at IS NULL`)
  if (status === 'paid') where.push(`(c.lead_status = 'PAID' OR c.commission_status = 'PAID')`)
  if (q) { const s = p(`%${String(q).slice(0, 80)}%`); where.push(`(v.name ILIKE ${s} OR c.deal_code ILIKE ${s} OR c.title ILIKE ${s})`) }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const lim = Math.min(100, Math.max(1, Number(limit) || 25))
  const off = (Math.max(1, Number(page) || 1) - 1) * lim
  const { rows } = await query(
    `SELECT c.*, s.enabled AS section_on, v.name AS vendor_name,
            (SELECT COALESCE(SUM(CASE WHEN p.kind = 'REFUND' THEN -p.amount ELSE p.amount END), 0) FROM repair_payments p
              WHERE p.request_id = c.deal_id AND p.method IN ('UPI', 'CARD', 'BANK', 'WALLET') AND (p.idempotency_key LIKE 'rzp-%' OR p.idempotency_key LIKE 'wallet-%')) AS paid_in_app,
            COUNT(*) OVER() AS total_count
       FROM deal_charges c JOIN deal_fee_settings s ON s.section = c.section JOIN vendors v ON v.id = c.vendor_id
       ${w} ORDER BY c.created_at DESC LIMIT ${lim} OFFSET ${off}`, params)
  const { rows: sum } = await query(
    `SELECT COALESCE(SUM(lead_fee) FILTER (WHERE lead_status = 'PAID'), 0) AS lead_collected,
            COALESCE(SUM(commission_amount) FILTER (WHERE commission_status = 'PAID'), 0) AS commission_collected,
            COALESCE(SUM(commission_amount) FILTER (WHERE commission_status = 'DUE'), 0) AS commission_due,
            COALESCE(SUM(commission_amount) FILTER (WHERE commission_status = 'DUE' AND commission_due_at < NOW()), 0) AS commission_overdue
       FROM deal_charges`)
  const { rows: review } = await query(
    `SELECT o.razorpay_order_id, o.razorpay_payment_id, o.amount, o.note, o.created_at, v.name AS vendor_name
       FROM deal_charge_orders o JOIN vendors v ON v.id = o.vendor_id WHERE o.status = 'NEEDS_REVIEW' ORDER BY o.created_at DESC LIMIT 50`)
  const total = Number(rows[0]?.total_count || 0)
  return {
    items: rows.map(chargeView), total, page: Math.max(1, Number(page) || 1), pages: Math.max(1, Math.ceil(total / lim)),
    summary: {
      leadCollected: Number(sum[0].lead_collected), commissionCollected: Number(sum[0].commission_collected),
      commissionDue: Number(sum[0].commission_due), commissionOverdue: Number(sum[0].commission_overdue),
    },
    needsReview: review.map((r) => ({ orderId: r.razorpay_order_id, paymentId: r.razorpay_payment_id, amount: Number(r.amount), note: r.note, vendorName: r.vendor_name, at: iso(r.created_at) })),
  }
}

/** Dashboard actions. None of them moves money: a refund or a cash payment is recorded after it was made outside. */
export async function adminAction(actorId, chargeId, { action, part, note } = {}) {
  const reason = String(note ?? '').trim()
  if (!['WAIVE', 'MARK_PAID', 'REFUND'].includes(action)) throw new DealFeeError('VALIDATION', 'Unknown action', 422)
  if (!['LEAD', 'COMMISSION'].includes(part)) throw new DealFeeError('VALIDATION', 'Choose the lead fee or the commission', 422)
  if (reason.length < 3) throw new DealFeeError('VALIDATION', 'Write a short reason', 422)
  if (action === 'REFUND' && part !== 'LEAD') throw new DealFeeError('VALIDATION', 'Only a lead fee can be marked refunded', 422)
  await tx(async (client) => {
    const { rows } = await client.query('SELECT * FROM deal_charges WHERE id = $1 FOR UPDATE', [chargeId])
    const c = rows[0]
    if (!c) throw new DealFeeError('NOT_FOUND', 'Charge not found', 404)
    if (part === 'LEAD') {
      const from = action === 'REFUND' ? 'PAID' : 'DUE'
      if (c.lead_status !== from) throw new DealFeeError('INVALID_STATE', `The lead fee is ${c.lead_status.toLowerCase()}`, 409)
      const to = action === 'REFUND' ? 'REFUNDED' : action === 'WAIVE' ? 'WAIVED' : 'PAID'
      await client.query(`UPDATE deal_charges SET lead_status = $2::text, lead_paid_at = CASE WHEN $2::text = 'PAID' THEN NOW() ELSE lead_paid_at END, updated_at = NOW() WHERE id = $1`, [chargeId, to])
      await addEvent(client, chargeId, `LEAD_${to}`, c.lead_fee, actorId, reason)
    } else {
      if (c.commission_status !== 'DUE') throw new DealFeeError('INVALID_STATE', 'No commission is due on this deal', 409)
      const to = action === 'WAIVE' ? 'WAIVED' : 'PAID'
      await client.query(`UPDATE deal_charges SET commission_status = $2::text, commission_paid_at = CASE WHEN $2::text = 'PAID' THEN NOW() END, updated_at = NOW() WHERE id = $1`, [chargeId, to])
      await addEvent(client, chargeId, `COMMISSION_${to}`, c.commission_amount, actorId, reason)
    }
  })
  if (part === 'LEAD' && action !== 'REFUND') await notifyUnlocked([chargeId])
  const { rows } = await query(`SELECT c.*, s.enabled AS section_on, v.name AS vendor_name FROM deal_charges c JOIN deal_fee_settings s ON s.section = c.section JOIN vendors v ON v.id = c.vendor_id WHERE c.id = $1`, [chargeId])
  return chargeView(rows[0])
}
