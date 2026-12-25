import { ENTITY_TYPES, type CustomRule, type EntityType } from '@paintel/shared';
import type { FeedRowForQuery, SqlPrototypeParam } from '../../services/feed-sql.js';
import { normalizeCoordinates } from '../../services/geocoder/index.js';
import type { DbPoolLike } from '../pool.js';

export interface LoadedFeedWithPrototypes {
  feed: FeedRowForQuery & {
    center_name: string | null;
    center_lat: number | null;
    center_lng: number | null;
  };
  posProtos: SqlPrototypeParam[];
  negProtos: SqlPrototypeParam[];
}

function normalizeSourceIdsArray(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  return Array.from(
    new Set(
      raw
        .map((v) => Number(v))
        .filter((n) => Number.isInteger(n) && n > 0)
    )
  );
}

export function mapFeedApiRow(r: Record<string, any>) {
  const validCenter = normalizeCoordinates(r.center_lat, r.center_lng);
  return {
    id: Number(r.id),
    slug: String(r.slug),
    name: String(r.name),
    allowed_types: r.allowed_types ?? [...ENTITY_TYPES],
    include_source_ids: normalizeSourceIdsArray(r.include_source_ids),
    exclude_source_ids: normalizeSourceIdsArray(r.exclude_source_ids),
    require_all_tags: r.require_all_tags ?? [],
    require_any_tags: r.require_any_tags ?? [],
    exclude_tags: r.exclude_tags ?? [],
    require_any_keywords: r.require_any_keywords ?? [],
    require_all_keywords: r.require_all_keywords ?? [],
    exclude_keywords: r.exclude_keywords ?? [],
    center_name: r.center_name ?? null,
    center_lat: validCenter ? validCenter.lat : null,
    center_lng: validCenter ? validCenter.lng : null,
    radius_miles:
      r.radius_miles !== null && r.radius_miles !== undefined ? Number(r.radius_miles) : null,
    include_remote: Boolean(r.include_remote),
    max_price: r.max_price !== null && r.max_price !== undefined ? Number(r.max_price) : null,
    allow_unpriced: Boolean(r.allow_unpriced),
    only_free: Boolean(r.only_free),
    max_age_days:
      r.max_age_days !== null && r.max_age_days !== undefined ? Number(r.max_age_days) : null,
    seed_topics: r.seed_topics ?? [],
    has_seed_embedding: Boolean(r.has_seed_embedding),
    custom_rules: Array.isArray(r.custom_rules) ? r.custom_rules : [],
    auto_scout: Boolean(r.auto_scout),
    push_notify: Boolean(r.push_notify),
    push_min_prob: Number(r.push_min_prob ?? 0.7),
    is_active: Boolean(r.is_active),
    positive_prototypes_count: Number(r.positive_prototypes_count ?? 0),
    negative_prototypes_count: Number(r.negative_prototypes_count ?? 0),
    created_at: new Date(r.created_at ?? Date.now()).toISOString(),
  };
}

export class FeedsRepository {
  constructor(private readonly pool: DbPoolLike) {}

  async listFeeds() {
    const res = await this.pool.query(
      `SELECT
         f.*,
         (f.seed_embedding IS NOT NULL) AS has_seed_embedding,
         CASE WHEN f.center_coords IS NOT NULL THEN ST_Y(f.center_coords::geometry) ELSE NULL END AS center_lat,
         CASE WHEN f.center_coords IS NOT NULL THEN ST_X(f.center_coords::geometry) ELSE NULL END AS center_lng,
         (SELECT COUNT(*)::int FROM feed_taste_prototypes p WHERE p.feed_id = f.id AND p.polarity = 1) AS positive_prototypes_count,
         (SELECT COUNT(*)::int FROM feed_taste_prototypes n WHERE n.feed_id = f.id AND n.polarity = -1) AS negative_prototypes_count
       FROM feeds f
       ORDER BY f.name ASC`
    );
    return res.rows.map(mapFeedApiRow);
  }

  async findFeedIdBySlug(slug: string): Promise<number | null> {
    const res = await this.pool.query<{ id: number }>(
      `SELECT id FROM feeds WHERE slug = $1::text`,
      [slug]
    );
    return res.rows.length > 0 ? Number(res.rows[0].id) : null;
  }

