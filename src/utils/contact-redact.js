/**
 * Finds and removes contact details typed into free text (chat, descriptions, notes) before a vendor
 * has paid the lead fee. Catches phone numbers (also spaced, dashed, in Indian scripts or spelled out),
 * e-mail addresses, UPI ids and links. It cannot read numbers inside photos, videos or voice notes.
 *
 * @module utils/contact-redact
 */
const HIDDEN = '[hidden]'

const DIGIT_BASES = [0x0966, 0x09E6, 0x0A66, 0x0AE6, 0x0B66, 0x0BE6, 0x0C66, 0x0CE6, 0x0D66, 0xFF10]
/** Indian-script and full-width digits become 0-9 (same length, so positions do not move). */
const latinDigits = (s) => s.replace(/[०-९০-৯੦-੯૦-૯୦-୯௦-௯౦-౯೦-೯൦-൯０-９]/g, (c) => {
  const code = c.charCodeAt(0)
  const base = DIGIT_BASES.find((b) => code >= b && code <= b + 9)
  return base == null ? c : String(code - base)
})

const WORD = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|shunya|ek|do|teen|char|chaar|paanch|panch|chhe|chah|saat|aath|nau|double|triple)'
const PATTERNS = [
  /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi,               // e-mail
  /[a-z0-9._-]{2,}@[a-z]{2,}\b/gi,                          // UPI id
  /\b(?:https?:\/\/|www\.|wa\.me\/|t\.me\/)\S+/gi,          // links
  /\+?\d(?:[\s\-.()_*|]{0,3}\d){9,}/g,                      // 10 or more digits
  new RegExp(`\\b${WORD}(?:[\\s,.\\-]+${WORD}){6,}\\b`, 'gi'), // spelled out
]

export function redactContacts(text) {
  if (!text) return text
  const source = String(text)
  const normal = latinDigits(source)
  const spans = []
  for (const re of PATTERNS) for (const m of normal.matchAll(re)) spans.push([m.index, m.index + m[0].length])
  if (!spans.length) return source
  spans.sort((a, b) => a[0] - b[0])
  let out = ''; let at = 0
  for (const [from, to] of spans) {
    if (from < at) { at = Math.max(at, to); continue }
    out += source.slice(at, from) + HIDDEN
    at = to
  }
  return out + source.slice(at)
}

export const hasContact = (text) => !!text && redactContacts(text) !== String(text)

/** A number split over several messages: joins the sender's recent mostly-digit lines with the new one. */
export function splitNumber(recent, next) {
  const digits = (s) => latinDigits(String(s ?? '')).replace(/\D/g, '')
  const mostlyDigits = (s) => { const t = String(s ?? '').replace(/[\s\-.()+]/g, ''); return t.length > 0 && digits(t).length >= 3 && digits(t).length / t.length > 0.7 }
  if (!mostlyDigits(next)) return false
  let all = digits(next)
  for (let i = recent.length - 1; i >= 0 && mostlyDigits(recent[i]); i--) all = digits(recent[i]) + all
  return all.length >= 10 && all.length > digits(next).length
}
