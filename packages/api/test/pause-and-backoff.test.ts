import * as http from 'node:http';
import { describe, it, expect } from 'vitest';
import { buildApiApp } from '../src/app.js';
import { loadApiConfig } from '../src/config.js';
import { runStartupMigrations, type DbPoolLike } from '../src/db/pool.js';
import { assertValidParameterizedSql } from '../src/services/feed-sql.js';
import { OllamaPauseController } from '../src/services/ollama-pause.js';
import { OllamaService } from '../src/services/ollama.js';
import {
  computePollDelayMinutes,
  evaluateSourceFailureBackoff,
} from '../src/workers/source-backoff.js';
import { WorkerScheduler } from '../src/workers/scheduler.js';
import { createPgliteTestPool } from './helpers/pglite-db.js';

describe('Startup migrations, OllamaPauseController & 24h exponential source backoff', () => {
  it('runs idempotent startup migrations for system_settings and nullable sources.poll_interval_mins + first_failing_at', async () => {
    const pool = await createPgliteTestPool();
    try {
      await runStartupMigrations(pool);
      const settingsRes = await pool.query<{ value_json: number }>(
        `SELECT value_json FROM system_settings WHERE key = $1::text`,
        ['default_poll_interval_mins']
      );
      expect(settingsRes.rows[0]?.value_json).toBe(180);

      const colsRes = await pool.query<{ column_name: string; is_nullable: string }>(
        `SELECT column_name, is_nullable
         FROM information_schema.columns
         WHERE table_name = 'sources'
           AND column_name = ANY($1::text[])`,
        [['poll_interval_mins', 'first_failing_at']]
      );
      const byName = new Map(colsRes.rows.map((r) => [r.column_name, r.is_nullable]));
      expect(byName.get('poll_interval_mins')).toBe('YES');
      expect(byName.get('first_failing_at')).toBe('YES');
    } finally {
      await pool.end();
    }
  });

  it('holds outgoing Ollama /api/chat and /api/embed calls on an async latch without sending keep_alive: 0, persists state, and auto-resumes on manual resume or pause_until expiry', async () => {
    const ollamaRequests: Array<{ method: string; url: string; body: any }> = [];

    const ollamaServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      const parsed = raw ? JSON.parse(raw) : null;
      ollamaRequests.push({
        method: req.method || 'GET',
        url: req.url || '/',
        body: parsed,
      });

      if (req.url === '/api/ps') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [{ name: 'chat-model:latest', size_vram: 18_000_000_000, context_length: 65536 }],
          })
        );
        return;
      }

      if (req.url === '/api/embed') {
        const vec = [1, ...new Array(1023).fill(0)];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings: (parsed?.input ?? ['']).map(() => vec) }));
        return;
      }

      if (req.url === '/api/chat') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: {
              content: JSON.stringify({ verdict: 'pass', reason: 'Matches rule' }),
            },
          })
        );
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => ollamaServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (ollamaServer.address() as { port: number }).port;

    const settingsStore = new Map<string, unknown>();
    const pool: DbPoolLike = {
      async query(text: string, values?: unknown[]) {
        assertValidParameterizedSql(text, values ?? []);
        if (text.includes('INSERT INTO system_settings')) {
          const k = String(values?.[0]);
          const v = typeof values?.[1] === 'string' ? JSON.parse(values[1]) : values?.[1];
          settingsStore.set(k, v);
          return { rows: [], rowCount: 1 } as any;
        }
        if (text.includes('FROM system_settings') && text.includes('WHERE key = $1::text')) {
          const k = String(values?.[0]);
          if (settingsStore.has(k)) {
            return { rows: [{ value_json: settingsStore.get(k) }], rowCount: 1 } as any;
          }
          return { rows: [], rowCount: 0 } as any;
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
      OLLAMA_URL: `http://127.0.0.1:${port}`,
      OLLAMA_CHAT_MODEL: 'chat-model:latest',
      OLLAMA_EMBED_MODEL: 'embed-model:latest',
    });

    const pauseCtrl = new OllamaPauseController(pool);
    const ollama = new OllamaService(cfg, pauseCtrl);

    try {
      // 1. Pause indefinitely ("Until resumed")
      await pauseCtrl.setPause({ paused: true });
      expect(pauseCtrl.isPaused()).toBe(true);
      expect(pauseCtrl.getState()).toEqual({ paused: true, pause_until: null });

      // Verify zero requests were sent to Ollama (NEVER keep_alive: 0!)
      expect(ollamaRequests).toHaveLength(0);

      // Verify DB persistence works across reload
      const reloadedCtrl = new OllamaPauseController(pool);
      await reloadedCtrl.loadFromDb();
      expect(reloadedCtrl.getState()).toEqual({ paused: true, pause_until: null });

      // Read-only /api/ps still works while paused so /health reports resident VRAM models
      const ps = await ollama.getPs();
      expect(ps.models).toHaveLength(1);
      expect(ollamaRequests.filter((r) => r.url === '/api/ps')).toHaveLength(1);

      // 2. Outgoing /api/embed and /api/chat calls hold cleanly at the pause gate
      let embedDone = false;
      let chatDone = false;
      const embedPromise = ollama.embedBatch(['query: synth']).then((v) => {
        embedDone = true;
        return v;
      });
      const chatPromise = ollama
        .verifyCustomRule({ rulePrompt: 'Is it synth?', itemText: 'Modular synth meetup' })
        .then((r) => {
          chatDone = true;
          return r;
        });

      await new Promise((r) => setTimeout(r, 45));
      expect(embedDone).toBe(false);
      expect(chatDone).toBe(false);
      expect(ollamaRequests.filter((r) => r.url === '/api/embed' || r.url === '/api/chat')).toHaveLength(0);

      // 3. Resume -> held promises immediately drain and complete!
      await pauseCtrl.setPause({ paused: false });
      const [vecs, verdict] = await Promise.all([embedPromise, chatPromise]);
      expect(embedDone).toBe(true);
      expect(chatDone).toBe(true);
      expect(vecs).toHaveLength(1);
      expect(verdict.verdict).toBe('pass');

      // Verify NO request ever sent keep_alive: 0
      for (const req of ollamaRequests) {
        expect(req.body?.keep_alive).not.toBe(0);
        expect(req.body?.keep_alive).not.toBe('0');
      }

      // 4. Timed pause_until auto-expires and drains held work automatically
      await pauseCtrl.setPause({ paused: true, duration_mins: 0.001 }); // ~60ms
      expect(pauseCtrl.isPaused()).toBe(true);
      const timedEmbed = await ollama.embedBatch(['query: after timer']);
      expect(timedEmbed).toHaveLength(1);
      expect(pauseCtrl.isPaused()).toBe(false);

      // 5. Sub-millisecond CLOCK_MONOTONIC vs CLOCK_REALTIME phase boundary regression test:
      //    Even when setTimeout fires slightly before wall-clock Date.now() reaches pause_until,
      //    OllamaPauseController MUST re-arm and release waiters rather than stranding them.
      for (let i = 0; i < 30; i++) {
        const subCtrl = new OllamaPauseController();
        const d0 = Date.now();
        while (Date.now() === d0) {
          // align right after a wall-clock millisecond tick
        }
        await subCtrl.setPause({ paused: true, duration_mins: 0.0002 }); // 12ms
        const outcome = await Promise.race([
          subCtrl.waitUntilUnpaused().then(() => 'released' as const),
          new Promise<'deadlocked'>((r) => setTimeout(() => r('deadlocked'), 250)),
        ]);
        subCtrl.dispose();
        expect(outcome, `Deadlocked on iteration ${i}`).toBe('released');
      }
    } finally {
      pauseCtrl.dispose();
      ollamaServer.closeAllConnections?.();
      await new Promise<void>((r) => ollamaServer.close(() => r()));
    }
  });

  it('skips scheduled cron scrapes and scouts while Ollama is paused', async () => {
    let pollCalls = 0;
    let scoutCalls = 0;
    const pauseCtrl = new OllamaPauseController();
    await pauseCtrl.setPause({ paused: true });

    const fakePipeline = {
      ollamaPause: pauseCtrl,
      async pollAllDueSources() {
        pollCalls += 1;
        return 0;
      },
      async runAutonomousScout() {
        scoutCalls += 1;
        return 0;
      },
      async reconcileMinifluxAndSelfHeal() {},
      async runNightlyGc() {},
    } as any;

    const scheduler = new WorkerScheduler(fakePipeline);
    await scheduler.runScheduledPollTick();
    await scheduler.runScheduledScoutTick();
    expect(pollCalls).toBe(0);
    expect(scoutCalls).toBe(0);

    await pauseCtrl.setPause({ paused: false });
    await scheduler.runScheduledPollTick();
    await scheduler.runScheduledScoutTick();
    expect(pollCalls).toBe(1);
    expect(scoutCalls).toBe(1);
    pauseCtrl.dispose();
  });

  it('computes global-vs-override poll interval and 24h minimum failure span exponential backoff on 1-minute and 180-minute sources', () => {
    // 1. Follow Global Default (poll_interval_mins = null) vs explicit override
    expect(computePollDelayMinutes(null, 180, 0)).toBe(180);
    expect(computePollDelayMinutes(null, 30, 0)).toBe(30);
    expect(computePollDelayMinutes(1, 180, 0)).toBe(1);
    expect(computePollDelayMinutes(15, 180, 0)).toBe(15);

    // 2. 1-minute source exponential backoff: 2m, 4m, 8m, 16m, 32m, 64m (capped at power(2, 6) = 64m)
    const t0 = new Date('2026-12-25T00:00:00.000Z');
    let failures = 0;
    let firstFailingAt: string | null = null;

    const expectedDelays1m = [2, 4, 8, 16, 32, 64, 64, 64];
    let cursorMs = t0.getTime();

    for (let idx = 0; idx < expectedDelays1m.length; idx++) {
      const outcome = evaluateSourceFailureBackoff({
        pollIntervalMins: 1,
        globalDefaultMins: 180,
        prevConsecutiveFailures: failures,
        prevFirstFailingAt: firstFailingAt,
        now: new Date(cursorMs),
      });
      failures = outcome.consecutiveFailures;
      firstFailingAt = outcome.firstFailingAt;

      expect(outcome.consecutiveFailures).toBe(idx + 1);
      expect(outcome.firstFailingAt).toBe(t0.toISOString());
      expect(outcome.retryDelayMins).toBe(expectedDelays1m[idx]);
      // Even at 5, 6, 7, 8 consecutive failures, elapsed time is only ~3h (< 24h), so NEVER auto-pause!
      expect(outcome.shouldAutoPause).toBe(false);
      cursorMs += outcome.retryDelayMins * 60_000;
    }

    // At 23h 59m elapsed with 20 consecutive failures -> STILL not paused!
    const almost24h = evaluateSourceFailureBackoff({
      pollIntervalMins: 1,
      globalDefaultMins: 180,
      prevConsecutiveFailures: 20,
      prevFirstFailingAt: t0.toISOString(),
      now: new Date(t0.getTime() + (24 * 60 - 1) * 60_000),
    });
    expect(almost24h.shouldAutoPause).toBe(false);

    // At >= 24h elapsed AND consecutive_failures >= 6 -> auto-pauses!
    const at24h = evaluateSourceFailureBackoff({
      pollIntervalMins: 1,
      globalDefaultMins: 180,
      prevConsecutiveFailures: 21,
      prevFirstFailingAt: t0.toISOString(),
      now: new Date(t0.getTime() + 24 * 60 * 60_000),
    });
    expect(at24h.shouldAutoPause).toBe(true);

    // At >= 24h elapsed with only 4 failures (< 6) -> does NOT auto-pause until BOTH >= 6 failures AND >= 24h
    const lowCount24h = evaluateSourceFailureBackoff({
      pollIntervalMins: null, // uses global default 180 -> 180*2=360 cap
      globalDefaultMins: 180,
      prevConsecutiveFailures: 4,
      prevFirstFailingAt: t0.toISOString(),
      now: new Date(t0.getTime() + 25 * 60 * 60_000),
    });
    expect(lowCount24h.consecutiveFailures).toBe(5);
    expect(lowCount24h.retryDelayMins).toBe(360);
    expect(lowCount24h.shouldAutoPause).toBe(false);
  });

  it('exposes GET/PATCH /api/settings, POST /api/ollama/pause, GET /api/health ollama_pause, and nullable source poll_interval_mins', async () => {
    const settingsStore = new Map<string, any>([['default_poll_interval_mins', 180]]);
    let storedSourceInterval: number | null = null;

    const pool: DbPoolLike = {
      async query(text: string, values?: unknown[]) {
        assertValidParameterizedSql(text, values ?? []);
        if (text.includes('SELECT 1 AS ok')) {
          return { rows: [{ ok: 1 }], rowCount: 1 } as any;
        }
        if (text.includes('pending_null_embeddings')) {
          return {
            rows: [{ pending_null_embeddings: 0, pending_unenriched_stubs: 0 }],
            rowCount: 1,
          } as any;
        }
        if (text.includes('INSERT INTO system_settings')) {
          const k = String(values?.[0]);
          const v = typeof values?.[1] === 'string' ? JSON.parse(values[1]) : values?.[1];
          settingsStore.set(k, v);
          return { rows: [], rowCount: 1 } as any;
        }
        if (text.includes('FROM system_settings') && text.includes('WHERE key = $1::text')) {
          const k = String(values?.[0]);
          return settingsStore.has(k)
            ? ({ rows: [{ value_json: settingsStore.get(k) }], rowCount: 1 } as any)
            : ({ rows: [], rowCount: 0 } as any);
        }
        if (text.includes('INSERT INTO sources')) {
          storedSourceInterval = (values?.[8] as number | null) ?? null;
          return {
            rows: [
              {
                id: 77,
                name: values?.[0],
                url: values?.[1],
                source_type: values?.[2],
                miniflux_feed_id: values?.[3],
                status: 'active',
                is_verified_hub: false,
                auto_tags: values?.[4] ?? [],
                timezone_hint: values?.[5],
                region_hint: values?.[6],
                default_lat: null,
                default_lng: null,
                reject_reason: null,
                consecutive_failures: 0,
                first_failing_at: null,
                empty_polls: 0,
                poll_interval_mins: storedSourceInterval,
                last_polled_at: null,
                created_at: '2026-12-25T00:00:00.000Z',
              },
            ],
            rowCount: 1,
          } as any;
        }
        if (text.includes('SELECT id, source_type, miniflux_feed_id FROM sources')) {
          return {
            rows: [{ id: 77, source_type: 'scrape', miniflux_feed_id: null }],
            rowCount: 1,
          } as any;
        }
        if (text.includes('UPDATE sources SET')) {
          const hasPollIntervalPatch = Boolean(values?.[10]);
          if (hasPollIntervalPatch) {
            storedSourceInterval = (values?.[11] as number | null) ?? null;
          }
          return {
            rows: [
              {
                id: 77,
                name: 'Fast Calendar Page',
                url: 'https://fast.example.com/events',
                source_type: 'scrape',
                miniflux_feed_id: null,
                status: 'active',
                is_verified_hub: false,
                auto_tags: [],
                timezone_hint: 'America/Los_Angeles',
                region_hint: null,
                default_lat: null,
                default_lng: null,
                reject_reason: null,
                consecutive_failures: 0,
                first_failing_at: null,
                empty_polls: 0,
                poll_interval_mins: storedSourceInterval,
                last_polled_at: null,
                created_at: '2026-12-25T00:00:00.000Z',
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

    const cfg = loadApiConfig({
      PAINTEL_API_KEY: '[REDACTED]',
      MINIFLUX_WEBHOOK_SECRET: '[REDACTED]',
    });
    const app = await buildApiApp({ config: cfg, pool });
    const headers = { authorization: `Bearer ${cfg.apiKey}` };

    try {
      // 1. GET /api/settings returns default_poll_interval_mins = 180
      const getSettings = await app.inject({ method: 'GET', url: '/api/settings', headers });
      expect(getSettings.statusCode).toBe(200);
      expect(getSettings.json().default_poll_interval_mins).toBe(180);

      // 2. PATCH /api/settings updates default_poll_interval_mins = 30
      const patchSettings = await app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers,
        payload: { default_poll_interval_mins: 30 },
      });
      expect(patchSettings.statusCode).toBe(200);
      expect(patchSettings.json().default_poll_interval_mins).toBe(30);

      // 3. POST /api/ollama/pause pauses Ollama with duration_mins: 60 and reflects in GET /api/health
      const pauseRes = await app.inject({
        method: 'POST',
        url: '/api/ollama/pause',
        headers,
        payload: { paused: true, duration_mins: 60 },
      });
      expect(pauseRes.statusCode).toBe(200);
      expect(pauseRes.json().paused).toBe(true);
      expect(pauseRes.json().pause_until).toBeTruthy();

      const healthRes = await app.inject({ method: 'GET', url: '/api/health', headers });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.json().ollama_pause.paused).toBe(true);

      const resumeRes = await app.inject({
        method: 'POST',
        url: '/api/ollama/pause',
        headers,
        payload: { paused: false },
      });
      expect(resumeRes.statusCode).toBe(200);
      expect(resumeRes.json()).toEqual({ paused: false, pause_until: null });

      // 4. POST /api/sources without poll_interval_mins stores NULL ("Follow Global Default")
      const createDefaultSrc = await app.inject({
        method: 'POST',
        url: '/api/sources',
        headers,
        payload: {
          name: 'Fast Calendar Page',
          url: 'https://fast.example.com/events',
          source_type: 'scrape',
        },
      });
      expect(createDefaultSrc.statusCode).toBe(201);
      expect(createDefaultSrc.json().poll_interval_mins).toBeNull();

      // 5. PATCH /api/sources/:id allows setting 1-minute override and clearing back to null
      const set1m = await app.inject({
        method: 'PATCH',
        url: '/api/sources/77',
        headers,
        payload: { poll_interval_mins: 1 },
      });
      expect(set1m.statusCode).toBe(200);
      expect(set1m.json().poll_interval_mins).toBe(1);

      const clearToGlobal = await app.inject({
        method: 'PATCH',
        url: '/api/sources/77',
        headers,
        payload: { poll_interval_mins: null },
      });
      expect(clearToGlobal.statusCode).toBe(200);
      expect(clearToGlobal.json().poll_interval_mins).toBeNull();
    } finally {
      await app.close();
    }
  });
});
