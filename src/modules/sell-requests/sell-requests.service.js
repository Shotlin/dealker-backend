/**
 * Sell & Exchange requests — service layer (customer, admin and vendor surfaces).
 *
 * Lifecycle:  PENDING → IN_PROGRESS (vendor assigned) → APPROVED → COMPLETED
 *             PENDING / IN_PROGRESS → REJECTED;  any non-terminal → CANCELLED
 *
 * Invariants
 *  - The quote is always computed here from the QA answers; the client never supplies it.
 *  - One live request per IMEI (partial unique index) — a duplicate surfaces as IMEI_ACTIVE.
 *  - Every status change takes `SELECT … FOR UPDATE` on the request, so two admins (or an admin
 *    and a vendor) can never both win a race.
 *  - Vendors only see open requests and their own assigned ones, never other vendors' offers,
 *    and customer contact details stay masked until the request is assigned to them.
 *
 * @module modules/sell-requests/sell-requests.service
 */

import { awaitingVendor, createCharge, leadViews, reconcileDeal, sectionOn } from '../deal-fees/deal-fees.service.js'
import { redactContacts } from '../../utils/contact-redact.js'
import { randomBytes } from 'node:crypto'
import { getClient, query } from '../../config/database.js'
import { notifySellEvent } from './sell-requests.notify.js'
import { assertTypeExists, creditLimit } from './exchange-programs.service.js'
import { DEFAULT_RULES, ValidationError, assertFullCheck, isValidImei, parseQa, valuate, variantBase } from './valuation.js'
import { SELLER_DOC_STAGES, claimMedia, listMedia } from './evidence.service.js'
import * as offerHistory from './offer-history.service.js'
import { assertQcAllowsApproval, assertQcAllowsCompletion, ensureQc, getQc, getQcForBuyer } from './request-qc.service.js'
import { sellNearSql, vendorNearSellRequest } from './sell-radius.js'
import { assertNotBlocked, countNearbyVendors, estimateRange, findPassingCheck, vendorDistanceKm } from './sell-journey.service.js'

const MAX_PRICE = 99_999_999 // NUMERIC(10,2) column limit

export class SellError extends Error {
  constructor(code, message, statusCode = 400, details = {}) {
    super(message)
    this.name = 'SellError'
    this.code = code
    this.statusCode = statusCode
    this.details = details
  }
}

const TYPES = ['SELL_TO_AB', 'BUY_NOW', 'EXCHANGE']
const OPEN = ['PENDING', 'IN_PROGRESS']
const TAB_STATUS = {
  pending: ['PENDING'],
  progress: ['IN_PROGRESS'],
  completed: ['COMPLETED'],
  cancelled: ['CANCELLED'],
}
const num = (v) => (v == null ? null : Number(v))
/** SELL and EXCHANGE are separate sections — every query is scoped to one. */
export const KINDS = Object.freeze({
  SELL: { types: ['SELL_TO_AB', 'BUY_NOW'], prefix: 'SELL', seq: 'sell_request_seq', noun: 'sell request' },
  EXCHANGE: { types: ['EXCHANGE'], prefix: 'EXCH', seq: 'exchange_request_seq', noun: 'exchange request' },
})
const kindOfType = (type) => (type === 'EXCHANGE' ? 'EXCHANGE' : 'SELL')
const scopeKindOf = (actor) => {
  if (!KINDS[actor?.scopeKind]) throw new Error('actor.scopeKind (SELL | EXCHANGE) is required')
  return actor.scopeKind
}

const PHONE_RE = /^\+?\d[\d ]{9,13}$/

/** Run `fn(client)` inside a transaction. */
export async function tx(fn) {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    const out = await fn(client)
    await client.query('COMMIT')
    return out
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

export async function addEvent(client, requestId, kind, label, actor, meta = {}) {
  await client.query(
    `INSERT INTO sell_request_events (request_id, kind, label, actor_id, actor_role, meta) VALUES ($1,$2,$3,$4,$5,$6)`,
    [requestId, kind, label, actor?.userId || null, actor?.kind || null, meta]
  )
}

// ── Settings & catalogue ────────────────────────────────────────────────

export async function getSettings(client = null) {
  const run = client ? client.query.bind(client) : query
  const { rows } = await run('SELECT * FROM sell_settings WHERE id = TRUE')
  if (!rows[0]) throw new SellError('SETTINGS_MISSING', 'Sell settings are not initialised', 500)
  return rows[0]
}

export async function getSettingsForAdmin() {
  const s = await getSettings()
  return {
    enabled: s.enabled,
    rules: { ...DEFAULT_RULES, ...s.rules },
    defaultRules: DEFAULT_RULES,
    maxTotalDeductionPct: num(s.max_total_deduction_pct),
    variantStepPct: num(s.variant_step_pct),
    maxImages: s.max_images,
    maxVideos: s.max_videos,
    maxImageMb: s.max_image_mb,
    maxVideoMb: s.max_video_mb,
    qcRequiredForApproval: s.qc_required_for_approval,
    offerWindowMinutes: s.offer_window_minutes,
    maxOfferRefreshes: s.max_offer_refreshes,
    estimateSpreadPct: num(s.estimate_spread_pct),
    requireVendorFunding: s.require_vendor_funding,
    pickupEnabled: s.pickup_enabled,
    dropoffEnabled: s.dropoff_enabled,
    payoutWalletEnabled: s.payout_wallet_enabled,
    payoutUpiEnabled: s.payout_upi_enabled,
    payoutBankEnabled: s.payout_bank_enabled,
    hubBannerUrl: s.hub_banner_url || '',
    hubStepIcons: Array.isArray(s.hub_step_icons) ? s.hub_step_icons : [],
  }
}

export async function updateSettings(actor, input) {
  const patch = {}
  if (input.rules !== undefined) {
    if (typeof input.rules !== 'object' || input.rules === null) throw new SellError('VALIDATION', 'rules must be an object', 422)
    for (const [k, v] of Object.entries(input.rules)) {
      if (!(k in DEFAULT_RULES)) throw new SellError('VALIDATION', `Unknown rule "${k}"`, 422)
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100000) throw new SellError('VALIDATION', `Rule "${k}" must be a non-negative number`, 422)
      patch[k] = v
    }
  }
  const pct = (v, name) => {
    const n = Number(v)
    if (!Number.isFinite(n) || n < 0 || n > 100) throw new SellError('VALIDATION', `${name} must be 0–100`, 422)
    return n
  }
  const cur = await getSettings()
  const int = (v, name, lo, hi, fallback) => {
    if (v === undefined) return fallback
    const n = Number(v)
    if (!Number.isInteger(n) || n < lo || n > hi) throw new SellError('VALIDATION', `${name} must be a whole number from ${lo} to ${hi}`, 422)
    return n
  }
  const maxImages = int(input.maxImages, 'maxImages', 0, 20, cur.max_images)
  const maxVideos = int(input.maxVideos, 'maxVideos', 0, 5, cur.max_videos)
  const maxImageMb = int(input.maxImageMb, 'maxImageMb', 1, 25, cur.max_image_mb)
  const maxVideoMb = int(input.maxVideoMb, 'maxVideoMb', 5, 500, cur.max_video_mb)
  if (input.qcRequiredForApproval !== undefined && typeof input.qcRequiredForApproval !== 'boolean') throw new SellError('VALIDATION', 'qcRequiredForApproval must be true or false', 422)
  await query(
    `UPDATE sell_settings SET enabled = $1, rules = $2, max_total_deduction_pct = $3, variant_step_pct = $4,
            max_images = $5, updated_by = $6, updated_at = NOW(),
            max_videos = $7, max_image_mb = $8, max_video_mb = $9, qc_required_for_approval = $10 WHERE id = TRUE`,
    [
      input.enabled ?? cur.enabled,
      input.rules !== undefined ? patch : cur.rules,
      input.maxTotalDeductionPct !== undefined ? pct(input.maxTotalDeductionPct, 'maxTotalDeductionPct') : cur.max_total_deduction_pct,
      input.variantStepPct !== undefined ? pct(input.variantStepPct, 'variantStepPct') : cur.variant_step_pct,
      maxImages,
      actor.userId,
      maxVideos, maxImageMb, maxVideoMb,
      input.qcRequiredForApproval ?? cur.qc_required_for_approval,
    ]
  )
  const bool = (k) => { if (input[k] !== undefined && typeof input[k] !== 'boolean') throw new SellError('VALIDATION', `${k} must be true or false`, 422); return input[k] }
  const journeyCols = {
    offer_window_minutes: input.offerWindowMinutes !== undefined ? int(input.offerWindowMinutes, 'offerWindowMinutes', 5, 1440, 0) : undefined,
    max_offer_refreshes: input.maxOfferRefreshes !== undefined ? int(input.maxOfferRefreshes, 'maxOfferRefreshes', 0, 20, 0) : undefined,
    estimate_spread_pct: input.estimateSpreadPct !== undefined ? pct(input.estimateSpreadPct, 'estimateSpreadPct') : undefined,
    require_vendor_funding: bool('requireVendorFunding'), pickup_enabled: bool('pickupEnabled'), dropoff_enabled: bool('dropoffEnabled'),
    payout_wallet_enabled: bool('payoutWalletEnabled'), payout_upi_enabled: bool('payoutUpiEnabled'), payout_bank_enabled: bool('payoutBankEnabled'),
    hub_banner_url: input.hubBannerUrl !== undefined ? (String(input.hubBannerUrl || '').trim().slice(0, 500) || null) : undefined,
    hub_step_icons: input.hubStepIcons !== undefined ? JSON.stringify((Array.isArray(input.hubStepIcons) ? input.hubStepIcons : []).slice(0, 3).map((u) => String(u || '').trim().slice(0, 500))) : undefined,
  }
  const jk = Object.keys(journeyCols).filter((k) => journeyCols[k] !== undefined)
  if (jk.length) await query(`UPDATE sell_settings SET ${jk.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = TRUE`, jk.map((k) => journeyCols[k]))
  return getSettingsForAdmin()
}

