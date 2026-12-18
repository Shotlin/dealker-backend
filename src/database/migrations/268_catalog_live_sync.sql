-- Keep the customer catalogue live.
--
-- 1. Stock and "available" must agree. Many code paths change
--    shop_products.stock_quantity directly (auction stock release, B2B device
--    release, payment expiry, wholesale edits). Only one of them flipped
--    is_available back on, so a listing could have stock but stay hidden from
--    every customer forever (found live: a laptop whose auction set its stock
--    aside and later released it). This trigger applies the same rule for all
--    paths:
--      stock -> 0                    : hide it, mark sold_out_at
--      stock back > 0 after sold out : show it again
--    A listing a vendor switched off by hand (sold_out_at IS NULL) stays off,
--    and so does one whose stock a live auction is holding (stock_reserved).
--
-- 2. Tell the API when catalogue rows change (pg_notify 'dealkr_catalog') so
--    it clears its Redis product/home caches at once instead of serving old
--    lists for 10-30 minutes.

-- True while an auction has set this listing's stock aside.
CREATE OR REPLACE FUNCTION shop_product_held_by_auction(sp_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM auctions a
     WHERE a.shop_product_id = sp_id AND a.stock_reserved
       AND a.status IN ('PENDING_APPROVAL', 'SCHEDULED', 'LIVE', 'PAUSED', 'AWAITING_PAYMENT'))
$$;

CREATE OR REPLACE FUNCTION trg_shop_products_stock_availability() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.stock_quantity IS DISTINCT FROM OLD.stock_quantity THEN
    IF COALESCE(NEW.stock_quantity, 0) <= 0 AND COALESCE(OLD.stock_quantity, 0) > 0 THEN
      IF NEW.is_available THEN
        NEW.is_available := false;
        NEW.sold_out_at := COALESCE(NEW.sold_out_at, NOW());
      END IF;
    ELSIF COALESCE(NEW.stock_quantity, 0) > 0 AND NOT NEW.is_available
          AND NEW.sold_out_at IS NOT NULL AND NEW.deleted_at IS NULL
          AND NOT shop_product_held_by_auction(NEW.id) THEN
      NEW.is_available := true;
      NEW.sold_out_at := NULL;
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_shop_products_stock_availability ON shop_products;
CREATE TRIGGER trg_shop_products_stock_availability
  BEFORE UPDATE OF stock_quantity ON shop_products
  FOR EACH ROW EXECUTE FUNCTION trg_shop_products_stock_availability();

-- Repair listings already stuck (in stock, auto-sold-out flag still set).
UPDATE shop_products
   SET is_available = true, sold_out_at = NULL, updated_at = NOW()
 WHERE deleted_at IS NULL AND stock_quantity > 0
   AND is_available = false AND sold_out_at IS NOT NULL
   AND NOT shop_product_held_by_auction(id);

CREATE OR REPLACE FUNCTION trg_notify_catalog_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Row-level, so an UPDATE that matches no rows sends nothing; Postgres
  -- folds identical notifications in one transaction into one.
  PERFORM pg_notify('dealkr_catalog', TG_TABLE_NAME);
  RETURN NULL;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['shop_products', 'products', 'shops'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_notify_catalog_change ON %I', t);
    -- (auctions are left out on purpose: bids and view counts update them
    -- constantly; auction stock moves through shop_products anyway)
    EXECUTE format('CREATE TRIGGER trg_notify_catalog_change AFTER INSERT OR UPDATE OR DELETE ON %I
                    FOR EACH ROW EXECUTE FUNCTION trg_notify_catalog_change()', t);
  END LOOP;
END $$;
