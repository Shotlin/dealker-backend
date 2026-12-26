/**
 * Where a return is, in the five words everybody sees (dashboard, vendor app, disputes list).
 * Row needs: status, return_approved_at, pickup_status, receive_problem.
 */
export const STEPS = ['TALK', 'APPROVED', 'PICKUP', 'RECEIVED', 'REFUNDED']

const GONE = [null, undefined, 'FAILED', 'CANCELLED']

export function returnStep(r) {
  if (r.status === 'APPROVED') return 'REFUNDED'
  if (r.status === 'REJECTED' || r.status === 'CANCELLED') return r.status
  if (r.status === 'PROCESSING') return 'REFUNDING'
  if (r.pickup_status === 'RECEIVED') return r.receive_problem ? 'PROBLEM' : 'RECEIVED'
  if (!r.return_approved_at) return 'TALK'
  return GONE.includes(r.pickup_status) ? 'APPROVED' : 'PICKUP'
}

export const STEP_LABEL = {
  TALK: 'Talk and decide', APPROVED: 'Return approved, pickup needed', PICKUP: 'Item on its way back', RECEIVED: 'Item received',
  PROBLEM: 'Problem with the item', REFUNDING: 'Refund being sent', REFUNDED: 'Refunded', REJECTED: 'Rejected', CANCELLED: 'Cancelled by customer',
}
