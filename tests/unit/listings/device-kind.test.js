import { describe, it, expect } from 'vitest'
import { deviceKind } from '../../../src/modules/listings/listings.service.js'

const kind = (product_type, name = 'Something', cat = '') => deviceKind({ name, specifications: { product_type } }, cat)

describe('deviceKind: category-based types from the vendor app', () => {
  it('built-in types', () => {
    expect(kind('mobile')).toBe('IMEI')
    expect(kind('tablet')).toBe('IMEI')
    expect(kind('laptop')).toBe('DEVICE')
    expect(kind('accessories')).toBe('ACCESSORY')
  })
  it('phone / tablet categories need the per-device IMEI flow even when the category name says "tablet"', () => {
    for (const t of ['mobiles-tablets', 'mobiles', 'smartphones', 'smart-phones', 'phones', 'tablets']) {
      expect(kind(t, 'iPhone 13', 'Mobiles & Tablets')).toBe('IMEI')
    }
  })
  it('parts, watches, audio and chargers are not phones', () => {
    expect(kind('mobile-parts', 'Display', 'Mobile Parts')).toBe('ACCESSORY')
    expect(kind('chargers-power-banks', 'Charger', 'Chargers')).toBe('ACCESSORY')
    expect(kind('smart-watches', 'Galaxy Watch', 'Smart Watches')).toBe('DEVICE')
    expect(kind('headphones-earbuds', 'Buds', 'Headphones & Earbuds')).toBe('DEVICE')
    expect(kind('speakers-soundbars', 'Soundbar', 'Speakers')).toBe('DEVICE')
  })
})
