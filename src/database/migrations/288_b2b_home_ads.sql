-- Hand-picked B2B listings pinned into the existing sections of the vendor app's B2B market home.
-- Nothing else about a section is configurable: the dashboard only adds / removes products.
CREATE TABLE IF NOT EXISTS b2b_section_products (
  section_key VARCHAR(40) NOT NULL,
  listing_id  UUID NOT NULL,
  position    INT NOT NULL DEFAULT 0,
  created_by  UUID,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (section_key, listing_id)
);
CREATE INDEX IF NOT EXISTS b2b_section_products_key_idx ON b2b_section_products (section_key, position);
