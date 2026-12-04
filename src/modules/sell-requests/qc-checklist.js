/**
 * Device inspection checklist for sell/exchange requests — the single source of truth.
 * Pure functions, no I/O. Both apps render the catalogue and the report from here.
 *
 * Every check is one question with a fixed set of answers; `ok` is true (good), false (problem)
 * or null (not applicable). `self` marks checks the seller can answer about their own phone.
 *
 * @module modules/sell-requests/qc-checklist
 */
export const CHECKLIST_VERSION = 1

export class ChecklistError extends Error {}

const opt = (value, label, ok) => ({ value, label, ok })
const NA = opt('NA', 'Not on this phone', null)
const works = (key, label, hint, { na = false, self = true, icon = key } = {}) => ({
  key, label, hint, icon, self, options: [opt('PASS', 'Working', true), opt('FAIL', 'Not working', false), ...(na ? [NA] : [])],
})
const clean = (key, label, hint, good, bad, { self = true, icon = key, na = false } = {}) => ({
  key, label, hint, icon, self, options: [opt('PASS', good, true), opt('FAIL', bad, false), ...(na ? [NA] : [])],
})
const graded = (key, label, hint, options, { icon = key } = {}) => ({ key, label, hint, icon, self: true, options })

export const SECTIONS = Object.freeze([
  { key: 'locks', title: 'Account locks', checks: [
    clean('icloud_lock', 'iCloud / Find My', 'Settings → tap the name at the top. No Apple ID may be signed in.', 'Signed out', 'Still locked', { na: true }),
    clean('google_lock', 'Google account lock', 'Settings → Accounts. Remove every Google and brand account.', 'Removed', 'Still signed in', { na: true }),
  ] },
  { key: 'display', title: 'Screen and display', checks: [
    graded('screen_glass', 'Screen glass', 'Look at the glass under bright light.', [
      opt('FLAWLESS', 'Flawless', true), opt('MINOR_SCRATCHES', 'Light scratches', false), opt('MAJOR_SCRATCHES', 'Deep scratches', false), opt('CRACKED', 'Cracked', false)]),
    clean('white_lines', 'White lines', 'Open a plain black and a plain grey picture full screen.', 'No lines', 'White lines seen'),
    clean('green_lines', 'Green or pink lines', 'Open a plain white and a plain black picture at full brightness.', 'No lines', 'Coloured lines seen'),
    clean('dead_pixels', 'Dead pixels', 'Check red, green, blue, white and black full screen.', 'None', 'Dead pixels seen'),
    clean('display_spots', 'Spots, patches or burn-in', 'Look for yellow patches, dark spots or ghost images on a white screen.', 'None', 'Spots or burn-in'),
    clean('display_original', 'Original display', 'Check Settings → About for a part warning; look for lifted edges or odd colours.', 'Original', 'Changed / non-original', { self: true }),
  ] },
  { key: 'controls', title: 'Touch and buttons', checks: [
    works('touch', 'Touch', 'Drag a finger over every part of the screen, edges and corners too.'),
    works('volume_buttons', 'Volume buttons', 'Press volume up and down; the volume bar must move.'),
    works('power_button', 'Power button', 'Lock and unlock the screen a few times.'),
    works('other_buttons', 'Silent switch and other keys', 'Mute switch, action, home or assistant key.', { na: true }),
  ] },
  { key: 'battery', title: 'Power and battery', checks: [
    works('powers_on', 'Powers on', 'Restart the phone; it must boot to the home screen.'),
    works('charging_port', 'Charging port', 'Plug in a charger; charging must start and the cable must sit firmly.'),
    clean('battery_body', 'Battery swelling or heating', 'Look for a lifted screen or back, and unusual heat.', 'Normal', 'Swollen or heating'),
  ] },
  { key: 'camera', title: 'Cameras', checks: [
    works('rear_camera', 'Back cameras', 'Take a photo with every lens; check focus, spots and shaking.'),
    works('front_camera', 'Front camera', 'Take a selfie and check it is clear.'),
    works('flash', 'Flash / torch', 'Turn the torch on.', { na: true }),
  ] },
  { key: 'audio', title: 'Sound', checks: [
    works('speaker', 'Loudspeaker', 'Play music at full volume; no crackle.'),
    works('earpiece', 'Earpiece', 'Make a call and listen at the ear.'),
    works('microphone', 'Microphone', 'Record a voice note and play it back; also try speakerphone.'),
    works('audio_jack', 'Headphone jack', 'Plug in wired earphones.', { na: true }),
  ] },
  { key: 'security', title: 'Biometrics and sensors', checks: [
    works('fingerprint', 'Fingerprint', 'Add or use a fingerprint to unlock.', { na: true }),
    works('face_unlock', 'Face unlock', 'Set up or use face unlock.', { na: true }),
    works('proximity_sensor', 'Proximity sensor', 'During a call, cover the top: the screen must turn off.', { self: false }),
    works('motion_sensors', 'Auto-rotate and motion', 'Turn the phone sideways; the screen must rotate.'),
    works('vibrator', 'Vibration', 'Switch to vibrate mode or type with vibration on.'),
  ] },
  { key: 'network', title: 'SIM and connectivity', checks: [
    works('sim_network', 'SIM and calls', 'Insert a SIM; check signal and make a call (every SIM slot).'),
    works('wifi', 'Wi-Fi', 'Connect to a network and open a page.'),
    works('bluetooth', 'Bluetooth', 'Search for and pair a device.'),
    works('gps', 'GPS location', 'Open Maps; the blue dot must find you.'),
  ] },
  { key: 'body', title: 'Body and water damage', checks: [
    graded('body_condition', 'Sides and corners', 'Look for dents, scratches and paint wear.', [
      opt('LIKE_NEW', 'Like new', true), opt('GOOD', 'Light marks', false), opt('FAIR', 'Visible wear', false), opt('DAMAGED', 'Dents / broken', false)], { icon: 'body_condition' }),
    clean('back_panel', 'Back panel', 'Check the back glass or panel and camera glass.', 'Not broken', 'Cracked or broken'),
    clean('frame', 'Frame bent', 'Lay it flat and look along the sides.', 'Straight', 'Bent'),
    clean('water_damage', 'Water damage', 'Check the SIM-slot indicator (it turns red), fogged lens or rust in the port.', 'No sign', 'Signs of water'),
  ] },
  { key: 'accessories', title: 'Box, charger and bill', checks: [
    clean('box', 'Original box', 'The box IMEI must match the phone.', 'Available', 'Missing', { icon: 'box' }),
    clean('charger', 'Charger', 'Original or brand charger.', 'Available', 'Missing', { na: true }),
    clean('bill', 'Purchase bill', 'A valid bill or invoice.', 'Available', 'Missing'),
  ] },
])

