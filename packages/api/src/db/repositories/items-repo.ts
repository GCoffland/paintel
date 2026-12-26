import type { EntityType, ItemAttributes } from '@paintel/shared';
import type { DbPoolLike } from '../pool.js';

export class ItemsRepository {
  constructor(private readonly pool: DbPoolLike) {}

  async getEventForIcs(itemId: number): Promise<Record<string, any> | null> {
    const res = await this.pool.query<Record<string, any>>(
      `SELECT id, entity_type, title, summary, url, starts_at, ends_at, is_all_day,
              rrule, location_name, location_address, attributes
       FROM items WHERE id = $1::bigint`,
      [itemId]
    );
    if (res.rows.length === 0 || !res.rows[0].starts_at) return null;
    return res.rows[0];
  }

  async lookupSeenUrls3State(hashes: readonly string[]): Promise<Map<string, Record<string, any>>> {
    const lookupRes = await this.pool.query<Record<string, any>>(
      `SELECT
         su.url_hash AS su_hash,
         COALESCE(su.rss_fingerprint, i.system_meta->>'rss_fingerprint', i.attributes->>'rss_fingerprint') AS rss_fingerprint,
         i.id AS item_id,
         i.url AS item_url,
         i.url_hash AS item_url_hash,
         i.entity_type,
         i.title,
         i.summary,
         i.image_url,
         i.published_at,
         i.starts_at,
         i.ends_at,
         i.is_all_day,
         i.timezone,
         i.rrule,
         i.rrule_until,
         i.expires_at,
         i.location_name,
         i.location_address,
         i.is_remote,
         i.price,
         i.is_free,
         i.tags,
         i.attributes,
         i.system_meta,
         i.raw_text,
         i.is_leaf_enriched,
         i.content_hash
       FROM seen_urls su
       LEFT JOIN items i ON i.id = su.canonical_item_id
       WHERE su.url_hash = ANY($1::text[])`,
      [[...hashes]]
    );

    const existingMap = new Map<string, Record<string, any>>();
    for (const row of lookupRes.rows) {
      existingMap.set(row.su_hash, row);
    }
    return existingMap;
  }

  async touchSeenUrl(urlHash: string): Promise<void> {
    await this.pool.query(`UPDATE seen_urls SET last_seen_at = NOW() WHERE url_hash = $1::text`, [
      urlHash,
    ]);
  }

  async touchItemLease(itemId: number): Promise<void> {
    await this.pool.query(
      `UPDATE items
       SET last_seen_at = NOW(),
           expires_at = CASE
             WHEN entity_type = 'event' AND rrule IS NOT NULL AND rrule_until IS NULL
             THEN NOW() + INTERVAL '35 days'
             ELSE expires_at
           END
       WHERE id = $1::bigint`,
      [itemId]
    );
  }

  async touchItemLastSeen(itemId: number): Promise<void> {
    await this.pool.query(`UPDATE items SET last_seen_at = NOW() WHERE id = $1::bigint`, [itemId]);
  }

  async upsertItemSource(itemId: number, sourceId: number | null | undefined): Promise<void> {
    if (!itemId || !sourceId || sourceId <= 0) return;
    try {
      await this.pool.query(
        `INSERT INTO item_sources (item_id, source_id, first_seen_at, last_seen_at)
         VALUES ($1::bigint, $2::int, NOW(), NOW())
         ON CONFLICT (item_id, source_id) DO UPDATE
           SET last_seen_at = NOW()`,
        [itemId, sourceId]
      );
    } catch {
      // non-fatal on mock pools without item_sources handler
    }
  }

  async findDuplicateMediaByDhash(
    imageDhashBits: string
  ): Promise<{ id: number; dist: number } | null> {
    const dupMedia = await this.pool.query<{ id: number; dist: number }>(
      `SELECT id, (image_dhash <~> $1::bit(64)) AS dist
       FROM items
       WHERE entity_type = 'media' AND image_dhash IS NOT NULL
       ORDER BY image_dhash <~> $1::bit(64)
       LIMIT 1`,
      [imageDhashBits]
    );
    if (dupMedia.rows.length > 0 && Number(dupMedia.rows[0].dist) <= 4) {
      return {
        id: Number(dupMedia.rows[0].id),
        dist: Number(dupMedia.rows[0].dist),
      };
    }
    return null;
  }

  async findCrossSourceEventDuplicate(params: {
    excludeUrlHash: string;
    startsAt: string;
    isApproxLocation: boolean;
    coordsWkt: string;
    embeddingLiteral: string | null;
  }): Promise<Record<string, any> | null> {
    const crossMatch = await this.pool.query<Record<string, any>>(
      `SELECT *
       FROM items i
       WHERE i.entity_type = 'event'
         AND i.url_hash != $1::text
         AND (i.expires_at IS NULL OR i.expires_at > NOW())
         AND i.starts_at BETWEEN ($2::timestamptz - INTERVAL '1 hour') AND ($2::timestamptz + INTERVAL '1 hour')
         AND i.location_coords IS NOT NULL
         AND (
           (
             NOT $3::boolean
             AND NOT COALESCE((i.attributes->>'approx_location')::boolean, FALSE)
             AND ST_DWithin(i.location_coords, ST_GeogFromText($4::text)::geography, 250)
             AND ($5::halfvec(1024) IS NULL OR i.embedding IS NULL OR (i.embedding <=> $5::halfvec(1024)) < 0.16)
           )
           OR (
             ST_DWithin(i.location_coords, ST_GeogFromText($4::text)::geography, 1500)
             AND $5::halfvec(1024) IS NOT NULL
             AND i.embedding IS NOT NULL
             AND (i.embedding <=> $5::halfvec(1024)) < 0.08
           )
         )
       ORDER BY i.is_leaf_enriched DESC, i.id ASC
       LIMIT 1`,
      [
        params.excludeUrlHash,
        params.startsAt,
        params.isApproxLocation,
        params.coordsWkt,
        params.embeddingLiteral,
      ]
    );
    return crossMatch.rows[0] ?? null;
  }

