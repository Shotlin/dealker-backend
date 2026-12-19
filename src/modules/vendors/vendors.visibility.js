/**
 * "Why am I (not) getting requests?" — the checks behind every nearby feature (repairs, exchange, sell, B2B demand, search),
 * for one vendor, in plain words, with a one-tap repair for what can be repaired automatically.
 *
 * Everything the customer-facing features need from a vendor is: an approved vendor, an active login, a live shop, a real
 * pin that matches the vendor's saved pin, the shop's own pincode in its serviceable list, and a phone registered for alerts.
 */
import { query } from '../../config/database.js'
import { haversineKm } from '../../utils/distance.js'
import { reconcileVendorGeo } from '../../utils/vendor-geo-reconcile.js'
import { invalidateVendorStaffCache } from '../../middlewares/vendor-scope.js'
import { radiusKm as exchangeRadiusKm } from '../sell-requests/exchange-radius.js'
import { readRadius } from '../service-radius/service-radius.routes.js'

const LIVE_STATUSES = ['VERIFIED', 'ACTIVE']
const PIN_RE = /^[1-9][0-9]{5}$/
const realPin = (lat, lng) => lat != null && lng != null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && !(Number(lat) === 0 && Number(lng) === 0)

const check = (key, label, ok, detail, extra = {}) => ({ key, label, ok, detail, ...extra })

/**
 * @param {string} vendorId
 * @param {string|null} userId the logged-in user (for the login + alert-device checks)
 */