export const serializeModel = (m) => ({
  id: m.id, name: m.name, category: m.category, variants: m.variants, colors: m.colors,
  basePrice: num(m.base_price), isActive: m.is_active,
  brand: m.brand || null, brandLogoUrl: m.brand_logo_url || null, imageUrl: m.image_url || null,
  series: m.series || null, saleEnabled: m.sale_enabled !== false, repairEnabled: m.repair_enabled !== false, displayOrder: m.display_order ?? 0,
})

export async function listModels({ includeInactive = false } = {}) {
  const { rows } = await query(
    `SELECT m.* FROM sell_device_models m LEFT JOIN device_brands b ON lower(b.name) = lower(m.brand)
      ${includeInactive ? '' : 'WHERE m.is_active = TRUE AND m.sale_enabled = TRUE'}
      ORDER BY (m.category <> 'Smartphone'), m.category, COALESCE(b.sort_order, 9999), lower(COALESCE(m.brand, '')), m.display_order, m.name`
  )
  return rows.map(serializeModel)
}

/** Guest-safe teaser for the "Exchange & Save More" card: on/off + the highest base value of any accepted smartphone. */
export async function publicSummary() {
  const settings = await getSettings()
  const { rows } = await query(`SELECT MAX(base_price) AS max_value, COUNT(*)::int AS models FROM sell_device_models WHERE is_active = TRUE AND category = 'Smartphone'`)
  return { enabled: !!settings.enabled && rows[0].models > 0, maxValue: num(rows[0].max_value) ?? 0 }
}

async function parseModelInput(input, base = {}) {
  const name = String(input.name ?? base.name ?? '').trim()
  const category = input.category ?? base.category
  const variants = input.variants ?? base.variants
  const colors = input.colors ?? base.colors
  const rawPrice = input.basePrice !== undefined ? input.basePrice : base.base_price
  const basePrice = rawPrice === null || rawPrice === '' || rawPrice === undefined ? null : Number(rawPrice)
  if (!name) throw new SellError('VALIDATION', 'Model name is required', 422)
  await assertTypeExists(category)
  const strs = (a) => Array.isArray(a) && a.length > 0 && a.every((x) => typeof x === 'string' && x.trim()) && new Set(a).size === a.length
  if (!strs(variants)) throw new SellError('VALIDATION', 'Variants must be a non-empty list of unique names', 422)
  if (!strs(colors)) throw new SellError('VALIDATION', 'Colors must be a non-empty list of unique names', 422)
  if (basePrice !== null && (!Number.isFinite(basePrice) || basePrice <= 0)) throw new SellError('VALIDATION', 'Base price must be greater than zero (leave it empty when there is no catalogue price)', 422)
  const opt = (v, b) => { const x = v === undefined ? b : v; return x == null || x === '' ? null : String(x).trim().slice(0, 500) }
  const flag = (v, b) => (typeof v === 'boolean' ? v : b !== false)
  const order = Number.isFinite(Number(input.displayOrder)) ? Math.max(0, Math.round(Number(input.displayOrder))) : (base.display_order ?? 0)
  return {
    series: opt(input.series, base.series), saleEnabled: flag(input.saleEnabled, base.sale_enabled), repairEnabled: flag(input.repairEnabled, base.repair_enabled), displayOrder: order,
    name, category, variants, colors, basePrice,
    brand: opt(input.brand, base.brand), brandLogoUrl: opt(input.brandLogoUrl, base.brand_logo_url), imageUrl: opt(input.imageUrl, base.image_url),
  }
}

export async function createModel(input) {
  const m = await parseModelInput(input)
  try {
    const { rows } = await query(
      `INSERT INTO sell_device_models (name, category, variants, colors, base_price, brand, brand_logo_url, image_url, series, sale_enabled, repair_enabled, display_order, price_source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, CASE WHEN $5::numeric IS NULL THEN NULL ELSE 'admin' END) RETURNING *`,
      [m.name, m.category, JSON.stringify(m.variants), JSON.stringify(m.colors), m.basePrice, m.brand, m.brandLogoUrl, m.imageUrl, m.series, m.saleEnabled, m.repairEnabled, m.displayOrder]
    )
    return serializeModel(rows[0])
  } catch (err) {
    if (err.code === '23505') throw new SellError('MODEL_EXISTS', 'A model with this name already exists', 409)
    throw err
  }
}

export async function updateModel(id, input) {
  const { rows: cur } = await query('SELECT * FROM sell_device_models WHERE id = $1', [id])
  if (!cur[0]) throw new SellError('NOT_FOUND', 'Model not found', 404)
  const m = await parseModelInput(input, cur[0])
  try {
    const { rows } = await query(
      `UPDATE sell_device_models SET name=$2, category=$3, variants=$4, colors=$5, base_price=$6, price_source = CASE WHEN base_price IS DISTINCT FROM $6::numeric THEN 'admin' ELSE price_source END,
              brand=$8, brand_logo_url=$9, image_url=$10, series=$11, sale_enabled=$12, repair_enabled=$13, display_order=$14,
              is_active = COALESCE($7, is_active), updated_at = NOW() WHERE id = $1 RETURNING *`,
      [id, m.name, m.category, JSON.stringify(m.variants), JSON.stringify(m.colors), m.basePrice, typeof input.isActive === 'boolean' ? input.isActive : null, m.brand, m.brandLogoUrl, m.imageUrl, m.series, m.saleEnabled, m.repairEnabled, m.displayOrder]
    )
    return serializeModel(rows[0])
  } catch (err) {
    if (err.code === '23505') throw new SellError('MODEL_EXISTS', 'A model with this name already exists', 409)
    throw err
  }
}

// ── Valuation ───────────────────────────────────────────────────────────

async function resolveModel(input, client = null) {
  const run = client ? client.query.bind(client) : query
  const { rows } = await run(
    `SELECT * FROM sell_device_models WHERE is_active = TRUE AND (id::text = $1 OR name = $1) LIMIT 1`,
    [String(input.modelId ?? input.model ?? '')]
  )
  if (!rows[0]) throw new SellError('MODEL_NOT_FOUND', 'This device model is not accepted', 404)
  return rows[0]
}

