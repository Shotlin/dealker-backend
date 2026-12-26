/**
 * Exchange is a LOCAL offer: a customer only sees / can use it when a vendor that offers exchange sells
 * within `sell_settings.exchange_radius_km` (default 5 km) of them. Fail closed — unknown location = no exchange.
 *
 * Location, in order: the signed-in customer's default address (what the app header shows), then the
 * `lat`/`lng` the app sends from the device (guests). Vendor products only; Dealkr-owned products are unchanged.
 *
 * @module modules/sell-requests/exchange-radius
 */

import { query } from '../../config/database.js'
import { SellError } from './sell-requests.service.js'

export const DEFAULT_RADIUS_KM = 5

const validCoords = (lat, lng) => {
  const a = Number(lat), b = Number(lng)
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 && !(a === 0 && b === 0) ? { lat: a, lng: b } : null
}

export async function radiusKm() {
  const { rows } = await query('SELECT exchange_radius_km FROM sell_settings WHERE id = TRUE')
  const v = Number(rows[0]?.exchange_radius_km)
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_RADIUS_KM
}

/** @returns {Promise<{lat:number,lng:number}|null>} */
export async function resolveCoords(request, extra = {}) {
  const userId = request?.user?.id
  if (userId) {
    const { rows } = await query(
      `SELECT lat, lng FROM addresses WHERE user_id = $1 AND deleted_at IS NULL AND lat IS NOT NULL AND lng IS NOT NULL
          AND NOT (lat = 0 AND lng = 0)
        ORDER BY is_default DESC NULLS LAST, updated_at DESC LIMIT 1`, [userId])
    const fromAddress = rows[0] && validCoords(rows[0].lat, rows[0].lng)
    if (fromAddress) return fromAddress
  }
  const q = request?.query || {}
  const b = request?.body || {}
  return validCoords(extra.lat ?? q.lat ?? b.lat, extra.lng ?? q.lng ?? b.lng)
}

/**
 * The pin of ONE chosen delivery address (cart / checkout). Never falls back to another address or to the device:
 * an exchange must be decided for exactly the address the order goes to. No address id = the default rule above.
 */
export async function coordsForAddress(userId, addressId) {
  if (!addressId) return resolveCoords({ user: { id: userId } })
  const { rows } = await query('SELECT lat, lng FROM addresses WHERE id::text = $1 AND user_id = $2 AND deleted_at IS NULL', [String(addressId), userId])
  return rows[0] && rows[0].lat != null && rows[0].lng != null ? validCoords(rows[0].lat, rows[0].lng) : null
}

const HAV = `(6371 * acos(LEAST(1, GREATEST(-1,
   cos(radians($1)) * cos(radians(s.lat)) * cos(radians(s.lng) - radians($2)) + sin(radians($1)) * sin(radians(s.lat)))))) `

const LIVE_VENDOR_EXCHANGE = `
  p.owner_type = 'VENDOR' AND p.exchange_enabled = TRUE AND p.is_active = TRUE AND p.deleted_at IS NULL
  AND c.exchange_enabled = TRUE AND c.deleted_at IS NULL
  AND sp.deleted_at IS NULL AND sp.is_available = TRUE AND sp.stock_quantity > 0
  AND sp.approval_status = 'APPROVED' AND sp.listing_status = 'ACTIVE' AND sp.sell_b2c IS NOT FALSE
  AND s.is_active = TRUE AND s.deleted_at IS NULL AND s.lat IS NOT NULL AND s.lng IS NOT NULL`

/** Is there a vendor offering exchange within the radius of these coordinates? (optionally for one product) */
export async function vendorExchangeNearby(coords, { productId = null } = {}) {
  if (!coords) return false
  const km = await radiusKm()
  const { rows } = await query(
    `SELECT 1 FROM shop_products sp
       JOIN products p ON p.id = sp.product_id
       JOIN categories c ON c.id = p.category_id
       JOIN shops s ON s.id = sp.shop_id
      WHERE ${LIVE_VENDOR_EXCHANGE} AND ${HAV} <= $3 ${productId ? 'AND p.id = $4' : ''}
      LIMIT 1`,
    productId ? [coords.lat, coords.lng, km, productId] : [coords.lat, coords.lng, km])
  return rows.length > 0
}

/**
 * Distance (km, straight line) from these coordinates to the nearest live seller of this product that offers
 * exchange, or null when no seller of it can offer exchange at all (paused, out of stock, B2B-only, no shop pin).
 * With `shopId` only that shop counts (a cart line is fulfilled by one shop, and that shop collects the old device).
 */
export async function nearestSellerKm(coords, productId, shopId = null) {
  if (!coords) return null
  const { rows } = await query(
    `SELECT MIN(${HAV}) AS km FROM shop_products sp
       JOIN products p ON p.id = sp.product_id
       JOIN categories c ON c.id = p.category_id
       JOIN shops s ON s.id = sp.shop_id
      WHERE ${LIVE_VENDOR_EXCHANGE} AND p.id = $3 ${shopId ? 'AND s.id = $4' : ''}`,
    shopId ? [coords.lat, coords.lng, productId, shopId] : [coords.lat, coords.lng, productId])
  const v = rows[0]?.km
  return v == null ? null : Number(v)
}

/**
 * Why exchange is (not) shown for a vendor product at these coordinates. One distance query.
 * @returns {Promise<{ok:boolean, reason?:'NO_LOCATION'|'NO_LIVE_SELLER'|'TOO_FAR', nearestKm?:number, radiusKm:number}>}
 */
export async function exchangeReach(productId, coords, { shopId = null } = {}) {
  const km = await radiusKm()
  if (!coords) return { ok: false, reason: 'NO_LOCATION', radiusKm: km }
  const nearest = await nearestSellerKm(coords, productId, shopId)
  if (nearest == null) return { ok: false, reason: 'NO_LIVE_SELLER', radiusKm: km }
  if (nearest <= km) return { ok: true, nearestKm: Math.round(nearest * 10) / 10, radiusKm: km }
  // rounded up, so 5.02 km never reads as "5 km away, limit 5 km"
  return { ok: false, reason: 'TOO_FAR', nearestKm: Math.ceil(nearest * 10) / 10, radiusKm: km }
}

/**
 * Throws NOT_ELIGIBLE when the product is vendor-owned and no seller of it is within the radius.
 * Dealkr-owned products pass (the radius is a vendor-offer rule).
 */
export async function assertExchangeNearby(productId, coords, opts = {}) {
  const { rows } = await query('SELECT owner_type FROM products WHERE id = $1', [productId])
  if (rows[0]?.owner_type !== 'VENDOR') return
  const reach = await exchangeReach(productId, coords, opts)
  if (!reach.ok) {
    throw Object.assign(new SellError('NOT_ELIGIBLE', `Exchange is only available within ${reach.radiusKm} km of the seller`, 404), { reach })
  }
}

export async function productIsVendorOwned(productId) {
  const { rows } = await query('SELECT owner_type FROM products WHERE id = $1', [productId])
  return rows[0]?.owner_type === 'VENDOR'
}