export const CHECKS = Object.freeze(Object.fromEntries(SECTIONS.flatMap((s) => s.checks.map((c) => [c.key, c]))))
const LOCKS = ['icloud_lock', 'google_lock']

export const catalogue = () => ({ version: CHECKLIST_VERSION, sections: SECTIONS })

function answersOf(raw, allowed) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ChecklistError('Device checks must be a list of answers')
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    const c = Object.hasOwn(CHECKS, k) ? CHECKS[k] : null
    if (!c || (allowed && !allowed(c))) throw new ChecklistError(`Unknown device check: ${String(k).slice(0, 40)}`)
    if (!c.options.some((o) => o.value === v)) throw new ChecklistError(`Choose an answer for ${c.label}`)
    out[k] = v
  }
  return out
}

/** The inspector's checklist: every check must be answered. */
export function normalizeChecklist(raw) {
  const a = answersOf(raw)
  const missing = Object.values(CHECKS).filter((c) => !(c.key in a))
  if (missing.length) throw new ChecklistError(`Check ${missing[0].label}${missing.length > 1 ? ` (${missing.length} checks left)` : ''}`)
  return a
}

/** The seller's own answers: optional, and only for checks a seller can do. */
export const normalizeSelfCheck = (raw) => answersOf(raw, (c) => c.self)

