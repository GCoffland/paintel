import {
  formatFeedSeedEmbedInput,
  formatItemEmbedInput,
  formatTagEmbedInput,
  toPgHalfvecLiteral,
  type EntityType,
  type ItemAttributes,
} from '@paintel/shared';
import { normalizeCoordinates } from '../services/geocoder/index.js';
import { syncMinifluxFeedsAndUnreadInternal } from './ingestors/rss-ingestor.js';
import { isAbortError, type JobExecutionContext } from './job-manager.js';
import type { WorkerDeps } from './types.js';

export async function selfHealFeedCenterCoords(
  deps: WorkerDeps,
  signal?: AbortSignal
): Promise<number> {
  const res = await deps.pool.query<{
    id: number;
    slug: string;
    center_name: string;
    is_zero_coords: boolean;
  }>(
    `SELECT
       id,
       slug,
       center_name,
       (
         center_coords IS NOT NULL
         AND ABS(ST_X(center_coords::geometry)) < 1e-6
         AND ABS(ST_Y(center_coords::geometry)) < 1e-6
       ) AS is_zero_coords
     FROM feeds
     WHERE center_name IS NOT NULL
       AND btrim(center_name) <> ''
       AND (
         center_coords IS NULL
         OR (
           ABS(ST_X(center_coords::geometry)) < 1e-6
           AND ABS(ST_Y(center_coords::geometry)) < 1e-6
         )
       )`
  );

  let healed = 0;
  for (const row of res.rows) {
    const geo = await deps.geocoder.geocode(
      {
        locationAddress: row.center_name,
        locationName: row.center_name,
      },
      signal
    );
    const valid = normalizeCoordinates(geo.lat, geo.lng);
    if (valid) {
      const wkt = `POINT(${valid.lng} ${valid.lat})`;
      await deps.pool.query(
        `UPDATE feeds
         SET center_coords = ST_GeogFromText($2::text)::geography
         WHERE id = $1::int`,
        [row.id, wkt]
      );
      healed += 1;
    } else if (row.is_zero_coords) {
      await deps.pool.query(
        `UPDATE feeds
         SET center_coords = NULL
         WHERE id = $1::int`,
        [row.id]
      );
    }
  }

  if (healed > 0) {
    await deps.repos.logs.insertLog({
      stage: 'geocode',
      level: 'info',
      items_in: res.rows.length,
      items_out: healed,
      message: `Self-healed center_coords for ${healed} feed(s) via ${deps.geocoder.provider.name}`,
    });
  }
  return healed;
}

export async function backfillMissingItemGeocodesInternal(
  deps: WorkerDeps,
  ctx?: JobExecutionContext,
  limit = 25
): Promise<number> {
  ctx?.throwIfAborted();
  const startMs = Date.now();
  const candidates = await deps.pool.query<{
    id: number;
    entity_type: EntityType;
    location_name: string | null;
    location_address: string;
    region_hint: string | null;
    default_lat: number | null;
    default_lng: number | null;
  }>(
    `SELECT
       i.id,
       i.entity_type,
       i.location_name,
       i.location_address,
       s.region_hint,
       CASE WHEN s.default_coords IS NOT NULL THEN ST_Y(s.default_coords::geometry) ELSE NULL END AS default_lat,
       CASE WHEN s.default_coords IS NOT NULL THEN ST_X(s.default_coords::geometry) ELSE NULL END AS default_lng
     FROM items i
     LEFT JOIN sources s ON s.id = i.source_id
     WHERE i.entity_type IN ('event', 'place', 'listing')
       AND i.location_address IS NOT NULL
       AND btrim(i.location_address) <> ''
       AND i.location_coords IS NULL
       AND (i.expires_at IS NULL OR i.expires_at > NOW())
     ORDER BY i.id DESC
     LIMIT $1::int`,
    [limit]
  );

  let updated = 0;
  for (let i = 0; i < candidates.rows.length; i++) {
    ctx?.throwIfAborted();
    const row = candidates.rows[i];
    ctx?.update({
      current_step: `Backfilling geocode (${i + 1}/${candidates.rows.length}) via ${deps.geocoder.provider.name}: ${row.location_address.slice(0, 64)}`,
      progress_current: i + 1,
      progress_total: candidates.rows.length,
      uses_gpu: false,
    });

    const geo = await deps.geocoder.geocode(
      {
        locationAddress: row.location_address,
        locationName: row.location_name,
        regionHint: row.region_hint,
        defaultLat: row.default_lat,
        defaultLng: row.default_lng,
      },
      ctx?.signal
    );
    const valid = normalizeCoordinates(geo.lat, geo.lng);
    if (valid && !geo.approxLocation) {
      const wkt = `POINT(${valid.lng} ${valid.lat})`;
      await deps.pool.query(
        `UPDATE items
         SET location_coords = ST_GeogFromText($2::text)::geography
         WHERE id = $1::bigint`,
        [row.id, wkt]
      );
      updated += 1;
    }
  }

  if (updated > 0) {
    await deps.repos.logs.insertLog({
      stage: 'geocode',
      level: 'info',
      items_in: candidates.rows.length,
      items_out: updated,
      duration_ms: Date.now() - startMs,
      message: `Backfilled coordinates for ${updated}/${candidates.rows.length} item(s) via ${deps.geocoder.provider.name}`,
    });
  }
  return updated;
}

