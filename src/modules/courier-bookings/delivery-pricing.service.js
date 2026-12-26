/**
 * Which price a cart order's delivery uses: Dealkr's own formula (fee_settings) or Delhivery's live price.
 *
 * One choice for retail orders and one for wholesale orders. Repairs have their own rules (repairs.courier.js).
 * The free-delivery threshold and free-delivery coupons still apply on top of either price (TotalsEngine).
 *
 * @module modules/courier-bookings/delivery-pricing.service
 */
import { query } from '../../config/database.js'
import { deliveryRate } from './courier-bookings.service.js'

export const FLOWS = ['RETAIL', 'WHOLESALE']
const DEFAULT_ITEM_GRAMS = 500      // same estimate the Delhivery booking starts from
const CART_WAIT_MS = 3000           // a cart must open fast: after this the last known or backup price is used
const fail = (message) => Object.assign(new Error(message), { statusCode: 422, code: 'VALIDATION' })
const view = (r) => ({ flow: r.flow, mode: r.mode, backupPrice: Number(r.backup_price), updatedAt: r.updated_at })

export async function listPricing() {
  const { rows } = await query('SELECT * FROM delivery_pricing ORDER BY flow')
  return rows.map(view)
}

export async function savePricing(flow, { mode, backupPrice } = {}, actorId = null) {
  if (!FLOWS.includes(flow)) throw fail('Unknown order type')
  if (!['OWN', 'COURIER'].includes(mode)) throw fail('Choose own price or Delhivery price')
  const price = Math.round(Number(backupPrice) * 100) / 100
  if (!(price > 0 && price <= 5000)) throw fail('Enter a backup price from ₹1 to ₹5,000')
  const { rows } = await query(
    `INSERT INTO delivery_pricing (flow, mode, backup_price, updated_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (flow) DO UPDATE SET mode = $2, backup_price = $3, updated_by = $4, updated_at = NOW() RETURNING *`, [flow, mode, price, actorId])
  return view(rows[0])
}

/** The pincode this cart is going to: the chosen address, else the default one. A chosen address is never swapped for another. */
async function customerPin(userId, addressId) {
  const { rows } = addressId
    ? await query('SELECT pincode FROM addresses WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [addressId, userId])
    : await query('SELECT pincode FROM addresses WHERE user_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC, created_at DESC LIMIT 1', [userId])
  return rows[0]?.pincode || null
}

/**
 * Courier price per shop for a cart: Map shopId → { amount, source: 'DELHIVERY'|'BACKUP', pincode }, or null when this kind of
 * order uses Dealkr's own price. Rounded up to a whole rupee, because the apps show whole rupees. Priced as a prepaid parcel, because the payment method is not chosen yet.
 */
export async function courierPrices({ userId, addressId = null, priceMode = 'retail', shopGroups = [] }) {
  const { rows: [cfg] } = await query('SELECT * FROM delivery_pricing WHERE flow = $1', [priceMode === 'wholesale' ? 'WHOLESALE' : 'RETAIL'])
  if (cfg?.mode !== 'COURIER' || !shopGroups.length) return null
  const itemIds = shopGroups.flatMap((g) => (g.items || []).map((i) => i.shopProductId)).filter(Boolean)
  const [pin, shops, products] = await Promise.all([
    customerPin(userId, addressId),
    query('SELECT id, pincode FROM shops WHERE id = ANY($1::uuid[])', [shopGroups.map((g) => g.shopId)]),
    query('SELECT id, weight_grams FROM shop_products WHERE id = ANY($1::uuid[])', [itemIds]),
  ])
  const shopPin = new Map(shops.rows.map((s) => [s.id, s.pincode]))
  const grams = new Map(products.rows.map((p) => [p.id, Number(p.weight_grams) || 0]))
  const priced = await Promise.all(shopGroups.map(async (g) => {
    const weightGrams = (g.items || []).reduce((sum, i) => sum + (grams.get(i.shopProductId) || DEFAULT_ITEM_GRAMS) * Math.max(1, Number(i.quantity) || 1), 0)
    const live = await deliveryRate({ leg: 'FORWARD', shopPin: shopPin.get(g.shopId), customerPin: pin, weightGrams, waitMs: CART_WAIT_MS })
    return [g.shopId, { amount: Math.ceil(live > 0 ? live : Number(cfg.backup_price)), source: live > 0 ? 'DELHIVERY' : 'BACKUP', pincode: pin }]
  }))
  return new Map(priced)
}
