# Dealkr account deletion

The authenticated and public flows use the same deletion service. It takes an exclusive
user row lock, checks for unresolved obligations again, and either records a blocked
attempt or commits the deletion and its audit together. An existing user row becomes
the tombstone. It keeps its UUID so retained orders and ledgers remain referentially
valid. Its unique phone becomes `deleted:<uuid>`, which releases the original number
for fresh registration. If the deleted account was banned, OTP registration checks
the phone hash and denies the new registration.

All current refresh keys reduce to the legacy customer/vendor key and the rider key.
Deletion clears both, erases database device sessions and 2FA settings, increments the
session version, and discards retail and wholesale cart state, saved instructions,
and rider location. HTTP auth and socket handshakes reject tombstones. The deleting
route disconnects current sockets. The HTTP auth cache is invalidated on the handling
process. Other instances follow the existing short authentication cache TTL.
An unexpired access token can replay only the authenticated DELETE for its own
tombstone. A public OTP cannot delete a replacement account registered on the same
phone. It is scoped to the deletion flow and to the account present when requested.

Staff, HQ roles, admins and super admins are denied with
`403 ACCOUNT_DELETION_NOT_ALLOWED`. Active shop staff assignments and vendor
operator memberships also trigger this rule. Both `9000000001` and
`9000000003`, plus explicitly configured demo phones, are protected unless
`ALLOW_DEMO_ACCOUNT_DELETION=1`. The public flow uses the same fixed-code check
and demo rate limits as sign-in. It requires a deletion request and never includes
an OTP in the response.

## Data inventory

The inventory covers migrations through 246, including direct `users(id)` references,
copies keyed by order, request, shop or vendor, and Redis-backed session, cart and
location state. The same table may have a workflow blocker and a separate treatment
after the workflow closes.

