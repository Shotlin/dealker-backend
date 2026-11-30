const error = (message, code) => Object.assign(new Error(message), { statusCode: 400, code })

export async function validateQuoteDevices(client, listingId, vendorId, quantity, unitNos) {
  if (!listingId || !Array.isArray(unitNos) || unitNos.length !== quantity || new Set(unitNos).size !== quantity || unitNos.some((n) => !Number.isInteger(n) || n < 1)) {
    throw error('Select one inspected device for each offered unit', 'DEVICE_SELECTION')
  }
  const devices = await client.query(
    `SELECT u.unit_no FROM listing_units u JOIN shop_products sp ON sp.id=u.shop_product_id JOIN products p ON p.id=sp.product_id
      WHERE u.shop_product_id=$1 AND p.owner_vendor_id=$2 AND sp.deleted_at IS NULL AND sp.stock_quantity >= $4 AND u.unit_no=ANY($3)
        AND u.status='AVAILABLE' AND u.auto_filled=FALSE AND u.checked_by IS NOT NULL AND u.imei ~ '^[0-9]{15}$' AND jsonb_array_length(u.qc_photos) >= 2 FOR UPDATE OF u`,
    [listingId, vendorId, unitNos, quantity])
  if (devices.rowCount !== quantity) throw error('Every selected device must have an IMEI, be available and individually inspected', 'QC_INCOMPLETE')
}

export const MAX_B2B_PRICE = 9_999_999_999.99

export function sumDevicePrices(devices) {
  return devices.reduce((cents, device) => cents + Math.round(device.unit_price * 100), 0) / 100
}

export function quoteDevicePrices(unitNos, prices) {
  if (!Array.isArray(unitNos) || !Array.isArray(prices) || prices.length !== unitNos.length) {
    throw error('Enter one price for each selected device', 'DEVICE_PRICE')
  }
  const byUnit = new Map(prices.map((entry) => [entry?.unitNo, entry?.unitPrice]))
  if (byUnit.size !== unitNos.length) {
    throw error('Enter one price for each selected device', 'DEVICE_PRICE')
  }
  const devices = unitNos.map((unitNo) => {
    const price = byUnit.get(unitNo)
    if (!Number.isFinite(price) || price < 0.01 || price > MAX_B2B_PRICE || Math.round(price * 100) / 100 !== price) {
      throw error('Enter a positive price with at most two decimal places for each selected device', 'DEVICE_PRICE')
    }
    return { unit_no: unitNo, unit_price: price }
  })
  if (sumDevicePrices(devices) > MAX_B2B_PRICE) throw error('The offer total is too large', 'DEVICE_PRICE')
  return devices
}
