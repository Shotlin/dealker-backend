import { describe, expect, it } from 'vitest'
import { cleanSlabs, commissionFor, commissionTotal, deviceAmounts, leadFee, scaleTo } from '../../src/modules/deal-fees/deal-fees.engine.js'
import { hasContact, redactContacts, splitNumber } from '../../src/utils/contact-redact.js'

const lead = [{ upTo: 10000, fee: 99 }, { upTo: 30000, fee: 200 }, { upTo: null, fee: 300 }]

describe('deal fee maths', () => {
  it('picks the slab by price, limits included, last slab above all limits', () => {
    expect(leadFee(lead, 10000)).toBe(99)
    expect(leadFee(lead, 10000.5)).toBe(200)
    expect(leadFee(lead, 90000)).toBe(300)
    expect(leadFee([{ upTo: 100, fee: 10 }], 500)).toBe(10)
    expect(leadFee([], 500)).toBe(0)
  })
  it('charges bulk per device, with a cap', () => {
    expect(leadFee(lead, 0, { deviceAmounts: [5000, 20000, 40000] })).toBe(599)
    expect(leadFee(lead, 0, { deviceAmounts: [5000, 20000, 40000], cap: 500 })).toBe(500)
  })
  it('commission: percent, flat, mixed slabs, never above the amount', () => {
    const c = [{ upTo: 5000, type: 'FLAT', value: 99 }, { upTo: null, type: 'PERCENT', value: 7.5 }]
    expect(commissionFor(c, 4000)).toBe(99)
    expect(commissionFor(c, 10000)).toBe(750)
    expect(commissionFor(c, 50)).toBe(50)
    expect(commissionFor(c, 0)).toBe(0)
    expect(commissionTotal(c, [4000, 10000])).toBe(849)
  })
  it('splits amounts over devices', () => {
    expect(scaleTo(100, [1, 1, 1]).reduce((a, b) => a + b, 0)).toBeCloseTo(99.99, 2)
    expect(deviceAmounts([{ id: 'a' }, { id: 'b' }], [{ itemId: 'a', qty: 1, unitPrice: 300 }, { itemId: 'b', qty: 1, unitPrice: 100 }, { itemId: null, qty: 1, unitPrice: -40 }], 360)).toEqual({ a: 270, b: 90 })
  })
  it('rejects bad slabs', () => {
    const fail = (m) => new Error(m)
    expect(() => cleanSlabs([{ upTo: null, fee: 0.5 }], 'lead', fail)).toThrow()
    expect(() => cleanSlabs([{ upTo: null, type: 'PERCENT', value: 120 }], 'commission', fail)).toThrow()
    expect(() => cleanSlabs([{ upTo: 1, fee: 1 }, { upTo: 1, fee: 2 }], 'lead', fail)).toThrow()
    expect(cleanSlabs([{ upTo: '', fee: '1' }, { upTo: '500', fee: 10 }], 'lead', fail)).toEqual([{ upTo: 500, fee: 10 }, { upTo: null, fee: 1 }])
  })
})

describe('contact details in free text', () => {
  it.each([
    'call me 9876543210', 'my no is 98765 43210', '+91-98765-43210', '(987) 654-3210', '९८७६५४३२१०',
    'nine eight seven six five four three two one zero', 'mail a.b@gmail.com', 'pay rahul@okaxis', 'wa.me/919876543210',
  ])('finds %s', (text) => {
    expect(hasContact(text)).toBe(true)
    expect(redactContacts(text)).toContain('[hidden]')
  })
  it.each(['screen 12000, battery 1500', 'iPhone 14 Pro 256 GB bought in 2023', 'two or three days', 'price 45000 final'])('leaves %s alone', (text) => {
    expect(hasContact(text)).toBe(false)
  })
  it('catches a number sent in pieces', () => {
    expect(splitNumber(['hello', '98765'], '43210')).toBe(true)
    expect(splitNumber(['hello'], '43210')).toBe(false)
    expect(splitNumber(['98765'], 'ok thanks')).toBe(false)
  })
})