  async getExistingFeedCenterBySlug(slug: string): Promise<{
    id: number;
    center_name: string | null;
    center_lat: number | null;
    center_lng: number | null;
  } | null> {
    const res = await this.pool.query<{
      id: number;
      center_name: string | null;
      center_lat: number | null;
      center_lng: number | null;
    }>(
      `SELECT
         id,
         center_name,
         CASE WHEN center_coords IS NOT NULL THEN ST_Y(center_coords::geometry) ELSE NULL END AS center_lat,
         CASE WHEN center_coords IS NOT NULL THEN ST_X(center_coords::geometry) ELSE NULL END AS center_lng
       FROM feeds WHERE slug = $1::text`,
      [slug]
    );
    return res.rows[0] ?? null;
  }

  async createFeed(params: {
    slug: string;
    name: string;
    allowedTypes: EntityType[];
    includeSourceIds?: number[];
    excludeSourceIds?: number[];
    requireAllTags: string[];
    requireAnyTags: string[];
    excludeTags: string[];
    requireAnyKeywords: string[];
    requireAllKeywords: string[];
    excludeKeywords: string[];
    centerName: string | null;
    centerWkt: string | null;
    radiusMiles: number | null;
    includeRemote: boolean;
    maxPrice: number | null;
    allowUnpriced: boolean;
    onlyFree: boolean;
    maxAgeDays: number | null;
    seedTopics: string[];
    seedEmbeddingLiteral: string | null;
    customRules: CustomRule[];
    autoScout: boolean;
    pushNotify: boolean;
    pushMinProb: number;
    isActive: boolean;
  }) {
    const res = await this.pool.query(
      `INSERT INTO feeds (
         slug, name, allowed_types, include_source_ids, exclude_source_ids,
         require_all_tags, require_any_tags, exclude_tags,
         require_any_keywords, require_all_keywords, exclude_keywords,
         center_name, center_coords, radius_miles, include_remote,
         max_price, allow_unpriced, only_free, max_age_days,
         seed_topics, seed_embedding, custom_rules, auto_scout,
         push_notify, push_min_prob, is_active
       ) VALUES (
         $1::text, $2::text, $3::text[], $4::int[], $5::int[],
         $6::text[], $7::text[], $8::text[],
         $9::text[], $10::text[], $11::text[],
         $12::text, CASE WHEN $13::text IS NOT NULL THEN ST_GeogFromText($13::text)::geography ELSE NULL::geography END, $14::numeric, $15::boolean,
         $16::numeric, $17::boolean, $18::boolean, $19::int,
         $20::text[], $21::halfvec(1024), $22::jsonb, $23::boolean,
         $24::boolean, $25::numeric, $26::boolean
       )
       RETURNING *,
         (seed_embedding IS NOT NULL) AS has_seed_embedding,
         CASE WHEN center_coords IS NOT NULL THEN ST_Y(center_coords::geometry) ELSE NULL END AS center_lat,
         CASE WHEN center_coords IS NOT NULL THEN ST_X(center_coords::geometry) ELSE NULL END AS center_lng`,
      [
        params.slug,
        params.name,
        params.allowedTypes,
        normalizeSourceIdsArray(params.includeSourceIds),
        normalizeSourceIdsArray(params.excludeSourceIds),
        params.requireAllTags,
        params.requireAnyTags,
        params.excludeTags,
        params.requireAnyKeywords,
        params.requireAllKeywords,
        params.excludeKeywords,
        params.centerName,
        params.centerWkt,
        params.radiusMiles,
        params.includeRemote,
        params.maxPrice,
        params.allowUnpriced,
        params.onlyFree,
        params.maxAgeDays,
        params.seedTopics,
        params.seedEmbeddingLiteral,
        JSON.stringify(params.customRules),
        params.autoScout,
        params.pushNotify,
        params.pushMinProb,
        params.isActive,
      ]
    );
    return mapFeedApiRow(res.rows[0]);
  }

