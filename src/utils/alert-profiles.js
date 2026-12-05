/**
 * Which Android notification channel + sound a push uses.
 *
 * Android 8+ plays the sound of the CHANNEL, and a channel's sound can never change after the app created it,
 * so these ids/names are a contract with the apps: the vendor app creates every channel below on start-up
 * (dealker-vendor-app/lib/core/push/push_channels.dart) with the raw sound of the same name
 * (android/app/src/main/res/raw/<sound>.ogg, ios/Runner/<sound>.caf). Renaming one here without renaming it
 * there makes the push fall back to a silent default channel.
 */

export const CUSTOMER_CHANNEL = { channelId: 'dealker_notifications', sound: 'default' }
export const VENDOR_GENERAL = { channelId: 'vendor_general', sound: 'default' }
/** "Your product / campaign / auction is live" — the congratulations chime. */
export const VENDOR_CELEBRATE = { channelId: 'vendor_celebrate', sound: 'celebration_alert' }
export const CUSTOMER_ALERTS = {
  order: { channelId: 'customer_orders', sound: 'order_alert' },
  auction: { channelId: 'customer_auctions', sound: 'auction_alert' },
}
// Keyed on the event, never on the title: admins can reword order notifications.
const CUSTOMER_ORDER_RINGS = new Set(['ORDER_PLACED', 'DELIVERED'])

/** Loud, distinct alerts the vendor must not miss. */
export const VENDOR_ALERTS = {
  order: { channelId: 'vendor_orders', sound: 'order_alert' },
  repair: { channelId: 'vendor_repairs', sound: 'repair_alert' },
  sell: { channelId: 'vendor_sell', sound: 'sell_alert' },
  auction: { channelId: 'vendor_auctions', sound: 'auction_alert' },
}

// Sell/exchange events addressed to a vendor that need a human reaction right now (event = "sell_request:<name>").
const SELL_ALERT_EVENTS = new Set([
  'submitted', 'offers_refreshed', 'vendor_assigned', 'offer_accepted',
  'fulfilment_booked', 'deal_upi_added', 'approved', 'message_from_customer',
])

/**
 * @param {{app?: string, type?: string, data?: object, channelId?: string, sound?: string}} n
 * @returns {{channelId: string, sound: string}}
 */
export function resolveAlertProfile({ app = 'customer', type = '', data = {}, channelId, sound }) {
  if (channelId) return { channelId, sound: sound || 'default' } // explicit caller choice wins
  // Repair alerts ring the repair sound in both apps (each creates the `vendor_repairs` channel), including the requester's.
  if (String(type).toUpperCase() === 'REPAIR') return VENDOR_ALERTS.repair
  if (app !== 'vendor') {
    if (String(type).toUpperCase() === 'ORDER_STATUS' && CUSTOMER_ORDER_RINGS.has(data?.timelineType)) return CUSTOMER_ALERTS.order
    if (data?.event === 'auction:started') return CUSTOMER_ALERTS.auction
    return { ...CUSTOMER_CHANNEL, ...(sound ? { sound } : {}) }
  }
  if (data?.kind === 'live') return VENDOR_CELEBRATE
  if (data?.event === 'auction:started') return VENDOR_ALERTS.auction
  const t = String(type).toUpperCase()
  const kind = String(data?.kind || '').toLowerCase()
  const event = String(data?.event || '').toLowerCase()
  if (t === 'VENDOR_ORDER' || kind === 'order') return VENDOR_ALERTS.order
  if (t === 'VENDOR_REPAIR' || t === 'REPAIR' || kind === 'repair') return VENDOR_ALERTS.repair
  if (t === 'SELL_REQUEST' || kind === 'sell') {
    return SELL_ALERT_EVENTS.has(event.split(':').pop()) ? VENDOR_ALERTS.sell : VENDOR_GENERAL
  }
  return { ...VENDOR_GENERAL, ...(sound ? { sound } : {}) }
}
