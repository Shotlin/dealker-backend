// Each statement runs on the deleting transaction's client. Keep financial rows and their
// existing foreign keys, which point to the same user UUID after it becomes a tombstone.
const DELETE_BY_USER = [
  ['addresses', 'user_id'],
  ['customer_carts', 'customer_id'],
  ['checkout_quotes', 'customer_id'],
  ['abandoned_carts', 'user_id'],
  ['wishlist', 'user_id'],
  ['user_shop_allocations', 'user_id'],
  ['shop_staff', 'user_id'],
  ['customer_segment_members', 'user_id'],
  ['coupon_target_users', 'user_id'],
  ['notifications', 'user_id'],
  ['fcm_tokens', 'user_id'],
  ['user_device_sessions', 'user_id'],
  ['user_2fa_settings', 'user_id'],
  ['idempotency_keys', 'user_id'],
  ['admin_alert_reads', 'user_id'],
  ['shop_follows', 'user_id'],
  ['rider_store_assignments', 'rider_id'],
  ['rider_documents', 'rider_id'],
  ['rider_profiles', 'user_id'],
  ['review_reports', 'reporter_id'],
  ['reviews', 'user_id'],
  ['vendor_reviews', 'user_id'],
  ['product_views', 'user_id'],
  ['theme_analytics', 'user_id'],
  ['auction_watchers', 'user_id'],
  ['auction_bidder_profiles', 'user_id'],
  ['referral_reward_events', 'beneficiary_user_id'],
  ['referral_codes', 'user_id'],
  ['support_tickets', 'user_id'],
  ['order_notes', 'author_id'],
  // consent_records stay: they are the proof of what was agreed, and hold no name or phone.
  ['privacy_nominees', 'user_id'],
  ['privacy_requests', 'user_id'],
]

const SELL = 'SELECT id FROM sell_requests WHERE user_id = $1 OR (user_id IS NULL AND customer_phone = $2)'
const REPAIR = 'SELECT id FROM repair_requests WHERE user_id = $1 OR (user_id IS NULL AND customer_phone = $2)'
const ORDER = 'SELECT id FROM orders WHERE customer_id = $1'
const REFUND = 'SELECT id FROM refund_requests WHERE customer_id = $1'
const ASSIGNMENT = `SELECT id FROM delivery_assignments WHERE rider_id = $1 OR order_id IN (${ORDER})`

