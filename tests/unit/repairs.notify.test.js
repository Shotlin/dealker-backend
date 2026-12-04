import { describe, expect, it } from 'vitest'
import { COPY, repairDeepLink } from '../../src/modules/repairs/repairs.notify.js'
import { newRequestAlert } from '../../src/modules/repairs/repairs.market.js'
import { resolveAlertProfile } from '../../src/utils/alert-profiles.js'

describe('repair notifications', () => {
  const req = { id: 'r1', customer_name: 'Asha Rao', customer_phone: '9876543210', customer_pincode: '700001', pickup_address: '12 Lake Road' }

  it('tells a nearby shop who and what, never the phone or address', () => {
    const a = newRequestAlert(req, [{ brand: 'Xiaomi', model: '15 Ultra', problem_category: 'SCREEN' }], 2.3)
    expect(a.title).toBe('New repair request: Xiaomi 15 Ultra')
    expect(a.body).toContain('Asha')
    expect(a.data).toMatchObject({ requestId: 'r1', event: 'repair:new_request' })
    expect(JSON.stringify(a)).not.toMatch(/9876543210|Lake Road|Rao/)
  })

  it('counts devices on a bulk request', () => {
    expect(newRequestAlert(req, [{}, {}, {}], null).title).toBe('New repair request: 3 devices')
  })

  it('sends a quote notification to the quotes page', () => {
    expect(repairDeepLink('OFFER_RECEIVED', 'r1')).toBe('/repair/r1/quotes')
    expect(repairDeepLink('MESSAGE', 'r1')).toBe('/repair/r1/chat')
    expect(repairDeepLink('ACCEPTED', 'r1')).toBe('/repair/r1')
    expect(COPY.OFFER_RECEIVED({ code: 'REP-1' }, { shop: 'FixIt', total: 1500 }).body).toContain('FixIt quoted ₹1,500')
  })
})

describe('repair alert sound', () => {
  it('rings the repair sound for the requester as well as the shop', () => {
    for (const app of ['customer', 'vendor', ['customer', 'vendor']]) {
      expect(resolveAlertProfile({ app, type: 'REPAIR' })).toEqual({ channelId: 'vendor_repairs', sound: 'repair_alert' })
    }
  })
})
