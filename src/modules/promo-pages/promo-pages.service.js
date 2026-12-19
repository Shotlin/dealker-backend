/**
 * Brand / offer landing pages ("Apple Days", "Vivo Week"…) built in the dashboard.
 *
 * A page is an ordered list of typed blocks; the customer app renders them
 * (`dealker-app/lib/features/promo/domain/promo_page.dart`). The draft lives in
 * title / accent / blocks; `published` is the snapshot customers see, so editing
 * never changes the live page until it is published again.
 *
 * @module modules/promo-pages/promo-pages.service
 */

import { query } from '../../config/database.js'

export const BLOCK_TYPES = ['hero', 'countdown', 'offerStrip', 'text', 'heroDeal', 'rail', 'grid']
const MAX_BLOCKS = 40
const MAX_BYTES = 200 * 1024
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const COLOR_RE = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

const httpError = (statusCode, message, code = 'PROMO_PAGE_ERROR') => Object.assign(new Error(message), { statusCode, code })
const invalid = (message) => httpError(400, message, 'VALIDATION')

export function cleanSlug(value) {
  const slug = String(value ?? '').trim().toLowerCase()
  if (slug.length < 2 || slug.length > 60 || !SLUG_RE.test(slug)) {
    throw invalid('Page address must be 2 to 60 characters: small letters, numbers and single hyphens (e.g. vivo-week)')
  }
  return slug
}

export function cleanTitle(value) {
  const title = String(value ?? '').trim()
  if (title.length < 2 || title.length > 80) throw invalid('Page title must be 2 to 80 characters')
  return title
}

export function cleanAccent(value) {
  if (value == null || value === '') return '#FFC400'
  if (!COLOR_RE.test(String(value))) throw invalid('Accent colour must look like #FFC400')
  return String(value)
}

/** Structural checks only: unknown keys are kept so newer block options survive a save. */
export function cleanBlocks(value) {
  if (!Array.isArray(value)) throw invalid('Blocks must be a list')
  if (value.length > MAX_BLOCKS) throw invalid(`A page can have at most ${MAX_BLOCKS} blocks`)
  const seen = new Set()
  value.forEach((block, i) => {
    if (!block || typeof block !== 'object' || Array.isArray(block)) throw invalid(`Block ${i + 1} is not valid`)
    if (!BLOCK_TYPES.includes(block.type)) throw invalid(`Block ${i + 1} has an unknown type`)
    const id = String(block.id ?? '').trim()
    if (!id) throw invalid(`Block ${i + 1} needs an id`)
    if (seen.has(id)) throw invalid(`Two blocks share the id "${id}"`)
    seen.add(id)
  })
  if (Buffer.byteLength(JSON.stringify(value)) > MAX_BYTES) throw invalid('This page is too large to save')
  return value
}

const COLUMNS = `id, slug, title, accent, blocks, published, published_at, created_at, updated_at`
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function toAdmin(row) {
  const published = row.published
  const changed = !!published && (
    published.title !== row.title ||
    published.accent !== row.accent ||
    !sameJson(published.blocks, row.blocks)
  )
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    accent: row.accent,
    blocks: row.blocks,
    isLive: !!published,
    hasUnpublishedChanges: changed,
    publishedAt: row.published_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

// jsonb does not keep key order, so compare with keys sorted.
function sameJson(a, b) {
  const sort = (v) =>
    Array.isArray(v) ? v.map(sort)
      : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]))
        : v
  return JSON.stringify(sort(a)) === JSON.stringify(sort(b))
}

export class PromoPagesService {
  async list() {
    const { rows } = await query(`SELECT ${COLUMNS} FROM promo_pages ORDER BY updated_at DESC`)
    return rows.map(toAdmin)
  }

  async getRow(id) {
    if (!UUID_RE.test(String(id))) throw httpError(404, 'Promo page not found', 'NOT_FOUND')
    const { rows } = await query(`SELECT ${COLUMNS} FROM promo_pages WHERE id = $1`, [id])
    if (!rows[0]) throw httpError(404, 'Promo page not found', 'NOT_FOUND')
    return rows[0]
  }

  async get(id) {
    return toAdmin(await this.getRow(id))
  }

  async create(input, userId) {
    const title = cleanTitle(input.title)
    const slug = cleanSlug(input.slug)
    const accent = cleanAccent(input.accent)
    const blocks = cleanBlocks(input.blocks ?? [])
    try {
      const { rows } = await query(
        `INSERT INTO promo_pages (slug, title, accent, blocks, updated_by) VALUES ($1,$2,$3,$4,$5) RETURNING ${COLUMNS}`,
        [slug, title, accent, JSON.stringify(blocks), userId ?? null],
      )
      return toAdmin(rows[0])
    } catch (err) {
      if (err.code === '23505') throw httpError(409, 'Another page already uses this address', 'SLUG_TAKEN')
      throw err
    }
  }

  /** Saves the draft. The address (slug) is fixed after creation: home chips and links point at it. */
  async update(id, input, userId) {
    const current = await this.getRow(id)
    const title = input.title === undefined ? current.title : cleanTitle(input.title)
    const accent = input.accent === undefined ? current.accent : cleanAccent(input.accent)
    const blocks = input.blocks === undefined ? current.blocks : cleanBlocks(input.blocks)
    const { rows } = await query(
      `UPDATE promo_pages SET title=$2, accent=$3, blocks=$4, updated_by=$5, updated_at=NOW() WHERE id=$1 RETURNING ${COLUMNS}`,
      [id, title, accent, JSON.stringify(blocks), userId ?? null],
    )
    return toAdmin(rows[0])
  }

  async publish(id, userId) {
    const current = await this.getRow(id)
    cleanBlocks(current.blocks)
    if (!current.blocks.length) throw invalid('Add at least one block before publishing')
    const { rows } = await query(
      `UPDATE promo_pages
          SET published = jsonb_build_object('title', title, 'accent', accent, 'blocks', blocks),
              published_at = NOW(), updated_by = $2, updated_at = NOW()
        WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, userId ?? null],
    )
    return toAdmin(rows[0])
  }

  async unpublish(id, userId) {
    await this.getRow(id)
    const { rows } = await query(
      `UPDATE promo_pages SET published = NULL, published_at = NULL, updated_by = $2, updated_at = NOW() WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, userId ?? null],
    )
    return toAdmin(rows[0])
  }

  async remove(id) {
    await this.getRow(id)
    await query('DELETE FROM promo_pages WHERE id = $1', [id])
  }

  /**
   * The live page for the customer app. PROMO_NOT_LIVE tells the app the page was
   * deliberately taken down (as opposed to a server without this feature).
   */
  async publicPage(slug) {
    const { rows } = await query('SELECT slug, published FROM promo_pages WHERE slug = $1', [String(slug).toLowerCase()])
    if (!rows[0]?.published) throw httpError(404, 'This offer has ended', 'PROMO_NOT_LIVE')
    return { slug: rows[0].slug, ...rows[0].published }
  }
}
