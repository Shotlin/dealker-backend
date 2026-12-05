/**
 * "Your product / campaign / auction is live" and "order completed" alerts for the vendor app.
 *
 * Call these AFTER the change is committed. Fire-and-forget: they never throw into the caller.
 *
 * @module utils/live-alerts
 */
import { query } from '../config/database.js'
import { logger } from '../config/logger.js'
import { pingVendors } from './vendor-live.js'

const quietly = (label, fn) => fn().catch((err) => logger.debug({ err: err.message, label }, 'live alert failed (non-critical)'))

/** `target` decides which page the app's celebration screen opens. */
function announceLive(vendorId, target, targetId, title, body) {
  pingVendors([vendorId], { kind: 'live', push: true, title, body, data: { event: `live:${target}`, target, targetId, message: body } })
}

export function productLive(shopProductId) {
  return quietly('product', async () => {
    const { rows: [r] } = await query(
      `SELECT s.vendor_id, p.name, sp.listing_status FROM shop_products sp
         JOIN shops s ON s.id = sp.shop_id JOIN products p ON p.id = sp.product_id
        WHERE sp.id = $1 AND sp.deleted_at IS NULL AND sp.approval_status = 'APPROVED'`, [shopProductId])
    // A paused / draft listing is approved but not visible to buyers, so it is not announced as live.
    if (!r?.vendor_id || (r.listing_status && r.listing_status !== 'ACTIVE')) return
    announceLive(r.vendor_id, 'product', shopProductId, '🎉 Your product is live', `${r.name} is approved and buyers can see it now.`)
  })
}

export function campaignLive(campaignId) {
  return quietly('campaign', async () => {
    const { rows: [c] } = await query(
      `SELECT vendor_id, name FROM ad_campaigns
        WHERE id = $1 AND status = 'ACTIVE' AND starts_on <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
          AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.type = 'VENDOR_LIVE' AND n.data->>'targetId' = $1::text)`, [campaignId])
    if (!c) return
    announceLive(c.vendor_id, 'campaign', campaignId, '🚀 Your campaign is live', `${c.name} has started showing to buyers.`)
  })
}

export function auctionLive(auction) {
  if (!auction?.vendor_id) return
  announceLive(auction.vendor_id, 'auction', auction.id, '🔨 Your auction is live', `${auction.title} — bidding has started.`)
}

/** Approved by HQ but its start time is still ahead. */
export function auctionApproved(auction) {
  if (!auction?.vendor_id) return
  pingVendors([auction.vendor_id], {
    kind: 'auction', push: true, title: '✅ Auction approved',
    body: `${auction.title} is approved. We will ring you when it goes live.`,
    data: { auctionId: auction.id },
  })
}

/**
 * Ring each vendor once when their part of an order is delivered. Safe to call from every delivery path
 * (courier webhook, tracking poll, HQ override): an order already announced is skipped.
 *
 * @param {{sellerOrderId?: string, orderId?: string}} ref
 */
export function orderDelivered({ sellerOrderId = null, orderId = null }) {
  return quietly('order', async () => {
    const { rows } = await query(
      `SELECT so.id, so.vendor_id, so.order_id, so.seller_order_number FROM seller_orders so
        WHERE (so.id = $1::uuid OR so.order_id = $2::uuid) AND so.status IN ('DELIVERED', 'CLOSED')
          AND NOT EXISTS (SELECT 1 FROM notifications n
                           WHERE n.type = 'VENDOR_ORDER' AND n.data->>'doneSellerOrderId' = so.id::text)`,
      [sellerOrderId, orderId])
    for (const so of rows) {
      pingVendors([so.vendor_id], {
        kind: 'order', push: true, title: '✅ Order completed',
        body: `Order ${so.seller_order_number} was delivered.`,
        data: { orderId: so.order_id, doneSellerOrderId: so.id },
      })
    }
  })
}

/** An HQ deal just started: ring every vendor whose listing was approved into it. */
export function dealLive(campaignId) {
  return quietly('deal', async () => {
    const { rows } = await query(
      `SELECT DISTINCT e.vendor_id, c.name FROM deal_entries e JOIN promo_campaigns c ON c.id = e.campaign_id
        WHERE c.id = $1 AND c.status = 'ACTIVE' AND e.status = 'APPROVED'`, [campaignId])
    for (const r of rows) announceLive(r.vendor_id, 'deal', campaignId, '🎉 Your deal is live', `${r.name} has started with your products in it.`)
  })
}

/**
 * Ad campaigns approved ahead of their start date go live with no write to hook, so the minute worker asks
 * for the ones whose day has arrived and that were never announced (campaignLive records the notification).
 */
export function announceCampaignsStartingToday() {
  return quietly('campaign-sweep', async () => {
    const { rows } = await query(
      `SELECT c.id FROM ad_campaigns c
        WHERE c.status = 'ACTIVE' AND c.starts_on = (NOW() AT TIME ZONE 'Asia/Kolkata')::date
          AND EXISTS (SELECT 1 FROM vendor_users u WHERE u.vendor_id = c.vendor_id AND u.is_active AND u.deleted_at IS NULL)
        LIMIT 200`)
    for (const { id } of rows) await campaignLive(id)
  })
}