export async function checkVendorVisibility(vendorId, userId = null) {
  const { rows: vr } = await query(
    `SELECT v.id, v.name, v.status, v.is_active, v.deleted_at, p.latitude, p.longitude, p.pincode AS profile_pincode, p.city AS profile_city
       FROM vendors v LEFT JOIN vendor_profiles p ON p.vendor_id = v.id WHERE v.id = $1`, [vendorId])
  const v = vr[0]
  if (!v) return { ok: false, checks: [check('vendor', 'Store', false, 'This store was not found.')], summary: 'Store not found' }
  const { rows: shops } = await query(
    `SELECT id, name, is_active, warehouse_status, lat, lng, pincode, serviceable_pincodes, updated_at
       FROM shops WHERE vendor_id = $1 AND is_platform = false AND deleted_at IS NULL ORDER BY created_at`, [vendorId])
  const shop = shops.find((s) => s.is_active) || shops[0] || null
  const checks = []

  const approved = !v.deleted_at && v.is_active && LIVE_STATUSES.includes(v.status)
  checks.push(check('approved', 'Store approved', approved,
    approved ? 'Your store is approved.' : v.deleted_at ? 'This store was removed.' : !v.is_active ? 'Your store is switched off. Contact Dealkr support.' : `Your store is not approved yet (status: ${String(v.status).replace(/_/g, ' ').toLowerCase()}). Finish KYC and wait for approval.`))

  if (userId) {
    const { rows: m } = await query(
      `SELECT 1 FROM vendor_users WHERE vendor_id = $1 AND user_id = $2 AND is_active AND deleted_at IS NULL LIMIT 1`, [vendorId, userId])
    checks.push(check('login', 'This login belongs to the store', m.length > 0, m.length ? 'Alerts for this store come to this login.' : 'This login is not linked to the store, so alerts go elsewhere.'))
    const { rows: all } = await query(`SELECT COUNT(*)::int AS n FROM vendor_users WHERE user_id = $1 AND is_active AND deleted_at IS NULL`, [userId])
    if (all[0].n > 1) checks.push(check('multi', 'One store per login', true, `This login owns ${all[0].n} stores. The app shows the one you are in right now; open the other store to see its requests.`, { info: true }))
  }

  checks.push(check('shop', 'Shop is live', !!shop && shop.is_active && shop.warehouse_status === 'OPERATIONAL',
    !shop ? 'No shop exists for this store yet. Complete your business profile and KYC.' : !shop.is_active ? 'Your shop is switched off.' : shop.warehouse_status !== 'OPERATIONAL' ? `Your shop is marked ${String(shop.warehouse_status).toLowerCase()}.` : 'Your shop is live.',
    { fixable: !shop && approved }))

  if (shop) {
    const pinOk = realPin(shop.lat, shop.lng)
    checks.push(check('pin', 'Shop location is set', pinOk, pinOk ? 'Customers near this pin find you.' : 'Your shop has no real map pin. Set your location on the map.', { fixable: realPin(v.latitude, v.longitude) }))
    if (pinOk && realPin(v.latitude, v.longitude)) {
      const km = haversineKm(Number(v.latitude), Number(v.longitude), Number(shop.lat), Number(shop.lng))
      const same = km != null && km < 0.02
      checks.push(check('pin_sync', 'Saved pin matches the search pin', same,
        same ? 'The pin you saved is the one customers search from.' : `The pin you saved is ${km == null ? 'different from' : `${km.toFixed(1)} km away from`} the pin customers search from. Tap “Fix now”.`, { fixable: true }))
    }
    const pinOkArea = PIN_RE.test(String(shop.pincode || ''))
    const serves = pinOkArea && (shop.serviceable_pincodes || []).includes(shop.pincode)
    checks.push(check('area', 'Your area (pincode) is served', serves,
      !pinOkArea ? 'Your shop has no valid 6-digit pincode. Update your address.' : serves ? `Your shop serves ${shop.pincode}.` : `Your shop does not list its own pincode ${shop.pincode} as served. Tap “Fix now”.`, { fixable: pinOkArea && !serves }))
  }

  const { rows: rp } = await query('SELECT accepting_requests FROM repair_vendor_profiles WHERE vendor_id = $1', [vendorId])
  const accepting = rp[0]?.accepting_requests ?? true
  checks.push(check('repairs', 'Accepting repair requests', accepting, accepting ? 'You receive repair requests.' : 'You switched off repair requests in Repairs → Settings.'))

  if (userId) {
    const { rows: t } = await query(`SELECT 1 FROM fcm_tokens WHERE user_id = $1 AND app IN ('vendor','all') AND is_active LIMIT 1`, [userId]).catch(() => ({ rows: [{}] }))
    checks.push(check('alerts', 'Phone gets alerts', t.length > 0, t.length ? 'This phone is registered for alerts.' : 'No phone is registered for alerts for this login. Open the app on your phone, log in and allow notifications.'))
  }

  const failing = checks.filter((c) => !c.ok)
  return {
    ok: failing.length === 0,
    summary: failing.length === 0 ? 'Everything is in place — you will receive requests near your shop.' : `${failing.length} thing${failing.length === 1 ? '' : 's'} may stop requests reaching you.`,
    fixable: failing.some((c) => c.fixable),
    radiusKm: await exchangeRadiusKm().catch(() => null),
    // All three km limits the admin set (Settings → Request radius), so the app can say "you get sell requests within N km".
    radius: await readRadius().then(({ exchangeKm, sellKm, repairKm }) => ({ exchangeKm, sellKm, repairKm })).catch(() => null),
    location: shop && realPin(shop.lat, shop.lng) ? { lat: Number(shop.lat), lng: Number(shop.lng), pincode: shop.pincode } : null,
    checks,
  }
}

/** Repair what can be repaired automatically, clear every cache that held the old place, then re-check. */
export async function fixVendorVisibility(vendorId, userId = null, { ensureShop } = {}) {
  await reconcileVendorGeo({ vendorId, force: true })
  const before = await checkVendorVisibility(vendorId, userId)
  if (before.checks.some((c) => c.key === 'shop' && !c.ok && c.fixable) && ensureShop) await ensureShop(vendorId)
  if (userId) await invalidateVendorStaffCache(userId, vendorId)
  await reconcileVendorGeo({ vendorId, force: true })
  return checkVendorVisibility(vendorId, userId)
}
