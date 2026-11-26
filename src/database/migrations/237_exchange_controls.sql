ALTER TABLE categories ADD COLUMN exchange_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE products ADD COLUMN exchange_enabled boolean NOT NULL DEFAULT true;
ALTER TABLE categories ALTER COLUMN exchange_enabled SET DEFAULT false;
