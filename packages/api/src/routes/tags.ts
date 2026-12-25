import { Type } from '@sinclair/typebox';
import { formatTagEmbedInput, slugifyTitle, toPgHalfvecLiteral } from '@paintel/shared';
import {
  CreateTagBodySchema,
  ErrorResponseSchema,
  TagSchema,
} from '../schemas/openapi.js';
import { safeStr, type RouteContext } from './utils.js';

export function registerTagsRoutes(ctx: RouteContext): void {
  const { app, repos, pipeline } = ctx;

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
      return repos.tags.listTagsWithCounts();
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

      const saved = await repos.tags.upsertTag({
        slug,
        name,
        definition,
        embeddingLiteral: embedLit,
      });

      if (embedLit) {
        void pipeline.backfillTagRetroactive({
          slug,
          name,
          definition,
          embeddingLiteral: embedLit,
        });
      }

      return reply.code(201).send(saved);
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
      const deleted = await repos.tags.deleteTagAndCleanReferences(slug);
      if (!deleted) {
        return reply.code(404).send({ error: 'NotFound', message: `Tag "${slug}" not found` });
      }
      return { deleted: true, slug };
    }
  );
}
