import { describe, it, expect } from 'vitest'
import { lineAdvance, resolvePartial } from '../../src/modules/partial-payment/partial-payment.service.js'

const db = (rules) => async () => ({ rows: rules })

describe('partial payment', () => {
  it('percent: 10% of a 1000 line', () => {
    expect(lineAdvance({ enabled: true, type: 'PERCENT', value: 10 }, 1000, 1)).toBe(100)
  })
  it('flat is per unit and capped at the line total', () => {
    expect(lineAdvance({ enabled: true, type: 'FLAT', value: 100 }, 1000, 3)).toBe(300)
    expect(lineAdvance({ enabled: true, type: 'FLAT', value: 600 }, 1000, 3)).toBe(1000)
  })
  it('disabled or zero rule gives no advance', () => {
    expect(lineAdvance({ enabled: false, type: 'PERCENT', value: 10 }, 1000, 1)).toBe(0)
    expect(lineAdvance(undefined, 1000, 1)).toBe(0)
  })
  it('1000 headphone @10% -> pay 100 now, rest on delivery; unruled lines pay in full', async () => {
    const items = [
      { shopProductId: 'a', name: 'H', total: 1000, quantity: 1 },
      { shopProductId: 'b', name: 'C', total: 200, quantity: 1 },
    ]
    const r = await resolvePartial(items, 1230, { db: db([{ id: 'a', partial_payment_enabled: true, partial_type: 'PERCENT', partial_value: '10' }]) })
    expect(r.available).toBe(true)
    expect(r.payNow).toBe(300) // 100 + 200 unruled line paid in full
    expect(r.payOnDelivery).toBe(930) // includes fees on delivery
  })
  it('unavailable when no product has a rule', async () => {
    const r = await resolvePartial([{ shopProductId: 'a', name: 'H', total: 1000, quantity: 1 }], 1000, { db: db([]) })
    expect(r.available).toBe(false)
  })
})