| Decision | Tables or storage | Treatment |
|---|---|---|
| DELETE | `addresses`, `address_shop_distances`, `abandoned_carts`, `abandoned_cart_items`, `abandoned_cart_events`, `abandoned_cart_notifications`, `abandoned_cart_coupons`, `abandoned_cart_vendor_coupons`, `abandoned_cart_vendor_reminders`, `customer_carts`, `cart_items`, `checkout_quotes`, `wishlist`, `user_shop_allocations`, `customer_segment_members`, `coupon_target_users`, `notifications`, `fcm_tokens`, `user_device_sessions`, `user_2fa_settings`, `idempotency_keys`, `admin_alert_reads`, `shop_follows`, `product_views`, `theme_analytics`, `reviews`, `vendor_reviews`, `review_reports`, `referral_codes`, `referrals`, `referral_reward_events`, `order_notes`, `procurement_comments`, `sell_imei_checks`, `rider_store_assignments`, `rider_profiles`, `rider_documents`, `auction_bidder_profiles`, `auction_watchers` | Erased directly, with dependent rows removed by existing cascades. |
| DELETE | `support_tickets`, `support_messages`, `support_ticket_events`, `ticket_comments`, `ticket_status_history`, `sell_request_messages`, `repair_messages`, `auction_messages`, `sell_request_media`, `repair_media`, `seller_order_media`, `refund_case_evidence` | Account threads, messages, comments, and attached media references are removed. Evidence tied to an unfinished request blocks deletion. Removing public URLs queues owned files. Private sell and repair keys go into the same queue for private evidence cleanup. |
| DELETE / BLOCKER | `shop_staff`, `vendor_users` | Active shop staff and vendor operators are ineligible. Inactive shop memberships and the deleted account’s vendor memberships are erased. Sole-owner vendor closure removes the other memberships. |
| DELETE | `vendor_invitations`, `vendor_bank_accounts`, `vendor_service_areas`, `repair_vendor_profiles`, `vendor_shop_follows`, `b2b_requirement_views` | Matching invitations and sole-owner vendor operational records are erased. |
| ANONYMISE | `users` | Account contact and profile fields are cleared and the remaining UUID becomes the tombstone. Other users’ referral pointers are removed. |
| ANONYMISE | `sell_requests`, `sell_pickups`, `sell_request_events`, `sell_request_qc`, `sell_request_qc_events`, `repair_requests`, `repair_items`, `repair_events` | Customer identity, contact details, coordinates, device identifiers, text and evidence references are scrubbed. The service keeps the request number, status, model and financial details for history. |
| ANONYMISE | `orders`, `bulk_orders`, `scheduled_orders`, `seller_orders`, `shipments`, `shiprocket_shipments`, `delivery_assignments`, `delivery_audit_logs`, `delivery_status_history`, `fulfilment_tasks`, `order_audit_logs`, `order_status_history`, `refund_requests`, `refund_qc`, `refund_pickups`, `refund_pickup_events`, `refund_case_events`, `refund_vendor_responses`, `admin_activity_log` | Financial or workflow records remain. Delivery data, proof references, refund evidence, free-text notes or linked audit payloads are scrubbed as applicable. |
| ANONYMISE | `auctions`, `auction_bids`, `auction_registrations`, `auction_events`, `ad_clicks`, `ad_events` | The remaining auction and click accounting records keep their structured facts. Direct network identifiers, search text, private bid ceiling, actor payload and leaderboard links are cleared where applicable. |
| ANONYMISE | `vendors`, `shops`, `products`, `vendor_settings` | Sole-owner organizations are closed. Vendor and shop contact and location data are erased, and owned catalog products are deactivated. In shared organizations, matching notification contact fields are cleared and organization records remain with the other owners. |
| ANONYMISE | `b2b_requirements`, `b2b_quotes`, `b2b_orders`, `b2b_events`, `b2b_razorpay_orders`, `sell_razorpay_orders`, `procurement_quotes`, `sell_request_offers`, `repair_offers`, `ad_campaigns` | Location, contact or text fields are erased on closed vendor demand-flow records and the deleting user’s events. |
| ANONYMISE | `riders` | The alternate rider row keeps its historical delivery links and loses its licence number and active/available status. |
| RETAIN-minimal for legal/tax | `payments`, `order_items`, `payment_webhook_events`, `order_payment_settlements`, `wallets`, `wallet_transactions`, `cashback_transactions`, `coupon_usages`, `payment_offer_usages`, `cart_milestone_usages`, `loyalty_accounts`, `loyalty_transactions`, `sell_payments`, `repair_payments`, `repair_razorpay_orders`, `vendor_withdrawals`, `settlement_ledger`, `settlement_payouts`, `settlement_holds`, `seller_order_payouts`, `ad_wallets`, `ad_wallet_ledger`, `auction_fee_ledger`, `subscription_purchases`, `b2b_payments`, `rider_earnings`, `rider_payouts`, `delivery_collections`, `rider_cash_settlements`, `shop_transactions` | Structured order, payment, settlement, payout, benefit or billing records stay linked by tombstone or transaction ID. Payment metadata and signatures, withdrawal bank snapshots, ledger descriptions and repair payment notes are cleared where handled. The loyalty account’s usable points are reset. |
| RETAIN-minimal for legal/tax | `vendor_profiles`, `vendor_documents`, `vendor_kyc_reviews` | Vendor KYC records and private document references keep their vendor tombstone link. Operational coordinates, metadata, comments and rejection text are cleared. The purge date depends on approved retention. |
| RETAIN-minimal for legal/tax | `sales_documents`, `sales_document_events`, `listing_invoices` | Issued invoice snapshots, private invoice files, and their event trail stay sealed for owner review of legally required fields and retention. Private packing invoice paths are on the seller-order or B2B order row. |
| RETAIN-minimal for legal/tax | `account_deletion_audit` | Audit retains the internal tombstone ID, role, channel, blocker types and outcome. Supplied reason text is discarded. |
| ANONYMISE | `vendor_membership_audits` | These records use the user UUID as an operator, reviewer, uploader, configuration editor, or historical actor. That reference resolves to the tombstone. These tables do not represent the deleting person’s profile. |
| ANONYMISE | `ad_settings`, `auction_settings`, `b2b_checkout_followups`, `banners`, `cart_milestones`, `catalog_import_jobs`, `commission_rules`, `coupons`, `customer_segments`, `deal_entries`, `delivery_calendar_days`, `first_time_offers`, `inventory_lots`, `invoice_settings`, `loyalty_settings`, `notification_campaigns`, `notification_templates`, `ola_maps_settings`, `order_notification_settings`, `order_pickup_scans`, `order_stage_overrides`, `pincode_mappings`, `price_adjustment_batches`, `procurement_audit_logs`, `procurement_evidence`, `procurement_media`, `procurement_receipts`, `procurement_requests`, `procurement_supply_events`, `procurement_supply_orders`, `product_proposal_reviews`, `product_recalls`, `promo_campaigns`, `purchase_limit_rules`, `quality_corrective_actions`, `quality_dispositions`, `quality_inspection_media`, `quality_inspections`, `razorpay_settings`, `referral_program_settings`, `repair_business_terms`, `repair_quotes`, `repair_settings`, `return_settings`, `section_manifest_versions`, `shipping_provider_settings`, `shop_products`, `stock_adjustments`, `stock_ledger_entries`, `stock_movements`, `store_status`, `subscription_events`, `support_settings`, `traceability_events`, `vendor_subscriptions`, `vendor_supply_reviews`, `warehouse_receipt_audits`, `warehouse_receipts` | Retain the structured record and the historical UUID reference. The referenced identity becomes the tombstone. |
| DELETE | Redis refresh, sign-in OTP, account-deletion OTP, cart, cart instructions, tips, rider location | Remove current keys for the deleting account. Login and deletion use separate OTP namespaces. |
| DELETE | Recent searches and saved devices | No dedicated backend table or Redis store was found for either through migration 246. Ad-click search text and browser/session identifiers linked to the account are handled above. Client-local copies fall under the corresponding app work. |
| RETAIN-minimal for legal/tax | `sell_imei_blocklist` | Fraud blocklist stores an identifier used to decline flagged inventory. It has no ownership link to the deleting user. Subject-linked checks are erased. |
| RETAIN-minimal for legal/tax | `listing_units`, `listing_qc_events`, `listing_invoices` | Retain physical inventory identifiers, traceability and sealed invoices. Listing devices belong to catalog inventory. Seller-submitted request identifiers and evidence are scrubbed on the request side. |
| BLOCKER | `orders`, `scheduled_orders`, `bulk_orders`, `refund_requests`, `support_tickets`, `b2b_orders`, `wallets`, `users`, `ad_wallets`, `settlement_ledger`, `auction_registrations`, `auction_bids`, `auctions`, `settlement_payouts`, `vendor_withdrawals`, `seller_orders`, `sell_requests`, `repair_requests`, `shop_products`, `procurement_supply_orders` | Active orders, open returns and disputes, positive balances, open auctions and pending payouts, open sell/exchange/repair cases, or active vendor obligations prevent deletion. |
| RETAIN-minimal for legal/tax, review pending | `provider_webhook_events`, `outbox_events`, `audit_logs` | Review append-only audit snapshots and generic delivery payloads separately. The runtime role has append-only permissions on the historical audit table. |
| DELETE | `media_deletion_queue` and provider media | Public URLs are queued through existing reference-aware triggers. The sweeper also handles private sell and repair files, with its existing bounded retry policy. Third-party files outside Dealkr’s storage and private invoice or KYC files have separate retention handling. |

