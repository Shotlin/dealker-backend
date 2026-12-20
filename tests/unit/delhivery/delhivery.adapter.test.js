import { delhiveryReason } from '../../../src/modules/shipping/providers/delhivery.client.js'
import { describe, it, expect, vi } from 'vitest'
import { DelhiveryClient, DelhiveryError } from '../../../src/modules/shipping/providers/delhivery.client.js'
import Adapter, { mapDelhiveryStatus } from '../../../src/modules/shipping/providers/delhivery.adapter.js'

const json = (body, status = 200, headers = {}) => ({ ok: status < 400, status, headers: { get: (k) => headers[k.toLowerCase()] }, text: async () => JSON.stringify(body), arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(body)).buffer })

describe('DelhiveryClient', () => {
  it('uses the staging host in TEST and the live host in PRODUCTION, with Token auth', async () => {
    const f = vi.fn(async () => json({ delivery_codes: [] }))
    await new DelhiveryClient({ token: 't0k', mode: 'TEST', fetchImpl: f }).pincode('110001')
    expect(f.mock.calls[0][0]).toBe('https://staging-express.delhivery.com/c/api/pin-codes/json/?filter_codes=110001')
    expect(f.mock.calls[0][1].headers.Authorization).toBe('Token t0k')
    const g = vi.fn(async () => json({ delivery_codes: [] }))
    await new DelhiveryClient({ token: 't0k', mode: 'PRODUCTION', fetchImpl: g }).pincode('110001')
    expect(g.mock.calls[0][0].startsWith('https://track.delhivery.com/')).toBe(true)
  })

  it('creates a shipment with the format=json&data= form body and returns the waybill', async () => {
    const f = vi.fn(async () => json({ success: true, packages: [{ status: 'Success', waybill: '4321000012' }] }))
    const c = new DelhiveryClient({ token: 't', fetchImpl: f })
    const r = await c.createShipment({ name: 'A', order: 'ORD1' }, 'My Shop DLK1')
    expect(r.awb).toBe('4321000012')
    const [url, opts] = f.mock.calls[0]
    expect(url).toMatch(/\/api\/cmu\/create\.json$/)
    expect(opts.headers['Content-Type']).toBe('application/x-www-form-urlencoded')
    const form = new URLSearchParams(opts.body)
    expect(form.get('format')).toBe('json')
    expect(JSON.parse(form.get('data'))).toEqual({ shipments: [{ name: 'A', order: 'ORD1' }], pickup_location: { name: 'My Shop DLK1' } })
  })

  it('turns a failed package into a readable error', async () => {
    const f = async () => json({ packages: [{ status: 'Fail', remarks: ['Pickup location not found'] }] })
    await expect(new DelhiveryClient({ token: 't', fetchImpl: f }).createShipment({}, 'x')).rejects.toThrow('Pickup location not found')
  })

  it('reports a rejected token clearly', async () => {
    await expect(new DelhiveryClient({ token: 'bad', fetchImpl: async () => json({}, 401) }).pincode('1')).rejects.toThrow('rejected the API token')
  })

  it('treats "warehouse already exists" as success', async () => {
    const f = async () => json({ error: 'Client-Warehouse with this name already exists.' }, 400)
    expect((await new DelhiveryClient({ token: 't', fetchImpl: f }).createWarehouse({ name: 'x' })).existing).toBe(true)
  })

  it('returns label bytes whether Delhivery sends the PDF or a link', async () => {
    const pdf = { ok: true, status: 200, headers: { get: () => 'application/pdf' }, arrayBuffer: async () => new Uint8Array([37, 80, 68, 70]).buffer }
    expect((await new DelhiveryClient({ token: 't', fetchImpl: async () => pdf }).label('1')).length).toBe(4)
    const calls = []
    const f = async (u) => { calls.push(u); return calls.length === 1 ? json({ packages: [{ pdf_download_link: 'https://cdn.example.com/a.pdf' }] }, 200, { 'content-type': 'application/json' }) : pdf }
    expect((await new DelhiveryClient({ token: 't', fetchImpl: f }).label('1')).length).toBe(4)
    expect(calls[1]).toBe('https://cdn.example.com/a.pdf')
  })

  it('refuses a non-https label link', async () => {
    const f = async () => json({ packages: [{ pdf_download_link: 'http://evil.example/a.pdf' }] }, 200, { 'content-type': 'application/json' })
    await expect(new DelhiveryClient({ token: 't', fetchImpl: f }).label('1')).rejects.toThrow('unsafe')
  })

  it('requires a token', () => { expect(() => new DelhiveryClient({})).toThrow(DelhiveryError) })
})

