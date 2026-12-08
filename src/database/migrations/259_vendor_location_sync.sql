-- 259: a vendor's map pin and the pin customers' "nearby" search reads must never disagree.
--
-- Every nearby feature (repairs, exchange, sell, B2B demand, product search) reads shops.lat/lng, while the vendor app
-- saves the pin on vendor_profiles.latitude/longitude. The application copies the pin across on a profile save, but a
-- profile write through any other path (older app/API versions, support SQL, imports) left the shop at the OLD place:
-- the vendor "moved" but never appeared near their new customers.
--
--   1. trigger: whenever the profile pin changes, the vendor's shops follow in the same transaction;
--   2. one-time repair of vendors that are already out of step (the profile pin is newer than the shop's);
--   3. a shop's own pincode is always one of its serviceable pincodes.
-- Redis shop caches are cleared by the application's boot-time reconcile (see utils/vendor-geo-reconcile.js).

CREATE OR REPLACE FUNCTION sync_vendor_profile_pin_to_shops() RETURNS trigger AS $$
BEGIN
  IF NEW.latitude IS NULL OR NEW.longitude IS NULL THEN RETURN NEW; END IF;
  IF NEW.latitude < -90 OR NEW.latitude > 90 OR NEW.longitude < -180 OR NEW.longitude > 180 THEN RETURN NEW; END IF;
  IF NEW.latitude = 0 AND NEW.longitude = 0 THEN RETURN NEW; END IF;   -- "no location" placeholder, never a real shop
  UPDATE shops
     SET lat = NEW.latitude, lng = NEW.longitude, updated_at = NOW()
   WHERE vendor_id = NEW.vendor_id AND is_platform = false AND deleted_at IS NULL
     AND (lat IS DISTINCT FROM NEW.latitude OR lng IS DISTINCT FROM NEW.longitude);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_vendor_profile_pin_to_shops ON vendor_profiles;
CREATE TRIGGER trg_vendor_profile_pin_to_shops
  AFTER INSERT OR UPDATE OF latitude, longitude ON vendor_profiles
  FOR EACH ROW EXECUTE FUNCTION sync_vendor_profile_pin_to_shops();

-- One-time repair: shops that sit at a placeholder / unset pin, or older than the vendor's saved pin.
UPDATE shops s
   SET lat = p.latitude, lng = p.longitude, updated_at = NOW()
  FROM vendor_profiles p
 WHERE p.vendor_id = s.vendor_id AND s.is_platform = false AND s.deleted_at IS NULL
   AND p.latitude BETWEEN -90 AND 90 AND p.longitude BETWEEN -180 AND 180 AND NOT (p.latitude = 0 AND p.longitude = 0)
   AND (s.lat IS DISTINCT FROM p.latitude OR s.lng IS DISTINCT FROM p.longitude)
   AND ((s.lat = 0 AND s.lng = 0) OR p.updated_at > COALESCE(s.updated_at, s.created_at));

UPDATE shops
   SET serviceable_pincodes = array_append(serviceable_pincodes, pincode)
 WHERE vendor_id IS NOT NULL AND is_platform = false AND deleted_at IS NULL
   AND pincode ~ '^[1-9][0-9]{5}$' AND NOT (pincode = ANY(serviceable_pincodes));
