import { createHash, randomInt } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import {
  TypeBoxTypeProvider,
} from '@fastify/type-provider-typebox';
import { Type } from '@sinclair/typebox';
import {
  ENTITY_TYPES,
  FeedStreamFilterSchema,
  PipelineStageSchema,
  applyCanopyVote,
  canonicalizeUrl,
  expandEventOccurrences,
  formatFeedSeedEmbedInput,
  formatTagEmbedInput,
  normalizeIanaTimezone,
  parsePgHalfvecLiteral,
  replayCanopyPrototypes,
  slugifyTitle,
  toPgHalfvecLiteral,
  type CustomRule,
  type ReactionType,
  type TastePrototype,
} from '@paintel/shared';
import type { ApiConfig } from './config.js';
import {
  createDbPool,
  writeSystemSettingJson,
  type DbPoolLike,
} from './db/pool.js';
import {
  BookmarkItemSchema,
  CalendarResponseSchema,
  CancelAllJobsResponseSchema,
  CancelJobResponseSchema,
  CreateSourceBodySchema,
  CreateTagBodySchema,
  DismissBatchBodySchema,
  DismissBatchResponseSchema,
  ErrorResponseSchema,
  FeedItemsResponseSchema,
  FeedSchema,
  FilterFunnelResponseSchema,
  HealthResponseSchema,
  HealthStageLogsResponseSchema,
  ImportOpmlResponseSchema,
  JobAckSchema,
  JobsListResponseSchema,
  MapResponseSchema,
  OllamaPauseStateSchema,
  PatchBookmarkBodySchema,
  PatchSourceBodySchema,
  PatchSystemSettingsBodySchema,
  PauseOllamaBodySchema,
  ReactBodySchema,
  ReactResponseSchema,
  SourceSchema,
  SystemSettingsSchema,
  TagSchema,
  UpsertBookmarkBodySchema,
  UpsertFeedBodySchema,
} from './schemas/openapi.js';
import { verifyBearerToken, verifyMinifluxHmac } from './security/auth.js';
import type { MinifluxEntry } from './services/external-clients.js';
import {
  compileCalendarEventsSql,
  compileFeedFilterCountsSql,
  compileFeedStreamSql,
  compileFilterFunnelSql,
  type FeedRowForQuery,
  type SqlPrototypeParam,
} from './services/feed-sql.js';
import { normalizeAddressKey, normalizeCoordinates } from './services/geocoder/index.js';
import { generateIcsForEvent } from './workers/pipeline-helpers.js';
import { PipelineEngine } from './workers/pipeline.js';
import { WorkerScheduler } from './workers/scheduler.js';

