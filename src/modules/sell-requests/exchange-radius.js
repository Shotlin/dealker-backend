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
        ORDER BY is_default DESC NULLS LAST, updated_at DESC LIMIT 1`, [userId])
    const fromAddress = rows[0] && validCoords(rows[0].lat, rows[0].lng)
    if (fromAddress) return fromAddress
  }
  const q = request?.query || {}
  const b = request?.body || {}
  return validCoords(extra.lat ?? q.lat ?? b.lat, extra.lng ?? q.lng ?? b.lng)
}

const HAV = `(6371 * acos(LEAST(1, GREATEST(-1,
   cos(radians($1)) * cos(radians(s.lat)) * cos(radians(s.lng) - radians($2)) + sin(radians($1)) * sin(radians(s.lat)))))) `

const LIVE_VENDOR_EXCHANGE = `
  p.owner_type = 'VENDOR' AND p.exchange_enabled = TRUE AND p.is_active = TRUE AND p.deleted_at IS NULL
  AND c.exchange_enabled = TRUE AND c.deleted_at IS NULL
  AND sp.deleted_at IS NULL AND sp.is_available = TRUE AND sp.stock_quantity > 0
  AND sp.approval_status = 'APPROVED' AND sp.listing_status = 'ACTIVE'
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
 * Throws NOT_ELIGIBLE when the product is vendor-owned and no seller of it is within the radius.
 * Dealkr-owned products pass (the radius is a vendor-offer rule).
 */
export async function assertExchangeNearby(productId, coords) {
  const { rows } = await query('SELECT owner_type FROM products WHERE id = $1', [productId])
  if (rows[0]?.owner_type !== 'VENDOR') return
  if (!(await vendorExchangeNearby(coords, { productId }))) {
    throw new SellError('NOT_ELIGIBLE', 'Exchange is only available within a few km of the seller', 404)
  }
}

export async function productIsVendorOwned(productId) {
  const { rows } = await query('SELECT owner_type FROM products WHERE id = $1', [productId])
  return rows[0]?.owner_type === 'VENDOR'
}
