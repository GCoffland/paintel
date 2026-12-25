-- =============================================================================
-- 002_system_settings_and_backoff.sql
-- Global polling settings store + nullable per-source poll_interval_mins & 24h backoff tracking.
-- =============================================================================

CREATE TABLE IF NOT EXISTS system_settings (
  key VARCHAR(64) PRIMARY KEY,
  value_json JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO system_settings (key, value_json, updated_at)
VALUES ('default_poll_interval_mins', '180'::jsonb, NOW())
ON CONFLICT (key) DO NOTHING;

ALTER TABLE sources ALTER COLUMN poll_interval_mins DROP NOT NULL;
ALTER TABLE sources ALTER COLUMN poll_interval_mins SET DEFAULT NULL;
ALTER TABLE sources ADD COLUMN IF NOT EXISTS first_failing_at TIMESTAMPTZ;
