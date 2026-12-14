-- 266: Lead fee + commission on vendor-to-vendor demand deals (the seller whose offer is accepted pays). Starts OFF.
ALTER TABLE deal_fee_settings DROP CONSTRAINT IF EXISTS deal_fee_settings_section_check;
ALTER TABLE deal_fee_settings ADD CONSTRAINT deal_fee_settings_section_check
  CHECK (section IN ('SELL', 'REPAIR', 'BULK_REPAIR', 'AUCTION', 'PRODUCT', 'DEMAND'));
ALTER TABLE deal_charges DROP CONSTRAINT IF EXISTS deal_charges_section_check;
ALTER TABLE deal_charges ADD CONSTRAINT deal_charges_section_check
  CHECK (section IN ('SELL', 'REPAIR', 'BULK_REPAIR', 'PRODUCT', 'DEMAND'));
INSERT INTO deal_fee_settings (section, lead_slabs, commission_slabs) VALUES
  ('DEMAND', '[{"upTo":null,"fee":99}]', '[{"upTo":null,"type":"PERCENT","value":5}]')
ON CONFLICT (section) DO NOTHING;
