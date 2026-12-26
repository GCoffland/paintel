import { describe, expect, it } from 'vitest';
import { buildApiApp } from '../src/app.js';
import { loadApiConfig } from '../src/config.js';
import { createPgliteTestPool } from './helpers/pglite-db.js';
import {
  checkRequiredExtensions,
  runMigrations,
} from '../src/db/migrations.js';
import {
  verifyLiveSchemaNonDestructive,
  writeSystemSettingJson,
} from '../src/db/pool.js';
import { SourcesRepository } from '../src/db/repositories/sources-repo.js';
import { PipelineEngine } from '../src/workers/pipeline.js';

describe('Versioned non-destructive SQL migrations on real WASM PostgreSQL + pgvector + PostGIS', () => {
  it('detects missing vector/postgis extensions with an actionable error message', async () => {
    const pool = await createPgliteTestPool({ enableExtensions: false });
    try {
      const check = await checkRequiredExtensions(pool);
      expect(check.ok).toBe(false);
      expect(check.missing).toEqual(expect.arrayContaining(['vector', 'postgis']));
      await expect(runMigrations(pool)).rejects.toThrow(/Missing required PostgreSQL extension/i);
    } finally {
      await pool.end();
    }
  });

  it('applies 001_baseline and 002_system_settings_and_backoff idempotently, seeds starter tags, and enforces items CHECK constraints', async () => {
    const pool = await createPgliteTestPool();
    try {
      const firstRun = await runMigrations(pool);
      expect(firstRun.applied).toEqual([
        '001_baseline.sql',
        '002_system_settings_and_backoff.sql',
        '003_persistent_jobs_and_provenance.sql',
        '004_imap_sources.sql',
      ]);

      // Re-running is an idempotent no-op
      const secondRun = await runMigrations(pool);
      expect(secondRun.applied).toEqual([]);
      expect(secondRun.alreadyApplied).toEqual([
        '001_baseline.sql',
        '002_system_settings_and_backoff.sql',
        '003_persistent_jobs_and_provenance.sql',
        '004_imap_sources.sql',
      ]);

      // Schema check passes 100%
      const schemaCheck = await verifyLiveSchemaNonDestructive(pool);
      expect(schemaCheck.ok).toBe(true);
      expect(schemaCheck.missingTables).toEqual([]);
      expect(schemaCheck.hasMatchItemsFn).toBe(true);

      // Starter tags seeded with NULL tag_embedding
      const tagsRes = await pool.query<{ slug: string; has_emb: boolean }>(
        `SELECT slug, (tag_embedding IS NOT NULL) AS has_emb FROM tags ORDER BY slug ASC`
      );
      expect(tagsRes.rows.length).toBe(14);
      expect(tagsRes.rows.every((t) => t.has_emb === false)).toBe(true);

      // System setting default_poll_interval_mins = 180 seeded
      const settingsRes = await pool.query<{ value_json: number }>(
        `SELECT value_json FROM system_settings WHERE key = $1::text`,
        ['default_poll_interval_mins']
      );
      expect(settingsRes.rows[0]?.value_json).toBe(180);

      // Verify sources.poll_interval_mins defaults to NULL
      const srcRes = await pool.query<{ id: number; poll_interval_mins: number | null }>(
        `INSERT INTO sources (name, url, source_type, status)
         VALUES ($1::text, $2::text, $3::text, $4::text)
         RETURNING id, poll_interval_mins`,
        ['Example Feed', 'https://example.org/feed.xml', 'rss', 'active']
      );
      expect(srcRes.rows[0].poll_interval_mins).toBeNull();

      // Verify items table CHECK constraints reject invalid schedule / price / media summary
      await expect(
        pool.query(
          `INSERT INTO items (url, url_hash, entity_type, title, starts_at, ends_at, content_hash)
           VALUES ($1::text, $2::text, 'event', 'Bad End Before Start', '2026-09-10T20:00:00Z'::timestamptz, '2026-09-10T18:00:00Z'::timestamptz, 'h1')`,
          ['https://example.org/e1', 'h-e1']
        )
      ).rejects.toThrow(/chk_event_end_after_start/i);

      await expect(
        pool.query(
          `INSERT INTO items (url, url_hash, entity_type, title, rrule, content_hash)
           VALUES ($1::text, $2::text, 'event', 'RRULE Without Start', 'FREQ=WEEKLY', 'h2')`,
          ['https://example.org/e2', 'h-e2']
        )
      ).rejects.toThrow(/chk_rrule_requires_start/i);

      await expect(
        pool.query(
          `INSERT INTO items (url, url_hash, entity_type, title, starts_at, content_hash)
           VALUES ($1::text, $2::text, 'article', 'Article With Schedule', '2026-09-10T20:00:00Z'::timestamptz, 'h3')`,
          ['https://example.org/e3', 'h-e3']
        )
      ).rejects.toThrow(/chk_non_event_no_schedule/i);

      await expect(
        pool.query(
          `INSERT INTO items (url, url_hash, entity_type, title, price, content_hash)
           VALUES ($1::text, $2::text, 'listing', 'Negative Price', -5, 'h4')`,
          ['https://example.org/e4', 'h-e4']
        )
      ).rejects.toThrow(/chk_price_non_negative/i);

      await expect(
        pool.query(
          `INSERT INTO items (url, url_hash, entity_type, title, summary, content_hash)
           VALUES ($1::text, $2::text, 'media', 'Meme With Summary', 'not allowed', 'h5')`,
          ['https://example.org/e5', 'h-e5']
        )
      ).rejects.toThrow(/chk_media_summary_null/i);

      // Verify match_items_for_tag(halfvec(1024), int) and PostGIS ST_DWithin work natively
      const unitVec = `[1,${new Array(1023).fill(0).join(',')}]`;
      await pool.query(
        `INSERT INTO items (
           source_id, url, url_hash, entity_type, title, summary,
           location_coords, embedding, content_hash
         ) VALUES (
           $1::int, $2::text, $3::text, 'event', 'Live Jazz Night', 'Downtown concert',
           ST_GeogFromText($4::text)::geography, $5::halfvec(1024), 'h-ok'
         )`,
        [
          srcRes.rows[0].id,
          'https://example.org/ok',
          'h-ok-url',
          'POINT(-122.3321 47.6062)',
          unitVec,
        ]
      );

      const matched = await pool.query<{
        id: number;
        title: string;
        summary: string | null;
        raw_text: string | null;
        tags: string[];
        cosine_sim: number;
      }>(
        `SELECT id, title, summary, raw_text, tags, cosine_sim
         FROM match_items_for_tag($1::halfvec(1024), $2::int)`,
        [unitVec, 10]
      );
      expect(matched.rows).toHaveLength(1);
      expect(matched.rows[0].title).toBe('Live Jazz Night');
      expect(matched.rows[0].cosine_sim).toBeCloseTo(1.0, 4);

      // Canonical rule_verifications verdict allows 'unknown' (matching ollama.ts & feed-sql.ts)
      await pool.query(
        `INSERT INTO rule_verifications (item_id, rule_hash, content_hash, verdict, reason)
         VALUES ($1::bigint, $2::text, $3::text, $4::text, $5::text)`,
        [matched.rows[0].id, 'r1', 'h-ok', 'unknown', 'Insufficient context']
      );

      // Checksum tamper detection
      await pool.query(
        `UPDATE schema_migrations SET checksum = $1::text WHERE version = $2::text`,
        ['tampered-sha256', '001_baseline.sql']
      );
      await expect(runMigrations(pool)).rejects.toThrow(/checksum mismatch/i);
    } finally {
      await pool.end();
    }
  }, 45_000);

  it('converges cleanly when upgrading an existing pre-provisioned Stage-1 database through 001..003 without overwriting existing user tags or failing on match_items_for_tag', async () => {
    const pool = await createPgliteTestPool();
    try {
      // Provision exact pre-existing Stage-1 schema (11 tables + 6-col match_items_for_tag + user tags)
      await pool.query(`
        CREATE TABLE tags (
          slug VARCHAR(64) PRIMARY KEY,
          name VARCHAR(100) NOT NULL,
          definition TEXT NOT NULL,
          tag_embedding halfvec(1024),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE sources (
          id SERIAL PRIMARY KEY,
          name VARCHAR(140) NOT NULL,
          url TEXT NOT NULL UNIQUE,
          source_type VARCHAR(16) NOT NULL DEFAULT 'scrape' CHECK (source_type IN ('scrape', 'rss', 'ical')),
          miniflux_feed_id BIGINT UNIQUE,
          status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'rejected')),
          is_verified_hub BOOLEAN NOT NULL DEFAULT FALSE,
          auto_tags TEXT[] NOT NULL DEFAULT '{}',
          timezone_hint VARCHAR(64) NOT NULL DEFAULT 'UTC',
          region_hint TEXT,
          default_coords GEOGRAPHY(POINT, 4326),
          last_markdown_hash TEXT,
          reject_reason TEXT,
          consecutive_failures INT NOT NULL DEFAULT 0,
          empty_polls INT NOT NULL DEFAULT 0,
          poll_interval_mins INT NOT NULL DEFAULT 180,
          last_polled_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE geocache (
          address_key TEXT PRIMARY KEY,
          formatted_address TEXT,
          coords GEOGRAPHY(POINT, 4326),
          retry_after TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE items (
          id BIGSERIAL PRIMARY KEY,
          source_id INT REFERENCES sources(id) ON DELETE SET NULL,
          url TEXT NOT NULL CHECK (url ~* '^https?://'),
          url_hash TEXT NOT NULL UNIQUE,
          entity_type VARCHAR(20) NOT NULL CHECK (entity_type IN ('event', 'personal', 'listing', 'media', 'discussion', 'article', 'place')),
          title TEXT NOT NULL,
          summary TEXT,
          image_url TEXT CHECK (image_url IS NULL OR image_url ~* '^https?://'),
          image_dhash BIT(64),
          published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          starts_at TIMESTAMPTZ,
          ends_at TIMESTAMPTZ,
          is_all_day BOOLEAN NOT NULL DEFAULT FALSE,
          timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
          rrule TEXT,
          rrule_until TIMESTAMPTZ,
          last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          expires_at TIMESTAMPTZ,
          CONSTRAINT chk_event_end_after_start CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at >= starts_at),
          CONSTRAINT chk_rrule_requires_start CHECK (rrule IS NULL OR starts_at IS NOT NULL),
          CONSTRAINT chk_non_event_no_schedule CHECK (entity_type = 'event' OR (starts_at IS NULL AND ends_at IS NULL AND rrule IS NULL AND rrule_until IS NULL)),
          CONSTRAINT chk_price_non_negative CHECK (price IS NULL OR price >= 0),
          location_name TEXT,
          location_address TEXT,
          location_coords GEOGRAPHY(POINT, 4326),
          is_remote BOOLEAN NOT NULL DEFAULT FALSE,
          price NUMERIC(10,2),
          is_free BOOLEAN NOT NULL DEFAULT FALSE,
          tags TEXT[] NOT NULL DEFAULT '{}',
          attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
          raw_text TEXT,
          is_leaf_enriched BOOLEAN NOT NULL DEFAULT FALSE,
          content_hash TEXT NOT NULL,
          embedding halfvec(1024),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE OR REPLACE FUNCTION match_items_for_tag(p_vec halfvec(1024), p_limit int DEFAULT 150)
        RETURNS TABLE (id bigint, title text, summary text, raw_text text, tags text[], cosine_sim float8)
        LANGUAGE sql STABLE AS $$
          SELECT i.id, i.title, i.summary, i.raw_text, i.tags, (1.0 - (i.embedding <=> p_vec))::float8 AS cosine_sim
          FROM items i
          WHERE i.embedding IS NOT NULL AND (i.expires_at IS NULL OR i.expires_at > NOW())
          ORDER BY i.embedding <=> p_vec ASC
          LIMIT p_limit;
        $$;
        CREATE TABLE seen_urls (
          url_hash TEXT PRIMARY KEY,
          url TEXT NOT NULL,
          canonical_item_id BIGINT REFERENCES items(id) ON DELETE SET NULL,
          rss_fingerprint TEXT,
          first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE feeds (
          id SERIAL PRIMARY KEY,
          slug VARCHAR(64) NOT NULL UNIQUE,
          name VARCHAR(120) NOT NULL,
          allowed_types TEXT[] NOT NULL DEFAULT '{event,personal,listing,media,discussion,article,place}',
          require_all_tags TEXT[] NOT NULL DEFAULT '{}',
          require_any_tags TEXT[] NOT NULL DEFAULT '{}',
          exclude_tags TEXT[] NOT NULL DEFAULT '{nsfw}',
          require_any_keywords TEXT[] NOT NULL DEFAULT '{}',
          require_all_keywords TEXT[] NOT NULL DEFAULT '{}',
          exclude_keywords TEXT[] NOT NULL DEFAULT '{}',
          center_name TEXT,
          center_coords GEOGRAPHY(POINT, 4326),
          radius_miles NUMERIC(6,1),
          include_remote BOOLEAN NOT NULL DEFAULT TRUE,
          max_price NUMERIC(10,2),
          allow_unpriced BOOLEAN NOT NULL DEFAULT TRUE,
          only_free BOOLEAN NOT NULL DEFAULT FALSE,
          max_age_days INT DEFAULT 21,
          seed_topics TEXT[] NOT NULL DEFAULT '{}',
          seed_embedding halfvec(1024),
          custom_rules JSONB NOT NULL DEFAULT '[]'::jsonb,
          auto_scout BOOLEAN NOT NULL DEFAULT TRUE,
          push_notify BOOLEAN NOT NULL DEFAULT FALSE,
          push_min_prob NUMERIC(4,3) NOT NULL DEFAULT 0.700 CHECK (push_min_prob > 0.0 AND push_min_prob < 1.0),
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE feed_taste_prototypes (
          id BIGSERIAL PRIMARY KEY,
          feed_id INT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
          polarity SMALLINT NOT NULL CHECK (polarity IN (-1, 1)),
          vote_count INT NOT NULL DEFAULT 1,
          evidence_mass REAL NOT NULL CHECK (evidence_mass > 0),
          max_unit REAL NOT NULL CHECK (max_unit > 0),
          strength REAL NOT NULL CHECK (strength > 0),
          prototype halfvec(1024) NOT NULL,
          last_reinforced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE feed_interactions (
          feed_id INT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
          item_id BIGINT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
          reaction VARCHAR(12) CHECK (reaction IS NULL OR reaction IN ('veto', 'dislike', 'nudge', 'like', 'love')),
          is_dismissed BOOLEAN NOT NULL DEFAULT FALSE,
          notified_at TIMESTAMPTZ,
          notified_price NUMERIC(10,2),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (feed_id, item_id)
        );
        CREATE TABLE bookmarks (
          item_id BIGINT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
          folder VARCHAR(64) NOT NULL DEFAULT 'Saved',
          note TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE rule_verifications (
          item_id BIGINT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
          rule_hash TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          verdict VARCHAR(12) NOT NULL CHECK (verdict IN ('pass', 'fail', 'unknown')),
          reason TEXT,
          verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (item_id, rule_hash)
        );
        CREATE UNLOGGED TABLE pipeline_logs (
          id BIGSERIAL PRIMARY KEY,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          stage VARCHAR(32) NOT NULL CHECK (stage IN ('scout', 'scrape', 'miniflux', 'ical', 'one_hop', 'extract', 'geocode', 'image_hash', 'embed', 'rules', 'alerts', 'sync', 'gc')),
          level VARCHAR(10) NOT NULL CHECK (level IN ('info', 'warn', 'error')),
          source_id INT REFERENCES sources(id) ON DELETE SET NULL,
          items_in INT NOT NULL DEFAULT 0,
          items_out INT NOT NULL DEFAULT 0,
          duration_ms INT,
          message TEXT NOT NULL,
          details JSONB NOT NULL DEFAULT '{}'::jsonb
        );
        INSERT INTO tags (slug, name, definition) VALUES
          ('custom-curated-a', 'Custom A', 'Existing curated tag A'),
          ('custom-curated-b', 'Custom B', 'Existing curated tag B');
      `);

      const summary = await runMigrations(pool);
      expect(summary.applied).toEqual([
        '001_baseline.sql',
        '002_system_settings_and_backoff.sql',
        '003_persistent_jobs_and_provenance.sql',
        '004_imap_sources.sql',
      ]);

      // Verify 004_imap_sources.sql updated sources_source_type_check and pipeline_logs_stage_check to allow 'imap'
      const imapSrc = await pool.query<{ id: number }>(
        `INSERT INTO sources (name, url, source_type, status)
         VALUES ($1::text, $2::text, $3::text, $4::text)
         RETURNING id`,
        ['Notifications Mailbox', 'imap://paintel-notifications', 'imap', 'active']
      );
      expect(imapSrc.rows[0].id).toBeGreaterThan(0);

      await pool.query(
        `INSERT INTO pipeline_logs (stage, level, source_id, message)
         VALUES ($1::text, $2::text, $3::int, $4::text)`,
        ['imap', 'info', imapSrc.rows[0].id, 'Polled IMAP label']
      );

      // All 15 tables verified
      const schemaCheck = await verifyLiveSchemaNonDestructive(pool);
      expect(schemaCheck.ok).toBe(true);
      expect(schemaCheck.missingTables).toEqual([]);

      // Existing curated tags were NOT polluted with starter tags
      const tagsAfter = await pool.query<{ slug: string }>(
        `SELECT slug FROM tags ORDER BY slug ASC`
      );
      expect(tagsAfter.rows.map((r) => r.slug)).toEqual([
        'custom-curated-a',
        'custom-curated-b',
      ]);

      // system_settings works cleanly (fixing "relation system_settings does not exist")
      await writeSystemSettingJson(pool, 'ollama_pause', { paused: true, pause_until: null });

      // SourcesRepository.upsertSource handles UNIQUE miniflux_feed_id collision across feed URL changes cleanly
      const sourcesRepo = new SourcesRepository(pool);
      const s1 = await sourcesRepo.upsertSource({
        name: 'Blog Old URL',
        url: 'https://blog.example.org/rss',
        sourceType: 'rss',
        minifluxFeedId: 42,
        autoTags: [],
        timezoneHint: 'UTC',
        regionHint: null,
        defaultCoordsWkt: null,
        pollIntervalMins: null,
      });
      const s2 = await sourcesRepo.upsertSource({
        name: 'Blog New Feed URL',
        url: 'https://blog.example.org/feed.xml',
        sourceType: 'rss',
        minifluxFeedId: 42,
        autoTags: ['custom-curated-a'],
        timezoneHint: 'UTC',
        regionHint: null,
        defaultCoordsWkt: null,
        pollIntervalMins: null,
      });
      expect(s2.id).toBe(s1.id);
      expect(s2.url).toBe('https://blog.example.org/feed.xml');
      expect(s2.miniflux_feed_id).toBe(42);

      // All 8 JobTypes have durable crash-recovery handlers registered
      const cfg = loadApiConfig({ PAINTEL_API_KEY: 'k', LOG_LEVEL: 'silent', ENABLE_WORKERS: 'false' });
      const engine = new PipelineEngine(pool, cfg);
      try {
        for (const kind of [
          'scout',
          'poll_all',
          'poll_source',
          'miniflux',
          'reconcile',
          'rules',
          'tag_backfill',
          'gc',
        ]) {
          expect(engine.jobs.hasDurableHandler(kind), `Missing durable handler for ${kind}`).toBe(true);
        }
      } finally {
        engine.jobs.dispose();
        engine.ollamaPause.dispose();
      }
    } finally {
      await pool.end();
    }
  }, 45_000);

  it('surfaces startup SQL migration errors in GET /api/health instead of reporting Postgres ok', async () => {
    const cfg = loadApiConfig({
      PAINTEL_API_KEY: 'test-key',
      LOG_LEVEL: 'silent',
      ENABLE_WORKERS: 'false',
    });
    const mockPool = {
      query: async () => ({ rows: [{ ok: 1 }], rowCount: 1 }),
      connect: async () => ({
        query: async () => ({ rows: [], rowCount: 0 }),
        release: () => {},
      }),
      end: async () => {},
    };

    const app = await buildApiApp({
      config: cfg,
      pool: mockPool as any,
      getMigrationError: () => 'cannot change return type of existing function',
    });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/health' });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe('degraded');
      expect(body.services.postgres.ok).toBe(false);
      expect(body.services.postgres.detail).toContain(
        'Migration error: cannot change return type of existing function'
      );
    } finally {
      await app.close();
    }
  });
});
