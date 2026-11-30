const BLOCKERS = [
  ['active_orders', 'ACTIVE_ORDERS', 'Complete or cancel your active orders first.'],
  ['open_returns', 'OPEN_RETURNS_OR_DISPUTES', 'Resolve your open returns and disputes first.'],
  ['wallet_balance', 'WALLET_BALANCE', 'Use or withdraw your wallet balance before deleting your account.'],
  ['open_auctions', 'OPEN_AUCTION_BID_OR_WIN', 'Resolve your open auction bids, paid entries or wins awaiting payment first.'],
  ['pending_payouts', 'PENDING_PAYOUT', 'Wait for your pending payouts to finish.'],
  ['open_requests', 'OPEN_SELL_OR_REPAIR', 'Complete or close your open sell, exchange or repair requests first.'],
  ['vendor_activity', 'VENDOR_ACTIVE_LISTINGS_ORDERS', 'Pause your active listings and complete or cancel your vendor orders first.'],
]

export async function readDeletionBlockers(query, userId, phone, vendorIds) {
  const { rows: [counts] } = await query(`
    SELECT
      (SELECT count(*) FROM orders
        WHERE ($1 IN (customer_id, rider_id, delivery_partner_id))
          AND status NOT IN ('DELIVERED','COMPLETED','CLOSED','CANCELLED','REFUNDED','RETURNED','FAILED','PAYMENT_FAILED','PAYMENT_EXPIRED'))
      + (SELECT count(*) FROM scheduled_orders WHERE user_id = $1 AND status IN ('SCHEDULED','PROCESSING'))
      + (SELECT count(*) FROM bulk_orders WHERE user_id = $1
           AND status NOT IN ('DRAFT','DELIVERED','COMPLETED','CLOSED','CANCELLED','REFUNDED','FAILED')) AS active_orders,
      (SELECT count(*) FROM refund_requests r
        WHERE (r.customer_id = $1 OR EXISTS (
          SELECT 1 FROM seller_orders so WHERE so.order_id = r.order_id AND so.vendor_id = ANY($2::uuid[])
        )) AND (r.status IN ('PENDING','PROCESSING') OR (r.status = 'APPROVED' AND r.refunded_at IS NULL)
                 OR r.investigation_status IN ('OPEN','WAITING_CUSTOMER','WAITING_SELLER','READY_TO_DECIDE')))
      + (SELECT count(*) FROM support_tickets
          WHERE user_id = $1 AND status IN ('OPEN','ASSIGNED','IN_PROGRESS','REOPENED')
            AND upper(category) IN ('REFUND','RETURN','RETURN_REFUND','DISPUTE'))
      + (SELECT count(*) FROM b2b_orders WHERE dispute_status = 'OPEN'
           AND (buyer_vendor_id = ANY($2::uuid[]) OR seller_vendor_id = ANY($2::uuid[]))) AS open_returns,
      GREATEST(COALESCE((SELECT balance FROM wallets WHERE user_id = $1), 0),
               COALESCE((SELECT wallet_balance FROM users WHERE id = $1), 0))
      + COALESCE((SELECT SUM(balance) FROM ad_wallets WHERE vendor_id = ANY($2::uuid[])), 0)
      + COALESCE((SELECT SUM(v.balance) FROM (
          SELECT GREATEST(SUM(amount), 0) AS balance FROM settlement_ledger
           WHERE vendor_id = ANY($2::uuid[]) GROUP BY vendor_id
        ) v), 0) AS wallet_balance,
      (SELECT count(*) FROM auctions a WHERE
        (a.status = 'AWAITING_PAYMENT' AND a.winner_id = $1)
        OR (a.status IN ('LIVE','PAUSED','SCHEDULED','AWAITING_PAYMENT') AND (
          (a.status <> 'AWAITING_PAYMENT' AND EXISTS (
            SELECT 1 FROM auction_bids b WHERE b.auction_id = a.id AND b.user_id = $1
          )) OR EXISTS (
            SELECT 1 FROM auction_registrations reg
             WHERE reg.auction_id = a.id AND reg.user_id = $1 AND reg.status = 'ACTIVE' AND reg.fee_amount > 0
          )
        ))) AS open_auctions,
      (SELECT count(*) FROM settlement_payouts WHERE vendor_id = ANY($2::uuid[]) AND status IN ('PENDING','PROCESSING'))
      + (SELECT count(*) FROM vendor_withdrawals
          WHERE (user_id = $1 OR vendor_id = ANY($2::uuid[])) AND status = 'REQUESTED')
      + (SELECT count(*) FROM seller_orders
          WHERE vendor_id = ANY($2::uuid[]) AND status IN ('DELIVERED','CLOSED')
            AND payable_to_seller > 0 AND payout_status IN ('PENDING','ELIGIBLE','PROCESSING','ON_HOLD')) AS pending_payouts,
      (SELECT count(*) FROM sell_requests WHERE
        (user_id = $1 OR (user_id IS NULL AND customer_phone = $3) OR assigned_vendor_id = ANY($2::uuid[])
         OR id IN (SELECT entity_id FROM sell_request_media WHERE uploaded_by = $1))
        AND (status NOT IN ('COMPLETED','REJECTED','CANCELLED') OR payout_status IN ('PENDING','PROCESSING')))
      + (SELECT count(*) FROM repair_requests WHERE
        (user_id = $1 OR (user_id IS NULL AND customer_phone = $3) OR technician_id = $1
         OR assigned_vendor_id = ANY($2::uuid[]) OR id IN (SELECT entity_id FROM repair_media WHERE uploaded_by = $1))
        AND status NOT IN ('COMPLETED','REJECTED','CANCELLED','ESTIMATE_REJECTED','FAILED')) AS open_requests,
      (SELECT count(*) FROM shop_products l JOIN shops s ON s.id = l.shop_id
        WHERE s.vendor_id = ANY($2::uuid[]) AND s.deleted_at IS NULL AND l.deleted_at IS NULL
          AND l.listing_status = 'ACTIVE')
      + (SELECT count(*) FROM seller_orders WHERE vendor_id = ANY($2::uuid[])
           AND status NOT IN ('DELIVERED','CANCELLED','RETURNED','CLOSED'))
      + (SELECT count(*) FROM b2b_orders
          WHERE (buyer_vendor_id = ANY($2::uuid[]) OR seller_vendor_id = ANY($2::uuid[]))
            AND status NOT IN ('COMPLETED','CANCELLED','REFUNDED'))
      + (SELECT count(*) FROM procurement_supply_orders WHERE vendor_id = ANY($2::uuid[]) AND deleted_at IS NULL
           AND status NOT IN ('CLOSED','CANCELLED','REJECTED_AT_RECEIPT'))
      + (SELECT count(*) FROM auctions WHERE vendor_id = ANY($2::uuid[])
           AND status IN ('PENDING_APPROVAL','SCHEDULED','LIVE','PAUSED','AWAITING_PAYMENT')) AS vendor_activity
  `, [userId, vendorIds, phone])

  const blockers = []
  for (const [field, type, message] of BLOCKERS) {
    const value = Number(counts[field])
    if (value > 0) {
      blockers.push(field === 'wallet_balance' ? { type, message, amount: value } : { type, message, count: value })
    }
  }
  return blockers
}
