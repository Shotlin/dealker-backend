/**
 * Sell-request radius: a vendor sees (and is pinged about) an open sell request only when one of its live shops is
 * within `sell_settings.request_radius_km` of the seller's pickup point. Same rule as repair's `nearestShop`:
 *   - pickup pin known  → straight-line distance to any live shop ≤ radius, OR
 *   - same pincode      → the shop's pincode / serviceable pincodes include the pickup pincode, OR
 *   - no pin and no pincode (old requests) → same city, or everyone when the city is unknown too.
 * Requests a vendor already offered on or was given stay visible whatever the distance.
 *
 * @module modules/sell-requests/sell-radius
 */

import { query } from '../../config/database.js'

export const DEFAULT_SELL_RADIUS_KM = 15

const RADIUS = `(SELECT COALESCE(ss.request_radius_km, ${DEFAULT_SELL_RADIUS_KM}) FROM sell_settings ss WHERE ss.id = TRUE)`

/**
 * SQL predicate (request alias `r`) — true when vendor `vendorRef` (a bind like `$3` or a column) has a live shop near it.
 * @param {string} vendorRef
 */
export const sellNearSql = (vendorRef) => `EXISTS (
  SELECT 1 FROM shops s WHERE s.vendor_id = ${vendorRef} AND s.deleted_at IS NULL AND s.is_active AND (
    (r.pickup_pincode IS NOT NULL AND (s.pincode = r.pickup_pincode OR r.pickup_pincode = ANY(COALESCE(s.serviceable_pincodes, '{}'))))
    OR (r.pickup_lat IS NOT NULL AND r.pickup_lng IS NOT NULL AND s.lat IS NOT NULL AND s.lng IS NOT NULL
        AND NOT (s.lat = 0 AND s.lng = 0)
        AND (6371 * acos(LEAST(1, GREATEST(-1,
              cos(radians(r.pickup_lat)) * cos(radians(s.lat)) * cos(radians(s.lng) - radians(r.pickup_lng))
              + sin(radians(r.pickup_lat)) * sin(radians(s.lat)))))) <= ${RADIUS})
    OR (r.pickup_lat IS NULL AND r.pickup_pincode IS NULL
        AND (NULLIF(trim(r.customer_city), '') IS NULL OR lower(s.city) = lower(trim(r.customer_city))))
  ))`

/** Current radius (km). */
export async function sellRadiusKm() {
  const { rows } = await query('SELECT request_radius_km FROM sell_settings WHERE id = TRUE')
  const v = Number(rows[0]?.request_radius_km)
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_SELL_RADIUS_KM
}

/** Is this open SELL request within reach of this vendor? (an EXCHANGE request is never radius-limited here) */
export async function vendorNearSellRequest(client, vendorId, requestId) {
  const run = client ? client.query.bind(client) : query
  const { rows } = await run(
    `SELECT (r.kind <> 'SELL' OR ${sellNearSql('$2')}) AS ok FROM sell_requests r WHERE r.id = $1`, [requestId, vendorId])
  return rows[0]?.ok === true
}

/** Verified, active vendors near this request (for the "new device to quote" push). */
export async function nearbyVendorIds(requestId, limit = 500) {
  const { rows } = await query(
    `SELECT v.id FROM vendors v, sell_requests r
      WHERE r.id = $1 AND v.is_active AND v.status IN ('VERIFIED','ACTIVE') AND v.deleted_at IS NULL
        AND (r.kind <> 'SELL' OR ${sellNearSql('v.id')})
      ORDER BY v.created_at LIMIT $2`, [requestId, limit])
  return rows.map((x) => x.id)
}
