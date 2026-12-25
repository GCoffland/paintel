import { randomInt } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import {
  ENTITY_TYPES,
  FeedStreamFilterSchema,
  expandEventOccurrences,
  formatFeedSeedEmbedInput,
  slugifyTitle,
  toPgHalfvecLiteral,
} from '@paintel/shared';
import {
  CalendarResponseSchema,
  DismissBatchBodySchema,
  DismissBatchResponseSchema,
  ErrorResponseSchema,
  FeedItemsResponseSchema,
  FeedSchema,
  FilterFunnelResponseSchema,
  MapResponseSchema,
  ReactBodySchema,
  ReactResponseSchema,
  UpsertFeedBodySchema,
} from '../schemas/openapi.js';
import {
  compileCalendarEventsSql,
  compileFeedFilterCountsSql,
  compileFeedStreamSql,
  compileFilterFunnelSql,
} from '../services/feed-sql.js';
import { normalizeAddressKey, normalizeCoordinates } from '../services/geocoder/index.js';
import { generateIcsForEvent } from '../workers/pipeline-helpers.js';
import {
  normalizeCustomRules,
  safeStr,
  safeStrArray,
  type RouteContext,
} from './utils.js';

const DEFAULT_FEED_RADIUS_MILES = 20;

export function registerFeedsRoutes(ctx: RouteContext): void {
  const { app, pool, repos, pipeline } = ctx;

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
      return repos.feeds.listFeeds();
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
          // self-healer will backfill when Ollama recovers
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
          req.log.warn(
            { err, centerName },
            'Geocoding center_name failed; saving feed without coordinates'
          );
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

      const created = await repos.feeds.createFeed({
        slug,
        name: feedName,
        allowedTypes: b.allowed_types ?? [...ENTITY_TYPES],
        includeSourceIds: b.include_source_ids ?? [],
        excludeSourceIds: b.exclude_source_ids ?? [],
        requireAllTags: safeStrArray(b.require_all_tags),
        requireAnyTags: safeStrArray(b.require_any_tags),
        excludeTags: b.exclude_tags !== undefined ? safeStrArray(b.exclude_tags) : ['nsfw'],
        requireAnyKeywords: safeStrArray(b.require_any_keywords),
        requireAllKeywords: safeStrArray(b.require_all_keywords),
        excludeKeywords: safeStrArray(b.exclude_keywords),
        centerName,
        centerWkt,
        radiusMiles: effectiveRadius,
        includeRemote: b.include_remote ?? true,
        maxPrice: b.max_price ?? null,
        allowUnpriced: b.allow_unpriced ?? true,
        onlyFree: b.only_free ?? false,
        maxAgeDays: b.max_age_days === undefined ? 21 : b.max_age_days,
        seedTopics,
        seedEmbeddingLiteral: seedEmbedLit,
        customRules,
        autoScout: b.auto_scout ?? true,
        pushNotify: b.push_notify ?? false,
        pushMinProb: b.push_min_prob ?? 0.7,
        isActive: b.is_active ?? true,
      });

      if (customRules.length > 0 || b.push_notify) {
        void pipeline.syncFeedRules(created.id);
      }

      return reply.code(201).send(created);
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

      const existingFeed = await repos.feeds.getExistingFeedCenterBySlug(slug);
      if (!existingFeed) {
        return reply.code(404).send({ error: 'NotFound', message: `Feed "${slug}" not found` });
      }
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
        centerNameChanged && isEchoedExistingCoords ? null : explicitCoords;

      if (centerName && resolvedCenter === null) {
        try {
          const geo = await pipeline.geocoder.geocode({
            locationAddress: centerName,
            locationName: centerName,
          });
          resolvedCenter = normalizeCoordinates(geo.lat, geo.lng);
        } catch (err) {
          req.log.warn(
            { err, centerName },
            'Geocoding center_name failed; updating feed without coordinates'
          );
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

      const updated = await repos.feeds.updateFeed({
        slug,
        name: feedName,
        allowedTypes: b.allowed_types ?? null,
        includeSourceIds: b.include_source_ids ?? null,
        excludeSourceIds: b.exclude_source_ids ?? null,
        requireAllTags:
          b.require_all_tags !== undefined ? safeStrArray(b.require_all_tags) : null,
        requireAnyTags:
          b.require_any_tags !== undefined ? safeStrArray(b.require_any_tags) : null,
        excludeTags: b.exclude_tags !== undefined ? safeStrArray(b.exclude_tags) : null,
        requireAnyKeywords:
          b.require_any_keywords !== undefined ? safeStrArray(b.require_any_keywords) : null,
        requireAllKeywords:
          b.require_all_keywords !== undefined ? safeStrArray(b.require_all_keywords) : null,
        excludeKeywords:
          b.exclude_keywords !== undefined ? safeStrArray(b.exclude_keywords) : null,
        centerName,
        centerWkt,
        radiusMiles: effectiveRadius,
        includeRemote: b.include_remote ?? null,
        maxPrice: b.max_price ?? null,
        allowUnpriced: b.allow_unpriced ?? null,
        onlyFree: b.only_free ?? null,
        maxAgeDays: b.max_age_days === undefined ? 21 : b.max_age_days,
        seedTopics,
        seedEmbeddingLiteral: seedEmbedLit,
        customRules,
        autoScout: b.auto_scout ?? null,
        pushNotify: b.push_notify ?? null,
        pushMinProb: b.push_min_prob ?? null,
        isActive: b.is_active ?? null,
      });

      if (!updated) {
        return reply.code(404).send({ error: 'NotFound', message: `Feed "${slug}" not found` });
      }
      if (customRules.length > 0 || updated.push_notify) {
        void pipeline.syncFeedRules(updated.id);
      }
      return updated;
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
      const deleted = await repos.feeds.deleteFeedBySlug(req.params.slug);
      if (!deleted) {
        return reply
          .code(404)
          .send({ error: 'NotFound', message: `Feed "${req.params.slug}" not found` });
      }
      return { deleted: true, slug: req.params.slug };
    }
  );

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
      const loaded = await repos.feeds.loadFeedWithPrototypesBySlug(req.params.slug);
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
          source_id: r.source_id !== null && r.source_id !== undefined ? Number(r.source_id) : null,
          sources: Array.isArray(r.item_sources_json)
            ? r.item_sources_json.map((s: any) => ({
                id: Number(s.id),
                name: String(s.name),
              }))
            : [],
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
            z_source: Number(r.z_source ?? 0),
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
      const loaded = await repos.feeds.loadFeedWithPrototypesBySlug(req.params.slug);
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
          after_sources: Number(row.after_sources ?? row.after_types ?? 0),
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
        summary:
          'Expand event RRULE occurrences server-side for Week/Month calendar view + Unscheduled tray',
        params: Type.Object({ slug: Type.String() }),
        querystring: Type.Object({
          view_start: Type.Optional(Type.String()),
          view_end: Type.Optional(Type.String()),
        }),
        response: { 200: CalendarResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const loaded = await repos.feeds.loadFeedWithPrototypesBySlug(req.params.slug);
      if (!loaded) {
        return reply
          .code(404)
          .send({ error: 'NotFound', message: `Feed "${req.params.slug}" not found` });
      }

      const now = new Date();
      const viewStart =
        req.query.view_start || new Date(now.getTime() - 7 * 86_400_000).toISOString();
      const viewEnd =
        req.query.view_end || new Date(now.getTime() + 35 * 86_400_000).toISOString();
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
            price: rOrNullNumber(row.price),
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
          price: rOrNullNumber(r.price),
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
      const r = await repos.items.getEventForIcs(req.params.id);
      if (!r) {
        return reply
          .code(404)
          .send({ error: 'NotFound', message: 'Scheduled event item not found' });
      }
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
      const loaded = await repos.feeds.loadFeedWithPrototypesBySlug(req.params.slug);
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
          price: rOrNullNumber(r.price),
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

  app.post(
    '/api/feeds/:slug/dismiss-batch',
    {
      schema: {
        tags: ['feeds'],
        summary:
          'Batch-dismiss visible unvoted cards on a feed (sets is_dismissed = true with reaction = null and 0 taste impact)',
        params: Type.Object({ slug: Type.String() }),
        body: DismissBatchBodySchema,
        response: { 200: DismissBatchResponseSchema, 404: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const { slug } = req.params;
      const feedId = await repos.feeds.findFeedIdBySlug(slug);
      if (feedId === null) {
        return reply.code(404).send({ error: 'NotFound', message: `Feed "${slug}" not found` });
      }

      const dismissedIds = await repos.interactions.dismissBatch(feedId, req.body.item_ids);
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
      const feedId = await repos.feeds.findFeedIdBySlug(slug);
      if (feedId === null) {
        return reply.code(404).send({ error: 'NotFound', message: `Feed "${slug}" not found` });
      }

      return repos.interactions.applyReactionTransaction({
        feedId,
        feedSlug: slug,
        itemId,
        inputReaction: req.body.reaction,
      });
    }
  );
}

function rOrNullNumber(val: unknown): number | null {
  return val !== null && val !== undefined ? Number(val) : null;
}
