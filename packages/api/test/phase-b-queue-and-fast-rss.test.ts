import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadApiConfig } from '../src/config.js';
import { runMigrations } from '../src/db/migrations.js';
import { PipelineEngine } from '../src/workers/pipeline.js';
import { createPgliteTestPool, type PgliteTestPool } from './helpers/pglite-db.js';

describe('Phase B1 & B2: 2-Lane Persistent Queue (io vs gpu) & Scoped Fast-Track RSS on real PGlite', () => {
  let testDb: PgliteTestPool;

  beforeAll(async () => {
    testDb = await createPgliteTestPool();
    await runMigrations(testDb);
  }, 60_000);

  afterAll(async () => {
    await testDb?.end();
  });

  it('runs io-lane jobs (concurrency=2) immediately while Ollama is paused, holds gpu-lane jobs as queued until resumed, persists to background_jobs, and recovers crashed jobs', async () => {
    const config = loadApiConfig({
      PAINTEL_API_KEY: 'test-key',
    });
    const engine = new PipelineEngine(testDb, config);

    // Pause Ollama BEFORE enqueuing jobs
    await engine.ollamaPause.setPause({ paused: true, duration_mins: 60 });
    expect(engine.ollamaPause.isPaused()).toBe(true);

    const events: string[] = [];

    // Enqueue 1 GPU job -> must stay 'queued' while Ollama is paused!
    const gpuJob = engine.jobs.enqueue(
      {
        type: 'rules',
        lane: 'gpu',
        uses_gpu: true,
        label: 'GPU rule verification while paused',
      },
      async () => {
        events.push('gpu-ran');
        return { result: 'gpu-ok', summary: 'GPU job finished after resume' };
      }
    );

    // Enqueue 2 IO jobs -> must BOTH run concurrently and finish even while Ollama is paused!
    let activeIo = 0;
    let peakConcurrentIo = 0;
    const ioJob1 = engine.jobs.enqueue(
      {
        type: 'scout',
        lane: 'io',
        uses_gpu: false,
        label: 'IO job #1 during pause',
      },
      async () => {
        activeIo += 1;
        peakConcurrentIo = Math.max(peakConcurrentIo, activeIo);
        await new Promise((r) => setTimeout(r, 40));
        activeIo -= 1;
        events.push('io-1-done');
        return { result: 1, summary: 'IO #1 complete' };
      }
    );
    const ioJob2 = engine.jobs.enqueue(
      {
        type: 'gc',
        lane: 'io',
        uses_gpu: false,
        label: 'IO job #2 during pause',
      },
      async () => {
        activeIo += 1;
        peakConcurrentIo = Math.max(peakConcurrentIo, activeIo);
        await new Promise((r) => setTimeout(r, 40));
        activeIo -= 1;
        events.push('io-2-done');
        return { result: 2, summary: 'IO #2 complete' };
      }
    );

    const [r1, r2] = await Promise.all([ioJob1.promise, ioJob2.promise]);
    expect(r1).toBe(1);
    expect(r2).toBe(2);
    expect(peakConcurrentIo).toBe(2);
    expect(events).not.toContain('gpu-ran');

    // Verify GPU job is STILL queued (not running!) while Ollama is paused
    const pausedSnap = engine.jobs.getSnapshot();
    expect(pausedSnap.queued.some((j) => j.job_id === gpuJob.jobId && j.lane === 'gpu')).toBe(true);
    expect(pausedSnap.active.some((j) => j.job_id === gpuJob.jobId)).toBe(false);

    // Resume Ollama -> GPU job must claim and complete automatically!
    await engine.ollamaPause.setPause({ paused: false });
    const gpuRes = await gpuJob.promise;
    expect(gpuRes).toBe('gpu-ok');
    expect(events).toContain('gpu-ran');

    // Allow async background_jobs writes to settle and verify durable DB rows
    await engine.jobs.flushPersistence();
    const dbJobs = await testDb.query<{
      kind: string;
      lane: string;
      status: string;
      result_summary: string | null;
    }>(
      `SELECT kind, lane, status, result_summary
       FROM background_jobs
       ORDER BY id ASC`
    );
    expect(dbJobs.rows.length).toBeGreaterThanOrEqual(3);
    expect(dbJobs.rows.some((r) => r.lane === 'gpu' && r.status === 'succeeded')).toBe(true);
    expect(dbJobs.rows.filter((r) => r.lane === 'io' && r.status === 'succeeded').length).toBe(2);

    // Verify crash recovery of orphaned 'running' rows in background_jobs
    const orphanRetryable = await testDb.query<{ id: string }>(
      `INSERT INTO background_jobs (kind, lane, status, label, attempts, max_attempts, started_at)
       VALUES ('gc'::text, 'io'::text, 'running'::text, 'Orphaned retryable GC'::text, 1::int, 2::int, NOW())
       RETURNING id`
    );
    const orphanExhausted = await testDb.query<{ id: string }>(
      `INSERT INTO background_jobs (kind, lane, status, label, attempts, max_attempts, started_at)
       VALUES ('scout'::text, 'io'::text, 'running'::text, 'Orphaned exhausted Scout'::text, 2::int, 2::int, NOW())
       RETURNING id`
    );

    const engineAfterRestart = new PipelineEngine(testDb, config);
    const recovered = await engineAfterRestart.recoverOrphanedJobs();
    expect(recovered.requeued).toBe(1);
    expect(recovered.failed).toBe(1);

    // Wait briefly for the requeued GC job to execute via the registered durable handler
    await new Promise((r) => setTimeout(r, 80));
    await engineAfterRestart.jobs.flushPersistence();

    const retryRow = await testDb.query<{ status: string }>(
      `SELECT status FROM background_jobs WHERE id = $1::bigint`,
      [Number(orphanRetryable.rows[0].id)]
    );
    expect(retryRow.rows[0].status).toBe('succeeded');

    const exhaustedRow = await testDb.query<{ status: string; error_message: string | null }>(
      `SELECT status, error_message FROM background_jobs WHERE id = $1::bigint`,
      [Number(orphanExhausted.rows[0].id)]
    );
    expect(exhaustedRow.rows[0].status).toBe('failed');
    expect(exhaustedRow.rows[0].error_message).toMatch(/restart|attempts/i);

    engine.ollamaPause.dispose();
    engineAfterRestart.ollamaPause.dispose();
  }, 30_000);

  it('skips chat LLM extraction in fast_rss mode (enforcing media summary=NULL + vibe and cosine tag matching) while keeping llm_extract as default', async () => {
    let chatCalls = 0;
    let embedCalls = 0;

    const unitVec = Array.from({ length: 1024 }, (_, idx) => (idx === 0 ? 1 : 0));

    const mockOllamaServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};

      if (req.url === '/api/chat') {
        chatCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                items: [
                  {
                    entity_type: 'event',
                    title: 'LLM Extracted Community Hack Night',
                    summary: 'Evening electronics workshop extracted from prose.',
                    url: 'https://localblog.example.org/posts/hack-night',
                    starts_at_local: '2026-12-30T18:30:00',
                    is_free: true,
                    tags: ['technology'],
                  },
                ],
              }),
            },
          })
        );
        return;
      }

      if (req.url === '/api/embed') {
        embedCalls += 1;
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            embeddings: inputs.map(() => unitVec),
          })
        );
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => mockOllamaServer.listen(0, '127.0.0.1', resolve));
    const port = (mockOllamaServer.address() as { port: number }).port;

    try {
      const config = loadApiConfig({
        PAINTEL_API_KEY: 'test-key',
        OLLAMA_URL: `http://127.0.0.1:${port}`,
      });
      const engine = new PipelineEngine(testDb, config);

      // Give 'software-engineering' tag a matching unitVec embedding for zero-LLM cosine matching
      await engine.repos.tags.upsertTag({
        slug: 'software-engineering',
        name: 'Software Engineering',
        definition: 'Programming languages, distributed systems, and open-source software.',
        embeddingLiteral: `[${unitVec.join(',')}]`,
      });

      // 1. Default RSS source (extraction_mode defaults to 'llm_extract')
      const defaultSrc = await engine.repos.sources.upsertSource({
        name: 'Local Community Blog',
        url: 'https://localblog.example.org/feed.xml',
        sourceType: 'rss',
        minifluxFeedId: 501,
        autoTags: [],
        timezoneHint: 'America/Los_Angeles',
        regionHint: null,
        defaultCoordsWkt: null,
        pollIntervalMins: null,
      });
      expect(defaultSrc.extraction_mode).toBe('llm_extract');
      expect(defaultSrc.default_entity_type).toBe('article');

      // 2. Fast-Track Article RSS source (extraction_mode = 'fast_rss', default_entity_type = 'article')
      const fastArticleSrc = await engine.repos.sources.upsertSource({
        name: 'Systems Engineering Blog',
        url: 'https://sysblog.example.org/rss.xml',
        sourceType: 'rss',
        minifluxFeedId: 502,
        autoTags: ['open-source'],
        timezoneHint: 'America/Los_Angeles',
        regionHint: null,
        defaultCoordsWkt: null,
        pollIntervalMins: null,
        extractionMode: 'fast_rss',
        defaultEntityType: 'article',
      });
      expect(fastArticleSrc.extraction_mode).toBe('fast_rss');

      // 3. Fast-Track Media RSS source (extraction_mode = 'fast_rss', default_entity_type = 'media')
      const fastMediaSrc = await engine.repos.sources.upsertSource({
        name: 'Daily Visual Memes',
        url: 'https://memes.example.org/feed.xml',
        sourceType: 'rss',
        minifluxFeedId: 503,
        autoTags: ['humor'],
        timezoneHint: 'America/Los_Angeles',
        regionHint: null,
        defaultCoordsWkt: null,
        pollIntervalMins: null,
        extractionMode: 'fast_rss',
        defaultEntityType: 'media',
      });
      expect(fastMediaSrc.default_entity_type).toBe('media');

      // Ingest 1 entry from llm_extract -> chatCalls increments to 1
      await engine.ingestMinifluxEntries([
        {
          id: 9001,
          feed_id: 501,
          title: 'Community Hack Night This Wednesday',
          url: 'https://localblog.example.org/posts/hack-night',
          content: '<p>Join us at 6:30pm for a free electronics workshop!</p>',
          published_at: '2026-12-25T08:00:00Z',
          feed: { id: 501, title: 'Local Community Blog', feed_url: defaultSrc.url },
        },
      ]);
      expect(chatCalls).toBe(1);

      // Ingest entries from fast_rss article & media sources -> chatCalls MUST remain 1 (ZERO new chat calls!)
      const doneFast = await engine.ingestMinifluxEntries([
        {
          id: 9002,
          feed_id: 502,
          title: 'Zero-Copy Ring Buffers in Rust',
          url: 'https://sysblog.example.org/posts/ring-buffers',
          author: 'Alex Rivera',
          content:
            '<p><img src="https://cdn.example.org/diagram.png" /> Deep dive into lock-free ring buffers and memory ordering.</p>',
          published_at: '2026-12-25T09:00:00Z',
          feed: { id: 502, title: 'Systems Engineering Blog', feed_url: fastArticleSrc.url },
        },
        {
          id: 9003,
          feed_id: 503,
          title: 'When the production migration succeeds on try one',
          url: 'https://memes.example.org/posts/try-one',
          content: '<p><img src="https://cdn.example.org/meme.jpg" /> Pure relief.</p>',
          published_at: '2026-12-25T09:05:00Z',
          feed: { id: 503, title: 'Daily Visual Memes', feed_url: fastMediaSrc.url },
        },
      ]);

      expect(doneFast).toEqual([9002, 9003]);
      expect(chatCalls).toBe(1); // ZERO chat LLM calls for fast_rss!
      expect(embedCalls).toBeGreaterThanOrEqual(2);

      // Check persisted fast_rss article row (auto_tags + cosine-matched 'software-engineering' tag!)
      const articleRow = await testDb.query<{
        id: string;
        entity_type: string;
        title: string;
        summary: string | null;
        image_url: string | null;
        tags: string[];
        system_meta: Record<string, unknown>;
      }>(
        `SELECT id, entity_type, title, summary, image_url, tags, system_meta
         FROM items
         WHERE url = 'https://sysblog.example.org/posts/ring-buffers'`
      );
      expect(articleRow.rows).toHaveLength(1);
      expect(articleRow.rows[0].entity_type).toBe('article');
      expect(articleRow.rows[0].summary).toContain('Deep dive into lock-free ring buffers');
      expect(articleRow.rows[0].tags).toContain('open-source');
      expect(articleRow.rows[0].tags).toContain('software-engineering');
      expect(typeof articleRow.rows[0].system_meta.rss_fingerprint).toBe('string');

      // Check persisted fast_rss media row (summary MUST be NULL, attributes.vibe populated!)
      const mediaRow = await testDb.query<{
        entity_type: string;
        summary: string | null;
        attributes: Record<string, unknown>;
      }>(
        `SELECT entity_type, summary, attributes
         FROM items
         WHERE url = 'https://memes.example.org/posts/try-one'`
      );
      expect(mediaRow.rows).toHaveLength(1);
      expect(mediaRow.rows[0].entity_type).toBe('media');
      expect(mediaRow.rows[0].summary).toBeNull();
      expect(String(mediaRow.rows[0].attributes.vibe)).toContain('Pure relief');

      engine.ollamaPause.dispose();
    } finally {
      await new Promise<void>((resolve) => mockOllamaServer.close(() => resolve()));
    }
  }, 30_000);
});
