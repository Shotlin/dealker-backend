import { query } from '../../config/database.js'

const r2 = (n) => Number(Number(n).toFixed(2))

/** Advance for one cart line. PERCENT: pct of the line total. FLAT: amount per unit. Never above the line total. */
export function lineAdvance(rule, lineTotal, quantity) {
  if (!rule?.enabled || !(rule.value > 0)) return 0
  const raw = rule.type === 'FLAT' ? rule.value * quantity : (lineTotal * rule.value) / 100
  return r2(Math.min(lineTotal, raw))
}

/**
 * Resolve partial payment for a cart. Single source of truth for the bill summary AND placeOrder,
 * so the amount shown is always the amount charged.
 * Lines with no rule are paid in full upfront; delivery/platform fees are collected on delivery.
 * items: [{ shopProductId, name, total, quantity }]; payable: the bill total after discounts/wallet.
 */
export async function resolvePartial(items, payable, { db = query } = {}) {
  const ids = [...new Set(items.map((i) => i.shopProductId).filter(Boolean))]
  const rules = new Map()
  if (ids.length) {
    const res = await db(
      `SELECT id, cod_eligible, partial_payment_enabled, partial_type, partial_value FROM shop_products WHERE id = ANY($1::uuid[])`, [ids])
    for (const x of res?.rows ?? []) rules.set(x.id, { codOk: x.cod_eligible !== false, enabled: x.partial_payment_enabled, type: x.partial_type, value: Number(x.partial_value) })
  }
  let advance = 0
  let anyRule = false
  // Products whose vendor switched Cash on Delivery off: no COD, and no partial (the balance is cash on delivery).
  const codBlocked = [...new Set(items.filter((i) => rules.get(i.shopProductId)?.codOk === false).map((i) => i.name))]
  const lines = items.map((it) => {
    const rule = rules.get(it.shopProductId)
    const adv = lineAdvance(rule, Number(it.total), Number(it.quantity))
    if (adv > 0) anyRule = true
    const payNow = adv > 0 ? adv : Number(it.total)
    advance += payNow
    return { shopProductId: it.shopProductId, name: it.name, total: r2(it.total), payNow: r2(payNow), payOnDelivery: r2(it.total - payNow),
      type: adv > 0 ? rule.type : null, value: adv > 0 ? rule.value : null }
  })
  advance = r2(advance)
  const available = anyRule && advance > 0 && advance < payable && codBlocked.length === 0
  return { codBlocked, available, payNow: available ? advance : 0, payOnDelivery: available ? r2(payable - advance) : 0, items: lines }
}

/**
 * Advance an auction winner pays now. Same rule shape as a product: PERCENT of the amount due, or FLAT per unit
 * (capped at the amount due). Returns null when partial does not apply (switched off, no value, or the advance would be
 * under ₹1 or not less than the amount due).
 * a: auction row ({ partial_payment_enabled, partial_type, partial_value, quantity }).
 */
export function auctionAdvance(a, amountDue) {
  const due = Number(amountDue)
  const value = Number(a?.partial_value)
  if (!a?.partial_payment_enabled || !(value > 0) || !(due > 0)) return null
  const raw = a.partial_type === 'FLAT' ? Math.min(value * Number(a.quantity || 1), due) : (due * value) / 100
  const advance = r2(raw)
  if (!(advance >= 1) || !(advance < due)) return null
  return { advance, balance: r2(due - advance) }
}
