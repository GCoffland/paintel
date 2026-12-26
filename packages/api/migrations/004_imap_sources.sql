-- =============================================================================
-- 004_imap_sources.sql
-- Idempotent non-destructive schema evolution for Direct IMAP Email Ingestion:
-- 1. Updates `sources_source_type_check` on `sources` to allow
--    ('scrape', 'rss', 'ical', 'imap').
-- 2. Updates `pipeline_logs_stage_check` on `pipeline_logs` to allow `'imap'`.
-- Contains ZERO DROP TABLE / DROP COLUMN / TRUNCATE / ROLE / CREATE EXTENSION.
-- =============================================================================

ALTER TABLE sources
  DROP CONSTRAINT IF EXISTS sources_source_type_check;

ALTER TABLE sources
  ADD CONSTRAINT sources_source_type_check CHECK (
    source_type IN ('scrape', 'rss', 'ical', 'imap')
  );

ALTER TABLE pipeline_logs
  DROP CONSTRAINT IF EXISTS pipeline_logs_stage_check;

ALTER TABLE pipeline_logs
  ADD CONSTRAINT pipeline_logs_stage_check CHECK (
    stage IN (
      'scout', 'scrape', 'miniflux', 'ical', 'imap', 'one_hop', 'extract',
      'geocode', 'image_hash', 'embed', 'rules', 'alerts', 'sync', 'gc'
    )
  );
