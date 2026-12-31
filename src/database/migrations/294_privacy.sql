-- DPDP: proof of consent, requests from people about their own data, and nominees.
CREATE TABLE IF NOT EXISTS consent_records (
  id             bigserial PRIMARY KEY,
  user_id        uuid NOT NULL REFERENCES users(id),
  app            text NOT NULL CHECK (app IN ('CUSTOMER', 'VENDOR', 'WEB')),
  purpose        text NOT NULL CHECK (purpose IN ('TERMS_PRIVACY', 'AGE_18', 'MARKETING')),
  granted        boolean NOT NULL,
  policy_version text NOT NULL,
  language       text NOT NULL DEFAULT 'en',
  created_at     timestamptz NOT NULL DEFAULT now()
);
-- Never updated: a change of mind is a new row, the newest row wins.
CREATE INDEX IF NOT EXISTS consent_records_user_idx ON consent_records (user_id, purpose, id DESC);

CREATE TABLE IF NOT EXISTS privacy_requests (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id),
  type       text NOT NULL CHECK (type IN ('ACCESS', 'CORRECTION', 'ERASURE', 'WITHDRAWAL', 'GRIEVANCE')),
  details    text NOT NULL DEFAULT '',
  status     text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'IN_PROGRESS', 'RESOLVED', 'REJECTED')),
  response   text,
  due_at     timestamptz NOT NULL DEFAULT now() + interval '90 days',
  handled_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS privacy_requests_user_idx ON privacy_requests (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS privacy_requests_open_idx ON privacy_requests (status, due_at);

CREATE TABLE IF NOT EXISTS privacy_nominees (
  user_id    uuid PRIMARY KEY REFERENCES users(id),
  name       text NOT NULL,
  phone      text NOT NULL,
  relation   text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
