-- Full step-by-step device checklist recorded at inspection of a sell/exchange request.
-- {version, answers: {<check key>: <value>}}; NULL for inspections done with the short form.
ALTER TABLE sell_request_qc ADD COLUMN IF NOT EXISTS checklist JSONB;
