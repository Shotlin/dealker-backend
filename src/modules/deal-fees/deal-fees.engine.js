/**
 * Pure fee maths: price slabs for the lead fee and the commission. No I/O.
 *
 * Slabs are checked from the smallest limit upwards; `upTo: null` means "everything above".
 * An amount above every limit uses the last slab.
 *
 * @module modules/deal-fees/deal-fees.engine
 */
const paise = (n) => Math.round(Number(n || 0) * 100)
const rupees = (p) => Math.round(p) / 100

export function pickSlab(slabs, amount) {
  const sorted = [...(slabs || [])].sort((a, b) => (a.upTo ?? Infinity) - (b.upTo ?? Infinity))
  return sorted.find((s) => s.upTo == null || Number(amount) <= Number(s.upTo)) ?? sorted[sorted.length - 1] ?? null
}

/** Lead fee for one deal; with `deviceAmounts` (bulk repair) one slab fee per device, then the cap. */
export function leadFee(slabs, amount, { deviceAmounts = null, cap = null } = {}) {
  const one = (a) => paise(pickSlab(slabs, a)?.fee ?? 0)
  let total = deviceAmounts?.length ? deviceAmounts.reduce((sum, a) => sum + one(a), 0) : one(amount)
  if (cap != null) total = Math.min(total, paise(cap))
  return rupees(total)
}

export function commissionFor(slabs, amount) {
  if (!(Number(amount) > 0)) return 0
  const s = pickSlab(slabs, amount)
  if (!s) return 0
  const p = s.type === 'FLAT' ? Math.min(paise(s.value), paise(amount)) : Math.round(paise(amount) * Number(s.value) / 100)
  return rupees(p)
}

export const commissionTotal = (slabs, amounts) => rupees(amounts.reduce((sum, a) => sum + paise(commissionFor(slabs, a)), 0))

/** Split `total` over the devices in proportion to what each was quoted (discount / common lines included). */
export function scaleTo(total, amounts) {
  const sum = amounts.reduce((s, a) => s + Number(a), 0)
  if (!amounts.length) return [Number(total)]
  return amounts.map((a) => rupees(sum > 0 ? Math.round(paise(total) * Number(a) / sum) : Math.round(paise(total) / amounts.length)))
}

/** Per-device amounts from repair offer lines: lines without a device are shared in proportion. */
export function deviceAmounts(items, lines, total) {
  const own = Object.fromEntries(items.map((i) => [i.id, 0]))
  for (const l of lines || []) if (l.itemId && own[l.itemId] != null) own[l.itemId] += Number(l.qty ?? 1) * Number(l.unitPrice ?? 0)
  const ids = Object.keys(own)
  const shared = scaleTo(total, ids.map((id) => Math.max(0, own[id])))
  return Object.fromEntries(ids.map((id, i) => [id, shared[i] ?? 0]))
}

export function cleanSlabs(raw, kind, fail) {
  if (!Array.isArray(raw) || raw.length > 20) throw fail(`Add between 0 and 20 price slabs`)
  const out = raw.map((s) => {
    const upTo = s.upTo === null || s.upTo === undefined || s.upTo === '' ? null : Number(s.upTo)
    if (upTo !== null && !(upTo > 0 && upTo <= 100_000_000)) throw fail('Each price limit must be above zero (leave the last one empty)')
    const value = Number(kind === 'lead' ? s.fee : s.value)
    if (!Number.isFinite(value) || value < 0 || value > 1_000_000 || Math.abs(Math.round(value * 100) / 100 - value) > 1e-9) throw fail('Amounts must be zero or more, with at most 2 decimals')
    if (kind === 'lead') {
      if (value > 0 && value < 1) throw fail('A lead fee must be ₹0 (free) or at least ₹1')
      return { upTo, fee: value }
    }
    const type = s.type === 'FLAT' ? 'FLAT' : 'PERCENT'
    if (type === 'PERCENT' && value > 100) throw fail('A percentage cannot be above 100')
    return { upTo, type, value }
  })
  const limits = out.map((s) => s.upTo ?? Infinity)
  if (new Set(limits).size !== limits.length) throw fail('Two slabs have the same price limit')
  return out.sort((a, b) => (a.upTo ?? Infinity) - (b.upTo ?? Infinity))
}
