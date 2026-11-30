-- Photos and files in the sale, repair and auction chats (support and returns already carry them on support_messages).
-- A message may now be attachments only, so the "body has at least 1 character" rule becomes "body or an attachment".
ALTER TABLE sell_request_messages ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE repair_messages       ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE auction_messages      ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE sell_request_messages DROP CONSTRAINT IF EXISTS sell_request_messages_body_check;
ALTER TABLE sell_request_messages ADD CONSTRAINT sell_request_messages_body_check
  CHECK (length(body) <= 1000 AND (length(body) >= 1 OR jsonb_array_length(attachments) > 0));

ALTER TABLE repair_messages DROP CONSTRAINT IF EXISTS repair_messages_body_check;
ALTER TABLE repair_messages ADD CONSTRAINT repair_messages_body_check
  CHECK (char_length(body) <= 1000 AND (char_length(body) >= 1 OR jsonb_array_length(attachments) > 0));

ALTER TABLE auction_messages DROP CONSTRAINT IF EXISTS auction_messages_body_check;
ALTER TABLE auction_messages ADD CONSTRAINT auction_messages_body_check
  CHECK (char_length(body) <= 1000 AND (char_length(body) >= 1 OR jsonb_array_length(attachments) > 0));
