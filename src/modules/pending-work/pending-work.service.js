/**
 * Everything that waits for this vendor, in one short list: the red card on the home page and the pop-up when the app opens.
 * Read only and cheap on purpose (it is asked for on every open): it never recalculates fees or changes anything.
 *
 * item = { key, target, id, tone 'PAY' | 'WORK', title, text, amount, action, count, overdue, chargeIds, since }
 *   target  which page the button opens (the app knows the routes): COMMISSION, LEAD_FEE, DEMAND_PAY, DEMAND_ORDER, REQUIREMENT,
 *           REPAIR_PAY, REPAIR_MINE, REPAIR_JOB, RETURN, ORDERS
 *
 * @module modules/pending-work
 */
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { dueNow } from '../repairs/repairs.pay.js'
import { NOT_CONFIRMED } from '../b2b/demand-pay.js'

const n = (v) => Number(v) || 0
const pcs = (q) => `${q} ${Number(q) === 1 ? 'phone' : 'phones'}`

const SOURCES = {
  /** Commission first: overdue commission blocks new leads. */
  async commission({ vendorId }) {
    const { rows: [c] } = await query(
      `SELECT COALESCE(SUM(commission_amount), 0) AS due, COUNT(*)::int AS deals, array_agg(id) AS ids, bool_or(commission_due_at < NOW()) AS late, MIN(completed_at) AS since,
              (array_agg(COALESCE(CASE WHEN section = 'PRODUCT' THEN (SELECT i.product_name FROM order_items i WHERE i.seller_order_id = deal_id ORDER BY i.created_at LIMIT 1) END, NULLIF(title, ''), deal_code) ORDER BY completed_at))[1] AS first
         FROM deal_charges WHERE vendor_id = $1 AND commission_status = 'DUE'`, [vendorId])
    if (!c.deals || !(n(c.due) > 0)) return []
    return [{ key: 'commission', target: 'COMMISSION', tone: 'PAY', title: c.late ? 'Commission is overdue' : 'Commission to pay',
      text: c.late ? 'Pay it to accept new customers again.' : `Dealkr commission for ${c.first}${c.deals > 1 ? ` and ${c.deals - 1} more` : ''}.`,
      amount: n(c.due), action: 'Pay now', chargeIds: c.ids, overdue: Boolean(c.late), since: c.since }]
  },

  async leadFees({ vendorId }) {
    const { rows } = await query(
      `SELECT c.id, c.deal_id, c.section, c.deal_code, c.title, c.lead_fee, c.created_at FROM deal_charges c JOIN deal_fee_settings s ON s.section = c.section
        WHERE c.vendor_id = $1 AND c.lead_status = 'DUE' AND c.cancelled_at IS NULL AND s.enabled ORDER BY c.created_at DESC LIMIT 10`, [vendorId])
    return rows.map((c) => ({ key: `lead:${c.id}`, target: 'LEAD_FEE', id: c.deal_id, section: c.section, tone: 'PAY',
      title: c.section === 'DEMAND' ? 'A buyer accepted your offer' : 'A customer chose you', text: `${c.title || c.deal_code}. Pay the lead fee to accept.`,
      amount: n(c.lead_fee), action: 'Pay now', chargeIds: [c.id], since: c.created_at }))
  },

  async demandBuying({ vendorId }) {
    const { rows } = await query(
      `SELECT o.id, o.requirement_id, o.order_number, o.status, o.qc_status, o.quantity, o.subtotal, o.final_amount, o.payment_id, o.direct, o.balance_due, o.balance_paid_at,
              r.product_name, sv.name AS seller, COALESCE(o.payable_at, o.created_at) AS since
         FROM b2b_orders o JOIN b2b_requirements r ON r.id = o.requirement_id JOIN vendors sv ON sv.id = o.seller_vendor_id
        WHERE o.buyer_vendor_id = $1 AND NOT ${NOT_CONFIRMED('o')}
          AND (o.status = 'PENDING_PAYMENT' OR (o.status IN ('DISPATCHED', 'DELIVERED') AND o.qc_status <> 'SELLER_DECISION'))
        ORDER BY o.created_at DESC LIMIT 20`, [vendorId])
    return rows.map((o) => {
      const what = `${o.product_name} · ${pcs(o.quantity)} · ${o.order_number}`
      if (o.status === 'PENDING_PAYMENT') return { key: `pay:${o.id}`, target: 'DEMAND_PAY', id: o.requirement_id, tone: 'PAY', title: 'Pay to confirm your order', text: what, amount: n(o.subtotal), action: 'Pay now', since: o.since }
      if (o.direct && o.qc_status === 'AGREED') return { key: `paydirect:${o.id}`, target: 'DEMAND_ORDER', id: o.id, tone: 'PAY', title: `Pay ${o.seller}`, text: what, amount: n(o.final_amount), action: 'Pay now', since: o.since }
      return { key: `receive:${o.id}`, target: 'DEMAND_ORDER', id: o.id, tone: 'WORK', title: o.direct ? 'Check the phones you received' : 'Confirm what you received', text: what, action: 'Check', since: o.since }
    })
  },

  async demandSelling({ vendorId }) {
    const { rows } = await query(
      `SELECT o.id, o.order_number, o.status, o.qc_status, o.quantity, r.product_name, o.updated_at AS since FROM b2b_orders o JOIN b2b_requirements r ON r.id = o.requirement_id
        WHERE o.seller_vendor_id = $1 AND NOT ${NOT_CONFIRMED('o')} AND (o.status IN ('PAID', 'PACKED') OR (o.qc_status = 'SELLER_DECISION' AND o.status IN ('DISPATCHED', 'DELIVERED')))
        ORDER BY o.updated_at DESC LIMIT 20`, [vendorId])
    return rows.map((o) => ({ key: `sell:${o.id}`, target: 'DEMAND_ORDER', id: o.id, tone: 'WORK',
      title: o.qc_status === 'SELLER_DECISION' ? 'The buyer asks for a lower price' : 'Pack and send this order', text: `${o.product_name} · ${pcs(o.quantity)} · ${o.order_number}`,
      action: o.qc_status === 'SELLER_DECISION' ? 'Answer' : 'Send it', since: o.since }))
  },

  async offersReceived({ vendorId }) {
    const { rows } = await query(
      `SELECT r.id, r.product_name, COUNT(q.id)::int AS offers, MIN(q.created_at) AS since FROM b2b_requirements r JOIN b2b_quotes q ON q.requirement_id = r.id AND q.status = 'SUBMITTED'
        WHERE r.buyer_vendor_id = $1 AND r.status = 'OPEN' AND r.response_deadline > NOW() AND r.quantity_awarded < r.quantity_needed GROUP BY r.id ORDER BY r.created_at DESC LIMIT 10`, [vendorId])
    return rows.map((r) => ({ key: `offers:${r.id}`, target: 'REQUIREMENT', id: r.id, tone: 'WORK', title: r.offers === 1 ? 'You have an offer' : `You have ${r.offers} offers`, text: r.product_name, action: 'Choose', since: r.since }))
  },

  /** Repairs this login sent to another shop: money to pay, or a new price to answer. */
  async repairsSent({ userId }) {
    const { rows } = await query(
      `SELECT * FROM repair_requests WHERE user_id = $1 AND status IN ('ESTIMATE_SENT', 'ESTIMATE_APPROVED', 'QC_PENDING', 'REPAIRED', 'READY_FOR_DELIVERY', 'ESTIMATE_REJECTED', 'FAILED') ORDER BY updated_at DESC LIMIT 20`, [userId])
    return rows.flatMap((r) => {
      if (r.status === 'ESTIMATE_SENT') return [{ key: `repairprice:${r.id}`, target: 'REPAIR_MINE', id: r.id, tone: 'WORK', title: 'New repair price to answer', text: r.code, action: 'See price', since: r.updated_at }]
      const due = dueNow(r)
      // the balance is asked for once the phone is ready to come back; the advance as soon as the price is agreed
      if (!due || (due.kind === 'BALANCE' && r.status === 'QC_PENDING')) return []
      return [{ key: `repairpay:${r.id}`, target: 'REPAIR_PAY', id: r.id, tone: 'PAY', title: due.kind === 'ADVANCE' ? 'Repair advance to pay' : 'Repair payment due',
        text: `${r.code}. ${due.kind === 'ADVANCE' ? 'The repair starts after you pay.' : 'Pay to get your phone back.'}`, amount: n(due.amount), action: 'Pay now', since: r.updated_at }]
    })
  },

  /** Repairs this shop does: a courier to book. */
  async repairJobs({ vendorId }) {
    const { rows } = await query(
      `SELECT r.id, r.code, r.status, r.updated_at AS since FROM repair_requests r
        WHERE r.assigned_vendor_id = $1 AND r.fulfilment = 'PICKUP_DELIVERY'
          AND NOT EXISTS (SELECT 1 FROM deal_charges c JOIN deal_fee_settings s ON s.section = c.section WHERE c.deal_id = r.id AND c.vendor_id = $1 AND c.lead_status = 'DUE' AND c.cancelled_at IS NULL AND s.enabled)
          AND ((r.status = 'ACCEPTED' AND NOT EXISTS (SELECT 1 FROM repair_events e WHERE e.request_id = r.id AND e.kind IN ('PICKUP_CREATED', 'PICKED_UP')))
            OR (r.status = 'READY_FOR_DELIVERY' AND r.approved_total + r.courier_charge <= r.amount_paid
                AND NOT EXISTS (SELECT 1 FROM repair_events e WHERE e.request_id = r.id AND e.kind = 'DELIVERY_CREATED'
                      AND e.id > (SELECT COALESCE(MAX(b.id), 0) FROM repair_events b WHERE b.request_id = r.id AND b.kind = 'IN_REPAIR'))))
        ORDER BY r.updated_at DESC LIMIT 20`, [vendorId])
    return rows.map((r) => ({ key: `job:${r.id}`, target: 'REPAIR_JOB', id: r.id, tone: 'WORK', title: r.status === 'ACCEPTED' ? 'Book the repair pickup' : 'Send the repaired phone back', text: r.code, action: 'Book', since: r.since }))
  },

  /** Customer returns: answer, collect the item, or say that it is back. */
  async returns({ vendorId }) {
    const { waitingForVendor } = await import('../vendor-returns/vendor-returns.service.js')
    return (await waitingForVendor(vendorId)).map((r) => {
      const [title, action] = r.pickup_status === 'RECEIVED' ? ['Check the returned item', 'Check'] : r.return_approved_at ? ['Arrange the return pickup', 'Arrange'] : ['A customer asks for a return', 'Answer']
      return { key: `return:${r.id}`, target: 'RETURN', id: r.id, tone: 'WORK', title, text: `Order ${r.order_number}`, action, since: r.updated_at }
    })
  },

  async newOrders({ vendorId }) {
    const { rows: [o] } = await query(
      `SELECT COUNT(*)::int AS n, MIN(so.created_at) AS since FROM seller_orders so JOIN orders o ON o.id = so.order_id
        WHERE so.vendor_id = $1 AND so.status = 'ORDER_PLACED' AND (o.payment_status IN ('PAID', 'PARTIALLY_PAID') OR upper(o.payment_method) = 'COD')`, [vendorId])
    return o.n ? [{ key: 'orders', target: 'ORDERS', tone: 'WORK', title: o.n === 1 ? '1 new order to confirm' : `${o.n} new orders to confirm`, text: 'Customers are waiting.', count: o.n, action: 'Open', since: o.since }] : []
  },
}

/** Money first (overdue on top), then work; the oldest of each first. One failing source never hides the others. */
export async function pendingWork(scope) {
  const lists = await Promise.all(Object.entries(SOURCES).map(([name, load]) => load(scope).catch((err) => { logger.error({ err: err.message, name }, 'pending work source failed'); return [] })))
  const items = lists.flat().map((x) => ({ id: null, amount: null, count: 1, overdue: false, chargeIds: null, ...x, since: x.since ? new Date(x.since).toISOString() : null }))
  const rank = (x) => (x.overdue ? 0 : x.tone === 'PAY' ? 1 : 2)
  items.sort((a, b) => rank(a) - rank(b) || String(a.since).localeCompare(String(b.since)))
  const pay = items.filter((x) => x.tone === 'PAY')
  return { items, total: items.length, toPay: pay.length, payAmount: Math.round(pay.reduce((s, x) => s + n(x.amount), 0) * 100) / 100 }
}
