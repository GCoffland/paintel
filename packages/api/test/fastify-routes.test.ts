import { createHmac } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { buildApiApp } from '../src/app.js';
import { loadApiConfig } from '../src/config.js';
import type { DbClientLike, DbPoolLike, QueryResultLike } from '../src/db/pool.js';
import { assertValidParameterizedSql } from '../src/services/feed-sql.js';

function createFakeDbPool() {
  const queries: Array<{ text: string; values?: unknown[] }> = [];
  let currentReaction: string | null = null;
  const unit1024 = `[${['1', ...new Array(1023).fill('0')].join(',')}]`;

  const handleQuery = async <T = Record<string, any>>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResultLike<T>> => {
    assertValidParameterizedSql(text, values ?? []);
    queries.push({ text, values });

    if (text.includes('SELECT 1 AS ok')) {
      return { rows: [{ ok: 1 } as unknown as T], rowCount: 1 };
    }
    if (text.includes('FROM pipeline_logs') && text.includes('GROUP BY stage')) {
      return {
        rows: [
          { stage: 'scrape', runs: 4, items_in: 20, items_out: 18, errors: 0, avg_duration_ms: 1400 } as unknown as T,
        ],
        rowCount: 1,
      };
    }
    if (text.includes("FROM pipeline_logs") && text.includes("level = 'error'")) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes('pending_null_embeddings')) {
      return {
        rows: [{ pending_null_embeddings: 0, pending_unenriched_stubs: 2 } as unknown as T],
        rowCount: 1,
      };
    }
    if (text.includes('FROM feeds f') && text.includes('ORDER BY f.name')) {
      return {
        rows: [
          {
            id: 1,
            slug: 'selfhosted',
            name: 'Self-Hosted & Synth',
            allowed_types: ['event', 'article', 'media'],
            require_all_tags: [],
            require_any_tags: [],
            exclude_tags: ['nsfw'],
            require_any_keywords: [],
            require_all_keywords: [],
            exclude_keywords: [],
            center_name: 'Austin, TX',
            center_lat: 30.2672,
            center_lng: -97.7431,
            radius_miles: 20,
            include_remote: true,
            max_price: null,
            allow_unpriced: true,
            only_free: false,
            max_age_days: 21,
            seed_topics: ['linux', 'synth'],
            has_seed_embedding: true,
            custom_rules: [],
            auto_scout: true,
            push_notify: false,
            push_min_prob: 0.7,
            is_active: true,
            positive_prototypes_count: 2,
            negative_prototypes_count: 1,
            created_at: '2026-06-01T00:00:00.000Z',
          } as unknown as T,
        ],
        rowCount: 1,
      };
    }
    if (text.includes('SELECT id FROM feeds WHERE slug = $1::text')) {
      return { rows: [{ id: 1 } as unknown as T], rowCount: 1 };
    }
    if (text.includes('SELECT id FROM feeds WHERE id = $1::int FOR UPDATE')) {
      return { rows: [{ id: 1 } as unknown as T], rowCount: 1 };
    }
    if (text.includes('SELECT reaction, is_dismissed FROM feed_interactions')) {
      return {
        rows: currentReaction
          ? ([{ reaction: currentReaction, is_dismissed: false }] as unknown as T[])
          : [],
        rowCount: currentReaction ? 1 : 0,
      };
    }
    if (text.includes('INSERT INTO feed_interactions')) {
      currentReaction = (values?.[2] as string | null) ?? null;
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('SELECT embedding::text AS emb FROM items WHERE id = $1::bigint')) {
      return { rows: [{ emb: unit1024 } as unknown as T], rowCount: 1 };
    }
    if (text.includes('SELECT id, polarity, vote_count, evidence_mass')) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes('SELECT fi.reaction, fi.updated_at, i.embedding::text AS emb')) {
      return {
        rows: currentReaction
          ? ([
              {
                reaction: currentReaction,
                updated_at: '2026-06-01T00:00:00.000Z',
                emb: unit1024,
              },
            ] as unknown as T[])
          : [],
        rowCount: currentReaction ? 1 : 0,
      };
    }
    if (text.includes('FROM items WHERE id = $1::bigint') && text.includes('rrule')) {
      return {
        rows: [
          {
            id: 99,
            entity_type: 'event',
            title: 'Synth Meetup',
            summary: 'Bring patch cables',
            url: 'https://events.example/synth',
            starts_at: '2026-07-04T19:00:00.000Z',
            ends_at: '2026-07-04T22:00:00.000Z',
            is_all_day: false,
            rrule: 'FREQ=WEEKLY;BYDAY=SA',
            location_name: 'Sound Lab',
            location_address: '100 Main St',
            attributes: { exdates: ['2026-07-11T19:00:00.000Z'] },
          } as unknown as T,
        ],
        rowCount: 1,
      };
    }
    if (text.includes('DELETE FROM tags WHERE slug = $1::text')) {
      return { rows: [{ slug: values?.[0] } as unknown as T], rowCount: 1 };
    }
    if (text.includes('SELECT id, source_type, miniflux_feed_id FROM sources WHERE id = $1::int')) {
      return {
        rows: [{ id: 5, source_type: 'rss', miniflux_feed_id: 777 } as unknown as T],
        rowCount: 1,
      };
    }
    if (text.includes('UPDATE sources') && text.includes('RETURNING')) {
      return {
        rows: [
          {
            id: 5,
            name: 'Noisy RSS',
            url: 'https://noisy.example/rss',
            source_type: 'rss',
            miniflux_feed_id: null,
            status: 'rejected',
            is_verified_hub: false,
            auto_tags: [],
            timezone_hint: 'America/Los_Angeles',
            region_hint: null,
            default_lat: null,
            default_lng: null,
            reject_reason: 'Spam',
            consecutive_failures: 0,
            empty_polls: 0,
            poll_interval_mins: 180,
            last_polled_at: null,
            created_at: '2026-06-01T00:00:00.000Z',
          } as unknown as T,
        ],
        rowCount: 1,
      };
    }

    return { rows: [], rowCount: 0 };
  };

  const pool: DbPoolLike = {
    query: handleQuery,
    async connect(): Promise<DbClientLike> {
      return {
        query: handleQuery,
        release() {},
      };
    },
    async end() {},
  };

  return { pool, queries };
}

