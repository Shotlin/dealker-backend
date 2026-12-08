/**
 * Vendor Repository — Data Access Layer for Vendor Domain
 * Source of truth: Blueprint §06.1, Phase 2A
 *
 * @module modules/vendors/vendors.repository
 */

import { query } from '../../config/database.js'
import { onShopLocationChanged } from '../../utils/shop-location-sync.js'

export class VendorsRepository {
  /**
   * Find vendor by ID with profile and settings
   * @param {string} id
   * @returns {Promise<object|null>}
   */
  async findById(id, db = null) {
    const run = db ? (sql, params) => db.query(sql, params) : query
    const { rows } = await run(
      `SELECT v.*,
              row_to_json(vp.*) AS profile,
              row_to_json(vs.*) AS settings
         FROM vendors v
         LEFT JOIN vendor_profiles vp ON vp.vendor_id = v.id
         LEFT JOIN vendor_settings vs ON vs.vendor_id = v.id
        WHERE v.id = $1 AND v.deleted_at IS NULL
        LIMIT 1`,
      [id]
    )
    return rows[0] || null
  }

  /**
   * Find vendor by slug
   * @param {string} slug
   * @returns {Promise<object|null>}
   */
  async findBySlug(slug) {
    const { rows } = await query(
      `SELECT * FROM vendors WHERE slug = $1 AND deleted_at IS NULL LIMIT 1`,
      [slug]
    )
    return rows[0] || null
  }

  /**
   * Find vendor by email or phone for duplicate checks
   * @param {string} email
   * @param {string} phone
   * @param {string} [excludeId]
   * @returns {Promise<object|null>}
   */
  async findDuplicate(email, phone, excludeId = null) {
    const { rows } = await query(
      `SELECT id, email, phone FROM vendors
        WHERE (email = $1 OR phone = $2)
          AND ($3::uuid IS NULL OR id != $3)
          AND deleted_at IS NULL
        LIMIT 1`,
      [email, phone, excludeId]
    )
    return rows[0] || null
  }

  /**
   * Insert new vendor record
   * @param {object} data
   * @returns {Promise<object>}
   */
  async create(data) {
    const { name, slug, email, phone, status = 'PENDING_ONBOARDING', is_active = true } = data
    const { rows } = await query(
      `INSERT INTO vendors (name, slug, email, phone, status, is_active)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [name, slug, email, phone, status, is_active]
    )
    const vendor = rows[0]

    // Create default profile and settings records
    await query(`INSERT INTO vendor_profiles (vendor_id) VALUES ($1) ON CONFLICT DO NOTHING`, [vendor.id])
    await query(`INSERT INTO vendor_settings (vendor_id) VALUES ($1) ON CONFLICT DO NOTHING`, [vendor.id])

    return this.findById(vendor.id)
  }

  /**
   * Update vendor record
   * @param {string} id
   * @param {object} data
   * @returns {Promise<object|null>}
   */
  async update(id, data) {
    const fields = []
    const params = [id]
    let idx = 2

    for (const key of ['name', 'slug', 'email', 'phone', 'status', 'is_active']) {
      if (data[key] !== undefined) {
        fields.push(`${key} = $${idx}`)
        params.push(data[key])
        idx++
      }
    }

    if (fields.length === 0) return this.findById(id)

    const { rows } = await query(
      `UPDATE vendors SET ${fields.join(', ')} WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
      params
    )

    return rows.length > 0 ? this.findById(id) : null
  }

  /**
   * Soft delete vendor
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async softDelete(id) {
    const { rowCount } = await query(
      `UPDATE vendors SET deleted_at = NOW(), is_active = false WHERE id = $1 AND deleted_at IS NULL`,
      [id]
    )
    return rowCount > 0
  }

  /**
   * List / Search vendors with pagination
   * @param {object} params
   * @returns {Promise<{ data: Array, total: number }>}
   */
  async findMany({ page = 1, limit = 20, search = '', status = null, is_active = null }) {
    const offset = (page - 1) * limit
    const conditions = ['v.deleted_at IS NULL']
    const params = []
    let idx = 1

    if (search) {
      conditions.push(`(v.name ILIKE $${idx} OR v.email ILIKE $${idx} OR v.phone ILIKE $${idx})`)
      params.push(`%${search}%`)
      idx++
    }

    if (status) {
      conditions.push(`v.status = $${idx}`)
      params.push(status)
      idx++
    }

    if (is_active !== null && is_active !== undefined) {
      conditions.push(`v.is_active = $${idx}`)
      params.push(is_active)
      idx++
    }

    const whereClause = conditions.join(' AND ')

    const countRes = await query(`SELECT COUNT(*)::int AS total FROM vendors v WHERE ${whereClause}`, params)
    const total = countRes.rows[0]?.total || 0

    const dataRes = await query(
      `SELECT v.*,
              row_to_json(vp.*) AS profile,
              row_to_json(vs.*) AS settings
         FROM vendors v
         LEFT JOIN vendor_profiles vp ON vp.vendor_id = v.id
         LEFT JOIN vendor_settings vs ON vs.vendor_id = v.id
        WHERE ${whereClause}
        ORDER BY v.created_at DESC
        LIMIT $${idx} OFFSET $${idx + 1}`,
      [...params, limit, offset]
    )

    return { data: dataRes.rows, total }
  }

