/**
 * Keeps every Dealkr order in step with its Delhivery parcel, with nobody pressing a button.
 *
 *   recordTracking()  right after a booking: the AWB and tracking link are saved on the order, so the customer sees them
 *   syncDomain()      after every Delhivery status (webhook or poller): shipped → out for delivery → delivered
 *   syncOpenBookings() the poller: asks Delhivery about every unfinished parcel (works even without the webhook)
 *
 * syncDomain is safe to call repeatedly: every step first checks the order is not already there.
 * Services are imported lazily to avoid import cycles with courier-bookings.service.
 *
 * @module modules/courier-bookings/courier-sync
 */
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'

const SYSTEM = Object.freeze({ kind: 'ADMIN', scopeKind: 'SELL', userId: null, label: 'Delhivery' })
/** Booking statuses that mean Delhivery has the parcel. */
const MOVING = ['PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED']

/** Save the AWB + tracking link on the order itself (seller orders already get a `shipments` row when booked). */
export async function recordTracking(b, { actor = null } = {}) {
  const who = actor?.userId ? { ...SYSTEM, userId: actor.userId } : SYSTEM
  const { order_kind: kind, order_id: id, leg, awb, tracking_url: trackingUrl } = b
  if (kind === 'b2b') {
    await query(`UPDATE b2b_orders SET courier_name = 'Delhivery', awb = $2, tracking_url = $3, updated_at = NOW() WHERE id = $1`, [id, awb, trackingUrl])
  } else if (kind === 'repair') {
    const market = await import('../repairs/repairs.market.js')
    const input = { partner: 'DELHIVERY', bookingId: awb, trackingUrl }
    if (leg === 'FORWARD') await market.createDelivery(who, id, input)
    else await market.createPickup(who, id, input)
  } else if (kind === 'sell') {
    const sell = await import('../sell-requests/sell-journey.service.js')
    await sell.savePickup(who, id, { provider: 'DELHIVERY', awb, courierName: 'Delhivery', trackingUrl })
  } else if (kind === 'return') {
    const { ReturnJourneyService } = await import('../refund-requests/return-journey.service.js')
    await new ReturnJourneyService().savePickup(id, { provider: 'DELHIVERY', awb, courierName: 'Delhivery', trackingUrl }, { userId: actor?.userId || null, shopId: null })
  }
}

