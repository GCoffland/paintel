import { Type } from '@sinclair/typebox';
import {
  ApplyUpdateResponseSchema,
  ErrorResponseSchema,
  SystemUpdatesResponseSchema,
} from '../schemas/openapi.js';
import type { RouteContext } from './utils.js';

export function registerSystemRoutes(ctx: RouteContext): void {
  const { app, updater } = ctx;

  app.get(
    '/api/system/updates',
    {
      schema: {
        tags: ['System'],
        summary: 'Check installed paintel-api version and latest signed APT repository versions',
        querystring: Type.Object({
          refresh: Type.Optional(Type.Boolean()),
        }),
        response: {
          200: SystemUpdatesResponseSchema,
        },
      },
    },
    async (req) => {
      return updater.getStatus({ refresh: Boolean(req.query.refresh) });
    }
  );

  app.post(
    '/api/system/updates/apply',
    {
      schema: {
        tags: ['System'],
        summary: 'Trigger detached systemd APT self-update for paintel-api',
        response: {
          202: ApplyUpdateResponseSchema,
          409: ErrorResponseSchema,
        },
      },
    },
    async (_req, reply) => {
      try {
        const ack = await updater.triggerUpdate();
        return reply.code(202).send(ack);
      } catch (err) {
        const code = (err as Error & { statusCode?: number }).statusCode ?? 409;
        return reply.code(code as 409).send({
          error: 'UpdateUnavailable',
          message: (err as Error).message,
        });
      }
    }
  );
}
