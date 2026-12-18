import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CHECKS } from '../../../src/modules/sell-requests/qc-checklist.js'
import { assertFullCheck } from '../../../src/modules/sell-requests/valuation.js'

const ELSEWHERE = ['icloud_lock', 'google_lock', 'screen_glass', 'body_condition', 'fingerprint', 'face_unlock', 'rear_camera', 'front_camera', 'box', 'charger', 'bill']
const full = () => Object.fromEntries(Object.values(CHECKS).filter((c) => c.self && !ELSEWHERE.includes(c.key)).map((c) => [c.key, c.options[0].value]))

describe('full phone check is required to sell', () => {
  let prev
  beforeEach(() => { prev = process.env.SELL_FULL_CHECK_REQUIRED; process.env.SELL_FULL_CHECK_REQUIRED = 'true' })
  afterEach(() => { process.env.SELL_FULL_CHECK_REQUIRED = prev })

  it('rejects a request with no full check', () => {
    expect(() => assertFullCheck({})).toThrow(/Finish the full phone check first/)
    expect(() => assertFullCheck({ selfCheck: {} })).toThrow(/Finish the full phone check first/)
  })

  it('names how many questions are left', () => {
    const a = full()
    delete a[Object.keys(a)[0]]
    expect(() => assertFullCheck({ selfCheck: a })).toThrow(/1 question left/)
  })

  it('accepts a complete check', () => {
    expect(() => assertFullCheck({ selfCheck: full() })).not.toThrow()
  })

  it('can be switched off', () => {
    process.env.SELL_FULL_CHECK_REQUIRED = 'false'
    expect(() => assertFullCheck({})).not.toThrow()
  })
})
