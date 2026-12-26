import { assertImeisFree, createUnits, ensureUnits } from '../listing-units/units.service.js'
import { assertOwned, urlOrNull } from '../device-invoices/device-invoices.service.js'
import { deviceType } from '../order-labels/order-lines.js'
import { isValidImei } from '../qc/qc.engine.js'
import { productLive } from '../../utils/live-alerts.js'
import { query, getClient } from '../../config/database.js'
import { QcService } from '../qc/qc.service.js'
import { SubscriptionsService } from '../subscriptions/subscriptions.service.js'
import { VendorsRepository } from '../vendors/vendors.repository.js'
import { productsWithProgramme } from '../sell-requests/exchange-programs.service.js'

const vendorsRepo = new VendorsRepository()
const qc = new QcService()
const subscriptions = new SubscriptionsService()

const CONDITIONS = ['NEW', 'OPEN_BOX', 'REFURBISHED', 'USED_LIKE_NEW', 'USED_GOOD', 'USED_FAIR']
const USED = ['USED_LIKE_NEW', 'USED_GOOD', 'USED_FAIR']

/**
 * Is this listing sold to customers (B2C)? An explicit sellB2c always wins. When it is omitted, a wholesale listing
 * (sellB2b: true) is B2B-only — B2C is something the vendor opts in to, never added on their behalf. A request
 * with neither flag stays a plain retail listing.
 */
export const wantsB2c = (x) => (x.sellB2c !== undefined && x.sellB2c !== null ? x.sellB2c !== false : x.sellB2b !== true)
/** Seller-written highlights: up to 6 short lines, stored as {0:'…',1:'…'} like the rest of the catalogue. */
function cleanHighlights(v) {
  if (!Array.isArray(v)) return null
  const lines = v.map((x) => String(x || '').trim().slice(0, 120)).filter(Boolean).slice(0, 6)
  return lines.length ? { ...lines } : null
}
/**
 * What kind of device is this listing? 'IMEI' (phones, tablets: an IMEI per device), 'DEVICE' (laptops …: no IMEI at
 * listing time) or 'ACCESSORY' (never needs an invoice, IMEI or QC). The vendor app's `specifications.product_type`
 * decides; without it the title / category classifier used at packing time does.
 */
const PHONE_TYPE = /(^|[-_\s])(mobiles?|smart-?phones?|phones?|tablets?)($|[-_\s])/
const NOT_PHONE_TYPE = /part|accessor|charger|case|cover|speaker|watch|head|ear|power|storage/
const ACCESSORY_TYPE = /part|accessor|charger|case|cover|power|storage/
const DEVICE_TYPE = /speaker|watch|head|ear/
export const isPhoneTypeKey = (t) => PHONE_TYPE.test(t) && !NOT_PHONE_TYPE.test(t)

export function deviceKind(input, categoryName = '') {
  const t = String(input.specifications?.product_type || '').toLowerCase()
  if (t === 'accessories' || t === 'accessory') return 'ACCESSORY'
  if (t === 'mobile' || t === 'tablet') return 'IMEI'
  if (t === 'laptop') return 'DEVICE'
  // A category-based type from the vendor app ("mobiles-tablets", "smartphones"…) is a phone/tablet too; "mobile-parts" etc. are not.
  if (isPhoneTypeKey(t)) return 'IMEI'
  // Other category-based types: parts, chargers, cases, power banks… are accessories; watches / audio are devices without an IMEI.
  if (ACCESSORY_TYPE.test(t)) return 'ACCESSORY'
  if (DEVICE_TYPE.test(t)) return 'DEVICE'
  const c = deviceType(String(input.name || ''), categoryName)
  return c === 'ACCESSORY' ? 'ACCESSORY' : c === 'PHONE' ? 'IMEI' : 'DEVICE'
}
const err = (statusCode, message, code = 'LISTING_ERROR') => Object.assign(new Error(message), { statusCode, code })
const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '').slice(0, 80)

const BASE = `
  FROM shop_products sp
  JOIN products p ON p.id = sp.product_id
  JOIN shops s ON s.id = sp.shop_id
  LEFT JOIN vendors v ON v.id = p.owner_vendor_id
  LEFT JOIN categories c ON c.id = p.category_id
 WHERE sp.deleted_at IS NULL AND p.deleted_at IS NULL`

