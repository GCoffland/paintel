import * as http from 'node:http';
import { describe, it, expect } from 'vitest';
import { buildApiApp } from '../src/app.js';
import { loadApiConfig } from '../src/config.js';
import type { DbPoolLike } from '../src/db/pool.js';
import { assertValidParameterizedSql } from '../src/services/feed-sql.js';

describe('Headless Miniflux RSS & OPML lifecycle management inside paintel-api', () => {
  it('supports auto-detect source creation (webcal->ical, POST /v1/discover->rss+category+initial sync, fallback->scrape), raw XML OPML import, 2-way pause/resume/reject, and PUT /v1/feeds/:id/refresh on per-source poll', async () => {
    const mfCalls: Array<{ method: string; url: string; contentType: string; bodyText: string }> = [];
    let categories: Array<{ id: number; title: string }> = [];
    const mfFeeds: Array<{ id: number; title: string; feed_url: string; site_url: string; disabled: boolean }> = [];
    let unreadEntries: Array<any> = [
      {
        id: 8001,
        feed_id: 501,
        title: 'Initial Synth Show',
        url: 'https://synthvenue.example.com/shows/initial',
        content: '<p>Live modular set Friday night</p>',
        published_at: '2026-12-25T05:00:00Z',
        feed: {
          id: 501,
          title: 'Synth Venue RSS',
          feed_url: 'https://synthvenue.example.com/feed.xml',
          site_url: 'https://synthvenue.example.com',
        },
      },
    ];
    const markedReadIds: number[] = [];

    const minifluxServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const method = req.method || 'GET';
      const url = req.url || '/';
      const contentType = String(req.headers['content-type'] || '');

      if (req.headers['x-auth-token'] !== '[REDACTED]') {
        res.writeHead(401).end();
        return;
      }

      mfCalls.push({ method, url, contentType, bodyText });

      if (method === 'POST' && url === '/v1/discover') {
        const parsed = JSON.parse(bodyText);
        if (String(parsed.url).includes('synthvenue.example.com')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify([
              {
                url: 'https://synthvenue.example.com/feed.xml',
                title: 'Synth Venue RSS',
                type: 'rss',
              },
            ])
          );
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error_message: 'No subscription found' }));
        return;
      }

      if (method === 'GET' && url === '/v1/categories') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(categories));
        return;
      }

      if (method === 'POST' && url === '/v1/categories') {
        const parsed = JSON.parse(bodyText);
        const created = { id: 7, title: parsed.title || 'paintel' };
        categories.push(created);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(created));
        return;
      }

      if (method === 'POST' && url === '/v1/feeds') {
        const parsed = JSON.parse(bodyText);
        expect(parsed.category_id).toBe(7);
        const newFeed = {
          id: 501,
          title: 'Synth Venue RSS',
          feed_url: parsed.feed_url,
          site_url: 'https://synthvenue.example.com',
          disabled: false,
        };
        mfFeeds.push(newFeed);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ feed_id: 501 }));
        return;
      }

      if (method === 'POST' && url === '/v1/import') {
        expect(contentType).toContain('xml');
        expect(bodyText).toContain('<opml');
        mfFeeds.push({
          id: 602,
          title: 'OPML Uploaded Zine',
          feed_url: 'https://zine.example.com/atom.xml',
          site_url: 'https://zine.example.com',
          disabled: false,
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Feeds imported successfully' }));
        return;
      }

      if (method === 'GET' && url === '/v1/feeds') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mfFeeds));
        return;
      }

      const refreshMatch = /^\/v1\/feeds\/(\d+)\/refresh$/.exec(url);
      if (method === 'PUT' && refreshMatch) {
        const fid = Number(refreshMatch[1]);
        unreadEntries.push({
          id: 8002,
          feed_id: fid,
          title: 'Refreshed After Poll Click',
          url: 'https://synthvenue.example.com/shows/refreshed',
          content: '<p>Freshly fetched RSS post</p>',
          published_at: '2026-12-25T06:00:00Z',
          feed: {
            id: fid,
            title: 'Synth Venue RSS',
            feed_url: 'https://synthvenue.example.com/feed.xml',
          },
        });
        res.writeHead(204).end();
        return;
      }

      const feedMatch = /^\/v1\/feeds\/(\d+)$/.exec(url);
      if (method === 'PUT' && feedMatch) {
        const fid = Number(feedMatch[1]);
        const parsed = JSON.parse(bodyText);
        const found = mfFeeds.find((f) => f.id === fid);
        if (found && typeof parsed.disabled === 'boolean') {
          found.disabled = parsed.disabled;
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(found ?? { id: fid }));
        return;
      }

      if (method === 'DELETE' && feedMatch) {
        const fid = Number(feedMatch[1]);
        const idx = mfFeeds.findIndex((f) => f.id === fid);
        if (idx >= 0) mfFeeds.splice(idx, 1);
        res.writeHead(204).end();
        return;
      }

      if (method === 'GET' && url.startsWith('/v1/entries?status=unread')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ total: unreadEntries.length, entries: unreadEntries }));
        return;
      }

      if (method === 'PUT' && url === '/v1/entries') {
        const parsed = JSON.parse(bodyText);
        if (Array.isArray(parsed.entry_ids)) {
          markedReadIds.push(...parsed.entry_ids);
          unreadEntries = unreadEntries.filter((e) => !parsed.entry_ids.includes(e.id));
        }
        res.writeHead(204).end();
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => minifluxServer.listen(0, '127.0.0.1', () => resolve()));
    const mfPort = (minifluxServer.address() as { port: number }).port;

    let nextId = 1;
    const sourcesTable = new Map<number, any>();

    const pool: DbPoolLike = {
      async query(text: string, values: unknown[] = []) {
        assertValidParameterizedSql(text, values);

        if (text.includes('SELECT id, url, status, miniflux_feed_id') && text.includes('FROM sources')) {
          const mfId = Number(values[0]);
          const u = String(values[1]);
          for (const row of Array.from(sourcesTable.values())) {
            if ((row.miniflux_feed_id !== null && Number(row.miniflux_feed_id) === mfId) || row.url === u) {
              return { rows: [row], rowCount: 1 } as any;
            }
          }
          return { rows: [], rowCount: 0 } as any;
        }

        if (text.includes('INSERT INTO sources') && text.includes('default_coords')) {
          const [name, url, sourceType, mfId, autoTags, tz, regionHint, coordsWkt, pollInterval] = values as any[];
          let defaultLat: number | null = null;
          let defaultLng: number | null = null;
          if (typeof coordsWkt === 'string' && coordsWkt.startsWith('POINT(')) {
            const parts = coordsWkt.slice(6, -1).split(' ');
            defaultLng = Number(parts[0]);
            defaultLat = Number(parts[1]);
          }
          const existing = Array.from(sourcesTable.values()).find((r) => r.url === url);
          const id = existing ? existing.id : nextId++;
          const row = {
            id,
            name,
            url,
            source_type: sourceType,
            miniflux_feed_id: mfId ?? null,
            status: 'active',
            is_verified_hub: false,
            auto_tags: autoTags ?? [],
            timezone_hint: tz || 'America/Los_Angeles',
            region_hint: regionHint ?? null,
            default_lat: defaultLat,
            default_lng: defaultLng,
            reject_reason: null,
            last_markdown_hash: null,
            consecutive_failures: 0,
            first_failing_at: null,
            empty_polls: 0,
            poll_interval_mins: pollInterval ?? null,
            last_polled_at: null,
            created_at: '2026-12-25T00:00:00.000Z',
          };
          sourcesTable.set(id, row);
          return { rows: [row], rowCount: 1 } as any;
        }

        if (text.includes('INSERT INTO sources (name, url, source_type, miniflux_feed_id, status)')) {
          const [name, url, mfId] = values as any[];
          const existing = Array.from(sourcesTable.values()).find((r) => r.url === url);
          if (existing) {
            if (existing.status !== 'rejected' && existing.miniflux_feed_id === null) {
              existing.miniflux_feed_id = Number(mfId);
            }
            return { rows: [existing], rowCount: 1 } as any;
          }
          const id = nextId++;
          const row = {
            id,
            name,
            url,
            source_type: 'rss',
            miniflux_feed_id: Number(mfId),
            status: 'active',
            is_verified_hub: false,
            auto_tags: [],
            timezone_hint: 'America/Los_Angeles',
            region_hint: null,
            default_lat: null,
            default_lng: null,
            reject_reason: null,
            last_markdown_hash: null,
            consecutive_failures: 0,
            first_failing_at: null,
            empty_polls: 0,
            poll_interval_mins: null,
            last_polled_at: null,
            created_at: '2026-12-25T00:00:00.000Z',
          };
          sourcesTable.set(id, row);
          return { rows: [row], rowCount: 1 } as any;
        }

        if (text.includes('SELECT id, source_type, miniflux_feed_id FROM sources WHERE id = $1::int')) {
          const row = sourcesTable.get(Number(values[0]));
          return row ? ({ rows: [row], rowCount: 1 } as any) : ({ rows: [], rowCount: 0 } as any);
        }

        if (text.includes('FROM sources') && text.includes('WHERE id = $1::int') && text.includes('timezone_hint')) {
          const row = sourcesTable.get(Number(values[0]));
          return row ? ({ rows: [row], rowCount: 1 } as any) : ({ rows: [], rowCount: 0 } as any);
        }

        if (text.includes('FROM sources') && text.includes('WHERE miniflux_feed_id = $1::bigint OR url = $2::text')) {
          const mfId = Number(values[0]);
          const u = String(values[1]);
          const row = Array.from(sourcesTable.values()).find(
            (r) => (r.miniflux_feed_id !== null && Number(r.miniflux_feed_id) === mfId) || r.url === u
          );
          return row ? ({ rows: [row], rowCount: 1 } as any) : ({ rows: [], rowCount: 0 } as any);
        }

        if (text.includes('UPDATE sources SET') && text.includes('RETURNING *')) {
          const id = Number(values[0]);
          const row = sourcesTable.get(id);
          if (!row) return { rows: [], rowCount: 0 } as any;
          if (values[1] !== null) row.name = values[1];
          if (values[2] !== null) row.status = values[2];
          if (values[3]) row.reject_reason = values[4];
          if (values[5]) row.miniflux_feed_id = null;
          if (values[6] !== null) row.auto_tags = values[6];
          if (values[7] !== null) row.timezone_hint = values[7];
          if (values[8]) row.region_hint = values[9];
          if (values[10]) row.poll_interval_mins = values[11];
          if (values[12] !== null) row.is_verified_hub = values[12];
          return { rows: [row], rowCount: 1 } as any;
        }

        if (text.includes('INSERT INTO items')) {
          return { rows: [{ id: 901 }], rowCount: 1 } as any;
        }

        return { rows: [], rowCount: 0 } as any;
      },
      async connect() {
        throw new Error('not used');
      },
      async end() {},
    };

    const cfg = loadApiConfig({
      PAINTEL_API_KEY: '[REDACTED]',
      MINIFLUX_WEBHOOK_SECRET: '[REDACTED]',
      MINIFLUX_URL: `http://127.0.0.1:${mfPort}`,
      MINIFLUX_API_KEY: '[REDACTED]',
    });

    const app = await buildApiApp({ config: cfg, pool });
    // Stub LLM calls so unread RSS reconciliation runs in-memory without an external GPU
    app.pipeline.ollama.extractFromMarkdown = async (params) => ({
      page_type: 'leaf',
      items: [
        {
          entity_type: 'event',
          title: params.markdown.includes('Refreshed') ? 'Refreshed After Poll Click' : 'Initial Synth Show',
          summary: 'Modular synth performance',
          url: params.sourceUrl,
          image_url: null,
          starts_at: '2026-12-26T20:00:00-08:00',
          ends_at: null,
          is_all_day: false,
          rrule: null,
          rrule_until: null,
          location_name: 'Synth Hall',
          location_address: null,
          is_remote: false,
          price: null,
          is_free: true,
          is_stub: false,
          tags: [],
          attributes: [],
        },
      ],
    });
    app.pipeline.ollama.embedBatch = async (inputs) =>
      inputs.map(() => [1, ...new Array(1023).fill(0)]);
    app.pipeline.geocoder.geocode = async () => ({
      lat: null,
      lng: null,
      formattedAddress: null,
      approxLocation: false,
    });

    const headers = { authorization: `Bearer ${cfg.apiKey}` };

    try {
      // 1a. "auto" mode classifies webcal://*.ics directly as 'ical' without hitting Miniflux
      const icalRes = await app.inject({
        method: 'POST',
        url: '/api/sources',
        headers,
        payload: {
          name: 'City Events Calendar',
          url: 'webcal://cal.example.com/events.ics',
          source_type: 'auto',
        },
      });
      expect(icalRes.statusCode).toBe(201);
      expect(icalRes.json().source_type).toBe('ical');
      expect(icalRes.json().url).toBe('https://cal.example.com/events.ics');
      expect(mfCalls).toHaveLength(0);

      // 1b. "auto" mode (default when source_type omitted) calls POST /v1/discover, auto-creates category,
      // registers RSS feed in Miniflux, preserves region_hint/default_coords/auto_tags, and syncs initial unread posts!
      const rssAutoRes = await app.inject({
        method: 'POST',
        url: '/api/sources',
        headers,
        payload: {
          name: 'Synth Venue',
          url: 'https://synthvenue.example.com',
          region_hint: 'Seattle, WA',
          default_lat: 47.6062,
          default_lng: -122.3321,
          auto_tags: ['live-music'],
        },
      });
      expect(rssAutoRes.statusCode).toBe(201);
      const rssSource = rssAutoRes.json();
      expect(rssSource.source_type).toBe('rss');
      expect(rssSource.url).toBe('https://synthvenue.example.com/feed.xml');
      expect(rssSource.miniflux_feed_id).toBe(501);
      expect(rssSource.region_hint).toBe('Seattle, WA');
      expect(rssSource.default_lat).toBeCloseTo(47.6062, 4);
      expect(rssSource.default_lng).toBeCloseTo(-122.3321, 4);
      expect(rssSource.auto_tags).toEqual(['live-music']);

      // Wait briefly for the auto-enqueued initial unread sync job to finish
      for (let i = 0; i < 30 && !markedReadIds.includes(8001); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(markedReadIds).toContain(8001);

      // 1c. "auto" mode falls back to 'scrape' when POST /v1/discover finds 0 feeds
      const scrapeFallbackRes = await app.inject({
        method: 'POST',
        url: '/api/sources',
        headers,
        payload: {
          name: 'No-RSS Venue HTML Page',
          url: 'https://htmlonly.example.com/events',
          source_type: 'auto',
        },
      });
      expect(scrapeFallbackRes.statusCode).toBe(201);
      expect(scrapeFallbackRes.json().source_type).toBe('scrape');

      // 2. POST /api/sources/import-opml forwards raw OPML XML to Miniflux POST /v1/import and syncs feeds
      const opmlXml = `<?xml version="1.0" encoding="UTF-8"?><opml version="2.0"><body><outline text="Zine" xmlUrl="https://zine.example.com/atom.xml" /></body></opml>`;
      const importRes = await app.inject({
        method: 'POST',
        url: '/api/sources/import-opml',
        headers: {
          ...headers,
          'content-type': 'application/xml',
        },
        payload: opmlXml,
      });
      expect(importRes.statusCode).toBe(202);
      expect(importRes.json().imported_feeds).toBe(1);
      expect(
        Array.from(sourcesTable.values()).some((s) => s.url === 'https://zine.example.com/atom.xml')
      ).toBe(true);

      // 3. 2-way pause/resume on RSS source calls PUT /v1/feeds/501 { disabled: true | false }
      const pausePatch = await app.inject({
        method: 'PATCH',
        url: `/api/sources/${rssSource.id}`,
        headers,
        payload: { status: 'paused' },
      });
      expect(pausePatch.statusCode).toBe(200);
      expect(mfFeeds.find((f) => f.id === 501)?.disabled).toBe(true);

      const resumePatch = await app.inject({
        method: 'PATCH',
        url: `/api/sources/${rssSource.id}`,
        headers,
        payload: { status: 'active' },
      });
      expect(resumePatch.statusCode).toBe(200);
      expect(mfFeeds.find((f) => f.id === 501)?.disabled).toBe(false);

      // 4. Per-source poll on RSS row calls PUT /v1/feeds/501/refresh and reconciles newly fetched unread entries
      const pollRssRes = await app.inject({
        method: 'POST',
        url: `/api/sources/${rssSource.id}/poll`,
        headers,
      });
      expect(pollRssRes.statusCode).toBe(202);
      for (let i = 0; i < 30 && !markedReadIds.includes(8002); i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(
        mfCalls.some((c) => c.method === 'PUT' && c.url === '/v1/feeds/501/refresh')
      ).toBe(true);
      expect(markedReadIds).toContain(8002);

      // 5. Rejecting RSS source calls DELETE /v1/feeds/501 and sets miniflux_feed_id = NULL while keeping tombstone
      const rejectPatch = await app.inject({
        method: 'PATCH',
        url: `/api/sources/${rssSource.id}`,
        headers,
        payload: { status: 'rejected', reject_reason: 'Off-topic' },
      });
      expect(rejectPatch.statusCode).toBe(200);
      expect(rejectPatch.json().status).toBe('rejected');
      expect(rejectPatch.json().miniflux_feed_id).toBeNull();
      expect(mfCalls.some((c) => c.method === 'DELETE' && c.url === '/v1/feeds/501')).toBe(true);
    } finally {
      await app.close();
      await new Promise<void>((r) => minifluxServer.close(() => r()));
    }
  });
});
