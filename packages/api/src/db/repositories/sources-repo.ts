import {
  normalizeIanaTimezone,
  type SourceDefaultEntityType,
  type SourceExtractionMode,
  type SourceType,
} from '@paintel/shared';
import type { DbPoolLike } from '../pool.js';

export interface SourceRow {
  id: number;
  name: string;
  url: string;
  source_type: SourceType;
  miniflux_feed_id: number | null;
  status: 'active' | 'paused' | 'rejected';
  is_verified_hub: boolean;
  auto_tags: string[];
  timezone_hint: string;
  region_hint: string | null;
  default_lat: number | null;
  default_lng: number | null;
  last_markdown_hash: string | null;
  consecutive_failures: number;
  first_failing_at?: string | null;
  empty_polls: number;
  poll_interval_mins: number | null;
  extraction_mode?: SourceExtractionMode;
  default_entity_type?: SourceDefaultEntityType;
  reject_reason?: string | null;
  last_polled_at?: string | null;
  created_at?: string;
}

export function mapSourceApiRow(r: Record<string, any>) {
  return {
    id: Number(r.id),
    name: String(r.name),
    url: String(r.url),
    source_type: r.source_type as SourceType,
    miniflux_feed_id:
      r.miniflux_feed_id !== null && r.miniflux_feed_id !== undefined
        ? Number(r.miniflux_feed_id)
        : null,
    status: r.status as 'active' | 'paused' | 'rejected',
    is_verified_hub: Boolean(r.is_verified_hub),
    auto_tags: r.auto_tags ?? [],
    timezone_hint: String(r.timezone_hint || 'America/Los_Angeles'),
    region_hint: r.region_hint ?? null,
    default_lat:
      r.default_lat !== null && r.default_lat !== undefined ? Number(r.default_lat) : null,
    default_lng:
      r.default_lng !== null && r.default_lng !== undefined ? Number(r.default_lng) : null,
    reject_reason: r.reject_reason ?? null,
    consecutive_failures: Number(r.consecutive_failures ?? 0),
    first_failing_at: r.first_failing_at ? new Date(r.first_failing_at).toISOString() : null,
    empty_polls: Number(r.empty_polls ?? 0),
    poll_interval_mins:
      r.poll_interval_mins !== null && r.poll_interval_mins !== undefined
        ? Number(r.poll_interval_mins)
        : null,
    extraction_mode: (r.extraction_mode === 'fast_rss'
      ? 'fast_rss'
      : 'llm_extract') as SourceExtractionMode,
    default_entity_type: (['article', 'media', 'discussion', 'listing'].includes(
      r.default_entity_type
    )
      ? r.default_entity_type
      : 'article') as SourceDefaultEntityType,
    last_polled_at: r.last_polled_at ? new Date(r.last_polled_at).toISOString() : null,
    created_at: new Date(r.created_at ?? Date.now()).toISOString(),
  };
}

export class SourcesRepository {
  constructor(private readonly pool: DbPoolLike) {}

  async listSources() {
    const res = await this.pool.query(
      `SELECT
         s.*,
         CASE WHEN s.default_coords IS NOT NULL THEN ST_Y(s.default_coords::geometry) ELSE NULL END AS default_lat,
         CASE WHEN s.default_coords IS NOT NULL THEN ST_X(s.default_coords::geometry) ELSE NULL END AS default_lng
       FROM sources s
       ORDER BY s.status ASC, s.name ASC`
    );
    return res.rows.map(mapSourceApiRow);
  }

  async lookupSourceById(sourceId: number): Promise<SourceRow | null> {
    const res = await this.pool.query<SourceRow>(
      `SELECT
         id, name, url, source_type, miniflux_feed_id, status, is_verified_hub,
         auto_tags, timezone_hint, region_hint,
         CASE WHEN default_coords IS NOT NULL THEN ST_Y(default_coords::geometry) ELSE NULL END AS default_lat,
         CASE WHEN default_coords IS NOT NULL THEN ST_X(default_coords::geometry) ELSE NULL END AS default_lng,
         last_markdown_hash, consecutive_failures, first_failing_at, empty_polls,
         poll_interval_mins, extraction_mode, default_entity_type
       FROM sources
       WHERE id = $1::int`,
      [sourceId]
    );
    if (res.rows.length === 0) return null;
    const src = res.rows[0];
    src.timezone_hint = normalizeIanaTimezone(src.timezone_hint, 'America/Los_Angeles');
    return src;
  }

  async getSourceBasicById(sourceId: number): Promise<{
    id: number;
    source_type: string;
    miniflux_feed_id: number | null;
  } | null> {
    const existing = await this.pool.query<{
      id: number;
      source_type: string;
      miniflux_feed_id: number | null;
    }>(`SELECT id, source_type, miniflux_feed_id FROM sources WHERE id = $1::int`, [sourceId]);
    return existing.rows[0] ?? null;
  }

