/**
 * Quality recheck at the final check: the shop runs the repair checklist, prices any newly found problem,
 * and the requester approves or declines. No new status — the proposal and the answer are repair_events
 * (QC_RECHECK / QC_RECHECK_RESPONSE). Approval writes a new APPROVED quote (old lines + extras) and sends
 * the job back to IN_REPAIR; declining leaves it at QC_PENDING so the original repair can be delivered.
 */
import { query } from '../../config/database.js'
import { pingVendors } from '../../utils/vendor-live.js'
import { SECTIONS } from '../sell-requests/qc-checklist.js'
import { computeQuote, money } from './repairs.engine.js'
import { notifyRepair } from './repairs.notify.js'
import { claimRepairMedia } from './repairs.media.js'
import { RepairError, addEvent, creditCheck, getManage, getSettings, lock, moveTo, patch, text, tx } from './repairs.service.js'

// Account locks and box/charger/bill are resale checks, not repair checks.
const REPAIR_SECTIONS = SECTIONS.filter((s) => !['locks', 'accessories'].includes(s.key))
const CHECKS = new Map(REPAIR_SECTIONS.flatMap((s) => s.checks.map((c) => [c.key, c])))

const staff = (actor) => {
  if (actor.kind === 'CUSTOMER') throw new RepairError('FORBIDDEN', 'Only repair staff can do this', 403)
}
const add = (...n) => money.rupees(n.reduce((a, x) => a + money.paise(x), 0))

/** The latest recheck and where it stands, from the request's events (oldest first). */
export function recheckView(events) {
  const last = [...events].reverse().find((e) => e.kind === 'QC_RECHECK')
  if (!last) return null
  const m = last.meta || {}
  const answer = events.find((e) => e.kind === 'QC_RECHECK_RESPONSE' && Number(e.meta?.recheckId) === Number(last.id))
  const status = !m.lines?.length ? 'CLEAN' : !answer ? 'PENDING' : { APPROVE: 'APPROVED', DECLINE: 'DECLINED', WITHDRAW: 'WITHDRAWN' }[answer.meta.choice]
  // Once approved, each line says whether the requester took it. Answers without a list took everything.
  const taken = status === 'APPROVED' && answer.meta.approved ? new Set(answer.meta.approved) : null
  const lines = (m.lines ?? []).map((l) => (status === 'APPROVED' ? { ...l, approved: !taken || taken.has(l.extra) } : l))
  return { id: Number(last.id), at: last.created_at.toISOString(), status, checked: m.checked ?? 0, note: m.note ?? null, lines, totals: m.totals ?? null }
}

async function recheckOf(client, id) {
  const { rows } = await client.query(`SELECT * FROM repair_events WHERE request_id = $1 AND kind IN ('QC_RECHECK','QC_RECHECK_RESPONSE') ORDER BY id`, [id])
  return recheckView(rows)
}

export async function assertNoPendingRecheck(client, id) {
  if ((await recheckOf(client, id))?.status === 'PENDING') {
    throw new RepairError('RECHECK_PENDING', 'The customer has not answered the new problems yet', 409)
  }
}

async function approvedQuote(client, r) {
  if (!r.approved_quote_id) return null
  const { rows } = await client.query('SELECT * FROM repair_quotes WHERE id = $1', [r.approved_quote_id])
  return rows[0] || null
}

async function pricing(client, r) {
  const q = await approvedQuote(client, r)
  const s = q ? null : await getSettings(client)
  return {
    quote: q,
    taxPct: q ? Number(q.tax_pct) : Number(s.tax_pct),
    discountPct: q ? Number(q.discount_pct) : Number(r.contract_discount_pct) || 0,
    previousTotal: Number(r.approved_total),
  }
}

/** The checklist the shop works through, plus what is needed to preview the new total. */
export async function recheckForm(actor, id) {
  staff(actor)
  await getManage(actor, id)
  const { rows } = await query('SELECT * FROM repair_requests WHERE id = $1', [id])
  const p = await pricing({ query }, rows[0])
  return {
    sections: REPAIR_SECTIONS.map((s) => ({ key: s.key, title: s.title, checks: s.checks.map((c) => ({ key: c.key, label: c.label, hint: c.hint, icon: c.icon })) })),
    taxPct: p.taxPct, discountPct: p.discountPct, previousTotal: p.previousTotal,
  }
}