const short = (v, n) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, n)

/**
 * The customer can sell a phone that is not in our list (typed model name, own storage / colour).
 * `input.custom` = { brand, model, expectedPrice, storage:bool, colour:bool }. A typed model that already exists
 * resolves to the listed one; an unknown one is valued from the price the customer expects (there is no catalogue price).
 */
async function resolveModelOrCustom(input, client = null) {
  const c = input.custom && typeof input.custom === 'object' ? input.custom : null
  if (!c) {
    const listed = await resolveModel(input, client)
    if (listed.base_price == null) return withSellerPrice(listed, null, input)
    return { model: listed, custom: null }
  }
  const run = client ? client.query.bind(client) : query
  const name = short(c.model, 80)
  if (name && !input.modelId) {
    const { rows } = await run(`SELECT * FROM sell_device_models WHERE is_active = TRUE AND lower(name) = lower($1) LIMIT 1`, [short(`${c.brand || ''} ${name}`, 120)])
    const { rows: byName } = rows[0] ? { rows } : await run(`SELECT * FROM sell_device_models WHERE is_active = TRUE AND lower(name) = lower($1) LIMIT 1`, [name])
    if (byName[0]) return withSellerPrice(byName[0], c, input)
    const price = Number(c.expectedPrice)
    if (!Number.isFinite(price) || price <= 0 || price > MAX_PRICE) {
      throw new SellError('VALIDATION', 'Enter the price you want for this phone', 422)
    }
    const variant = short(input.variant, 30)
    const color = short(input.color, 30)
    if (!variant || !color) throw new SellError('VALIDATION', 'Enter the storage and colour of your phone', 422)
    const brand = short(c.brand, 40)
    return {
      model: { id: null, name: short(brand && !name.toLowerCase().startsWith(brand.toLowerCase()) ? `${brand} ${name}` : name, 120), category: 'Smartphone',
        variants: [variant], colors: [color], base_price: price, brand, custom: true },
      custom: { storage: false, colour: false, model: true },
    }
  }
  const listed = await resolveModel(input, client)
  return withSellerPrice(listed, c, input)
}

/** A listed model without a catalogue price (imported device catalogue): value it from the price the seller expects. */
function withSellerPrice(model, c, input) {
  const custom = { storage: !!c?.storage, colour: !!c?.colour }
  if (model.base_price != null) return { model, custom }
  const price = Number(c?.expectedPrice ?? input?.expectedPrice)
  if (!Number.isFinite(price) || price <= 0 || price > MAX_PRICE) {
    throw new SellError('PRICE_REQUIRED', 'Enter the price you want for this phone', 422)
  }
  return { model: { ...model, base_price: price, custom: true }, custom }
}

/** Quote without persisting — used by the customer app before submitting. */
export async function quote(input, client = null, { requireFullCheck = false } = {}) {
  try {
    const settings = await getSettings(client)
    if (!settings.enabled) throw new SellError('DISABLED', 'Selling is currently disabled', 403)
    const { model, custom } = await resolveModelOrCustom(input, client)
    const typedColour = !!custom?.colour || !!custom?.model
    if (typedColour) {
      if (!short(input.color, 30)) throw new SellError('VALIDATION', 'Enter the colour of your phone', 422)
    } else if (!model.colors.includes(input.color)) {
      throw new SellError('VALIDATION', 'Unknown colour for this model', 422)
    }
    const qa = parseQa(input.qa)
    if (requireFullCheck) assertFullCheck(qa)
    let base
    if (model.custom) base = Math.round(Number(model.base_price))
    else if (custom?.storage && !model.variants.includes(input.variant)) {
      if (!short(input.variant, 30)) throw new SellError('VALIDATION', 'Enter the storage of your phone', 422)
      // unlisted storage: value it like the smallest listed one (the cautious end), the customer still sets the price
      base = variantBase(model.base_price, model.variants, model.variants[0], num(settings.variant_step_pct))
    } else base = variantBase(model.base_price, model.variants, input.variant, num(settings.variant_step_pct))
    const v = valuate(base, qa, settings.rules, num(settings.max_total_deduction_pct))
    return { model, qa, base, settings, ...v }
  } catch (err) {
    if (err instanceof ValidationError) throw new SellError('VALIDATION', err.message, 422)
    throw err
  }
}

// ── Serialisation ───────────────────────────────────────────────────────

const maskPhone = (p) => `${p.slice(0, 3)} ••••• ••${p.slice(-3)}`
const maskName = (n) => { const [f, ...rest] = n.split(' '); return rest.length ? `${f} ${rest[rest.length - 1][0]}.` : f }

const STEP_ORDER = ['VENDOR_ASSIGNED', 'APPROVED', 'COMPLETED']
const STEP_LABEL = { VENDOR_ASSIGNED: 'Vendor Assigned', APPROVED: 'Approved', COMPLETED: 'Completed' }

function buildTimeline(status, events) {
  const out = events.map((e) => ({ label: e.label, at: e.created_at.toISOString(), done: true }))
  if (OPEN.includes(status) || status === 'APPROVED') {
    const seen = new Set(events.map((e) => e.kind))
    for (const k of STEP_ORDER) if (!seen.has(k)) out.push({ label: STEP_LABEL[k], at: '', done: false })
  }
  return out
}

/**
 * @param {object} r      sell_requests row (+ total_requests)
 * @param {object} opts   { actor, offers, events, assignedVendorName }
 */
function serialize(r, { actor = { kind: 'ADMIN' }, offers = [], events = [], assignedVendorName = null, hidden = false, lead = null, chatOpen = undefined } = {}) {
  const masked = actor.kind === 'VENDOR' && r.assigned_vendor_id !== actor.vendorId
  const out = {
    id: r.id,
    code: r.code,
    kind: r.kind,
    status: r.status,
    stage: r.stage,
    type: r.type,
    createdAt: r.created_at.toISOString(),
    customer: {
      name: masked ? maskName(r.customer_name) : r.customer_name,
      phone: masked ? maskPhone(r.customer_phone) : r.customer_phone,
      email: masked ? '' : r.customer_email || '',
      city: r.customer_city || '—',
      totalRequests: Number(r.total_requests ?? 1),
    },
    device: { model: r.model_name, variant: r.variant, color: r.color, category: r.category, imei: r.imei },
    condition: r.condition,
    qa: r.qa,
    description: r.description,
    imageCount: r.images.length + Number(r.media_images || 0),
    videoCount: Number(r.media_videos || 0),
    images: r.images,
    expectedPrice: num(r.expected_price),
    quote: num(r.quote),
    deductions: r.deductions,
    finalPrice: num(r.final_price),
    offers,
    assignedVendor: assignedVendorName,
    exchange: r.exchange || undefined,
    exchangeOrder: r.exchange_order_id ? { id: r.exchange_order_id, orderNumber: r.exchange_order_number, status: r.exchange_order_status, total: num(r.exchange_order_total), linkedAt: r.exchange_linked_at?.toISOString() ?? null } : null,
    timeline: buildTimeline(r.status, events),
    adminNote: actor.kind === 'VENDOR' ? undefined : r.admin_note || undefined,
  }
  if (lead) out.lead = lead
  if (chatOpen !== undefined) out.chatOpen = chatOpen
  // Lead fee not paid: nothing that identifies or reaches the customer (same field types, so older apps still parse it).
  if (hidden) {
    out.customer = { ...out.customer, name: 'Seller', phone: '', email: '' }
    out.device = { ...out.device, model: redactContacts(out.device.model) }
    out.description = redactContacts(out.description)
  }
  return out
}

/**
 * Which of these rows a vendor may not see the customer of: every open request while SELL fees are on, and its own
 * accepted ones until the lead fee is paid. Exchange requests carry no fee.
 */
