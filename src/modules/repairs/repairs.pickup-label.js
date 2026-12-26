/**
 * The pickup label the CUSTOMER downloads and sticks on the box before the courier comes.
 * Delhivery pickups use Delhivery's own label; any other courier (Porter, own rider…) gets a Dealkr label with the shop's address.
 *
 * @module modules/repairs/repairs.pickup-label
 */
import { query } from '../../config/database.js'
import { logger } from '../../config/logger.js'
import { renderLabelPdf } from '../order-labels/label-pdf.js'
import { pingVendors } from '../../utils/vendor-live.js'
import { awaitingVendor } from '../deal-fees/deal-fees.service.js'
import { RepairError, addEvent, pickupLabelState, tx } from './repairs.service.js'

const lines = (s) => [s?.address_line1, s?.address_line2, [s?.city, s?.state].filter(Boolean).join(', '), s?.pincode].filter(Boolean)

async function dealkrLabel(r, booking) {
  const [{ rows: [shop] }, { rows: items }, { rows: [vendor] }] = await Promise.all([
    query('SELECT name, phone, address_line1, address_line2, city, state, pincode FROM shops WHERE vendor_id = $1 ORDER BY created_at LIMIT 1', [r.assigned_vendor_id]),
    query('SELECT brand, model FROM repair_items WHERE request_id = $1 ORDER BY line_no', [r.id]),
    query('SELECT name, phone FROM vendors WHERE id = $1', [r.assigned_vendor_id]),
  ])
  return renderLabelPdf({
    orderNumber: r.code, barcode: String(booking?.trackingId || r.code).slice(0, 30), kindLabel: 'REPAIR_PICKUP', orderDate: new Date(), index: 1, total: 1, cod: 0,
    title: items.length > 1 ? `${items.length} phones for repair` : `${items[0]?.brand || ''} ${items[0]?.model || 'Phone'} (for repair)`.trim(), qty: Math.max(1, items.length),
    to: { name: shop?.name || vendor?.name || 'Repair shop', address: lines(shop), phone: shop?.phone || vendor?.phone, pincode: shop?.pincode, city: shop?.city, state: shop?.state },
    from: { name: r.business_name || r.customer_name || 'Customer', address: [r.pickup_address].filter(Boolean) },
  })
}

/** → { pdf, fileName }. Only the customer who owns the repair; opening it tells the shop the label is downloaded. */
export async function customerPickupLabel(userId, id) {
  // ownership first: the courier service below does not check who is asking
  const { rows: [r] } = await query('SELECT * FROM repair_requests WHERE id = $1 AND user_id = $2', [id, userId])
  if (!r) throw new RepairError('NOT_FOUND', 'Repair request not found', 404)
  if (await awaitingVendor(id, r.assigned_vendor_id)) throw new RepairError('AWAITING_VENDOR', 'The label is ready once the shop confirms your booking', 409)
  const { rows: events } = await query('SELECT * FROM repair_events WHERE request_id = $1 ORDER BY id', [id])
  const state = pickupLabelState(r, events)
  if (!state) throw new RepairError('LABEL_NOT_READY', 'There is no pickup label for this repair right now', 409)
  const booking = events.filter((e) => e.kind === 'PICKUP_CREATED').pop().meta || {}

  let pdf = null
  if (booking.partner === 'DELHIVERY') {
    try {
      const courier = await import('../courier-bookings/courier-bookings.service.js')
      pdf = (await courier.label('repair', id, { leg: 'REVERSE' })).pdf
    } catch (err) {
      // Delhivery has no PDF for it (yet): the Dealkr label carries the same AWB barcode, so the parcel can still be scanned
      logger.warn({ err: err.message, code: err.code, repairId: id }, 'Delhivery pickup label not available, using the Dealkr label')
    }
  }
  if (!pdf) pdf = await dealkrLabel(r, booking)

  if (!state.downloaded) {
    const first = await tx(async (client) => {
      await client.query('SELECT 1 FROM repair_requests WHERE id = $1 FOR UPDATE', [id])
      const { rows } = await client.query(`SELECT 1 FROM repair_events WHERE request_id = $1 AND kind = 'PICKUP_LABEL' AND id > $2`, [id, Number(state.ref)])
      if (rows[0]) return false
      await addEvent(client, id, 'PICKUP_LABEL', 'Pickup label downloaded by the customer', { kind: 'CUSTOMER', userId })
      return true
    })
    if (first) pingVendors([r.assigned_vendor_id], { kind: 'repair', title: `${r.code}: pickup label downloaded`, body: 'The customer has the label for the box.', data: { requestId: id, jobId: id, event: 'repair:pickup_label' } })
  }
  return { pdf, fileName: `pickup-label-${r.code}.pdf` }
}
