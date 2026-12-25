import { Type } from '@sinclair/typebox';
import {
  CancelAllJobsResponseSchema,
  CancelJobResponseSchema,
  JobAckSchema,
  JobsListResponseSchema,
} from '../schemas/openapi.js';
import type { RouteContext } from './utils.js';

export function registerJobsRoutes(ctx: RouteContext): void {
  const { app, pipeline } = ctx;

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
        summary:
          'Discover and register new websites via SearXNG (decoupled from immediate bulk scraping)',
        response: { 202: JobAckSchema },
      },
    },
    async (_req, reply) => {
      const handle = pipeline.enqueueAutonomousScout();
      return reply.code(202).send({
        accepted: true,
        job: 'scout',
        job_id: handle.jobId,
        message:
          'Enqueued Auto-Scout website discovery (discovered sources will be ingested at a controlled pace)',
      });
    }
  );

  app.post(
    '/api/jobs/miniflux-sync',
    {
      schema: {
        tags: ['jobs', 'sources'],
        summary:
          'Sync subscribed Miniflux RSS feeds into sources (skipping/cleaning rejected tombstones) and reconcile unread entries',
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
        summary:
          'Self-heal feed center_coords and retry geocoding on active event/place/listing items missing location_coords',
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
}