export async function vendorPrivacy(actor, rows) {
  if (actor.kind !== 'VENDOR') return () => ({})
  const on = await sectionOn('SELL')
  const leads = await leadViews(rows.filter((r) => r.assigned_vendor_id === actor.vendorId).map((r) => r.id), actor.vendorId)
  return (r) => {
    if (r.kind !== 'SELL') return {}
    const lead = leads.get(r.id) || null
    const mine = r.assigned_vendor_id === actor.vendorId
    return { lead, hidden: mine ? Boolean(lead?.locked) : on, chatOpen: !on || (mine && !lead?.locked) }
  }
}

const serializeOffer = (o) => ({
  vendorId: o.vendor_id,
  vendorName: o.vendor_name,
  city: o.city || '—',
  rating: Number(o.rating || 0),
  distanceKm: num(o.distance_km) ?? 0,
  amount: num(o.amount),
  note: o.note || undefined,
  status: o.status === 'WITHDRAWN' ? 'DECLINED' : o.status,
})

const SELECT_REQ = `
  SELECT r.*, (SELECT COUNT(*) FROM sell_requests x WHERE x.customer_phone = r.customer_phone) AS total_requests,
         (SELECT COUNT(*) FROM sell_request_media m WHERE m.entity_id = r.id AND m.media_type = 'IMAGE') AS media_images,
         (SELECT COUNT(*) FROM sell_request_media m WHERE m.entity_id = r.id AND m.media_type = 'VIDEO') AS media_videos,
         v.name AS assigned_vendor_name,
         o.order_number AS exchange_order_number, o.status::text AS exchange_order_status, o.total_payable AS exchange_order_total
    FROM sell_requests r LEFT JOIN vendors v ON v.id = r.assigned_vendor_id
    LEFT JOIN orders o ON o.id = r.exchange_order_id`

async function loadOffers(requestId, actor) {
  const { rows } = await query(
    `SELECT o.*, v.name AS vendor_name, s.city, s.rating
       FROM sell_request_offers o
       JOIN vendors v ON v.id = o.vendor_id
       LEFT JOIN LATERAL (SELECT MIN(city) AS city, COALESCE(MAX(seller_rating), 0) AS rating
                            FROM shops WHERE vendor_id = o.vendor_id AND deleted_at IS NULL) s ON TRUE
      WHERE o.request_id = $1 AND o.status <> 'WITHDRAWN' ${actor.kind === 'VENDOR' ? 'AND o.vendor_id = $2' : ''}
      ORDER BY o.amount DESC, o.created_at`,
    actor.kind === 'VENDOR' ? [requestId, actor.vendorId] : [requestId]
  )
  return rows.map(serializeOffer)
}

async function loadEvents(requestId) {
  const { rows } = await query('SELECT kind, label, created_at FROM sell_request_events WHERE request_id = $1 ORDER BY id', [requestId])
  return rows
}

/** Visibility predicate, appended to WHERE with `params` mutated for any new binds. */
export function scope(actor, params) {
  params.push(scopeKindOf(actor))
  const sectionSql = `r.kind = $${params.length}`
  if (actor.kind !== 'VENDOR') return sectionSql
  params.push(actor.vendorId)
  const v = `$${params.length}`
  // Its own accepted deals, open requests, and any request it made an offer on (so past sales and lost offers stay visible, with the customer masked).
  // Open requests only within the admin's sell radius of one of its live shops (Settings → Request radius).
  return `${sectionSql} AND (r.assigned_vendor_id = ${v}
    OR (r.assigned_vendor_id IS NULL AND r.status = ANY('{PENDING,IN_PROGRESS}') AND (r.kind <> 'SELL' OR ${sellNearSql(v)}))
    OR EXISTS (SELECT 1 FROM sell_request_offers so WHERE so.request_id = r.id AND so.vendor_id = ${v}))`
}

export async function fetchOne(actor, id) {
  const params = [id]
  const sc = scope(actor, params)
  const { rows } = await query(`${SELECT_REQ} WHERE r.id = $1 AND ${sc}`, params)
  if (!rows[0]) throw new SellError('NOT_FOUND', 'Sell request not found', 404)
  return rows[0]
}

export async function getManage(actor, id) {
  const r = await fetchOne(actor, id)
  const [offers, events, media, qc] = await Promise.all([loadOffers(id, actor), loadEvents(id), listMedia(id), getQc(id)])
  const privacy = (await vendorPrivacy(actor, [r]))(r)
  const out = serialize(r, { actor, offers, events, assignedVendorName: r.assigned_vendor_name, ...privacy })
  // The seller's documents (ID front/back, selfie, bill) are shown only to the buyer the deal was given to.
  out.media = actor.kind === 'VENDOR'
    ? media.filter((m) => !SELLER_DOC_STAGES.includes(m.stage) || (actor.vendorId && r.assigned_vendor_id === actor.vendorId))
    : media
  if (r.kind === 'SELL') out.offerHistory = await offerHistory.listHistory(id, { vendorId: actor.kind === 'VENDOR' ? actor.vendorId : null })
  // Vendors see the evidence but not the platform's internal QC notes.
  // The assigned buyer is the inspector, so it also gets its own checklist and the suggested price.
  out.qc = actor.kind !== 'VENDOR' ? qc
    : r.kind === 'SELL' && actor.vendorId && r.assigned_vendor_id === actor.vendorId ? await getQcForBuyer(id)
      : { status: qc.status }
  const foreign = actor.kind === 'VENDOR' && r.assigned_vendor_id && r.assigned_vendor_id !== actor.vendorId
  if (foreign) {
    // Another buyer won this phone: you keep your own offer history, but nothing about their deal.
    out.media = out.media.filter((m) => m.stage === 'CUSTOMER_SUBMISSION')
    out.timeline = []
    out.assignedVendor = null
    out.finalPrice = null
  }
  if (r.kind === 'SELL' && !foreign) out.journey = await (await import('./sell-journey.service.js')).getManageJourney(actor, id)
  return out
}

// ── Listing & stats ─────────────────────────────────────────────────────