const CARD = `
  SELECT sp.id, sp.product_id, p.name, p.brand, p.condition, p.owner_type, p.owner_vendor_id AS vendor_id,
         COALESCE(v.name, 'Dealkr') AS owner_name, c.name AS category_name, p.category_id,
         p.thumbnail_url, COALESCE(jsonb_array_length(p.images), 0) AS image_count,
         COALESCE(sp.sale_price, sp.price) AS price, sp.mrp, sp.stock_quantity AS stock,
         sp.approval_status, sp.listing_status, sp.rejection_reason, sp.sold_count, sp.created_at, p.sku,
         sp.qc_status, sp.qc_score, sp.merch_section, sp.sell_b2c, sp.sell_b2b, sp.wholesale_price, sp.min_order_qty, sp.b2b_discount_pct,
         p.exchange_enabled, c.exchange_enabled AS category_exchange_enabled`

function toCard(r) {
  return {
    ...r,
    price: Number(r.price), mrp: r.mrp != null ? Number(r.mrp) : null, image_count: Number(r.image_count),
    stock: Number(r.stock), sold_count: Number(r.sold_count || 0),
    wholesale_price: r.wholesale_price != null ? Number(r.wholesale_price) : null, min_order_qty: Number(r.min_order_qty || 1),
    b2b_discount_pct: r.b2b_discount_pct != null ? Number(r.b2b_discount_pct) : null,
  }
}

