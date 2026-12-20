/**
 * Products pinned into the vendor app's B2B market sections.
 *   admin  → /api/v1/admin/b2b/section-products   (read all sections, replace one section's products, picker search)
 *   vendor → /api/v1/vendor/b2b/section-products  (see b2b.routes.js)
 * Sections themselves are fixed in the app; admin only chooses which B2B listings sit first in each.
 * Listings come from b2b.wholesaleList, so a pinned listing that sells out / is paused / is not B2B simply drops out.
 */
import { getClient, query } from '../../config/database.js'
import { b2b } from './b2b.service.js'

const NOBODY = '00000000-0000-0000-0000-000000000000'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const bad = (m) => Object.assign(new Error(m), { statusCode: 400 })

/** The sections the app draws, in on-screen order. Keep in sync with marketplace_screen.dart. */
export const SECTIONS = [
  { key: 'steal_deals', title: 'Steal Deals', note: 'Shown first in every price tab' },
  { key: 'top_deals', title: 'Top deals on tech', note: 'Appears only when it has products' },
  { key: 'brand_1', title: 'Brand spotlight 1', note: 'First brand block (e.g. Samsung)' },
  { key: 'brand_2', title: 'Brand spotlight 2', note: 'Second brand block (e.g. Redmi)' },
  { key: 'price_shop', title: 'Shop by price', note: 'Shown first in every price tab' },
  { key: 'top_picks', title: 'Top picks for your shop', note: 'Shown first in every category tab' },
]
const KEYS = new Set(SECTIONS.map((s) => s.key))

async function listingsFor(vendorId, ids) {
  if (!ids.length) return []
  const { data } = await b2b.wholesaleList(vendorId || NOBODY, { ids, limit: 50 })
  const by = new Map(data.map((d) => [d.id, d]))
  return ids.map((i) => by.get(i)).filter(Boolean)
}

async function pinned(vendorId) {
  const { rows } = await query('SELECT section_key, listing_id FROM b2b_section_products ORDER BY section_key, position, created_at')
  const ids = {}
  for (const r of rows) (ids[r.section_key] ||= []).push(r.listing_id)
  const out = {}
  await Promise.all(SECTIONS.map(async (s) => { out[s.key] = await listingsFor(vendorId, ids[s.key] || []) }))
  return out
}

export const b2bSectionProducts = {
  async adminList() {
    const p = await pinned(null)
    return SECTIONS.map((s) => ({ ...s, listings: p[s.key] }))
  },
  /** Replace one section's products with this ordered list. */
  async setSection(key, listingIds, userId) {
    if (!KEYS.has(key)) throw bad('Unknown section')
    if (!Array.isArray(listingIds)) throw bad('listingIds must be a list')
    const ids = [...new Set(listingIds.filter((x) => UUID_RE.test(String(x))))].slice(0, 30)
    const client = await getClient()
    try {
      await client.query('BEGIN')
      await client.query('DELETE FROM b2b_section_products WHERE section_key = $1', [key])
      for (let i = 0; i < ids.length; i++) {
        await client.query('INSERT INTO b2b_section_products (section_key, listing_id, position, created_by) VALUES ($1,$2,$3,$4)', [key, ids[i], i, userId || null])
      }
      await client.query('COMMIT')
    } catch (e) { await client.query('ROLLBACK'); throw e } finally { client.release() }
    return { key, listings: await listingsFor(null, ids) }
  },
  /** Picker: any live B2B listing, searchable by name / brand. */
  async searchListings(search) {
    return (await b2b.wholesaleList(NOBODY, { search: String(search || '').trim(), limit: 20 })).data
  },
  /** What a vendor sees: for each section, the pinned listings that are still sellable to them. */
  async forVendor(vendorId) { return pinned(vendorId) },
}