describe('mapDelhiveryStatus', () => {
  it.each([['Manifested', 'ASSIGNED'], ['In Transit', 'IN_TRANSIT'], ['Dispatched', 'OUT_FOR_DELIVERY'], ['Delivered', 'DELIVERED'], ['RTO', 'RTO'], ['Picked Up', 'PICKED_UP'], ['Lost', 'FAILED']])('%s → %s', (a, b) => expect(mapDelhiveryStatus(a)).toBe(b))
  it('DTO is a return on a forward parcel but the successful delivery of a reverse pickup', () => {
    expect(mapDelhiveryStatus('DTO')).toBe('RTO')
    expect(mapDelhiveryStatus('DTO', null, { reverse: true })).toBe('DELIVERED')
  })
  it('falls back to the status type', () => expect(mapDelhiveryStatus('Something new', 'DL')).toBe('DELIVERED'))
})

describe('DelhiveryAdapter', () => {
  const make = (client) => new Adapter({ settings: { api_key: 'k', mode: 'TEST', extra_config: { clientName: 'DEALKR' } }, clientFactory: () => client })
  const order = (over = {}) => ({ orderRef: 'SO-1', pickupLocation: 'Shop DLK1', direction: 'FORWARD', consignee: { name: 'Priya & Co', phone: '+91 98765-43210', address: 'Flat #4; MG Road', city: 'Pune', state: 'MH', pin: '411001' }, cod: 1500, totalAmount: 1500, weightGrams: 600, description: 'Phone', quantity: 1, ...over })

  it('builds a COD forward shipment, cleaning banned characters and the phone', async () => {
    const client = { createShipment: vi.fn(async () => ({ awb: '99' })) }
    const r = await make(client).createShipment(order())
    const [s, loc] = client.createShipment.mock.calls[0]
    expect(loc).toBe('Shop DLK1')
    expect(s).toMatchObject({ payment_mode: 'COD', cod_amount: '1500', phone: '9876543210', pin: '411001', client: 'DEALKR', order: 'SO-1' })
    expect(s.name).not.toMatch(/[&#%;]/)
    expect(s.add).not.toMatch(/[&#%;]/)
    expect(r).toMatchObject({ awb: '99', courier: 'Delhivery' })
    expect(r.trackingUrl).toContain('/99')
  })

  it('uses payment_mode Pickup with no COD for a reverse leg', async () => {
    const client = { createShipment: vi.fn(async () => ({ awb: '7' })) }
    await make(client).createShipment(order({ direction: 'REVERSE', cod: 0 }))
    expect(client.createShipment.mock.calls[0][0]).toMatchObject({ payment_mode: 'Pickup', cod_amount: '0' })
  })

  it('rejects a bad pincode or phone before calling Delhivery', async () => {
    const client = { createShipment: vi.fn() }
    await expect(make(client).createShipment(order({ consignee: { ...order().consignee, pin: '12' } }))).rejects.toThrow('pincode')
    await expect(make(client).createShipment(order({ consignee: { ...order().consignee, phone: '123' } }))).rejects.toThrow('phone')
    expect(client.createShipment).not.toHaveBeenCalled()
  })

  it('passes the account GST and HSN when saved', async () => {
    const client = { createShipment: vi.fn(async () => ({ awb: '5' })) }
    const a = new Adapter({ settings: { api_key: 'k', extra_config: { gstTin: '27ABCDE1234F1Z5', hsnCode: '8517' } }, clientFactory: () => client })
    await a.createShipment(order())
    expect(client.createShipment.mock.calls[0][0]).toMatchObject({ seller_gst_tin: '27ABCDE1234F1Z5', hsn_code: '8517' })
  })

  describe('checkToken (Test connection)', () => {
    const e401 = () => Object.assign(new DelhiveryError('Delhivery rejected the API token'), { status: 401 })
    const withModes = (ok, mode = 'TEST') => new Adapter({ settings: { api_key: 'k', mode }, clientFactory: (st) => ({ pincode: async () => { if (!ok.includes(st.mode === 'PRODUCTION' ? 'PRODUCTION' : 'TEST')) throw e401() } }) })
    it('passes when the selected server accepts it', async () => { expect(await withModes(['TEST']).checkToken()).toEqual({ ok: true, mode: 'TEST' }) })
    it('says a live token was used on the test server', async () => { await expect(withModes(['PRODUCTION']).checkToken()).rejects.toThrow('LIVE token') })
    it('says a staging token was used on live', async () => { await expect(withModes(['TEST'], 'PRODUCTION').checkToken()).rejects.toThrow('STAGING token') })
    it('says when both refuse', async () => { await expect(withModes([]).checkToken()).rejects.toThrow('both the test and the live server') })
    it('does not hide a network error as a bad token', async () => {
      const a = new Adapter({ settings: { api_key: 'k' }, clientFactory: () => ({ pincode: async () => { throw new DelhiveryError('Could not reach Delhivery') } }) })
      await expect(a.checkToken()).rejects.toThrow('Could not reach')
    })
  })

  it('is NOT_CONFIGURED without a token', async () => {
    await expect(new Adapter({ settings: {} }).checkServiceability({ deliveryPincode: '1' })).rejects.toMatchObject({ code: 'PROVIDER_NOT_CONFIGURED' })
  })

  it('checks COD serviceability against the cod flag', async () => {
    const client = { pincode: vi.fn(async () => ({ delivery: true, prepaid: true, cod: false, pickup: true })) }
    expect((await make(client).checkServiceability({ deliveryPincode: '1', cod: 100 })).serviceable).toBe(false)
    expect((await make(client).checkServiceability({ deliveryPincode: '1', cod: 0 })).serviceable).toBe(true)
  })

  it('maps tracking scans', async () => {
    const client = { track: vi.fn(async () => ({ Status: { Status: 'In Transit', StatusType: 'UD' }, Scans: [{ ScanDetail: { Scan: 'Manifested', ScanDateTime: '2026-12-19T10:00:00', ScannedLocation: 'Pune' } }] })) }
    const t = await make(client).trackShipment({ awb: '1' })
    expect(t.status).toBe('IN_TRANSIT')
    expect(t.events[0]).toMatchObject({ status: 'ASSIGNED', eventLocation: 'Pune' })
  })

  it('normalizes Delhivery push payloads', () => {
    const a = make({})
    expect(a.normalizeWebhook({ Shipment: { AWB: '55', Status: { Status: 'Delivered', StatusType: 'DL', StatusLocation: 'Pune', Instructions: 'ok' } } }))
      .toEqual({ awb: '55', status: 'DELIVERED', providerStatus: 'Delivered', note: 'ok', location: 'Pune' })
    expect(a.normalizeWebhook({ hello: 1 })).toBeNull()
    expect(a.normalizeWebhook({ Shipment: { AWB: '9', Status: { Status: 'DTO' } } }, { reverse: true })).toMatchObject({ status: 'DELIVERED', providerStatus: 'Delivered' })
  })
})

describe('the reason Delhivery gives', () => {
  it('turns the low-wallet answer into what to do', () => {
    expect(delhiveryReason({ prepaid: 'Client wallet balance is 423.69 which is less than 500.0' }))
      .toBe('The Delhivery wallet has only ₹423.69; Delhivery needs at least ₹500. Ask the Dealkr team to recharge it, then try again.')
    expect(delhiveryReason({ rmk: "Prepaid client manifest charge API failed due to insufficient balance" })).toMatch(/recharge/)
  })
  it('reads other shapes, never "[object Object]"', () => {
    expect(delhiveryReason({ error: { code: 1, message: 'Bad date' } })).toBe('Bad date')
    expect(delhiveryReason({ pickup_date: ['Date is in the past'] })).toBe('Date is in the past')
    expect(delhiveryReason({ raw: '<html>' })).toBe('')
    expect(delhiveryReason(null)).toBe('')
  })
})
