-- Videos are compressed on the phone and limited to 2 minutes (checked by the app and the server).
-- Room for a 2-minute compressed repair video, and one optional video per offered device.
ALTER TABLE repair_settings ALTER COLUMN max_video_mb SET DEFAULT 500;
UPDATE repair_settings SET max_video_mb = 500 WHERE max_video_mb < 500;
ALTER TABLE listing_units ADD COLUMN IF NOT EXISTS qc_video_url TEXT;
