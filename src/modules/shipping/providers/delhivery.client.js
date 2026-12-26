/**
 * Thin Delhivery One (Express) HTTP client. Token auth: `Authorization: Token <api token>`.
 * Test = staging-express.delhivery.com, live = track.delhivery.com.
 * Endpoints (Delhivery Express API docs):
 *   GET  /c/api/pin-codes/json/?filter_codes=PIN        serviceability
 *   POST /api/backend/clientwarehouse/create/            register a pickup location (JSON)
 *   POST /api/cmu/create.json                            create shipment: body `format=json&data=<json>`
 *   GET  /api/p/packing_slip?wbns=AWB&pdf=true           shipping label
 *   POST /fm/request/new/                                pickup request (JSON)
 *   GET  /api/v1/packages/json/?waybill=AWB              tracking
 *   POST /api/p/edit                                     cancel (`cancellation: true`)
 *   GET  /api/kinko/v1/invoice/charges/.json             price of a parcel (approximate, GST included; at most 40 calls a minute)
 *
 * @module modules/shipping/providers/delhivery.client
 */

export const DELHIVERY_BASE = Object.freeze({
  TEST: 'https://staging-express.delhivery.com',
  PRODUCTION: 'https://track.delhivery.com',
})
const TIMEOUT_MS = 20000

export class DelhiveryError extends Error {
  constructor(message, { status = null, body = null } = {}) {
    super(message)
    this.name = 'DelhiveryError'
    this.code = 'DELHIVERY_ERROR'
    this.status = status
    this.body = body
  }
}

/**
 * Delhivery names the reason under different keys ({ rmk }, { error: { message } }, { prepaid: "…wallet…" }, { pickup_date: ["…"] }),
 * so fall back to whatever text the answer holds.
 */
export function delhiveryReason(data) {
  const text = (v) => {
    if (typeof v === 'string') return v.trim()
    if (Array.isArray(v)) return v.map(text).filter(Boolean).join('; ')
    if (v && typeof v === 'object') return text(v.message ?? Object.values(v))
    return ''
  }
  const reason = text(data?.rmk) || text(data?.error) || text(data?.message) || text(data?.detail) || text(data?.prepaid) || (data?.raw ? '' : text(data))
  return walletReason(reason) || reason
}

/** Wallet problems get words that say what to do (the wallet belongs to the platform, not the vendor). */
export function walletReason(reason) {
  const low = /wallet balance is\s*(-?[\d.]+).*?less than\s*([\d.]*\d)/i.exec(reason)
  if (low) return `The Delhivery wallet has only ₹${low[1]}; Delhivery needs at least ₹${Math.round(Number(low[2]))}. Ask the Dealkr team to recharge it, then try again.`
  if (/insufficient balance/i.test(reason)) return 'The Delhivery wallet does not have enough money for this shipment. Ask the Dealkr team to recharge it, then try again.'
  return null
}

export class DelhiveryClient {
  constructor({ token, mode = 'TEST', fetchImpl = globalThis.fetch } = {}) {
    if (!token) throw new DelhiveryError('Delhivery API token is not set')
    this.token = token
    this.base = DELHIVERY_BASE[mode === 'PRODUCTION' ? 'PRODUCTION' : 'TEST']
    this.fetch = fetchImpl
  }

