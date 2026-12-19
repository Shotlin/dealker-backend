/** Test-only: valid IMEI numbers, and the packing step "every device has its IMEI" done in one call. */
export function fakeImei() {
  const body = `35${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`
  let sum = 0
  for (let i = 0; i < 14; i++) { let d = Number(body[13 - i]); if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9 } sum += d }
  return `${body}${(10 - (sum % 10)) % 10}`
}

export async function recordImeis(kind, id) {
  const { listDevices, saveDevices } = await import('../../src/modules/order-labels/device-ids.js')
  const missing = (await listDevices(kind, id, null)).devices.filter((x) => !x.imei)
  if (missing.length) await saveDevices(kind, id, null, missing.map((x) => ({ lineKey: x.lineKey, unitNo: x.unitNo, imei: fakeImei() })))
}

/** The repaired phone is packed: IMEI recorded and its label downloaded. */
export async function readyRepair(id) {
  const { query } = await import('../../src/config/database.js')
  const { rows } = await query('SELECT fulfilment FROM repair_requests WHERE id = $1', [id])
  if (rows[0]?.fulfilment !== 'PICKUP_DELIVERY') return
  await recordImeis('repair', id)
  await query(`INSERT INTO order_label_downloads (order_kind, order_id, label_key) SELECT 'repair', request_id, id::text FROM repair_items WHERE request_id = $1 ON CONFLICT DO NOTHING`, [id])
}