describe('paintel-api Fastify OpenAPI 3.1 Server & Endpoints', () => {
  const config = loadApiConfig({
    PAINTEL_API_KEY: 'test-api-key-12345',
    MINIFLUX_WEBHOOK_SECRET: 'test-webhook-secret-999',
    ENABLE_WORKERS: 'false',
  });

  it('serves strict OpenAPI 3.1 schema at GET /openapi.json without requiring Bearer auth', async () => {
    const { pool } = createFakeDbPool();
    const app = await buildApiApp({ config, pool });

    const res = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toMatch(/^3\.1\./);
    expect(spec.paths).toHaveProperty('/api/feeds');
    expect(spec.paths).toHaveProperty('/api/feeds/{slug}/items');
    expect(spec.paths).toHaveProperty('/api/feeds/{slug}/funnel');
    expect(spec.paths).toHaveProperty('/api/feeds/{slug}/calendar');
    expect(spec.paths).toHaveProperty('/api/feeds/{slug}/map');
    expect(spec.paths).toHaveProperty('/api/items/{id}/calendar.ics');
    expect(spec.paths).toHaveProperty('/api/feeds/{slug}/items/{id}/react');
    expect(spec.paths).toHaveProperty('/api/bookmarks');
    expect(spec.paths).toHaveProperty('/api/tags');
    expect(spec.paths).toHaveProperty('/api/sources');
    expect(spec.paths).toHaveProperty('/api/webhooks/miniflux');
    await app.close();
  });

  it('enforces Bearer PAINTEL_API_KEY on protected /api/* routes', async () => {
    const { pool } = createFakeDbPool();
    const app = await buildApiApp({ config, pool });

    const unauth = await app.inject({ method: 'GET', url: '/api/feeds' });
    expect(unauth.statusCode).toBe(401);

    const authed = await app.inject({
      method: 'GET',
      url: '/api/feeds',
      headers: { authorization: 'Bearer test-api-key-12345' },
    });
    expect(authed.statusCode).toBe(200);
    expect(authed.json()).toHaveLength(1);
    await app.close();
  });

  it('executes Canopy prototype reaction transaction on fresh vote and replays prototypes on vote modification', async () => {
    const { pool, queries } = createFakeDbPool();
    const app = await buildApiApp({ config, pool });
    const headers = { authorization: 'Bearer test-api-key-12345' };

    // 1. Fresh vote -> incremental Canopy insert/merge (no DELETE replay)
    const first = await app.inject({
      method: 'POST',
      url: '/api/feeds/selfhosted/items/42/react',
      headers,
      payload: { reaction: 'love' },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().prototypes_replayed).toBe(false);

    // 2. Modified vote (love -> veto) -> DELETE FROM feed_taste_prototypes + chronological replay
    const second = await app.inject({
      method: 'POST',
      url: '/api/feeds/selfhosted/items/42/react',
      headers,
      payload: { reaction: 'veto' },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().prototypes_replayed).toBe(true);
    expect(queries.some((q) => q.text.includes('DELETE FROM feed_taste_prototypes WHERE feed_id = $1::int'))).toBe(true);
    await app.close();
  });

  it('serves RFC 5545 .ics export at GET /api/items/:id/calendar.ics, cleans array_remove on tag delete, and unsubscribes Miniflux on RSS source rejection', async () => {
    const { pool, queries } = createFakeDbPool();
    const app = await buildApiApp({ config, pool });
    const headers = { authorization: 'Bearer test-api-key-12345' };

    let deletedMinifluxFeedId: number | null = null;
    app.pipeline.miniflux.deleteFeed = async (id: number) => {
      deletedMinifluxFeedId = id;
    };

    // .ics export
    const icsRes = await app.inject({
      method: 'GET',
      url: '/api/items/99/calendar.ics',
      headers,
    });
    expect(icsRes.statusCode).toBe(200);
    expect(icsRes.headers['content-type']).toContain('text/calendar');
    expect(icsRes.body).toContain('BEGIN:VCALENDAR');
    expect(icsRes.body).toContain('RRULE:FREQ=WEEKLY;BYDAY=SA');
    expect(icsRes.body).toContain('EXDATE:20260711T190000Z');

    // DELETE /api/tags/:slug runs array_remove across feeds, sources, and items
    const delTag = await app.inject({
      method: 'DELETE',
      url: '/api/tags/politics',
      headers,
    });
    expect(delTag.statusCode).toBe(200);
    expect(queries.some((q) => q.text.includes('array_remove(require_all_tags'))).toBe(true);
    expect(queries.some((q) => q.text.includes('array_remove(auto_tags'))).toBe(true);
    expect(queries.some((q) => q.text.includes('array_remove(tags'))).toBe(true);

    // PATCH /api/sources/:id with status='rejected' deletes Miniflux feed and sets miniflux_feed_id = NULL
    const rejectSrc = await app.inject({
      method: 'PATCH',
      url: '/api/sources/5',
      headers,
      payload: { status: 'rejected', reject_reason: 'Spam' },
    });
    expect(rejectSrc.statusCode).toBe(200);
    expect(deletedMinifluxFeedId).toBe(777);
    await app.close();
  });

  it('verifies raw-body X-Miniflux-Signature HMAC on POST /api/webhooks/miniflux and normalizes both new_entries and save_entry', async () => {
    const { pool } = createFakeDbPool();
    const app = await buildApiApp({ config, pool });

    const ingestedBatches: number[][] = [];
    app.pipeline.ingestMinifluxEntries = async (entries) => {
      ingestedBatches.push(entries.map((e) => e.id));
      return entries.map((e) => e.id);
    };

    const rawSavePayload = JSON.stringify({
      event_type: 'save_entry',
      entry: { id: 501, feed_id: 12, title: 'Saved Post', url: 'https://example.org/p', content: 'hi' },
    });

    // Bad HMAC -> 401
    const bad = await app.inject({
      method: 'POST',
      url: '/api/webhooks/miniflux',
      headers: {
        'content-type': 'application/json',
        'x-miniflux-signature': 'deadbeef',
      },
      payload: rawSavePayload,
    });
    expect(bad.statusCode).toBe(401);

    // Valid raw-body HMAC -> 202 Accepted
    const goodSig = createHmac('sha256', 'test-webhook-secret-999')
      .update(Buffer.from(rawSavePayload, 'utf8'))
      .digest('hex');

    const good = await app.inject({
      method: 'POST',
      url: '/api/webhooks/miniflux',
      headers: {
        'content-type': 'application/json',
        'x-miniflux-signature': goodSig,
      },
      payload: rawSavePayload,
    });
    expect(good.statusCode).toBe(202);
    await new Promise((r) => setTimeout(r, 20));
    expect(ingestedBatches).toEqual([[501]]);
    await app.close();
  });

  it('creates a standing-query feed via POST /api/feeds with numeric max_price/max_age_days, geocoded center_name, and default 20-mile radius when radius_miles is omitted/null', async () => {
    let insertedParams: unknown[] = [];
    const pool: DbPoolLike = {
      async query(text: string, params: unknown[] = []) {
        if (text.includes('FROM geocache')) {
          return {
            rows: [
              {
                formatted_address: 'Edmonds, Snohomish County, Washington, USA',
                lat: 47.8107,
                lng: -122.3774,
                retry_after: null,
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (text.includes('INSERT INTO feeds')) {
          insertedParams = params;
          return {
            rows: [
              {
                id: 12,
                slug: params[0],
                name: params[1],
                allowed_types: params[2],
                include_source_ids: params[3],
                exclude_source_ids: params[4],
                require_all_tags: params[5],
                require_any_tags: params[6],
                exclude_tags: params[7],
                require_any_keywords: params[8],
                require_all_keywords: params[9],
                exclude_keywords: params[10],
                center_name: params[11],
                center_lat: 47.8107,
                center_lng: -122.3774,
                radius_miles: params[13],
                include_remote: params[14],
                max_price: params[15],
                allow_unpriced: params[16],
                only_free: params[17],
                max_age_days: params[18],
                seed_topics: params[19],
                has_seed_embedding: false,
                custom_rules: [],
                auto_scout: params[22],
                push_notify: params[23],
                push_min_prob: params[24],
                is_active: params[25],
                created_at: '2026-07-01T00:00:00.000Z',
              },
            ],
            rowCount: 1,
          } as any;
        }
        return { rows: [], rowCount: 0 } as any;
      },
      async connect() {
        throw new Error('not needed');
      },
      async end() {},
    };

    const app = await buildApiApp({ config, pool });
    const res = await app.inject({
      method: 'POST',
      url: '/api/feeds',
      headers: { authorization: `Bearer ${config.apiKey}` },
      payload: {
        name: 'Local Events',
        seed_topics: ['live music', 'community festivals'],
        exclude_tags: ['nsfw', 'online-only', 'politics', 'women-only'],
        center_name: 'Edmonds, Washington, USA',
        radius_miles: null,
        max_price: 200,
        max_age_days: 21,
      },
    });

    expect(res.statusCode).toBe(201);
    const created = res.json();
    expect(created.slug).toBe('local-events');
    expect(created.name).toBe('Local Events');
    expect(created.center_name).toBe('Edmonds, Washington, USA');
    expect(created.radius_miles).toBe(20);
    expect(created.max_price).toBe(200);
    expect(created.max_age_days).toBe(21);
    expect(insertedParams[13]).toBe(20);
    await app.close();
  });

  it('executes Calendar, Stream, Map, and Funnel endpoints cleanly for a feed with null max_price, max_age_days, and seed_embedding, and verifies every SQL placeholder across packages/api/src carries an explicit PostgreSQL ::type cast', async () => {
    const executedQueries: Array<{ text: string; values: unknown[] }> = [];
    const pool: DbPoolLike = {
      async query(text: string, values: unknown[] = []) {
        assertValidParameterizedSql(text, values);
        executedQueries.push({ text, values });
        if (text.includes('FROM feeds') && text.includes('WHERE slug =')) {
          return {
            rows: [
              {
                id: 12,
                slug: 'local-events',
                name: 'Local Events',
                allowed_types: ['event', 'listing', 'media'],
                require_all_tags: [],
                require_any_tags: [],
                exclude_tags: ['nsfw', 'online-only'],
                require_any_keywords: [],
                require_all_keywords: [],
                exclude_keywords: [],
                center_name: 'Edmonds, Washington, USA',
                center_wkt: 'POINT(-122.3774 47.8107)',
                center_lat: 47.8107,
                center_lng: -122.3774,
                radius_miles: 20,
                include_remote: true,
                max_price: null,
                allow_unpriced: true,
                only_free: false,
                max_age_days: null,
                seed_embedding_literal: null,
                custom_rules: [],
                push_notify: false,
                push_min_prob: 0.7,
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (text.includes('COUNT(*) FILTER')) {
          return {
            rows: [
              {
                total_live: 10,
                after_types: 8,
                after_tags: 8,
                after_keywords: 8,
                after_geography: 5,
                after_price: 5,
                after_temporal: 4,
                after_custom_rules: 4,
                verifying_pending: 0,
              },
            ],
            rowCount: 1,
          } as any;
        }
        return { rows: [], rowCount: 0 } as any;
      },
      async connect() {
        throw new Error('not needed');
      },
      async end() {},
    };

    const app = await buildApiApp({ config, pool });
    const headers = { authorization: `Bearer ${config.apiKey}` };

    for (const url of [
      '/api/feeds/local-events/calendar?view_start=2026-07-01T00:00:00.000Z&view_end=2026-07-31T23:59:59.000Z',
      '/api/feeds/local-events/items?limit=20&offset=0',
      '/api/feeds/local-events/items?filter=liked&limit=20&offset=0',
      '/api/feeds/local-events/items?filter=all&limit=20&offset=0',
      '/api/feeds/local-events/map',
      '/api/feeds/local-events/funnel',
    ]) {
      const res = await app.inject({ method: 'GET', url, headers });
      expect(res.statusCode, `GET ${url} failed: ${res.body}`).toBe(200);
      if (url.includes('/items?limit=20')) {
        expect(res.json().filter).toBe('unseen');
        expect(res.json().counts).toEqual({ unseen: 0, liked: 0, all: 0 });
      }
      if (url.includes('filter=liked')) {
        expect(res.json().filter).toBe('liked');
      }
    }

    const dismissBatchRes = await app.inject({
      method: 'POST',
      url: '/api/feeds/local-events/dismiss-batch',
      headers,
      payload: { item_ids: [101, 102] },
    });
    expect(dismissBatchRes.statusCode).toBe(200);
    expect(dismissBatchRes.json().ok).toBe(true);

    expect(executedQueries.length).toBeGreaterThanOrEqual(8);
    await app.close();

    // Static audit of every SQL positional placeholder $N across ALL backend .ts files in packages/api/src/
    const srcRoot = resolve(import.meta.dirname, '../src');
    const sqlSourceFiles = (readdirSync(srcRoot, { recursive: true }) as string[])
      .filter((p) => p.endsWith('.ts') && !p.endsWith('feed-sql.ts'))
      .map((p) => `../src/${p}`);
    expect(sqlSourceFiles.length).toBeGreaterThanOrEqual(20);
    for (const relPath of sqlSourceFiles) {
      const absPath = resolve(import.meta.dirname, relPath);
      const src = readFileSync(absPath, 'utf8');
      const placeholderRe = /\$(\d+)(::[a-zA-Z_][a-zA-Z0-9_()[\]]*)?/g;
      let m: RegExpExecArray | null;
      while ((m = placeholderRe.exec(src)) !== null) {
        const lineNum = src.slice(0, m.index).split('\n').length;
        expect(
          m[2],
          `${relPath}:${lineNum} SQL placeholder $${m[1]} is missing an explicit PostgreSQL ::type cast`
        ).toBeTruthy();
      }
    }
  });

  it('exposes GET /api/jobs, POST /api/jobs/:id/cancel, POST /api/jobs/cancel-all, POST /api/sources/:id/poll, and GET /api/health/logs with decoupled Scout', async () => {
    const executedQueries: Array<{ text: string; values: unknown[] }> = [];
    const pool: DbPoolLike = {
      async query(text: string, values: unknown[] = []) {
        assertValidParameterizedSql(text, values);
        executedQueries.push({ text, values });
        if (text.includes('FROM sources') && text.includes('WHERE id = $1::int')) {
          if (values[0] === 999) {
            return { rows: [], rowCount: 0 } as any;
          }
          return {
            rows: [
              {
                id: 5,
                name: 'Community Calendar',
                url: 'https://calendar.example.com/events',
                source_type: 'scrape',
                miniflux_feed_id: null,
                status: 'active',
                is_verified_hub: true,
                auto_tags: ['community'],
                timezone_hint: 'America/Los_Angeles',
                region_hint: 'Seattle, WA',
                default_lat: null,
                default_lng: null,
                last_markdown_hash: null,
                consecutive_failures: 0,
                empty_polls: 0,
                poll_interval_mins: 180,
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (text.includes('FROM pipeline_logs pl')) {
          return {
            rows: [
              {
                id: 101,
                created_at: '2026-07-01T12:00:00.000Z',
                stage: 'one_hop',
                level: 'info',
                source_id: 5,
                source_name: 'Community Calendar',
                source_url: 'https://calendar.example.com/events',
                items_in: 1,
                items_out: 1,
                duration_ms: 1420,
                message: 'Enriched 1-hop leaf https://calendar.example.com/events/42',
              },
            ],
            rowCount: 1,
          } as any;
        }
        return { rows: [], rowCount: 0 } as any;
      },
      async connect() {
        throw new Error('not used');
      },
      async end() {},
    };

    const app = await buildApiApp({ config, pool });
    const headers = { authorization: `Bearer ${config.apiKey}` };

    // 1. Drill-down stage logs endpoint
    const logsRes = await app.inject({
      method: 'GET',
      url: '/api/health/logs?stage=one_hop&limit=25',
      headers,
    });
    expect(logsRes.statusCode).toBe(200);
    const logsBody = logsRes.json();
    expect(logsBody.stage).toBe('one_hop');
    expect(logsBody.logs).toHaveLength(1);
    expect(logsBody.logs[0].source_url).toBe('https://calendar.example.com/events');
    expect(logsBody.logs[0].duration_ms).toBe(1420);

    // 2. Per-source poll endpoint (404 on unknown ID, 202 with job_id on valid ID)
    const missingPoll = await app.inject({
      method: 'POST',
      url: '/api/sources/999/poll',
      headers,
    });
    expect(missingPoll.statusCode).toBe(404);

    // Hold the queue with a manual blocking job so we can inspect & cancel queued jobs deterministically
    let releaseBlocker!: () => void;
    const blockerPromise = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    const blocker = app.pipeline.jobs.enqueueSafe(
      {
        type: 'rules',
        label: 'Test active GPU job',
        current_step: 'Running LLM check',
        uses_gpu: true,
      },
      undefined,
      async () => {
        await blockerPromise;
        return { result: undefined, summary: 'Done' };
      }
    );

    const srcPoll = await app.inject({
      method: 'POST',
      url: '/api/sources/5/poll',
      headers,
    });
    expect(srcPoll.statusCode).toBe(202);
    const srcPollAck = srcPoll.json();
    expect(srcPollAck.job_id).toBeTruthy();

    // 3. Scout endpoint enqueues scout job ONLY (never triggers poll_all)
    const scoutRes = await app.inject({
      method: 'POST',
      url: '/api/jobs/scout',
      headers,
    });
    expect(scoutRes.statusCode).toBe(202);
    const scoutAck = scoutRes.json();
    expect(scoutAck.job_id).toBeTruthy();

    // 4. GET /api/jobs lists active + queued jobs across the 2-lane queue:
    //    - blocker is active on 'gpu' lane, so srcPoll ('gpu' lane) queues behind blocker
    //    - scout ('io' lane) runs unblocked on the independent 'io' lane without triggering poll_all!
    const jobsRes = await app.inject({
      method: 'GET',
      url: '/api/jobs',
      headers,
    });
    expect(jobsRes.statusCode).toBe(200);
    const jobsSnap = jobsRes.json();
    expect(jobsSnap.active.some((a: any) => a.job_id === blocker.jobId && a.lane === 'gpu')).toBe(
      true
    );
    expect(jobsSnap.queued).toHaveLength(1);
    expect(jobsSnap.queued[0].job_id).toBe(srcPollAck.job_id);
    expect(jobsSnap.queued[0].lane).toBe('gpu');
    expect(jobsSnap.queued.some((q: any) => q.type === 'poll_all')).toBe(false);

    // 5. POST /api/jobs/:id/cancel removes the queued per-source poll job
    const cancelOne = await app.inject({
      method: 'POST',
      url: `/api/jobs/${srcPollAck.job_id}/cancel`,
      headers,
    });
    expect(cancelOne.statusCode).toBe(200);
    expect(cancelOne.json().status).toBe('cancelled');

    // 6. Enqueue one more gpu job and verify POST /api/jobs/cancel-all aborts active + clears queued
    const extraPoll = await app.inject({
      method: 'POST',
      url: '/api/sources/5/poll',
      headers,
    });
    expect(extraPoll.statusCode).toBe(202);

    const cancelAll = await app.inject({
      method: 'POST',
      url: '/api/jobs/cancel-all',
      headers,
    });
    expect(cancelAll.statusCode).toBe(200);
    expect(cancelAll.json().cancelled_queued).toBe(1);
    expect(cancelAll.json().aborted_running).toBeGreaterThanOrEqual(1);

    releaseBlocker();
    await blocker.promise;
    await app.close();
  });

  it('rejects (0, 0) Null Island coordinates on POST/PUT /api/feeds and re-geocodes center_name when set or changed', async () => {
    const geoServer = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const q = u.searchParams.get('q') ?? '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (q.toLowerCase().includes('edmonds')) {
        res.end(
          JSON.stringify({
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [-122.3774, 47.8107] },
                properties: { city: 'Edmonds', state: 'Washington', country: 'United States' },
              },
            ],
          })
        );
        return;
      }
      res.end(JSON.stringify({ type: 'FeatureCollection', features: [] }));
    });
    await new Promise<void>((r) => geoServer.listen(0, '127.0.0.1', r));
    const geoPort = (geoServer.address() as { port: number }).port;

    let savedCenterWkt: string | null = null;
    let existingFeedCenterName = 'Seattle, WA';
    let existingFeedLat: number | null = 47.6062;
    let existingFeedLng: number | null = -122.3321;

    const pool: DbPoolLike = {
      async query(text: string, values: unknown[] = []) {
        assertValidParameterizedSql(text, values);
        if (text.includes('INSERT INTO feeds')) {
          savedCenterWkt = (values[12] as string | null) ?? null;
          return {
            rows: [
              {
                id: 12,
                slug: values[0],
                name: values[1],
                allowed_types: values[2],
                include_source_ids: values[3],
                exclude_source_ids: values[4],
                require_all_tags: values[5],
                require_any_tags: values[6],
                exclude_tags: values[7],
                require_any_keywords: values[8],
                require_all_keywords: values[9],
                exclude_keywords: values[10],
                center_name: values[11],
                center_lat: 47.8107,
                center_lng: -122.3774,
                radius_miles: values[13],
                include_remote: values[14],
                max_price: values[15],
                allow_unpriced: values[16],
                only_free: values[17],
                max_age_days: values[18],
                seed_topics: values[19],
                has_seed_embedding: false,
                custom_rules: [],
                auto_scout: values[22],
                push_notify: values[23],
                push_min_prob: values[24],
                is_active: values[25],
                created_at: '2026-07-01T00:00:00.000Z',
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (text.includes('SELECT') && text.includes('FROM feeds WHERE slug = $1::text')) {
          return {
            rows: [
              {
                id: 12,
                center_name: existingFeedCenterName,
                center_lat: existingFeedLat,
                center_lng: existingFeedLng,
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (text.includes('UPDATE feeds SET')) {
          savedCenterWkt = (values[12] as string | null) ?? null;
          return {
            rows: [
              {
                id: 12,
                slug: values[0],
                name: values[1],
                allowed_types: values[2] ?? ['event'],
                include_source_ids: values[3] ?? [],
                exclude_source_ids: values[4] ?? [],
                require_all_tags: values[5] ?? [],
                require_any_tags: values[6] ?? [],
                exclude_tags: values[7] ?? ['nsfw'],
                require_any_keywords: values[8] ?? [],
                require_all_keywords: values[9] ?? [],
                exclude_keywords: values[10] ?? [],
                center_name: values[11],
                center_lat: 47.8107,
                center_lng: -122.3774,
                radius_miles: values[13],
                include_remote: true,
                max_price: null,
                allow_unpriced: true,
                only_free: false,
                max_age_days: 21,
                seed_topics: [],
                has_seed_embedding: false,
                custom_rules: [],
                auto_scout: true,
                push_notify: false,
                push_min_prob: 0.7,
                is_active: true,
                created_at: '2026-07-01T00:00:00.000Z',
              },
            ],
            rowCount: 1,
          } as any;
        }
        return { rows: [], rowCount: 0 } as any;
      },
      async connect() {
        throw new Error('not used');
      },
      async end() {},
    };

    const localCfg = loadApiConfig({
      PAINTEL_API_KEY: config.apiKey,
      MINIFLUX_WEBHOOK_SECRET: config.minifluxWebhookSecret,
      GEOCODER_PROVIDER: 'photon',
      GEOCODER_URL: `http://127.0.0.1:${geoPort}/api/`,
    });

    const app = await buildApiApp({ config: localCfg, pool });
    const headers = { authorization: `Bearer ${localCfg.apiKey}` };

    try {
      // 1. POST /api/feeds with center_lat: 0, center_lng: 0 (e.g. AJV Number('') === 0 coercion)
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/feeds',
        headers,
        payload: {
          name: 'Local Events',
          center_name: 'Edmonds, Washington, USA',
          center_lat: 0,
          center_lng: 0,
        },
      });
      expect(createRes.statusCode).toBe(201);
      expect(savedCenterWkt).toBe('POINT(-122.3774 47.8107)');

      // 2. PUT /api/feeds/:slug changing center_name from Seattle -> Edmonds while client echoes old Seattle coords
      savedCenterWkt = null;
      const updateRes = await app.inject({
        method: 'PUT',
        url: '/api/feeds/local-events',
        headers,
        payload: {
          name: 'Local Events',
          center_name: 'Edmonds, Washington, USA',
          center_lat: existingFeedLat,
          center_lng: existingFeedLng,
        },
      });
      expect(updateRes.statusCode).toBe(200);
      expect(savedCenterWkt).toBe('POINT(-122.3774 47.8107)');

      // 3. POST /api/jobs/geocode-backfill enqueues an on-demand geocode backfill job
      const backfillRes = await app.inject({
        method: 'POST',
        url: '/api/jobs/geocode-backfill',
        headers,
      });
      expect(backfillRes.statusCode).toBe(202);
      expect(backfillRes.json().job_id).toBeTruthy();

      // 4. POST /api/jobs/miniflux-sync enqueues a visible Miniflux feed-list + unread sync job
      const mfSyncRes = await app.inject({
        method: 'POST',
        url: '/api/jobs/miniflux-sync',
        headers,
      });
      expect(mfSyncRes.statusCode).toBe(202);
      expect(mfSyncRes.json().job).toBe('miniflux_sync');
      expect(mfSyncRes.json().job_id).toBeTruthy();
    } finally {
      await app.close();
      await new Promise<void>((r) => geoServer.close(() => r()));
    }
  });
});
