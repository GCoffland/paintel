import { Type } from '@sinclair/typebox';
import {
  canonicalizeImapSourceUrl,
  canonicalizeUrl,
  normalizeIanaTimezone,
  type SourceType,
} from '@paintel/shared';
import {
  CreateSourceBodySchema,
  ErrorResponseSchema,
  ImportOpmlResponseSchema,
  JobAckSchema,
  PatchSourceBodySchema,
  SourceSchema,
} from '../schemas/openapi.js';
import { normalizeAddressKey, normalizeCoordinates } from '../services/geocoder/index.js';
import { safeStr, safeStrArray, type RouteContext } from './utils.js';

export function registerSourcesRoutes(ctx: RouteContext): void {
  const { app, config, repos, pipeline } = ctx;

  app.get(
    '/api/sources',
    {
      schema: {
        tags: ['sources'],
        summary: 'List all scrape, RSS, iCal, and IMAP sources (including tombstones)',
        response: { 200: Type.Array(SourceSchema) },
      },
    },
    async () => {
      return repos.sources.listSources();
    }
  );

  app.post(
    '/api/sources',
    {
      schema: {
        tags: ['sources'],
        summary:
          'Register a new scrape, RSS, iCal, or IMAP email label source (supports headless Miniflux auto-discovery)',
        body: CreateSourceBodySchema,
        response: { 201: SourceSchema, 400: ErrorResponseSchema },
      },
    },
    async (req, reply) => {
      const b = req.body;
      const rawTrimmed = safeStr(b.url);
      const requestedMode = b.source_type ?? 'auto';
      const isImapRequested = requestedMode === 'imap' || /^imaps?:\/\//i.test(rawTrimmed);

      let resolvedType: SourceType = 'scrape';
      let finalUrl = '';
      let mfId: number | null = null;

      if (isImapRequested) {
        const canonImap = canonicalizeImapSourceUrl(rawTrimmed);
        if (!canonImap) {
          return reply.code(400).send({
            error: 'BadRequest',
            message: 'Invalid IMAP mailbox label or imap://<mailbox-path>',
          });
        }
        resolvedType = 'imap';
        finalUrl = canonImap;
      } else {
        const isWebcal = /^webcals?:\/\//i.test(rawTrimmed);
        const httpNormalizedUrl = isWebcal
          ? rawTrimmed.replace(/^webcals?:\/\//i, 'https://')
          : rawTrimmed;

        const canonUrl = canonicalizeUrl(httpNormalizedUrl);
        if (!canonUrl) {
          return reply.code(400).send({ error: 'BadRequest', message: 'Invalid http/https URL' });
        }

        const looksLikeIcs = isWebcal || /\.ics$/i.test(new URL(canonUrl).pathname);
        finalUrl = canonUrl;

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
      }

      const tz = normalizeIanaTimezone(b.timezone_hint, 'America/Los_Angeles');
      const regionHint = safeStr(b.region_hint) || null;
      let resolvedDefaultCoords = normalizeCoordinates(b.default_lat, b.default_lng);
      if (regionHint && resolvedDefaultCoords === null) {
        try {
          const geo = await pipeline.geocoder.geocode({
            locationAddress: regionHint,
            locationName: regionHint,
          });
          resolvedDefaultCoords = normalizeCoordinates(geo.lat, geo.lng);
        } catch (err) {
          req.log.warn(
            { err, regionHint },
            'Geocoding source region_hint failed; saving source without default_coords'
          );
        }
      }
      const coordsWkt = resolvedDefaultCoords
        ? `POINT(${resolvedDefaultCoords.lng} ${resolvedDefaultCoords.lat})`
        : null;

      const savedRow = await repos.sources.upsertSource({
        name: safeStr(b.name),
        url: finalUrl,
        sourceType: resolvedType,
        minifluxFeedId: mfId,
        autoTags: safeStrArray(b.auto_tags),
        timezoneHint: tz,
        regionHint,
        defaultCoordsWkt: coordsWkt,
        pollIntervalMins: b.poll_interval_mins ?? null,
        extractionMode: b.extraction_mode ?? 'llm_extract',
        defaultEntityType: b.default_entity_type ?? 'article',
      });

      if (resolvedType === 'rss' && mfId !== null && savedRow) {
        void pipeline.enqueuePollSingleSource(
          {
            id: savedRow.id,
            name: savedRow.name,
            url: savedRow.url,
            source_type: 'rss',
            miniflux_feed_id: Number(mfId),
            status: 'active',
            is_verified_hub: savedRow.is_verified_hub,
            auto_tags: savedRow.auto_tags,
            timezone_hint: tz,
            region_hint: savedRow.region_hint,
            default_lat: savedRow.default_lat,
            default_lng: savedRow.default_lng,
            last_markdown_hash: null,
            consecutive_failures: 0,
            first_failing_at: null,
            empty_polls: 0,
            poll_interval_mins: savedRow.poll_interval_mins,
            extraction_mode: savedRow.extraction_mode,
            default_entity_type: savedRow.default_entity_type,
          },
          { skipMinifluxRefresh: true }
        );
      }

      return reply.code(201).send(savedRow);
    }
  );

  app.post(
    '/api/sources/import-opml',
    {
      schema: {
        tags: ['sources', 'jobs'],
        summary:
          'Import OPML XML into headless Miniflux (POST /v1/import) and immediately sync subscribed feeds & unread entries',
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
        summary:
          'Update or pause/reject a source (re-geocodes default_coords on region_hint changes and 2-way syncs headless Miniflux)',
        params: Type.Object({ id: Type.Integer({ minimum: 1 }) }),
        body: PatchSourceBodySchema,
        response: {
          200: SourceSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
        },
      },
    },
    async (req, reply) => {
      const sourceId = req.params.id;
      const b = req.body;

      const cur = await repos.sources.getSourceBasicById(sourceId);
      if (!cur) {
        return reply.code(404).send({ error: 'NotFound', message: 'Source not found' });
      }

      let nextUrl: string | null = null;
      if (b.url !== undefined) {
        const trimmedUrl = safeStr(b.url);
        if (cur.source_type === 'imap') {
          nextUrl = canonicalizeImapSourceUrl(trimmedUrl);
          if (!nextUrl) {
            return reply.code(400).send({
              error: 'BadRequest',
              message: 'Invalid IMAP mailbox label or imap://<mailbox-path>',
            });
          }
        } else {
          const isWebcal = /^webcals?:\/\//i.test(trimmedUrl);
          const httpNormalized = isWebcal
            ? trimmedUrl.replace(/^webcals?:\/\//i, 'https://')
            : trimmedUrl;
          nextUrl = canonicalizeUrl(httpNormalized);
          if (!nextUrl) {
            return reply.code(400).send({
              error: 'BadRequest',
              message: 'Invalid http/https URL',
            });
          }
        }
      }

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

      const hasRegionHint = b.region_hint !== undefined;
      const nextRegionHint = hasRegionHint ? safeStr(b.region_hint) || null : null;
      const hasExplicitCoords = b.default_lat !== undefined || b.default_lng !== undefined;

      let hasDefaultCoords = false;
      let defaultCoordsWkt: string | null = null;

      if (hasRegionHint || hasExplicitCoords) {
        const fullCur = await repos.sources.lookupSourceById(sourceId).catch(() => null);
        const existingCoords = normalizeCoordinates(
          fullCur?.default_lat ?? null,
          fullCur?.default_lng ?? null
        );
        const explicitCoords = normalizeCoordinates(b.default_lat, b.default_lng);

        if (hasRegionHint && nextRegionHint === null && !hasExplicitCoords) {
          hasDefaultCoords = true;
          defaultCoordsWkt = null;
        } else if (hasRegionHint && nextRegionHint !== null) {
          const regionChanged =
            normalizeAddressKey(nextRegionHint) !==
            normalizeAddressKey(fullCur?.region_hint ?? '');
          const isEchoedExistingCoords = Boolean(
            explicitCoords &&
              existingCoords &&
              Math.abs(explicitCoords.lat - existingCoords.lat) < 1e-6 &&
              Math.abs(explicitCoords.lng - existingCoords.lng) < 1e-6
          );
          let resolved = regionChanged && isEchoedExistingCoords ? null : explicitCoords;

          if (resolved !== null) {
            hasDefaultCoords = true;
            defaultCoordsWkt = `POINT(${resolved.lng} ${resolved.lat})`;
          } else if (regionChanged || existingCoords === null) {
            hasDefaultCoords = true;
            try {
              const geo = await pipeline.geocoder.geocode({
                locationAddress: nextRegionHint,
                locationName: nextRegionHint,
              });
              resolved = normalizeCoordinates(geo.lat, geo.lng);
              defaultCoordsWkt = resolved ? `POINT(${resolved.lng} ${resolved.lat})` : null;
            } catch (err) {
              req.log.warn(
                { err, nextRegionHint },
                'Geocoding updated region_hint failed; keeping existing default_coords'
              );
              hasDefaultCoords = false;
            }
          }
        } else if (hasExplicitCoords) {
          hasDefaultCoords = true;
          defaultCoordsWkt = explicitCoords
            ? `POINT(${explicitCoords.lng} ${explicitCoords.lat})`
            : null;
        }
      }

      const updated = await repos.sources.patchSource({
        sourceId,
        name: safeStr(b.name) || null,
        url: nextUrl,
        status: b.status ?? null,
        hasRejectReason: b.reject_reason !== undefined,
        rejectReason: b.reject_reason ?? null,
        clearMinifluxId,
        autoTags: b.auto_tags !== undefined ? safeStrArray(b.auto_tags) : null,
        timezoneHint: tz,
        hasRegionHint,
        regionHint: nextRegionHint,
        hasPollInterval: b.poll_interval_mins !== undefined,
        pollIntervalMins: b.poll_interval_mins ?? null,
        isVerifiedHub: b.is_verified_hub ?? null,
        extractionMode: b.extraction_mode ?? null,
        defaultEntityType: b.default_entity_type ?? null,
        hasDefaultCoords,
        defaultCoordsWkt,
      });

      if (!updated) {
        return reply.code(404).send({ error: 'NotFound', message: 'Source not found' });
      }
      return updated;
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
}
