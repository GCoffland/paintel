import { Type } from '@sinclair/typebox';
import { ErrorResponseSchema, JobAckSchema } from '../schemas/openapi.js';
import { verifyMinifluxHmac } from '../security/auth.js';
import type { MinifluxEntry } from '../services/external-clients.js';
import type { RouteContext } from './utils.js';

export function registerWebhooksRoutes(ctx: RouteContext): void {
  const { app, config, pipeline } = ctx;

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
      const rawBuf = (req as { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);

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
}
