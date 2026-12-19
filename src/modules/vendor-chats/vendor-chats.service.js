/**
 * One inbox for every chat a vendor is in: auction buyers, sell-request customers, repair customers and Dealkr
 * support. Each row says what the chat is about, the last message, how many are unread, and whether it is closed.
 * Opening a row goes to the existing chat screen for that kind; nothing here writes.
 *
 * @module modules/vendor-chats/vendor-chats.service
 */
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { lockedCharge } from '../deal-fees/deal-fees.service.js'

const PER_KIND = 100
const iso = (d) => (d ? new Date(d).toISOString() : null)
const preview = (b) => (String(b ?? '').trim() ? String(b).trim().slice(0, 120) : 'Attachment')

const SELL_WRITABLE = ['PENDING', 'IN_PROGRESS', 'APPROVED']
const REPAIR_DONE = ['COMPLETED', 'REJECTED', 'CANCELLED', 'FAILED']

async function auctionThreads(vendorId) {
  const { rows } = await query(
    `SELECT a.id, a.title, a.auction_number, a.status, m.body, m.created_at AS at,
            (SELECT COUNT(*)::int FROM auction_messages u WHERE u.auction_id = a.id AND u.buyer_id = a.winner_id AND u.sender_role = 'BUYER' AND u.read_at IS NULL) AS unread
       FROM auctions a
       JOIN LATERAL (SELECT body, created_at FROM auction_messages x WHERE x.auction_id = a.id AND x.buyer_id = a.winner_id ORDER BY x.id DESC LIMIT 1) m ON TRUE
      WHERE a.vendor_id = $1 AND a.winner_id IS NOT NULL
      ORDER BY m.created_at DESC LIMIT ${PER_KIND}`, [vendorId])
  return rows.map((r) => ({
    kind: 'AUCTION', id: r.id, title: r.title, subtitle: r.auction_number ? `Auction ${r.auction_number}` : 'Auction buyer',
    preview: preview(r.body), at: iso(r.at), unread: r.unread, closed: r.status !== 'SOLD', closedLabel: 'Auction finished', locked: false,
  }))
}

async function sellThreads(vendorId) {
  const { rows } = await query(
    `SELECT r.id, r.code, r.model_name, r.status, r.assigned_vendor_id, m.body, m.at,
            (SELECT COUNT(*)::int FROM sell_request_messages u WHERE u.request_id = r.id AND u.vendor_id = $1 AND u.sender_role = 'CUSTOMER' AND u.vendor_read_at IS NULL) AS unread
       FROM sell_requests r
       JOIN LATERAL (SELECT body, created_at AS at FROM sell_request_messages x WHERE x.request_id = r.id AND x.vendor_id = $1 ORDER BY x.id DESC LIMIT 1) m ON TRUE
      ORDER BY m.at DESC LIMIT ${PER_KIND}`, [vendorId])
  const out = []
  for (const r of rows) {
    const closed = !SELL_WRITABLE.includes(r.status) || (r.assigned_vendor_id && r.assigned_vendor_id !== vendorId)
    // While sell fees are on, the accepted vendor sees nothing of the chat until its lead fee is paid.
    const locked = r.assigned_vendor_id === vendorId ? Boolean(await lockedCharge(r.id, vendorId)) : false
    out.push({
      kind: 'SELL', id: r.id, title: r.model_name, subtitle: `Sell request ${r.code}`,
      preview: locked ? 'Pay the lead fee to read this chat' : preview(r.body), at: iso(r.at), unread: locked ? 0 : r.unread,
      closed: Boolean(closed), closedLabel: r.status === 'COMPLETED' ? 'Sale completed' : 'Sale closed', locked,
    })
  }
  return out
}

async function repairThreads(vendorId) {
  const { rows } = await query(
    `SELECT r.id, r.code, r.status, m.body, m.at,
            (SELECT brand || ' ' || model FROM repair_items i WHERE i.request_id = r.id ORDER BY line_no LIMIT 1) AS device,
            (SELECT COUNT(*)::int FROM repair_items i WHERE i.request_id = r.id) AS devices,
            (SELECT COUNT(*)::int FROM repair_messages u WHERE u.request_id = r.id AND u.sender_role = 'CUSTOMER' AND u.read_at IS NULL) AS unread
       FROM repair_requests r
       JOIN LATERAL (SELECT body, created_at AS at FROM repair_messages x WHERE x.request_id = r.id ORDER BY x.id DESC LIMIT 1) m ON TRUE
      WHERE r.assigned_vendor_id = $1
      ORDER BY m.at DESC LIMIT ${PER_KIND}`, [vendorId])
  const out = []
  for (const r of rows) {
    const locked = Boolean(await lockedCharge(r.id, vendorId))
    out.push({
      kind: 'REPAIR', id: r.id, title: r.devices > 1 ? `${r.devices} devices` : (r.device || 'Repair'), subtitle: `Repair ${r.code}`,
      preview: locked ? 'Pay the lead fee to read this chat' : preview(r.body), at: iso(r.at), unread: locked ? 0 : r.unread,
      closed: REPAIR_DONE.includes(r.status), closedLabel: r.status === 'COMPLETED' ? 'Repair completed' : 'Repair closed', locked,
    })
  }
  return out
}

async function supportThreads(userId) {
  const { rows } = await query(
    `SELECT t.id, t.ticket_number, t.subject, t.status, t.description, t.created_at, m.body, m.at
       FROM support_tickets t
       LEFT JOIN LATERAL (SELECT body, created_at AS at FROM support_messages x WHERE x.ticket_id = t.id AND NOT x.is_internal ORDER BY x.created_at DESC LIMIT 1) m ON TRUE
      WHERE t.user_id = $1
      ORDER BY COALESCE(m.at, t.created_at) DESC LIMIT ${PER_KIND}`, [userId])
  return rows.map((r) => ({
    kind: 'SUPPORT', id: r.id, title: r.subject, subtitle: `Dealkr support · ${r.ticket_number}`,
    preview: preview(r.body ?? r.description), at: iso(r.at ?? r.created_at), unread: 0,
    closed: ['RESOLVED', 'CLOSED'].includes(r.status), closedLabel: 'Resolved', locked: false,
  }))
}

/** All chats of a vendor, newest first. A kind that fails to load is skipped, never the whole inbox. */
export async function listVendorChats({ vendorId, userId }) {
  const kinds = [
    vendorId && auctionThreads(vendorId), vendorId && sellThreads(vendorId), vendorId && repairThreads(vendorId), userId && supportThreads(userId),
  ].filter(Boolean)
  const parts = await Promise.allSettled(kinds)
  for (const p of parts) if (p.status === 'rejected') logger.error({ err: p.reason }, 'vendor chat inbox: one kind failed')
  const threads = parts.flatMap((p) => (p.status === 'fulfilled' ? p.value : []))
  // A finished chat cannot always be opened again (auction chats close with the auction), so it must not hold the badge up.
  for (const t of threads) if (t.closed) t.unread = 0
  threads.sort((a, b) => String(b.at).localeCompare(String(a.at)))
  return { threads, unread: threads.reduce((n, t) => n + t.unread, 0) }
}
