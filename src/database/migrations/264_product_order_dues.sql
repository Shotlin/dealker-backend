-- 264: Product orders can leave a vendor owing Dealkr (cash collected by the vendor, or an advance smaller than
-- the commission). The shortfall is kept with the other vendor dues (261_deal_fees.sql).
ALTER TABLE deal_fee_settings DROP CONSTRAINT IF EXISTS deal_fee_settings_section_check;
ALTER TABLE deal_fee_settings ADD CONSTRAINT deal_fee_settings_section_check
  CHECK (section IN ('SELL', 'REPAIR', 'BULK_REPAIR', 'AUCTION', 'PRODUCT'));
ALTER TABLE deal_charges DROP CONSTRAINT IF EXISTS deal_charges_section_check;
ALTER TABLE deal_charges ADD CONSTRAINT deal_charges_section_check
  CHECK (section IN ('SELL', 'REPAIR', 'BULK_REPAIR', 'PRODUCT'));
-- Only here so the dues lists can join to it: product orders have no lead fee and their rates are commission_rules.
INSERT INTO deal_fee_settings (section) VALUES ('PRODUCT') ON CONFLICT (section) DO NOTHING;