## Configuration and verification

- Set a stable secret in `ACCOUNT_DELETION_PHONE_SALT` before enabling production deletion.
  The service uses HMAC-SHA-256 over the normalized phone. Non-production falls
  back to a per-process random salt, so persistent scratch stacks should also set a
  stable secret. Salt rotation requires a coordinated anti-fraud migration.
- After owner approval, set `ACCOUNT_DELETION_FINANCE_RETENTION_DAYS` and
  `ACCOUNT_DELETION_KYC_RETENTION_DAYS`. Unconfigured periods stay NULL. The
  response reports the latest applicable date when all applicable periods are
  configured. The plan’s proposed periods and backup window of at most 35 days require owner
  confirmation. A scheduled date is a marker. The retention job for KYC,
  sealed invoices and ledgers, provider-side erasure, backup configuration, and
  expiry of old logs are deployment follow-ups.
- Validate on a migrated scratch database and Redis, with the test-only flag
  `ACCOUNT_DELETION_TEST_DB=1`. The suite requires explicit loopback
  `DB_HOST` and `REDIS_HOST`, explicit `DB_PORT`, `REDIS_PORT` and `DB_USER`,
  and a `DB_NAME` containing `scratch` or `test`. It creates and removes
  its own throwaway accounts. The director can run
  `npx vitest run tests/integration/account-deletion.integration.test.js tests/unit/auth/account-deletion-blockers.test.js tests/unit/auth/multi-role-login.test.js`
  with those values in the environment.
