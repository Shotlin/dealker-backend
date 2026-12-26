/**
 * Says in plain words what every wallet transaction was for.
 *
 * Adds to each transaction of GET /wallet/transactions:
 *   title  what it is ("Repair payment", "Commission paid to Dealkr")
 *   detail which deal ("Repair RPR-12 · iPhone 14")
 *   link   the record to open ({ kind: 'order' | 'repair' | 'sell', id }), when it is about exactly one
 *   lines  how the amount was made up ([{ label, amount }], signed), only when the lines add up to the amount exactly
 *
 * Read only: everything is looked up from the records the money code already keeps, so old transactions are explained
 * too and no amount can change. A lookup problem falls back to the saved description.
 */
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'

const paise = (x) => Math.round(Number(x) * 100)
const round2 = (x) => paise(x) / 100
const inr = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
const join = (...parts) => parts.filter(Boolean).join(' · ')
const sum = (lines) => lines.reduce((s, l) => s + paise(l.amount), 0)

const ENTRY = {
  GROSS_SALES: 'Sale price',
  SELLER_DISCOUNT: 'Your discount',
  PLATFORM_DISCOUNT: 'Discount paid by Dealkr',
  COMMISSION: 'Dealkr commission',
  PLATFORM_CHARGE: 'Extra commission (platform charge)',
  TAX: 'GST on Dealkr charges',
  LOGISTICS: 'Courier charge',
  REFUND: 'Refund to the customer',
  CANCELLATION_CHARGE: 'Cancellation charge',
  PENALTY: 'Penalty',
  INCENTIVE: 'Bonus from Dealkr',
  BONUS: 'Bonus from Dealkr',
}
const ORDER = Object.keys(ENTRY)
const byKind = (a, b) => (ORDER.indexOf(a.entry_type) + 1 || 99) - (ORDER.indexOf(b.entry_type) + 1 || 99)

/** "Dealkr commission (10%)" when the saved percentage really gives this amount. */
const commissionLabel = (amount, base, percent) => (Number(percent) > 0 && Math.abs(paise(amount)) === paise((Number(base) * Number(percent)) / 100)
  ? `${ENTRY.COMMISSION} (${Number(Number(percent).toFixed(2))}%)` : ENTRY.COMMISSION)

/** Signed, labelled ledger entries of one parcel — the same words in the wallet and in the money still on hold. */
export const ledgerLines = (entries, base, percent) => [...(entries || [])].sort(byKind).map((e) => ({
  label: e.entry_type === 'COMMISSION' ? commissionLabel(e.amount, base, percent)
    : ENTRY[e.entry_type] && e.entry_type !== 'REFUND' ? ENTRY[e.entry_type] : e.reason || ENTRY[e.entry_type] || 'Correction',
  amount: round2(e.amount),
}))

const SECTION = { SELL: 'Phone bought from a customer', REPAIR: 'Repair', BULK_REPAIR: 'Bulk repair', DEMAND: 'Demand order', PRODUCT: 'Order' }

const of = (txns, ...subTypes) => txns.filter((t) => subTypes.includes(t.subType)).map((t) => t.id)
const rowsFor = async (ids, sql) => (ids.length ? (await query(sql, [ids])).rows : [])

// ── One lookup per kind; each returns [txId, { title, detail, lines }] ──────────────────────────────────────────────

/** Money of one delivered order (retail sale), or a payout Dealkr made by hand. */
async function payouts(txns) {
  const rows = await rowsFor(of(txns, 'PAYOUT_CREDIT'), `
    SELECT t.id AS tx, t.amount, p.payout_number, p.notes, so.id AS so_id, o.order_number, so.item_subtotal, so.commission_rate,
           (SELECT json_agg(i.product_name ORDER BY i.created_at) FROM order_items i WHERE i.seller_order_id = so.id) AS items,
           (SELECT json_agg(json_build_object('entry_type', l.entry_type, 'amount', l.amount, 'reason', l.reason))
              FROM settlement_ledger l
             WHERE l.seller_order_id = so.id AND l.entry_type <> 'PAYOUT' AND l.created_at <= t.created_at
               AND l.reference_type IS DISTINCT FROM 'ADMIN_MANUAL') AS entries
      FROM wallet_transactions t
      JOIN settlement_payouts p ON p.id = t.source_id
      LEFT JOIN seller_order_payouts sp ON sp.payout_id = p.id
      LEFT JOIN seller_orders so ON so.id = sp.seller_order_id
      LEFT JOIN orders o ON o.id = so.order_id
     WHERE t.id = ANY($1::uuid[])`)
  const count = {}
  for (const r of rows) count[r.tx] = (count[r.tx] || 0) + 1
  return rows.map((r) => {
    if (!r.so_id) return [r.tx, { title: 'Payout from Dealkr', detail: join(r.payout_number, r.notes) }]
    const items = r.items || []
    const lines = ledgerLines(r.entries, r.item_subtotal, Number(r.commission_rate) * 100)
    return [r.tx, {
      title: 'Sale payout',
      link: count[r.tx] > 1 ? null : { kind: 'order', id: r.so_id },
      detail: count[r.tx] > 1 ? r.payout_number : join(`Order ${r.order_number}`, items[0] && `${items[0]}${items.length > 1 ? ` +${items.length - 1} more` : ''}`),
      lines: count[r.tx] > 1 ? [] : lines,
    }]
  })
}

