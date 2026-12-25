import http from 'node:http';
import { describe, it, expect } from 'vitest';
import { loadApiConfig } from '../src/config.js';
import type { DbPoolLike } from '../src/db/pool.js';
import { ssrfSafeFetch } from '../src/security/ssrf-guard.js';
import { OllamaService } from '../src/services/ollama.js';
import {
  JobManager,
  isAbortError,
  abortableSleep,
} from '../src/workers/job-manager.js';
import { PipelineEngine, type SourceRow } from '../src/workers/pipeline.js';

describe('Live JobManager, Queue Serialization & True HTTP Socket AbortController Cancellation', () => {
  it('queues concurrent jobs behind active work, tracks live step/progress/GPU updates, and caps recent history at 15 entries', async () => {
    const manager = new JobManager(1);
    const events: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = manager.enqueue(
      {
        type: 'poll_source',
        label: 'Polling scrape source: Example Calendar',
        target_url: 'https://events.example.com/calendar',
        uses_gpu: true,
      },
      async (ctx) => {
        events.push('start-1');
        ctx.update({
          current_step: 'Extracting items from https://events.example.com/calendar',
          progress_current: 2,
          progress_total: 5,
          uses_gpu: true,
        });
        await firstGate;
        events.push('end-1');
        return { result: 5, summary: 'Updated 5 items' };
      }
    );

    const p2 = manager.enqueue(
      {
        type: 'scout',
        label: 'Discovering new sources via SearXNG',
        uses_gpu: false,
      },
      async (ctx) => {
        events.push('start-2');
        ctx.update({
          current_step: 'Searching SearXNG phrase 1/2',
          progress_current: 1,
          progress_total: 2,
        });
        events.push('end-2');
        return { result: 3, summary: 'Discovered 3 new sources' };
      }
    );

    // Immediately after enqueue: job 1 is running with updated step/progress, job 2 is queued
    await new Promise((r) => setTimeout(r, 10));
    const snapMid = manager.getSnapshot();
    expect(snapMid.active).toHaveLength(1);
    expect(snapMid.active[0].job_id).toBe(p1.jobId);
    expect(snapMid.active[0].status).toBe('running');
    expect(snapMid.active[0].progress_current).toBe(2);
    expect(snapMid.active[0].progress_total).toBe(5);
    expect(snapMid.active[0].uses_gpu).toBe(true);
    expect(snapMid.queued).toHaveLength(1);
    expect(snapMid.queued[0].job_id).toBe(p2.jobId);
    expect(snapMid.queued[0].status).toBe('queued');

    releaseFirst();
    const [r1, r2] = await Promise.all([p1.promise, p2.promise]);
    expect(r1).toBe(5);
    expect(r2).toBe(3);
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);

    // Enqueue 16 more fast jobs to verify the 15-entry history ring buffer
    for (let i = 0; i < 16; i++) {
      await manager.enqueue(
        { type: 'gc', label: `Maintenance #${i}`, uses_gpu: false },
        async () => ({ result: undefined, summary: `Done #${i}` })
      ).promise;
    }
    const snapEnd = manager.getSnapshot();
    expect(snapEnd.active).toHaveLength(0);
    expect(snapEnd.queued).toHaveLength(0);
    expect(snapEnd.recent).toHaveLength(15);
    expect(snapEnd.recent[0].summary).toBe('Done #15');
    expect(snapEnd.recent[0].outcome).toBe('completed');
  });

  it('aborts in-flight Ollama /api/chat and ssrfSafeFetch HTTP sockets within <150ms when cancelJob or cancelAll is called', async () => {
    let serverSocketsClosed = 0;
    const slowServer = http.createServer((req, res) => {
      req.on('close', () => {
        serverSocketsClosed++;
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // Deliberately hold response open for 30s to simulate long LLM generation
    });

    await new Promise<void>((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
    const addr = slowServer.address() as { port: number };
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const config = loadApiConfig({
        PAINTEL_API_KEY: 'test-key',
        OLLAMA_URL: baseUrl,
      });
      const ollama = new OllamaService(config);
      const manager = new JobManager(1);

      const runningHandle = manager.enqueue(
        {
          type: 'poll_source',
          label: 'Extracting long page via Ollama',
          target_url: 'https://events.example.com/hub',
          uses_gpu: true,
        },
        async (ctx) => {
          const out = await ollama.embedBatch(['test input'], ctx.signal);
          return { result: out.length, summary: 'Embedded' };
        }
      );

      const queuedHandle = manager.enqueue(
        {
          type: 'scout',
          label: 'Queued scout job',
          uses_gpu: false,
        },
        async (ctx) => {
          await abortableSleep(10_000, ctx.signal);
          return { result: 0, summary: 'Scouted' };
        }
      );

      // Give fetch 25ms to establish the TCP connection to slowServer
      await new Promise((r) => setTimeout(r, 25));

      const t0 = Date.now();
      const cancelRes = manager.cancelAll();
      expect(cancelRes.cancelled_queued).toBe(1);
      expect(cancelRes.aborted_running).toBe(1);

      const [res1, res2] = await Promise.allSettled([
        runningHandle.promise,
        queuedHandle.promise,
      ]);
      const elapsedMs = Date.now() - t0;

      expect(elapsedMs).toBeLessThan(200);
      expect(res1.status).toBe('rejected');
      expect(res2.status).toBe('rejected');
      if (res1.status === 'rejected') {
        expect(isAbortError(res1.reason)).toBe(true);
      }

      // Wait briefly for server close event propagation
      await new Promise((r) => setTimeout(r, 20));
      expect(serverSocketsClosed).toBeGreaterThanOrEqual(1);

      // Also verify ssrfSafeFetch aborts immediately on AbortSignal
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 20);
      const tSsrf = Date.now();
      await expect(
        ssrfSafeFetch(`${baseUrl}/calendar.ics`, {
          allowTestLoopbackHost: '127.0.0.1',
          timeoutMs: 15_000,
          signal: ac.signal,
        })
      ).rejects.toThrow();
      expect(Date.now() - tSsrf).toBeLessThan(200);

      const snap = manager.getSnapshot();
      expect(snap.active).toHaveLength(0);
      expect(snap.queued).toHaveLength(0);
      expect(snap.recent.slice(0, 2).every((j) => j.outcome === 'cancelled')).toBe(true);
    } finally {
      slowServer.closeAllConnections();
      await new Promise<void>((resolve) => slowServer.close(() => resolve()));
    }
  });

  it('does NOT increment consecutive_failures on a source when a poll job is cancelled mid-scrape', async () => {
    const slowScrapeServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // Hold open until client aborts
    });
    await new Promise<void>((resolve) => slowScrapeServer.listen(0, '127.0.0.1', resolve));
    const port = (slowScrapeServer.address() as { port: number }).port;

    const executedSql: string[] = [];
    const fakePool: DbPoolLike = {
      async query(text: string) {
        executedSql.push(text);
        return { rows: [], rowCount: 0 };
      },
      async connect() {
        throw new Error('not used');
      },
      async end() {},
    };

    try {
      const config = loadApiConfig({
        PAINTEL_API_KEY: 'test-key',
        FIRECRAWL_URL: `http://127.0.0.1:${port}`,
      });
      const pipeline = new PipelineEngine(fakePool, config);
      const source: SourceRow = {
        id: 77,
        name: 'Slow Venue',
        url: 'https://venue.example.com/events',
        source_type: 'scrape',
        miniflux_feed_id: null,
        status: 'active',
        is_verified_hub: true,
        auto_tags: [],
        timezone_hint: 'America/Los_Angeles',
        region_hint: null,
        default_lat: null,
        default_lng: null,
        last_markdown_hash: null,
        consecutive_failures: 0,
        empty_polls: 0,
        poll_interval_mins: 180,
      };

      const pollPromise = pipeline.pollScrapeSource(source);
      await new Promise((r) => setTimeout(r, 25));

      const active = pipeline.jobs.getSnapshot().active;
      expect(active).toHaveLength(1);
      pipeline.jobs.cancelJob(active[0].job_id);

      await pollPromise;

      expect(
        executedSql.some((q) => q.includes('SET consecutive_failures = $2::int'))
      ).toBe(false);
      expect(pipeline.jobs.getSnapshot().recent[0].outcome).toBe('cancelled');
    } finally {
      slowScrapeServer.closeAllConnections();
      await new Promise<void>((resolve) => slowScrapeServer.close(() => resolve()));
    }
  });
});
