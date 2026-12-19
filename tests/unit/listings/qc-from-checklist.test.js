import { describe, expect, it } from 'vitest'
import { SECTIONS } from '../../../src/modules/sell-requests/qc-checklist.js'
import { defectsOf, normalizeQc, qcFromChecklist, scoreOf } from '../../../src/modules/listing-units/units.qc.js'

/** Every check answered with its first "good" option. */
const good = (over = {}) => {
  const a = {}
  for (const s of SECTIONS) for (const c of s.checks) a[c.key] = (c.options.find((o) => o.ok === true) || c.options[0]).value
  return { ...a, ...over }
}

describe('qcFromChecklist (visual checklist → per-device v2 QC)', () => {
  it('an all-good phone maps to a flawless v2 QC that the old validator accepts', () => {
    const qc = qcFromChecklist(good(), 91, 'Looks new')
    expect(qc).toMatchObject({ version: 2, battery: { health: 91 }, screen: { lcd: 'WORKING', condition: 'FLAWLESS' }, physical: { body: 'LIKE_NEW', back: 'LIKE_NEW', frame: 'STRAIGHT' }, notes: 'Looks new' })
    expect(Object.values(qc.functional).every((v) => v === 'PASS' || v === 'NA')).toBe(true)
    expect(normalizeQc(qc)).toEqual(qc)
    expect(scoreOf(qc)).toBe(100)
    expect(defectsOf(qc)).toBe(0)
  })

  it('maps the screen: deep scratches → visible, display faults count towards the LCD state', () => {
    expect(qcFromChecklist(good({ screen_glass: 'MAJOR_SCRATCHES' }), 90).screen.condition).toBe('VISIBLE_SCRATCHES')
    expect(qcFromChecklist(good({ screen_glass: 'CRACKED' }), 90).screen.condition).toBe('CRACKED')
    expect(qcFromChecklist(good({ white_lines: 'FAIL' }), 90).screen.lcd).toBe('MINOR_DEFECT')
    expect(qcFromChecklist(good({ white_lines: 'FAIL', dead_pixels: 'FAIL' }), 90).screen.lcd).toBe('DEFECTIVE')
  })

  it('maps the body: damaged → dented, back panel and frame faults', () => {
    const qc = qcFromChecklist(good({ body_condition: 'DAMAGED', back_panel: 'FAIL', frame: 'FAIL' }), 90)
    expect(qc.physical).toEqual({ body: 'DENTED', back: 'DENTED', frame: 'BENT' })
    expect(qcFromChecklist(good({ body_condition: 'FAIR' }), 90).physical.body).toBe('FAIR')
  })

  it('maps the functions: cameras need both lenses, biometric needs either, SIM comes from sim_network', () => {
    const f = (over) => qcFromChecklist(good(over), 90).functional
    expect(f({ rear_camera: 'FAIL' }).cameras).toBe('FAIL')
    expect(f({ front_camera: 'FAIL' }).cameras).toBe('FAIL')
    expect(f({ fingerprint: 'FAIL', face_unlock: 'PASS' }).biometric).toBe('PASS')
    expect(f({ fingerprint: 'FAIL', face_unlock: 'FAIL' }).biometric).toBe('FAIL')
    expect(f({ fingerprint: 'NA', face_unlock: 'NA' }).biometric).toBe('NA')
    expect(f({ sim_network: 'FAIL' }).sim_tray).toBe('FAIL')
    expect(f({ audio_jack: 'NA' }).audio_jack).toBe('NA')
    expect(f({ wifi: 'FAIL', gps: 'FAIL' })).toMatchObject({ wifi: 'FAIL', gps: 'FAIL' })
    // a failed function lowers the score
    expect(scoreOf(qcFromChecklist(good({ wifi: 'FAIL' }), 90))).toBeLessThan(100)
  })

  it('refuses a locked phone with DEVICE_LOCKED', () => {
    for (const k of ['icloud_lock', 'google_lock']) {
      expect(() => qcFromChecklist(good({ [k]: 'FAIL' }), 90)).toThrow(/Remove the iCloud \/ Google account/)
      try { qcFromChecklist(good({ [k]: 'FAIL' }), 90) } catch (e) { expect(e).toMatchObject({ code: 'DEVICE_LOCKED', statusCode: 422 }) }
    }
  })

  it('refuses an incomplete checklist, an unknown answer and a bad battery', () => {
    const a = good(); delete a.wifi
    expect(() => qcFromChecklist(a, 90)).toThrow(/Wi-Fi/)
    expect(() => qcFromChecklist(good({ wifi: 'MAYBE' }), 90)).toThrow()
    expect(() => qcFromChecklist(good(), 30)).toThrow(/Battery health/)
    expect(() => qcFromChecklist(null, 90)).toThrow()
  })
})