/** Repair, wholesale / demand order or auction share that was credited after Dealkr's commission. */
async function saleCredits(txns) {
  const ids = of(txns, 'SALE_CREDIT')
  const rows = await rowsFor(ids, `
    SELECT t.id AS tx, t.amount, t.description, t.source_id,
           r.code AS repair, (SELECT CONCAT_WS(' ', i.brand, i.model) || CASE WHEN COUNT(*) OVER () > 1 THEN ' +' || (COUNT(*) OVER () - 1) || ' more' ELSE '' END
                                FROM repair_items i WHERE i.request_id = r.id ORDER BY i.line_no LIMIT 1) AS device,
           b.order_number AS b2b, b.direct, b.quantity, b.commission_percent, q.product_name,
           a.auction_number, a.title AS auction_title,
           (SELECT json_agg(json_build_object('entry_type', l.entry_type, 'amount', l.amount, 'reason', l.reason))
              FROM settlement_ledger l
             WHERE l.idempotency_key IN ('repair:' || t.source_id || ':GROSS', 'repair:' || t.source_id || ':COMM',
                                         'b2b:' || t.source_id || ':GROSS', 'b2b:' || t.source_id || ':COMM')) AS entries
      FROM wallet_transactions t
      LEFT JOIN repair_requests r ON r.id = t.source_id
      LEFT JOIN b2b_orders b ON b.id = t.source_id
      LEFT JOIN b2b_requirements q ON q.id = b.requirement_id
      LEFT JOIN auction_registrations ar ON ar.id = t.source_id
      LEFT JOIN auctions a ON a.id = ar.auction_id
     WHERE t.id = ANY($1::uuid[])`)
  return rows.map((r) => {
    const entries = (r.entries || []).sort(byKind)
    const gross = entries.find((e) => e.entry_type === 'GROSS_SALES')?.amount
    const lines = entries.map((e) => ({
      label: e.entry_type === 'GROSS_SALES' ? (r.repair ? 'Customer paid in the app' : 'Buyer paid through Dealkr')
        : e.entry_type === 'COMMISSION' ? commissionLabel(e.amount, gross, r.commission_percent) : ENTRY[e.entry_type] || e.reason,
      amount: e.amount,
    }))
    // The wallet gets less than the deal's own sum only when the shop still owed Dealkr something from before.
    const missing = sum(lines) - paise(r.amount)
    if (lines.length && missing > 0) lines.push({ label: 'Earlier amount you owed Dealkr', amount: -missing / 100 })
    if (r.repair) return [r.tx, { title: 'Repair payment', detail: join(`Repair ${r.repair}`, r.device), lines, link: { kind: 'repair', id: r.source_id } }]
    if (r.b2b) return [r.tx, { title: r.direct ? 'Demand order sold' : 'Wholesale order sold', detail: join(`Order ${r.b2b}`, `${r.quantity} × ${r.product_name}`), lines }]
    if (r.auction_number) return [r.tx, { title: 'Auction entry-fee share', detail: join(`Auction ${r.auction_number}`, r.auction_title) }]
    if (/\(credit from Dealkr\)$/.test(r.description || '')) return [r.tx, { title: 'Credit from Dealkr', detail: r.description.replace(/ \(credit from Dealkr\)$/, '') }]
    return [r.tx, { title: 'Earnings added', detail: r.description }]
  })
}

