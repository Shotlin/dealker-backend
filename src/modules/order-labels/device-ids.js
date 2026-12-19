/**
 * IMEI / serial entry at packing time, and the gate that keeps a parcel from leaving without it.
 * @module modules/order-labels/device-ids
 */
import { getClient } from '../../config/database.js'
import { checkImei, fail, labelKey, loadOrder } from './order-lines.js'

const view = (order) => {
  const devices = order.lines.flatMap((l) => l.units.map((u) => ({
    lineKey: l.key, unitNo: u.unitNo, title: l.title, units: l.units.length, type: l.type, imei: u.imei, suggestion: u.imei ? null : u.suggestion || null,
  })))
  const missing = devices.filter((d) => !d.imei).length
  return { devices, total: devices.length, missing, complete: missing === 0, editable: !order.closed }
}

export async function listDevices(kind, orderId, vendorId) {
  return view(await loadOrder(kind, orderId, vendorId))
}

/** Saves one or more IMEIs. All are validated before any is stored. */
export async function saveDevices(kind, orderId, vendorId, entries, userId = null) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 500) throw fail(422, 'VALIDATION', 'Send the IMEI / serial numbers to save')
  const order = await loadOrder(kind, orderId, vendorId)
  if (order.closed) throw fail(409, 'INVALID_STATE', 'This order has already left, so its IMEI numbers cannot change')
  const current = new Map()
  for (const l of order.lines) for (const u of l.units) current.set(`${l.key}#${u.unitNo}`, { line: l, unit: u, value: u.imei })
  const changed = []
  for (const e of entries) {
    const slot = current.get(`${e?.lineKey}#${e?.unitNo}`)
    if (!slot) throw fail(404, 'NOT_FOUND', 'Device not found on this order')
    const r = checkImei(e.imei, slot.line.type)
    if (r.error) throw fail(422, 'INVALID_IMEI', `${slot.line.title}${slot.line.units.length > 1 ? ` (device ${slot.unit.unitNo})` : ''}: ${r.error}`)
    slot.value = r.value
    changed.push(slot)
  }
  const all = [...current.values()].map((s) => s.value).filter(Boolean)
  const dup = all.find((v, i) => all.indexOf(v) !== i)
  if (dup) throw fail(422, 'DUPLICATE_IMEI', `IMEI / serial ${dup} is entered for two devices`)

  const client = await getClient()
  try {
    await client.query('BEGIN')
    for (const { line, unit, value } of changed) {
      await client.query(
        `INSERT INTO device_identifiers (order_kind, order_id, line_key, unit_no, imei, recorded_by) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (order_kind, order_id, line_key, unit_no) DO UPDATE SET imei = EXCLUDED.imei, recorded_by = EXCLUDED.recorded_by, recorded_at = NOW()`,
        [kind, orderId, line.key, unit.unitNo, value, userId])
      // The repair record (and so the repair invoice) carries the full number too.
      if (kind === 'repair') await client.query('UPDATE repair_items SET imei_serial = $2 WHERE id = $1', [line.key, value])
      // A label printed before the number was known (or with another one) has to be printed again.
      if (value !== unit.imei) await client.query('DELETE FROM order_label_downloads WHERE order_kind = $1 AND order_id = $2 AND label_key = $3', [kind, orderId, labelKey(line, unit.unitNo)])
    }
    await client.query('COMMIT')
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    client.release()
  }
  return listDevices(kind, orderId, vendorId)
}

/** Server-side gate: 409 IMEI_REQUIRED until every device on the order has its number. `db` may be a transaction client. */
export async function assertImeisRecorded(kind, orderId, db = null) {
  const { missing } = view(await loadOrder(kind, orderId, null, db))
  if (missing) throw fail(409, 'IMEI_REQUIRED', `Enter the IMEI / serial number of every device before sending it (${missing} missing)`)
}
