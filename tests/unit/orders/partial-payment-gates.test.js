import { describe, it, expect } from 'vitest'
import { hasPaidOnline, sellerCanAct } from '../../../src/utils/payment-state.js'
import { nextAction } from '../../../src/modules/vendor-orders/vendor-orders.service.js'

const row = (payment_status, raw_status = 'ORDER_PLACED', payment_method = 'ONLINE') => ({ kind: 'PRODUCT', raw_status, payment_status, payment_method })

describe('partial payment lets the seller act', () => {
  it('offers Accept once the advance is paid', () => {
    expect(nextAction(row('PARTIALLY_PAID'))?.key).toBe('confirm')
  })
  it('still waits while nothing is paid', () => {
    expect(nextAction(row('PENDING'))).toBeNull()
    expect(nextAction(row('FAILED'))).toBeNull()
  })
  it('keeps paid and COD behaviour', () => {
    expect(sellerCanAct(row('PAID'))).toBe(true)
    expect(sellerCanAct(row('PENDING', 'ORDER_PLACED', 'COD'))).toBe(true)
    expect(hasPaidOnline('PENDING')).toBe(false)
  })
})