  async upsertSeenUrl(params: {
    urlHash: string;
    url: string;
    canonicalItemId: number | null;
    rssFingerprint?: string | null;
  }): Promise<void> {
    await this.pool.query(
      `INSERT INTO seen_urls (url_hash, url, canonical_item_id, rss_fingerprint, last_seen_at)
       VALUES ($1::text, $2::text, $3::bigint, $4::text, NOW())
       ON CONFLICT (url_hash) DO UPDATE
         SET canonical_item_id = EXCLUDED.canonical_item_id,
             rss_fingerprint = COALESCE(EXCLUDED.rss_fingerprint, seen_urls.rss_fingerprint),
             last_seen_at = NOW()`,
      [params.urlHash, params.url, params.canonicalItemId, params.rssFingerprint ?? null]
    );
  }

  async upsertItem(params: {
    sourceId: number | null;
    url: string;
    urlHash: string;
    entityType: EntityType;
    title: string;
    summary: string | null;
    imageUrl: string | null;
    imageDhashBits: string | null;
    publishedAt: string;
    startsAt: string | null;
    endsAt: string | null;
    isAllDay: boolean;
    timezone: string;
    rrule: string | null;
    rruleUntil: string | null;
    expiresAt: string | null;
    locationName: string | null;
    locationAddress: string | null;
    coordsWkt: string | null;
    isRemote: boolean;
    price: number | null;
    isFree: boolean;
    tags: string[];
    attributes: ItemAttributes;
    systemMeta?: Record<string, unknown>;
    rawText: string | null;
    isLeafEnriched: boolean;
    contentHash: string;
    embeddingLiteral: string | null;
  }): Promise<number> {
    const upsertRes = await this.pool.query<{ id: number }>(
      `INSERT INTO items (
         source_id, url, url_hash, entity_type, title, summary, image_url, image_dhash,
         published_at, starts_at, ends_at, is_all_day, timezone, rrule, rrule_until,
         last_seen_at, expires_at, location_name, location_address, location_coords,
         is_remote, price, is_free, tags, attributes, system_meta, raw_text, is_leaf_enriched,
         content_hash, embedding
       ) VALUES (
         $1::int, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::bit(64),
         $9::timestamptz, $10::timestamptz, $11::timestamptz, $12::boolean, $13::text, $14::text, $15::timestamptz,
         NOW(), $16::timestamptz, $17::text, $18::text, CASE WHEN $19::text IS NOT NULL THEN ST_GeogFromText($19::text)::geography ELSE NULL::geography END,
         $20::boolean, $21::numeric, $22::boolean, $23::text[], $24::jsonb, $25::jsonb, $26::text, $27::boolean,
         $28::text, $29::halfvec(1024)
       )
       ON CONFLICT (url_hash) DO UPDATE SET
         entity_type = EXCLUDED.entity_type,
         title = EXCLUDED.title,
         summary = EXCLUDED.summary,
         image_url = COALESCE(EXCLUDED.image_url, items.image_url),
         image_dhash = COALESCE(EXCLUDED.image_dhash, items.image_dhash),
         starts_at = EXCLUDED.starts_at,
         ends_at = EXCLUDED.ends_at,
         is_all_day = EXCLUDED.is_all_day,
         timezone = EXCLUDED.timezone,
         rrule = EXCLUDED.rrule,
         rrule_until = EXCLUDED.rrule_until,
         last_seen_at = NOW(),
         expires_at = EXCLUDED.expires_at,
         location_name = EXCLUDED.location_name,
         location_address = EXCLUDED.location_address,
         location_coords = COALESCE(EXCLUDED.location_coords, items.location_coords),
         is_remote = EXCLUDED.is_remote,
         price = EXCLUDED.price,
         is_free = EXCLUDED.is_free,
         tags = EXCLUDED.tags,
         attributes = EXCLUDED.attributes,
         system_meta = COALESCE(items.system_meta, '{}'::jsonb) || EXCLUDED.system_meta,
         raw_text = EXCLUDED.raw_text,
         is_leaf_enriched = EXCLUDED.is_leaf_enriched,
         content_hash = EXCLUDED.content_hash,
         embedding = COALESCE(EXCLUDED.embedding, items.embedding)
       RETURNING id`,
      [
        params.sourceId,
        params.url,
        params.urlHash,
        params.entityType,
        params.title,
        params.summary,
        params.imageUrl,
        params.imageDhashBits,
        params.publishedAt,
        params.startsAt,
        params.endsAt,
        params.isAllDay,
        params.timezone,
        params.rrule,
        params.rruleUntil,
        params.expiresAt,
        params.locationName,
        params.locationAddress,
        params.coordsWkt,
        params.isRemote,
        params.price,
        params.isFree,
        params.tags,
        JSON.stringify(params.attributes),
        JSON.stringify(params.systemMeta ?? {}),
        params.rawText,
        params.isLeafEnriched,
        params.contentHash,
        params.embeddingLiteral,
      ]
    );
    const savedId = Number(upsertRes.rows[0]?.id ?? 0);
    if (savedId > 0) {
      await this.upsertItemSource(savedId, params.sourceId);
    }
    return savedId;
  }
}
