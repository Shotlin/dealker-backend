/**
 * Delhivery One adapter behind the normalized shipping interface.
 *
 * Credentials come from shipping_provider_settings (provider DELHIVERY): the API token is encrypted in api_key_encrypted
 * (decrypted into settings.api_key by ShippingService), mode TEST|PRODUCTION picks the staging or live host.
 * createShipment takes the NORMALIZED order built by courier-bookings.service (not a seller-order row), so one adapter serves
 * retail, wholesale, auction, demand/B2B, repair, sell and return legs.
 *
 * @module modules/shipping/providers/delhivery.adapter
 */

import { implementsInterface, ProviderNotConfiguredError } from './provider-interface.js'
import { DelhiveryClient, DelhiveryError } from './delhivery.client.js'

/** Delhivery status text → internal shipment status vocabulary. */
export function mapDelhiveryStatus(status, statusType = null, opts = {}) {
  const s = String(status || '').trim().toUpperCase()
  if (!s) return null
  const type = String(statusType || '').toUpperCase()
  // Reverse pickup, before the parcel is collected ("Scheduled" / "Dispatched" to the customer) is not "on its way".
  if (opts.reverse && type === 'PP' && !/CANCEL|CLOSED/.test(s)) return 'ASSIGNED'
  // A forward parcel travelling back to the shop is a return, never "out for delivery" to the customer.
  if (!opts.reverse && type === 'RT') return 'RTO'
  if (s === 'MANIFESTED' || s === 'NOT PICKED' || s === 'PICKUP SCHEDULED' || s === 'OPEN') return 'ASSIGNED'
  if (s === 'PICKED UP' || s === 'PICKED-UP' || s === 'COLLECTED') return 'PICKED_UP'
  if (s === 'IN TRANSIT' || s === 'PENDING' || s === 'REACHED AT DESTINATION HUB' || s === 'SCHEDULED') return 'IN_TRANSIT'
  if (s === 'DISPATCHED' || s === 'OUT FOR DELIVERY') return 'OUT_FOR_DELIVERY'
  if (s === 'DELIVERED') return 'DELIVERED'
  if (s === 'CANCELLED' || s === 'CANCELED' || s === 'CLOSED') return 'CANCELLED'
  if (s === 'LOST' || s === 'DAMAGED' || s === 'UNDELIVERED') return 'FAILED'
  // DTO = delivered to origin: for a reverse pickup (customer → us) that IS the successful delivery, for a forward parcel it is a return.
  if (s === 'DTO' && opts.reverse) return 'DELIVERED'
  if (s === 'RTO' || s === 'DTO' || s.startsWith('RETURN')) return 'RTO'
  const t = String(statusType || '').toUpperCase()
  if (t === 'DL') return 'DELIVERED'
  if (t === 'RT') return 'RTO'
  if (t === 'PU') return 'PICKED_UP'
  if (t === 'UD') return 'IN_TRANSIT'
  return null
}

const trackingUrl = (awb) => `https://www.delhivery.com/track-v2/package/${encodeURIComponent(awb)}`

class DelhiveryAdapter {
  constructor({ settings = {}, clientFactory = null } = {}) {
    this.settings = settings
    this.clientFactory = clientFactory
    this.client = null
  }

  /** Mode actually used (TEST unless the admin switched to PRODUCTION). */
  get mode() { return this.settings?.mode === 'PRODUCTION' ? 'PRODUCTION' : 'TEST' }

