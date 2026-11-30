import { query } from '../../config/database.js'

// Match the wholesale shelf: only stock this vendor can purchase is exposed.
const eligible = `s.is_active = TRUE AND s.deleted_at IS NULL AND s.vendor_id <> $1
  AND v.is_active = TRUE AND v.deleted_at IS NULL AND v.status IN ('ACTIVE', 'VERIFIED')
  AND EXISTS (SELECT 1 FROM shop_products sp JOIN products p ON p.id = sp.product_id
    WHERE sp.shop_id = s.id AND p.owner_vendor_id = s.vendor_id AND sp.sell_b2b = TRUE
      AND sp.wholesale_price > 0 AND sp.deleted_at IS NULL AND p.deleted_at IS NULL
      AND sp.approval_status = 'APPROVED' AND sp.listing_status = 'ACTIVE'
      AND sp.stock_quantity >= GREATEST(sp.min_order_qty, 1))`

// A shop's purchasable wholesale listings (same rule as `eligible` above, per listing).
const shelf = `sp.shop_id = s.id AND p.owner_vendor_id = s.vendor_id AND sp.sell_b2b = TRUE AND sp.wholesale_price > 0
  AND sp.deleted_at IS NULL AND p.deleted_at IS NULL AND sp.approval_status = 'APPROVED' AND sp.listing_status = 'ACTIVE'
  AND sp.stock_quantity >= GREATEST(sp.min_order_qty, 1)`

export async function vendorShops(vendorId, shopId = null) {
  const { rows } = await query(`SELECT s.id, s.name, s.logo_url, s.banner_url, s.city, s.state,
      s.address_line1, s.address_line2, s.pincode, s.description, s.created_at, s.is_verified, COALESCE(s.seller_rating, 0)::float AS rating,
      (SELECT COUNT(*)::int FROM shop_products sp JOIN products p ON p.id = sp.product_id WHERE ${shelf}) AS product_count,
      (SELECT COUNT(*)::int FROM shop_products sp JOIN products p ON p.id = sp.product_id WHERE ${shelf} AND sp.b2b_discount_pct > 0) AS deal_count,
      (SELECT COALESCE(json_agg(x ORDER BY x.count DESC, x.name), '[]'::json) FROM (
         SELECT c.id, c.name, c.image_url, COUNT(*)::int AS count FROM shop_products sp JOIN products p ON p.id = sp.product_id
           JOIN categories c ON c.id = p.category_id WHERE ${shelf} GROUP BY c.id, c.name, c.image_url) x) AS categories,
      CASE WHEN origin.latitude IS NULL OR origin.longitude IS NULL OR s.lat IS NULL OR s.lng IS NULL THEN NULL
      ELSE ROUND((6371 * 2 * ASIN(SQRT(LEAST(1.0,
        POWER(SIN(RADIANS(s.lat::float8 - origin.latitude::float8) / 2), 2) +
        COS(RADIANS(origin.latitude::float8)) * COS(RADIANS(s.lat::float8)) *
        POWER(SIN(RADIANS(s.lng::float8 - origin.longitude::float8) / 2), 2)))))::numeric, 1)::float END AS distance_km,
      COALESCE(s.rating_count, 0)::int AS rating_count, v.name AS vendor_name,
      (SELECT COUNT(*)::int FROM vendor_shop_follows f WHERE f.shop_id = s.id) AS follower_count,
      EXISTS (SELECT 1 FROM vendor_shop_follows f WHERE f.shop_id = s.id AND f.vendor_id = $1) AS is_following
    FROM shops s JOIN vendors v ON v.id = s.vendor_id
    LEFT JOIN vendor_profiles origin ON origin.vendor_id = $1
    WHERE ${eligible} AND ($2::uuid IS NULL OR s.id = $2::uuid)
    ORDER BY distance_km ASC NULLS LAST, s.name LIMIT 100`, [vendorId, shopId])
  return rows
}

export async function vendorShopFollow(vendorId, shopId, following) {
  if (following) {
    const { rows } = await query(`INSERT INTO vendor_shop_follows (vendor_id, shop_id)
      SELECT $1, s.id FROM shops s JOIN vendors v ON v.id = s.vendor_id
      WHERE s.id = $2 AND ${eligible}
      ON CONFLICT DO NOTHING RETURNING shop_id`, [vendorId, shopId])
    if (!rows.length && !(await vendorShops(vendorId, shopId)).length) return null
  } else {
    await query('DELETE FROM vendor_shop_follows WHERE vendor_id = $1 AND shop_id = $2', [vendorId, shopId])
  }
  return { shop_id: shopId, is_following: following }
}
