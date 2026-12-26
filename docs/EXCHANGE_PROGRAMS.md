# Exchange programmes (exchange for any product)

Customers can trade in an old device against **any** product the business chooses, not just phones. The dashboard owns the rules; the customer app only reads them.

Migration: `223_exchange_programs.sql`. Code: `src/modules/sell-requests/exchange-programs.service.js` (+ routes in `sell-requests.routes.js`). Test: `tests/integration/exchange-programs.integration.test.js`.

## Model

| Table | Meaning |
|---|---|
| `exchange_device_types` | Kinds of OLD device accepted: `key` (stored in `sell_device_models.category`), `label`, `icon` (`phone, tablet, laptop, headphones, earbuds, watch, speaker, camera, console, other`), and which questions the app asks (`needs_imei`, `has_screen`, `has_battery`, `has_camera`). Seeded: Smartphone, Tablet, Laptop, Headphones, Smartwatch, Speaker. |
| `exchange_programs` | "Products in these categories (incl. sub-categories, or these product ids) can be bought with a trade-in of these device types". `max_value_pct` caps the credit as a share of the new product's price (₹1,000 headphones at 60% -> at most ₹600 off). |
| `sell_device_models` | Catalogue of accepted old models with `base_price` (value in mint condition, top variant). Now accepts any device type key (CHECK constraint removed). |

A product with **no active programme shows no exchange**. Valuation is unchanged: server-side, same engine and deduction rules as Sell (age, condition, battery, accessories…). Non-phone devices send neutral defaults for questions they do not have (e.g. battery 100) — the app decides from the type flags.

IMEI: phones/tablets need a Luhn-valid IMEI (blocklist checked). Other types take no IMEI; the server stores an `NA-xxxx` placeholder (or the serial if given). `sell_requests.imei` is now `VARCHAR(32)` with format check `15 digits OR 3-32 alphanumerics/-`.

## API

