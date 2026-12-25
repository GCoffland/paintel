import { Type } from '@sinclair/typebox';
import {
  BookmarkItemSchema,
  ErrorResponseSchema,
  PatchBookmarkBodySchema,
  UpsertBookmarkBodySchema,
} from '../schemas/openapi.js';
import { safeStr, type RouteContext } from './utils.js';

export function registerBookmarksRoutes(ctx: RouteContext): void {
  const { app, repos } = ctx;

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
      return repos.bookmarks.listBookmarks(folder);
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
          200: Type.Object({
            item_id: Type.Number(),
            folder: Type.String(),
            note: Type.Union([Type.String(), Type.Null()]),
          }),
        },
      },
    },
    async (req) => {
      const folder = safeStr(req.body.folder) || 'Saved';
      const note = req.body.note ?? null;
      return repos.bookmarks.upsertBookmark(req.body.item_id, folder, note);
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
          200: Type.Object({
            item_id: Type.Number(),
            folder: Type.String(),
            note: Type.Union([Type.String(), Type.Null()]),
          }),
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const updated = await repos.bookmarks.patchBookmark({
        itemId: req.params.itemId,
        folder: safeStr(req.body.folder) || null,
        hasNoteField: req.body.note !== undefined,
        note: req.body.note ?? null,
      });
      if (!updated) {
        return reply.code(404).send({ error: 'NotFound', message: 'Bookmark not found' });
      }
      return updated;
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
      await repos.bookmarks.deleteBookmark(req.params.itemId);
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
      await repos.bookmarks.deleteBookmark(req.query.item_id);
      return { deleted: true, item_id: req.query.item_id };
    }
  );
}
