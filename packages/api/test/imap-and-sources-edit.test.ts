import * as http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApiApp } from '../src/app.js';
import { loadApiConfig } from '../src/config.js';
import { runMigrations } from '../src/db/migrations.js';
import { SourcesRepository } from '../src/db/repositories/sources-repo.js';
import type { GeocoderProvider } from '../src/services/geocoder/index.js';
import {
  parseNotificationEmailMime,
  type ImapMailboxAdapter,
  type RawImapUnseenMessage,
} from '../src/workers/ingestors/imap-ingestor.js';
import { createPgliteTestPool, type PgliteTestPool } from './helpers/pglite-db.js';

describe('Sources PATCH editing, region_hint re-geocoding, and Direct IMAP Email Ingestion', () => {
  let pool: PgliteTestPool;

  beforeAll(async () => {
    pool = await createPgliteTestPool();
    await runMigrations(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('creates an imap source with canonical imap://<label> URL, geocodes initial region_hint, edits name/auto_tags/poll_interval_mins/url, and re-geocodes default_coords when region_hint changes', async () => {
    const geocodeQueries: string[] = [];
    const fakeGeocoder: GeocoderProvider = {
      name: 'photon',
      minIntervalMs: 0,
      async resolve(query) {
        geocodeQueries.push(query);
        if (/seattle/i.test(query)) {
          return {
            lat: 47.6062,
            lng: -122.3321,
            formattedAddress: 'Seattle, WA, USA',
            isApproximate: false,
          };
        }
        if (/tacoma/i.test(query)) {
          return {
            lat: 47.2529,
            lng: -122.4443,
            formattedAddress: 'Tacoma, WA, USA',
            isApproximate: false,
          };
        }
        return null;
      },
    };

    const cfg = loadApiConfig({
      PAINTEL_API_KEY: 'test-secret-key',
      LOG_LEVEL: 'silent',
      ENABLE_WORKERS: 'false',
    });

    const app = await buildApiApp({
      config: cfg,
      pool,
      geocoderProvider: fakeGeocoder,
    });

    try {
      // 1. Create an Email / IMAP Label source with raw label 'paintel-nsfw' + region_hint 'Seattle, WA'
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/sources',
        headers: { authorization: 'Bearer test-secret-key' },
        payload: {
          name: 'FetLife Alerts',
          url: 'paintel-nsfw',
          source_type: 'imap',
          region_hint: 'Seattle, WA',
          auto_tags: ['community'],
          poll_interval_mins: 15,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const created = createRes.json();
      expect(created.source_type).toBe('imap');
      expect(created.url).toBe('imap://paintel-nsfw');
      expect(created.region_hint).toBe('Seattle, WA');
      expect(created.default_lat).toBeCloseTo(47.6062, 3);
      expect(created.default_lng).toBeCloseTo(-122.3321, 3);
      expect(created.auto_tags).toEqual(['community']);
      expect(created.poll_interval_mins).toBe(15);

      // 2. PATCH /api/sources/:id: edit name, add #nsfw to auto_tags, change region_hint -> 'Tacoma, WA' (re-geocodes!),
      //    update mailbox label url -> 'Notifications/FetLife', and set poll_interval_mins -> 30
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/sources/${created.id}`,
        headers: { authorization: 'Bearer test-secret-key' },
        payload: {
          name: 'FetLife & F5Bot Alerts',
          url: 'Notifications/FetLife',
          auto_tags: ['community', 'nsfw'],
          region_hint: 'Tacoma, WA',
          poll_interval_mins: 30,
        },
      });
      expect(patchRes.statusCode).toBe(200);
      const patched = patchRes.json();
      expect(patched.name).toBe('FetLife & F5Bot Alerts');
      expect(patched.url).toBe('imap://Notifications/FetLife');
      expect(patched.auto_tags).toEqual(['community', 'nsfw']);
      expect(patched.region_hint).toBe('Tacoma, WA');
      expect(patched.default_lat).toBeCloseTo(47.2529, 3);
      expect(patched.default_lng).toBeCloseTo(-122.4443, 3);
      expect(patched.poll_interval_mins).toBe(30);

      // 3. Clearing region_hint to null clears default_coords
      const clearRegionRes = await app.inject({
        method: 'PATCH',
        url: `/api/sources/${created.id}`,
        headers: { authorization: 'Bearer test-secret-key' },
        payload: {
          region_hint: null,
          poll_interval_mins: null,
        },
      });
      expect(clearRegionRes.statusCode).toBe(200);
      const cleared = clearRegionRes.json();
      expect(cleared.region_hint).toBeNull();
      expect(cleared.default_lat).toBeNull();
      expect(cleared.default_lng).toBeNull();
      expect(cleared.poll_interval_mins).toBeNull();

      // 4. RSS source also supports PATCH poll_interval_mins and scheduled due-source listing when set
      const rssCreateRes = await app.inject({
        method: 'POST',
        url: '/api/sources',
        headers: { authorization: 'Bearer test-secret-key' },
        payload: {
          name: 'Tech RSS',
          url: 'https://tech.example.org/feed.xml',
          source_type: 'rss',
        },
      });
      expect(rssCreateRes.statusCode).toBe(201);
      const rssCreated = rssCreateRes.json();
      expect(rssCreated.poll_interval_mins).toBeNull();

      const repo = new SourcesRepository(pool);
      const dueBefore = await repo.listDueScrapeAndIcalSources({
        forceAll: false,
        batchLimit: 20,
        globalDefaultMins: 180,
      });
      expect(dueBefore.some((s) => s.id === created.id && s.source_type === 'imap')).toBe(true);
      expect(dueBefore.some((s) => s.id === rssCreated.id)).toBe(false);

      const rssPatchRes = await app.inject({
        method: 'PATCH',
        url: `/api/sources/${rssCreated.id}`,
        headers: { authorization: 'Bearer test-secret-key' },
        payload: {
          poll_interval_mins: 10,
          auto_tags: ['tech'],
          region_hint: 'Seattle, WA',
        },
      });
      expect(rssPatchRes.statusCode).toBe(200);
      const rssPatched = rssPatchRes.json();
      expect(rssPatched.poll_interval_mins).toBe(10);
      expect(rssPatched.auto_tags).toEqual(['tech']);
      expect(rssPatched.default_lat).toBeCloseTo(47.6062, 3);

      const dueAfter = await repo.listDueScrapeAndIcalSources({
        forceAll: false,
        batchLimit: 20,
        globalDefaultMins: 180,
      });
      expect(dueAfter.some((s) => s.id === rssCreated.id)).toBe(true);
      expect(geocodeQueries.length).toBeGreaterThanOrEqual(2);
    } finally {
      await app.close();
    }
  });

  it('extracts direct Reddit URLs from F5Bot emails, FetLife event/group URLs from FetLife emails, strips signature/unsubscribe boilerplate, and falls back to Gmail #all/<hash>', async () => {
    // 1. F5Bot keyword alert email
    const f5botMime = [
      'From: F5Bot <admin@f5bot.com>',
      'To: user@example.com',
      'Subject: F5Bot: "board game night" mentioned on Reddit',
      'Message-ID: <f5bot-alert-998811@f5bot.com>',
      'Date: Fri, 25 Dec 2026 17:00:00 +0000',
      'Content-Type: text/html; charset="utf-8"',
      '',
      '<html><body>',
      '<p><a href="https://f5bot.com">F5Bot</a> found a match for your keyword <b>board game night</b>:</p>',
      '<p><a href="https://old.reddit.com/r/Seattle/comments/1AbCdEf/friday_board_game_night_capitol_hill/c_998877/?utm_source=f5bot&amp;ref=alert">r/Seattle: Friday Board Game Night in Capitol Hill</a></p>',
      '<blockquote>Hosting a casual tabletop RPG and board game night at 7pm near Broadway! Free entry, beginners welcome.</blockquote>',
      '<hr/>',
      '<p>You are receiving this email because you set up keyword alerts on <a href="https://f5bot.com/alerts">F5Bot</a>.</p>',
      '<p><a href="https://f5bot.com/unsubscribe?token=secret123">Unsubscribe from F5Bot</a> | <a href="https://f5bot.com/account">Manage your alerts</a></p>',
      '</body></html>',
    ].join('\r\n');

    const parsedF5 = await parseNotificationEmailMime(Buffer.from(f5botMime, 'utf8'));
    expect(parsedF5.primaryUrl).toBe('https://www.reddit.com/r/seattle/comments/1abcdef');
    expect(parsedF5.subject).toContain('board game night');
    expect(parsedF5.cleanedBody).toContain('casual tabletop RPG and board game night at 7pm');
    expect(parsedF5.cleanedBody).not.toMatch(/Unsubscribe from F5Bot/i);
    expect(parsedF5.cleanedBody).not.toMatch(/You are receiving this email because/i);

    // 2. FetLife Event Notification email
    const fetlifeEventMime = [
      'From: FetLife <notifications@fetlife.com>',
      'To: user@example.com',
      'Subject: Upcoming Event: Winter Masquerade Social',
      'Message-ID: <fetlife-evt-554433@fetlife.com>',
      'Date: Fri, 25 Dec 2026 18:15:00 +0000',
      'Content-Type: text/html; charset="utf-8"',
      '',
      '<html><body>',
      '<p><a href="https://fetlife.com/users/12345">OrganizerJane</a> invited you to an event:</p>',
      '<h2><a href="https://fetlife.com/events/1789456?utm_source=notification&amp;utm_medium=email">Winter Masquerade Social</a></h2>',
      '<p>Saturday, Jan 10, 2027 at 8:00 PM — Mercury Lodge, 1009 E Union St, Seattle, WA 98122. Dress code: semi-formal. $15 cover.</p>',
      '<p>-- <br/>You received this notification because you follow local events on FetLife.<br/>',
      '<a href="https://fetlife.com/settings/notifications">Update your notification settings</a> · ',
      '<a href="https://fetlife.com/unsubscribe/tok999">Unsubscribe from these emails</a></p>',
      '</body></html>',
    ].join('\r\n');

    const parsedFetEvent = await parseNotificationEmailMime(Buffer.from(fetlifeEventMime, 'utf8'));
    expect(parsedFetEvent.primaryUrl).toBe('https://fetlife.com/events/1789456');
    expect(parsedFetEvent.cleanedBody).toContain('Mercury Lodge, 1009 E Union St');
    expect(parsedFetEvent.cleanedBody).not.toMatch(/Update your notification settings/i);
    expect(parsedFetEvent.cleanedBody).not.toMatch(/Unsubscribe from these emails/i);

    // 3. FetLife Group Post Notification email (prioritizes /groups/<id>/posts/<id> over bare /groups/<id>)
    const fetlifeGroupMime = [
      'From: FetLife <notifications@fetlife.com>',
      'To: user@example.com',
      'Subject: New discussion in PNW Munch & Community Group',
      'Message-ID: <fetlife-grp-776655@fetlife.com>',
      'Date: Fri, 25 Dec 2026 19:00:00 +0000',
      'Content-Type: text/html; charset="utf-8"',
      '',
      '<html><body>',
      '<p>New post in <a href="https://fetlife.com/groups/44221">PNW Munch &amp; Community Group</a>:</p>',
      '<p><a href="https://fetlife.com/groups/44221/posts/9911223?ref=email">January Coffee Munch RSVP Thread</a></p>',
      '<p>Drop a comment below if you are joining us this Sunday at 2pm!</p>',
      '<p>To unsubscribe from these emails, <a href="https://fetlife.com/settings/notifications">manage email preferences</a>.</p>',
      '</body></html>',
    ].join('\r\n');

    const parsedFetGroup = await parseNotificationEmailMime(Buffer.from(fetlifeGroupMime, 'utf8'));
    expect(parsedFetGroup.primaryUrl).toBe('https://fetlife.com/groups/44221/posts/9911223');
    expect(parsedFetGroup.cleanedBody).toContain('Drop a comment below if you are joining us');
    expect(parsedFetGroup.cleanedBody).not.toMatch(/manage email preferences/i);

    // 4. Fallback to https://mail.google.com/mail/u/0/#all/<message-id-hash> when no content URL exists
    const linklessMime = [
      'From: Community Coordinator <coord@example.org>',
      'To: user@example.com',
      'Subject: Private Supper Club Address Confirmation',
      'Message-ID: <supper-club-2026-12-25-unique@example.org>',
      'Date: Fri, 25 Dec 2026 20:00:00 +0000',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      'Doors open at 7:30 PM at 410 4th Ave N. Bring a bottle to share!',
      '',
      '-- ',
      'To unsubscribe from this list, reply STOP.',
    ].join('\r\n');

    const parsedFallback1 = await parseNotificationEmailMime(Buffer.from(linklessMime, 'utf8'));
    const parsedFallback2 = await parseNotificationEmailMime(Buffer.from(linklessMime, 'utf8'));
    expect(parsedFallback1.primaryUrl).toMatch(
      /^https:\/\/mail\.google\.com\/mail\/u\/0\/#all\/[a-f0-9]{24}$/
    );
    expect(parsedFallback1.primaryUrl).toBe(parsedFallback2.primaryUrl);
    expect(parsedFallback1.cleanedBody).toContain('Doors open at 7:30 PM');
    expect(parsedFallback1.cleanedBody).not.toMatch(/To unsubscribe/i);
  });

  it('polls an active imap source end-to-end, inherits #nsfw auto_tags and region_hint default_coords, logs stage imap, and marks messages \\Seen once persisted', async () => {
    const unitVec = [1, ...new Array(1023).fill(0)];
    const extractedMarkdownInputs: string[] = [];

    const ollamaServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsed = raw ? JSON.parse(raw) : {};

      if (req.url === '/api/embed') {
        const count = Array.isArray(parsed.input) ? parsed.input.length : 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings: Array.from({ length: count }, () => unitVec) }));
        return;
      }

      if (req.url === '/api/chat') {
        const userPrompt = String(parsed.messages?.[1]?.content ?? '');
        extractedMarkdownInputs.push(userPrompt);
        const isFetLife = userPrompt.includes('fetlife.com/events/777888');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({
                page_type: 'leaf',
                items: [
                  isFetLife
                    ? {
                        entity_type: 'event',
                        title: 'Rope & Coffee Workshop',
                        summary: 'Beginner-friendly workshop and social mixer.',
                        url: 'https://fetlife.com/events/777888',
                        image_url: null,
                        starts_at: '2027-01-15T19:00:00-08:00',
                        ends_at: '2027-01-15T22:00:00-08:00',
                        is_all_day: false,
                        rrule: null,
                        rrule_until: null,
                        location_name: 'Capitol Hill Studio',
                        location_address: null,
                        is_remote: false,
                        price: 10,
                        is_free: false,
                        is_stub: false,
                        tags: ['community'],
                        attributes: [],
                      }
                    : {
                        entity_type: 'discussion',
                        title: 'r/Seattle: Best late-night tabletop cafe?',
                        summary: 'Looking for recommendations open past midnight.',
                        url: 'https://www.reddit.com/r/seattle/comments/1zz99aa',
                        image_url: null,
                        starts_at: null,
                        ends_at: null,
                        is_all_day: false,
                        rrule: null,
                        rrule_until: null,
                        location_name: null,
                        location_address: null,
                        is_remote: true,
                        price: null,
                        is_free: false,
                        is_stub: false,
                        tags: ['games-hobbies'],
                        attributes: [{ key: 'community', value: 'r/Seattle' }],
                      },
                ],
              }),
            },
          })
        );
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((r) => ollamaServer.listen(0, '127.0.0.1', () => r()));
    const ollamaPort = (ollamaServer.address() as { port: number }).port;

    const markedSeenCalls: Array<{ mailbox: string; uids: number[] }> = [];
    const unseenMessages: RawImapUnseenMessage[] = [
      {
        uid: 501,
        rawSource: Buffer.from(
          [
            'From: FetLife <notifications@fetlife.com>',
            'Subject: Event Invite: Rope & Coffee Workshop',
            'Message-ID: <fl-501@fetlife.com>',
            'Date: Fri, 25 Dec 2026 21:00:00 +0000',
            'Content-Type: text/html; charset="utf-8"',
            '',
            '<p>Join <a href="https://fetlife.com/events/777888?utm_source=email">Rope &amp; Coffee Workshop</a> at Capitol Hill Studio on Jan 15 at 7pm ($10).</p>',
            '<p><a href="https://fetlife.com/unsubscribe/abc">Unsubscribe</a></p>',
          ].join('\r\n'),
          'utf8'
        ),
      },
      {
        uid: 502,
        rawSource: Buffer.from(
          [
            'From: F5Bot <admin@f5bot.com>',
            'Subject: F5Bot: "tabletop cafe" on r/Seattle',
            'Message-ID: <f5-502@f5bot.com>',
            'Date: Fri, 25 Dec 2026 21:05:00 +0000',
            'Content-Type: text/html; charset="utf-8"',
            '',
            '<p><a href="https://www.reddit.com/r/Seattle/comments/1zz99aa/best_latenight_tabletop_cafe/">Best late-night tabletop cafe?</a></p>',
            '<p>Looking for recommendations open past midnight.</p>',
          ].join('\r\n'),
          'utf8'
        ),
      },
    ];

    const fakeImapAdapter: ImapMailboxAdapter = {
      async fetchUnseenMessages({ mailbox, maxMessages }) {
        expect(mailbox).toBe('paintel-nsfw-inbox');
        expect(maxMessages).toBe(25);
        return unseenMessages;
      },
      async markMessagesSeen({ mailbox, uids }) {
        markedSeenCalls.push({ mailbox, uids: [...uids] });
      },
    };

    const fakeGeocoder: GeocoderProvider = {
      name: 'photon',
      minIntervalMs: 0,
      async resolve(query) {
        if (/seattle/i.test(query)) {
          return {
            lat: 47.6062,
            lng: -122.3321,
            formattedAddress: 'Seattle, WA, USA',
            isApproximate: true,
          };
        }
        return null;
      },
    };

    const cfg = loadApiConfig({
      PAINTEL_API_KEY: 'test-secret-key',
      LOG_LEVEL: 'silent',
      ENABLE_WORKERS: 'false',
      OLLAMA_URL: `http://127.0.0.1:${ollamaPort}`,
      IMAP_HOST: 'imap.gmail.com',
      IMAP_PORT: '993',
      IMAP_SECURE: 'true',
      IMAP_USER: 'alerts@example.com',
      IMAP_PASSWORD: 'app-password-placeholder',
    });

    const app = await buildApiApp({
      config: cfg,
      pool,
      geocoderProvider: fakeGeocoder,
      imapAdapter: fakeImapAdapter,
    });

    try {
      const createSrc = await app.inject({
        method: 'POST',
        url: '/api/sources',
        headers: { authorization: 'Bearer test-secret-key' },
        payload: {
          name: 'NSFW & Reddit Email Alerts',
          url: 'paintel-nsfw-inbox',
          source_type: 'imap',
          region_hint: 'Seattle, WA',
          auto_tags: ['nsfw'],
        },
      });
      expect(createSrc.statusCode).toBe(201);
      const src = createSrc.json();
      expect(src.url).toBe('imap://paintel-nsfw-inbox');
      expect(src.default_lat).toBeCloseTo(47.6062, 3);

      // Poll directly via pipeline.enqueuePollSingleSource and await job promise
      const fullSource = await app.pipeline.lookupSourceById(src.id);
      expect(fullSource).not.toBeNull();
      const pollSummary = await app.pipeline.enqueuePollSingleSource(fullSource!).promise;
      expect(pollSummary).toContain('2');

      // Both UIDs marked \Seen in IMAP AFTER persistence
      expect(markedSeenCalls).toEqual([{ mailbox: 'paintel-nsfw-inbox', uids: [501, 502] }]);

      // Verify items persisted in PostgreSQL with inherited #nsfw auto_tags and default_coords fallback
      const itemsRes = await pool.query<{
        url: string;
        entity_type: string;
        tags: string[];
        lat: number | null;
        lng: number | null;
      }>(
        `SELECT
           url,
           entity_type,
           tags,
           CASE WHEN location_coords IS NOT NULL THEN ST_Y(location_coords::geometry) ELSE NULL END AS lat,
           CASE WHEN location_coords IS NOT NULL THEN ST_X(location_coords::geometry) ELSE NULL END AS lng
         FROM items
         WHERE source_id = $1::int
         ORDER BY url ASC`,
        [src.id]
      );
      expect(itemsRes.rows).toHaveLength(2);
      expect(itemsRes.rows[0].url).toBe('https://fetlife.com/events/777888');
      expect(itemsRes.rows[0].tags).toContain('nsfw');
      expect(itemsRes.rows[0].tags).toContain('community');
      expect(itemsRes.rows[0].lat).toBeCloseTo(47.6062, 3);

      expect(itemsRes.rows[1].url).toBe('https://www.reddit.com/r/seattle/comments/1zz99aa');
      expect(itemsRes.rows[1].tags).toContain('nsfw');
      expect(itemsRes.rows[1].tags).toContain('games-hobbies');

      // Verify pipeline_logs recorded stage = 'imap'
      const logRes = await pool.query<{ stage: string; items_in: number; items_out: number }>(
        `SELECT stage, items_in, items_out
         FROM pipeline_logs
         WHERE source_id = $1::int AND stage = $2::text`,
        [src.id, 'imap']
      );
      expect(logRes.rows.length).toBeGreaterThanOrEqual(1);
      expect(logRes.rows[0].items_in).toBe(2);
    } finally {
      await app.close();
      ollamaServer.closeAllConnections?.();
      await new Promise<void>((r) => ollamaServer.close(() => r()));
    }
  });
});