  async updateFeed(params: {
    slug: string;
    name: string;
    allowedTypes: EntityType[] | null;
    includeSourceIds?: number[] | null;
    excludeSourceIds?: number[] | null;
    requireAllTags: string[] | null;
    requireAnyTags: string[] | null;
    excludeTags: string[] | null;
    requireAnyKeywords: string[] | null;
    requireAllKeywords: string[] | null;
    excludeKeywords: string[] | null;
    centerName: string | null;
    centerWkt: string | null;
    radiusMiles: number | null;
    includeRemote: boolean | null;
    maxPrice: number | null;
    allowUnpriced: boolean | null;
    onlyFree: boolean | null;
    maxAgeDays: number | null;
    seedTopics: string[];
    seedEmbeddingLiteral: string | null;
    customRules: CustomRule[];
    autoScout: boolean | null;
    pushNotify: boolean | null;
    pushMinProb: number | null;
    isActive: boolean | null;
  }) {
    const res = await this.pool.query(
      `UPDATE feeds SET
         name = $2::text,
         allowed_types = COALESCE($3::text[], allowed_types),
         include_source_ids = COALESCE($4::int[], include_source_ids),
         exclude_source_ids = COALESCE($5::int[], exclude_source_ids),
         require_all_tags = COALESCE($6::text[], require_all_tags),
         require_any_tags = COALESCE($7::text[], require_any_tags),
         exclude_tags = COALESCE($8::text[], exclude_tags),
         require_any_keywords = COALESCE($9::text[], require_any_keywords),
         require_all_keywords = COALESCE($10::text[], require_all_keywords),
         exclude_keywords = COALESCE($11::text[], exclude_keywords),
         center_name = $12::text,
         center_coords = CASE WHEN $13::text IS NOT NULL THEN ST_GeogFromText($13::text)::geography ELSE NULL::geography END,
         radius_miles = $14::numeric,
         include_remote = COALESCE($15::boolean, include_remote),
         max_price = $16::numeric,
         allow_unpriced = COALESCE($17::boolean, allow_unpriced),
         only_free = COALESCE($18::boolean, only_free),
         max_age_days = $19::int,
         seed_topics = $20::text[],
         seed_embedding = CASE WHEN array_length($20::text[], 1) IS NULL THEN NULL ELSE COALESCE($21::halfvec(1024), seed_embedding) END,
         custom_rules = $22::jsonb,
         auto_scout = COALESCE($23::boolean, auto_scout),
         push_notify = COALESCE($24::boolean, push_notify),
         push_min_prob = COALESCE($25::numeric, push_min_prob),
         is_active = COALESCE($26::boolean, is_active)
       WHERE slug = $1::text
       RETURNING *,
         (seed_embedding IS NOT NULL) AS has_seed_embedding,
         CASE WHEN center_coords IS NOT NULL THEN ST_Y(center_coords::geometry) ELSE NULL END AS center_lat,
         CASE WHEN center_coords IS NOT NULL THEN ST_X(center_coords::geometry) ELSE NULL END AS center_lng`,
      [
        params.slug,
        params.name,
        params.allowedTypes,
        params.includeSourceIds !== undefined && params.includeSourceIds !== null
          ? normalizeSourceIdsArray(params.includeSourceIds)
          : null,
        params.excludeSourceIds !== undefined && params.excludeSourceIds !== null
          ? normalizeSourceIdsArray(params.excludeSourceIds)
          : null,
        params.requireAllTags,
        params.requireAnyTags,
        params.excludeTags,
        params.requireAnyKeywords,
        params.requireAllKeywords,
        params.excludeKeywords,
        params.centerName,
        params.centerWkt,
        params.radiusMiles,
        params.includeRemote,
        params.maxPrice,
        params.allowUnpriced,
        params.onlyFree,
        params.maxAgeDays,
        params.seedTopics,
        params.seedEmbeddingLiteral,
        JSON.stringify(params.customRules),
        params.autoScout,
        params.pushNotify,
        params.pushMinProb,
        params.isActive,
      ]
    );
    return res.rows[0] ? mapFeedApiRow(res.rows[0]) : null;
  }

  async deleteFeedBySlug(slug: string): Promise<boolean> {
    const res = await this.pool.query(`DELETE FROM feeds WHERE slug = $1::text RETURNING slug`, [
      slug,
    ]);
    return res.rows.length > 0;
  }

