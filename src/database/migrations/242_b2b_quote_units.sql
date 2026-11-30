-- NULL preserves existing quantity-only quotations.
ALTER TABLE b2b_quotes ADD COLUMN IF NOT EXISTS unit_nos INTEGER[];
