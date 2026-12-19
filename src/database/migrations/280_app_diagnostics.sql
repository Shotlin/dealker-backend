-- Field diagnostics sent by the customer app: startup steps, API calls, errors, current screen.
-- Used to see why a phone is stuck. Rows older than 14 days are pruned by the service.
CREATE TABLE IF NOT EXISTS app_diagnostic_events (
  id           BIGSERIAL PRIMARY KEY,
  device_id    VARCHAR(64)  NOT NULL,
  session_id   VARCHAR(64)  NOT NULL,
  user_id      UUID,
  app_version  VARCHAR(32),
  platform     VARCHAR(16),
  event        VARCHAR(64)  NOT NULL,
  level        VARCHAR(8)   NOT NULL DEFAULT 'info',
  data         JSONB        NOT NULL DEFAULT '{}'::jsonb,
  client_at    TIMESTAMPTZ,
  ip           VARCHAR(64),
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_app_diag_device_time ON app_diagnostic_events (device_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_app_diag_time ON app_diagnostic_events (created_at DESC);