export const lockedAccounts = (a = {}) => LOCKS.filter((k) => a[k] === 'FAIL').map((k) => CHECKS[k].label)

// camelCase names: qaFromInspection turns them into deduction labels ("volumeButtons" → "Volume buttons not working").
const FUNCTIONAL = {
  touch: 'touch', volume_buttons: 'volumeButtons', power_button: 'powerButton', other_buttons: 'otherButtons', powers_on: 'powersOn',
  charging_port: 'chargingPort', battery_body: 'batteryBody', rear_camera: 'rearCamera', front_camera: 'frontCamera', flash: 'flash',
  speaker: 'speaker', earpiece: 'earpiece', microphone: 'microphone', audio_jack: 'audioJack', fingerprint: 'fingerprint',
  face_unlock: 'faceUnlock', proximity_sensor: 'proximitySensor', motion_sensors: 'motionSensors', vibrator: 'vibrator',
  sim_network: 'simNetwork', wifi: 'wifi', bluetooth: 'bluetooth', gps: 'gps',
}
const DISPLAY_FAULTS = ['white_lines', 'green_lines', 'dead_pixels', 'display_spots']

/**
 * The short-form fields the rest of the QC / pricing flow works with, from any (even partial) set of answers.
 * A field is only present when the answers say something about it.
 */
export function derive(a = {}) {
  const out = {}
  const has = (...k) => k.some((x) => x in a)
  if (has('screen_glass', ...DISPLAY_FAULTS)) {
    out.screenCondition = a.screen_glass === 'CRACKED' ? 'CRACKED'
      : DISPLAY_FAULTS.some((k) => a[k] === 'FAIL') ? 'DEAD_PIXELS'
        : ['MINOR_SCRATCHES', 'MAJOR_SCRATCHES'].includes(a.screen_glass) ? a.screen_glass : 'FLAWLESS'
  }
  if (has('body_condition', 'back_panel', 'frame')) {
    out.physicalCondition = a.frame === 'FAIL' || a.back_panel === 'FAIL' || a.body_condition === 'DAMAGED' ? 'POOR'
      : a.body_condition === 'FAIR' ? 'FAIR' : a.body_condition === 'GOOD' ? 'GOOD' : 'EXCELLENT'
  }
  out.functionality = Object.fromEntries(Object.entries(FUNCTIONAL).filter(([k]) => a[k] === 'PASS' || a[k] === 'FAIL').map(([k, n]) => [n, a[k] === 'PASS']))
  if (a.water_damage === 'FAIL') out.waterDamage = true
  if (a.display_original === 'FAIL') out.screenReplaced = true
  for (const [k, field] of [['box', 'boxAvailable'], ['charger', 'chargerAvailable'], ['bill', 'billAvailable']]) {
    if (a[k] === 'PASS' || a[k] === 'FAIL') out[field] = a[k] === 'PASS'
  }
  return out
}

/** Sections of {key,label,value,ok,icon} rows; with `declared`, rows also say what the seller reported. */
export function reportOf(answers, { declared } = {}) {
  const sections = []
  let passed = 0, failed = 0
  for (const s of SECTIONS) {
    const items = []
    for (const c of s.checks) {
      const o = c.options.find((x) => x.value === answers?.[c.key])
      if (!o) continue
      if (o.ok === true) passed++
      if (o.ok === false) failed++
      const said = c.options.find((x) => x.value === declared?.[c.key])
      items.push({ key: c.key, label: c.label, icon: c.icon, value: o.label, ok: o.ok, ...(said ? { sellerSaid: said.label, sellerOk: said.ok } : {}) })
    }
    if (items.length) sections.push({ key: s.key, title: s.title, items })
  }
  return { passed, failed, sections }
}
