-- Ad blocks on the vendor app's B2B market home, built in the dashboard: banner artwork + hand-picked B2B listings.
-- (Superseded by 289_b2b_section_products.sql; this table is no longer used. Kept because it already ran on live.)
CREATE TABLE IF NOT EXISTS b2b_home_ads (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title       VARCHAR(80) NOT NULL,
  subtitle    VARCHAR(120),
  banner_url  TEXT,
  bg_color    VARCHAR(9) NOT NULL DEFAULT '#1D4FFF',
  listing_ids UUID[] NOT NULL DEFAULT '{}',
  sort_order  INT NOT NULL DEFAULT 0,
  is_active   BOOLEAN NOT NULL DEFAULT TRUE,
  created_by  UUID,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