export const listingsService = {
  CONDITIONS,

  async list(scope, q = {}) {
    const { owner, vendorId, condition, categoryId, approval, qc: qcFilter, section, channel, stock, status, exchange, search, sort = 'newest', page = 1, limit = 25 } = q
    const where = ['sp.demand_requirement_id IS NULL']; const params = [] // demand-only listings (devices added inside a bulk-demand offer) are not catalogue items
    const p = (v) => { params.push(v); return `$${params.length}` }
    if (scope.vendorId) where.push(`p.owner_vendor_id = ${p(scope.vendorId)}`)
    else {
      if (owner) where.push(`p.owner_type = ${p(owner)}`)
      if (vendorId) where.push(`p.owner_vendor_id = ${p(vendorId)}`)
    }
    if (condition) where.push(condition === 'USED' ? `p.condition = ANY(${p(USED)})` : `p.condition = ${p(condition)}`)
    if (categoryId) where.push(`p.category_id = ${p(categoryId)}`)
    if (approval) where.push(`sp.approval_status = ${p(approval)}`)
    if (qcFilter) where.push(`sp.qc_status = ${p(qcFilter)}`)
    if (section) where.push(section === 'NONE' ? 'sp.merch_section IS NULL' : `sp.merch_section = ${p(section)}`)
    if (channel === 'B2C') where.push('sp.sell_b2c = TRUE')
    if (channel === 'B2B') where.push('sp.sell_b2b = TRUE')
    if (exchange === 'on') where.push('p.exchange_enabled = TRUE AND c.exchange_enabled = TRUE')
    if (exchange === 'off') where.push('NOT (p.exchange_enabled = TRUE AND COALESCE(c.exchange_enabled, FALSE) = TRUE)')
    if (status) where.push(`sp.listing_status = ${p(status)}`)
    if (stock === 'out') where.push('sp.stock_quantity = 0')
    if (stock === 'in') where.push('sp.stock_quantity > 0')
    if (stock === 'low') where.push('sp.stock_quantity > 0 AND sp.stock_quantity <= sp.low_stock_threshold')
    if (search) { const s = p(`%${search}%`); where.push(`(p.name ILIKE ${s} OR p.brand ILIKE ${s} OR p.sku ILIKE ${s} OR v.name ILIKE ${s})`) }
    const w = where.length ? ` AND ${where.join(' AND ')}` : ''
    const order = { newest: 'sp.created_at DESC', price_asc: 'COALESCE(sp.sale_price, sp.price) ASC', price_desc: 'COALESCE(sp.sale_price, sp.price) DESC',
      stock: 'sp.stock_quantity ASC', name: 'p.name ASC' }[sort] || 'sp.created_at DESC'
    const lim = Math.min(100, Number(limit) || 25)
    const off = (Math.max(1, Number(page)) - 1) * lim
    const cnt = await query(`SELECT COUNT(*)::int n ${BASE}${w}`, params)
    const { rows } = await query(`${CARD} ${BASE}${w} ORDER BY (sp.approval_status = 'PENDING') DESC, ${order} LIMIT ${lim} OFFSET ${off}`, params)
    const covered = await productsWithProgramme(rows.map((r) => r.product_id))
    return { data: rows.map((r) => ({ ...toCard(r), exchange_has_programme: covered.has(r.product_id) })), pagination: { page: Number(page), limit: lim, total: cnt.rows[0].n } }
  },

  async stats(scope) {
    const vid = scope.vendorId
    const { rows } = await query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE p.owner_type = 'ADMIN')::int AS admin,
              COUNT(*) FILTER (WHERE p.owner_type = 'VENDOR')::int AS vendor,
              COUNT(*) FILTER (WHERE sp.approval_status = 'PENDING')::int AS pending,
              COUNT(*) FILTER (WHERE sp.approval_status = 'REJECTED')::int AS rejected,
              COUNT(*) FILTER (WHERE p.condition = ANY($1))::int AS used,
              COUNT(*) FILTER (WHERE sp.stock_quantity = 0)::int AS out_of_stock,
              COUNT(*) FILTER (WHERE sp.sell_b2b)::int AS b2b_listings,
              COUNT(DISTINCT p.owner_vendor_id) FILTER (WHERE sp.sell_b2b)::int AS b2b_vendors,
              COALESCE(SUM(sp.stock_quantity) FILTER (WHERE sp.sell_b2b), 0)::int AS b2b_units,
              COUNT(*) FILTER (WHERE sp.sell_b2b AND sp.b2b_discount_pct > 0)::int AS b2b_deals
         ${BASE} AND sp.demand_requirement_id IS NULL${vid ? ' AND p.owner_vendor_id = $2' : ''}`, vid ? [USED, vid] : [USED])
    return rows[0]
  },

  async vendorsFilter() {
    const { rows } = await query(
      `SELECT v.id, v.name, COUNT(*)::int AS listings FROM products p JOIN vendors v ON v.id = p.owner_vendor_id
        JOIN shop_products sp ON sp.product_id = p.id AND sp.deleted_at IS NULL
        WHERE p.deleted_at IS NULL GROUP BY v.id, v.name ORDER BY v.name`)
    return rows
  },

  async detail(id, scope) {
    const { rows } = await query(
      `SELECT sp.id, sp.shop_id, sp.product_id, sp.approval_status, sp.listing_status, sp.rejection_reason, sp.approved_at,
              sp.price AS selling_price, sp.mrp, sp.stock_quantity, sp.handling_time_days, sp.cod_eligible,
              sp.partial_payment_enabled, sp.partial_type, sp.partial_value, sp.partial_admin_locked,
              sp.nationwide_shipping_enabled, sp.local_delivery_enabled, sp.weight_grams, sp.seller_sku, sp.sold_count, sp.created_at,
              p.name, p.brand, p.description, p.category_id, c.name AS category_name, p.exchange_enabled, c.exchange_enabled AS category_exchange_enabled, p.images, p.thumbnail_url, p.condition, p.condition_notes,
              p.usage_duration, p.warranty_info, p.accessories_included, p.battery_health, p.serial_number, p.imei, p.has_invoice, p.hsn_code,
              sp.qc_status, sp.qc_mode, sp.qc_score, sp.qc_notes, sp.qc_checked_at, sp.invoice_id,
              sp.sell_b2c, sp.sell_b2b, sp.wholesale_price, sp.min_order_qty, sp.b2b_discount_pct, sp.b2b_notes, sp.vendor_qc, p.video_url, p.highlights,
              p.gst_rate, p.specifications, p.return_policy_days, p.owner_type, p.owner_vendor_id AS vendor_id, COALESCE(v.name,'Dealkr') AS owner_name
         ${BASE} AND sp.id = $1 ${scope.vendorId ? 'AND p.owner_vendor_id = $2' : ''}`, scope.vendorId ? [id, scope.vendorId] : [id])
    if (!rows[0]) throw err(404, 'Listing not found', 'NOT_FOUND')
    const r = rows[0]
    const exchange_has_programme = (await productsWithProgramme([r.product_id])).has(r.product_id)
    return { ...r, exchange_has_programme, selling_price: Number(r.selling_price), mrp: r.mrp != null ? Number(r.mrp) : null,
      wholesale_price: r.wholesale_price != null ? Number(r.wholesale_price) : null, min_order_qty: Number(r.min_order_qty || 1),
      b2b_discount_pct: r.b2b_discount_pct != null ? Number(r.b2b_discount_pct) : null,
      invoice_url: urlOrNull(r.invoice_id),
      images: r.images || [], specifications: r.specifications || {} }
  },

  /** Channel rules, checked against the merged (stored + incoming) listing so partial edits can't break them. */
  checkChannels(m, e) {
    const b2c = wantsB2c(m)
    const b2b = m.sellB2b === true
    if (!b2c && !b2b) { e.push('Choose at least one sales channel (B2B or B2C)'); return }
    if (b2c && !(Number(m.price) > 0)) e.push('Selling price is required')
    if (b2b) {
      if (!(Number(m.wholesalePrice) > 0)) e.push('Wholesale price is required for B2B')
      const moq = Number(m.moq ?? 1)
      if (!Number.isInteger(moq) || moq < 1) e.push('Minimum order quantity must be at least 1')
      else if (Number(m.stock) > 0 && moq > Number(m.stock)) e.push('Minimum order quantity cannot exceed the stock')
      if (b2c && Number(m.wholesalePrice) > Number(m.price)) e.push('Wholesale price cannot be higher than the B2C selling price')
      if (m.mrp != null && Number(m.wholesalePrice) > Number(m.mrp)) e.push('Wholesale price cannot be higher than the MRP')
    }
  },

  validate(input, { partial = false, kind = null, vendor = false } = {}) {
    const e = []
    const b2c = wantsB2c(input)
    const need = (k, label) => { if (!partial && (input[k] === undefined || input[k] === null || input[k] === '')) e.push(`${label} is required`) }
    need('name', 'Title'); need('categoryId', 'Category'); need('condition', 'Condition'); need('stock', 'Quantity')
    if (input.condition !== undefined && !CONDITIONS.includes(input.condition)) e.push('Invalid condition')
    if (input.images !== undefined && (!Array.isArray(input.images) || input.images.length < 3)) e.push('At least 3 photos are required')
    if (!partial && !input.images) e.push('At least 3 photos are required')
    if (input.images && input.images.length > 8) e.push('A maximum of 8 photos is allowed')
    if (input.price !== undefined && input.price !== null && !(Number(input.price) > 0)) e.push('Price must be greater than 0')
    if (input.mrp !== undefined && input.mrp !== null && input.price != null && Number(input.mrp) < Number(input.price)) e.push('MRP cannot be lower than the selling price')
    const cond = input.condition
    if (cond && USED.includes(cond) && !partial && !String(input.conditionNotes || '').trim()) e.push('Describe the condition (scratches, usage) for used items')
    // Every unit of a used / refurbished / open-box listing carries its own QC report (Device 1 … Device N):
    // the visual checklist (unitChecklists) for phones, or the simple per-device QC (unitQc) for the rest.
    const stock = Number(input.stock)
    const n = `${input.stock} unit${stock === 1 ? '' : 's'}`
    if (cond && cond !== 'NEW' && !partial) {
      const lists = input.unitChecklists
      if (kind === 'IMEI' && vendor) {
        if (!Array.isArray(lists) || lists.length !== stock) e.push(`Run the visual QC for every device — ${n} need a checklist each`)
        const ims = input.unitImeis
        if (!Array.isArray(ims) || ims.length !== stock || ims.some((x) => !isValidImei(x))) e.push(`Enter a valid 15-digit IMEI for every device — ${n}`)
      } else if (Array.isArray(lists) && lists.length) {
        if (lists.length !== stock) e.push(`Run the visual QC for every device — ${n} need a checklist each`)
      } else {
        const q = input.unitQc
        if (!Array.isArray(q) || q.length !== stock) e.push(`Complete the QC for every device — ${n} need a QC report each`)
      }
    }
    if (Array.isArray(input.unitImeis) && input.unitImeis.some((x) => x && !isValidImei(x))) e.push('One of the IMEI numbers is not valid')
    if (!partial) this.checkChannels(input, e)
    else if (input.sellB2c === false && input.sellB2b === false) e.push('Choose at least one sales channel (B2B or B2C)')
    if (e.length) throw err(400, e.join('. '), 'VALIDATION_ERROR')
  },

  async create(input, scope) {
    const catName = input.categoryId ? (await query('SELECT name FROM categories WHERE id = $1', [input.categoryId]))?.rows?.[0]?.name || '' : ''
    const kind = deviceKind(input, catName)
    this.validate(input, { kind, vendor: !!scope.vendorId })
    const b2c = wantsB2c(input)
    const b2b = input.sellB2b === true
    // A B2B-only listing is stored with its wholesale price as the base price.
    const price = b2c ? Number(input.price) : Number(input.wholesalePrice)
    const mrp = input.mrp ?? price
    const singleUnit = false
    const client = await getClient()
    try {
      await client.query('BEGIN')
      let shopId; let ownerType; let vendorId = null; let approval = 'PENDING'
      if (scope.vendorId) {
        await subscriptions.assertCanList(scope.vendorId) // plan listing limit
        ownerType = 'VENDOR'; vendorId = scope.vendorId
        const findShop = () => client.query(`SELECT s.id FROM shops s JOIN vendors v ON v.id = s.vendor_id WHERE s.vendor_id = $1 AND s.is_active = true AND s.deleted_at IS NULL ORDER BY s.created_at LIMIT 1`, [vendorId])
        let s = await findShop()
        if (!s.rows[0]) {
          // An approved vendor whose shop was never created/activated (older approval paths) must not be told to redo KYC.
          const st = (await client.query(`SELECT status FROM vendors WHERE id = $1 AND deleted_at IS NULL`, [vendorId])).rows[0]?.status
          if (['VERIFIED', 'ACTIVE'].includes(st)) {
            const made = await vendorsRepo.ensureShop(vendorId, client)
            if (!made.ok) throw err(409, `${made.message} Complete your business profile (address and map location), then try again.`, 'SHOP_PROFILE_INCOMPLETE')
            s = await findShop()
          }
        }
        if (!s.rows[0]) throw err(409, 'Your store is not active yet — complete KYC first', 'NO_ACTIVE_SHOP')
        shopId = s.rows[0].id
      } else if (input.ownerVendorId) {
        // Admin listing on behalf of a vendor — goes live immediately, owned by that vendor
        ownerType = 'VENDOR'; vendorId = input.ownerVendorId; approval = 'APPROVED'
        const s = await client.query(`SELECT id FROM shops WHERE vendor_id = $1 AND deleted_at IS NULL ORDER BY is_active DESC, created_at LIMIT 1`, [vendorId])
        if (!s.rows[0]) throw err(409, 'That vendor has no store yet', 'NO_ACTIVE_SHOP')
        shopId = s.rows[0].id
      } else {
        ownerType = 'ADMIN'; approval = 'APPROVED'
        shopId = (await client.query(`SELECT id FROM shops WHERE is_platform = true LIMIT 1`)).rows[0].id
      }
      const pid = (await client.query(
        `INSERT INTO products (name, slug, description, price, sale_price, category_id, stock_quantity, unit, thumbnail_url, images, is_active, sku, brand,
           hsn_code, gst_rate, specifications, return_policy_days, owner_type, owner_vendor_id, condition, condition_notes, usage_duration, warranty_info,
           accessories_included, battery_health, serial_number, has_invoice, max_order_qty, imei)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'pc',$8,$9,true,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27) RETURNING id`,
        [input.name.trim(), `${slugify(input.name)}-${Math.random().toString(36).slice(2, 7)}`, input.description || null, mrp, price,
          input.categoryId, input.stock, input.images[0], JSON.stringify(input.images), input.sku || null, input.brand || null,
          input.hsnCode || null, input.gstRate ?? null, JSON.stringify(input.specifications || {}), input.returnPolicyDays ?? 7, ownerType, vendorId,
          input.condition, input.conditionNotes || null, input.usageDuration || null, input.warrantyInfo || null, input.accessoriesIncluded || null,
          input.batteryHealth ?? null, input.serialNumber || null, Boolean(input.hasInvoice), singleUnit ? 1 : 10,
          input.imei ? String(input.imei).replace(/[\s-]/g, '') : null])).rows[0].id
      if (input.exchangeEnabled !== undefined) {
        const category = await client.query('SELECT exchange_enabled FROM categories WHERE id = $1 AND deleted_at IS NULL FOR SHARE', [input.categoryId])
        if (!category.rows[0]?.exchange_enabled) throw err(422, 'Exchange is not allowed for this category', 'EXCHANGE_NOT_ALLOWED')
        await client.query('UPDATE products SET exchange_enabled = $2 WHERE id = $1', [pid, input.exchangeEnabled])
      }
      if (input.videoUrl) await client.query(`UPDATE products SET video_url = $2 WHERE id = $1`, [pid, input.videoUrl])
      const hl = cleanHighlights(input.highlights)
      if (hl) await client.query(`UPDATE products SET highlights = $2::jsonb WHERE id = $1`, [pid, JSON.stringify(hl)])
      const spId = (await client.query(
        `INSERT INTO shop_products (shop_id, product_id, price, sale_price, mrp, stock_quantity, low_stock_threshold, max_order_qty, is_available, approval_status,
           approved_at, approved_by, seller_sku, min_order_qty, handling_time_days, weight_grams, cod_eligible, nationwide_shipping_enabled, local_delivery_enabled, listing_status,
           sell_b2c, sell_b2b, wholesale_price, b2b_discount_pct, b2b_notes, vendor_qc, partial_payment_enabled, partial_type, partial_value)
         VALUES ($1,$2,$3,$3,$4,$5,2,$6,$7,$8,$9,$10,$11,$18,$12,$13,$14,$15,$16,$17,$19,$20,$21,$22,$23,$24,$25,$26,$27) RETURNING id`,
        [shopId, pid, price, mrp, input.stock, singleUnit ? 1 : 10, Number(input.stock) > 0, approval,
          approval === 'APPROVED' ? new Date() : null, approval === 'APPROVED' ? scope.actorId : null, input.sku || null, input.handlingTimeDays ?? 2,
          input.weightGrams ?? null, input.codEligible ?? true, input.nationwide ?? true, input.localDelivery ?? true,
          Number(input.stock) > 0 ? 'ACTIVE' : 'OUT_OF_STOCK',
          b2b ? Number(input.moq ?? 1) : 1, b2c, b2b, b2b ? Number(input.wholesalePrice) : null, b2b ? (input.b2bDiscountPct ?? null) : null,
          b2b ? (input.b2bNotes || null) : null, input.vendorQc ? JSON.stringify(input.vendorQc) : null,
          !!input.partialPaymentEnabled, input.partialType || 'PERCENT', Number(input.partialValue || 0)])).rows[0].id
      // Purchase invoices must be this vendor's own (an admin only needs them to exist).
      const invoiceIds = [input.invoiceId, ...(input.unitInvoiceIds || [])].filter(Boolean)
      if (invoiceIds.length) await assertOwned(scope.vendorId || null, invoiceIds, client)
      if (input.invoiceId) await client.query('UPDATE shop_products SET invoice_id = $2 WHERE id = $1', [spId, input.invoiceId])
      if (invoiceIds.length) await client.query('UPDATE products SET has_invoice = TRUE WHERE id = $1', [pid])
      if (input.condition !== 'NEW') {
        const lists = input.unitChecklists || []
        await createUnits(client, spId, input.unitQc, { imeis: input.unitImeis || [], actorId: scope.actorId, checklists: lists, invoiceIds: input.unitInvoiceIds || [] })
        if (input.batteryHealth == null && lists[0]?.batteryHealth) await client.query('UPDATE products SET battery_health = $2 WHERE id = $1', [pid, Number(lists[0].batteryHealth)])
      }
      await client.query('COMMIT')
      await qc.autoIfEnabled(spId)
      return this.detail(spId, { vendorId: null })
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally { client.release() }
  },

  async update(id, input, scope) {
    this.validate(input, { partial: true })
    const cur = await this.detail(id, scope)
    const contentKeys = ['name', 'description', 'images', 'condition', 'conditionNotes', 'usageDuration', 'warrantyInfo', 'accessoriesIncluded', 'batteryHealth', 'categoryId', 'brand', 'serialNumber', 'imei', 'highlights', 'specifications']
    const contentChanged = contentKeys.some((k) => input[k] !== undefined)
    const cond = input.condition ?? cur.condition
    // New and not-new stock are checked differently (IMEI and visual QC per device), so an edit cannot cross that line.
    if (scope.vendorId && (cond === 'NEW') !== (cur.condition === 'NEW')) {
      throw err(422, 'A new product cannot be changed to used (or used to new). Delete it and add it again.', 'CONDITION_LOCKED')
    }
    const merged = {
      sellB2c: input.sellB2c ?? cur.sell_b2c, sellB2b: input.sellB2b ?? cur.sell_b2b,
      price: input.price ?? cur.selling_price, mrp: input.mrp !== undefined ? input.mrp : cur.mrp,
      wholesalePrice: input.wholesalePrice !== undefined ? input.wholesalePrice : cur.wholesale_price,
      moq: input.moq ?? cur.min_order_qty, stock: input.stock ?? cur.stock_quantity,
    }
    const problems = []
    this.checkChannels(merged, problems)
    if (merged.mrp != null && Number(merged.price) > Number(merged.mrp)) problems.push('MRP cannot be lower than the selling price')
    if (problems.length) throw err(400, problems.join('. '), 'VALIDATION_ERROR')
    const client = await getClient()
    try {
      await client.query('BEGIN')
      if (input.exchangeEnabled !== undefined) {
        const category = await client.query('SELECT exchange_enabled FROM categories WHERE id = $1 AND deleted_at IS NULL FOR SHARE', [input.categoryId ?? cur.category_id])
        if (input.exchangeEnabled && !category.rows[0]?.exchange_enabled) throw err(422, 'Exchange is not allowed for this category', 'EXCHANGE_NOT_ALLOWED')
      }
      const sets = []; const vals = [cur.product_id]
      const set = (col, v) => { vals.push(v); sets.push(`${col} = $${vals.length}`) }
      const map = { exchangeEnabled: 'exchange_enabled', name: 'name', description: 'description', categoryId: 'category_id', brand: 'brand', condition: 'condition', conditionNotes: 'condition_notes',
        usageDuration: 'usage_duration', warrantyInfo: 'warranty_info', accessoriesIncluded: 'accessories_included', batteryHealth: 'battery_health',
        serialNumber: 'serial_number', imei: 'imei', hasInvoice: 'has_invoice', hsnCode: 'hsn_code', gstRate: 'gst_rate', returnPolicyDays: 'return_policy_days' }
      for (const [k, col] of Object.entries(map)) {
        if (input[k] === undefined) continue
        set(col, k === 'imei' && input[k] ? String(input[k]).replace(/[\s-]/g, '') : input[k])
      }
      if (input.images !== undefined) { set('images', JSON.stringify(input.images)); set('thumbnail_url', input.images[0]) }
      if (input.specifications !== undefined) set('specifications', JSON.stringify(input.specifications))
      if (input.price !== undefined) { set('sale_price', input.price); if (input.mrp === undefined && cur.mrp == null) set('price', input.price) }
      // MRP cleared (null): products.price is NOT NULL, so it falls back to the selling price.
      if (input.mrp !== undefined) set('price', input.mrp ?? input.price ?? cur.selling_price)
      if (input.stock !== undefined) set('stock_quantity', input.stock)
      if (input.videoUrl !== undefined) set('video_url', input.videoUrl || null)
      if (input.highlights !== undefined) set('highlights', JSON.stringify(cleanHighlights(input.highlights) || {}))
      if (sets.length) await client.query(`UPDATE products SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1`, vals)

      const ss = []; const sv = [id]
      const sset = (col, v) => { sv.push(v); ss.push(`${col} = $${sv.length}`) }
      if (input.price !== undefined) { sset('price', input.price); sset('sale_price', input.price) }
      if (input.mrp !== undefined) sset('mrp', input.mrp)
      if (input.sellB2c !== undefined) sset('sell_b2c', input.sellB2c)
      if (input.sellB2b !== undefined) sset('sell_b2b', input.sellB2b)
      if (input.wholesalePrice !== undefined) sset('wholesale_price', input.wholesalePrice)
      if (input.moq !== undefined) sset('min_order_qty', input.moq)
      if (input.b2bDiscountPct !== undefined) sset('b2b_discount_pct', input.b2bDiscountPct)
      if (input.b2bNotes !== undefined) sset('b2b_notes', input.b2bNotes || null)
      if (input.vendorQc !== undefined) sset('vendor_qc', input.vendorQc ? JSON.stringify(input.vendorQc) : null)
      if (input.stock !== undefined) {
        sset('stock_quantity', input.stock); sset('is_available', Number(input.stock) > 0)
        if (cur.listing_status !== 'PAUSED') sset('listing_status', Number(input.stock) > 0 ? 'ACTIVE' : 'OUT_OF_STOCK')
      }
      if (input.handlingTimeDays !== undefined) sset('handling_time_days', input.handlingTimeDays)
      if (input.codEligible !== undefined) sset('cod_eligible', input.codEligible)
      if (input.partialPaymentEnabled !== undefined || input.partialType !== undefined || input.partialValue !== undefined || input.partialAdminLocked !== undefined) {
        const enabled = input.partialPaymentEnabled ?? cur.partial_payment_enabled
        const type = input.partialType ?? cur.partial_type
        const value = Number(input.partialValue ?? cur.partial_value)
        if (scope.vendorId && cur.partial_admin_locked) throw err(403, 'Partial payment on this listing is set by Dealkr admin', 'PARTIAL_LOCKED')
        if (enabled && !(value > 0)) throw err(422, 'Enter the partial payment amount or percentage', 'PARTIAL_VALUE_REQUIRED')
        if (type === 'PERCENT' && value > 100) throw err(422, 'Percentage cannot exceed 100', 'PARTIAL_VALUE_INVALID')
        if (enabled && type === 'FLAT' && value >= Number(input.price ?? cur.selling_price)) throw err(422, 'Flat advance must be less than the price', 'PARTIAL_VALUE_INVALID')
        sset('partial_payment_enabled', !!enabled); sset('partial_type', type); sset('partial_value', value)
        if (!scope.vendorId && input.partialAdminLocked !== undefined) sset('partial_admin_locked', input.partialAdminLocked)
      }
      if (input.nationwide !== undefined) sset('nationwide_shipping_enabled', input.nationwide)
      if (input.localDelivery !== undefined) sset('local_delivery_enabled', input.localDelivery)
      if (input.weightGrams !== undefined) sset('weight_grams', input.weightGrams)
      if (input.sku !== undefined) sset('seller_sku', input.sku)
      // vendors re-enter the review queue when listing content changes
      if (scope.vendorId && contentChanged) ss.push("approval_status = 'PENDING'", 'rejection_reason = NULL')
      if (ss.length) await client.query(`UPDATE shop_products SET ${ss.join(', ')}, updated_at = NOW() WHERE id = $1`, sv)
      await client.query('COMMIT')
      // more units in stock than QC'd devices → add default QC for the new ones (flagged for the vendor to review)
      if (cond !== 'NEW' && input.stock !== undefined) await ensureUnits(id).catch(() => {})
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally { client.release() }
    if (contentChanged) {
      // an earlier QC decision describes the old content
      await qc.reset(id).catch(() => {})
      await qc.autoIfEnabled(id)
    }
    return this.detail(id, scope)
  },

  async approve(id, actorId) {
    // The QC report the vendor sent is approved together with the listing (nothing is made up for listings without one).
    await qc.acceptVendorSelfCheck(id, actorId)
    const qcSettings = await qc.getSettings()
    if (qcSettings.requirePassToPublish) {
      const { rows } = await query(`SELECT qc_status FROM shop_products WHERE id = $1 AND deleted_at IS NULL`, [id])
      if (rows[0] && rows[0].qc_status !== 'QC_PASSED') throw err(409, 'QC must pass before this listing can be approved', 'QC_NOT_PASSED')
    }
    const { rows: [before] } = await query(`SELECT approval_status FROM shop_products WHERE id = $1`, [id])
    const { rowCount } = await query(
      `UPDATE shop_products SET approval_status='APPROVED', approved_at=NOW(), approved_by=$2, rejection_reason=NULL, updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL`, [id, actorId])
    if (!rowCount) throw err(404, 'Listing not found', 'NOT_FOUND')
    await this.fillHighlights(id)
    if (before?.approval_status !== 'APPROVED') await productLive(id)
    return this.detail(id, {})
  },

  /**
   * Customer-page highlights for a used / open-box / refurbished listing, built only from facts the seller entered
   * (battery, warranty, return window) plus the QC verdict. A seller's own highlights are never overwritten.
   */
  async fillHighlights(id) {
    try {
      const { rows } = await query(
        `SELECT p.id, p.highlights, p.condition, p.battery_health, p.warranty_info, p.return_policy_days, sp.qc_status
           FROM shop_products sp JOIN products p ON p.id = sp.product_id WHERE sp.id = $1 AND sp.deleted_at IS NULL`, [id])
      const r = rows[0]
      if (!r || r.condition === 'NEW') return
      if (r.highlights && typeof r.highlights === 'object' && Object.keys(r.highlights).length) return
      const lines = []
      if (r.qc_status === 'QC_PASSED') lines.push('Dealkr QC verified — every function tested')
      if (r.battery_health != null) lines.push(`Battery health ${r.battery_health}%`)
      const w = String(r.warranty_info || '').trim()
      if (w && !/^no warranty$/i.test(w)) lines.push(/warranty/i.test(w) ? w : `${w} seller warranty`)
      if (Number(r.return_policy_days) > 0) lines.push(`${r.return_policy_days}-day return if it is not as described`)
      if (!lines.length) return
      await query(`UPDATE products SET highlights = $2::jsonb WHERE id = $1`, [r.id, JSON.stringify({ ...lines.slice(0, 4) })])
    } catch { /* highlights are a nicety — never block an approval */ }
  },

  async reject(id, reason, actorId) {
    if (!String(reason || '').trim()) throw err(400, 'Please tell the seller what to fix', 'VALIDATION_ERROR')
    const { rowCount } = await query(
      `UPDATE shop_products SET approval_status='REJECTED', rejection_reason=$2, approved_by=$3, updated_at=NOW() WHERE id=$1 AND deleted_at IS NULL`, [id, reason.trim(), actorId])
    if (!rowCount) throw err(404, 'Listing not found', 'NOT_FOUND')
    return this.detail(id, {})
  },

  async setStatus(id, listingStatus, scope) {
    await this.detail(id, scope)
    await query(`UPDATE shop_products SET listing_status=$2, is_available=($2='ACTIVE'), updated_at=NOW() WHERE id=$1`, [id, listingStatus])
    return this.detail(id, scope)
  },

  async remove(id, scope) {
    const cur = await this.detail(id, scope)
    await query(`UPDATE shop_products SET deleted_at = NOW(), is_available = false WHERE id = $1`, [id])
    await query(`UPDATE products SET deleted_at = NOW(), is_active = false WHERE id = $1`, [cur.product_id])
  },
}
