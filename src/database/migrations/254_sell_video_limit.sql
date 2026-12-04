-- Sell/exchange videos are compressed on the phone before upload, so long videos must not hit
-- the old 100 MB default. 500 MB is the highest value the column allows.
ALTER TABLE sell_settings ALTER COLUMN max_video_mb SET DEFAULT 500;
UPDATE sell_settings SET max_video_mb = 500 WHERE max_video_mb < 500;
