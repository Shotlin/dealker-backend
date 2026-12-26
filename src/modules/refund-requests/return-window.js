/**
 * How many days after delivery an order (or one parcel) can be returned. The customer's deadline and the day the seller
 * is paid both come from here, so a seller is never paid while the customer can still send the item back.
 *
 * Longest period among the items: the product's own days, but never less than the store policy
 * (Settings → Returns). A product with 0 days cannot be returned.
 */
import { query } from '../../config/database.js'

/** SQL for one item; `p` = products, `rs` = return_settings row. */
export const ITEM_DAYS = `CASE WHEN p.return_policy_days = 0 THEN 0 ELSE GREATEST(COALESCE(p.return_policy_days, 0), COALESCE(rs.window_days, 7)) END`

/** Days for one order; null when the order has no item rows (old orders). */
export async function returnWindowDays({ orderId }) {
  const { rows } = await query(
    `SELECT MAX(${ITEM_DAYS})::int AS d FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
       LEFT JOIN return_settings rs ON rs.id = 1 WHERE oi.order_id = $1`, [orderId])
  return rows[0]?.d ?? null
}
