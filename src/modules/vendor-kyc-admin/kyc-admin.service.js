import { query, getClient } from '../../config/database.js'
import { signedUrl, isPrivateKey, removeFile } from '../vendor-kyc-files/vendor-kyc-files.service.js'
import { VendorsRepository } from '../vendors/vendors.repository.js'
import { vendorUserIds, pingVendors } from '../../utils/vendor-live.js'
import { logger } from '../../config/logger.js'
import { cacheDeletePattern } from '../../utils/cache.js'

const vendorsRepo = new VendorsRepository()

const err = (statusCode, message, code = 'KYC_ERROR') => Object.assign(new Error(message), { statusCode, code })

// action → { from: allowed current statuses, to: new status, needsNote }
const FLOW = {
  START_REVIEW:       { from: ['KYC_SUBMITTED', 'CORRECTION_REQUIRED'], to: 'UNDER_REVIEW' },
  // PENDING_ONBOARDING: an admin can approve a vendor whose documents they already hold (they never pressed Submit in the app).
  APPROVE:            { from: ['PENDING_ONBOARDING', 'KYC_SUBMITTED', 'UNDER_REVIEW', 'CORRECTION_REQUIRED'], to: 'VERIFIED' },
  ACTIVATE:           { from: ['VERIFIED'], to: 'ACTIVE' },
  REQUEST_CORRECTION: { from: ['KYC_SUBMITTED', 'UNDER_REVIEW'], to: 'CORRECTION_REQUIRED', needsNote: true },
  REJECT:             { from: ['KYC_SUBMITTED', 'UNDER_REVIEW', 'CORRECTION_REQUIRED'], to: 'REJECTED', needsNote: true },
  SUSPEND:            { from: ['VERIFIED', 'ACTIVE'], to: 'SUSPENDED', needsNote: true },
  REINSTATE:          { from: ['SUSPENDED', 'REJECTED', 'DEACTIVATED'], to: 'ACTIVE' },
}
const NOTIFY = {
  START_REVIEW: ['KYC review started', 'Our team has started reviewing your documents.'],
  APPROVE: ['KYC approved', 'Your business has been verified.'],
  ACTIVATE: ['Your store is live', 'You can now list products and sell on Dealkr.'],
  REQUEST_CORRECTION: ['Action needed on your KYC', 'Please fix the issues noted and resubmit.'],
  REJECT: ['KYC rejected', 'Your application could not be approved.'],
  SUSPEND: ['Your account is suspended', 'Please contact Dealkr support.'],
  REINSTATE: ['Your account is active again', 'You can continue selling.'],
}

// Where tapping the notification lands in the vendor app (resolved by PushService.routeFor / notifMeta).
// 'business-profile' = Business profile (KYC + documents section); 'home' = the vendor home.
const TARGET = {
  START_REVIEW: 'business-profile', APPROVE: 'business-profile', ACTIVATE: 'home', REINSTATE: 'home',
  REQUEST_CORRECTION: 'business-profile', REJECT: 'business-profile', SUSPEND: 'business-profile',
}

/**
 * In-app row + real FCM push (NotificationsService.sendNotification, vendor app) + live socket ping for every login of the vendor.
 * Runs after the review committed and never throws, so a push problem can't undo an admin's decision.
 */
async function notifyVendor(vendorId, { title, body, target, event, status, documentId }) {
  try {
    const userIds = await vendorUserIds([vendorId])
    if (!userIds.length) return
    const { NotificationsService } = await import('../notifications/notifications.service.js')
    const { NotificationsRepository } = await import('../notifications/notifications.repository.js')
    const svc = new NotificationsService(new NotificationsRepository(), null)
    const data = { kind: 'KYC', vendorId, status, event, target, section: 'kyc', ...(documentId ? { documentId } : {}) }
    await Promise.allSettled(userIds.map((id) => svc.sendNotification(id, { title, body, type: 'KYC', data, app: 'vendor' })))
    pingVendors([vendorId], { kind: 'kyc', title, body, data })
  } catch (e) { logger.warn({ err: e.message, vendorId }, 'vendor KYC notification failed (non-critical)') }
}

