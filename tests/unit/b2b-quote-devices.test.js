import { describe, it, expect, vi } from 'vitest'
import { quoteDevicePrices, sumDevicePrices, validateQuoteDevices } from '../../src/modules/b2b/quote-devices.js'

describe('quoted devices', () => {
  it('accepts one individually inspected available device', async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 1 })
    await expect(validateQuoteDevices({ query }, 'listing', 'seller', 1, [7])).resolves.toBeUndefined()
    expect(query.mock.calls[0][0]).toContain('u.auto_filled=FALSE')
    expect(query.mock.calls[0][1]).toEqual(['listing', 'seller', [7], 1])
  })
  it('rejects a batch exceeding the available inspected stock', async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 1 })
    await expect(validateQuoteDevices({ query }, 'listing', 'seller', 2, [7, 8])).rejects.toMatchObject({ code: 'QC_INCOMPLETE' })
  })
  it('rejects duplicate device numbers', async () => {
    await expect(validateQuoteDevices({ query: vi.fn() }, 'listing', 'seller', 2, [7, 7])).rejects.toMatchObject({ code: 'DEVICE_SELECTION' })
  })
  it('rejects quantity-only quotes before querying inventory', async () => {
    await expect(validateQuoteDevices({ query: vi.fn() }, null, 'seller', 1, undefined)).rejects.toMatchObject({ code: 'DEVICE_SELECTION' })
  })
})

describe('device prices', () => {
  it('matches prices to devices and keeps award order with exact paise totals', () => {
    const prices = quoteDevicePrices([2, 1], [{ unitNo: 1, unitPrice: 0.2 }, { unitNo: 2, unitPrice: 0.1 }])
    expect(prices.map((d) => d.unit_no)).toEqual([2, 1])
    expect(sumDevicePrices(prices)).toBe(0.3)
  })

  it.each([
    [],
    [{ unitNo: 1, unitPrice: 10 }, { unitNo: 1, unitPrice: 20 }],
    [{ unitNo: 1, unitPrice: 10 }, { unitNo: 3, unitPrice: 20 }],
    [{ unitNo: 1, unitPrice: 10.001 }, { unitNo: 2, unitPrice: 20 }],
    [{ unitNo: 1, unitPrice: 0 }, { unitNo: 2, unitPrice: 20 }],
    [{ unitNo: 1, unitPrice: 9_999_999_999 }, { unitNo: 2, unitPrice: 20 }],
  ].map((prices) => [prices]))('rejects incomplete or invalid pricing (%j)', (prices) => {
    expect(() => quoteDevicePrices([1, 2], prices)).toThrow(expect.objectContaining({ code: 'DEVICE_PRICE' }))
  })
})
