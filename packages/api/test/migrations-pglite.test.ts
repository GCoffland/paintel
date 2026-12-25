import { describe, expect, it } from 'vitest';
import { createPgliteTestPool } from './helpers/pglite-db.js';
import {
  checkRequiredExtensions,
  runMigrations,
} from '../src/db/migrations.js';
import { verifyLiveSchemaNonDestructive } from '../src/db/pool.js';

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
      ]);

      // Re-running is an idempotent no-op
      const secondRun = await runMigrations(pool);
      expect(secondRun.applied).toEqual([]);
      expect(secondRun.alreadyApplied).toEqual([
        '001_baseline.sql',
        '002_system_settings_and_backoff.sql',
        '003_persistent_jobs_and_backoff_or_provenance'.startsWith('003')
          ? '003_persistent_jobs_and_provenance.sql'
          : '',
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

      const matched = await pool.query<{ id: number; title: string }>(
        `SELECT id, title FROM match_items_for_tag($1::halfvec(1024), $2::int)`,
        [unitVec, 10]
      );
      expect(matched.rows).toHaveLength(1);
      expect(matched.rows[0].title).toBe('Live Jazz Night');

      // Checksum tamper detection
      await pool.query(
        `UPDATE schema_migrations SET checksum = $1::text WHERE version = $2::text`,
        ['tampered-sha256', '001_baseline.sql']
      );
      await expect(runMigrations(pool)).rejects.toThrow(/checksum mismatch/i);
    } finally {
      await pool.end();
    }
  });
});