export async function listManage(actor, f = {}) {
  const params = []
  const where = [scope(actor, params)]
  const add = (sql, v) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)) }
  if (f.category && f.category !== 'all') add('r.category = ?', f.category)
  if (f.condition && f.condition !== 'all') add('r.condition = ?', f.condition)
  if (f.type && f.type !== 'all') add('r.type = ?', f.type)
  if (f.q) {
    params.push(`%${f.q}%`)
    const q = params.length
    let byCustomer = `r.customer_name ILIKE $${q} OR r.customer_phone ILIKE $${q}`
    // A vendor must not be able to find out a hidden name or number by searching for it.
    if (actor.kind === 'VENDOR' && await sectionOn('SELL')) {
      params.push(actor.vendorId)
      byCustomer = `r.assigned_vendor_id = $${params.length} AND NOT EXISTS (SELECT 1 FROM deal_charges dc WHERE dc.deal_id = r.id AND dc.vendor_id = r.assigned_vendor_id AND dc.lead_status = 'DUE' AND dc.cancelled_at IS NULL) AND (${byCustomer})`
    }
    where.push(`((r.code || ' ' || r.model_name || ' ' || r.imei) ILIKE $${q} OR (${byCustomer}))`)
  }
  const baseWhere = where.join(' AND ')

  const { rows: cnt } = await query(
    `SELECT r.status, COUNT(*)::int AS n FROM sell_requests r WHERE ${baseWhere} GROUP BY r.status`, params
  )
  const byStatus = Object.fromEntries(cnt.map((c) => [c.status, c.n]))
  const counts = { all: cnt.reduce((n, c) => n + c.n, 0) }
  for (const [tab, sts] of Object.entries(TAB_STATUS)) counts[tab] = sts.reduce((n, s) => n + (byStatus[s] || 0), 0)

  // A buyer's four tabs (SELL): open to offer, accepted (in progress / paid-out pending), completed, declined
  // (cancelled or rejected deals of its own, and requests where another buyer was chosen).
  const vendorTabs = actor.kind === 'VENDOR' && !!f.status && ['pending', 'progress', 'completed', 'declined'].includes(f.status)
  let vendorSql = null
  if (actor.kind === 'VENDOR') {
    const vi = params.indexOf(actor.vendorId) + 1
    const mine = `r.assigned_vendor_id = $${vi}`
    const myOffer = `EXISTS (SELECT 1 FROM sell_request_offers so WHERE so.request_id = r.id AND so.vendor_id = $${vi})`
    vendorSql = {
      pending: `r.status = 'PENDING' AND r.assigned_vendor_id IS NULL`,
      progress: `${mine} AND r.status IN ('IN_PROGRESS','APPROVED')`,
      completed: `${mine} AND r.status = 'COMPLETED'`,
      declined: `((r.status IN ('CANCELLED','REJECTED') AND (${mine} OR ${myOffer}))
                  OR (r.assigned_vendor_id IS NOT NULL AND r.assigned_vendor_id <> $${vi} AND ${myOffer}))`,
    }
    const { rows: [vc] } = await query(
      `SELECT ${Object.entries(vendorSql).map(([k, w]) => `COUNT(*) FILTER (WHERE ${w})::int AS ${k}`).join(', ')} FROM sell_requests r WHERE ${baseWhere}`, params)
    Object.assign(counts, vc)
  }

  const tab = f.status && f.status !== 'all' ? (vendorTabs ? [] : TAB_STATUS[f.status]) : null
  if (f.status && f.status !== 'all' && !tab) throw new SellError('VALIDATION', 'Unknown status tab', 422)
  const total = tab ? counts[f.status] : counts.all
  const limit = Math.min(100, Math.max(1, Number(f.limit) || 14))
  const pages = Math.max(1, Math.ceil(total / limit))
  const page = Math.min(Math.max(1, Number(f.page) || 1), pages)

  const listParams = [...params]
  let statusSql = ''
  if (vendorTabs) statusSql = ` AND (${vendorSql[f.status]})`
  else if (tab) { listParams.push(tab); statusSql = ` AND r.status = ANY($${listParams.length})` }
  listParams.push(limit, (page - 1) * limit)
  const { rows } = await query(
    `${SELECT_REQ} WHERE ${baseWhere}${statusSql} ORDER BY r.created_at DESC, r.id DESC
      LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`, listParams
  )
  return {
    success: true,
    data: {
      items: await vendorPrivacy(actor, rows).then((of) => rows.map((r) => serialize(r, { actor, assignedVendorName: r.assigned_vendor_name, ...of(r) }))),
      total, page, pages, counts,
    },
  }
}

const pctChange = (cur, prev) => (prev === 0 ? (cur > 0 ? 100 : 0) : Math.round(((cur - prev) / prev) * 1000) / 10)

export async function stats(actor) {
  const params = []
  const sc = scope(actor, params)
  const { rows } = await query(
    `SELECT r.status,
            COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE r.created_at >= NOW() - INTERVAL '7 days')::int AS cur,
            COUNT(*) FILTER (WHERE r.created_at >= NOW() - INTERVAL '14 days' AND r.created_at < NOW() - INTERVAL '7 days')::int AS prev
       FROM sell_requests r WHERE ${sc} GROUP BY r.status`, params
  )
  const agg = (sts) => rows.filter((x) => !sts || sts.includes(x.status)).reduce((a, x) => ({ total: a.total + x.total, cur: a.cur + x.cur, prev: a.prev + x.prev }), { total: 0, cur: 0, prev: 0 })
  const t = agg(null), p = agg(['PENDING']), a = agg(['APPROVED']), rj = agg(['REJECTED']), c = agg(['COMPLETED'])
  const { rows: x } = await query(
    `SELECT COALESCE(SUM(r.quote) FILTER (WHERE r.status IN ('APPROVED','COMPLETED')), 0) AS value,
            COUNT(*) FILTER (WHERE r.status IN ('PENDING','IN_PROGRESS','APPROVED') AND r.exchange_order_id IS NULL)::int AS awaiting_order
       FROM sell_requests r WHERE ${sc}`, params
  )
  return {
    approvedValue: Number(x[0].value),
    awaitingOrder: scopeKindOf(actor) === 'EXCHANGE' ? x[0].awaiting_order : undefined,
    total: t.total, pending: p.total, approved: a.total, rejected: rj.total, completed: c.total,
    trend: { total: pctChange(t.cur, t.prev), pending: pctChange(p.cur, p.prev), approved: pctChange(a.cur, a.prev), rejected: pctChange(rj.cur, rj.prev), completed: pctChange(c.cur, c.prev) },
  }
}

// ── Create ──────────────────────────────────────────────────────────────

/** Only images served by our own upload endpoint (local disk or the configured Cloudinary cloud). */
async function trustedPrefixes() {
  const { PUBLIC_BASE } = await import('../uploads/local-uploads.routes.js')
  const prefixes = [`${PUBLIC_BASE}/`]
  const cloud = process.env.CLOUDINARY_CLOUD_NAME
  if (cloud) prefixes.push(`https://res.cloudinary.com/${cloud}/`)
  return prefixes
}

async function cleanImages(images, max) {
  if (images == null) return []
  if (!Array.isArray(images) || images.length > max) throw new SellError('VALIDATION', `Up to ${max} images are allowed`, 422)
  const prefixes = await trustedPrefixes()
  for (const u of images) {
    if (typeof u !== 'string' || u.length > 500 || !prefixes.some((p) => u.startsWith(p)) || u.includes('..')) {
      throw new SellError('VALIDATION', 'Images must be uploaded through the Dealkr upload endpoint', 422)
    }
  }
  return [...new Set(images)]
}

/**
 * @param {{kind:'CUSTOMER'|'ADMIN', userId:string}} actor
 */
