import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';
import type { ApiConfig } from './config.js';
import { createDbPool, type DbPoolLike } from './db/pool.js';
import type { Repositories } from './db/repositories/index.js';
import { registerBookmarksRoutes } from './routes/bookmarks.js';
import { registerFeedsRoutes } from './routes/feeds.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerJobsRoutes } from './routes/jobs.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerSourcesRoutes } from './routes/sources.js';
import { registerSystemRoutes } from './routes/system.js';
import { registerTagsRoutes } from './routes/tags.js';
import type { RouteContext } from './routes/utils.js';
import { registerWebhooksRoutes } from './routes/webhooks.js';
import { verifyBearerToken } from './security/auth.js';
import type { GeocoderProvider } from './services/geocoder/index.js';
import { SystemUpdaterService } from './services/system-updater.js';
import type { ImapMailboxAdapter } from './workers/ingestors/imap-ingestor.js';
import { PipelineEngine } from './workers/pipeline.js';
import { WorkerScheduler } from './workers/scheduler.js';

declare module 'fastify' {
  interface FastifyInstance {
    repos: Repositories;
    pipeline: PipelineEngine;
    scheduler: WorkerScheduler;
    updater: SystemUpdaterService;
  }
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export interface BuildApiAppOptions {
  config: ApiConfig;
  pool?: DbPoolLike;
  updater?: SystemUpdaterService;
  geocoderProvider?: GeocoderProvider;
  imapAdapter?: ImapMailboxAdapter;
  getMigrationError?: () => string | null;
}

export async function buildApiApp(options: BuildApiAppOptions): Promise<FastifyInstance> {
  const { config } = options;
  const ownsPool = !options.pool;
  const pool = options.pool ?? createDbPool(config.databaseUrl);
  const pipeline = new PipelineEngine(
    pool,
    config,
    options.geocoderProvider,
    options.imapAdapter
  );
  await pipeline.ollamaPause.loadFromDb().catch(() => {});
  const scheduler = new WorkerScheduler(pipeline);
  const updater =
    options.updater ??
    new SystemUpdaterService({
      aptRepoUrl: config.aptRepoUrl || undefined,
    });
  const getMigrationError = options.getMigrationError ?? (() => null);

  const app = Fastify({
    logger: config.logLevel === 'silent' ? false : { level: config.logLevel },
    bodyLimit: 10 * 1024 * 1024,
  }).withTypeProvider<TypeBoxTypeProvider>();

  app.decorate('repos', pipeline.repos);
  app.decorate('pipeline', pipeline);
  app.decorate('scheduler', scheduler);
  app.decorate('updater', updater);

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
        version: '0.1.9',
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
    pipeline.jobs.dispose();
    pipeline.ollamaPause.dispose();
    if (ownsPool) {
      await pool.end();
    }
  });

  const routeCtx: RouteContext = {
    app,
    config,
    pool,
    repos: pipeline.repos,
    pipeline,
    updater,
    getMigrationError,
  };

  registerHealthRoutes(routeCtx);
  registerSystemRoutes(routeCtx);
  registerSettingsRoutes(routeCtx);
  registerFeedsRoutes(routeCtx);
  registerBookmarksRoutes(routeCtx);
  registerTagsRoutes(routeCtx);
  registerSourcesRoutes(routeCtx);
  registerJobsRoutes(routeCtx);
  registerWebhooksRoutes(routeCtx);

  return app as unknown as FastifyInstance;
}