export const submitRecheck = (actor, id, { checks, note } = {}) => tx(async (client) => {
  staff(actor)
  const r = await lock(client, id, actor)
  if (r.status !== 'QC_PENDING') throw new RepairError('INVALID_STATE', 'A quality recheck is done at the final check', 409)
  await assertNoPendingRecheck(client, id)
  if (!Array.isArray(checks) || !checks.length || checks.length > 400) throw new RepairError('VALIDATION', 'Check at least one part of the device', 422)
  const { rows: items } = await client.query(`SELECT id FROM repair_items WHERE request_id = $1 AND item_status = 'PENDING' ORDER BY line_no`, [id])
  const open = new Set(items.map((i) => i.id))
  const seen = new Set()
  const bad = []
  const videoIds = new Set()
  for (const c of checks) {
    const def = CHECKS.get(c?.key)
    const itemId = c?.itemId ?? (items.length === 1 ? items[0].id : null)
    if (!def) throw new RepairError('VALIDATION', 'Unknown device check', 422)
    if (!open.has(itemId)) throw new RepairError('VALIDATION', 'That device is not on this request', 422)
    if (typeof c.ok !== 'boolean') throw new RepairError('VALIDATION', `Mark ${def.label} as working or problem`, 422)
    if (seen.has(`${itemId}:${def.key}`)) throw new RepairError('VALIDATION', `${def.label} is listed twice`, 422)
    seen.add(`${itemId}:${def.key}`)
    if (c.ok) continue
    const price = Number(c.price)
    if (!Number.isFinite(price) || price < 0 || price > 1_000_000 || c.price === '' || c.price == null || Math.abs(Math.round(price * 100) / 100 - price) > 1e-9) {
      throw new RepairError('VALIDATION', `Add the price to fix ${def.label}`, 422)
    }
    // Optional short video of this problem (uploaded first via POST /repairs/media, attached below).
    let mediaId = null
    if (c.mediaId != null && c.mediaId !== '') {
      if (typeof c.mediaId !== 'string' || !/^[0-9a-f-]{36}$/i.test(c.mediaId) || videoIds.has(c.mediaId)) throw new RepairError('VALIDATION', `${def.label}: the video is not valid`, 422)
      const { rows: vm } = await client.query('SELECT media_type, uploaded_by, entity_id FROM repair_media WHERE id = $1', [c.mediaId])
      if (!vm[0] || vm[0].uploaded_by !== actor.userId || vm[0].entity_id || vm[0].media_type !== 'VIDEO') throw new RepairError('VALIDATION', `${def.label}: upload the video again`, 422)
      videoIds.add(c.mediaId)
      mediaId = c.mediaId
    }
    bad.push({ itemId, checkKey: def.key, label: def.label, icon: def.icon, note: text(c.note, 200) || null, price: Math.round(price * 100) / 100, mediaId })
  }
  const p = await pricing(client, r)
  const extra = computeQuote({ lines: bad.map((b) => ({ qty: 1, unitPrice: b.price })), discountPct: p.discountPct, taxPct: p.taxPct })
  const totals = { previousTotal: p.previousTotal, extraSubtotal: extra.subtotal, extraTax: extra.taxAmount, extraTotal: extra.total, newTotal: add(p.previousTotal, extra.total), taxPct: p.taxPct, discountPct: p.discountPct }
  const stamp = Date.now().toString(36)
  const lines = bad.map((b, n) => ({ ...b, extra: `x${stamp}-${n + 1}` }))
  const label = lines.length ? `Quality recheck — ${lines.length} new problem${lines.length === 1 ? '' : 's'}, +₹${extra.total}` : 'Quality recheck — everything checked is working'
  await addEvent(client, id, 'QC_RECHECK', label, actor, { meta: { checked: checks.length, note: text(note, 500) || undefined, results: checks.map((c) => ({ itemId: c.itemId ?? null, key: c.key, ok: c.ok })), lines, totals: lines.length ? totals : null } })
  for (const l of lines) if (l.mediaId) await claimRepairMedia(client, r, actor, [l.mediaId], 'RECHECK', l.itemId)
  await patch(client, id, {})
  return { count: lines.length, total: extra.total }
}).then((x) => { if (x.count) notifyRepair('RECHECK_SENT', id, x); return getManage(actor, id) })

async function pendingRecheck(client, id, recheckId) {
  const v = await recheckOf(client, id)
  if (!v || v.status !== 'PENDING' || (recheckId != null && Number(recheckId) !== v.id)) {
    throw new RepairError('INVALID_STATE', 'There are no new problems waiting for an answer', 409)
  }
  return v
}

/** The shop takes the proposal back (to correct it, or when the customer does not answer). */
export const withdrawRecheck = (actor, id) => tx(async (client) => {
  staff(actor)
  await lock(client, id, actor)
  const v = await pendingRecheck(client, id)
  await addEvent(client, id, 'QC_RECHECK_RESPONSE', 'The shop withdrew the new problems', actor, { meta: { recheckId: v.id, choice: 'WITHDRAW' } })
  await patch(client, id, {})
}).then(() => getManage(actor, id))