  async upsertSource(params: {
    name: string;
    url: string;
    sourceType: SourceType;
    minifluxFeedId: number | null;
    autoTags: string[];
    timezoneHint: string;
    regionHint: string | null;
    defaultCoordsWkt: string | null;
    pollIntervalMins: number | null;
    extractionMode?: SourceExtractionMode;
    defaultEntityType?: SourceDefaultEntityType;
  }) {
    const extractionMode: SourceExtractionMode = params.extractionMode ?? 'llm_extract';
    const defaultEntityType: SourceDefaultEntityType = params.defaultEntityType ?? 'article';

    if (params.minifluxFeedId !== null) {
      const existingByMf = await this.pool.query<{ id: number; url: string }>(
        `SELECT id, url FROM sources WHERE miniflux_feed_id = $1::bigint LIMIT 1`,
        [params.minifluxFeedId]
      );
      if (existingByMf.rows.length > 0 && existingByMf.rows[0].url !== params.url) {
        const conflictUrl = await this.pool.query<{ id: number }>(
          `SELECT id FROM sources WHERE url = $1::text LIMIT 1`,
          [params.url]
        );
        if (conflictUrl.rows.length > 0) {
          await this.pool.query(
            `UPDATE sources SET miniflux_feed_id = NULL WHERE id = $1::int`,
            [existingByMf.rows[0].id]
          );
        } else {
          const moved = await this.pool.query(
            `UPDATE sources SET
               name = $2::text,
               url = $3::text,
               source_type = $4::text,
               auto_tags = $5::text[],
               timezone_hint = $6::text,
               region_hint = $7::text,
               default_coords = CASE WHEN $8::text IS NOT NULL THEN ST_GeogFromText($8::text)::geography ELSE NULL::geography END,
               poll_interval_mins = $9::int,
               extraction_mode = $10::text,
               default_entity_type = $11::text,
               status = 'active',
               reject_reason = NULL,
               consecutive_failures = 0,
               first_failing_at = NULL
             WHERE id = $1::int
             RETURNING *,
               CASE WHEN default_coords IS NOT NULL THEN ST_Y(default_coords::geometry) ELSE NULL END AS default_lat,
               CASE WHEN default_coords IS NOT NULL THEN ST_X(default_coords::geometry) ELSE NULL END AS default_lng`,
            [
              existingByMf.rows[0].id,
              params.name,
              params.url,
              params.sourceType,
              params.autoTags,
              params.timezoneHint,
              params.regionHint,
              params.defaultCoordsWkt,
              params.pollIntervalMins,
              extractionMode,
              defaultEntityType,
            ]
          );
          if (moved.rows[0]) {
            return mapSourceApiRow(moved.rows[0]);
          }
        }
      }
    }

    const res = await this.pool.query(
      `INSERT INTO sources (
         name, url, source_type, miniflux_feed_id, status, auto_tags,
         timezone_hint, region_hint, default_coords, poll_interval_mins,
         extraction_mode, default_entity_type
       ) VALUES (
         $1::text, $2::text, $3::text, $4::bigint, 'active', $5::text[],
         $6::text, $7::text, CASE WHEN $8::text IS NOT NULL THEN ST_GeogFromText($8::text)::geography ELSE NULL::geography END, $9::int,
         $10::text, $11::text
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
         extraction_mode = EXCLUDED.extraction_mode,
         default_entity_type = EXCLUDED.default_entity_type,
         status = 'active',
         reject_reason = NULL,
         consecutive_failures = 0,
         first_failing_at = NULL
       RETURNING *,
         CASE WHEN default_coords IS NOT NULL THEN ST_Y(default_coords::geometry) ELSE NULL END AS default_lat,
         CASE WHEN default_coords IS NOT NULL THEN ST_X(default_coords::geometry) ELSE NULL END AS default_lng`,
      [
        params.name,
        params.url,
        params.sourceType,
        params.minifluxFeedId,
        params.autoTags,
        params.timezoneHint,
        params.regionHint,
        params.defaultCoordsWkt,
        params.pollIntervalMins,
        extractionMode,
        defaultEntityType,
      ]
    );
    return mapSourceApiRow(res.rows[0]);
  }