  #getClient() {
    if (this.client) return this.client
    if (!this.settings?.api_key) throw new ProviderNotConfiguredError('DELHIVERY')
    this.client = this.clientFactory ? this.clientFactory(this.settings) : new DelhiveryClient({ token: this.settings.api_key, mode: this.mode })
    return this.client
  }

  async checkServiceability({ deliveryPincode, pickupPincode, cod = 0 } = {}) {
    const client = this.#getClient()
    if (!deliveryPincode) return { serviceable: false }
    const d = await client.pincode(deliveryPincode)
    const serviceable = cod > 0 ? d.cod : d.prepaid || d.delivery
    let pickupOk = true
    if (pickupPincode) pickupOk = (await client.pincode(pickupPincode)).pickup !== false
    return { serviceable: Boolean(serviceable && pickupOk), etaDays: null, couriers: [{ courier: 'Delhivery', charge: null, etaDays: null }] }
  }

  /**
   * "Test connection": the token must work on the selected server. A Delhivery One token is normally a LIVE token and the
   * staging server wants its own, so when the selected server refuses it we try the other one and say which it belongs to.
   */
  async checkToken() {
    const mine = this.mode
    const other = mine === 'TEST' ? 'PRODUCTION' : 'TEST'
    const tryMode = async (mode) => {
      const c = mode === mine ? this.#getClient() : (this.clientFactory ? this.clientFactory({ ...this.settings, mode }) : new DelhiveryClient({ token: this.settings.api_key, mode }))
      await c.pincode('110001')
    }
    try { await tryMode(mine); return { ok: true, mode: mine } } catch (err) {
      if (err.status !== 401 && err.status !== 403) throw err
    }
    let otherOk = false
    try { await tryMode(other); otherOk = true } catch { /* refused there too */ }
    if (otherOk) {
      throw new DelhiveryError(mine === 'TEST'
        ? 'This token is a LIVE token: Delhivery\'s test server only accepts a separate staging token. Turn on "Live" to use it, or ask Delhivery for a staging token.'
        : 'This token is a STAGING token. Turn off "Live" to use it, or paste your live token.')
    }
    throw new DelhiveryError('Delhivery rejected this token on both the test and the live server. Copy the API token again from Delhivery One (Settings, API Setup) with no spaces, or ask Delhivery support to switch on API access for your account.')
  }

  async getRates(ctx) {
    return (await this.checkServiceability(ctx)).couriers || []
  }

  /** Registers (or re-registers) a pickup location. w = { name, phone, address, city, state, pin, email, registeredName } */
  async registerPickupLocation(w, { update = false } = {}) {
    const client = this.#getClient()
    return client[update ? 'editWarehouse' : 'createWarehouse']({
      name: w.name, email: w.email || 'support@dealkr.com', phone: w.phone, address: w.address, city: w.city, state: w.state,
      country: 'India', pin: w.pin, registered_name: w.registeredName || w.name,
      return_address: w.address, return_pin: w.pin, return_city: w.city, return_state: w.state, return_country: 'India',
    })
  }

  /**
   * order = { orderRef, pickupLocation, direction 'FORWARD'|'REVERSE', consignee {name, phone, address, city, state, pin},
   *           cod, totalAmount, weightGrams, dims {l,b,h}, description, quantity, invoiceNo, fragile }
   * For a REVERSE leg the consignee is the customer being collected from (payment_mode "Pickup"); parcels return to pickupLocation.
   */
  async createShipment(order) {
    const client = this.#getClient()
    const reverse = order.direction === 'REVERSE'
    const clean = (v, n = 200) => String(v ?? '').replace(/[&#%;\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n)
    const shipment = {
      name: clean(order.consignee.name, 80) || 'Customer',
      add: clean(order.consignee.address, 250),
      pin: String(order.consignee.pin || '').replace(/\D/g, '').slice(0, 6),
      city: clean(order.consignee.city, 60),
      state: clean(order.consignee.state, 60),
      country: 'India',
      phone: String(order.consignee.phone || '').replace(/\D/g, '').slice(-10),
      order: clean(order.orderRef, 60),
      payment_mode: reverse ? 'Pickup' : Number(order.cod) > 0 ? 'COD' : 'Prepaid',
      products_desc: clean(order.description || 'Electronics', 200),
      quantity: String(Math.max(1, Number(order.quantity) || 1)),
      total_amount: String(Math.round(Number(order.totalAmount) || 0)),
      cod_amount: reverse ? '0' : String(Math.round(Number(order.cod) || 0)),
      weight: String(Math.max(50, Number(order.weightGrams) || 500)),
      shipment_length: String(Number(order.dims?.l) || 15),
      shipment_width: String(Number(order.dims?.b) || 10),
      shipment_height: String(Number(order.dims?.h) || 8),
      ...(order.invoiceNo ? { invoice_reference: clean(order.invoiceNo, 40) } : {}),
      // Account-level GST details (Delhivery lists seller GSTIN and HSN as mandatory unless given to their account manager)
      ...(this.settings?.extra_config?.gstTin ? { seller_gst_tin: clean(this.settings.extra_config.gstTin, 20) } : {}),
      ...(this.settings?.extra_config?.hsnCode ? { hsn_code: clean(this.settings.extra_config.hsnCode, 12) } : {}),
      ...(order.fragile ? { fragile_shipment: true } : {}),
    }
    if (this.settings?.extra_config?.clientName) shipment.client = this.settings.extra_config.clientName
    if (!shipment.pin || shipment.pin.length !== 6) throw Object.assign(new Error('The customer pincode is missing or wrong'), { code: 'BAD_PINCODE' })
    if (shipment.phone.length !== 10) throw Object.assign(new Error('The customer phone number is missing or wrong'), { code: 'BAD_PHONE' })
    const created = await client.createShipment(shipment, order.pickupLocation)
    return { providerOrderId: shipment.order, providerShipmentId: created.awb, awb: created.awb, courier: 'Delhivery', labelUrl: null, trackingUrl: trackingUrl(created.awb) }
  }

  /**
   * Price of one repair-style parcel (rupees, GST included) or null.
   * Delhivery documents only Delivered / RTO / DTO for `ss`; a customer pickup is priced as DTO (it ends at the shop). That mapping
   * is not confirmed by Delhivery, so callers must keep a backup price.
   */
  async rate({ shopPin, customerPin, weightGrams, reverse = false, cod = 0 }) {
    return this.#getClient().charges({ originPin: shopPin, destinationPin: customerPin, weightGrams, status: reverse ? 'DTO' : 'Delivered', cod: reverse ? 0 : cod })
  }

  async label(awb, opts) { return this.#getClient().label(awb, opts) }

  async schedulePickup({ pickupLocation, date, time = '14:00:00', packages = 1 }) {
    const r = await this.#getClient().requestPickup({ pickup_location: pickupLocation, pickup_date: date, pickup_time: time, expected_package_count: packages })
    return { ok: true, pickupToken: r.pickupId }
  }

  async cancelShipment(shipment) {
    if (!shipment?.awb) return { ok: true }
    await this.#getClient().cancel(shipment.awb)
    return { ok: true }
  }

  async trackShipment(shipment) {
    const reverse = Boolean(shipment.reverse)
    const s = await this.#getClient().track(shipment.awb)
    if (!s) return { status: null, providerStatus: null, events: [], estimatedDelivery: null }
    const st = s.Status || {}
    const scans = Array.isArray(s.Scans) ? s.Scans : []
    return {
      status: this.mapStatus(st.Status, st.StatusType, { reverse }),
      providerStatus: st.Status || null,
      estimatedDelivery: s.ExpectedDeliveryDate ? new Date(s.ExpectedDeliveryDate) : null,
      events: scans.map((x) => x.ScanDetail || x).map((d) => ({
        status: this.mapStatus(d.Scan, d.StatusType, { reverse }),
        providerStatus: d.Scan || d.Instructions || null,
        note: d.Instructions || d.Scan || null,
        eventLocation: d.ScannedLocation || null,
        occurredAt: d.ScanDateTime ? new Date(d.ScanDateTime) : null,
      })),
    }
  }

  mapStatus(providerStatus, statusType = null, opts = {}) { return mapDelhiveryStatus(providerStatus, statusType, opts) }

  /**
   * Delhivery's push payload → { awb, status, providerStatus, note, location } (null when it is not a scan push).
   * Delhivery sends { Shipment: { AWB, Status: { Status, StatusType, StatusDateTime, StatusLocation, Instructions } } }.
   */
  normalizeWebhook(payload, { reverse = false } = {}) {
    const sh = payload?.Shipment || payload?.shipment || payload
    const awb = sh?.AWB || sh?.Waybill || sh?.waybill || payload?.waybill
    const st = sh?.Status || sh?.status
    if (!awb || !st) return null
    const text = typeof st === 'string' ? st : st.Status
    const status = this.mapStatus(text, st?.StatusType, { reverse })
    // the other handlers (sell / return pickups) re-map the text, so a reverse "DTO" is handed on as the delivery it is
    return { awb: String(awb), status, providerStatus: reverse && /^DTO$/i.test(String(text)) ? 'Delivered' : text || null, note: st?.Instructions || null, location: st?.StatusLocation || null }
  }
}

export default implementsInterface(DelhiveryAdapter)
