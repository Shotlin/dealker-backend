-- 260_sms_settings.sql
-- Dashboard-managed SMS OTP (2Factor.in): API key (encrypted), OTP template name, an on/off switch and the
-- short list of phone numbers that keep the fixed demo OTP (store reviewers / demo accounts).
-- Everyone else receives a real SMS. One GLOBAL row, same singleton shape as ola_maps_settings (115).

CREATE TABLE IF NOT EXISTS sms_settings (
  id                    UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

  api_key               TEXT NULL,                 -- AES-256-GCM via utils/encryption.js, never plaintext
  template_name         TEXT NULL,                 -- the OTP template name approved on 2Factor (DLT)
  is_enabled            BOOLEAN NOT NULL DEFAULT FALSE,

  -- 10-digit phones that always use the demo OTP and never get a real SMS.
  demo_phones           TEXT[] NOT NULL DEFAULT '{}',

  last_tested_at        TIMESTAMPTZ NULL,          -- key + balance check
  last_test_status      VARCHAR(10) NULL CONSTRAINT chk_sms_last_test_status CHECK (last_test_status IS NULL OR last_test_status IN ('SUCCESS', 'FAILED')),
  last_test_message     TEXT NULL,

  last_otp_test_at      TIMESTAMPTZ NULL,          -- a real SMS sent to a phone and typed back
  last_otp_test_status  VARCHAR(10) NULL CONSTRAINT chk_sms_last_otp_status CHECK (last_otp_test_status IS NULL OR last_otp_test_status IN ('SUCCESS', 'FAILED')),
  last_otp_test_message TEXT NULL,

  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by            UUID NULL REFERENCES users(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sms_settings_singleton ON sms_settings ((1));

-- Seed: SMS off until a key is pasted; the demo numbers that must keep working with the demo OTP.
INSERT INTO sms_settings (api_key, is_enabled, demo_phones)
SELECT NULL, FALSE, ARRAY['9000000001','9000000003','9700020101','9700020102','9700020103','9700020104']
WHERE NOT EXISTS (SELECT 1 FROM sms_settings);