  async patchSource(params: {
    sourceId: number;
    name: string | null;
    status: string | null;
    hasRejectReason: boolean;
    rejectReason: string | null;
    clearMinifluxId: boolean;
    autoTags: string[] | null;
    timezoneHint: string | null;
    hasRegionHint: boolean;
    regionHint: string | null;
    hasPollInterval: boolean;
    pollIntervalMins: number | null;
    isVerifiedHub: boolean | null;
    extractionMode?: SourceExtractionMode | null;
    defaultEntityType?: SourceDefaultEntityType | null;
    hasDefaultCoords?: boolean;
    defaultCoordsWkt?: string | null;
    url?: string | null;
  }) {
    const res = await this.pool.query(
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
         extraction_mode = COALESCE($14::text, extraction_mode),
         default_entity_type = COALESCE($15::text, default_entity_type),
         default_coords = CASE
           WHEN $16::boolean THEN (
             CASE WHEN $17::text IS NOT NULL THEN ST_GeogFromText($17::text)::geography ELSE NULL::geography END
           )
           ELSE default_coords
         END,
         url = COALESCE($18::text, url),
         consecutive_failures = CASE WHEN $3::text = 'active' THEN 0 ELSE consecutive_failures END,
         first_failing_at = CASE WHEN $3::text = 'active' THEN NULL ELSE first_failing_at END
       WHERE id = $1::int
       RETURNING *,
         CASE WHEN default_coords IS NOT NULL THEN ST_Y(default_coords::geometry) ELSE NULL END AS default_lat,
         CASE WHEN default_coords IS NOT NULL THEN ST_X(default_coords::geometry) ELSE NULL END AS default_lng`,
      [
        params.sourceId,
        params.name,
        params.status,
        params.hasRejectReason,
        params.rejectReason,
        params.clearMinifluxId,
        params.autoTags,
        params.timezoneHint,
        params.hasRegionHint,
        params.regionHint,
        params.hasPollInterval,
        params.pollIntervalMins,
        params.isVerifiedHub,
        params.extractionMode ?? null,
        params.defaultEntityType ?? null,
        Boolean(params.hasDefaultCoords),
        params.defaultCoordsWkt ?? null,
        params.url ?? null,
      ]
    );
    return res.rows[0] ? mapSourceApiRow(res.rows[0]) : null;
  }

  async listDueScrapeAndIcalSources(params: {
    forceAll: boolean;
    batchLimit: number;
    globalDefaultMins: number;
  }): Promise<SourceRow[]> {
    const res = await this.pool.query<SourceRow>(
      `SELECT
         id, name, url, source_type, miniflux_feed_id, status, is_verified_hub,
         auto_tags, timezone_hint, region_hint,
         CASE WHEN default_coords IS NOT NULL THEN ST_Y(default_coords::geometry) ELSE NULL END AS default_lat,
         CASE WHEN default_coords IS NOT NULL THEN ST_X(default_coords::geometry) ELSE NULL END AS default_lng,
         last_markdown_hash, consecutive_failures, first_failing_at, empty_polls,
         poll_interval_mins, extraction_mode, default_entity_type
       FROM sources
       WHERE status = 'active'
         AND (
           source_type IN ('scrape', 'ical', 'imap')
           OR (source_type = 'rss' AND poll_interval_mins IS NOT NULL)
         )
         AND (
           $1::boolean
           OR last_polled_at IS NULL
           OR last_polled_at <= NOW() - make_interval(
             mins => CASE
               WHEN consecutive_failures > 0 THEN
                 LEAST(360, COALESCE(poll_interval_mins, $3::int) * (power(2, LEAST(consecutive_failures, 6)))::int)
               ELSE
                 COALESCE(poll_interval_mins, $3::int)
             END
           )
         )
       ORDER BY last_polled_at ASC NULLS FIRST
       LIMIT $2::int`,
      [params.forceAll, params.batchLimit, params.globalDefaultMins]
    );
    return res.rows;
  }

  async recordPollFailure(params: {
    sourceId: number;
    consecutiveFailures: number;
    nextStatus: string;
    firstFailingAt: string;
  }): Promise<void> {
    await this.pool.query(
      `UPDATE sources
       SET consecutive_failures = $2::int,
           first_failing_at = COALESCE(first_failing_at, $4::timestamptz),
           status = $3::text,
           last_polled_at = NOW()
       WHERE id = $1::int`,
      [params.sourceId, params.consecutiveFailures, params.nextStatus, params.firstFailingAt]
    );
  }

  async recordPollSuccess(sourceId: number): Promise<void> {
    await this.pool.query(
      `UPDATE sources
       SET consecutive_failures = 0,
           first_failing_at = NULL,
           last_polled_at = NOW()
       WHERE id = $1::int`,
      [sourceId]
    );
  }

  async recordIcalPollSuccess(sourceId: number, candidateCount: number): Promise<void> {
    await this.pool.query(
      `UPDATE sources
       SET consecutive_failures = 0,
           first_failing_at = NULL,
           last_polled_at = NOW(),
           empty_polls = CASE WHEN $2::int = 0 THEN empty_polls + 1 ELSE 0 END
       WHERE id = $1::int`,
      [sourceId, candidateCount]
    );
  }

  async touchLastPolled(sourceId: number): Promise<void> {
    await this.pool.query(`UPDATE sources SET last_polled_at = NOW() WHERE id = $1::int`, [
      sourceId,
    ]);
  }
}