export async function createRequest(actor, input) {
  if (!TYPES.includes(input.type)) throw new SellError('VALIDATION', 'Invalid request type', 422)
  const section = KINDS[scopeKindOf(actor)]
  if (!section.types.includes(input.type)) {
    throw new SellError('WRONG_SECTION', section.prefix === 'SELL'
      ? 'Exchanges are created from the Exchange section — use /exchange-requests'
      : 'Sell requests are created from the Sell section — use /sell-requests', 422)
  }
  // Phones and tablets are identified by a checked IMEI; other devices (headphones, watches…) by an optional serial.
  const deviceModel = input.type === 'EXCHANGE'
    ? await resolveModel(input)
    : (await resolveModelOrCustom(input)).model
  const { rows: typeRows } = await query('SELECT needs_imei FROM exchange_device_types WHERE key = $1', [deviceModel.category])
  if (typeRows[0] ? typeRows[0].needs_imei : true) {
    if (!isValidImei(input.imei)) throw new SellError('INVALID_IMEI', 'IMEI must be 15 digits and pass the checksum', 422)
    await assertNotBlocked(input.imei)
  } else {
    const serial = String(input.imei ?? '').trim().replace(/[^A-Za-z0-9-]/g, '').slice(0, 32)
    input = { ...input, imei: serial.length >= 3 ? serial : `NA-${randomBytes(6).toString('hex').toUpperCase()}` }
  }

  let customer
  if (actor.kind === 'CUSTOMER') {
    const { rows } = await query('SELECT id, name, phone, email FROM users WHERE id = $1 AND is_active = TRUE', [actor.userId])
    if (!rows[0]) throw new SellError('UNAUTHORIZED', 'Account not found', 401)
    customer = { userId: rows[0].id, name: rows[0].name || 'Customer', phone: rows[0].phone, email: rows[0].email, city: input.customer?.city || null }
  } else {
    const c = input.customer || {}
    if (!String(c.name || '').trim()) throw new SellError('VALIDATION', 'Customer name is required', 422)
    if (!PHONE_RE.test(String(c.phone || '').trim())) throw new SellError('VALIDATION', 'Customer phone is invalid', 422)
    const phone = String(c.phone).trim()
    const { rows } = await query('SELECT id FROM users WHERE phone = $1 OR phone = $2 LIMIT 1', [phone, phone.replace(/\D/g, '').slice(-10)])
    customer = { userId: rows[0]?.id || null, name: String(c.name).trim().slice(0, 100), phone, email: c.email || null, city: c.city || null }
  }

  let exchangeIn = null
  if (input.type === 'EXCHANGE') {
    const e = input.exchange || {}
    const price = Number(e.newProductPrice)
    if (!String(e.newProduct || '').trim() || !Number.isFinite(price) || price <= 0) throw new SellError('VALIDATION', 'Exchange needs the new product and its price', 422)
    exchangeIn = { newProduct: String(e.newProduct).trim().slice(0, 200), newProductPrice: price, productId: e.productId || null }
    // Customer exchanges must identify the product so eligibility cannot be bypassed.
    if (actor.kind === 'CUSTOMER' && !e.productId) throw new SellError('VALIDATION', 'Choose a product for this exchange', 422)
    if (e.productId) exchangeIn.creditLimit = await creditLimit(e.productId, deviceModel.category)
  }

  const description = String(input.description || '').slice(0, 1000)

  let created = null
  try {
    const out = await tx(async (client) => {
      const q = await quote(input, client, { requireFullCheck: actor.kind === 'CUSTOMER' && input.type === 'SELL_TO_AB' })
      const images = await cleanImages(input.images, q.settings.max_images)
      const suppliedPrice = input.expectedPrice == null || input.expectedPrice === ''
        ? (input.type === 'EXCHANGE' ? null : input.custom?.expectedPrice)
        : input.expectedPrice
      const hasAskingPrice = suppliedPrice != null && suppliedPrice !== ''
      const expected = hasAskingPrice ? Number(suppliedPrice) : q.value
      if (!Number.isFinite(expected) || expected < 0) throw new SellError('VALIDATION', 'Expected price is invalid', 422)
      // The customer names their own price and it is saved exactly (user rule 2026-11-30: no range, no suggestion, no warning).
      // Only the column limit (NUMERIC(10,2)) is enforced, and a selling price must be above zero.
      if (expected > MAX_PRICE) throw new SellError('VALIDATION', 'That price is too high. Please check the amount.', 422)
      if (input.type !== 'EXCHANGE' && hasAskingPrice && expected <= 0) {
        throw new SellError('VALIDATION', 'Enter the price you want for this phone', 422)
      }
      const credit = exchangeIn ? Math.min(q.value, exchangeIn.creditLimit ?? Infinity) : 0
      const exchange = exchangeIn
        ? { newProduct: exchangeIn.newProduct, newProductPrice: exchangeIn.newProductPrice, productId: exchangeIn.productId, tradeInValue: credit, payable: Math.max(0, exchangeIn.newProductPrice - credit) }
        : null

      const { rows } = await client.query(
        `INSERT INTO sell_requests (code, type, user_id, customer_name, customer_phone, customer_email, customer_city,
            created_by, created_by_role, model_id, model_name, variant, color, category, imei, qa, condition, base_price,
            quote, deductions, expected_price, description, images, exchange)
         VALUES ('${section.prefix}-' || nextval('${section.seq}'), $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
         RETURNING *`,
        [input.type, customer.userId, customer.name, customer.phone, customer.email, customer.city, actor.userId, actor.kind,
          q.model.id, q.model.name, short(input.variant, 30), short(input.color, 30), q.model.category, input.imei, q.qa, q.condition, q.base,
          q.value, JSON.stringify(q.deductions), expected, description, JSON.stringify(images), exchange ? JSON.stringify(exchange) : null]
      )
      await addEvent(client, rows[0].id, 'SUBMITTED', input.type === 'EXCHANGE' ? 'Exchange Submitted' : 'Request Submitted', actor)
      if (input.type === 'EXCHANGE' && String(input.orderNumber ?? '').trim()) {
        // The customer already placed the order for the new phone — link it up front.
        const o = await findLinkableOrder(client, String(input.orderNumber).trim(), customer.userId)
        await client.query(`UPDATE sell_requests SET exchange_order_id=$2, exchange_linked_at=NOW(), exchange_linked_by=$3 WHERE id=$1`, [rows[0].id, o.id, actor.userId])
        await addEvent(client, rows[0].id, 'ORDER_LINKED', `Order ${o.order_number} linked`, actor, { orderId: o.id })
      }
      created = rows[0].id
      // Sell journey: estimate band, offer window, IMEI check and where the customer is (for vendor distance).
      const range = estimateRange(q.value, q.settings.estimate_spread_pct)
      const checked = actor.kind === 'CUSTOMER' ? await findPassingCheck(client, customer.userId, input.imei, input.imeiCheckId) : null
      const loc = input.location || {}
      const lat = loc.lat != null && Math.abs(Number(loc.lat)) <= 90 ? Number(loc.lat) : null
      const lng = loc.lng != null && Math.abs(Number(loc.lng)) <= 180 ? Number(loc.lng) : null
      await client.query(
        `UPDATE sell_requests SET estimate_min = $2, estimate_max = $3, offers_close_at = NOW() + ($4 || ' minutes')::interval,
                imei_verified_at = $5, pickup_lat = $6, pickup_lng = $7, pickup_pincode = $8 WHERE id = $1`,
        [rows[0].id, range.min, range.max, String(q.settings.offer_window_minutes), checked ? new Date() : null, lat, lng, /^\d{6}$/.test(String(loc.pincode ?? '')) ? String(loc.pincode) : null])
      await ensureQc(client, rows[0].id, actor)
      if (Array.isArray(input.mediaIds) && input.mediaIds.length) await claimMedia(client, rows[0], actor, input.mediaIds, 'CUSTOMER_SUBMISSION')
      const full = { ...rows[0], total_requests: 1 }
      return full
    }).then(async (full) => getManage({ kind: 'ADMIN', scopeKind: full.kind }, full.id))
    notifySellEvent('SUBMITTED', created)
    return out
  } catch (err) {
    if (err.code === '23505' && String(err.constraint).includes('active_imei')) {
      throw new SellError('IMEI_ACTIVE', 'A live request already exists for this IMEI', 409)
    }
    if (err.code === '23505' && String(err.constraint).includes('exchange_order')) {
      throw new SellError('ORDER_ALREADY_LINKED', 'That order is already linked to another trade-in', 409)
    }
    throw err
  }
}

// ── Customer reads ──────────────────────────────────────────────────────

export async function mine(userId, kind, { page = 1, limit = 20 } = {}) {
  const lim = Math.min(50, Math.max(1, Number(limit) || 20))
  const off = (Math.max(1, Number(page)) - 1) * lim
  const { rows } = await query(`${SELECT_REQ} WHERE r.user_id = $1 AND r.kind = $4 ORDER BY r.created_at DESC LIMIT $2 OFFSET $3`, [userId, lim, off, kind])
  const { rows: c } = await query('SELECT COUNT(*)::int AS n FROM sell_requests WHERE user_id = $1 AND kind = $2', [userId, kind])
  const items = rows.map((r) => serialize(r, { assignedVendorName: null }))
  if (kind === 'SELL' && items.length) {
    // What the sell-your-phone list needs per row: the phone's catalogue photo, how many buyers offered, the best offer, unread chat.
    const ids = items.map((i) => i.id)
    const { rows: x } = await query(
      `SELECT r.id, COALESCE(NULLIF(m.image_url, ''), pp.thumbnail_url) AS image_url,
              (SELECT COUNT(*)::int FROM sell_request_offers o WHERE o.request_id = r.id AND o.status IN ('OPEN','ACCEPTED')) AS offer_count,
              (SELECT MAX(o.amount) FROM sell_request_offers o WHERE o.request_id = r.id AND o.status IN ('OPEN','ACCEPTED')) AS best_offer,
              (r.offers_close_at IS NULL OR r.offers_close_at > NOW()) AS offers_open,
              (SELECT COUNT(*)::int FROM sell_request_messages g WHERE g.request_id = r.id AND g.sender_role = 'VENDOR' AND g.customer_read_at IS NULL) AS unread
         FROM sell_requests r LEFT JOIN sell_device_models m ON m.id = r.model_id
         -- No catalogue photo for the model yet: borrow the thumbnail of the shop's matching product so the list is never blank.
         LEFT JOIN LATERAL (SELECT p.thumbnail_url FROM products p
                             WHERE p.is_active AND p.deleted_at IS NULL AND p.thumbnail_url IS NOT NULL AND p.thumbnail_url <> ''
                               AND p.name ILIKE '%' || r.model_name || '%' ORDER BY p.total_sold DESC, p.created_at LIMIT 1) pp ON TRUE
        WHERE r.id = ANY($1::uuid[])`, [ids])
    const by = new Map(x.map((e) => [e.id, e]))
    for (const it of items) {
      const e = by.get(it.id)
      it.imageUrl = e?.image_url || null
      it.offerCount = e?.offer_count ?? 0
      it.bestOffer = num(e?.best_offer)
      it.unreadMessages = e?.unread ?? 0
      it.offersOpen = e?.offers_open ?? true
      it.askingPrice = it.expectedPrice
    }
  }
  return { success: true, data: { items, total: c[0].n } }
}