  /**
   * Update vendor profile
   * @param {string} vendorId
   * @param {object} profileData
   * @returns {Promise<object>}
   */
  async updateProfile(vendorId, profileData) {
    const fields = []
    const params = [vendorId]
    let idx = 2

    for (const key of [
      'legal_name', 'trade_license_number', 'gstin', 'fssai_license', 'pan_number', 'udyam_number', 'business_proof_type',
      'address_line1', 'address_line2', 'city', 'state', 'pincode', 'latitude', 'longitude', 'metadata'
    ]) {
      if (profileData[key] !== undefined) {
        fields.push(`${key} = $${idx}`)
        params.push(key === 'metadata' ? JSON.stringify(profileData[key]) : profileData[key])
        idx++
      }
    }

    if (fields.length > 0) {
      await query(
        `INSERT INTO vendor_profiles (vendor_id, ${fields.map(f => f.split(' = ')[0]).join(', ')})
         VALUES ($1, ${fields.map((_, i) => `$${i + 2}`).join(', ')})
         ON CONFLICT (vendor_id) DO UPDATE SET ${fields.join(', ')}`,
        params
      )
    }

    // Customer "nearby" search reads shops.lat/lng, so a pin set on the profile must reach the vendor's shops too.
    const { latitude, longitude } = profileData
    if (typeof latitude === 'number' && typeof longitude === 'number'
      && latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180) {
      const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null)
      const { rows: moved } = await query(
        `UPDATE shops SET lat = $2, lng = $3,
                address_line1 = COALESCE($4, address_line1), city = COALESCE($5, city),
                state = COALESCE($6, state), pincode = COALESCE($7, pincode),
                -- the shop must serve the area it now sits in (the old areas stay: the vendor may still deliver there)
                serviceable_pincodes = CASE WHEN $7::text IS NOT NULL AND NOT ($7::text = ANY(serviceable_pincodes))
                                            THEN array_append(serviceable_pincodes, $7::text) ELSE serviceable_pincodes END,
                updated_at = NOW()
          WHERE vendor_id = $1 AND is_platform = false AND deleted_at IS NULL
        RETURNING id`,
        [vendorId, latitude, longitude, text(profileData.address_line1), text(profileData.city),
          text(profileData.state), text(profileData.pincode)]
      )
      // Raw SQL bypasses ShopsService, so clear the shop caches + re-match customers here (not on TTL expiry).
      await onShopLocationChanged(moved.map((r) => r.id))
    }

    return this.findById(vendorId)
  }

  /**
   * Called when an admin approves a vendor: makes sure the vendor has a live shop (customers' "nearby"
   * and every listing hang off the shop). Creates it from the business profile the vendor filled in.
   * Returns { ok: true } or { ok: false, message } when the profile is not complete enough yet.
   */
  async ensureShop(vendorId, db = null) {
    // `db` = the caller's open transaction client. Required when the caller holds a lock on the vendors row
    // (FOR UPDATE): the shop INSERT needs a share lock on that row from ANOTHER connection and would wait forever.
    const run = db ? (sql, params) => db.query(sql, params) : query
    const { rows: existing } = await run(
      `SELECT id FROM shops WHERE vendor_id = $1 AND is_platform = false AND deleted_at IS NULL LIMIT 1`, [vendorId])
    if (existing[0]) {
      await run(`UPDATE shops SET is_active = true, is_verified = true, updated_at = NOW() WHERE id = $1`, [existing[0].id])
      return { ok: true, shopId: existing[0].id }
    }
    const vendor = await this.findById(vendorId, db)
    const p = vendor?.profile || {}
    const missing = []
    if (!String(p.address_line1 || '').trim()) missing.push('address')
    if (!String(p.city || '').trim()) missing.push('city')
    if (!String(p.state || '').trim()) missing.push('state')
    if (!/^[1-9][0-9]{5}$/.test(String(p.pincode || '').trim())) missing.push('pincode')
    if (p.latitude == null || p.longitude == null) missing.push('map location')
    if (missing.length) {
      return { ok: false, message: `Vendor has not completed their business profile yet (missing: ${missing.join(', ')}).` }
    }
    const base = String(vendor.slug || 'shop').slice(0, 60)
    const suffix = Math.random().toString(16).slice(2, 8)
    const { rows } = await run(
      `INSERT INTO shops (name, slug, branch_code, phone, email, address_line1, address_line2, city, state, pincode,
                          lat, lng, delivery_radius_km, is_active, is_verified, vendor_id, gst_number, pan_number)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,25,true,true,$13,$14,$15)
       RETURNING id`,
      [vendor.name, `${base}-${suffix}`, `V${suffix.toUpperCase()}`, vendor.phone, vendor.email,
        p.address_line1, p.address_line2 || null, p.city, p.state, p.pincode, p.latitude, p.longitude,
        vendorId, p.gstin || null, p.pan_number || null]
    )
    return { ok: true, shopId: rows[0].id }
  }

  /**
   * Update vendor settings
   * @param {string} vendorId
   * @param {object} settingsData
   * @returns {Promise<object>}
   */
  async updateSettings(vendorId, settingsData) {
    const fields = []
    const params = [vendorId]
    let idx = 2

    for (const key of [
      'auto_accept_orders', 'commission_rate', 'payout_schedule',
      'notification_email', 'notification_phone', 'operating_hours'
    ]) {
      if (settingsData[key] !== undefined) {
        fields.push(`${key} = $${idx}`)
        params.push(key === 'operating_hours' ? JSON.stringify(settingsData[key]) : settingsData[key])
        idx++
      }
    }

    if (fields.length > 0) {
      await query(
        `INSERT INTO vendor_settings (vendor_id, ${fields.map(f => f.split(' = ')[0]).join(', ')})
         VALUES ($1, ${fields.map((_, i) => `$${i + 2}`).join(', ')})
         ON CONFLICT (vendor_id) DO UPDATE SET ${fields.join(', ')}`,
        params
      )
    }

    return this.findById(vendorId)
  }
}
