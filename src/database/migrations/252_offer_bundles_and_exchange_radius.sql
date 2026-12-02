-- 252_offer_bundles_and_exchange_radius.sql
-- 1. Offer bundles: a BUNDLE category may carry live rules (brand / category / tag / min discount) on top of
--    its hand-picked products, so "Apple 50% off" fills itself. Additive; NULL = hand-picked only (as before).
-- 2. Exchange is only shown to customers within N km of a vendor that offers it (default 5 km, editable).
ALTER TABLE categories ADD COLUMN IF NOT EXISTS bundle_rules JSONB;
ALTER TABLE sell_settings ADD COLUMN IF NOT EXISTS exchange_radius_km NUMERIC(5,1) NOT NULL DEFAULT 5;