/** Many entries: one line per order (what it earned after commission) instead of every booking. */
function perOrder(all) {
  const sums = new Map()
  for (const l of all) {
    const key = l.order || l.label
    sums.set(key, (sums.get(key) || 0) + paise(l.amount))
  }
  return [...sums].map(([label, amount]) => ({ label, amount: amount / 100 }))
}

/** Earnings that were moved to the wallet as one amount: list what they were made of. */
async function transfers(txns) {
  const rows = await rowsFor(of(txns, 'VENDOR_TRANSFER'), `
    SELECT t.id AS tx, l.entry_type, l.amount, l.reason, o.order_number,
           (SELECT i.product_name FROM order_items i WHERE i.seller_order_id = so.id ORDER BY i.created_at LIMIT 1) AS product
      FROM wallet_transactions t
      JOIN LATERAL (
        SELECT MAX(z.created_at) AS at FROM settlement_ledger z
         WHERE z.vendor_id = t.source_id AND z.created_at < t.created_at AND z.balance_after = 0) zero ON TRUE
      LEFT JOIN settlement_ledger l ON l.vendor_id = t.source_id AND l.created_at < t.created_at AND l.created_at > COALESCE(zero.at, '-infinity')
      LEFT JOIN seller_orders so ON so.id = l.seller_order_id
      LEFT JOIN orders o ON o.id = so.order_id
     WHERE t.id = ANY($1::uuid[]) ORDER BY l.created_at`)
  const lines = {}
  for (const r of rows) {
    lines[r.tx] ||= []
    if (r.amount == null) continue
    const label = r.entry_type === 'ADJUSTMENT' || r.entry_type === 'REFUND' ? r.reason || ENTRY[r.entry_type] || 'Correction' : ENTRY[r.entry_type] || r.reason || 'Correction'
    lines[r.tx].push({ label: join(label, r.order_number && `Order ${r.order_number}`), amount: r.amount, order: r.order_number && join(`Order ${r.order_number}`, r.product) })
  }
  return Object.entries(lines).map(([tx, all]) => [tx, {
    title: 'Earnings added', detail: 'Your earnings and refunds held by Dealkr, moved to this wallet', lines: all.length > 12 ? perOrder(all) : all }])
}

/** A product order's charge says which product it was for (its saved title only says "Commission on a cash order"). */
const DEAL_TITLE = `CASE WHEN c.section = 'PRODUCT' THEN COALESCE(
  (SELECT i.product_name FROM order_items i WHERE i.seller_order_id = c.deal_id ORDER BY i.created_at LIMIT 1), c.title) ELSE c.title END`
const LINK = { PRODUCT: 'order', REPAIR: 'repair', BULK_REPAIR: 'repair', SELL: 'sell' }
const linkOf = (c) => (LINK[c.section] ? { kind: LINK[c.section], id: c.deal_id } : null)

/** Lead fee / commission the shop paid (one payment can cover several deals), and a lead fee that came back. */
async function dealFees(txns) {
  const rows = await rowsFor(of(txns, 'DEAL_FEE'), `
    SELECT t.id AS tx, t.amount AS paid, c.section, c.deal_id, c.deal_code, ${DEAL_TITLE} AS title, c.commission_base, e.action, e.amount
      FROM wallet_transactions t
      JOIN wallets w ON w.id = t.wallet_id
      JOIN deal_charge_events e ON e.created_at = t.created_at AND e.actor_id = w.user_id AND e.action IN ('LEAD_PAID', 'COMMISSION_PAID')
      JOIN deal_charges c ON c.id = e.charge_id
     WHERE t.id = ANY($1::uuid[]) ORDER BY e.id`)
  const back = await rowsFor(of(txns, 'REFUND'), `
    SELECT t.id AS tx, c.section, c.deal_id, c.deal_code, ${DEAL_TITLE} AS title FROM wallet_transactions t JOIN deal_charges c ON c.id = t.source_id WHERE t.id = ANY($1::uuid[])`)
  // "5% " when it is a round share, else nothing
  const rate = (part, base) => { const p = Math.round((Number(part) / Number(base)) * 10000) / 100; return paise((Number(base) * p) / 100) === paise(part) && p * 4 === Math.round(p * 4) ? `${p}% ` : '' }
  const deal = (c) => join(`${SECTION[c.section] || 'Deal'} ${c.deal_code}`, c.title)
  const groups = {}
  for (const r of rows) (groups[r.tx] ||= []).push(r)
  return [
    ...Object.entries(groups).map(([tx, list]) => {
      const lead = list[0].action === 'LEAD_PAID'
      const one = list.length === 1 ? list[0] : null
      return [tx, {
        title: lead ? 'Lead fee paid to Dealkr' : 'Commission paid to Dealkr',
        detail: one ? join(deal(one), !lead && Number(one.commission_base) > 0 && `${rate(one.amount, one.commission_base)}of ${inr(one.commission_base)}`) : `For ${list.length} deals`,
        link: one ? linkOf(one) : null,
        lines: one ? [] : list.map((c) => ({ label: deal(c), amount: -c.amount })),
      }]
    }),
    ...back.map((c) => [c.tx, { title: 'Lead fee returned to you', detail: join(deal(c), 'the deal was cancelled'), link: linkOf(c) }]),
  ]
}