declare module 'fastify' {
  interface FastifyInstance {
    pipeline: PipelineEngine;
    scheduler: WorkerScheduler;
  }
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export interface BuildApiAppOptions {
  config: ApiConfig;
  pool?: DbPoolLike;
}

const DEFAULT_FEED_RADIUS_MILES = 20;

function safeStr(val: unknown): string {
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number' && Number.isFinite(val)) return String(val).trim();
  return '';
}

function safeStrArray(arr: readonly unknown[] | null | undefined): string[] {
  if (!Array.isArray(arr)) return [];
  return arr.map((v) => safeStr(v)).filter(Boolean);
}

function normalizeCustomRules(
  rawRules: ReadonlyArray<{ rule_hash?: string; prompt: unknown; mode?: 'strict' | 'permissive' }> | undefined
): CustomRule[] {
  if (!Array.isArray(rawRules)) return [];
  const seen = new Set<string>();
  const out: CustomRule[] = [];
  for (const r of rawRules) {
    const prompt = safeStr(r?.prompt);
    if (!prompt) continue;
    const rule_hash = createHash('sha256').update(prompt).digest('hex').slice(0, 16);
    if (seen.has(rule_hash)) continue;
    seen.add(rule_hash);
    out.push({
      rule_hash,
      prompt,
      mode: r?.mode === 'permissive' ? 'permissive' : 'strict',
    });
  }
  return out;
}

async function probeHttpService(
  url: string,
  headers?: Record<string, string>
): Promise<{ ok: boolean; latency_ms: number | null; detail?: string }> {
  if (!url) return { ok: false, latency_ms: null, detail: 'Not configured' };
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(3_500),
    });
    return {
      ok: res.status < 500,
      latency_ms: Date.now() - t0,
      detail: `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      latency_ms: Date.now() - t0,
      detail: (err as Error).message,
    };
  }
}

async function loadFeedAndPrototypesBySlug(
  pool: DbPoolLike,
  slug: string
): Promise<{
  feed: FeedRowForQuery & {
    center_name: string | null;
    center_lat: number | null;
    center_lng: number | null;
  };
  posProtos: SqlPrototypeParam[];
  negProtos: SqlPrototypeParam[];
} | null> {
  const res = await pool.query<Record<string, any>>(
    `SELECT
       id, slug, name, allowed_types, require_all_tags, require_any_tags, exclude_tags,
       require_any_keywords, require_all_keywords, exclude_keywords,
       center_name,
       CASE WHEN center_coords IS NOT NULL THEN ST_AsText(center_coords::geometry) ELSE NULL END AS center_wkt,
       CASE WHEN center_coords IS NOT NULL THEN ST_Y(center_coords::geometry) ELSE NULL END AS center_lat,
       CASE WHEN center_coords IS NOT NULL THEN ST_X(center_coords::geometry) ELSE NULL END AS center_lng,
       radius_miles, include_remote, max_price, allow_unpriced, only_free, max_age_days,
       seed_embedding::text AS seed_embedding_literal,
       custom_rules, push_notify, push_min_prob
     FROM feeds
     WHERE slug = $1::text`,
    [slug]
  );
  if (res.rows.length === 0) return null;
  const r = res.rows[0];

  const protoRes = await pool.query<{
    polarity: number;
    strength: number;
    proto_text: string;
  }>(
    `(SELECT polarity, strength, prototype::text AS proto_text
      FROM feed_taste_prototypes
      WHERE feed_id = $1::int AND polarity = 1
      ORDER BY strength DESC LIMIT 16)
     UNION ALL
     (SELECT polarity, strength, prototype::text AS proto_text
      FROM feed_taste_prototypes
      WHERE feed_id = $1::int AND polarity = -1
      ORDER BY strength DESC LIMIT 16)`,
    [r.id]
  );

  const posProtos: SqlPrototypeParam[] = [];
  const negProtos: SqlPrototypeParam[] = [];
  for (const p of protoRes.rows) {
    if (Number(p.polarity) === 1) {
      posProtos.push({ strength: Number(p.strength), prototypeLiteral: p.proto_text });
    } else {
      negProtos.push({ strength: Number(p.strength), prototypeLiteral: p.proto_text });
    }
  }

  const validCenter = normalizeCoordinates(r.center_lat, r.center_lng);

  return {
    feed: {
      id: Number(r.id),
      slug: r.slug,
      name: r.name,
      allowed_types: r.allowed_types ?? [...ENTITY_TYPES],
      require_all_tags: r.require_all_tags ?? [],
      require_any_tags: r.require_any_tags ?? [],
      exclude_tags: r.exclude_tags ?? [],
      require_any_keywords: r.require_any_keywords ?? [],
      require_all_keywords: r.require_all_keywords ?? [],
      exclude_keywords: r.exclude_keywords ?? [],
      center_name: r.center_name ?? null,
      center_wkt: validCenter ? `POINT(${validCenter.lng} ${validCenter.lat})` : null,
      center_lat: validCenter ? validCenter.lat : null,
      center_lng: validCenter ? validCenter.lng : null,
      radius_miles: r.radius_miles !== null && r.radius_miles !== undefined ? Number(r.radius_miles) : null,
      include_remote: Boolean(r.include_remote),
      max_price: r.max_price !== null && r.max_price !== undefined ? Number(r.max_price) : null,
      allow_unpriced: Boolean(r.allow_unpriced),
      only_free: Boolean(r.only_free),
      max_age_days: r.max_age_days !== null && r.max_age_days !== undefined ? Number(r.max_age_days) : null,
      seed_embedding_literal: r.seed_embedding_literal ?? null,
      custom_rules: Array.isArray(r.custom_rules) ? r.custom_rules : [],
      push_notify: Boolean(r.push_notify),
      push_min_prob: Number(r.push_min_prob ?? 0.7),
    },
    posProtos,
    negProtos,
  };
}

export async function buildApiApp(options: BuildApiAppOptions): Promise<FastifyInstance> {
  const { config } = options;
  const ownsPool = !options.pool;
  const pool = options.pool ?? createDbPool(config.databaseUrl);
  const pipeline = new PipelineEngine(pool, config);
  await pipeline.ollamaPause.loadFromDb().catch(() => {});
  const scheduler = new WorkerScheduler(pipeline);

  const app = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
    bodyLimit: 10 * 1024 * 1024,
  }).withTypeProvider<TypeBoxTypeProvider>();

  app.decorate('pipeline', pipeline);
  app.decorate('scheduler', scheduler);

  // Preserve exact raw Buffer body on application/json requests for Miniflux HMAC verification
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (req: FastifyRequest, body: Buffer, done) => {
      req.rawBody = body;
      if (body.length === 0) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(body.toString('utf8')));
      } catch (err) {
        done(err as Error, undefined);
      }
    }
  );

  app.addContentTypeParser(
    ['application/xml', 'text/xml', 'text/x-opml'],
    { parseAs: 'string' },
    (_req: FastifyRequest, body: string, done) => {
      done(null, body);
    }
  );

  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'paintel-api',
        description: 'Personal World-Model & Standing-Query Engine REST API',
        version: '0.1.5',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
          },
        },
      },
      security: [{ bearerAuth: [] }],
    },
  });

  // Bearer PAINTEL_API_KEY guard on /api/* (exempting /api/webhooks/miniflux HMAC & /api/health probe)
  app.addHook('onRequest', async (req, reply) => {
    const pathname = req.url.split('?')[0];
    if (
      pathname === '/openapi.json' ||
      pathname === '/api/webhooks/miniflux' ||
      pathname === '/api/health'
    ) {
      return;
    }
    if (!pathname.startsWith('/api/')) {
      return;
    }
    if (!verifyBearerToken(req.headers.authorization, config.apiKey)) {
      return reply.code(401).send({
        error: 'Unauthorized',
        message: 'Valid Bearer PAINTEL_API_KEY is required',
      });
    }
  });

  app.addHook('onClose', async () => {
    scheduler.stop();
    pipeline.ollamaPause.dispose();
    if (ownsPool) {
      await pool.end();
    }
  });

  // ---------------------------------------------------------------------------
  // 1. OpenAPI 3.1 Schema & System Health
  // ---------------------------------------------------------------------------
  app.get(
    '/openapi.json',
    { schema: { hide: true } },
    async (_req, reply) => {
      return reply.send(app.swagger());
    }
  );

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
        pgOk = true;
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

      let funnelRows: Array<any> = [];
      let errorRows: Array<any> = [];
      let pendingNullEmbeddings = 0;
      let pendingStubs = 0;

      if (pgOk) {
        const [fRes, eRes, qRes] = await Promise.all([
          pool.query(
            `SELECT
               stage,
               COUNT(*)::int AS runs,
               COALESCE(SUM(items_in), 0)::int AS items_in,
               COALESCE(SUM(items_out), 0)::int AS items_out,
               COUNT(*) FILTER (WHERE level = 'error')::int AS errors,
               ROUND(AVG(duration_ms))::int AS avg_duration_ms
             FROM pipeline_logs
             WHERE created_at >= NOW() - INTERVAL '24 hours'
             GROUP BY stage
             ORDER BY stage ASC`
          ),
          pool.query(
            `SELECT id, created_at, stage, source_id, message
             FROM pipeline_logs
             WHERE level = 'error'
             ORDER BY created_at DESC
             LIMIT 20`
          ),
          pool.query(
            `SELECT
               (SELECT COUNT(*)::int FROM items WHERE embedding IS NULL AND (expires_at IS NULL OR expires_at > NOW())) AS pending_null_embeddings,
               (SELECT COUNT(*)::int FROM items WHERE is_leaf_enriched = FALSE AND (expires_at IS NULL OR expires_at > NOW())) AS pending_unenriched_stubs`
          ),
        ]);
        funnelRows = fRes.rows;
        errorRows = eRes.rows;
        pendingNullEmbeddings = Number(qRes.rows[0]?.pending_null_embeddings ?? 0);
        pendingStubs = Number(qRes.rows[0]?.pending_unenriched_stubs ?? 0);
      }

      return {
        status: pgOk && ollamaOk ? ('ok' as const) : ('degraded' as const),
        version: '0.1.5',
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
        funnel_24h: funnelRows.map((r) => ({
          stage: String(r.stage),
          runs: Number(r.runs ?? 0),
          items_in: Number(r.items_in ?? 0),
          items_out: Number(r.items_out ?? 0),
          errors: Number(r.errors ?? 0),
          avg_duration_ms: r.avg_duration_ms !== null ? Number(r.avg_duration_ms) : null,
        })),
        recent_errors: errorRows.map((r) => ({
          id: Number(r.id),
          created_at: new Date(r.created_at).toISOString(),
          stage: String(r.stage),
          source_id: r.source_id !== null ? Number(r.source_id) : null,
          message: String(r.message),
        })),
      };
    }
  );

  app.post(
    '/api/ollama/pause',
    {
      schema: {
        tags: ['system', 'health'],
        summary: 'Pause or resume outgoing paintel-api Ollama requests on an async latch without unloading VRAM models',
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
    '/api/settings',
    {
      schema: {
        tags: ['system'],
        summary: 'Read global paintel system settings (default_poll_interval_mins)',
        response: { 200: SystemSettingsSchema },
      },
    },
    async () => {
      const defaultPoll = await pipeline.getGlobalDefaultPollIntervalMins();
      return {
        default_poll_interval_mins: defaultPoll,
      };
    }
  );

  app.patch(
    '/api/settings',
    {
      schema: {
        tags: ['system'],
        summary: 'Update global paintel system settings (default_poll_interval_mins)',
        body: PatchSystemSettingsBodySchema,
        response: { 200: SystemSettingsSchema },
      },
    },
    async (req) => {
      if (req.body.default_poll_interval_mins !== undefined) {
        await writeSystemSettingJson(
          pool,
          'default_poll_interval_mins',
          req.body.default_poll_interval_mins
        );
      }
      const defaultPoll = await pipeline.getGlobalDefaultPollIntervalMins();
      return {
        default_poll_interval_mins: defaultPoll,
      };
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
      const res = await pool.query<Record<string, any>>(
        `SELECT
           pl.id,
           pl.created_at,
           pl.stage,
           pl.level,
           pl.source_id,
           s.name AS source_name,
           s.url AS source_url,
           pl.items_in,
           pl.items_out,
           pl.duration_ms,
           pl.message
         FROM pipeline_logs pl
         LEFT JOIN sources s ON s.id = pl.source_id
         WHERE ($1::text IS NULL OR pl.stage = $1::text)
         ORDER BY pl.created_at DESC, pl.id DESC
         LIMIT $2::int`,
        [stage, limit]
      );

      return {
        stage,
        logs: res.rows.map((r) => ({
          id: Number(r.id),
          created_at: new Date(r.created_at).toISOString(),
          stage: String(r.stage),
          level: String(r.level),
          source_id: r.source_id !== null && r.source_id !== undefined ? Number(r.source_id) : null,
          source_name: r.source_name ?? null,
          source_url: r.source_url ?? null,
          items_in: Number(r.items_in ?? 0),
          items_out: Number(r.items_out ?? 0),
          duration_ms: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
          message: String(r.message ?? ''),
        })),
      };
    }
  );

  // ---------------------------------------------------------------------------
  // 2. Standing-Query Feeds CRUD
  // ---------------------------------------------------------------------------
  const mapFeedRow = (r: Record<string, any>) => {
    const validCenter = normalizeCoordinates(r.center_lat, r.center_lng);
    return {
      id: Number(r.id),
      slug: String(r.slug),
      name: String(r.name),
      allowed_types: r.allowed_types ?? [...ENTITY_TYPES],
      require_all_tags: r.require_all_tags ?? [],
      require_any_tags: r.require_any_tags ?? [],
      exclude_tags: r.exclude_tags ?? [],
      require_any_keywords: r.require_any_keywords ?? [],
      require_all_keywords: r.require_all_keywords ?? [],
      exclude_keywords: r.exclude_keywords ?? [],
      center_name: r.center_name ?? null,
      center_lat: validCenter ? validCenter.lat : null,
      center_lng: validCenter ? validCenter.lng : null,
      radius_miles: r.radius_miles !== null && r.radius_miles !== undefined ? Number(r.radius_miles) : null,
      include_remote: Boolean(r.include_remote),
      max_price: r.max_price !== null && r.max_price !== undefined ? Number(r.max_price) : null,
      allow_unpriced: Boolean(r.allow_unpriced),
      only_free: Boolean(r.only_free),
      max_age_days: r.max_age_days !== null && r.max_age_days !== undefined ? Number(r.max_age_days) : null,
      seed_topics: r.seed_topics ?? [],
      has_seed_embedding: Boolean(r.has_seed_embedding),
      custom_rules: Array.isArray(r.custom_rules) ? r.custom_rules : [],
      auto_scout: Boolean(r.auto_scout),
      push_notify: Boolean(r.push_notify),
      push_min_prob: Number(r.push_min_prob ?? 0.7),
      is_active: Boolean(r.is_active),
      positive_prototypes_count: Number(r.positive_prototypes_count ?? 0),
      negative_prototypes_count: Number(r.negative_prototypes_count ?? 0),
      created_at: new Date(r.created_at).toISOString(),
    };
  };

  app.get(
    '/api/feeds',
    {
      schema: {
        tags: ['feeds'],
        summary: 'List all standing-query feeds',
        response: { 200: Type.Array(FeedSchema) },
      },
    },
    async () => {
      const res = await pool.query(
        `SELECT
           f.*,
           (f.seed_embedding IS NOT NULL) AS has_seed_embedding,
           CASE WHEN f.center_coords IS NOT NULL THEN ST_Y(f.center_coords::geometry) ELSE NULL END AS center_lat,
           CASE WHEN f.center_coords IS NOT NULL THEN ST_X(f.center_coords::geometry) ELSE NULL END AS center_lng,
           (SELECT COUNT(*)::int FROM feed_taste_prototypes p WHERE p.feed_id = f.id AND p.polarity = 1) AS positive_prototypes_count,
           (SELECT COUNT(*)::int FROM feed_taste_prototypes n WHERE n.feed_id = f.id AND n.polarity = -1) AS negative_prototypes_count
         FROM feeds f
         ORDER BY f.name ASC`
      );
      return res.rows.map(mapFeedRow);
    }
  );

  app.post(
    '/api/feeds',
    {
      schema: {
        tags: ['feeds'],
        summary: 'Create a standing-query feed (embeds seed_topics & enqueues custom_rules)',
        body: UpsertFeedBodySchema,
        response: { 201: FeedSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const b = req.body;
      const feedName = safeStr(b.name);
      const slug = safeStr(b.slug) || slugifyTitle(feedName);
      const seedTopics = safeStrArray(b.seed_topics);
      const customRules = normalizeCustomRules(b.custom_rules);
      const centerName = safeStr(b.center_name) || null;

      let seedEmbedLit: string | null = null;
      if (seedTopics.length > 0) {
        try {
          const [vec] = await pipeline.ollama.embedBatch([formatFeedSeedEmbedInput(seedTopics)]);
          seedEmbedLit = toPgHalfvecLiteral(vec);
        } catch {
          // hourly self-healer will backfill if Ollama is temporarily offline
        }
      }

      let resolvedCenter = normalizeCoordinates(b.center_lat, b.center_lng);
      if (centerName && resolvedCenter === null) {
        try {
          const geo = await pipeline.geocoder.geocode({
            locationAddress: centerName,
            locationName: centerName,
          });
          resolvedCenter = normalizeCoordinates(geo.lat, geo.lng);
        } catch (err) {
          req.log.warn({ err, centerName }, 'Geocoding center_name failed; saving feed without coordinates');
        }
      }
      const centerWkt = resolvedCenter
        ? `POINT(${resolvedCenter.lng} ${resolvedCenter.lat})`
        : null;
      const effectiveRadius =
        b.radius_miles !== null && b.radius_miles !== undefined
          ? b.radius_miles
          : centerName !== null || centerWkt !== null
            ? DEFAULT_FEED_RADIUS_MILES
            : null;

      const res = await pool.query(
        `INSERT INTO feeds (
           slug, name, allowed_types, require_all_tags, require_any_tags, exclude_tags,
           require_any_keywords, require_all_keywords, exclude_keywords,
           center_name, center_coords, radius_miles, include_remote,
           max_price, allow_unpriced, only_free, max_age_days,
           seed_topics, seed_embedding, custom_rules, auto_scout,
           push_notify, push_min_prob, is_active
         ) VALUES (
           $1::text, $2::text, $3::text[], $4::text[], $5::text[], $6::text[],
           $7::text[], $8::text[], $9::text[],
           $10::text, CASE WHEN $11::text IS NOT NULL THEN ST_GeogFromText($11::text)::geography ELSE NULL::geography END, $12::numeric, $13::boolean,
           $14::numeric, $15::boolean, $16::boolean, $17::int,
           $18::text[], $19::halfvec(1024), $20::jsonb, $21::boolean,
           $22::boolean, $23::numeric, $24::boolean
         )
         RETURNING *,
           (seed_embedding IS NOT NULL) AS has_seed_embedding,
           CASE WHEN center_coords IS NOT NULL THEN ST_Y(center_coords::geometry) ELSE NULL END AS center_lat,
           CASE WHEN center_coords IS NOT NULL THEN ST_X(center_coords::geometry) ELSE NULL END AS center_lng`,
        [
          slug,
          feedName,
          b.allowed_types ?? [...ENTITY_TYPES],
          safeStrArray(b.require_all_tags),
          safeStrArray(b.require_any_tags),
          b.exclude_tags !== undefined ? safeStrArray(b.exclude_tags) : ['nsfw'],
          safeStrArray(b.require_any_keywords),
          safeStrArray(b.require_all_keywords),
          safeStrArray(b.exclude_keywords),
          centerName,
          centerWkt,
          effectiveRadius,
          b.include_remote ?? true,
          b.max_price ?? null,
          b.allow_unpriced ?? true,
          b.only_free ?? false,
          b.max_age_days === undefined ? 21 : b.max_age_days,
          seedTopics,
          seedEmbedLit,
          JSON.stringify(customRules),
          b.auto_scout ?? true,
          b.push_notify ?? false,
          b.push_min_prob ?? 0.7,
          b.is_active ?? true,
        ]
      );

      const created = res.rows[0];
      if (customRules.length > 0 || b.push_notify) {
        void pipeline.syncFeedRules(Number(created.id));
      }

      return reply.code(201).send(mapFeedRow(created));
    }
  );

  app.put(
    '/api/feeds/:slug',
    {
      schema: {
        tags: ['feeds'],
        summary: 'Update a standing-query feed',
        params: Type.Object({ slug: Type.String() }),
        body: UpsertFeedBodySchema,
        response: { 200: FeedSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { slug } = req.params;
      const b = req.body;
      const feedName = safeStr(b.name);
      const seedTopics = safeStrArray(b.seed_topics);
      const customRules = normalizeCustomRules(b.custom_rules);
      const centerName = safeStr(b.center_name) || null;

      let seedEmbedLit: string | null = null;
      if (seedTopics.length > 0) {
        try {
          const [vec] = await pipeline.ollama.embedBatch([formatFeedSeedEmbedInput(seedTopics)]);
          seedEmbedLit = toPgHalfvecLiteral(vec);
        } catch {
          // self-healer will backfill
        }
      }

      const existingFeedRes = await pool.query<{
        id: number;
        center_name: string | null;
        center_lat: number | null;
        center_lng: number | null;
      }>(
        `SELECT
           id,
           center_name,
           CASE WHEN center_coords IS NOT NULL THEN ST_Y(center_coords::geometry) ELSE NULL END AS center_lat,
           CASE WHEN center_coords IS NOT NULL THEN ST_X(center_coords::geometry) ELSE NULL END AS center_lng
         FROM feeds WHERE slug = $1::text`,
        [slug]
      );
      if (existingFeedRes.rows.length === 0) {
        return reply.code(404).send({ error: 'NotFound', message: `Feed "${slug}" not found` });
      }
      const existingFeed = existingFeedRes.rows[0];
      const existingCoords = normalizeCoordinates(
        existingFeed.center_lat,
        existingFeed.center_lng
      );
      const explicitCoords = normalizeCoordinates(b.center_lat, b.center_lng);
      const centerNameChanged =
        normalizeAddressKey(centerName ?? '') !==
        normalizeAddressKey(existingFeed.center_name ?? '');
      const isEchoedExistingCoords = Boolean(
        explicitCoords &&
          existingCoords &&
          Math.abs(explicitCoords.lat - existingCoords.lat) < 1e-6 &&
          Math.abs(explicitCoords.lng - existingCoords.lng) < 1e-6
      );

      let resolvedCenter =
        centerName === null
          ? centerNameChanged && isEchoedExistingCoords
            ? null
            : explicitCoords
          : centerNameChanged && isEchoedExistingCoords
            ? null
            : explicitCoords;

      if (centerName && resolvedCenter === null) {
        try {
          const geo = await pipeline.geocoder.geocode({
            locationAddress: centerName,
            locationName: centerName,
          });
          resolvedCenter = normalizeCoordinates(geo.lat, geo.lng);
        } catch (err) {
          req.log.warn({ err, centerName }, 'Geocoding center_name failed; updating feed without coordinates');
        }
      }
      const centerWkt = resolvedCenter
        ? `POINT(${resolvedCenter.lng} ${resolvedCenter.lat})`
        : null;
      const effectiveRadius =
        b.radius_miles !== null && b.radius_miles !== undefined
          ? b.radius_miles
          : centerName !== null || centerWkt !== null
            ? DEFAULT_FEED_RADIUS_MILES
            : null;

      const res = await pool.query(
        `UPDATE feeds SET
           name = $2::text,
           allowed_types = COALESCE($3::text[], allowed_types),
           require_all_tags = COALESCE($4::text[], require_all_tags),
           require_any_tags = COALESCE($5::text[], require_any_tags),
           exclude_tags = COALESCE($6::text[], exclude_tags),
           require_any_keywords = COALESCE($7::text[], require_any_keywords),
           require_all_keywords = COALESCE($8::text[], require_all_keywords),
           exclude_keywords = COALESCE($9::text[], exclude_keywords),
           center_name = $10::text,
           center_coords = CASE WHEN $11::text IS NOT NULL THEN ST_GeogFromText($11::text)::geography ELSE NULL::geography END,
           radius_miles = $12::numeric,
           include_remote = COALESCE($13::boolean, include_remote),
           max_price = $14::numeric,
           allow_unpriced = COALESCE($15::boolean, allow_unpriced),
           only_free = COALESCE($16::boolean, only_free),
           max_age_days = $17::int,
           seed_topics = $18::text[],
           seed_embedding = CASE WHEN array_length($18::text[], 1) IS NULL THEN NULL ELSE COALESCE($19::halfvec(1024), seed_embedding) END,
           custom_rules = $20::jsonb,
           auto_scout = COALESCE($21::boolean, auto_scout),
           push_notify = COALESCE($22::boolean, push_notify),
           push_min_prob = COALESCE($23::numeric, push_min_prob),
           is_active = COALESCE($24::boolean, is_active)
         WHERE slug = $1::text
         RETURNING *,
           (seed_embedding IS NOT NULL) AS has_seed_embedding,
           CASE WHEN center_coords IS NOT NULL THEN ST_Y(center_coords::geometry) ELSE NULL END AS center_lat,
           CASE WHEN center_coords IS NOT NULL THEN ST_X(center_coords::geometry) ELSE NULL END AS center_lng`,
        [
          slug,
          feedName,
          b.allowed_types ?? null,
          b.require_all_tags !== undefined ? safeStrArray(b.require_all_tags) : null,
          b.require_any_tags !== undefined ? safeStrArray(b.require_any_tags) : null,
          b.exclude_tags !== undefined ? safeStrArray(b.exclude_tags) : null,
          b.require_any_keywords !== undefined ? safeStrArray(b.require_any_keywords) : null,
          b.require_all_keywords !== undefined ? safeStrArray(b.require_all_keywords) : null,
          b.exclude_keywords !== undefined ? safeStrArray(b.exclude_keywords) : null,
          centerName,
          centerWkt,
          effectiveRadius,
          b.include_remote ?? null,
          b.max_price ?? null,
          b.allow_unpriced ?? null,
          b.only_free ?? null,
          b.max_age_days === undefined ? 21 : b.max_age_days,
          seedTopics,
          seedEmbedLit,
          JSON.stringify(customRules),
          b.auto_scout ?? null,
          b.push_notify ?? null,
          b.push_min_prob ?? null,
          b.is_active ?? null,
        ]
      );

      if (res.rows.length === 0) {
        return reply.code(404).send({ error: 'NotFound', message: `Feed "${slug}" not found` });
      }
      const updated = res.rows[0];
      if (customRules.length > 0 || updated.push_notify) {
        void pipeline.syncFeedRules(Number(updated.id));
      }
      return mapFeedRow(updated);
    }
  );

  app.delete(
    '/api/feeds/:slug',
    {
      schema: {
        tags: ['feeds'],
        summary: 'Delete a standing-query feed',
        params: Type.Object({ slug: Type.String() }),
        response: {
          200: Type.Object({ deleted: Type.Boolean(), slug: Type.String() }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const res = await pool.query(`DELETE FROM feeds WHERE slug = $1::text RETURNING slug`, [
        req.params.slug,
      ]);
      if (res.rows.length === 0) {
        return reply
          .code(404)
          .send({ error: 'NotFound', message: `Feed "${req.params.slug}" not found` });
      }
      return { deleted: true, slug: req.params.slug };
    }
  );

  // ---------------------------------------------------------------------------
  // 3. Feed Stream, Filter Funnel, Calendar Grid, .ics Export & Hotspots Map
  // ---------------------------------------------------------------------------
  app.get(
    '/api/feeds/:slug/items',
    {
      schema: {
        tags: ['feeds'],
        summary: 'Query ranked Feed Stream items with deterministic pagination',
        params: Type.Object({ slug: Type.String() }),
        querystring: Type.Object({
          filter: Type.Optional(FeedStreamFilterSchema),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 30 })),
          offset: Type.Optional(Type.Integer({ minimum: 0, default: 0 })),
          as_of_ts: Type.Optional(Type.String()),
          refresh_seed: Type.Optional(Type.Integer()),
        }),
        response: { 200: FeedItemsResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const loaded = await loadFeedAndPrototypesBySlug(pool, req.params.slug);
      if (!loaded) {
        return reply
          .code(404)
          .send({ error: 'NotFound', message: `Feed "${req.params.slug}" not found` });
      }

      const filter = req.query.filter ?? 'unseen';
      const limit = req.query.limit ?? 30;
      const offset = req.query.offset ?? 0;
      const asOfTs = req.query.as_of_ts || new Date().toISOString();
      const refreshSeed = req.query.refresh_seed ?? randomInt(1, 2_000_000_000);

      const compiled = compileFeedStreamSql({
        feed: loaded.feed,
        positivePrototypes: loaded.posProtos,
        negativePrototypes: loaded.negProtos,
        asOfTs,
        refreshSeed,
        limit: limit + 1,
        offset,
        filter,
      });
      const countsCompiled = compileFeedFilterCountsSql({
        feed: loaded.feed,
        asOfTs,
      });

      const [res, countsRes] = await Promise.all([
        pool.query<Record<string, any>>(compiled.sql, compiled.values),
        pool.query<Record<string, any>>(countsCompiled.sql, countsCompiled.values),
      ]);
      const hasMore = res.rows.length > limit;
      const pageRows = res.rows.slice(0, limit);
      const countRow = countsRes.rows[0] ?? {};

      return {
        feed_slug: loaded.feed.slug,
        filter,
        counts: {
          unseen: Number(countRow.unseen_count ?? 0),
          liked: Number(countRow.liked_count ?? 0),
          all: Number(countRow.all_count ?? 0),
        },
        as_of_ts: asOfTs,
        refresh_seed: refreshSeed,
        limit,
        offset,
        has_more: hasMore,
        items: pageRows.map((r) => ({
          id: Number(r.id),
          source_id: r.source_id !== null ? Number(r.source_id) : null,
          url: String(r.url),
          entity_type: r.entity_type,
          title: String(r.title),
          summary: r.entity_type === 'media' ? null : r.summary ?? null,
          image_url: r.image_url ?? null,
          published_at: new Date(r.published_at).toISOString(),
          starts_at: r.starts_at ? new Date(r.starts_at).toISOString() : null,
          ends_at: r.ends_at ? new Date(r.ends_at).toISOString() : null,
          is_all_day: Boolean(r.is_all_day),
          timezone: String(r.timezone || 'America/Los_Angeles'),
          rrule: r.rrule ?? null,
          rrule_until: r.rrule_until ? new Date(r.rrule_until).toISOString() : null,
          location_name: r.location_name ?? null,
          location_address: r.location_address ?? null,
          location_lat: r.location_lat !== null ? Number(r.location_lat) : null,
          location_lng: r.location_lng !== null ? Number(r.location_lng) : null,
          distance_miles: r.distance_miles !== null ? Number(r.distance_miles) : null,
          is_remote: Boolean(r.is_remote),
          price: r.price !== null && r.price !== undefined ? Number(r.price) : null,
          is_free: Boolean(r.is_free),
          tags: Array.isArray(r.tags) ? r.tags : [],
          attributes: r.attributes ?? {},
          is_leaf_enriched: Boolean(r.is_leaf_enriched),
          is_verifying: Boolean(r.is_verifying),
          reaction: r.reaction ?? null,
          is_dismissed: Boolean(r.is_dismissed),
          is_bookmarked: Boolean(r.is_bookmarked),
          bookmark_folder: r.bookmark_folder ?? null,
          bookmark_note: r.bookmark_note ?? null,
          probability: Number(r.probability),
          score_breakdown: {
            z_base: Number(r.z_base),
            z_pos: Number(r.z_pos),
            z_pos_combined: Number(r.z_pos_combined),
            z_neg: Number(r.z_neg),
            z_age: Number(r.z_age),
            z_jitter: Number(r.z_jitter),
          },
        })),
      };
    }
  );

  app.get(
    '/api/feeds/:slug/funnel',
    {
      schema: {
        tags: ['feeds'],
        summary: 'Inspect cumulative survival counts across all 8 standing-query hard filter stages',
        params: Type.Object({ slug: Type.String() }),
        response: { 200: FilterFunnelResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const loaded = await loadFeedAndPrototypesBySlug(pool, req.params.slug);
      if (!loaded) {
        return reply
          .code(404)
          .send({ error: 'NotFound', message: `Feed "${req.params.slug}" not found` });
      }
      const asOfTs = new Date().toISOString();
      const compiled = compileFilterFunnelSql({ feed: loaded.feed, asOfTs });
      const res = await pool.query<Record<string, any>>(compiled.sql, compiled.values);
      const row = res.rows[0] ?? {};

      return {
        feed_slug: loaded.feed.slug,
        as_of_ts: asOfTs,
        stages: {
          total_live: Number(row.total_live ?? 0),
          after_types: Number(row.after_types ?? 0),
          after_tags: Number(row.after_tags ?? 0),
          after_keywords: Number(row.after_keywords ?? 0),
          after_geography: Number(row.after_geography ?? 0),
          after_price: Number(row.after_price ?? 0),
          after_temporal: Number(row.after_temporal ?? 0),
          after_custom_rules: Number(row.after_custom_rules ?? 0),
          verifying_pending: Number(row.verifying_pending ?? 0),
        },
      };
    }
  );

  app.get(
    '/api/feeds/:slug/calendar',
    {
      schema: {
        tags: ['feeds'],
        summary: 'Expand event RRULE occurrences server-side for Week/Month calendar view + Unscheduled tray',
        params: Type.Object({ slug: Type.String() }),
        querystring: Type.Object({
          view_start: Type.Optional(Type.String()),
          view_end: Type.Optional(Type.String()),
        }),
        response: { 200: CalendarResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const loaded = await loadFeedAndPrototypesBySlug(pool, req.params.slug);
      if (!loaded) {
        return reply
          .code(404)
          .send({ error: 'NotFound', message: `Feed "${req.params.slug}" not found` });
      }

      const now = new Date();
      const viewStart =
        req.query.view_start ||
        new Date(now.getTime() - 7 * 86_400_000).toISOString();
      const viewEnd =
        req.query.view_end ||
        new Date(now.getTime() + 35 * 86_400_000).toISOString();
      const asOfTs = now.toISOString();

      const scheduledSql = compileCalendarEventsSql({
        feed: loaded.feed,
        asOfTs,
        viewStart,
        viewEnd,
      });
      const unscheduledSql = compileCalendarEventsSql({
        feed: loaded.feed,
        asOfTs,
        viewStart,
        viewEnd,
        unscheduledOnly: true,
      });

      const [schedRes, unschedRes] = await Promise.all([
        pool.query<Record<string, any>>(scheduledSql.sql, scheduledSql.values),
        pool.query<Record<string, any>>(unscheduledSql.sql, unscheduledSql.values),
      ]);

      const occurrences: Array<any> = [];
      for (const row of schedRes.rows) {
        const expanded = expandEventOccurrences(
          {
            id: Number(row.id),
            starts_at: new Date(row.starts_at).toISOString(),
            ends_at: row.ends_at ? new Date(row.ends_at).toISOString() : null,
            is_all_day: Boolean(row.is_all_day),
            timezone: row.timezone || 'America/Los_Angeles',
            rrule: row.rrule ?? null,
            rrule_until: row.rrule_until ? new Date(row.rrule_until).toISOString() : null,
            exdates: Array.isArray(row.attributes?.exdates) ? row.attributes.exdates : [],
          },
          viewStart,
          viewEnd
        );

        for (const occ of expanded) {
          occurrences.push({
            item_id: Number(row.id),
            title: String(row.title),
            summary: row.summary ?? null,
            url: String(row.url),
            image_url: row.image_url ?? null,
            occurrence_start: occ.occurrence_start,
            occurrence_end: occ.occurrence_end,
            is_all_day: occ.is_all_day,
            is_recurring: occ.is_recurring,
            timezone: String(row.timezone || 'America/Los_Angeles'),
            location_name: row.location_name ?? null,
            is_remote: Boolean(row.is_remote),
            price: row.price !== null && row.price !== undefined ? Number(row.price) : null,
            is_free: Boolean(row.is_free),
            tags: Array.isArray(row.tags) ? row.tags : [],
            reaction: row.reaction ?? null,
            is_bookmarked: Boolean(row.is_bookmarked),
          });
        }
      }

      occurrences.sort(
        (a, b) => Date.parse(a.occurrence_start) - Date.parse(b.occurrence_start)
      );

      return {
        feed_slug: loaded.feed.slug,
        view_start: viewStart,
        view_end: viewEnd,
        occurrences,
        unscheduled_events: unschedRes.rows.map((r) => ({
          id: Number(r.id),
          title: String(r.title),
          summary: r.summary ?? null,
          url: String(r.url),
          location_name: r.location_name ?? null,
          price: r.price !== null && r.price !== undefined ? Number(r.price) : null,
          is_free: Boolean(r.is_free),
          tags: Array.isArray(r.tags) ? r.tags : [],
          reaction: r.reaction ?? null,
          is_bookmarked: Boolean(r.is_bookmarked),
        })),
      };
    }
  );

  app.get(
    '/api/items/:id/calendar.ics',
    {
      schema: {
        tags: ['calendar'],
        summary: 'Download RFC 5545 .ics calendar file for an event item',
        params: Type.Object({ id: Type.Integer({ minimum: 1 }) }),
      },
    },
    async (req, reply) => {
      const res = await pool.query<Record<string, any>>(
        `SELECT id, entity_type, title, summary, url, starts_at, ends_at, is_all_day,
                rrule, location_name, location_address, attributes
         FROM items WHERE id = $1::bigint`,
        [req.params.id]
      );
      if (res.rows.length === 0 || !res.rows[0].starts_at) {
        return reply
          .code(404)
          .send({ error: 'NotFound', message: 'Scheduled event item not found' });
      }
      const r = res.rows[0];
      const ics = generateIcsForEvent({
        id: Number(r.id),
        title: String(r.title),
        summary: r.summary ?? null,
        url: String(r.url),
        starts_at: new Date(r.starts_at).toISOString(),
        ends_at: r.ends_at ? new Date(r.ends_at).toISOString() : null,
        is_all_day: Boolean(r.is_all_day),
        rrule: r.rrule ?? null,
        location_name: r.location_name ?? null,
        location_address: r.location_address ?? null,
        exdates: Array.isArray(r.attributes?.exdates) ? r.attributes.exdates : [],
      });

      return reply
        .header('Content-Type', 'text/calendar; charset=utf-8')
        .header('Content-Disposition', `attachment; filename="paintel-event-${r.id}.ics"`)
        .send(ics);
    }
  );

  app.get(
    '/api/feeds/:slug/map',
    {
      schema: {
        tags: ['feeds'],
        summary: 'Fetch geotagged items & radius circle for Nearby Hotspots Map',
        params: Type.Object({ slug: Type.String() }),
        response: { 200: MapResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const loaded = await loadFeedAndPrototypesBySlug(pool, req.params.slug);
      if (!loaded) {
        return reply
          .code(404)
          .send({ error: 'NotFound', message: `Feed "${req.params.slug}" not found` });
      }

      const compiled = compileFeedStreamSql({
        feed: loaded.feed,
        positivePrototypes: loaded.posProtos,
        negativePrototypes: loaded.negProtos,
        asOfTs: new Date().toISOString(),
        refreshSeed: 0,
        limit: 150,
        offset: 0,
        filter: 'all',
      });

      const res = await pool.query<Record<string, any>>(compiled.sql, compiled.values);
      const pins = res.rows
        .filter((r) => r.location_lat !== null && r.location_lng !== null)
        .map((r) => ({
          id: Number(r.id),
          entity_type: r.entity_type,
          title: String(r.title),
          summary: r.entity_type === 'media' ? null : r.summary ?? null,
          url: String(r.url),
          image_url: r.image_url ?? null,
          lat: Number(r.location_lat),
          lng: Number(r.location_lng),
          approx_location: Boolean(r.attributes?.approx_location),
          location_name: r.location_name ?? null,
          location_address: r.location_address ?? null,
          distance_miles: r.distance_miles !== null ? Number(r.distance_miles) : null,
          starts_at: r.starts_at ? new Date(r.starts_at).toISOString() : null,
          price: r.price !== null && r.price !== undefined ? Number(r.price) : null,
          is_free: Boolean(r.is_free),
          tags: Array.isArray(r.tags) ? r.tags : [],
          probability: Number(r.probability),
        }));

      return {
        feed_slug: loaded.feed.slug,
        center_name: loaded.feed.center_name,
        center_lat: loaded.feed.center_lat,
        center_lng: loaded.feed.center_lng,
        radius_miles: loaded.feed.radius_miles,
        pins,
      };
    }
  );

  // ---------------------------------------------------------------------------
  // 4. Canopy Taste Prototype Reaction Transaction & Batch Page Dismissal
  // ---------------------------------------------------------------------------
  app.post(
    '/api/feeds/:slug/dismiss-batch',
    {
      schema: {
        tags: ['feeds'],
        summary: 'Batch-dismiss visible unvoted cards on a feed (sets is_dismissed = true with reaction = null and 0 taste impact)',
        params: Type.Object({ slug: Type.String() }),
        body: DismissBatchBodySchema,
        response: { 200: DismissBatchResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { slug } = req.params;
      const uniqueIds = Array.from(
        new Set(req.body.item_ids.map((id) => Math.trunc(id)).filter((id) => id > 0))
      );

      const feedLookup = await pool.query<{ id: number }>(
        `SELECT id FROM feeds WHERE slug = $1::text`,
        [slug]
      );
      if (feedLookup.rows.length === 0) {
        return reply.code(404).send({ error: 'NotFound', message: `Feed "${slug}" not found` });
      }
      const feedId = Number(feedLookup.rows[0].id);

      const dismissRes = await pool.query<{ item_id: number }>(
        `INSERT INTO feed_interactions (feed_id, item_id, reaction, is_dismissed, updated_at)
         SELECT $1::int, x::bigint, NULL::text, TRUE, NOW()
         FROM unnest($2::bigint[]) AS x
         ON CONFLICT (feed_id, item_id) DO UPDATE
           SET is_dismissed = TRUE,
               updated_at = NOW()
         WHERE feed_interactions.reaction IS NULL
         RETURNING item_id`,
        [feedId, uniqueIds]
      );

      const dismissedIds = dismissRes.rows.map((r) => Number(r.item_id));
      return {
        ok: true,
        feed_slug: slug,
        dismissed_count: dismissedIds.length,
        item_ids: dismissedIds,
      };
    }
  );

  app.post(
    '/api/feeds/:slug/items/:id/react',
    {
      schema: {
        tags: ['feeds'],
        summary: 'Record reaction / dismissal and update Canopy taste prototypes transactionally',
        params: Type.Object({
          slug: Type.String(),
          id: Type.Integer({ minimum: 1 }),
        }),
        body: ReactBodySchema,
        response: { 200: ReactResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { slug, id: itemId } = req.params;
      const inputReaction = req.body.reaction;

      const feedLookup = await pool.query<{ id: number }>(
        `SELECT id FROM feeds WHERE slug = $1::text`,
        [slug]
      );
      if (feedLookup.rows.length === 0) {
        return reply.code(404).send({ error: 'NotFound', message: `Feed "${slug}" not found` });
      }
      const feedId = Number(feedLookup.rows[0].id);

      const client = await pool.connect();
      let replayed = false;

      try {
        await client.query('BEGIN');
        await client.query('SELECT id FROM feeds WHERE id = $1::int FOR UPDATE', [feedId]);

        const prevRes = await client.query<{
          reaction: ReactionType | null;
          is_dismissed: boolean;
        }>(
          `SELECT reaction, is_dismissed FROM feed_interactions WHERE feed_id = $1::int AND item_id = $2::bigint`,
          [feedId, itemId]
        );
        const oldReaction = prevRes.rows[0]?.reaction ?? null;

        let newReaction: ReactionType | null = null;
        let newDismissed = prevRes.rows[0]?.is_dismissed ?? false;

        if (inputReaction === 'dismiss') {
          newReaction = null;
          newDismissed = true;
        } else if (inputReaction === 'clear') {
          newReaction = null;
          newDismissed = false;
        } else {
          newReaction = inputReaction;
          // Clear is_dismissed = FALSE on positive votes
          if (newReaction === 'nudge' || newReaction === 'like' || newReaction === 'love') {
            newDismissed = false;
          }
        }

        await client.query(
          `INSERT INTO feed_interactions (feed_id, item_id, reaction, is_dismissed, updated_at)
           VALUES ($1::int, $2::bigint, $3::text, $4::boolean, NOW())
           ON CONFLICT (feed_id, item_id) DO UPDATE
             SET reaction = EXCLUDED.reaction,
                 is_dismissed = EXCLUDED.is_dismissed,
                 updated_at = NOW()`,
          [feedId, itemId, newReaction, newDismissed]
        );

        const itemEmbRes = await client.query<{ emb: string | null }>(
          `SELECT embedding::text AS emb FROM items WHERE id = $1::bigint`,
          [itemId]
        );
        const itemVec = parsePgHalfvecLiteral(itemEmbRes.rows[0]?.emb);

        // If items.embedding IS NULL (and not undoing an existing vote), commit immediately
        if (!itemVec && oldReaction === null) {
          await client.query('COMMIT');
          return {
            ok: true,
            feed_slug: slug,
            item_id: itemId,
            reaction: newReaction,
            is_dismissed: newDismissed,
            prototypes_replayed: false,
          };
        }

        if (oldReaction === null && newReaction !== null && itemVec) {
          // Fresh vote: incremental Canopy prototype merge / insert / 64-cap eviction
          const existingProtosRes = await client.query<{
            id: number;
            polarity: number;
            vote_count: number;
            evidence_mass: number;
            max_unit: number;
            strength: number;
            proto_text: string;
            last_reinforced_at: string;
          }>(
            `SELECT id, polarity, vote_count, evidence_mass, max_unit, strength,
                    prototype::text AS proto_text, last_reinforced_at
             FROM feed_taste_prototypes
             WHERE feed_id = $1::int`,
            [feedId]
          );

          const currentProtos: TastePrototype[] = existingProtosRes.rows
            .map((r): TastePrototype | null => {
              const vec = parsePgHalfvecLiteral(r.proto_text);
              if (!vec) return null;
              return {
                id: Number(r.id),
                polarity: (Number(r.polarity) === 1 ? 1 : -1) as 1 | -1,
                vote_count: Number(r.vote_count),
                evidence_mass: Number(r.evidence_mass),
                max_unit: Number(r.max_unit),
                strength: Number(r.strength),
                prototype: vec,
                last_reinforced_at: new Date(r.last_reinforced_at).toISOString(),
              };
            })
            .filter((x): x is TastePrototype => x !== null);

          const updatedProtos = applyCanopyVote(currentProtos, {
            reaction: newReaction,
            embedding: itemVec,
            nowIso: new Date().toISOString(),
          });

          await client.query(`DELETE FROM feed_taste_prototypes WHERE feed_id = $1::int`, [feedId]);
          for (const p of updatedProtos) {
            await client.query(
              `INSERT INTO feed_taste_prototypes
                 (feed_id, polarity, vote_count, evidence_mass, max_unit, strength, prototype, last_reinforced_at)
               VALUES ($1::int, $2::smallint, $3::int, $4::float8, $5::float8, $6::float8, $7::halfvec(1024), $8::timestamptz)`,
              [
                feedId,
                p.polarity,
                p.vote_count,
                p.evidence_mass,
                p.max_unit,
                p.strength,
                toPgHalfvecLiteral(p.prototype),
                p.last_reinforced_at,
              ]
            );
          }
        } else if (oldReaction !== null && oldReaction !== newReaction) {
          // Vote modification or undo: DELETE both polarities and replay chronologically
          replayed = true;
          await client.query(`DELETE FROM feed_taste_prototypes WHERE feed_id = $1::int`, [feedId]);

          const histRes = await client.query<{
            reaction: ReactionType;
            updated_at: string;
            emb: string;
          }>(
            `SELECT fi.reaction, fi.updated_at, i.embedding::text AS emb
             FROM feed_interactions fi
             JOIN items i ON i.id = fi.item_id
             WHERE fi.feed_id = $1::int
               AND fi.reaction IS NOT NULL
               AND i.embedding IS NOT NULL
             ORDER BY fi.updated_at ASC, fi.item_id ASC`,
            [feedId]
          );

          const history = histRes.rows
            .map((h) => {
              const vec = parsePgHalfvecLiteral(h.emb);
              if (!vec) return null;
              return {
                reaction: h.reaction,
                embedding: vec,
                updatedAt: new Date(h.updated_at).toISOString(),
              };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null);

          const replayedProtos = replayCanopyPrototypes(history);
          for (const p of replayedProtos) {
            await client.query(
              `INSERT INTO feed_taste_prototypes
                 (feed_id, polarity, vote_count, evidence_mass, max_unit, strength, prototype, last_reinforced_at)
               VALUES ($1::int, $2::smallint, $3::int, $4::float8, $5::float8, $6::float8, $7::halfvec(1024), $8::timestamptz)`,
              [
                feedId,
                p.polarity,
                p.vote_count,
                p.evidence_mass,
                p.max_unit,
                p.strength,
                toPgHalfvecLiteral(p.prototype),
                p.last_reinforced_at,
              ]
            );
          }
        }

        await client.query('COMMIT');
        return {
          ok: true,
          feed_slug: slug,
          item_id: itemId,
          reaction: newReaction,
          is_dismissed: newDismissed,
          prototypes_replayed: replayed,
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 5. Bookmarks CRUD
  // ---------------------------------------------------------------------------
  app.get(
    '/api/bookmarks',
    {
      schema: {
        tags: ['bookmarks'],
        summary: 'List saved bookmarks (optionally filtered by folder)',
        querystring: Type.Object({
          folder: Type.Optional(Type.String()),
        }),
        response: { 200: Type.Array(BookmarkItemSchema) },
      },
    },
    async (req) => {
      const folder = safeStr(req.query.folder) || null;
      const res = await pool.query<Record<string, any>>(
        `SELECT
           b.item_id, b.folder, b.note, b.created_at,
           i.entity_type, i.title, i.summary, i.url, i.image_url,
           i.starts_at, i.location_name, i.price, i.is_free, i.tags, i.attributes
         FROM bookmarks b
         JOIN items i ON i.id = b.item_id
         WHERE ($1::text IS NULL OR b.folder = $1::text)
         ORDER BY b.created_at DESC`,
        [folder]
      );
      return res.rows.map((r) => ({
        item_id: Number(r.item_id),
        folder: String(r.folder),
        note: r.note ?? null,
        created_at: new Date(r.created_at).toISOString(),
        entity_type: r.entity_type,
        title: String(r.title),
        summary: r.entity_type === 'media' ? null : r.summary ?? null,
        url: String(r.url),
        image_url: r.image_url ?? null,
        starts_at: r.starts_at ? new Date(r.starts_at).toISOString() : null,
        location_name: r.location_name ?? null,
        price: r.price !== null && r.price !== undefined ? Number(r.price) : null,
        is_free: Boolean(r.is_free),
        tags: Array.isArray(r.tags) ? r.tags : [],
        attributes: r.attributes ?? {},
      }));
    }
  );

  app.post(
    '/api/bookmarks',
    {
      schema: {
        tags: ['bookmarks'],
        summary: 'Save or update a bookmark',
        body: UpsertBookmarkBodySchema,
        response: {
          200: Type.Object({ item_id: Type.Number(), folder: Type.String(), note: Type.Union([Type.String(), Type.Null()]) }),
        },
      },
    },
    async (req) => {
      const folder = safeStr(req.body.folder) || 'Saved';
      const note = req.body.note ?? null;
      await pool.query(
        `INSERT INTO bookmarks (item_id, folder, note)
         VALUES ($1::bigint, $2::text, $3::text)
         ON CONFLICT (item_id) DO UPDATE
           SET folder = EXCLUDED.folder,
               note = EXCLUDED.note`,
        [req.body.item_id, folder, note]
      );
      return { item_id: req.body.item_id, folder, note };
    }
  );

  app.patch(
    '/api/bookmarks/:itemId',
    {
      schema: {
        tags: ['bookmarks'],
        summary: 'Update bookmark folder or note',
        params: Type.Object({ itemId: Type.Integer({ minimum: 1 }) }),
        body: PatchBookmarkBodySchema,
        response: {
          200: Type.Object({ item_id: Type.Number(), folder: Type.String(), note: Type.Union([Type.String(), Type.Null()]) }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const res = await pool.query(
        `UPDATE bookmarks
         SET folder = COALESCE($2::text, folder),
             note = CASE WHEN $3::boolean THEN $4::text ELSE note END
         WHERE item_id = $1::bigint
         RETURNING item_id, folder, note`,
        [
          req.params.itemId,
          safeStr(req.body.folder) || null,
          req.body.note !== undefined,
          req.body.note ?? null,
        ]
      );
      if (res.rows.length === 0) {
        return reply.code(404).send({ error: 'NotFound', message: 'Bookmark not found' });
      }
      return {
        item_id: Number(res.rows[0].item_id),
        folder: String(res.rows[0].folder),
        note: res.rows[0].note ?? null,
      };
    }
  );

  app.delete(
    '/api/bookmarks/:itemId',
    {
      schema: {
        tags: ['bookmarks'],
        summary: 'Remove a bookmark',
        params: Type.Object({ itemId: Type.Integer({ minimum: 1 }) }),
        response: { 200: Type.Object({ deleted: Type.Boolean(), item_id: Type.Number() }) },
      },
    },
    async (req) => {
      await pool.query(`DELETE FROM bookmarks WHERE item_id = $1::bigint`, [req.params.itemId]);
      return { deleted: true, item_id: req.params.itemId };
    }
  );

  app.delete(
    '/api/bookmarks',
    {
      schema: {
        tags: ['bookmarks'],
        summary: 'Remove a bookmark by query item_id',
        querystring: Type.Object({ item_id: Type.Integer({ minimum: 1 }) }),
        response: { 200: Type.Object({ deleted: Type.Boolean(), item_id: Type.Number() }) },
      },
    },
    async (req) => {
      await pool.query(`DELETE FROM bookmarks WHERE item_id = $1::bigint`, [req.query.item_id]);
      return { deleted: true, item_id: req.query.item_id };
    }
  );

  // ---------------------------------------------------------------------------
  // 6. Semantic Tags CRUD & Retroactive Backfill / Array Cleanup
  // ---------------------------------------------------------------------------
  app.get(
    '/api/tags',
    {
      schema: {
        tags: ['tags'],
        summary: 'List all semantic tags and live item counts',
        response: { 200: Type.Array(TagSchema) },
      },
    },
    async () => {
      const res = await pool.query(
        `SELECT
           t.slug, t.name, t.definition, t.created_at,
           (t.tag_embedding IS NOT NULL) AS has_embedding,
           (SELECT COUNT(*)::int FROM items i WHERE (i.expires_at IS NULL OR i.expires_at > NOW()) AND i.tags @> ARRAY[t.slug]::text[]) AS item_count
         FROM tags t
         ORDER BY t.slug ASC`
      );
      return res.rows.map((r) => ({
        slug: String(r.slug),
        name: String(r.name),
        definition: String(r.definition),
        has_embedding: Boolean(r.has_embedding),
        item_count: Number(r.item_count ?? 0),
        created_at: new Date(r.created_at).toISOString(),
      }));
    }
  );

  app.post(
    '/api/tags',
    {
      schema: {
        tags: ['tags'],
        summary: 'Create semantic tag, embed definition, and retroactively backfill matching items',
        body: CreateTagBodySchema,
        response: { 201: TagSchema },
      },
    },
    async (req, reply) => {
      const name = safeStr(req.body.name);
      const definition = safeStr(req.body.definition);
      const slug = safeStr(req.body.slug) || slugifyTitle(name);

      let embedLit: string | null = null;
      try {
        const [vec] = await pipeline.ollama.embedBatch([
          formatTagEmbedInput({ name, definition }),
        ]);
        embedLit = toPgHalfvecLiteral(vec);
      } catch {
        // self-healer will backfill if Ollama offline
      }

      const res = await pool.query(
        `INSERT INTO tags (slug, name, definition, tag_embedding)
         VALUES ($1::text, $2::text, $3::text, $4::halfvec(1024))
         ON CONFLICT (slug) DO UPDATE
           SET name = EXCLUDED.name,
               definition = EXCLUDED.definition,
               tag_embedding = COALESCE(EXCLUDED.tag_embedding, tags.tag_embedding)
         RETURNING slug, name, definition, (tag_embedding IS NOT NULL) AS has_embedding, created_at`,
        [slug, name, definition, embedLit]
      );

      if (embedLit) {
        void pipeline.backfillTagRetroactive({
          slug,
          name,
          definition,
          embeddingLiteral: embedLit,
        });
      }

      const r = res.rows[0];
      return reply.code(201).send({
        slug: String(r.slug),
        name: String(r.name),
        definition: String(r.definition),
        has_embedding: Boolean(r.has_embedding),
        item_count: 0,
        created_at: new Date(r.created_at).toISOString(),
      });
    }
  );

  app.delete(
    '/api/tags/:slug',
    {
      schema: {
        tags: ['tags'],
        summary: 'Delete tag and array_remove slug across feeds, sources, and items',
        params: Type.Object({ slug: Type.String() }),
        response: {
          200: Type.Object({ deleted: Type.Boolean(), slug: Type.String() }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const { slug } = req.params;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const del = await client.query(`DELETE FROM tags WHERE slug = $1::text RETURNING slug`, [slug]);
        if (del.rows.length === 0) {
          await client.query('ROLLBACK');
          return reply.code(404).send({ error: 'NotFound', message: `Tag "${slug}" not found` });
        }

        await client.query(
          `UPDATE feeds
           SET require_all_tags = array_remove(require_all_tags, $1::text),
               require_any_tags = array_remove(require_any_tags, $1::text),
               exclude_tags = array_remove(exclude_tags, $1::text)
           WHERE require_all_tags @> ARRAY[$1::text]::text[]
              OR require_any_tags @> ARRAY[$1::text]::text[]
              OR exclude_tags @> ARRAY[$1::text]::text[]`,
          [slug]
        );
        await client.query(
          `UPDATE sources
           SET auto_tags = array_remove(auto_tags, $1::text)
           WHERE auto_tags @> ARRAY[$1::text]::text[]`,
          [slug]
        );
        await client.query(
          `UPDATE items
           SET tags = array_remove(tags, $1::text)
           WHERE tags @> ARRAY[$1::text]::text[]`,
          [slug]
        );

        await client.query('COMMIT');
        return { deleted: true, slug };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
  );

  // ---------------------------------------------------------------------------
  // 7. Ingestion Sources CRUD (with Miniflux Sync & Tombstone Unsubscribe)
  // ---------------------------------------------------------------------------
  const mapSourceRow = (r: Record<string, any>) => ({
    id: Number(r.id),
    name: String(r.name),
    url: String(r.url),
    source_type: r.source_type,
    miniflux_feed_id: r.miniflux_feed_id !== null ? Number(r.miniflux_feed_id) : null,
    status: r.status,
    is_verified_hub: Boolean(r.is_verified_hub),
    auto_tags: r.auto_tags ?? [],
    timezone_hint: String(r.timezone_hint || 'America/Los_Angeles'),
    region_hint: r.region_hint ?? null,
    default_lat: r.default_lat !== null && r.default_lat !== undefined ? Number(r.default_lat) : null,
    default_lng: r.default_lng !== null && r.default_lng !== undefined ? Number(r.default_lng) : null,
    reject_reason: r.reject_reason ?? null,
    consecutive_failures: Number(r.consecutive_failures ?? 0),
    first_failing_at: r.first_failing_at ? new Date(r.first_failing_at).toISOString() : null,
    empty_polls: Number(r.empty_polls ?? 0),
    poll_interval_mins:
      r.poll_interval_mins !== null && r.poll_interval_mins !== undefined
        ? Number(r.poll_interval_mins)
        : null,
    last_polled_at: r.last_polled_at ? new Date(r.last_polled_at).toISOString() : null,
    created_at: new Date(r.created_at).toISOString(),
  });

  app.get(
    '/api/sources',
    {
      schema: {
        tags: ['sources'],
        summary: 'List all scrape, RSS, and iCal sources (including tombstones)',
        response: { 200: Type.Array(SourceSchema) },
      },
    },
    async () => {
      const res = await pool.query(
        `SELECT
           s.*,
           CASE WHEN s.default_coords IS NOT NULL THEN ST_Y(s.default_coords::geometry) ELSE NULL END AS default_lat,
           CASE WHEN s.default_coords IS NOT NULL THEN ST_X(s.default_coords::geometry) ELSE NULL END AS default_lng
         FROM sources s
         ORDER BY s.status ASC, s.name ASC`
      );
      return res.rows.map(mapSourceRow);
    }
  );

  app.post(
    '/api/sources',
    {
      schema: {
        tags: ['sources'],
        summary: 'Register a new scrape, RSS, or iCal source (supports headless Miniflux auto-discovery)',
        body: CreateSourceBodySchema,
        response: { 201: SourceSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const b = req.body;
      const rawTrimmed = safeStr(b.url);
      const isWebcal = /^webcals?:\/\//i.test(rawTrimmed);
      const httpNormalizedUrl = isWebcal
        ? rawTrimmed.replace(/^webcals?:\/\//i, 'https://')
        : rawTrimmed;

      const canonUrl = canonicalizeUrl(httpNormalizedUrl);
      if (!canonUrl) {
        return reply.code(400).send({ error: 'BadRequest', message: 'Invalid http/https URL' });
      }

      const requestedMode = b.source_type ?? 'auto';
      const looksLikeIcs = isWebcal || /\.ics$/i.test(new URL(canonUrl).pathname);

      let resolvedType: 'scrape' | 'rss' | 'ical' = 'scrape';
      let finalUrl = canonUrl;
      let mfId: number | null = null;

      if (requestedMode === 'ical' || (requestedMode === 'auto' && looksLikeIcs)) {
        resolvedType = 'ical';
      } else if (requestedMode === 'scrape') {
        resolvedType = 'scrape';
      } else if (requestedMode === 'rss') {
        resolvedType = 'rss';
        let feedUrlToSubscribe = canonUrl;
        if (config.minifluxApiKey && !/\.xml$|\.rss$|\.atom$|\/feed\/?$/i.test(canonUrl)) {
          const discovered = await pipeline.miniflux
            .discoverSubscriptions(canonUrl)
            .catch(() => []);
          if (discovered.length > 0) {
            feedUrlToSubscribe = canonicalizeUrl(discovered[0].url, canonUrl) ?? canonUrl;
          }
        }
        finalUrl = feedUrlToSubscribe;
        mfId = await pipeline.miniflux.createFeed(finalUrl).catch(() => null);
      } else {
        // requestedMode === 'auto' (Auto-Detect, Prefer RSS via Miniflux POST /v1/discover)
        if (config.minifluxApiKey) {
          const discovered = await pipeline.miniflux
            .discoverSubscriptions(canonUrl)
            .catch(() => []);
          if (discovered.length > 0) {
            const candidateFeedUrl = canonicalizeUrl(discovered[0].url, canonUrl) ?? canonUrl;
            const createdMfId = await pipeline.miniflux
              .createFeed(candidateFeedUrl)
              .catch(() => null);
            if (createdMfId !== null) {
              resolvedType = 'rss';
              finalUrl = candidateFeedUrl;
              mfId = createdMfId;
            }
          }
        } else if (/rss|atom|feed|\.xml$/i.test(canonUrl)) {
          resolvedType = 'rss';
        }
      }

      const tz = normalizeIanaTimezone(b.timezone_hint, 'America/Los_Angeles');

      const validDefaultCoords = normalizeCoordinates(b.default_lat, b.default_lng);
      const coordsWkt = validDefaultCoords
        ? `POINT(${validDefaultCoords.lng} ${validDefaultCoords.lat})`
        : null;

      const res = await pool.query(
        `INSERT INTO sources (
           name, url, source_type, miniflux_feed_id, status, auto_tags,
           timezone_hint, region_hint, default_coords, poll_interval_mins
         ) VALUES (
           $1::text, $2::text, $3::text, $4::bigint, 'active', $5::text[],
           $6::text, $7::text, CASE WHEN $8::text IS NOT NULL THEN ST_GeogFromText($8::text)::geography ELSE NULL::geography END, $9::int
         )
         ON CONFLICT (url) DO UPDATE SET
           name = EXCLUDED.name,
           source_type = EXCLUDED.source_type,
           miniflux_feed_id = COALESCE(EXCLUDED.miniflux_feed_id, sources.miniflux_feed_id),
           auto_tags = EXCLUDED.auto_tags,
           timezone_hint = EXCLUDED.timezone_hint,
           region_hint = EXCLUDED.region_hint,
           default_coords = EXCLUDED.default_coords,
           poll_interval_mins = EXCLUDED.poll_interval_mins,
           status = 'active',
           reject_reason = NULL,
           consecutive_failures = 0,
           first_failing_at = NULL
         RETURNING *,
           CASE WHEN default_coords IS NOT NULL THEN ST_Y(default_coords::geometry) ELSE NULL END AS default_lat,
           CASE WHEN default_coords IS NOT NULL THEN ST_X(default_coords::geometry) ELSE NULL END AS default_lng`,
        [
          safeStr(b.name),
          finalUrl,
          resolvedType,
          mfId,
          safeStrArray(b.auto_tags),
          tz,
          safeStr(b.region_hint) || null,
          coordsWkt,
          b.poll_interval_mins ?? null,
        ]
      );

      const savedRow = res.rows[0];
      if (resolvedType === 'rss' && mfId !== null && savedRow) {
        void pipeline.enqueuePollSingleSource(
          {
            id: Number(savedRow.id),
            name: String(savedRow.name),
            url: String(savedRow.url),
            source_type: 'rss',
            miniflux_feed_id: Number(mfId),
            status: 'active',
            is_verified_hub: Boolean(savedRow.is_verified_hub),
            auto_tags: savedRow.auto_tags ?? [],
            timezone_hint: tz,
            region_hint: savedRow.region_hint ?? null,
            default_lat:
              savedRow.default_lat !== null && savedRow.default_lat !== undefined
                ? Number(savedRow.default_lat)
                : null,
            default_lng:
              savedRow.default_lng !== null && savedRow.default_lng !== undefined
                ? Number(savedRow.default_lng)
                : null,
            last_markdown_hash: savedRow.last_markdown_hash ?? null,
            consecutive_failures: 0,
            first_failing_at: null,
            empty_polls: 0,
            poll_interval_mins:
              savedRow.poll_interval_mins !== null && savedRow.poll_interval_mins !== undefined
                ? Number(savedRow.poll_interval_mins)
                : null,
          },
          { skipMinifluxRefresh: true }
        );
      }

      return reply.code(201).send(mapSourceRow(savedRow));
    }
  );

  app.post(
    '/api/sources/import-opml',
    {
      schema: {
        tags: ['sources', 'jobs'],
        summary: 'Import OPML XML into headless Miniflux (POST /v1/import) and immediately sync subscribed feeds & unread entries',
        body: Type.Union([
          Type.String({ minLength: 10 }),
          Type.Object({ opml_xml: Type.String({ minLength: 10 }) }),
        ]),
        response: {
          202: ImportOpmlResponseSchema,
          400: ErrorResponseSchema,
          502: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const rawXml =
        typeof req.body === 'string'
          ? req.body.trim()
          : safeStr((req.body as { opml_xml?: string })?.opml_xml);
      if (!rawXml || !/<opml\b/i.test(rawXml)) {
        return reply.code(400).send({
          error: 'BadRequest',
          message: 'Body must contain valid OPML XML (<opml>…</opml>)',
        });
      }

      try {
        await pipeline.miniflux.importOpml(rawXml);
      } catch (err) {
        return reply.code(502).send({
          error: 'MinifluxImportFailed',
          message: (err as Error).message,
        });
      }

      const feedSync = await pipeline.syncMinifluxFeedListNow();
      const handle = pipeline.enqueueSyncMiniflux({ skipFeedListSync: true });

      return reply.code(202).send({
        accepted: true,
        job: 'miniflux_opml_import',
        job_id: handle.jobId,
        imported_feeds: feedSync.importedFeeds,
        total_feeds: feedSync.totalFeeds,
        message: `Imported ${feedSync.importedFeeds} new RSS feed(s) from OPML (${feedSync.totalFeeds} total subscribed); reconciling unread entries`,
      });
    }
  );

  app.patch(
    '/api/sources/:id',
    {
      schema: {
        tags: ['sources'],
        summary: 'Update or pause/reject a source (2-way syncs disabled/delete state with headless Miniflux)',
        params: Type.Object({ id: Type.Integer({ minimum: 1 }) }),
        body: PatchSourceBodySchema,
        response: { 200: SourceSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const sourceId = req.params.id;
      const b = req.body;

      const existing = await pool.query<{
        id: number;
        source_type: string;
        miniflux_feed_id: number | null;
      }>(`SELECT id, source_type, miniflux_feed_id FROM sources WHERE id = $1::int`, [sourceId]);

      if (existing.rows.length === 0) {
        return reply.code(404).send({ error: 'NotFound', message: 'Source not found' });
      }

      const cur = existing.rows[0];
      let clearMinifluxId = false;
      if (cur.miniflux_feed_id !== null) {
        if (b.status === 'rejected') {
          await pipeline.miniflux.deleteFeed(Number(cur.miniflux_feed_id)).catch(() => {});
          clearMinifluxId = true;
        } else if (cur.source_type === 'rss' && (b.status === 'paused' || b.status === 'active')) {
          await pipeline.miniflux
            .updateFeed(Number(cur.miniflux_feed_id), { disabled: b.status === 'paused' })
            .catch(() => {});
        }
      }

      const tz = b.timezone_hint
        ? normalizeIanaTimezone(b.timezone_hint, 'America/Los_Angeles')
        : null;

      const res = await pool.query(
        `UPDATE sources SET
           name = COALESCE($2::text, name),
           status = COALESCE($3::text, status),
           reject_reason = CASE WHEN $4::boolean THEN $5::text ELSE reject_reason END,
           miniflux_feed_id = CASE WHEN $6::boolean THEN NULL ELSE miniflux_feed_id END,
           auto_tags = COALESCE($7::text[], auto_tags),
           timezone_hint = COALESCE($8::text, timezone_hint),
           region_hint = CASE WHEN $9::boolean THEN $10::text ELSE region_hint END,
           poll_interval_mins = CASE WHEN $11::boolean THEN $12::int ELSE poll_interval_mins END,
           is_verified_hub = COALESCE($13::boolean, is_verified_hub),
           consecutive_failures = CASE WHEN $3::text = 'active' THEN 0 ELSE consecutive_failures END,
           first_failing_at = CASE WHEN $3::text = 'active' THEN NULL ELSE first_failing_at END
         WHERE id = $1::int
         RETURNING *,
           CASE WHEN default_coords IS NOT NULL THEN ST_Y(default_coords::geometry) ELSE NULL END AS default_lat,
           CASE WHEN default_coords IS NOT NULL THEN ST_X(default_coords::geometry) ELSE NULL END AS default_lng`,
        [
          sourceId,
          safeStr(b.name) || null,
          b.status ?? null,
          b.reject_reason !== undefined,
          b.reject_reason ?? null,
          clearMinifluxId,
          b.auto_tags !== undefined ? safeStrArray(b.auto_tags) : null,
          tz,
          b.region_hint !== undefined,
          safeStr(b.region_hint) || null,
          b.poll_interval_mins !== undefined,
          b.poll_interval_mins ?? null,
          b.is_verified_hub ?? null,
        ]
      );

      return mapSourceRow(res.rows[0]);
    }
  );

  // ---------------------------------------------------------------------------
  // 8. Live Job Manager, Per-Source Poll & Miniflux Raw-Body HMAC Webhook
  // ---------------------------------------------------------------------------
  app.get(
    '/api/jobs',
    {
      schema: {
        tags: ['jobs'],
        summary: 'List active, queued, and last 15 completed or cancelled background jobs',
        response: { 200: JobsListResponseSchema },
      },
    },
    async () => {
      return pipeline.jobs.getSnapshot();
    }
  );

  app.post(
    '/api/jobs/:id/cancel',
    {
      schema: {
        tags: ['jobs'],
        summary: 'Abort a specific running or queued background job immediately',
        params: Type.Object({ id: Type.String({ minLength: 1 }) }),
        response: { 200: CancelJobResponseSchema },
      },
    },
    async (req) => {
      return pipeline.jobs.cancelJob(req.params.id);
    }
  );

  app.post(
    '/api/jobs/cancel-all',
    {
      schema: {
        tags: ['jobs'],
        summary: 'Clear pending job queue and abort all running background jobs immediately',
        response: { 200: CancelAllJobsResponseSchema },
      },
    },
    async () => {
      return pipeline.jobs.cancelAll();
    }
  );

  app.post(
    '/api/sources/:id/poll',
    {
      schema: {
        tags: ['sources', 'jobs'],
        summary: 'Enqueue an immediate poll for a single source without polling all sources',
        params: Type.Object({ id: Type.Integer({ minimum: 1 }) }),
        response: { 202: JobAckSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const src = await pipeline.lookupSourceById(req.params.id);
      if (!src) {
        return reply.code(404).send({
          error: 'NotFound',
          message: `Source #${req.params.id} not found`,
        });
      }
      const handle = pipeline.enqueuePollSingleSource(src);
      return reply.code(202).send({
        accepted: true,
        job: 'poll_source',
        job_id: handle.jobId,
        message: `Enqueued poll for "${src.name}" (${src.source_type})`,
      });
    }
  );

  app.post(
    '/api/jobs/poll',
    {
      schema: {
        tags: ['jobs'],
        summary: 'Trigger immediate source poll & Miniflux unread reconciliation',
        response: { 202: JobAckSchema },
      },
    },
    async (_req, reply) => {
      const handle = pipeline.enqueuePollAllSources({
        forceAll: true,
        includeReconcile: true,
      });
      return reply.code(202).send({
        accepted: true,
        job: 'poll_all',
        job_id: handle.jobId,
        message: 'Enqueued immediate source poll and RSS reconciliation',
      });
    }
  );

  app.post(
    '/api/jobs/scout',
    {
      schema: {
        tags: ['jobs'],
        summary: 'Discover and register new websites via SearXNG (decoupled from immediate bulk scraping)',
        response: { 202: JobAckSchema },
      },
    },
    async (_req, reply) => {
      const handle = pipeline.enqueueAutonomousScout();
      return reply.code(202).send({
        accepted: true,
        job: 'scout',
        job_id: handle.jobId,
        message: 'Enqueued Auto-Scout website discovery (discovered sources will be ingested at a controlled pace)',
      });
    }
  );

  app.post(
    '/api/jobs/miniflux-sync',
    {
      schema: {
        tags: ['jobs', 'sources'],
        summary: 'Sync subscribed Miniflux RSS feeds into sources (skipping/cleaning rejected tombstones) and reconcile unread entries',
        response: { 202: JobAckSchema },
      },
    },
    async (_req, reply) => {
      const handle = pipeline.enqueueSyncMiniflux();
      return reply.code(202).send({
        accepted: true,
        job: 'miniflux_sync',
        job_id: handle.jobId,
        message: 'Enqueued Miniflux RSS subscription & unread-entry sync',
      });
    }
  );

  app.post(
    '/api/jobs/geocode-backfill',
    {
      schema: {
        tags: ['jobs'],
        summary: 'Self-heal feed center_coords and retry geocoding on active event/place/listing items missing location_coords',
        response: { 202: JobAckSchema },
      },
    },
    async (_req, reply) => {
      const handle = pipeline.enqueueBackfillMissingItemGeocodes(50);
      return reply.code(202).send({
        accepted: true,
        job: 'geocode_backfill',
        job_id: handle.jobId,
        message: `Enqueued geocode backfill via ${pipeline.geocoder.provider.name}`,
      });
    }
  );

  app.post(
    '/api/webhooks/miniflux',
    {
      schema: {
        tags: ['webhooks'],
        summary: 'Miniflux new_entries & save_entry webhook guarded by X-Miniflux-Signature HMAC',
        security: [],
        body: Type.Object(
          {
            event_type: Type.Optional(Type.String()),
            feed: Type.Optional(Type.Any()),
            entries: Type.Optional(Type.Array(Type.Any())),
            entry: Type.Optional(Type.Any()),
          },
          { additionalProperties: true }
        ),
        response: {
          202: JobAckSchema,
          401: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const sigHeader = req.headers['x-miniflux-signature'];
      const sig = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
      const rawBuf = req.rawBody ?? Buffer.alloc(0);

      if (!verifyMinifluxHmac(rawBuf, sig, config.minifluxWebhookSecret)) {
        return reply.code(401).send({
          error: 'Unauthorized',
          message: 'Invalid X-Miniflux-Signature HMAC',
        });
      }

      const payload = req.body as {
        event_type?: string;
        feed?: MinifluxEntry['feed'];
        entries?: MinifluxEntry[];
        entry?: MinifluxEntry;
      };

      let normalizedEntries: MinifluxEntry[] = [];
      if (payload.event_type === 'save_entry' && payload.entry) {
        normalizedEntries = [
          { ...payload.entry, feed: payload.entry.feed ?? payload.feed },
        ];
      } else if (Array.isArray(payload.entries)) {
        normalizedEntries = payload.entries.map((e) => ({
          ...e,
          feed: e.feed ?? payload.feed,
        }));
      } else if (payload.entry) {
        normalizedEntries = [
          { ...payload.entry, feed: payload.entry.feed ?? payload.feed },
        ];
      }

      if (normalizedEntries.length > 0) {
        void (async () => {
          const doneIds = await pipeline.ingestMinifluxEntries(normalizedEntries);
          if (doneIds.length > 0) {
            await pipeline.miniflux.markEntriesRead(doneIds).catch(() => {});
          }
        })();
      }

      return reply.code(202).send({
        accepted: true,
        job: 'miniflux_webhook',
        message: `Accepted ${normalizedEntries.length} Miniflux entries`,
      });
    }
  );

  return app as unknown as FastifyInstance;
}