export async function reconcileMinifluxAndSelfHealInternal(
  deps: WorkerDeps,
  ctx: JobExecutionContext,
  options?: { skipFeedListSync?: boolean }
): Promise<string> {
  const startMs = Date.now();
  let reconciledCount = 0;
  let importedFeedsCount = 0;

  try {
    const mfSync = await syncMinifluxFeedsAndUnreadInternal(deps, ctx, options);
    reconciledCount = mfSync.ingestedEntries;
    importedFeedsCount = mfSync.importedFeeds;
  } catch (err) {
    if (isAbortError(err)) throw err;
    await deps.repos.logs.insertLog({
      stage: 'sync',
      level: 'warn',
      message: `Miniflux hourly reconcile skipped: ${(err as Error).message}`,
    });
  }

  let healedCount = 0;
  try {
    ctx.throwIfAborted();
    const nullTags = await deps.pool.query<{
      slug: string;
      name: string;
      definition: string;
    }>(`SELECT slug, name, definition FROM tags WHERE tag_embedding IS NULL LIMIT 50`);
    if (nullTags.rows.length > 0) {
      ctx.update({
        current_step: `Self-healing ${nullTags.rows.length} missing tag embeddings (${deps.config.ollamaEmbedModel})`,
        uses_gpu: true,
      });
      const vecs = await deps.ollama.embedBatch(
        nullTags.rows.map((t) => formatTagEmbedInput(t)),
        ctx.signal
      );
      for (let i = 0; i < nullTags.rows.length; i++) {
        await deps.pool.query(
          `UPDATE tags SET tag_embedding = $2::halfvec(1024) WHERE slug = $1::text`,
          [nullTags.rows[i].slug, toPgHalfvecLiteral(vecs[i])]
        );
        healedCount++;
      }
    }

    ctx.throwIfAborted();
    const nullFeeds = await deps.pool.query<{ id: number; seed_topics: string[] }>(
      `SELECT id, seed_topics FROM feeds WHERE seed_embedding IS NULL AND cardinality(seed_topics) > 0 LIMIT 50`
    );
    if (nullFeeds.rows.length > 0) {
      ctx.update({
        current_step: `Self-healing ${nullFeeds.rows.length} missing feed topic embeddings (${deps.config.ollamaEmbedModel})`,
        uses_gpu: true,
      });
      const vecs = await deps.ollama.embedBatch(
        nullFeeds.rows.map((f) => formatFeedSeedEmbedInput(f.seed_topics)),
        ctx.signal
      );
      for (let i = 0; i < nullFeeds.rows.length; i++) {
        await deps.pool.query(
          `UPDATE feeds SET seed_embedding = $2::halfvec(1024) WHERE id = $1::int`,
          [nullFeeds.rows[i].id, toPgHalfvecLiteral(vecs[i])]
        );
        healedCount++;
      }
    }

    ctx.throwIfAborted();
    const nullItems = await deps.pool.query<{
      id: number;
      entity_type: EntityType;
      title: string;
      summary: string | null;
      location_name: string | null;
      tags: string[];
      attributes: ItemAttributes;
    }>(
      `SELECT id, entity_type, title, summary, location_name, tags, attributes
       FROM items
       WHERE embedding IS NULL AND (expires_at IS NULL OR expires_at > NOW())
       ORDER BY id DESC
       LIMIT 50`
    );
    if (nullItems.rows.length > 0) {
      ctx.update({
        current_step: `Self-healing ${nullItems.rows.length} missing item embeddings (${deps.config.ollamaEmbedModel})`,
        uses_gpu: true,
      });
      const vecs = await deps.ollama.embedBatch(
        nullItems.rows.map((it) => formatItemEmbedInput(it)),
        ctx.signal
      );
      for (let i = 0; i < nullItems.rows.length; i++) {
        await deps.pool.query(
          `UPDATE items SET embedding = $2::halfvec(1024) WHERE id = $1::bigint`,
          [nullItems.rows[i].id, toPgHalfvecLiteral(vecs[i])]
        );
        healedCount++;
      }
    }

    if (healedCount > 0) {
      await deps.repos.logs.insertLog({
        stage: 'embed',
        level: 'info',
        items_in: healedCount,
        items_out: healedCount,
        duration_ms: Date.now() - startMs,
        message: `Hourly self-healer embedded ${healedCount} NULL rows`,
      });
    }
  } catch (err) {
    if (isAbortError(err)) throw err;
    await deps.repos.logs.insertLog({
      stage: 'embed',
      level: 'warn',
      duration_ms: Date.now() - startMs,
      message: `Self-healer embed pass failed: ${(err as Error).message}`,
    });
  }

  let healedFeedsGeo = 0;
  let backfilledItemsGeo = 0;
  try {
    ctx.throwIfAborted();
    healedFeedsGeo = await selfHealFeedCenterCoords(deps, ctx.signal);
    backfilledItemsGeo = await backfillMissingItemGeocodesInternal(deps, ctx, 25);
  } catch (err) {
    if (isAbortError(err)) throw err;
    await deps.repos.logs.insertLog({
      stage: 'geocode',
      level: 'warn',
      duration_ms: Date.now() - startMs,
      message: `Self-healer geocode backfill failed: ${(err as Error).message}`,
    });
  }

  return `Imported ${importedFeedsCount} RSS feed(s), reconciled ${reconciledCount} RSS item(s), healed ${healedCount} embedding(s), geocoded ${healedFeedsGeo} feed(s) & ${backfilledItemsGeo} item(s)`;
}

