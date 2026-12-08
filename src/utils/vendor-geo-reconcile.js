/**
 * Keeps a vendor's saved map pin (vendor_profiles) and their shops' pin (shops.lat/lng — what every "nearby" feature reads)
 * in step, and clears the caches that hold the old place. Safe to run any time; it only touches shops that are out of step.
 *
 * Migration 259's trigger does the same copy inside the profile write; this adds the cache invalidation, repairs rows written
 * before that trigger existed, and runs on boot and on a timer as a safety net.
 */
import { query } from '../config/database.js'
import { logger } from '../config/logger.js'
import { onShopLocationChanged } from './shop-location-sync.js'

const VALID_PROFILE = `p.latitude BETWEEN -90 AND 90 AND p.longitude BETWEEN -180 AND 180 AND NOT (p.latitude = 0 AND p.longitude = 0)`

/**
 * @param {{ vendorId?: string|null, force?: boolean }} [opts] force = trust the profile pin even if the shop row is newer
 * @returns {Promise<{ moved: string[], pincodes: string[] }>} shop ids whose pin / serviceable pincodes were corrected
 */
export async function reconcileVendorGeo({ vendorId = null, force = false } = {}) {
  const { rows: moved } = await query(
    `UPDATE shops s
        SET lat = p.latitude, lng = p.longitude, updated_at = NOW()
       FROM vendor_profiles p
      WHERE p.vendor_id = s.vendor_id AND s.is_platform = false AND s.deleted_at IS NULL
        AND ($1::uuid IS NULL OR s.vendor_id = $1)
        AND ${VALID_PROFILE}
        AND (s.lat IS DISTINCT FROM p.latitude OR s.lng IS DISTINCT FROM p.longitude)
        AND ($2::boolean OR (s.lat = 0 AND s.lng = 0) OR p.updated_at > COALESCE(s.updated_at, s.created_at))
      RETURNING s.id`, [vendorId, force])
  const { rows: pins } = await query(
    `UPDATE shops
        SET serviceable_pincodes = array_append(serviceable_pincodes, pincode), updated_at = NOW()
      WHERE vendor_id IS NOT NULL AND is_platform = false AND deleted_at IS NULL
        AND ($1::uuid IS NULL OR vendor_id = $1)
        AND pincode ~ '^[1-9][0-9]{5}$' AND NOT (pincode = ANY(serviceable_pincodes))
      RETURNING id`, [vendorId])
  const ids = [...new Set([...moved, ...pins].map((r) => r.id))]
  if (ids.length) {
    logger.info({ moved: moved.length, pincodes: pins.length, vendorId }, 'vendor geo reconcile corrected shops')
    await onShopLocationChanged(ids)
  }
  return { moved: moved.map((r) => r.id), pincodes: pins.map((r) => r.id) }
}

/** Run once now (after boot) and then every `everyMs` (default 30 min). Never throws. */
export function startVendorGeoReconcile({ everyMs = 30 * 60 * 1000 } = {}) {
  const run = () => reconcileVendorGeo().catch((err) => logger.warn({ err: err.message }, 'vendor geo reconcile failed'))
  setTimeout(run, 15_000).unref?.()
  const t = setInterval(run, everyMs)
  t.unref?.()
  return t
}
