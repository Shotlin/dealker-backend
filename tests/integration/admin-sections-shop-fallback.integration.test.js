/**
 * Theme builder (admin sections) must show/edit the layout the customer app actually serves.
 * Bug 2026-11-30: Mobile/All had a shop-scope marker but no scoped rows → customers saw the default 31
 * sections (public manifest falls back to shop_id NULL) while the builder with a shop selected showed 0.
 *   SELL_TEST_DB=1 DB_HOST=localhost DB_PORT=5498 DB_NAME=sell_test DB_USER=t DB_PASSWORD=t REDIS_PORT=6398 \
 *   npx vitest run tests/integration/admin-sections-shop-fallback.integration.test.js
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const d = process.env.SELL_TEST_DB ? describe : describe.skip

d('admin sections: shop layout falls back like the storefront', () => {
  let q, repo, tab, shop
  const types = ['custom_banner', 'fee_strip', 'spacer']

  beforeAll(async () => {
    q = (await import('../../src/config/database.js')).query
    const { SectionsRepository } = await import('../../src/modules/admin/sections/sections.repository.js')
    repo = new SectionsRepository()
    const n = Date.now().toString(36)
    tab = (await q(`INSERT INTO theme_tabs (store_key, key, label) VALUES ('mobile', $1, 'T') RETURNING id`, [`t${n}`])).rows[0].id
    shop = (await q(`INSERT INTO shops (name, slug, branch_code, address_line1, city, state, pincode, lat, lng, is_active)
                     VALUES ('S', $1, $2, '1 Rd', 'Kolkata', 'WB', '700001', 22.5, 88.3, TRUE) RETURNING id`, [`s-${n}`, `B${n}`.slice(0, 12)])).rows[0].id
    for (const [i, t] of types.entries()) await repo.create(tab, { section_type: t, config: {} }, null)
  }, 60000)
  afterAll(async () => { await q('DELETE FROM theme_tabs WHERE id = $1', [tab]); await q('DELETE FROM shops WHERE id = $1', [shop]) })

  it('a shop with a scope marker but no own sections sees the default layout (what customers see)', async () => {
    await q('INSERT INTO section_layout_scopes (tab_id, shop_id) VALUES ($1, $2)', [tab, shop])
    const rows = await repo.findByTabId(tab, shop, { ensureShopScope: true })
    expect(rows.map((r) => r.section_type)).toEqual(types)
    expect(rows.every((r) => r.shop_id === null)).toBe(true)
  })

  it('adding/reordering in that state edits the default layout and never creates a one-section override', async () => {
    const added = await repo.create(tab, { section_type: 'text_header', config: {} }, shop)
    expect(added.shop_id).toBeNull()
    const list = await repo.findByTabId(tab, shop, { ensureShopScope: true })
    const reversed = [...list].reverse().map((r) => r.id)
    const out = await repo.reorder(tab, reversed, shop)
    expect(out.map((r) => r.id)).toEqual(reversed)
    const { rows } = await q('SELECT count(*)::int AS n FROM section_manifests WHERE tab_id = $1 AND shop_id = $2', [tab, shop])
    expect(rows[0].n).toBe(0)
  })

  it('once the shop has its own sections, those are shown instead', async () => {
    await q(`INSERT INTO section_manifests (tab_id, shop_id, section_type, sort_order, visible, config) VALUES ($1,$2,'spacer',0,TRUE,'{}')`, [tab, shop])
    const rows = await repo.findByTabId(tab, shop, { ensureShopScope: true })
    expect(rows).toHaveLength(1)
    expect(rows[0].shop_id).toBe(shop)
    expect(await repo.findByTabId(tab, null)).toHaveLength(4)
  })
})