export const kycAdmin = {
  async summary() {
    const { rows } = await query(`SELECT status, COUNT(*)::int n FROM vendors WHERE deleted_at IS NULL GROUP BY status`)
    const by = Object.fromEntries(rows.map((r) => [r.status, r.n]))
    const total = rows.reduce((s, r) => s + r.n, 0)
    return { total, byStatus: by, needsReview: (by.KYC_SUBMITTED || 0) + (by.UNDER_REVIEW || 0) }
  },

  async list({ status, group, search, page = 1, limit = 20 } = {}) {
    const where = ['v.deleted_at IS NULL']; const params = []
    const p = (x) => { params.push(x); return `$${params.length}` }
    if (group === 'review') where.push(`v.status IN ('KYC_SUBMITTED','UNDER_REVIEW')`)
    else if (group === 'blocked') where.push(`v.status IN ('SUSPENDED','REJECTED','DEACTIVATED')`)
    else if (status) where.push(`v.status = ${p(status)}`)
    if (search) { const s = p(`%${search}%`); where.push(`(v.name ILIKE ${s} OR v.email ILIKE ${s} OR v.phone ILIKE ${s} OR vp.gstin ILIKE ${s} OR vp.city ILIKE ${s})`) }
    const w = `WHERE ${where.join(' AND ')}`
    const lim = Math.min(100, Number(limit) || 20); const off = (Math.max(1, Number(page)) - 1) * lim
    const base = `FROM vendors v LEFT JOIN vendor_profiles vp ON vp.vendor_id = v.id ${w}`
    const cnt = await query(`SELECT COUNT(*)::int n ${base}`, params)
    const { rows } = await query(
      `SELECT v.id, v.name, v.email, v.phone, v.status, v.is_active, v.created_at, vp.legal_name, vp.gstin, vp.city, vp.state,
              (SELECT COUNT(*)::int FROM vendor_documents d WHERE d.vendor_id = v.id) AS docs_total,
              (SELECT COUNT(*) FILTER (WHERE d.status = 'VERIFIED')::int FROM vendor_documents d WHERE d.vendor_id = v.id) AS docs_verified,
              (SELECT COUNT(*) FILTER (WHERE d.status = 'REJECTED')::int FROM vendor_documents d WHERE d.vendor_id = v.id) AS docs_rejected,
              (SELECT COUNT(*)::int FROM shop_products sp JOIN shops s ON s.id = sp.shop_id WHERE s.vendor_id = v.id AND sp.deleted_at IS NULL AND sp.demand_requirement_id IS NULL) AS listings,
              (SELECT MAX(r.created_at) FROM vendor_kyc_reviews r WHERE r.vendor_id = v.id AND r.action = 'SUBMIT') AS submitted_at
         ${base} ORDER BY (v.status IN ('KYC_SUBMITTED','UNDER_REVIEW')) DESC, v.created_at DESC LIMIT ${lim} OFFSET ${off}`, params)
    return { data: rows, pagination: { page: Number(page), limit: lim, total: cnt.rows[0].n } }
  },

  async detail(vendorId) {
    const v = (await query(`SELECT * FROM vendors WHERE id = $1 AND deleted_at IS NULL`, [vendorId])).rows[0]
    if (!v) throw err(404, 'Vendor not found', 'NOT_FOUND')
    const profile = (await query(`SELECT * FROM vendor_profiles WHERE vendor_id = $1`, [vendorId])).rows[0] ?? null
    const documents = (await query(`SELECT d.*, u.name AS reviewed_by_name FROM vendor_documents d LEFT JOIN users u ON u.id = d.reviewed_by WHERE d.vendor_id = $1 ORDER BY d.created_at`, [vendorId])).rows.map((d) => ({ ...d, file_url: signedUrl(d, 45 * 60) || d.file_url }))
    const history = (await query(`SELECT r.*, u.name AS reviewer_name FROM vendor_kyc_reviews r LEFT JOIN users u ON u.id = r.reviewer_id WHERE r.vendor_id = $1 ORDER BY r.created_at DESC`, [vendorId])).rows
    const shops = (await query(`SELECT id, name, address_line1, address_line2, lat, lng, city, state, pincode, is_active, commission_rate, seller_rating, total_orders FROM shops WHERE vendor_id = $1 AND deleted_at IS NULL`, [vendorId])).rows
    const stats = (await query(
      `SELECT (SELECT COUNT(*)::int FROM shop_products sp JOIN shops s ON s.id = sp.shop_id WHERE s.vendor_id = $1 AND sp.deleted_at IS NULL AND sp.demand_requirement_id IS NULL) AS listings,
              (SELECT COUNT(*)::int FROM seller_orders WHERE vendor_id = $1 AND status <> 'CANCELLED') AS orders,
              (SELECT COALESCE(SUM(item_subtotal),0) FROM seller_orders WHERE vendor_id = $1 AND status = 'DELIVERED') AS gmv,
              (SELECT COUNT(*)::int FROM b2b_orders WHERE seller_vendor_id = $1 OR buyer_vendor_id = $1) AS b2b_orders`, [vendorId])).rows[0]
    const team = (await query(`SELECT u.name, u.phone, vu.role FROM vendor_users vu JOIN users u ON u.id = vu.user_id WHERE vu.vendor_id = $1 AND vu.is_active = true`, [vendorId])).rows
    const allowed = Object.entries(FLOW).filter(([, f]) => f.from.includes(v.status)).map(([a, f]) => ({ action: a, needsNote: Boolean(f.needsNote) }))
    return { vendor: v, profile, documents, history, shops, team, stats: { ...stats, gmv: Number(stats.gmv) }, allowedActions: allowed }
  },

  async review(vendorId, { action, comments, override }, actorId) {
    const f = FLOW[action]
    if (!f) throw err(400, 'Unknown action', 'VALIDATION_ERROR')
    if (f.needsNote && !String(comments || '').trim()) throw err(400, 'A note is required for this action — the vendor will see it', 'VALIDATION_ERROR')
    let committed = false
    const client = await getClient()
    try {
      await client.query('BEGIN')
      const v = (await client.query(`SELECT * FROM vendors WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [vendorId])).rows[0]
      if (!v) throw err(404, 'Vendor not found', 'NOT_FOUND')
      if (!f.from.includes(v.status)) throw err(409, `Cannot ${action.replace('_', ' ').toLowerCase()} a vendor that is ${v.status.replace(/_/g, ' ').toLowerCase()}`, 'INVALID_TRANSITION')
      if (action === 'APPROVE' && !override) {
        const d = (await client.query(`SELECT status, document_type FROM vendor_documents WHERE vendor_id = $1`, [vendorId])).rows
        if (!d.length) throw err(409, 'The vendor has not uploaded any documents. Approve anyway only with an override note.', 'DOCS_MISSING')
        const bad = d.filter((x) => x.status !== 'VERIFIED')
        if (bad.length) throw err(409, `${bad.length} document(s) are not verified yet — verify them first, or approve with an override note.`, 'DOCS_UNVERIFIED')
      }
      if (override && !String(comments || '').trim()) throw err(400, 'Add a note explaining the override', 'VALIDATION_ERROR')
      // Every listing hangs off the vendor's shop. Approving / activating / reinstating must leave a live shop behind,
      // otherwise the vendor app says "Complete your KYC first" on a fully verified vendor.
      if (['VERIFIED', 'ACTIVE'].includes(f.to)) {
        const shop = await vendorsRepo.ensureShop(vendorId, client)
        if (!shop.ok) throw err(422, shop.message, 'SHOP_PROFILE_INCOMPLETE')
      }
      const active = ['ACTIVE', 'VERIFIED'].includes(f.to) ? f.to === 'ACTIVE' || v.is_active : false
      await client.query(`UPDATE vendors SET status = $2, is_active = $3, updated_at = NOW() WHERE id = $1`, [vendorId, f.to, f.to === 'ACTIVE'])
      await client.query(
        `INSERT INTO vendor_kyc_reviews (vendor_id, reviewer_id, action, previous_status, new_status, comments) VALUES ($1,$2,$3,$4,$5,$6)`,
        [vendorId, actorId, action, v.status, f.to, (override ? '[Override] ' : '') + (comments || '') || null])
      if (f.to === 'ACTIVE') await client.query(`UPDATE shops SET is_active = true WHERE vendor_id = $1`, [vendorId])
      if (f.to === 'SUSPENDED') await client.query(`UPDATE shop_products sp SET listing_status = 'PAUSED', is_available = false FROM shops s WHERE s.id = sp.shop_id AND s.vendor_id = $1 AND sp.listing_status = 'ACTIVE'`, [vendorId])
      await client.query('COMMIT')
      committed = true
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e } finally { client.release() }
    if (committed) {
      const [title, body] = NOTIFY[action]
      const reason = String(comments || '').trim()
      await notifyVendor(vendorId, { title, body: reason ? `${body} Reason: ${reason}` : body, target: TARGET[action], event: `kyc:${action.toLowerCase()}`, status: f.to })
    }
    return this.detail(vendorId)
  },

  async reviewDocument(vendorId, docId, { status, reason }, actorId) {
    if (!['VERIFIED', 'REJECTED', 'PENDING'].includes(status)) throw err(400, 'Invalid status', 'VALIDATION_ERROR')
    if (status === 'REJECTED' && !String(reason || '').trim()) throw err(400, 'Tell the vendor why this document was rejected', 'VALIDATION_ERROR')
    const { rows } = await query(
      `UPDATE vendor_documents SET status = $3, rejection_reason = $4, reviewed_by = $5, reviewed_at = NOW(), updated_at = NOW() WHERE id = $1 AND vendor_id = $2 RETURNING document_type`,
      [docId, vendorId, status, status === 'REJECTED' ? reason.trim() : null, actorId])
    if (!rows.length) throw err(404, 'Document not found', 'NOT_FOUND')
    if (status !== 'PENDING') {
      const name = String(rows[0].document_type || 'document').replace(/_/g, ' ').toLowerCase()
      await notifyVendor(vendorId, status === 'REJECTED'
        ? { title: 'A document was rejected', body: `Your ${name} could not be accepted. Reason: ${reason.trim()}. Please upload it again.`, target: 'business-profile', event: 'kyc:document_rejected', status, documentId: docId }
        : { title: 'Document verified', body: `Your ${name} has been verified.`, target: 'business-profile', event: 'kyc:document_verified', status, documentId: docId })
    }
    return this.detail(vendorId)
  },

  /** Correct a document number the vendor typed wrongly. */
  /**
   * Admin edits the vendor's identity: store name, legal name, GSTIN, PAN. Saved at once, no vendor approval; each changed
   * field is logged (old → new, who) in vendor_admin_edits. A new store name also renames the shops that carried the old one.
   */
  async editDetails(vendorId, input = {}, actorId = null) {
    const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
    const upper = (v) => clean(v, 50).toUpperCase().replace(/\s/g, '')
    const { rows: [v] } = await query('SELECT id, name FROM vendors WHERE id = $1 AND deleted_at IS NULL', [vendorId])
    if (!v) throw err(404, 'Vendor not found', 'NOT_FOUND')
    const prof = (await query('SELECT legal_name, gstin, pan_number FROM vendor_profiles WHERE vendor_id = $1', [vendorId])).rows[0] || {}
    const next = {}
    if (input.name !== undefined) { next.name = clean(input.name, 100); if (next.name.length < 2) throw err(422, 'Store name must be at least 2 characters', 'VALIDATION') }
    if (input.legal_name !== undefined) next.legal_name = clean(input.legal_name, 150)
    if (input.gstin !== undefined) {
      next.gstin = upper(input.gstin)
      if (next.gstin && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(next.gstin)) throw err(422, 'GSTIN must be 15 characters, like 29ABCDE1234F1Z5', 'VALIDATION')
    }
    if (input.pan_number !== undefined) {
      next.pan_number = upper(input.pan_number)
      if (next.pan_number && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(next.pan_number)) throw err(422, 'PAN must look like ABCDE1234F', 'VALIDATION')
    }
    const before = { name: v.name, legal_name: prof.legal_name ?? '', gstin: prof.gstin ?? '', pan_number: prof.pan_number ?? '' }
    const changed = Object.keys(next).filter((k) => String(next[k]) !== String(before[k] ?? ''))
    if (!changed.length) return this.detail(vendorId)
    if (changed.includes('gstin') || changed.includes('pan_number')) {
      const { rows: dup } = await query(
        `SELECT 1 FROM vendor_profiles WHERE vendor_id <> $1 AND (($2::text <> '' AND gstin = $2) OR ($3::text <> '' AND pan_number = $3)) LIMIT 1`,
        [vendorId, changed.includes('gstin') ? next.gstin : '', changed.includes('pan_number') ? next.pan_number : ''])
      if (dup[0]) throw err(409, 'Another vendor already uses this GSTIN or PAN', 'DUPLICATE_ENTRY')
    }
    const client = await getClient()
    try {
      await client.query('BEGIN')
      if (changed.includes('name')) {
        await client.query('UPDATE vendors SET name = $2, updated_at = NOW() WHERE id = $1', [vendorId, next.name])
        await client.query(
          `UPDATE shops SET name = $2, updated_at = NOW() WHERE vendor_id = $1 AND deleted_at IS NULL AND lower(trim(name)) = lower(trim($3))`,
          [vendorId, next.name, before.name])
      }
      const pcols = changed.filter((k) => k !== 'name')
      if (pcols.length) {
        await client.query(
          `INSERT INTO vendor_profiles (vendor_id, ${pcols.join(', ')}) VALUES ($1, ${pcols.map((_, i) => `$${i + 2}`).join(', ')})
           ON CONFLICT (vendor_id) DO UPDATE SET ${pcols.map((c, i) => `${c} = $${i + 2}`).join(', ')}`,
          [vendorId, ...pcols.map((c) => next[c] || null)])
      }
      for (const k of changed) {
        await client.query('INSERT INTO vendor_admin_edits (vendor_id, field, old_value, new_value, edited_by) VALUES ($1,$2,$3,$4,$5)',
          [vendorId, k, before[k] || null, next[k] || null, actorId])
      }
      await client.query('COMMIT')
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally { client.release() }
    if (changed.includes('name')) {
      await Promise.allSettled(['bakaloo:shops:active:*', 'bakaloo:shop-products:v1:*', 'bakaloo:tab_home:*', 'bakaloo:sections:*', 'products:*'].map((p) => cacheDeletePattern(p)))
    }
    return this.detail(vendorId)
  },

  async editDocument(vendorId, docId, { document_number }, actorId) {
    const num = document_number == null || String(document_number).trim() === '' ? null : String(document_number).trim().slice(0, 100)
    const { rowCount } = await query(
      `UPDATE vendor_documents SET document_number = $3, updated_at = NOW() WHERE id = $1 AND vendor_id = $2`, [docId, vendorId, num])
    if (!rowCount) throw err(404, 'Document not found', 'NOT_FOUND')
    return this.detail(vendorId)
  },

  /**
   * "Edit" on a document: the admin uploads the right file on the vendor's behalf (e.g. a photo they were sent on WhatsApp).
   * The new file goes back to PENDING so it is verified on purpose; the old private file is removed.
   */
  async replaceDocument(vendorId, docId, { file_key }, actorId) {
    const cur = (await query('SELECT * FROM vendor_documents WHERE id = $1 AND vendor_id = $2', [docId, vendorId])).rows[0]
    if (!cur) throw err(404, 'Document not found', 'NOT_FOUND')
    await query(
      `UPDATE vendor_documents SET file_key = $2, file_url = NULL, status = 'PENDING', rejection_reason = NULL, reviewed_by = NULL, reviewed_at = NULL, updated_at = NOW() WHERE id = $1`,
      [docId, file_key])
    if (cur.file_key && cur.file_key !== file_key && isPrivateKey(cur.file_key)) await removeFile(cur.file_key)
    return this.detail(vendorId)
  },

  /**
   * The "Active" switch. On: gets the vendor live from wherever it is (approving first when needed, with an override note);
   * Off: suspends the vendor (reversible) and switches its shops off. Every step goes through `review`, so history,
   * the vendor's notification and the shop checks stay the same as the normal buttons.
   */
  async setActive(vendorId, active, comments, actorId) {
    const v = (await query(`SELECT status FROM vendors WHERE id = $1 AND deleted_at IS NULL`, [vendorId])).rows[0]
    if (!v) throw err(404, 'Vendor not found', 'NOT_FOUND')
    const note = String(comments || '').trim()
    if (active) {
      if (['PENDING_ONBOARDING', 'KYC_SUBMITTED', 'UNDER_REVIEW', 'CORRECTION_REQUIRED'].includes(v.status)) {
        await this.review(vendorId, { action: 'APPROVE', override: true, comments: note || 'Activated by admin' }, actorId)
        await this.review(vendorId, { action: 'ACTIVATE', comments: note || undefined }, actorId)
      } else if (v.status === 'VERIFIED') {
        await this.review(vendorId, { action: 'ACTIVATE', comments: note || undefined }, actorId)
      } else if (['SUSPENDED', 'REJECTED', 'DEACTIVATED'].includes(v.status)) {
        await this.review(vendorId, { action: 'REINSTATE', comments: note || undefined }, actorId)
      } else {
        await query(`UPDATE vendors SET is_active = TRUE, updated_at = NOW() WHERE id = $1`, [vendorId])
        await query(`UPDATE shops SET is_active = TRUE WHERE vendor_id = $1 AND deleted_at IS NULL`, [vendorId])
      }
    } else {
      if (!['ACTIVE', 'VERIFIED'].includes(v.status)) throw err(409, 'This vendor is not active, so there is nothing to switch off', 'INVALID_TRANSITION')
      await this.review(vendorId, { action: 'SUSPEND', comments: note || 'Deactivated by Dealkr' }, actorId)
      await query(`UPDATE shops SET is_active = FALSE WHERE vendor_id = $1 AND deleted_at IS NULL`, [vendorId])
    }
    return this.detail(vendorId)
  },

  async setShopActive(vendorId, shopId, active) {
    const { rowCount } = await query(`UPDATE shops SET is_active = $3 WHERE id = $1 AND vendor_id = $2 AND deleted_at IS NULL`, [shopId, vendorId, Boolean(active)])
    if (!rowCount) throw err(404, 'Shop not found', 'NOT_FOUND')
    return this.detail(vendorId)
  },
}