export async function getMine(userId, id, kind) {
  const { rows } = await query(`${SELECT_REQ} WHERE r.id = $1 AND r.user_id = $2 AND r.kind = $3`, [id, userId, kind])
  if (!rows[0]) throw new SellError('NOT_FOUND', 'Sell request not found', 404)
  const events = await loadEvents(id)
  // Customers see the best open offer amount only — not which vendor made it.
  const { rows: best } = await query(
    `SELECT MAX(amount) AS best FROM sell_request_offers WHERE request_id = $1 AND status IN ('OPEN','ACCEPTED')`, [id]
  )
  const out = serialize(rows[0], { events })
  if (rows[0].kind === 'SELL') {
    out.awaitingVendor = await awaitingVendor(id, rows[0].assigned_vendor_id)
    out.chatOpen = !(await sectionOn('SELL')) || Boolean(rows[0].assigned_vendor_id && !out.awaitingVendor)
  }
  out.media = await listMedia(id)
  out.qc = await getQc(id, { forCustomer: true })
  out.bestOffer = num(best[0].best)
  delete out.adminNote
  if (kind === 'SELL') out.journey = await (await import('./sell-journey.service.js')).getJourney(userId, id)
  return out
}

// ── State transitions ───────────────────────────────────────────────────

export async function lock(client, id, actor) {
  const { rows } = await client.query('SELECT * FROM sell_requests WHERE id = $1 FOR UPDATE', [id])
  // A request from the other section is invisible here, exactly as if it did not exist.
  if (!rows[0] || rows[0].kind !== scopeKindOf(actor)) {
    throw new SellError('NOT_FOUND', `${scopeKindOf(actor) === 'EXCHANGE' ? 'Exchange' : 'Sell'} request not found`, 404)
  }
  return rows[0]
}

const need = (r, allowed, msg) => {
  if (!allowed.includes(r.status)) throw new SellError('INVALID_STATE', msg || `Request is ${r.status.toLowerCase().replace('_', ' ')}`, 409)
}

const noteOf = (v, { required = false, name = 'A note' } = {}) => {
  const s = String(v ?? '').trim().slice(0, 500)
  if (required && !s) throw new SellError('VALIDATION', `${name} is required`, 422)
  return s
}

export const approve = (actor, id) => tx(async (client) => {
  const r = await lock(client, id, actor)
  need(r, OPEN, 'Only pending or in-progress requests can be approved')
  if (!r.assigned_vendor_id) throw new SellError('NO_VENDOR', 'Assign a vendor offer before approving', 409)
  await assertQcAllowsApproval(client, id)
  await client.query(`UPDATE sell_requests SET status='APPROVED', decided_by=$2, decided_at=NOW(), updated_at=NOW() WHERE id=$1`, [id, actor.userId])
  await addEvent(client, id, 'APPROVED', 'Approved', actor)
}).then(() => { notifySellEvent('APPROVED', id); return getManage(actor, id) })

export const reject = (actor, id, reason) => tx(async (client) => {
  const note = noteOf(reason, { required: true, name: 'A reason' })
  const r = await lock(client, id, actor)
  need(r, OPEN, 'Only pending or in-progress requests can be rejected')
  await client.query(`UPDATE sell_requests SET status='REJECTED', admin_note=$2, decided_by=$3, decided_at=NOW(), updated_at=NOW() WHERE id=$1`, [id, note, actor.userId])
  await client.query(`UPDATE sell_request_offers SET status='DECLINED', updated_at=NOW() WHERE request_id=$1 AND status='OPEN'`, [id])
  await addEvent(client, id, 'REJECTED', 'Rejected', actor, { reason: note })
  return note
}).then(async (note) => { await (await import('./sell-journey.service.js')).onClosed(id).catch(() => {}); notifySellEvent('REJECTED', id, { reason: note }); return getManage(actor, id) })

export const requestInfo = (actor, id, message) => tx(async (client) => {
  const note = noteOf(message, { required: true, name: 'A message' })
  const r = await lock(client, id, actor)
  need(r, OPEN, 'Details can only be requested on open requests')
  await client.query(`UPDATE sell_requests SET admin_note=$2, updated_at=NOW() WHERE id=$1`, [id, note])
  await addEvent(client, id, 'INFO_REQUESTED', 'More details requested from customer', actor, { message: note })
  return note
}).then((note) => { notifySellEvent('INFO_REQUESTED', id, { message: note }); return getManage(actor, id) })

export const complete = (actor, id) => tx(async (client) => {
  const r = await lock(client, id, actor)
  need(r, ['APPROVED'], 'Only approved requests can be completed')
  if (r.type === 'EXCHANGE' && !r.exchange_order_id) {
    throw new SellError('EXCHANGE_ORDER_REQUIRED', 'Link the order for the new product before completing an exchange', 409)
  }
  await assertQcAllowsCompletion(client, id)
  await client.query(`UPDATE sell_requests SET status='COMPLETED', updated_at=NOW() WHERE id=$1`, [id])
  await addEvent(client, id, 'COMPLETED', 'Completed', actor)
}).then(async () => { await reconcileDeal(id); notifySellEvent('COMPLETED', id); return getManage(actor, id) })

/** Find the order for the new product and check it can settle this customer's trade-in. */
async function findLinkableOrder(client, key, userId) {
  if (!userId) throw new SellError('NO_CUSTOMER_ACCOUNT', 'This customer has no app account, so an order cannot be linked', 409)
  const { rows } = await client.query(
    `SELECT id, customer_id AS user_id, status::text AS status, order_number FROM orders WHERE order_number = $1 OR id::text = $1 LIMIT 1`, [key]
  )
  const o = rows[0]
  if (!o) throw new SellError('ORDER_NOT_FOUND', 'Order not found', 404)
  if (o.user_id !== userId) throw new SellError('ORDER_MISMATCH', 'That order belongs to a different customer', 409)
  if (o.status === 'CANCELLED') throw new SellError('ORDER_CANCELLED', 'That order is cancelled', 409)
  return o
}

/**
 * Link the order for the new product to an EXCHANGE request (by order number or id).
 * The order must belong to the same customer and not be cancelled; one order settles one trade-in.
 */
export const linkOrder = (actor, id, ref) => tx(async (client) => {
  const key = String(ref ?? '').trim()
  if (!key) throw new SellError('VALIDATION', 'Order number is required', 422)
  const r = await lock(client, id, actor)
  if (r.type !== 'EXCHANGE') throw new SellError('INVALID_STATE', 'Only exchange requests can be linked to an order', 409)
  need(r, [...OPEN, 'APPROVED'], 'Only open or approved exchanges can be linked to an order')
  if (r.exchange_order_id) throw new SellError('ORDER_ALREADY_LINKED', 'This exchange already has an order linked', 409)
  const o = await findLinkableOrder(client, key, r.user_id)
  try {
    await client.query(`UPDATE sell_requests SET exchange_order_id=$2, exchange_linked_at=NOW(), exchange_linked_by=$3, updated_at=NOW() WHERE id=$1`, [id, o.id, actor.userId])
  } catch (err) {
    if (err.code === '23505') throw new SellError('ORDER_ALREADY_LINKED', 'That order is already linked to another trade-in', 409)
    throw err
  }
  await addEvent(client, id, 'ORDER_LINKED', `Order ${o.order_number} linked`, actor, { orderId: o.id })
}).then(() => { notifySellEvent('ORDER_LINKED', id); return getManage(actor, id) })