export async function runNightlyGcInternal(
  deps: WorkerDeps,
  ctx: JobExecutionContext
): Promise<string> {
  ctx.throwIfAborted();
  const startMs = Date.now();
  const delItems = await deps.pool.query(
    `DELETE FROM items i
     WHERE i.expires_at < NOW() - INTERVAL '24 hours'
       AND NOT EXISTS (SELECT 1 FROM bookmarks b WHERE b.item_id = i.id)
       AND NOT EXISTS (SELECT 1 FROM feed_interactions fi WHERE fi.item_id = i.id AND fi.reaction IS NOT NULL)`
  );

  const trimRaw = await deps.pool.query(
    `UPDATE items i
     SET raw_text = NULL
     WHERE i.expires_at < NOW() - INTERVAL '24 hours'
       AND i.raw_text IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM bookmarks b WHERE b.item_id = i.id)`
  );

  const delRules = await deps.pool.query(
    `DELETE FROM rule_verifications rv
     WHERE NOT EXISTS (
       SELECT 1
       FROM feeds f, jsonb_array_elements(f.custom_rules) r
       WHERE r->>'rule_hash' = rv.rule_hash
     )`
  );

  const delSeen = await deps.pool.query(
    `DELETE FROM seen_urls
     WHERE last_seen_at < NOW() - INTERVAL '365 days'
       AND canonical_item_id IS NULL`
  );

  const delLogs = await deps.pool.query(
    `DELETE FROM pipeline_logs
     WHERE created_at < NOW() - INTERVAL '7 days'`
  );

  await deps.repos.logs.insertLog({
    stage: 'gc',
    level: 'info',
    items_out: delItems.rowCount ?? 0,
    duration_ms: Date.now() - startMs,
    message: 'Nightly 3:30 AM GC completed',
    details: {
      deleted_items: delItems.rowCount ?? 0,
      trimmed_raw_text: trimRaw.rowCount ?? 0,
      deleted_orphan_rules: delRules.rowCount ?? 0,
      deleted_stale_seen_urls: delSeen.rowCount ?? 0,
      deleted_old_logs: delLogs.rowCount ?? 0,
    },
  });

  return `Deleted ${delItems.rowCount ?? 0} expired item(s), pruned ${delLogs.rowCount ?? 0} old log(s)`;
}