export const respondRecheck = (actor, id, { recheckId, choice, note, lines } = {}) => tx(async (client) => {
  if (actor.kind !== 'CUSTOMER') throw new RepairError('FORBIDDEN', 'Only the customer can decide this', 403)
  const r = await lock(client, id, actor)
  if (!['APPROVE', 'DECLINE'].includes(choice)) throw new RepairError('VALIDATION', 'Choose approve or decline', 422)
  if (recheckId == null) throw new RepairError('VALIDATION', 'Say which recheck you are answering', 422)
  if (r.status !== 'QC_PENDING') throw new RepairError('INVALID_STATE', 'This repair is no longer waiting for your answer', 409)
  const v = await pendingRecheck(client, id, recheckId)
  // `lines` picks which new problems to repair (their `extra` ids); without it, all of them.
  let chosen = v.lines
  if (choice === 'APPROVE' && lines != null) {
    const want = new Set(Array.isArray(lines) ? lines : [])
    chosen = v.lines.filter((l) => want.has(l.extra))
    if (!chosen.length || chosen.length !== want.size) throw new RepairError('VALIDATION', 'Choose the problems to approve from this list', 422)
  }
  const meta = { recheckId: v.id, choice, note: text(note, 300) || undefined, approved: choice === 'APPROVE' ? chosen.map((l) => l.extra) : undefined }
  if (choice === 'DECLINE') {
    await addEvent(client, id, 'QC_RECHECK_RESPONSE', 'Customer declined the new problems', actor, { meta })
    await patch(client, id, {})
    return { ...r, choice }
  }
  const p = await pricing(client, r)
  const x = computeQuote({
    lines: chosen.map((l) => ({ itemId: l.itemId, kind: 'OTHER', description: l.note ? `${l.label} — ${l.note}` : l.label, qty: 1, unitPrice: l.price, extra: l.extra, checkKey: l.checkKey })),
    discountPct: p.discountPct, taxPct: p.taxPct,
  })
  const o = p.quote
  const base = o
    ? { lines: o.lines, subtotal: o.subtotal, discount: o.discount_amount, taxable: o.taxable, tax: o.tax_amount }
    : { lines: [], subtotal: 0, discount: 0, taxable: 0, tax: 0 }
  const total = add(p.previousTotal, x.total)
  const partial = chosen.length < v.lines.length
  await addEvent(client, id, 'QC_RECHECK_RESPONSE', `Customer approved ${partial ? `${chosen.length} of ${v.lines.length}` : 'the'} new problems (+₹${x.total})`, actor, { meta })
  await creditCheck(client, r, total)
  // Only one quote may be SENT/APPROVED at a time: retire the old one first.
  await client.query(`UPDATE repair_quotes SET status = 'SUPERSEDED' WHERE request_id = $1 AND status IN ('SENT','APPROVED')`, [id])
  const { rows: n } = await client.query('SELECT COALESCE(MAX(version), 0) + 1 AS v FROM repair_quotes WHERE request_id = $1', [id])
  const { rows: q } = await client.query(
    `INSERT INTO repair_quotes (request_id, version, status, lines, subtotal, discount_pct, discount_amount, taxable, tax_pct, tax_amount, total, note, valid_until, created_by, decided_by, decided_at, decision_note)
     VALUES ($1,$2,'APPROVED',$3,$4,$5,$6,$7,$8,$9,$10,$11, NOW() + INTERVAL '1 day', $12, $12, NOW(), 'Approved after the quality recheck') RETURNING id`,
    [id, n[0].v, JSON.stringify([...base.lines, ...x.lines]), add(base.subtotal, x.subtotal), p.discountPct, add(base.discount, x.discountAmount),
      add(base.taxable, x.taxable), p.taxPct, add(base.tax, x.taxAmount), total, o?.note ?? null, actor.userId])
  await moveTo(client, r, 'IN_REPAIR', actor, 'New problems approved — repair continues', { approved_quote_id: q[0].id, approved_total: total }, { total })
  return { ...r, choice, partial }
}).then((r) => {
  if (r.assigned_vendor_id) {
    pingVendors([r.assigned_vendor_id], {
      kind: 'repair', push: true,
      title: r.choice === 'APPROVE' ? `${r.code}: ${r.partial ? 'some ' : ''}new repairs approved` : `${r.code}: new repairs declined`,
      body: r.choice === 'APPROVE' ? 'Open the job and fix the new problems.' : 'Finish the original repair and hand the device over.',
      data: { requestId: id, jobId: id, event: 'repair:recheck_answer' },
    })
  }
  return getManage(actor, id)
})