  private async hydratePrototypesAndMapRow(
    r: Record<string, any>
  ): Promise<LoadedFeedWithPrototypes> {
    const feedId = Number(r.id);
    const protoRes = await this.pool.query<{
      polarity: number;
      strength: number;
      proto_text: string;
    }>(
      `(SELECT polarity, strength, prototype::text AS proto_text
        FROM feed_taste_prototypes
        WHERE feed_id = $1::int AND polarity = 1
        ORDER BY strength DESC LIMIT 16)
       UNION ALL
       (SELECT polarity, strength, prototype::text AS proto_text
        FROM feed_taste_prototypes
        WHERE feed_id = $1::int AND polarity = -1
        ORDER BY strength DESC LIMIT 16)`,
      [feedId]
    );

    const posProtos: SqlPrototypeParam[] = [];
    const negProtos: SqlPrototypeParam[] = [];
    for (const p of protoRes.rows) {
      if (Number(p.polarity) === 1) {
        posProtos.push({ strength: Number(p.strength), prototypeLiteral: p.proto_text });
      } else {
        negProtos.push({ strength: Number(p.strength), prototypeLiteral: p.proto_text });
      }
    }

    const validCenter = normalizeCoordinates(r.center_lat, r.center_lng);
    return {
      feed: {
        id: feedId,
        slug: r.slug,
        name: r.name,
        allowed_types: r.allowed_types ?? [...ENTITY_TYPES],
        include_source_ids: normalizeSourceIdsArray(r.include_source_ids),
        exclude_source_ids: normalizeSourceIdsArray(r.exclude_source_ids),
        require_all_tags: r.require_all_tags ?? [],
        require_any_tags: r.require_any_tags ?? [],
        exclude_tags: r.exclude_tags ?? [],
        require_any_keywords: r.require_any_keywords ?? [],
        require_all_keywords: r.require_all_keywords ?? [],
        exclude_keywords: r.exclude_keywords ?? [],
        center_name: r.center_name ?? null,
        center_wkt: validCenter ? `POINT(${validCenter.lng} ${validCenter.lat})` : null,
        center_lat: validCenter ? validCenter.lat : null,
        center_lng: validCenter ? validCenter.lng : null,
        radius_miles:
          r.radius_miles !== null && r.radius_miles !== undefined ? Number(r.radius_miles) : null,
        include_remote: Boolean(r.include_remote),
        max_price: r.max_price !== null && r.max_price !== undefined ? Number(r.max_price) : null,
        allow_unpriced: Boolean(r.allow_unpriced),
        only_free: Boolean(r.only_free),
        max_age_days:
          r.max_age_days !== null && r.max_age_days !== undefined ? Number(r.max_age_days) : null,
        seed_embedding_literal: r.seed_embedding_literal ?? null,
        custom_rules: Array.isArray(r.custom_rules) ? r.custom_rules : [],
        push_notify: Boolean(r.push_notify),
        push_min_prob: Number(r.push_min_prob ?? 0.7),
      },
      posProtos,
      negProtos,
    };
  }

  async loadFeedWithPrototypesBySlug(slug: string): Promise<LoadedFeedWithPrototypes | null> {
    const res = await this.pool.query<Record<string, any>>(
      `SELECT
         id, slug, name, allowed_types, include_source_ids, exclude_source_ids,
         require_all_tags, require_any_tags, exclude_tags,
         require_any_keywords, require_all_keywords, exclude_keywords,
         center_name,
         CASE WHEN center_coords IS NOT NULL THEN ST_Y(center_coords::geometry) ELSE NULL END AS center_lat,
         CASE WHEN center_coords IS NOT NULL THEN ST_X(center_coords::geometry) ELSE NULL END AS center_lng,
         radius_miles, include_remote, max_price, allow_unpriced, only_free, max_age_days,
         seed_embedding::text AS seed_embedding_literal,
         custom_rules, push_notify, push_min_prob, is_active
       FROM feeds
       WHERE slug = $1::text`,
      [slug]
    );
    if (res.rows.length === 0) return null;
    return this.hydratePrototypesAndMapRow(res.rows[0]);
  }

  async loadFeedWithPrototypesById(feedId: number): Promise<LoadedFeedWithPrototypes | null> {
    const res = await this.pool.query<Record<string, any>>(
      `SELECT
         id, slug, name, allowed_types, include_source_ids, exclude_source_ids,
         require_all_tags, require_any_tags, exclude_tags,
         require_any_keywords, require_all_keywords, exclude_keywords,
         center_name,
         CASE WHEN center_coords IS NOT NULL THEN ST_Y(center_coords::geometry) ELSE NULL END AS center_lat,
         CASE WHEN center_coords IS NOT NULL THEN ST_X(center_coords::geometry) ELSE NULL END AS center_lng,
         radius_miles, include_remote, max_price, allow_unpriced, only_free, max_age_days,
         seed_embedding::text AS seed_embedding_literal,
         custom_rules, push_notify, push_min_prob, is_active
       FROM feeds
       WHERE id = $1::int`,
      [feedId]
    );
    if (res.rows.length === 0) return null;
    return this.hydratePrototypesAndMapRow(res.rows[0]);
  }
}