Customer (`/api/v1/exchange-requests`)
- `GET /for-product/:productId` (public) → `{ eligible, price, maxValue, types:[{key,label,icon,needsImei,hasScreen,hasBattery,hasCamera,models,upTo,typical,from}] }`. `upTo/typical/from` come from the live catalogue (max / median / min `base_price` of the type's models) capped at the programme share of the price.
- `GET /options/:productId` (auth) → same + `models` (only the accepted types).
- `POST /quote` now also takes `productId` and returns `credit` = `min(value, cap)`.
- `POST /` with `exchange.productId`: the old device's type must be accepted for that product (`NOT_ELIGIBLE` otherwise) and `exchange.tradeInValue` is the capped credit.

Dashboard (`/api/v1/manage/exchange-requests`, permission `exchange_requests.view|manage`, platform staff)
- `GET/POST /types`, `PUT /types/:key`
- `GET/POST /programs`, `PUT/DELETE /programs/:id`
- Device models are still edited at `POST/PUT /manage/sell-requests/models` (permission `sell_requests.settings`); `category` must be an existing device type.

UI: Dashboard → Sell Requests → Settings → **Exchange programmes** tab (programmes + old-device types) and **Device catalogue** tab (models).

## Seeding everyday devices

`node scripts/seed-exchange-catalogue.mjs` adds 31 headphone / smartwatch / speaker models with realistic mint-condition values, copies brand logos from `assets/brand-logos/` to `$UPLOAD_DIR/brands/` and links them (`UPLOADS_BASE_URL` = public URL of that folder), and — only when no programme exists — creates starter programmes by matching your category names (phone/tablet, laptop, headphones/earbuds/audio, watch, speaker). Safe to re-run. Review the programmes in the dashboard afterwards.

## Known gaps
- A customer's saved exchange is still linked to the order by staff (`link-order`), as before; there is no in-cart "apply exchange" yet.
- Programmes target categories and product ids; the dashboard UI offers categories only (product ids are supported by the API).
- Brands without a logo file show a letter badge in the app.


## Exchange on the order — deduction, pickup at delivery (2026-11-30, migration 248)

Source: support video `docs/support/video-2026-11-30-exchange-transcript.md` (exchange value was not deducted anywhere).

**Flow.** Customer saves an exchange (device, IMEI for phones/tablets, condition answers, 3 photos + optional video via `POST /exchange-requests/media`, then `POST /exchange-requests` with `mediaIds`; the request now also stores `exchange.productId`) → `POST /cart/exchange {productId, requestId}` applies it → the cart bill, checkout and `POST /orders` all deduct the SAME server-computed credit → order creation freezes it and creates the pickup task.

**One resolver.** `order-exchanges.service.js#resolveForCart` is used by `BillSummaryService` and `OrdersService.placeOrder`. Credit = `min(request quote, programme cap % of current price, unit price)`; requests that are cancelled, already used, someone else's, for a product no longer in the cart, or in a wholesale cart are silently ignored. Deducted LAST (after fees and GST, before wallet/points). Platform-funded: vendor item price, commission and payout are unchanged.

**Tables (248).** `cart_exchanges` (apply), `order_exchanges` (snapshot: credit, programme id, device JSON incl. IMEI/condition/QA/deductions, media ids, status, check result, revalued amount, difference due), `order_exchange_events`, `orders.exchange_discount_amount`. Media stays in `sell_request_media` (immutable); signed URLs are minted per read.

**Pickup statuses.** `SCHEDULED → PICKUP_WITH_DELIVERY (parcel OUT_FOR_DELIVERY, automatic) → COLLECTED → VERIFIED → COMPLETED`; `REVALUED` (worth less) / `REJECTED` (not accepted); `CANCELLED` when the order/parcel is cancelled before collection (request is freed). A parcel marked DELIVERED before collection never fails the courier webhook: the task is flagged `needs_attention`.

**Status sync.** Migration 248 also adds DB triggers on `seller_orders.status` / `orders.status`, so every writer (Shiprocket/Porter webhooks, dashboard, admin overrides, cancellations) moves the pickup to PICKUP_WITH_DELIVERY, flags delivered-without-pickup, or frees the exchange on cancel.

**Rule when the device does not match (decision to confirm).** Customer pays the difference: `REVALUED` → credit − new value; `REJECTED` → the whole credit. For COD/PARTIAL it is added to `orders.total_payable` and `amount_due` (collected at delivery by the existing roll-up). For prepaid orders it is only recorded (`difference_due`) and staff must collect it.

**API.** Customer: `GET/POST /cart/exchange`, `DELETE /cart/exchange/:productId`; `GET /cart/summary` → `exchange:{total,items[]}`; `GET /orders/:id` → `exchangeDiscount`, `exchanges[]` (device, media, steps, events); `GET /orders` → short `exchange`. `POST /exchange-requests/quote` with `productId` also returns `price`, `netPrice`. Vendor/platform staff (`seller_orders.view|manage`): `GET /seller-orders/:id` → `exchanges[]` (+QC outcome, declared answers); `GET /manage/orders` rows carry `exchange`; `GET /order-exchanges/:id`, `POST /order-exchanges/:id/{collect,verify,complete,revalue,reject}` (vendor only for their own parcel). `verify` compares a supplied IMEI with the declared one on the server.

**Tests.** `tests/integration/order-exchanges.integration.test.js` (11 tests, real DB + Redis, whole HTTP stack; `SELL_TEST_DB=1`).

**Known gaps.** No dashboard screen for the pickup actions yet (API only; vendor app has buttons). An unpaid ONLINE order that is abandoned (not cancelled) keeps the exchange linked until cancelled. Prepaid difference is not auto-collected. Checkout totals in `placeOrder` still use the flat ₹25/₹5 fees (pre-existing), so the final order total can differ by a few rupees from `GET /cart/summary`; the exchange deduction itself is identical in both.

## The address the order goes to decides (2026-12-26, no migration)

- `GET /cart/summary?addressId=` and `POST /orders` now check the exchange radius (`sell_settings.exchange_radius_km`, dashboard → Settings → Request radius) for the CHOSEN address. Before, the default address was always used, so another delivery address could wrongly keep or lose the credit.
- The distance is measured to the shop that sends that cart line (it collects the old device). An address without a map pin is never decided with another address.
- An exchange that cannot be used gives no credit and comes back in `exchangeBlocked[]` (`reason` TOO_FAR | NO_LOCATION | NO_LIVE_SELLER | NOT_OFFERED, `title`, `message`, `nearestKm`, `radiusKm`, `addressIssue`). `exchange` stays null. The saved exchange is kept, so an address inside the radius brings it back.
- One switch per product (`products.exchange_enabled`): vendor app and dashboard (Products → Exchange column, product sheet, bulk, filter) change the same value; the last change counts. The category switch and an active programme are still needed; the dashboard says which one is missing, and can add one product to a programme.
- Dealkr-owned products have no radius (unchanged).