/** Money taken from the wallet for a wholesale / demand order the shop buys, or a repair courier charge. */
async function pulls(txns) {
  const rows = await rowsFor(of(txns, 'WALLET_PULL'), `
    SELECT t.id AS tx, t.description, l.idempotency_key AS key, b.order_number, b.direct, b.quantity, b.subtotal, q.product_name, v.name AS seller
      FROM wallet_transactions t
      JOIN wallets w ON w.id = t.wallet_id
      JOIN settlement_ledger l ON l.created_at = t.created_at AND l.amount = t.amount AND l.idempotency_key LIKE 'wpull:%'
       AND l.vendor_id IN (SELECT vendor_id FROM vendor_users WHERE user_id = w.user_id)
      LEFT JOIN b2b_orders b ON b.buyer_vendor_id = l.vendor_id AND (l.idempotency_key = 'wpull:b2bbal:' || b.id
           OR (l.idempotency_key LIKE 'wpull:b2bpay:' || b.requirement_id || ':%' AND b.paid_at = t.created_at))
      LEFT JOIN b2b_requirements q ON q.id = b.requirement_id
      LEFT JOIN vendors v ON v.id = b.seller_vendor_id
     WHERE t.id = ANY($1::uuid[]) ORDER BY b.order_number`)
  const groups = {}
  for (const r of rows) (groups[r.tx] ||= []).push(r)
  return Object.entries(groups).map(([tx, list]) => {
    const r = list[0]
    if (r.key.startsWith('wpull:repair-courier:')) return [tx, { title: 'Repair courier charge', detail: r.description }]
    if (!r.order_number) return [tx, { title: 'Wholesale payment', detail: r.description }]
    const deal = (o) => join(`Order ${o.order_number}`, `${o.quantity} × ${o.product_name}`, o.seller && `from ${o.seller}`)
    return [tx, {
      title: r.key.startsWith('wpull:b2bbal:') ? 'Balance paid for a wholesale order' : r.direct ? 'Demand order payment' : 'Wholesale order payment',
      detail: list.length === 1 ? deal(r) : `${list.length} orders · ${r.product_name}`,
      lines: list.length === 1 ? [] : list.map((o) => ({ label: deal(o), amount: -o.subtotal })),
    }]
  })
}

/** A repair the shop (or customer) paid for itself: advance or balance. */
async function repairPayments(txns) {
  const rows = await rowsFor(of(txns, 'REPAIR'), `
    SELECT t.id AS tx, t.type, t.source_id, r.code, p.kind, (SELECT CONCAT_WS(' ', i.brand, i.model) FROM repair_items i WHERE i.request_id = r.id ORDER BY i.line_no LIMIT 1) AS device
      FROM wallet_transactions t
      JOIN repair_requests r ON r.id = t.source_id
      LEFT JOIN repair_payments p ON p.request_id = r.id AND p.created_at = t.created_at
     WHERE t.id = ANY($1::uuid[])`)
  const KIND = { ADVANCE: 'Repair advance paid', BALANCE: 'Repair balance paid', FINAL: 'Repair balance paid' }
  return rows.map((r) => [r.tx, { title: r.type === 'CREDIT' ? 'Repair refund' : KIND[r.kind] || 'Repair payment', detail: join(`Repair ${r.code}`, r.device), link: { kind: 'repair', id: r.source_id } }])
}

