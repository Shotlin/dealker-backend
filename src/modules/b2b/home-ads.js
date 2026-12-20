/**
 * B2B home ads — banner + hand-picked B2B listings shown on the vendor app's B2B market home.
 *   admin  → /api/v1/admin/b2b-home-ads   (CRUD + listing search for the picker)
 *   vendor → /api/v1/vendor/b2b/home-ads  (see b2b.routes.js)
 * Listings come from b2b.wholesaleList, so a picked listing that is sold out / paused / not B2B simply drops out.
 */
import { query } from '../../config/database.js'
import { b2b } from './b2b.service.js'

const NOBODY = '00000000-0000-0000-0000-000000000000'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const bad = (m) => Object.assign(new Error(m), { statusCode: 400 })

const row = (r) => ({ id: r.id, title: r.title, subtitle: r.subtitle, bannerUrl: r.banner_url, bgColor: r.bg_color, listingIds: r.listing_ids, sortOrder: r.sort_order, isActive: r.is_active })

function clean(b, partial = false) {
  const out = {}
  if (!partial || b.title !== undefined) { const t = String(b.title ?? '').trim(); if (!t) throw bad('Title is required'); out.title = t.slice(0, 80) }
  if (b.subtitle !== undefined) out.subtitle = String(b.subtitle || '').trim().slice(0, 120) || null
  if (b.bannerUrl !== undefined) out.banner_url = String(b.bannerUrl || '').trim() || null
  if (b.bgColor !== undefined) { if (!/^#[0-9a-f]{6}$/i.test(String(b.bgColor))) throw bad('Colour must look like #1D4FFF'); out.bg_color = b.bgColor }
  if (b.listingIds !== undefined) {
    if (!Array.isArray(b.listingIds)) throw bad('listingIds must be a list')
    out.listing_ids = [...new Set(b.listingIds.filter((x) => UUID_RE.test(String(x))))].slice(0, 30)
  }
  if (b.sortOrder !== undefined) out.sort_order = Number(b.sortOrder) || 0
  if (b.isActive !== undefined) out.is_active = Boolean(b.isActive)
  return out
}

/** Listings in the order they were picked; missing / no-longer-sellable ones are skipped. */
async function listingsFor(vendorId, ids) {
  if (!ids.length) return []
  const { data } = await b2b.wholesaleList(vendorId || NOBODY, { ids, limit: 50 })
  const by = new Map(data.map((d) => [d.id, d]))
  return ids.map((i) => by.get(i)).filter(Boolean)
}

export const b2bHomeAds = {
  async adminList() {
    const { rows } = await query('SELECT * FROM b2b_home_ads ORDER BY sort_order, created_at')
    return Promise.all(rows.map(async (r) => ({ ...row(r), listings: await listingsFor(null, r.listing_ids) })))
  },
  async create(body, userId) {
    const c = clean(body)
    const { rows } = await query(
      `INSERT INTO b2b_home_ads (title, subtitle, banner_url, bg_color, listing_ids, sort_order, is_active, created_by)
       VALUES ($1,$2,$3,COALESCE($4,'#1D4FFF'),COALESCE($5,'{}'),COALESCE($6,0),COALESCE($7,TRUE),$8) RETURNING *`,
      [c.title, c.subtitle ?? null, c.banner_url ?? null, c.bg_color ?? null, c.listing_ids ?? null, c.sort_order ?? null, c.is_active ?? null, userId || null])
    return row(rows[0])
  },
  async update(id, body) {
    const c = clean(body, true)
    const keys = Object.keys(c)
    if (!keys.length) throw bad('Nothing to change')
    const { rows } = await query(`UPDATE b2b_home_ads SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = NOW() WHERE id = $1 RETURNING *`, [id, ...keys.map((k) => c[k])])
    if (!rows[0]) throw Object.assign(new Error('Ad not found'), { statusCode: 404 })
    return row(rows[0])
  },
  async remove(id) { await query('DELETE FROM b2b_home_ads WHERE id = $1', [id]) },
  /** Picker: any live B2B listing, searchable by name / brand. */
  async searchListings(search) {
    return (await b2b.wholesaleList(NOBODY, { search: String(search || '').trim(), limit: 20 })).data
  },
  /** What a vendor sees: active ads that still have at least one sellable listing. */
  async forVendor(vendorId) {
    const { rows } = await query('SELECT * FROM b2b_home_ads WHERE is_active = TRUE ORDER BY sort_order, created_at')
    const ads = await Promise.all(rows.map(async (r) => ({ ...row(r), listings: await listingsFor(vendorId, r.listing_ids) })))
    return ads.filter((a) => a.listings.length).map(({ listingIds, isActive, sortOrder, ...a }) => a)
  },
}
