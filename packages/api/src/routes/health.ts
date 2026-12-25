import '@fastify/swagger';
import { Type } from '@sinclair/typebox';
import { PipelineStageSchema } from '@paintel/shared';
import {
  HealthResponseSchema,
  HealthStageLogsResponseSchema,
  OllamaPauseStateSchema,
  PauseOllamaBodySchema,
} from '../schemas/openapi.js';
import { probeHttpService, type RouteContext } from './utils.js';

export function registerHealthRoutes(ctx: RouteContext): void {
  const { app, config, pool, repos, pipeline, getMigrationError } = ctx;

  app.get('/openapi.json', { schema: { hide: true } }, async (_req, reply) => {
    return reply.send(app.swagger());
  });

  app.get(
    '/api/health',
    {
      schema: {
        tags: ['system'],
        summary: 'System heartbeats, active Ollama co-residency, 24h stage funnel, and errors',
        response: { 200: HealthResponseSchema },
      },
    },
    async () => {
      const pgStart = Date.now();
      let pgOk = false;
      let pgDetail = 'ok';
      try {
        await pool.query('SELECT 1 AS ok');
        const migErr = getMigrationError();
        if (migErr) {
          pgOk = false;
          pgDetail = `Migration error: ${migErr}`;
        } else {
          pgOk = true;
        }
      } catch (err) {
        pgDetail = (err as Error).message;
      }
      const pgLatency = Date.now() - pgStart;

      let ollamaOk = false;
      let ollamaLatency: number | null = null;
      let ollamaDetail = 'ok';
      let ollamaModels: Array<{ name: string; size_vram?: number; context_length?: number }> = [];
      const olStart = Date.now();
      try {
        const ps = await pipeline.ollama.getPs();
        ollamaOk = true;
        ollamaLatency = Date.now() - olStart;
        ollamaModels = ps.models;
      } catch (err) {
        ollamaLatency = Date.now() - olStart;
        ollamaDetail = (err as Error).message;
      }

      const [minifluxHb, firecrawlHb, searxngHb, ntfyHb] = await Promise.all([
        probeHttpService(`${config.minifluxUrl}/healthcheck`),
        probeHttpService(config.firecrawlUrl),
        probeHttpService(config.searxngUrl),
        config.ntfyUrl
          ? probeHttpService(`${config.ntfyUrl}/v1/health`)
          : Promise.resolve({ ok: true, latency_ms: null, detail: 'Optional (unconfigured)' }),
      ]);

      let funnelRows: Array<{
        stage: string;
        runs: number;
        items_in: number;
        items_out: number;
        errors: number;
        avg_duration_ms: number | null;
      }> = [];
      let errorRows: Array<{
        id: number;
        created_at: string;
        stage: string;
        source_id: number | null;
        message: string;
      }> = [];
      let pendingNullEmbeddings = 0;
      let pendingStubs = 0;

      if (pgOk) {
        try {
          const metrics = await repos.logs.getHealthMetrics24h();
          funnelRows = metrics.funnelRows;
          errorRows = metrics.recentErrors;
          pendingNullEmbeddings = metrics.pendingNullEmbeddings;
          pendingStubs = metrics.pendingStubs;
        } catch (err) {
          pgOk = false;
          pgDetail = `Schema query error: ${(err as Error).message}`;
        }
      }

      return {
        status: pgOk && ollamaOk ? ('ok' as const) : ('degraded' as const),
        version: '0.1.8',
        timestamp: new Date().toISOString(),
        ollama_pause: pipeline.ollamaPause.getState(),
        services: {
          postgres: { ok: pgOk, latency_ms: pgLatency, detail: pgDetail },
          ollama: { ok: ollamaOk, latency_ms: ollamaLatency, detail: ollamaDetail },
          miniflux: minifluxHb,
          firecrawl: firecrawlHb,
          searxng: searxngHb,
          ntfy: ntfyHb,
        },
        ollama_ps: ollamaModels,
        queues: {
          active_jobs: pipeline.getActiveJobsCount(),
          pending_null_embeddings: pendingNullEmbeddings,
          pending_unenriched_stubs: pendingStubs,
        },
        funnel_24h: funnelRows,
        recent_errors: errorRows,
      };
    }
  );

  app.post(
    '/api/ollama/pause',
    {
      schema: {
        tags: ['system', 'health'],
        summary:
          'Pause or resume outgoing paintel-api Ollama requests on an async latch without unloading VRAM models',
        body: PauseOllamaBodySchema,
        response: { 200: OllamaPauseStateSchema },
      },
    },
    async (req) => {
      return pipeline.ollamaPause.setPause({
        paused: req.body.paused,
        duration_mins: req.body.duration_mins ?? null,
      });
    }
  );

  app.get(
    '/api/health/logs',
    {
      schema: {
        tags: ['health'],
        summary: 'Recent pipeline_logs entries with optional stage filter and joined source URL',
        querystring: Type.Object({
          stage: Type.Optional(PipelineStageSchema),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 25 })),
        }),
        response: { 200: HealthStageLogsResponseSchema },
      },
    },
    async (req) => {
      const stage = req.query.stage ?? null;
      const limit = req.query.limit ?? 25;
      const logs = await repos.logs.listLogs({ stage, limit });
      return { stage, logs };
    }
  );
}