/** Admin cancels any open/approved request; a customer may cancel their own until it is approved. */
export const cancel = (actor, id, reason) => tx(async (client) => {
  const r = await lock(client, id, actor)
  if (actor.kind === 'CUSTOMER') {
    if (r.user_id !== actor.userId) throw new SellError('NOT_FOUND', 'Sell request not found', 404)
    need(r, OPEN, 'This request can no longer be cancelled')
  } else {
    need(r, [...OPEN, 'APPROVED'], 'Completed, rejected or cancelled requests cannot be cancelled')
  }
  await client.query(`UPDATE sell_requests SET status='CANCELLED', admin_note=COALESCE($2, admin_note), updated_at=NOW() WHERE id=$1`, [id, noteOf(reason) || null])
  await client.query(`UPDATE sell_request_offers SET status='DECLINED', updated_at=NOW() WHERE request_id=$1 AND status IN ('OPEN','ACCEPTED')`, [id])
  await addEvent(client, id, 'CANCELLED', actor.kind === 'CUSTOMER' ? 'Cancelled by customer' : 'Cancelled', actor)
}).then(async () => { (await import('./sell-journey.service.js')).onClosed(id).catch(() => {}); notifySellEvent('CANCELLED', id, { skipCustomer: actor.kind === 'CUSTOMER' }) }).then(() => (actor.kind === 'CUSTOMER' ? getMine(actor.userId, id, scopeKindOf(actor)) : getManage(actor, id)))

export const assignVendor = (actor, id, vendorId) => tx(async (client) => {
  const r = await lock(client, id, actor)
  need(r, OPEN, 'A vendor can only be assigned to open requests')
  const { rows } = await client.query(
    `SELECT o.*, v.name FROM sell_request_offers o JOIN vendors v ON v.id = o.vendor_id
      WHERE o.request_id = $1 AND o.vendor_id = $2 AND o.status = 'OPEN' FOR UPDATE OF o`, [id, vendorId]
  )
  if (!rows[0]) throw new SellError('OFFER_NOT_FOUND', 'That vendor has no open offer on this request', 404)
  const declined = await client.query(`SELECT vendor_id FROM sell_request_offers WHERE request_id = $1 AND vendor_id <> $2 AND status = 'OPEN'`, [id, vendorId])
  await client.query(`UPDATE sell_request_offers SET status = CASE WHEN vendor_id = $2 THEN 'ACCEPTED' ELSE 'DECLINED' END, updated_at = NOW()
                       WHERE request_id = $1 AND status IN ('OPEN','ACCEPTED')`, [id, vendorId])
  await client.query(`UPDATE sell_requests SET assigned_vendor_id=$2, final_price=$3, status='IN_PROGRESS', updated_at=NOW() WHERE id=$1`, [id, vendorId, rows[0].amount])
  if (r.kind === 'SELL') await createCharge(client, { section: 'SELL', dealId: id, vendorId, code: r.code, title: `${r.model_name} ${r.variant}`, amount: rows[0].amount })
  await addEvent(client, id, 'VENDOR_ASSIGNED', `Vendor Assigned: ${rows[0].name}`, actor, { vendorId, amount: num(rows[0].amount) })
  return declined.rows.map((x) => x.vendor_id)
}).then((declinedVendorIds) => {
  notifySellEvent('VENDOR_ASSIGNED', id)
  if (declinedVendorIds.length) notifySellEvent('OFFER_DECLINED', id, { declinedVendorIds })
  return getManage(actor, id)
})

// ── Vendor offers ───────────────────────────────────────────────────────

export const placeOffer = (actor, id, input) => { let fresh = null; return tx(async (client) => {
  const amount = Number(input.amount)
  if (!Number.isFinite(amount) || amount < 0.01) throw new SellError('VALIDATION', 'Offer amount must be at least ₹0.01', 422)
  if (amount > 99_999_999.99) throw new SellError('VALIDATION', 'Offer amount exceeds the supported maximum', 422)
  const { rows: v } = await client.query(`SELECT 1 FROM vendors WHERE id = $1 AND is_active = TRUE AND status IN ('VERIFIED','ACTIVE') AND deleted_at IS NULL`, [actor.vendorId])
  if (!v[0]) throw new SellError('VENDOR_NOT_ACTIVE', 'Only verified, active vendors can place offers', 403)
  const r = await lock(client, id, actor)
  need(r, OPEN, 'This request is no longer open for offers')
  if (r.assigned_vendor_id) throw new SellError('ALREADY_ASSIGNED', 'A vendor has already been assigned', 409)
  if (r.offers_close_at && new Date(r.offers_close_at).getTime() < Date.now()) throw new SellError('OFFERS_CLOSED', 'The offer window for this request has closed', 409)
  // Outside the sell radius the request is not shown, so it cannot be offered on either (a vendor that already offered keeps its offer).
  const { rows: had } = await client.query('SELECT 1 FROM sell_request_offers WHERE request_id = $1 AND vendor_id = $2', [id, actor.vendorId])
  if (!had[0] && !(await vendorNearSellRequest(client, actor.vendorId, id))) throw new SellError('NOT_FOUND', 'Sell request not found', 404)
  const computed = await vendorDistanceKm(actor.vendorId, r.pickup_lat != null ? Number(r.pickup_lat) : null, r.pickup_lng != null ? Number(r.pickup_lng) : null)
  const distance = computed ?? (input.distanceKm == null ? null : Math.max(0, Math.min(999, Number(input.distanceKm) || 0)))
  const { rows: ex } = await client.query('SELECT id, status FROM sell_request_offers WHERE request_id=$1 AND vendor_id=$2 FOR UPDATE', [id, actor.vendorId])
  let offerId
  if (ex[0]) {
    offerId = ex[0].id
    await client.query(`UPDATE sell_request_offers SET amount=$2, note=$3, distance_km=COALESCE($4, distance_km), status='OPEN', updated_at=NOW() WHERE id=$1`, [ex[0].id, amount, noteOf(input.note) || null, distance])
    await addEvent(client, id, 'OFFER_UPDATED', 'Offer updated', actor, { vendorId: actor.vendorId, amount })
  } else {
    const { rows: [ins] } = await client.query(`INSERT INTO sell_request_offers (request_id, vendor_id, amount, note, distance_km) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [id, actor.vendorId, amount, noteOf(input.note) || null, distance])
    offerId = ins.id
    await addEvent(client, id, 'QUOTE_RECEIVED', 'Quote Received', actor, { vendorId: actor.vendorId, amount })
    fresh = amount
  }
  await offerHistory.recordOffer(client, { requestId: id, vendorId: actor.vendorId, offerId, amount, note: noteOf(input.note), actor })
}).then(() => { if (fresh != null) notifySellEvent('OFFER_RECEIVED', id, { amount: fresh, vendorId: actor.vendorId }); return getManage(actor, id) }) }

export const withdrawOffer = (actor, id) => tx(async (client) => {
  const r = await lock(client, id, actor)
  need(r, OPEN, 'This request is no longer open')
  if (r.assigned_vendor_id === actor.vendorId) throw new SellError('ALREADY_ASSIGNED', 'You are already assigned — ask an admin to cancel', 409)
  const { rowCount } = await client.query(`UPDATE sell_request_offers SET status='WITHDRAWN', updated_at=NOW() WHERE request_id=$1 AND vendor_id=$2 AND status='OPEN'`, [id, actor.vendorId])
  if (!rowCount) throw new SellError('OFFER_NOT_FOUND', 'You have no open offer on this request', 404)
  await offerHistory.withdrawOffer(client, id, actor.vendorId)
}).then(() => getManage(actor, id))
