-- Single-store mode: every customer is served by the platform shop.
-- Older accounts kept allocations to other shops (or none), so two accounts at
-- the same place saw different products. Make the platform shop every
-- customer's primary allocation. Idempotent; does nothing if no platform shop.
DO $$
DECLARE
  platform_id UUID;
BEGIN
  SELECT id INTO platform_id FROM shops
   WHERE is_platform = true AND is_active = true AND deleted_at IS NULL
   ORDER BY created_at ASC LIMIT 1;
  IF platform_id IS NULL THEN RETURN; END IF;

  -- Demote any other primary for customers not already primary on the platform shop.
  UPDATE user_shop_allocations a SET is_primary = false
   WHERE a.shop_id <> platform_id AND a.is_primary
     AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id AND u.role IN ('CUSTOMER','RIDER'));

  -- Give every customer the platform shop as primary (create or promote).
  INSERT INTO user_shop_allocations (user_id, shop_id, distance_km, matched_pincode, is_primary)
  SELECT u.id, platform_id, NULL, NULL, true
    FROM users u
   WHERE u.role IN ('CUSTOMER','RIDER') AND u.deleted_at IS NULL
  ON CONFLICT (user_id, shop_id) DO UPDATE SET is_primary = true;
END $$;
