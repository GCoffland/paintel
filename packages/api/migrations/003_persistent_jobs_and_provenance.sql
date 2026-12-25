-- ============================================================================
-- paintel Migration 003: 2-Lane Persistent Queue, Fast-Track RSS & Provenance
-- Non-destructive & idempotent. Safe for least-privilege runtime application roles.
-- ============================================================================

-- 1. Persistent 2-Lane PostgreSQL Work Queue (io vs gpu)
CREATE TABLE IF NOT EXISTS background_jobs (
  id               BIGSERIAL PRIMARY KEY,
  kind             TEXT NOT NULL,
  lane             TEXT NOT NULL CHECK (lane IN ('io', 'gpu')),
  status           TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  label            TEXT NOT NULL,
  target_name      TEXT,
  source_id        INT REFERENCES sources(id) ON DELETE SET NULL,
  feed_id          INT REFERENCES feeds(id) ON DELETE SET NULL,
  payload          JSONB NOT NULL DEFAULT '{}'::jsonb,
  progress_message TEXT,
  result_summary   TEXT,
  error_message    TEXT,
  attempts         INT NOT NULL DEFAULT 0,
  max_attempts     INT NOT NULL DEFAULT 2,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at       TIMESTAMPTZ,
  finished_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_background_jobs_queued_lane
  ON background_jobs (lane, created_at ASC, id ASC)
  WHERE status = 'queued';

CREATE INDEX IF NOT EXISTS idx_background_jobs_recent
  ON background_jobs (finished_at DESC)
  WHERE status IN ('succeeded', 'failed', 'cancelled');

-- 2. Scoped Two-Tier RSS Extraction (llm_extract remains default)
ALTER TABLE sources
  ADD COLUMN IF NOT EXISTS extraction_mode TEXT NOT NULL DEFAULT 'llm_extract'
    CHECK (extraction_mode IN ('llm_extract', 'fast_rss'));

ALTER TABLE sources
  ADD COLUMN IF NOT EXISTS default_entity_type TEXT NOT NULL DEFAULT 'article'
    CHECK (default_entity_type IN ('article', 'media', 'discussion', 'listing'));

-- 3. Multi-Source Provenance (item_sources), System Metadata & Per-Feed Source Filters
CREATE TABLE IF NOT EXISTS item_sources (
  item_id       BIGINT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  source_id     INT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (item_id, source_id)
);

CREATE INDEX IF NOT EXISTS idx_item_sources_source
  ON item_sources (source_id, item_id);

INSERT INTO item_sources (item_id, source_id, first_seen_at, last_seen_at)
SELECT id, source_id, created_at, last_seen_at
FROM items
WHERE source_id IS NOT NULL
ON CONFLICT (item_id, source_id) DO NOTHING;

ALTER TABLE items
  ADD COLUMN IF NOT EXISTS system_meta JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE feeds
  ADD COLUMN IF NOT EXISTS include_source_ids INT[] NOT NULL DEFAULT '{}';

ALTER TABLE feeds
  ADD COLUMN IF NOT EXISTS exclude_source_ids INT[] NOT NULL DEFAULT '{}';
