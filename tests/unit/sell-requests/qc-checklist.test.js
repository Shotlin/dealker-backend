import { describe, expect, it } from 'vitest'
import { CHECKS, catalogue, derive, lockedAccounts, normalizeChecklist, normalizeSelfCheck, reportOf } from '../../../src/modules/sell-requests/qc-checklist.js'
import { parseQa, qaFromInspection, valuate } from '../../../src/modules/sell-requests/valuation.js'

const allGood = () => Object.fromEntries(Object.values(CHECKS).map((c) => [c.key, c.options[0].value]))
const declared = { ageMonths: 12, screenScratches: 'NONE', bodyDents: false, screenReplaced: false, skinReplaced: false, billAvailable: true, boxAvailable: true, chargerAvailable: true, batteryHealth: 95, powersOn: true }
const price = (qa) => valuate(10000, qa)
const inspected = (answers, base = declared) => price(qaFromInspection(base, derive(answers)))

describe('sell QC checklist', () => {
  it('has unique keys, an icon and a good answer for every check', () => {
    const checks = catalogue().sections.flatMap((s) => s.checks)
    expect(new Set(checks.map((c) => c.key)).size).toBe(checks.length)
    for (const c of checks) {
      expect(c.icon).toBeTruthy()
      expect(c.options[0].ok).toBe(true)
    }
  })

  it('requires every check and rejects unknown keys and values', () => {
    expect(() => normalizeChecklist(allGood())).not.toThrow()
    const { touch: _t, ...missing } = allGood()
    expect(() => normalizeChecklist(missing)).toThrow(/Touch/)
    expect(() => normalizeChecklist({ ...allGood(), touch: 'MAYBE' })).toThrow(/Touch/)
    expect(() => normalizeChecklist({ ...allGood(), constructor: 'PASS' })).toThrow(/Unknown/)
    expect(() => normalizeSelfCheck({ proximity_sensor: 'PASS' })).toThrow(/Unknown/)
  })

  it('derives the short-form fields used by pricing', () => {
    expect(derive(allGood())).toMatchObject({ screenCondition: 'FLAWLESS', physicalCondition: 'EXCELLENT' })
    expect(derive({ ...allGood(), green_lines: 'FAIL' }).screenCondition).toBe('DEAD_PIXELS')
    expect(derive({ ...allGood(), screen_glass: 'CRACKED', white_lines: 'FAIL' }).screenCondition).toBe('CRACKED')
    expect(derive({ ...allGood(), back_panel: 'FAIL' }).physicalCondition).toBe('POOR')
    expect(derive({ ...allGood(), audio_jack: 'NA' }).functionality).not.toHaveProperty('audioJack')
  })

  it('prices faults found at inspection', () => {
    expect(inspected(allGood()).value).toBe(price(declared).value)
    expect(inspected({ ...allGood(), water_damage: 'FAIL' }).deductions).toContainEqual({ label: 'Water damage', pct: 30 })
    // a dead power button is not a dead phone
    const button = inspected({ ...allGood(), power_button: 'FAIL' }).deductions
    expect(button).toContainEqual({ label: 'Power button not working', pct: 8 })
    expect(button.map((d) => d.label)).not.toContain('Device does not power on')
    expect(inspected({ ...allGood(), powers_on: 'FAIL' }).deductions.map((d) => d.label)).toContain('Device does not power on')
  })

  it('counts what the seller self-reported once: quoted lower, then not cut again at inspection', () => {
    const qa = parseQa({ ...declared, selfCheck: { green_lines: 'FAIL', touch: 'PASS' } })
    expect(price(qa).value).toBeLessThan(price(declared).value)
    expect(inspected({ ...allGood(), green_lines: 'FAIL' }, qa).value).toBe(price(qa).value)
    // a self-check never improves on the other answers
    const scratched = parseQa({ ...declared, screenScratches: 'MAJOR', selfCheck: { screen_glass: 'FLAWLESS' } })
    expect(price(scratched).deductions.map((d) => d.label)).toContain('Major screen scratches')
    expect(() => parseQa({ ...declared, selfCheck: { nope: 'PASS' } })).toThrow(/Unknown/)
  })

  it('flags account locks and reports what the seller said', () => {
    expect(lockedAccounts({ icloud_lock: 'FAIL', google_lock: 'NA' })).toEqual(['iCloud / Find My'])
    const r = reportOf({ ...allGood(), wifi: 'FAIL' }, { declared: { wifi: 'PASS' } })
    expect(r.failed).toBe(1)
    expect(r.sections.flatMap((s) => s.items).find((i) => i.key === 'wifi')).toMatchObject({ ok: false, value: 'Not working', sellerSaid: 'Working', sellerOk: true })
  })
})