const BANK = { REQUESTED: 'bank transfer in progress', PAID: 'sent to your bank', REJECTED: 'rejected, money returned', CANCELLED: 'cancelled, money returned' }
async function withdrawals(txns) {
  const rows = await rowsFor(of(txns, 'WITHDRAWAL', 'WITHDRAWAL_REFUND'), `
    SELECT t.id AS tx, t.sub_type, d.withdrawal_number, d.status, d.bank_name, RIGHT(d.account_number, 4) AS last4, d.utr_number, d.admin_note
      FROM wallet_transactions t JOIN vendor_withdrawals d ON d.id = t.source_id WHERE t.id = ANY($1::uuid[])`)
  return rows.map((r) => [r.tx, r.sub_type === 'WITHDRAWAL'
    ? { title: 'Withdrawal to your bank', detail: join(r.withdrawal_number, `${r.bank_name || 'Account'} ending ${r.last4}`, BANK[r.status], r.status === 'PAID' && r.utr_number && `UTR ${r.utr_number}`) }
    : { title: 'Withdrawal returned to wallet', detail: join(r.withdrawal_number, r.status === 'REJECTED' ? `Rejected${r.admin_note ? `: ${r.admin_note}` : ''}` : 'You cancelled it') }])
}

async function auctionFees(txns) {
  const rows = await rowsFor(of(txns, 'AUCTION_FEE', 'AUCTION_REFUND'), `
    SELECT t.id AS tx, t.sub_type, t.description, a.auction_number, a.title FROM wallet_transactions t
      JOIN auction_registrations r ON r.id = t.source_id JOIN auctions a ON a.id = r.auction_id WHERE t.id = ANY($1::uuid[])`)
  return rows.map((r) => [r.tx, {
    title: r.sub_type === 'AUCTION_FEE' ? 'Auction entry fee' : 'Auction entry fee returned',
    detail: join(`Auction ${r.auction_number}`, r.title, r.sub_type === 'AUCTION_REFUND' && (r.description || '').split(': ').slice(1).join(': ')),
  }])
}

/** What can be said from the transaction alone. */
const TITLE = {
  AUCTION_FEE: 'Auction entry fee', AUCTION_REFUND: 'Auction entry fee returned', DEAL_FEE: 'Dealkr fee', ORDER: 'Order payment', REFUND: 'Refund',
  REPAIR: 'Repair payment', SELL_PAYOUT: 'Phone sold', PAYOUT_CREDIT: 'Payout from Dealkr', SALE_CREDIT: 'Earnings added', VENDOR_TRANSFER: 'Earnings added',
  WALLET_PULL: 'Wholesale payment', WITHDRAWAL: 'Withdrawal to your bank', WITHDRAWAL_REFUND: 'Withdrawal returned to wallet', CASHBACK: 'Cashback', BONUS: 'Bonus', SCRATCH: 'Scratch card reward',
}
const NO_REASON = /^(credit|debit|admin credit|money added|wallet adjustment|amount deducted by company)$/i
function basic(t) {
  const text = (t.description || '').trim()
  if (TITLE[t.subType]) return { title: TITLE[t.subType], detail: text || null }
  if (t.type === 'CREDIT' && (t.subType === 'TOPUP' || /^order_/.test(t.referenceId || ''))) return { title: 'Money you added', detail: 'Paid online with UPI, card or netbanking' }
  if (!text || NO_REASON.test(text)) return { title: t.type === 'CREDIT' ? 'Added by Dealkr' : 'Taken by Dealkr', detail: 'No reason was written. Contact support to ask.' }
  return { title: text, detail: null }
}

export async function explainTransactions(txns) {
  const found = new Map()
  await Promise.all([payouts, saleCredits, transfers, dealFees, pulls, repairPayments, withdrawals, auctionFees].map(async (look) => {
    try {
      for (const [id, info] of await look(txns)) found.set(id, info)
    } catch (err) {
      logger.warn({ err: err.message, kind: look.name }, 'wallet transactions could not be explained')
    }
  }))
  return txns.map((t) => {
    const info = found.get(t.id) || basic(t)
    const lines = (info.lines || []).map((l) => ({ label: l.label, amount: round2(l.amount) }))
    const signed = t.type === 'CREDIT' ? paise(t.amount) : -paise(t.amount)
    // one line says nothing new; lines that do not add up are never shown
    return { ...t, title: info.title, detail: info.detail || null, link: info.link || null, lines: lines.length > 1 && sum(lines) === signed ? lines : [] }
  })
}