const SYNC = {
  async seller(b, { location, note }) {
    const target = { PICKUP_REQUESTED: 'PICKUP_SCHEDULED' }[b.status] || b.status
    if (![...MOVING, 'PICKUP_SCHEDULED', 'RTO', 'FAILED', 'CANCELLED'].includes(target)) return
    const { rows: [sh] } = await query(`SELECT id, status FROM shipments WHERE seller_order_id = $1 AND provider = 'DELHIVERY' AND awb = $2`, [b.order_id, b.awb])
    if (!sh || sh.status === target || ['DELIVERED', 'CANCELLED'].includes(sh.status)) return
    const { shipmentTracking } = await import('../order-overview/order-overview.service.js')
    await shipmentTracking.addEvent(sh.id, { status: target, note: note || 'Updated by Delhivery', location }, null)
  },

  async b2b(b) {
    if (!MOVING.includes(b.status)) return
    const read = async () => (await query('SELECT status, direct FROM b2b_orders WHERE id = $1', [b.order_id])).rows[0]
    const { b2b: orders } = await import('../b2b/b2b.service.js')
    let o = await read()
    if (o && ['PAID', 'PACKED'].includes(o.status)) {
      await orders.sellerUpdate(b.order_id, null, { status: 'DISPATCHED', courierName: 'Delhivery', awb: b.awb, trackingUrl: b.tracking_url }, { ...SYSTEM, isAdmin: true })
      o = await read()
    }
    // a direct deal is closed by the buyer checking the devices, never by the courier
    if (b.status === 'DELIVERED' && o?.status === 'DISPATCHED' && !o.direct) {
      await orders.sellerUpdate(b.order_id, null, { status: 'DELIVERED' }, { ...SYSTEM, isAdmin: true })
    }
  },

  async repair(b) {
    if (!MOVING.includes(b.status)) return
    const { rows: [r] } = await query('SELECT status FROM repair_requests WHERE id = $1', [b.order_id])
    if (!r) return
    const market = await import('../repairs/repairs.market.js')
    if (b.leg === 'REVERSE') {
      const { rows } = await query(`SELECT 1 FROM repair_events WHERE request_id = $1 AND kind = 'PICKED_UP'`, [b.order_id])
      if (r.status === 'ACCEPTED' && !rows[0]) await market.markPickedUp(SYSTEM, b.order_id, { note: 'Picked up by Delhivery' })
      return
    }
    if (r.status !== 'READY_FOR_DELIVERY') return
    const { rows: out } = await query(
      `SELECT 1 FROM repair_events WHERE request_id = $1 AND kind = 'OUT_FOR_DELIVERY'
         AND id > (SELECT COALESCE(MAX(id), 0) FROM repair_events WHERE request_id = $1 AND kind = 'IN_REPAIR')`, [b.order_id])
    if (!out[0]) await market.markOutForDelivery(SYSTEM, b.order_id, { courier: 'Delhivery', trackingUrl: b.tracking_url })
    if (b.status === 'DELIVERED') {
      const service = await import('../repairs/repairs.service.js')
      await service.deliver(SYSTEM, b.order_id, {})
    }
  },

  async sell(b) {
    const sell = await import('../sell-requests/sell-journey.service.js')
    const next = sell.pickupStatusFromShipping(b.status)
    if (!['PICKED_UP', 'IN_TRANSIT', 'RECEIVED', 'FAILED'].includes(next)) return
    const { rows: [p] } = await query('SELECT status FROM sell_pickups WHERE request_id = $1 AND awb = $2', [b.order_id, b.awb])
    if (p && p.status !== next && p.status !== 'RECEIVED') await sell.setPickupStatus(null, b.order_id, next, { note: 'Updated by Delhivery', providerStatus: b.provider_status, system: true })
  },

  async return(b) {
    const { pickupStatusFromShipping } = await import('../sell-requests/sell-journey.service.js')
    const next = pickupStatusFromShipping(b.status)
    if (!['PICKED_UP', 'IN_TRANSIT', 'RECEIVED', 'FAILED'].includes(next)) return
    const { rows: [p] } = await query('SELECT status FROM refund_pickups WHERE refund_request_id = $1 AND awb = $2', [b.order_id, b.awb])
    if (!p || p.status === next || p.status === 'RECEIVED') return
    const { ReturnJourneyService } = await import('../refund-requests/return-journey.service.js')
    await new ReturnJourneyService().setPickupStatus(b.order_id, next, 'Updated by Delhivery', null, { providerStatus: b.provider_status, system: true })
  },
}

/** Bring the order behind a booking up to the booking's status. A step that cannot run yet is tried again on the next scan. */
export async function syncDomain(b, extra = {}) {
  try {
    await SYNC[b.order_kind]?.(b, extra)
  } catch (err) {
    logger.warn({ err: err.message, code: err.code, kind: b.order_kind, orderId: b.order_id, status: b.status }, 'Delhivery: order not updated yet')
  }
}

let running = false
/** Poller: one pass over the unfinished parcels (and recently delivered ones, so a missed order step is retried). */
export async function syncOpenBookings({ limit = 100 } = {}) {
  if (running) return 0
  running = true
  try {
    const { rows } = await query(
      `SELECT order_kind, order_id, leg FROM courier_bookings
        WHERE awb IS NOT NULL AND created_at > NOW() - INTERVAL '60 days'
          AND (status NOT IN ('DELIVERED','CANCELLED','RTO') OR (status <> 'CANCELLED' AND updated_at > NOW() - INTERVAL '1 day'))
        ORDER BY updated_at LIMIT $1`, [limit])
    if (!rows.length) return 0
    const courier = await import('./courier-bookings.service.js')
    let done = 0
    for (const r of rows) {
      try { await courier.refreshBooking(r.order_kind, r.order_id, r.leg); done++ } catch (err) {
        if (err.code === 'DELHIVERY_OFF' || err.code === 'DELHIVERY_NOT_CONFIGURED') return done
        logger.warn({ err: err.message, kind: r.order_kind, orderId: r.order_id }, 'Delhivery status poll failed')
      }
    }
    return done
  } finally { running = false }
}

export function startCourierPoller(everyMs = 5 * 60 * 1000) {
  const run = async () => {
    await syncOpenBookings().catch((err) => logger.warn({ err: err.message }, 'Delhivery poller failed'))
    // repair courier charges a shop could not pay yet (its wallet was too low)
    await import('../repairs/repairs.courier.js').then((m) => m.collectFromShops()).catch((err) => logger.warn({ err: err.message }, 'repair courier charge retry failed'))
  }
  setTimeout(run, 45_000).unref?.()
  setInterval(run, everyMs).unref?.()
}
