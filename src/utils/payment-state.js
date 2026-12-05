/**
 * One answer to "has the buyer paid what is due up front?".
 * A partial-payment order stays PARTIALLY_PAID until delivery: the advance is in, the balance is due on delivery.
 */
export const ADVANCE_OR_FULL = ['PAID', 'PARTIALLY_PAID']

export const hasPaidOnline = (status) => ADVANCE_OR_FULL.includes(String(status || '').toUpperCase())

/** The seller may work on the order: paid, advance paid, or cash on delivery. */
export const sellerCanAct = (order) =>
  hasPaidOnline(order?.payment_status) || String(order?.payment_method || '').toUpperCase() === 'COD'
