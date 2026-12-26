/**
 * Repair notifications to the customer (in-app + push + socket). Fire-and-forget: a failure here
 * never fails or rolls back the state change. Call AFTER the transaction commits.
 */
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'

let svc = null
async function notifications() {
  if (svc) return svc
  const { NotificationsService } = await import('../notifications/notifications.service.js')
  const { NotificationsRepository } = await import('../notifications/notifications.repository.js')
  svc = new NotificationsService(new NotificationsRepository(), null)
  return svc
}

const inr = (n) => `₹${Number(n).toLocaleString('en-IN')}`

export const COPY = {
  OFFER_RECEIVED: (r, x) => ({ title: 'You received a repair quote', body: `${r.code}: ${x.shop || 'A repair shop'} quoted ${x.total != null ? inr(x.total) : ''}. Tap to view.` }),
  OFFERS_READY: (r, x) => ({ title: 'Repair quotes are ready', body: `${r.code}: ${x.count} nearby repair ${x.count === 1 ? 'shop has' : 'shops have'} quoted. Tap to compare.` }),
  ACCEPTED: (r) => ({ title: 'Repair request accepted', body: `${r.code} is accepted. We'll update you when your device is inspected.` }),
  REJECTED: (r, x) => ({ title: 'Repair request declined', body: `${r.code} could not be accepted${x.reason ? `: ${x.reason}` : '.'}` }),
  ESTIMATE_SENT: (r, x) => ({ title: 'Your repair estimate is ready', body: `${r.code}: estimate ${x.total != null ? inr(x.total) : ''}. Review and approve it to start the repair.` }),
  RECHECK_SENT: (r, x) => ({ title: 'New problem found — approval needed', body: `${r.code}: the shop found ${x.count} more ${x.count === 1 ? 'problem' : 'problems'} (+${inr(x.total)}). Tap to approve or decline.` }),
  IN_REPAIR: (r) => ({ title: 'Repair started', body: `${r.code}: work has started on your device.` }),
  REPAIRED: (r) => ({ title: 'Your device is repaired', body: `${r.code}: repair and quality check are complete.` }),
  PICKUP_CREATED: (r, x) => ({ title: 'Download your pickup label', body: `${r.code}: ${x.courier || 'a courier'} is booked to collect your device. Download the label in the app and stick it on the box before the pickup.` }),
  READY_FOR_DELIVERY: (r, x) => x.returned
    ? { title: 'Your phone is being returned', body: `${r.code}: your phone is ready to ${r.fulfilment === 'SHOP_VISIT' ? 'collect from the shop' : 'go back to you'} (not repaired).` }
    : { title: 'Ready for delivery', body: `${r.code}: your device is ready${r.service_mode === 'PICKUP' ? ' to be delivered' : ' for pickup'}.` },
  ESTIMATE_REJECTED: (r) => ({ title: 'We will return your phone', body: `${r.code}: you declined the price. The shop will send your phone back — you will see the return in the app.` }),
  DELIVERY_CREATED: (r, x) => ({ title: x.returned ? 'Return booked' : 'Delivery booked', body: `${r.code}: a courier is booked to bring your phone back${x.courier ? ` (${x.courier})` : ''}. Open the app for the details.` }),
  OUT_FOR_DELIVERY: (r, x) => ({ title: x.returned ? 'Your phone is on its way back' : 'Out for delivery', body: `${r.code}: your phone is out for delivery${x.courier ? ` with ${x.courier}` : ''}.` }),
  COMPLETED: (r, x) => x.returned ? { title: 'Phone returned', body: `${r.code}: your phone is back with you.` } : ({ title: 'Repair completed', body: `${r.code} is complete.${r.warranty_until ? ` Warranty valid until ${r.warranty_until.toLocaleDateString('en-IN')}.` : ''}` }),
  FAILED: (r, x) => ({ title: 'We could not repair your device', body: `${r.code}: ${x.reason || 'the device could not be repaired'}. We'll arrange its return.` }),
  PAYMENT_REMINDER: (r, x) => ({ title: 'Payment pending', body: `${r.code}: pay ${inr(x.due)} so the shop can send your phone back. Tap to pay.` }),
  UPDATE: (r) => ({ title: 'Repair update', body: `${r.code}: your repair shop posted an update on your device.` }),
  MESSAGE: (r, x) => ({ title: 'New message from your repair shop', body: x.preview || `${r.code}: your repair shop sent you a message.` }),
  CANCELLED: (r) => ({ title: 'Repair request cancelled', body: `${r.code} was cancelled.` }),
}

export function repairDeepLink(kind, id) {
  if (kind === 'MESSAGE') return `/repair/${id}/chat`
  if (kind === 'PAYMENT_REMINDER') return `/repair/${id}/pay`
  if (kind === 'OFFER_RECEIVED' || kind === 'OFFERS_READY') return `/repair/${id}/quotes`
  return `/repair/${id}`
}

export function notifyRepair(kind, requestId, extra = {}) {
  if (process.env.REPAIR_NO_NOTIFY) return
  setImmediate(async () => {
    try {
      const copy = COPY[kind]
      if (!copy) return
      const { rows } = await query('SELECT * FROM repair_requests WHERE id = $1', [requestId])
      const r = rows[0]
      if (!r?.user_id || extra.skipCustomer) return
      const data = { event: `repair:${kind.toLowerCase()}`, requestId: r.id, code: r.code, status: r.status, channel: r.channel, deepLink: repairDeepLink(kind, r.id) }
      const msg = copy(r, extra)
      const n = await notifications()
      // A shop can request repairs from the vendor app too: push whichever of the two apps this login uses.
      const { rows: asVendor } = await query('SELECT 1 FROM vendor_users WHERE user_id = $1 AND is_active AND deleted_at IS NULL LIMIT 1', [r.user_id])
      await n.sendNotification(r.user_id, { ...msg, type: 'REPAIR', data, app: asVendor.length ? ['customer', 'vendor'] : 'customer' })
      try {
        const { getSocketEmitter } = await import('../../plugins/socket-emitter.js')
        getSocketEmitter()?.to(`user:${r.user_id}`).emit(data.event, { ...msg, ...data })
      } catch { /* realtime is optional */ }
    } catch (err) {
      logger.warn({ err: err.message, kind, requestId }, 'repair notification failed (non-critical)')
    }
  })
}