  async #call(path, { method = 'GET', json, form, raw = false } = {}) {
    const headers = { Authorization: `Token ${this.token}`, Accept: 'application/json' }
    let body
    if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json) }
    if (form !== undefined) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString() }
    let res
    try {
      res = await this.fetch(`${this.base}${path}`, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch (err) {
      throw new DelhiveryError(`Could not reach Delhivery (${err.message})`)
    }
    if (raw) {
      if (!res.ok) throw new DelhiveryError(`Delhivery returned ${res.status}`, { status: res.status })
      return res
    }
    const text = await res.text()
    let data = null
    try { data = text ? JSON.parse(text) : null } catch { data = { raw: text } }
    if (res.status === 401 || res.status === 403) throw new DelhiveryError('Delhivery rejected the API token', { status: res.status, body: data })
    if (!res.ok) {
      const msg = delhiveryReason(data) || `Delhivery returned ${res.status}`
      throw new DelhiveryError(String(msg).slice(0, 300), { status: res.status, body: data })
    }
    return data
  }

  /** → { delivery, prepaid, cod, pickup, raw } for one pincode. */
  async pincode(pin) {
    const data = await this.#call(`/c/api/pin-codes/json/?filter_codes=${encodeURIComponent(String(pin))}`)
    const row = data?.delivery_codes?.[0]?.postal_code
    if (!row) return { delivery: false, prepaid: false, cod: false, pickup: false, raw: data }
    const yes = (v) => String(v || '').toUpperCase() === 'Y'
    return { delivery: yes(row.pre_paid) || yes(row.cod), prepaid: yes(row.pre_paid), cod: yes(row.cod), pickup: yes(row.pickup), raw: data }
  }

  /** Register a pickup location (idempotent for the same name on Delhivery's side: "already exists" is treated as OK). */
  async createWarehouse(w) {
    try {
      return await this.#call('/api/backend/clientwarehouse/create/', { method: 'POST', json: w })
    } catch (err) {
      if (/already|exist/i.test(`${err.message} ${JSON.stringify(err.body || '')}`)) return { success: true, existing: true }
      throw err
    }
  }

  /** Change the address of an already registered pickup location (Delhivery ignores a second "create"). */
  async editWarehouse(w) {
    return this.#call('/api/backend/clientwarehouse/edit/', { method: 'POST', json: w })
  }

  /** shipment = one Delhivery shipment object; pickupLocation = registered name. Returns the first package. */
  async createShipment(shipment, pickupLocation) {
    const payload = { shipments: [shipment], pickup_location: { name: pickupLocation } }
    const data = await this.#call('/api/cmu/create.json', { method: 'POST', form: { format: 'json', data: JSON.stringify(payload) } })
    const pkg = data?.packages?.[0]
    if (!pkg || String(pkg.status).toLowerCase() !== 'success' || !pkg.waybill) {
      const why = (Array.isArray(pkg?.remarks) ? pkg.remarks.join('; ') : pkg?.remarks) || data?.rmk || 'Delhivery did not create the shipment'
      throw new DelhiveryError(String(walletReason(why) || why).slice(0, 300), { body: data })
    }
    return { awb: String(pkg.waybill), refnum: pkg.refnum || null, raw: data }
  }

  /** The shipping label as PDF bytes. Delhivery answers with the PDF itself or with JSON holding a download link. */
  async label(awb, { size = 'A4' } = {}) {
    const res = await this.#call(`/api/p/packing_slip?wbns=${encodeURIComponent(awb)}&pdf=true&pdf_size=${encodeURIComponent(size)}`, { raw: true })
    const type = String(res.headers?.get?.('content-type') || '')
    if (/pdf/i.test(type)) return Buffer.from(await res.arrayBuffer())
    const data = JSON.parse(await res.text())
    const link = data?.packages?.[0]?.pdf_download_link || data?.packages_found?.[0]?.pdf_download_link
    if (!link) throw new DelhiveryError('Delhivery has no label for this shipment yet')
    const u = new URL(link)
    if (u.protocol !== 'https:') throw new DelhiveryError('Delhivery returned an unsafe label link')
    const pdf = await this.fetch(u.toString(), { signal: AbortSignal.timeout(TIMEOUT_MS) })
    if (!pdf.ok) throw new DelhiveryError('Could not download the Delhivery label')
    return Buffer.from(await pdf.arrayBuffer())
  }

  /** pickup = { pickup_location, pickup_date 'YYYY-MM-DD', pickup_time 'HH:MM:SS', expected_package_count } */
  async requestPickup(pickup) {
    const data = await this.#call('/fm/request/new/', { method: 'POST', json: pickup })
    return { pickupId: data?.pickup_id != null ? String(data.pickup_id) : null, raw: data }
  }

  async track(awb) {
    const data = await this.#call(`/api/v1/packages/json/?waybill=${encodeURIComponent(awb)}&verbose=2`)
    return data?.ShipmentData?.[0]?.Shipment || null
  }

  /**
   * Delhivery's price for one parcel in rupees with GST, or null. `status` is Delhivery's own word for how the parcel ends:
   * 'Delivered' (shop → customer) or 'DTO' (brought back to the shop). `cod` = cash to collect, which Delhivery charges extra for.
   */
  async charges({ originPin, destinationPin, weightGrams, status = 'Delivered', cod = 0 }) {
    const p = new URLSearchParams({ md: 'E', ss: status, pt: cod > 0 ? 'COD' : 'Pre-paid', ...(cod > 0 ? { cod: String(Math.round(cod)) } : {}), o_pin: String(originPin), d_pin: String(destinationPin), cgm: String(Math.round(weightGrams)) })
    const data = await this.#call(`/api/kinko/v1/invoice/charges/.json?${p}`)
    const row = [data?.data ?? data].flat()[0]
    const total = Number(row?.total_amount)
    return Number.isFinite(total) && total > 0 ? Math.round(total * 100) / 100 : null
  }

  async cancel(awb) {
    return this.#call('/api/p/edit', { method: 'POST', json: { waybill: awb, cancellation: 'true' } })
  }
}