export async function scrubAccountData(query, user, vendorIds, purge) {
  const id = [user.id]
  const contact = [user.id, user.phone]
  const closedVendors = [vendorIds]

  await query(`DELETE FROM review_reports WHERE
    (kind = 'PRODUCT' AND review_id IN (SELECT id FROM reviews WHERE user_id = $1))
    OR (kind = 'VENDOR' AND review_id IN (SELECT id FROM vendor_reviews WHERE user_id = $1))`, id)
  await query(`DELETE FROM referrals WHERE referrer_id = $1 OR referred_user_id = $1`, id)
  await query(`UPDATE users SET referred_by = NULL WHERE referred_by = $1`, id)
  await query(`DELETE FROM vendor_invitations WHERE lower(email) = lower($2) OR invited_by = $1`, [user.id, user.email])
  await query(`DELETE FROM address_shop_distances WHERE user_id = $1 OR address_id IN (SELECT id FROM addresses WHERE user_id = $1)`, id)
  await query(`DELETE FROM procurement_comments WHERE user_id = $1`, id)

  // Private chat files of the messages removed below.
  for (const [table, where, params] of [
    ['support_messages', 'sender_id = $1', id],
    ['sell_request_messages', `sender_user_id = $1 OR request_id IN (SELECT id FROM sell_requests WHERE user_id = $1 OR (user_id IS NULL AND customer_phone = $2))`, contact],
    ['repair_messages', `sender_id = $1 OR request_id IN (${REPAIR})`, contact],
    ['auction_messages', 'buyer_id = $1 OR sender_id = $1', id],
  ]) {
    await query(`
      INSERT INTO media_deletion_queue (url, source, private_storage)
        SELECT substr(a->>'url', 9), 'chat.attachment', true
          FROM ${table} m, jsonb_array_elements(CASE WHEN jsonb_typeof(m.attachments) = 'array' THEN m.attachments ELSE '[]'::jsonb END) a
         WHERE (${where}) AND a->>'url' LIKE 'private:%'
    `, params)
  }
  await query(`DELETE FROM support_messages WHERE sender_id = $1`, id)
  await query(`DELETE FROM ticket_comments WHERE user_id = $1`, id)
  await query(`UPDATE sell_requests SET user_id = $1 WHERE user_id IS NULL AND customer_phone = $2`, contact)
  await query(`UPDATE repair_requests SET user_id = $1 WHERE user_id IS NULL AND customer_phone = $2`, contact)
  await query(`DELETE FROM sell_request_messages WHERE sender_user_id = $1 OR request_id IN (${SELL})`, contact)
  await query(`DELETE FROM repair_messages WHERE sender_id = $1 OR request_id IN (${REPAIR})`, contact)
  await query(`DELETE FROM auction_messages WHERE buyer_id = $1 OR sender_id = $1`, id)

  for (const [table, requests] of [['sell_request_media', SELL], ['repair_media', REPAIR]]) {
    await query(`
      WITH removed AS (
        DELETE FROM ${table} WHERE uploaded_by = $1 OR entity_id IN (${requests})
        RETURNING storage_key
      )
      INSERT INTO media_deletion_queue (url, source, private_storage)
        SELECT storage_key, '${table}.storage_key', true FROM removed
    `, contact)
  }

  await query(`DELETE FROM sell_imei_checks WHERE user_id = $1`, id)
  await query(`UPDATE sell_request_qc SET imei_observed = NULL, remarks = NULL WHERE request_id IN (${SELL})`, contact)
  await query(`UPDATE sell_request_qc_events SET note = NULL, meta = '{}' WHERE request_id IN (${SELL})`, contact)
  await query(`UPDATE sell_request_events SET label = kind, meta = '{}' WHERE request_id IN (${SELL}) OR actor_id = $1`, contact)
  await query(`UPDATE sell_pickups SET note = NULL, tracking_url = NULL WHERE request_id IN (${SELL})`, contact)
  await query(`
    UPDATE sell_requests SET user_id = $1, customer_name = 'Deleted account',
      customer_phone = 'deleted', customer_email = NULL, customer_city = NULL,
      imei = 'deleted', imei_verified_at = NULL, description = '', qa = '{}', images = '[]',
      pickup_address = NULL, pickup_pincode = NULL, pickup_lat = NULL, pickup_lng = NULL,
      pickup_note = NULL, payout_details = NULL, payout_display = NULL, deal_upi = NULL, admin_note = NULL
    WHERE id IN (${SELL})
  `, contact)
  await query(`
    UPDATE repair_items SET imei_serial = NULL, problem_description = '', accessories = NULL,
      diagnosis = NULL, qc_notes = NULL WHERE request_id IN (${REPAIR})
  `, contact)
  await query(`UPDATE repair_events SET meta = '{}' WHERE request_id IN (${REPAIR})`, contact)
  await query(`UPDATE repair_payments SET note = NULL WHERE request_id IN (${REPAIR})`, contact)
  await query(`
    UPDATE repair_requests SET user_id = $1, customer_name = 'Deleted account', customer_phone = 'deleted',
      customer_email = NULL, customer_city = NULL, business_name = NULL, gstin = NULL, po_reference = NULL,
      contact_person = NULL, pickup_address = NULL, description = '', decision_note = NULL,
      customer_lat = NULL, customer_lng = NULL, customer_pincode = NULL, review = NULL
    WHERE id IN (${REPAIR})
  `, contact)
  await query(`UPDATE repair_requests SET technician_name = NULL, technician_phone = NULL, technician_id = NULL WHERE technician_id = $1`, id)

  await query(`UPDATE delivery_audit_logs SET payload = '{}' WHERE actor_id = $1 OR delivery_assignment_id IN (${ASSIGNMENT})`, id)
  await query(`UPDATE delivery_status_history SET notes = NULL WHERE actor_id = $1 OR delivery_assignment_id IN (${ASSIGNMENT})`, id)
  await query(`UPDATE delivery_assignments SET delivery_otp = NULL, proof_photo_url = NULL, cancel_reason = NULL,
    pickup_lat = NULL, pickup_lng = NULL, delivery_lat = NULL, delivery_lng = NULL, rating_note = NULL
    WHERE rider_id = $1 OR order_id IN (${ORDER})`, id)
  await query(`UPDATE riders SET license_number = NULL, is_active = false, is_available = false WHERE user_id = $1`, id)
  await query(`DELETE FROM seller_order_media WHERE uploaded_by = $1 OR seller_order_id IN
    (SELECT id FROM seller_orders WHERE order_id IN (${ORDER}))`, id)
  await query(`UPDATE shipments SET tracking_url = NULL, label_url = NULL, manifest_url = NULL, last_error = NULL
    WHERE seller_order_id IN (SELECT id FROM seller_orders WHERE order_id IN (${ORDER}))`, id)
  await query(`UPDATE shiprocket_shipments SET tracking_url = NULL, last_error = NULL WHERE order_id IN (${ORDER})`, id)
  await query(`UPDATE seller_orders SET cancellation_reason = NULL WHERE order_id IN (${ORDER})`, id)
  await query(`UPDATE fulfilment_tasks SET notes = NULL WHERE assigned_to = $1 OR order_id IN (${ORDER})`, id)
  await query(`UPDATE order_audit_logs SET payload = '{}' WHERE order_id IN (${ORDER}) OR actor_id = $1`, id)
  await query(`UPDATE order_status_history SET note = NULL WHERE order_id IN (${ORDER}) OR changed_by = $1`, id)
  await query(`UPDATE admin_activity_log SET old_value = NULL, new_value = NULL, ip_address = NULL
    WHERE admin_id = $1 OR entity_id = $1`, id)
  await query(`DELETE FROM order_notes WHERE order_id IN (${ORDER})`, id)
  await query(`UPDATE orders SET delivery_address = '{}', delivery_notes = NULL, delivery_instructions = NULL,
    proof_photo_url = NULL, cancelled_reason = NULL WHERE customer_id = $1`, id)
  await query(`UPDATE scheduled_orders SET delivery_address = '{}', failure_reason = NULL WHERE user_id = $1`, id)
  await query(`DELETE FROM bulk_orders WHERE user_id = $1 AND status = 'DRAFT'`, id)
  await query(`UPDATE bulk_orders SET delivery_address = '{}' WHERE user_id = $1`, id)
  await query(`UPDATE payments SET metadata = '{}', razorpay_signature = NULL WHERE user_id = $1 OR order_id IN (${ORDER})`, id)
  await query(`DELETE FROM refund_case_evidence WHERE uploaded_by = $1 OR refund_request_id IN (${REFUND})`, id)
  await query(`UPDATE refund_case_events SET body = NULL, metadata = '{}' WHERE refund_request_id IN (${REFUND}) OR actor_id = $1`, id)
  await query(`UPDATE refund_qc SET summary = NULL, customer_message = NULL, checks = '[]' WHERE refund_request_id IN (${REFUND})`, id)
  await query(`UPDATE refund_pickup_events SET note = NULL WHERE pickup_id IN
    (SELECT id FROM refund_pickups WHERE refund_request_id IN (${REFUND}))`, id)
  await query(`UPDATE refund_pickups SET note = NULL, tracking_url = NULL WHERE refund_request_id IN (${REFUND})`, id)
  await query(`UPDATE refund_requests SET reason = 'Deleted account', admin_notes = NULL, evidence = '[]',
    last_error = NULL, investigation_findings = NULL, verification = '{}' WHERE customer_id = $1`, id)
  await query(`UPDATE refund_vendor_responses SET note = '', evidence = '[]', case_evidence_ids = '{}'
    WHERE responded_by = $1 OR refund_request_id IN (${REFUND})`, id)

  await query(`UPDATE auction_bids SET ip = NULL, user_agent = NULL, max_amount = NULL WHERE user_id = $1`, id)
  await query(`UPDATE auction_registrations SET ip = NULL WHERE user_id = $1`, id)
  await query(`UPDATE auction_events SET payload = '{}' WHERE actor_id = $1`, id)
  await query(`UPDATE auction_fee_ledger SET reason = NULL, scheduled_purge_at = $2 WHERE user_id = $1`, [user.id, purge.finance])
  await query(`UPDATE auctions SET leader_id = CASE WHEN leader_id = $1 THEN NULL ELSE leader_id END,
    leader_max = CASE WHEN leader_id = $1 THEN NULL ELSE leader_max END, declined_winners = array_remove(declined_winners, $1)
    WHERE leader_id = $1 OR $1 = ANY(declined_winners)`, id)
  await query(`UPDATE ad_clicks SET user_id = NULL, ip = NULL, query_text = NULL WHERE user_id = $1`, id)
  await query(`UPDATE ad_events SET payload = '{}' WHERE actor_id = $1`, id)
  await query(`UPDATE b2b_events SET actor_label = NULL, note = NULL WHERE actor_id = $1`, id)
  await query(`UPDATE wallet_transactions SET description = NULL, scheduled_purge_at = $2
    WHERE wallet_id IN (SELECT id FROM wallets WHERE user_id = $1)`, [user.id, purge.finance])
  await query(`UPDATE loyalty_accounts SET points_balance = 0 WHERE customer_id = $1`, id)
  await query(`UPDATE vendor_withdrawals SET holder_name = 'Deleted account', account_number = 'redacted',
    ifsc = 'redacted', bank_name = NULL, admin_note = NULL, scheduled_purge_at = $2 WHERE user_id = $1`, [user.id, purge.finance])

  for (const [table, column] of DELETE_BY_USER) {
    await query(`DELETE FROM ${table} WHERE ${column} = $1`, id)
  }

  if (vendorIds.length) {
    await query(`DELETE FROM vendor_invitations WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`DELETE FROM vendor_bank_accounts WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`DELETE FROM vendor_shop_follows WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`DELETE FROM repair_vendor_profiles WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`UPDATE vendor_settings SET notification_phone = NULL, notification_email = NULL WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`UPDATE vendor_profiles SET latitude = NULL, longitude = NULL, metadata = '{}',
      scheduled_purge_at = $2 WHERE vendor_id = ANY($1::uuid[])`, [vendorIds, purge.kyc])
    await query(`UPDATE vendor_documents SET rejection_reason = NULL, scheduled_purge_at = $2
      WHERE vendor_id = ANY($1::uuid[])`, [vendorIds, purge.kyc])
    await query(`UPDATE vendor_kyc_reviews SET comments = NULL, scheduled_purge_at = $2
      WHERE vendor_id = ANY($1::uuid[])`, [vendorIds, purge.kyc])
    await query(`UPDATE settlement_ledger SET reason = NULL, scheduled_purge_at = $2
      WHERE vendor_id = ANY($1::uuid[])`, [vendorIds, purge.finance])
    await query(`UPDATE settlement_payouts SET notes = NULL, scheduled_purge_at = $2
      WHERE vendor_id = ANY($1::uuid[])`, [vendorIds, purge.finance])
    await query(`UPDATE ad_wallet_ledger SET reason = NULL, scheduled_purge_at = $2 WHERE vendor_id = ANY($1::uuid[])`, [vendorIds, purge.finance])
    await query(`UPDATE auction_fee_ledger SET scheduled_purge_at = $2 WHERE vendor_id = ANY($1::uuid[])`, [vendorIds, purge.finance])
    await query(`UPDATE vendor_withdrawals SET holder_name = 'Deleted account', account_number = 'redacted',
      ifsc = 'redacted', bank_name = NULL, admin_note = NULL, scheduled_purge_at = $2
      WHERE vendor_id = ANY($1::uuid[])`, [vendorIds, purge.finance])
    await query(`UPDATE b2b_quotes SET photos = '[]', note = NULL,
      status = CASE WHEN status = 'SUBMITTED' THEN 'WITHDRAWN' ELSE status END
      WHERE seller_vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`UPDATE procurement_quotes SET note = NULL,
      status = CASE WHEN status IN ('SUBMITTED','UPDATED') THEN 'WITHDRAWN' ELSE status END
      WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`UPDATE sell_request_offers SET note = NULL, distance_km = NULL,
      status = CASE WHEN status = 'OPEN' THEN 'WITHDRAWN' ELSE status END
      WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`UPDATE repair_offers SET note = NULL, distance_km = NULL,
      status = CASE WHEN status = 'OPEN' THEN 'WITHDRAWN' ELSE status END
      WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`UPDATE ad_campaigns SET status = 'ENDED' WHERE vendor_id = ANY($1::uuid[])
      AND status IN ('ACTIVE','PAUSED','PENDING_REVIEW','SUSPENDED')`, closedVendors)
    await query(`UPDATE b2b_requirements SET delivery_city = NULL, delivery_pincode = NULL, description = NULL, cancel_reason = NULL
      WHERE buyer_vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`UPDATE b2b_orders SET tracking_url = NULL, receipt_note = NULL, dispute_reason = NULL,
      dispute_resolution = NULL, pickup_note = NULL, cancel_reason = NULL
      WHERE buyer_vendor_id = ANY($1::uuid[]) OR seller_vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`UPDATE b2b_razorpay_orders SET note = NULL WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`UPDATE sell_razorpay_orders SET note = NULL WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`DELETE FROM vendor_service_areas WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`DELETE FROM b2b_requirement_views WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`DELETE FROM address_shop_distances WHERE shop_id IN (SELECT id FROM shops WHERE vendor_id = ANY($1::uuid[]))`, closedVendors)
    await query(`UPDATE products SET is_active = false, deleted_at = COALESCE(deleted_at, NOW()),
      images = '[]', thumbnail_url = NULL, video_url = NULL
      WHERE owner_type = 'VENDOR' AND owner_vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`UPDATE shops SET is_active = false, deleted_at = COALESCE(deleted_at, NOW()),
      slug = 'deleted-' || id, name = 'Deleted shop',
      phone = NULL, email = NULL, description = NULL, logo_url = NULL, banner_url = NULL,
      bank_account_number = NULL, bank_ifsc = NULL, bank_name = NULL, bank_holder_name = NULL,
      gst_number = NULL, pan_number = NULL, address_line1 = '', address_line2 = NULL,
      city = '', state = '', pincode = '', lat = 0, lng = 0, serviceable_pincodes = '{}'
      WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
    await query(`UPDATE vendors SET name = 'Deleted vendor', slug = 'deleted-' || id,
      email = 'deleted:' || id, phone = 'deleted:' || id, status = 'DEACTIVATED',
      is_active = false, deleted_at = COALESCE(deleted_at, NOW()), updated_at = NOW()
      WHERE id = ANY($1::uuid[])`, closedVendors)
    await query(`DELETE FROM vendor_users WHERE vendor_id = ANY($1::uuid[])`, closedVendors)
  }
  await query(`UPDATE vendor_settings SET
      notification_phone = CASE WHEN notification_phone = $2 THEN NULL ELSE notification_phone END,
      notification_email = CASE WHEN lower(notification_email) = lower($3) THEN NULL ELSE notification_email END
    WHERE vendor_id IN (SELECT vendor_id FROM vendor_users WHERE user_id = $1)
      AND (notification_phone = $2 OR lower(notification_email) = lower($3))`, [user.id, user.phone, user.email])
  await query(`DELETE FROM vendor_users WHERE user_id = $1`, id)
}
