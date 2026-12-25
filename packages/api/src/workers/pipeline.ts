import { createHash } from 'node:crypto';
import {
  atomicRatchetMerge,
  canOneHopEnrich,
  canonicalizeUrl,
  clampAndNormalizeSchedule,
  computeExpiresAt,
  computeItemContentHash,
  enforceAttributeKeyCap,
  formatFeedSeedEmbedInput,
  formatItemEmbedInput,
  formatTagEmbedInput,
  hashUrl,
  isRedditHost,
  mintHubItemUrl,
  normalizeIanaTimezone,
  toPgHalfvecLiteral,
  type CustomRule,
  type EntityType,
  type ItemAttributes,
  type ItemRecordShape,
} from '@paintel/shared';
import type { ApiConfig } from '../config.js';
import {
  DEFAULT_POLL_INTERVAL_MINS,
  logPipelineEvent,
  readSystemSettingJson,
  type DbPoolLike,
} from '../db/pool.js';
import { ssrfSafeFetch, ssrfSafeFetchImage } from '../security/ssrf-guard.js';
import {
  FirecrawlClient,
  MinifluxClient,
  NtfyClient,
  SearxngClient,
  type MinifluxEntry,
} from '../services/external-clients.js';
import {
  compileFeedStreamSql,
  type FeedRowForQuery,
  type SqlPrototypeParam,
} from '../services/feed-sql.js';
import { parseIcsCalendarText } from '../services/ical-parser.js';
import { computeImageDHash, isDedupEligibleDHash } from '../services/image-dhash.js';
import {
  createGeocoderService,
  normalizeCoordinates,
  type GeocoderProvider,
  type GeocoderService,
} from '../services/geocoder/index.js';
import { OllamaPauseController } from '../services/ollama-pause.js';
import {
  OllamaService,
  kvArrayToAttributes,
  type ExtractedRawItem,
} from '../services/ollama.js';
import { evaluateSourceFailureBackoff } from './source-backoff.js';
import {
  classifySeenUrlState,
  compileNaturalScoutPhrases,
  computeRssFingerprint,
  discoverAlternateFeedUrl,
} from './pipeline-helpers.js';
import {
  JobManager,
  isAbortError,
  type JobExecutionContext,
} from './job-manager.js';

export interface SourceRow {
  id: number;
  name: string;
  url: string;
  source_type: 'scrape' | 'rss' | 'ical';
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
}

interface CandidatePrePersist {
  item: ItemRecordShape;
  urlHash: string;
  isStub: boolean;
  rssFingerprint?: string | null;
}

export interface MinifluxSyncSummary {
  totalFeeds: number;
  importedFeeds: number;
  cleanedRejected: number;
  ingestedEntries: number;
}

export class PipelineEngine {
  public readonly ollamaPause: OllamaPauseController;
  public readonly ollama: OllamaService;
  public readonly firecrawl: FirecrawlClient;
  public readonly miniflux: MinifluxClient;
  public readonly searxng: SearxngClient;
  public readonly ntfy: NtfyClient;
  public readonly geocoder: GeocoderService;
  public readonly jobs: JobManager;

  constructor(
    public readonly pool: DbPoolLike,
    public readonly config: ApiConfig,
    geocoderProvider?: GeocoderProvider
  ) {
    this.ollamaPause = new OllamaPauseController(pool);
    this.ollama = new OllamaService(config, this.ollamaPause);
    this.firecrawl = new FirecrawlClient(config);
    this.miniflux = new MinifluxClient(config);
    this.searxng = new SearxngClient(config);
    this.ntfy = new NtfyClient(config);
    this.geocoder = createGeocoderService(pool, config, geocoderProvider);
    this.jobs = new JobManager(1, 15);
  }

  public async getGlobalDefaultPollIntervalMins(): Promise<number> {
    const raw = await readSystemSettingJson<unknown>(
      this.pool,
      'default_poll_interval_mins',
      DEFAULT_POLL_INTERVAL_MINS
    );
    const n = typeof raw === 'number' ? raw : Number(raw);
    return Number.isFinite(n) && n >= 1 ? Math.round(n) : DEFAULT_POLL_INTERVAL_MINS;
  }

  public getActiveJobsCount(): number {
    return this.jobs.getActiveAndQueuedCount();
  }

  private async loadAllowedTags(): Promise<Array<{ slug: string; definition: string }>> {
    const res = await this.pool.query<{ slug: string; definition: string }>(
      `SELECT slug, definition FROM tags ORDER BY slug ASC`
    );
    return res.rows;
  }

  private buildCandidateFromExtracted(
    raw: ExtractedRawItem,
    source: SourceRow,
    publishedAtIso: string,
    rawTextFallback: string | null,
    isLeafEnriched: boolean,
    rssFingerprint?: string | null
  ): CandidatePrePersist | null {
    const title = typeof raw.title === 'string' ? raw.title.trim() : String(raw.title ?? '').trim();
    if (!title) return null;

    const sched = clampAndNormalizeSchedule({
      entityType: raw.entity_type,
      startsAtRaw: raw.starts_at,
      endsAtRaw: raw.ends_at,
      isAllDay: raw.is_all_day,
      timezoneHint: source.timezone_hint,
      rruleRaw: raw.rrule,
      rruleUntilRaw: raw.rrule_until,
    });

    const minted = mintHubItemUrl({
      itemUrl: raw.url || source.url,
      sourceUrl: source.url,
      entityType: raw.entity_type,
      title,
      startsAt: sched.starts_at,
      endsAt: sched.ends_at,
      rrule: sched.rrule,
      rruleUntil: sched.rrule_until,
      timezone: sched.timezone,
      timezoneHint: source.timezone_hint,
    });

    const imageCanon = raw.image_url ? canonicalizeUrl(raw.image_url, source.url) : null;
    const rawAttrs = kvArrayToAttributes(raw.attributes);
    const cappedAttrs = enforceAttributeKeyCap(raw.entity_type, rawAttrs, 8);
    const tags = Array.from(
      new Set([...(source.auto_tags ?? []), ...(raw.tags ?? [])].filter(Boolean))
    ).sort();

    const price =
      raw.price !== null && raw.price !== undefined && Number.isFinite(raw.price) && raw.price >= 0
        ? Number(raw.price)
        : null;
    const isFree = price === 0 ? true : Boolean(raw.is_free && price === null);

    const base: Omit<ItemRecordShape, 'content_hash'> = {
      url: minted.url,
      entity_type: raw.entity_type,
      title,
      summary:
        raw.entity_type === 'media'
          ? null
          : typeof raw.summary === 'string'
            ? raw.summary.trim() || null
            : null,
      image_url: imageCanon,
      published_at: publishedAtIso,
      starts_at: minted.startsAt,
      ends_at: minted.endsAt,
      is_all_day: minted.startsAt ? sched.is_all_day : false,
      timezone: sched.timezone,
      rrule: minted.rrule,
      rrule_until: minted.rruleUntil,
      location_name: typeof raw.location_name === 'string' ? raw.location_name.trim() || null : null,
      location_address: typeof raw.location_address === 'string' ? raw.location_address.trim() || null : null,
      is_remote: Boolean(raw.is_remote),
      price,
      is_free: isFree,
      tags,
      attributes: cappedAttrs,
      raw_text: rawTextFallback,
      is_leaf_enriched: isLeafEnriched,
    };

    const item: ItemRecordShape = {
      ...base,
      content_hash: computeItemContentHash(base),
    };

    return {
      item,
      urlHash: hashUrl(item.url),
      isStub: Boolean(raw.is_stub),
      rssFingerprint: rssFingerprint ?? null,
    };
  }

  /**
   * Core ingestion pipeline implementing:
   * - Single-Join 3-State Anti-Zombie Lookup
   * - one_hop leaf enrichment (<= 10/poll, excluding #item- and Reddit) + Flyer/Meme Vision OCR
   * - Pre-embed Atomic Ratchet Merge & content_hash short-circuit
   * - Nominatim geocache/mutex geocoding
   * - sharp 64-bit dHash & HNSW <~> meme dedup (dist <= 4 when popcount 5..59)
   * - Configured 1024-dim Ollama item embedding
   * - Cross-source duplicate event merge (starts_at +- 1h + 250m, or 1500m & <=> < 0.08 if approx_location)
   * - seen_urls.canonical_item_id linking on every insert & alias
   */
  async processCandidateItems(
    source: SourceRow,
    candidates: CandidatePrePersist[],
    allowedTags: Array<{ slug: string; definition: string }>,
    ctx?: JobExecutionContext
  ): Promise<number> {
    if (candidates.length === 0) return 0;
    ctx?.throwIfAborted();

    // Deduplicate candidates within batch by urlHash
    const byHash = new Map<string, CandidatePrePersist>();
    for (const c of candidates) {
      const prev = byHash.get(c.urlHash);
      if (!prev) {
        byHash.set(c.urlHash, c);
      } else {
        byHash.set(c.urlHash, {
          ...c,
          item: atomicRatchetMerge(prev.item, c.item),
          isStub: prev.isStub && c.isStub,
        });
      }
    }
    const uniqueCandidates = Array.from(byHash.values());
    const hashes = uniqueCandidates.map((c) => c.urlHash);

    // Single-Join 3-State Lookup
    const lookupRes = await this.pool.query<Record<string, any>>(
      `SELECT
         su.url_hash AS su_hash,
         su.rss_fingerprint,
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
         i.raw_text,
         i.is_leaf_enriched,
         i.content_hash
       FROM seen_urls su
       LEFT JOIN items i ON i.id = su.canonical_item_id
       WHERE su.url_hash = ANY($1::text[])`,
      [hashes]
    );

    const existingMap = new Map<string, Record<string, any>>();
    for (const row of lookupRes.rows) {
      existingMap.set(row.su_hash, row);
    }

    let oneHopCount = 0;
    let persistedCount = 0;
    const nowMs = Date.now();

    for (let candIdx = 0; candIdx < uniqueCandidates.length; candIdx++) {
      ctx?.throwIfAborted();
      const cand = uniqueCandidates[candIdx];
      ctx?.update({
        current_step: `Processing item ${candIdx + 1}/${uniqueCandidates.length}: "${cand.item.title.slice(0, 70)}"`,
        target_url: cand.item.url,
        progress_current: candIdx + 1,
        progress_total: uniqueCandidates.length,
        uses_gpu: false,
      });
      const row = existingMap.get(cand.urlHash);

      if (row) {
        const verdict = classifySeenUrlState(
          {
            su_hash: row.su_hash,
            item_id: row.item_id,
            item_url_hash: row.item_url_hash,
            expires_at: row.expires_at ? new Date(row.expires_at).toISOString() : null,
            rrule: row.rrule,
            rrule_until: row.rrule_until ? new Date(row.rrule_until).toISOString() : null,
            status: row.attributes?.status ?? null,
          },
          nowMs
        );

        // State 3 (Zombie) -> bump seen_urls.last_seen_at and drop immediately
        if (verdict === 'zombie') {
          await this.pool.query(
            `UPDATE seen_urls SET last_seen_at = NOW() WHERE url_hash = $1::text`,
            [cand.urlHash]
          );
          continue;
        }

        // State 2 (Alias Hit) -> bump seen_urls.last_seen_at and canonical items.last_seen_at (+ unbounded rrule lease)
        if (verdict === 'alias') {
          await this.pool.query(
            `UPDATE seen_urls SET last_seen_at = NOW() WHERE url_hash = $1::text`,
            [cand.urlHash]
          );
          await this.pool.query(
            `UPDATE items
             SET last_seen_at = NOW(),
                 expires_at = CASE
                   WHEN entity_type = 'event' AND rrule IS NOT NULL AND rrule_until IS NULL
                   THEN NOW() + INTERVAL '35 days'
                   ELSE expires_at
                 END
             WHERE id = $1::bigint`,
            [row.item_id]
          );
          continue;
        }

        // Pre-LLM/Pre-Ratchet RSS Fingerprint check when not needing one_hop
        if (
          cand.rssFingerprint &&
          row.rss_fingerprint &&
          cand.rssFingerprint === row.rss_fingerprint &&
          !canOneHopEnrich({
            isStub: cand.isStub,
            existingIsLeafEnriched: Boolean(row.is_leaf_enriched),
            itemUrl: cand.item.url,
            sourceUrl: source.url,
          })
        ) {
          await this.pool.query(
            `UPDATE seen_urls SET last_seen_at = NOW() WHERE url_hash = $1::text`,
            [cand.urlHash]
          );
          await this.pool.query(
            `UPDATE items SET last_seen_at = NOW() WHERE id = $1::bigint`,
            [row.item_id]
          );
          continue;
        }
      }

      const existingItem: ItemRecordShape | null = row?.item_id
        ? {
            url: row.item_url,
            entity_type: row.entity_type,
            title: row.title,
            summary: row.summary,
            image_url: row.image_url,
            published_at: new Date(row.published_at).toISOString(),
            starts_at: row.starts_at ? new Date(row.starts_at).toISOString() : null,
            ends_at: row.ends_at ? new Date(row.ends_at).toISOString() : null,
            is_all_day: Boolean(row.is_all_day),
            timezone: row.timezone,
            rrule: row.rrule,
            rrule_until: row.rrule_until ? new Date(row.rrule_until).toISOString() : null,
            location_name: row.location_name,
            location_address: row.location_address,
            is_remote: Boolean(row.is_remote),
            price: row.price !== null && row.price !== undefined ? Number(row.price) : null,
            is_free: Boolean(row.is_free),
            tags: Array.isArray(row.tags) ? row.tags : [],
            attributes: row.attributes ?? {},
            raw_text: row.raw_text,
            is_leaf_enriched: Boolean(row.is_leaf_enriched),
            content_hash: row.content_hash,
          }
        : null;

      let workingItem = cand.item;

      // one_hop Leaf Scrape Eligibility (<= 10 / poll, never #item-, never *.reddit.com / redd.it)
      const eligibleOneHop =
        oneHopCount < 10 &&
        canOneHopEnrich({
          isStub: cand.isStub,
          existingIsLeafEnriched: existingItem?.is_leaf_enriched ?? false,
          itemUrl: workingItem.url,
          sourceUrl: source.url,
        });

      if (eligibleOneHop) {
        oneHopCount++;
        const leafStart = Date.now();
        try {
          ctx?.update({
            current_step: `1-hop detail scrape (${oneHopCount}/10) from ${workingItem.url}`,
            target_url: workingItem.url,
            uses_gpu: false,
          });
          const leafScrape = await this.firecrawl.scrape(workingItem.url, ctx?.signal);
          if (leafScrape.ok && leafScrape.markdown.trim().length > 0) {
            ctx?.update({
              current_step: `Extracting 1-hop details with ${this.config.ollamaChatModel} from ${workingItem.url}`,
              target_url: workingItem.url,
              uses_gpu: true,
            });
            const leafExtract = await this.ollama.extractFromMarkdown({
              sourceUrl: workingItem.url,
              sourceName: source.name,
              timezoneHint: source.timezone_hint,
              regionHint: source.region_hint,
              markdown: leafScrape.markdown,
              allowedTags,
              isLeafScrape: true,
              signal: ctx?.signal,
            });
            if (leafExtract.items.length > 0) {
              const leafBuilt = this.buildCandidateFromExtracted(
                { ...leafExtract.items[0], url: workingItem.url },
                source,
                workingItem.published_at,
                leafScrape.markdown.slice(0, 12_000),
                true
              );
              if (leafBuilt) {
                workingItem = atomicRatchetMerge(workingItem, leafBuilt.item);
              }
            } else {
              workingItem = {
                ...workingItem,
                raw_text: leafScrape.markdown.slice(0, 12_000),
                is_leaf_enriched: true,
              };
              workingItem.content_hash = computeItemContentHash(workingItem);
            }
          }
          await logPipelineEvent(this.pool, {
            stage: 'one_hop',
            level: 'info',
            source_id: source.id,
            items_in: 1,
            items_out: 1,
            duration_ms: Date.now() - leafStart,
            message: `Enriched 1-hop leaf ${workingItem.url}`,
          });
        } catch (err) {
          if (isAbortError(err)) throw err;
          await logPipelineEvent(this.pool, {
            stage: 'one_hop',
            level: 'warn',
            source_id: source.id,
            items_in: 1,
            items_out: 0,
            duration_ms: Date.now() - leafStart,
            message: `1-hop scrape failed: ${(err as Error).message}`,
          });
        }
      }

      // Image fetch for dHash + Flyer/Meme Vision OCR (8 MB cap, 10s timeout, raster MIME whitelist)
      let imageDhashBits: string | null = null;
      let imageDedupEligible = false;
      if (
        workingItem.image_url &&
        (workingItem.entity_type === 'media' || (!workingItem.summary && !workingItem.is_leaf_enriched))
      ) {
        try {
          ctx?.update({
            current_step: `Fingerprinting image (64-bit dHash): ${workingItem.image_url}`,
            target_url: workingItem.image_url,
            uses_gpu: false,
          });
          const imgRes = await ssrfSafeFetchImage(workingItem.image_url, {
            signal: ctx?.signal,
          });
          const dhash = await computeImageDHash(imgRes.body);
          imageDhashBits = dhash.bits;
          imageDedupEligible = isDedupEligibleDHash(dhash);

          // Meme BIT(64) dHash HNSW <~> Dedup BEFORE running expensive Vision OCR / embedding!
          if (workingItem.entity_type === 'media' && imageDedupEligible && !existingItem) {
            const dupMedia = await this.pool.query<{ id: number; dist: number }>(
              `SELECT id, (image_dhash <~> $1::bit(64)) AS dist
               FROM items
               WHERE entity_type = 'media' AND image_dhash IS NOT NULL
               ORDER BY image_dhash <~> $1::bit(64)
               LIMIT 1`,
              [imageDhashBits]
            );
            if (dupMedia.rows.length > 0 && Number(dupMedia.rows[0].dist) <= 4) {
              const canonId = dupMedia.rows[0].id;
              await this.pool.query(
                `INSERT INTO seen_urls (url_hash, url, canonical_item_id, rss_fingerprint, last_seen_at)
                 VALUES ($1::text, $2::text, $3::bigint, $4::text, NOW())
                 ON CONFLICT (url_hash) DO UPDATE
                   SET canonical_item_id = EXCLUDED.canonical_item_id,
                       last_seen_at = NOW()`,
                [cand.urlHash, workingItem.url, canonId, cand.rssFingerprint ?? null]
              );
              continue;
            }
          }

          // Vision OCR for memes lacking vibe or flyer stubs
          if (
            (workingItem.entity_type === 'media' && !workingItem.attributes.vibe) ||
            (workingItem.entity_type === 'event' && !workingItem.starts_at)
          ) {
            ctx?.update({
              current_step: `Running vision OCR with ${this.config.ollamaChatModel} on ${workingItem.image_url}`,
              target_url: workingItem.image_url,
              uses_gpu: true,
            });
            const ocr = await this.ollama.extractFromVisionImage({
              imageBase64: imgRes.body.toString('base64'),
              sourceUrl: workingItem.url,
              titleHint: workingItem.title,
              timezoneHint: source.timezone_hint,
              allowedTags,
              signal: ctx?.signal,
            });
            if (ocr.items.length > 0) {
              const ocrBuilt = this.buildCandidateFromExtracted(
                { ...ocr.items[0], url: workingItem.url, image_url: workingItem.image_url },
                source,
                workingItem.published_at,
                workingItem.raw_text,
                true
              );
              if (ocrBuilt) {
                workingItem = atomicRatchetMerge(workingItem, ocrBuilt.item);
              }
            }
          }
        } catch (err) {
          if (isAbortError(err)) throw err;
          // Fail open if remote image CDN blocks or times out
        }
      }

      // Pre-Embed Atomic Ratchet Merge & content_hash short-circuit
      const merged = existingItem
        ? atomicRatchetMerge(existingItem, workingItem)
        : workingItem;

      if (existingItem && merged.content_hash === existingItem.content_hash) {
        // Content unchanged -> renew lease & merge any newly discovered tags without re-geocoding/re-embedding
        await this.pool.query(
          `UPDATE items
           SET tags = $2::text[],
               last_seen_at = NOW(),
               expires_at = CASE
                 WHEN entity_type = 'event' AND rrule IS NOT NULL AND rrule_until IS NULL
                 THEN NOW() + INTERVAL '35 days'
                 ELSE expires_at
               END
           WHERE id = $1::bigint`,
          [row!.item_id, merged.tags]
        );
        await this.pool.query(
          `UPDATE seen_urls
           SET rss_fingerprint = COALESCE($2::text, rss_fingerprint),
               last_seen_at = NOW()
           WHERE url_hash = $1::text`,
          [cand.urlHash, cand.rssFingerprint ?? null]
        );
        continue;
      }

      // Decoupled GeocoderService lookup (PostgreSQL geocache + provider rate limiter)
      let coordsWkt: string | null = null;
      if (!merged.is_remote || merged.location_address || merged.location_name) {
        ctx?.update({
          current_step: `Geocoding (${this.geocoder.provider.name}) location for "${merged.title.slice(0, 64)}"`,
          uses_gpu: false,
        });
        const geo = await this.geocoder.geocode(
          {
            locationAddress: merged.location_address,
            locationName: merged.location_name,
            regionHint: source.region_hint,
            defaultLat: source.default_lat,
            defaultLng: source.default_lng,
          },
          ctx?.signal
        );
        if (geo.lat !== null && geo.lng !== null) {
          coordsWkt = `POINT(${geo.lng} ${geo.lat})`;
          if (geo.approxLocation) {
            merged.attributes = { ...merged.attributes, approx_location: true };
          } else {
            delete merged.attributes.approx_location;
          }
          merged.content_hash = computeItemContentHash(merged);
        }
      }

      // Item Embedding (NO Instruct: prefix!)
      let embeddingLiteral: string | null = null;
      try {
        ctx?.update({
          current_step: `Embedding item with ${this.config.ollamaEmbedModel}: "${merged.title.slice(0, 64)}"`,
          target_url: merged.url,
          uses_gpu: true,
        });
        const embedText = formatItemEmbedInput(merged);
        const [vec] = await this.ollama.embedBatch([embedText], ctx?.signal);
        embeddingLiteral = toPgHalfvecLiteral(vec);
      } catch (err) {
        if (isAbortError(err)) throw err;
        await logPipelineEvent(this.pool, {
          stage: 'embed',
          level: 'warn',
          source_id: source.id,
          items_in: 1,
          items_out: 0,
          message: `Item embed deferred to hourly self-healer: ${(err as Error).message}`,
        });
      }

      // Cross-Source Duplicate Event Merge (starts_at +- 1h + 250m, or 1500m & <=> < 0.08 if approx_location)
      if (
        !existingItem &&
        merged.entity_type === 'event' &&
        merged.starts_at !== null &&
        coordsWkt !== null
      ) {
        const isApprox = Boolean(merged.attributes.approx_location);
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
          [cand.urlHash, merged.starts_at, isApprox, coordsWkt, embeddingLiteral]
        );

        if (crossMatch.rows.length > 0) {
          const canonRow = crossMatch.rows[0];
          const canonShape: ItemRecordShape = {
            url: canonRow.url,
            entity_type: 'event',
            title: canonRow.title,
            summary: canonRow.summary,
            image_url: canonRow.image_url,
            published_at: new Date(canonRow.published_at).toISOString(),
            starts_at: canonRow.starts_at ? new Date(canonRow.starts_at).toISOString() : null,
            ends_at: canonRow.ends_at ? new Date(canonRow.ends_at).toISOString() : null,
            is_all_day: Boolean(canonRow.is_all_day),
            timezone: canonRow.timezone,
            rrule: canonRow.rrule,
            rrule_until: canonRow.rrule_until ? new Date(canonRow.rrule_until).toISOString() : null,
            location_name: canonRow.location_name,
            location_address: canonRow.location_address,
            is_remote: Boolean(canonRow.is_remote),
            price: canonRow.price !== null ? Number(canonRow.price) : null,
            is_free: Boolean(canonRow.is_free),
            tags: canonRow.tags ?? [],
            attributes: canonRow.attributes ?? {},
            raw_text: canonRow.raw_text,
            is_leaf_enriched: Boolean(canonRow.is_leaf_enriched),
            content_hash: canonRow.content_hash,
          };

          const withAlt: ItemRecordShape = {
            ...merged,
            attributes: {
              ...merged.attributes,
              alternate_urls: [...(merged.attributes.alternate_urls ?? []), merged.url],
            },
          };
          const ratchetedCanon = atomicRatchetMerge(canonShape, withAlt);
          const canonExpires = computeExpiresAt({
            entity_type: ratchetedCanon.entity_type,
            published_at: ratchetedCanon.published_at,
            starts_at: ratchetedCanon.starts_at,
            ends_at: ratchetedCanon.ends_at,
            is_all_day: ratchetedCanon.is_all_day,
            rrule: ratchetedCanon.rrule,
            rrule_until: ratchetedCanon.rrule_until,
            is_cancelled: ratchetedCanon.attributes.status === 'cancelled',
          });

          await this.pool.query(
            `UPDATE items
             SET title = $2::text,
                 summary = $3::text,
                 image_url = $4::text,
                 starts_at = $5::timestamptz,
                 ends_at = $6::timestamptz,
                 is_all_day = $7::boolean,
                 rrule = $8::text,
                 rrule_until = $9::timestamptz,
                 expires_at = $10::timestamptz,
                 price = $11::numeric,
                 is_free = $12::boolean,
                 tags = $13::text[],
                 attributes = $14::jsonb,
                 raw_text = $15::text,
                 is_leaf_enriched = $16::boolean,
                 content_hash = $17::text,
                 last_seen_at = NOW()
             WHERE id = $1::bigint`,
            [
              canonRow.id,
              ratchetedCanon.title,
              ratchetedCanon.summary,
              ratchetedCanon.image_url,
              ratchetedCanon.starts_at,
              ratchetedCanon.ends_at,
              ratchetedCanon.is_all_day,
              ratchetedCanon.rrule,
              ratchetedCanon.rrule_until,
              canonExpires,
              ratchetedCanon.price,
              ratchetedCanon.is_free,
              ratchetedCanon.tags,
              JSON.stringify(ratchetedCanon.attributes),
              ratchetedCanon.raw_text,
              ratchetedCanon.is_leaf_enriched,
              ratchetedCanon.content_hash,
            ]
          );

          await this.pool.query(
            `INSERT INTO seen_urls (url_hash, url, canonical_item_id, rss_fingerprint, last_seen_at)
             VALUES ($1::text, $2::text, $3::bigint, $4::text, NOW())
             ON CONFLICT (url_hash) DO UPDATE
               SET canonical_item_id = EXCLUDED.canonical_item_id,
                   rss_fingerprint = COALESCE(EXCLUDED.rss_fingerprint, seen_urls.rss_fingerprint),
                   last_seen_at = NOW()`,
            [cand.urlHash, merged.url, canonRow.id, cand.rssFingerprint ?? null]
          );
          continue;
        }
      }

      const expiresAt = computeExpiresAt({
        entity_type: merged.entity_type,
        published_at: merged.published_at,
        starts_at: merged.starts_at,
        ends_at: merged.ends_at,
        is_all_day: merged.is_all_day,
        rrule: merged.rrule,
        rrule_until: merged.rrule_until,
        is_cancelled: merged.attributes.status === 'cancelled',
      });

      const upsertRes = await this.pool.query<{ id: number }>(
        `INSERT INTO items (
           source_id, url, url_hash, entity_type, title, summary, image_url, image_dhash,
           published_at, starts_at, ends_at, is_all_day, timezone, rrule, rrule_until,
           last_seen_at, expires_at, location_name, location_address, location_coords,
           is_remote, price, is_free, tags, attributes, raw_text, is_leaf_enriched,
           content_hash, embedding
         ) VALUES (
           $1::int, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::bit(64),
           $9::timestamptz, $10::timestamptz, $11::timestamptz, $12::boolean, $13::text, $14::text, $15::timestamptz,
           NOW(), $16::timestamptz, $17::text, $18::text, CASE WHEN $19::text IS NOT NULL THEN ST_GeogFromText($19::text)::geography ELSE NULL::geography END,
           $20::boolean, $21::numeric, $22::boolean, $23::text[], $24::jsonb, $25::text, $26::boolean,
           $27::text, $28::halfvec(1024)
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
           raw_text = EXCLUDED.raw_text,
           is_leaf_enriched = EXCLUDED.is_leaf_enriched,
           content_hash = EXCLUDED.content_hash,
           embedding = COALESCE(EXCLUDED.embedding, items.embedding)
         RETURNING id`,
        [
          source.id,
          merged.url,
          cand.urlHash,
          merged.entity_type,
          merged.title,
          merged.summary,
          merged.image_url,
          imageDhashBits,
          merged.published_at,
          merged.starts_at,
          merged.ends_at,
          merged.is_all_day,
          merged.timezone,
          merged.rrule,
          merged.rrule_until,
          expiresAt,
          merged.location_name,
          merged.location_address,
          coordsWkt,
          merged.is_remote,
          merged.price,
          merged.is_free,
          merged.tags,
          JSON.stringify(merged.attributes),
          merged.raw_text,
          merged.is_leaf_enriched,
          merged.content_hash,
          embeddingLiteral,
        ]
      );

      const savedId = upsertRes.rows[0]?.id;
      if (savedId) {
        persistedCount++;
        await this.pool.query(
          `INSERT INTO seen_urls (url_hash, url, canonical_item_id, rss_fingerprint, last_seen_at)
           VALUES ($1::text, $2::text, $3::bigint, $4::text, NOW())
           ON CONFLICT (url_hash) DO UPDATE
             SET canonical_item_id = EXCLUDED.canonical_item_id,
                 rss_fingerprint = COALESCE(EXCLUDED.rss_fingerprint, seen_urls.rss_fingerprint),
                 last_seen_at = NOW()`,
          [cand.urlHash, merged.url, savedId, cand.rssFingerprint ?? null]
        );
      }
    }

    if (persistedCount > 0) {
      await this.syncAllActiveFeedsRulesAndAlertsInternal(ctx);
    }

    return persistedCount;
  }

  private async pollScrapeSourceInternal(
    source: SourceRow,
    ctx: JobExecutionContext
  ): Promise<string> {
    const startMs = Date.now();
    ctx.update({
      current_step: `Fetching web page via Firecrawl: ${source.url}`,
      target_url: source.url,
      uses_gpu: false,
    });
    const scrapeRes = await this.firecrawl.scrape(source.url, ctx.signal);

    if (!scrapeRes.ok) {
      const globalDefaultMins = await this.getGlobalDefaultPollIntervalMins();
      const backoff = evaluateSourceFailureBackoff({
        pollIntervalMins: source.poll_interval_mins,
        globalDefaultMins,
        prevConsecutiveFailures: source.consecutive_failures,
        prevFirstFailingAt: source.first_failing_at ?? null,
      });
      const nextStatus = backoff.shouldAutoPause ? 'paused' : source.status;
      await this.pool.query(
        `UPDATE sources
         SET consecutive_failures = $2::int,
             first_failing_at = COALESCE(first_failing_at, $4::timestamptz),
             status = $3::text,
             last_polled_at = NOW()
         WHERE id = $1::int`,
        [source.id, backoff.consecutiveFailures, nextStatus, backoff.firstFailingAt]
      );
      await logPipelineEvent(this.pool, {
        stage: 'scrape',
        level: 'error',
        source_id: source.id,
        duration_ms: Date.now() - startMs,
        message: scrapeRes.errorReason ?? 'Firecrawl scrape failed',
        details: {
          consecutive_failures: backoff.consecutiveFailures,
          retry_delay_mins: backoff.retryDelayMins,
          first_failing_at: backoff.firstFailingAt,
          status: nextStatus,
        },
      });
      return `Scrape failed (${scrapeRes.errorReason ?? 'HTTP error'}; retry in ${backoff.retryDelayMins}m)`;
    }

    await this.pool.query(
      `UPDATE sources
       SET consecutive_failures = 0,
           first_failing_at = NULL,
           last_polled_at = NOW()
       WHERE id = $1::int`,
      [source.id]
    );

    const mdHash = createHash('sha256').update(scrapeRes.markdown).digest('hex');
    const allowedTags = await this.loadAllowedTags();

    // Static HTML Hub Lease Renewal & Stub Draining
    if (source.last_markdown_hash && mdHash === source.last_markdown_hash) {
      await this.pool.query(
        `UPDATE items
         SET last_seen_at = NOW(),
             expires_at = CASE
               WHEN entity_type = 'event' AND rrule IS NOT NULL AND rrule_until IS NULL
               THEN NOW() + INTERVAL '35 days'
               ELSE expires_at
             END
         WHERE source_id = $1::int AND (expires_at IS NULL OR expires_at > NOW())`,
        [source.id]
      );
      await this.pool.query(
        `UPDATE seen_urls su
         SET last_seen_at = NOW()
         FROM items i
         WHERE su.canonical_item_id = i.id
           AND i.source_id = $1::int
           AND (i.expires_at IS NULL OR i.expires_at > NOW())`,
        [source.id]
      );

      const stubsRes = await this.pool.query<Record<string, any>>(
        `SELECT *
         FROM items
         WHERE source_id = $1::int
           AND is_leaf_enriched = FALSE
           AND url NOT LIKE ($2::text || '#item-%')
           AND (expires_at IS NULL OR expires_at > NOW())
         ORDER BY id ASC
         LIMIT 10`,
        [source.id, source.url.split('#')[0]]
      );

      if (stubsRes.rows.length > 0) {
        const stubCandidates: CandidatePrePersist[] = stubsRes.rows.map((r) => ({
          urlHash: r.url_hash,
          isStub: true,
          item: {
            url: r.url,
            entity_type: r.entity_type,
            title: r.title,
            summary: r.summary,
            image_url: r.image_url,
            published_at: new Date(r.published_at).toISOString(),
            starts_at: r.starts_at ? new Date(r.starts_at).toISOString() : null,
            ends_at: r.ends_at ? new Date(r.ends_at).toISOString() : null,
            is_all_day: Boolean(r.is_all_day),
            timezone: r.timezone,
            rrule: r.rrule,
            rrule_until: r.rrule_until ? new Date(r.rrule_until).toISOString() : null,
            location_name: r.location_name,
            location_address: r.location_address,
            is_remote: Boolean(r.is_remote),
            price: r.price !== null ? Number(r.price) : null,
            is_free: Boolean(r.is_free),
            tags: r.tags ?? [],
            attributes: r.attributes ?? {},
            raw_text: r.raw_text,
            is_leaf_enriched: false,
            content_hash: r.content_hash,
          },
        }));
        await this.processCandidateItems(source, stubCandidates, allowedTags, ctx);
      }

      await logPipelineEvent(this.pool, {
        stage: 'scrape',
        level: 'info',
        source_id: source.id,
        items_in: stubsRes.rows.length,
        items_out: stubsRes.rows.length,
        duration_ms: Date.now() - startMs,
        message: `Unchanged hub markdown hash; renewed leases & drained ${stubsRes.rows.length} stubs`,
      });
      return `Unchanged page hash (drained ${stubsRes.rows.length} stubs)`;
    }

    ctx.update({
      current_step: `Extracting structured posts with ${this.config.ollamaChatModel} from ${source.url}`,
      target_url: source.url,
      uses_gpu: true,
    });
    const extracted = await this.ollama.extractFromMarkdown({
      sourceUrl: source.url,
      sourceName: source.name,
      timezoneHint: source.timezone_hint,
      regionHint: source.region_hint,
      markdown: scrapeRes.markdown,
      allowedTags,
      signal: ctx.signal,
      onChunkProgress: (chunkIndex, totalChunks) => {
        ctx.update({
          current_step:
            totalChunks > 1
              ? `Extracting chunk ${chunkIndex}/${totalChunks} with ${this.config.ollamaChatModel} from ${source.url}`
              : `Extracting structured posts with ${this.config.ollamaChatModel} from ${source.url}`,
          target_url: source.url,
          progress_current: chunkIndex,
          progress_total: totalChunks,
          uses_gpu: true,
        });
      },
    });

    // Only auto-tombstone page_type === 'leaf' when is_verified_hub === FALSE
    if (
      extracted.page_type === 'leaf' &&
      !source.is_verified_hub &&
      extracted.items.length <= 1
    ) {
      await this.pool.query(
        `UPDATE sources
         SET status = 'rejected',
             reject_reason = 'Auto-rejected single leaf page (not a recurring multi-item hub)',
             last_markdown_hash = $2::text
         WHERE id = $1::int`,
        [source.id, mdHash]
      );
      await logPipelineEvent(this.pool, {
        stage: 'extract',
        level: 'warn',
        source_id: source.id,
        items_in: extracted.items.length,
        items_out: 0,
        duration_ms: Date.now() - startMs,
        message: `Tombstoned unverified leaf source ${source.url}`,
      });
      return `Auto-rejected single leaf page (${source.name})`;
    }

    const nowIso = new Date().toISOString();
    const candidates: CandidatePrePersist[] = [];
    for (const raw of extracted.items) {
      const built = this.buildCandidateFromExtracted(
        raw,
        source,
        nowIso,
        null,
        false
      );
      if (built) candidates.push(built);
    }

    const becameVerified = source.is_verified_hub || candidates.length >= 3;
    await this.pool.query(
      `UPDATE sources
       SET last_markdown_hash = $2::text,
           is_verified_hub = $3::boolean,
           empty_polls = CASE WHEN $4::int = 0 THEN empty_polls + 1 ELSE 0 END
       WHERE id = $1::int`,
      [source.id, mdHash, becameVerified, candidates.length]
    );

    const outCount = await this.processCandidateItems(source, candidates, allowedTags, ctx);
    await logPipelineEvent(this.pool, {
      stage: 'scrape',
      level: 'info',
      source_id: source.id,
      items_in: candidates.length,
      items_out: outCount,
      duration_ms: Date.now() - startMs,
      message: `Scraped & extracted ${outCount}/${candidates.length} items from ${source.name}`,
    });
    return `Scraped & updated ${outCount}/${candidates.length} items`;
  }

  async pollScrapeSource(source: SourceRow): Promise<void> {
    return this.jobs.enqueueSafe(
      {
        type: 'poll_source',
        label: `Polling scrape source: ${source.name}`,
        current_step: `Fetching ${source.url}`,
        target_url: source.url,
        uses_gpu: true,
      },
      undefined,
      async (ctx) => {
        const summary = await this.pollScrapeSourceInternal(source, ctx);
        return { result: undefined, summary };
      }
    ).promise;
  }

  private async pollIcalSourceInternal(
    source: SourceRow,
    ctx: JobExecutionContext
  ): Promise<string> {
    const startMs = Date.now();
    try {
      ctx.update({
        current_step: `Downloading .ics calendar feed: ${source.url}`,
        target_url: source.url,
        uses_gpu: false,
      });
      const res = await ssrfSafeFetch(source.url, {
        timeoutMs: 15_000,
        maxBytes: 8 * 1024 * 1024,
        headers: { Accept: 'text/calendar, text/plain;q=0.9, */*;q=0.5' },
        signal: ctx.signal,
      });
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`iCal HTTP ${res.statusCode}`);
      }

      const grouped = parseIcsCalendarText(res.body.toString('utf8'), {
        sourceUrl: source.url,
        timezoneHint: source.timezone_hint,
      });

      // Expire any cancelled RECURRENCE-ID exception rows without expiring master
      if (grouped.expireUrls.length > 0) {
        const expireHashes = grouped.expireUrls.map((u) => hashUrl(u));
        await this.pool.query(
          `UPDATE items
           SET expires_at = NOW(),
               attributes = jsonb_set(COALESCE(attributes, '{}'::jsonb), '{status}', '"cancelled"')
           WHERE url_hash = ANY($1::text[])`,
          [expireHashes]
        );
      }

      const allowedTags = await this.loadAllowedTags();
      const nowIso = new Date().toISOString();
      const candidates: CandidatePrePersist[] = grouped.items.map((ev) => {
        const tags = Array.from(new Set(source.auto_tags ?? [])).sort();
        const base: Omit<ItemRecordShape, 'content_hash'> = {
          url: ev.url,
          entity_type: 'event',
          title: ev.title,
          summary: ev.summary,
          image_url: null,
          published_at: nowIso,
          starts_at: ev.starts_at,
          ends_at: ev.ends_at,
          is_all_day: ev.is_all_day,
          timezone: ev.timezone,
          rrule: ev.rrule,
          rrule_until: ev.rrule_until,
          location_name: ev.location_name,
          location_address: ev.location_address,
          is_remote: false,
          price: null,
          is_free: false,
          tags,
          attributes: ev.attributes,
          raw_text: ev.summary,
          is_leaf_enriched: true,
        };
        return {
          urlHash: hashUrl(ev.url),
          isStub: false,
          item: {
            ...base,
            content_hash: computeItemContentHash(base),
          },
        };
      });

      await this.pool.query(
        `UPDATE sources
         SET consecutive_failures = 0,
             first_failing_at = NULL,
             last_polled_at = NOW(),
             empty_polls = CASE WHEN $2::int = 0 THEN empty_polls + 1 ELSE 0 END
         WHERE id = $1::int`,
        [source.id, candidates.length]
      );

      const outCount = await this.processCandidateItems(source, candidates, allowedTags, ctx);
      await logPipelineEvent(this.pool, {
        stage: 'ical',
        level: 'info',
        source_id: source.id,
        items_in: candidates.length,
        items_out: outCount,
        duration_ms: Date.now() - startMs,
        message: `Polled iCal ${source.name}: ${outCount}/${candidates.length} updated`,
      });
      return `Polled iCal (${outCount}/${candidates.length} events updated)`;
    } catch (err) {
      if (isAbortError(err)) throw err;
      const globalDefaultMins = await this.getGlobalDefaultPollIntervalMins();
      const backoff = evaluateSourceFailureBackoff({
        pollIntervalMins: source.poll_interval_mins,
        globalDefaultMins,
        prevConsecutiveFailures: source.consecutive_failures,
        prevFirstFailingAt: source.first_failing_at ?? null,
      });
      const nextStatus = backoff.shouldAutoPause ? 'paused' : source.status;
      await this.pool.query(
        `UPDATE sources
         SET consecutive_failures = $2::int,
             first_failing_at = COALESCE(first_failing_at, $4::timestamptz),
             status = $3::text,
             last_polled_at = NOW()
         WHERE id = $1::int`,
        [source.id, backoff.consecutiveFailures, nextStatus, backoff.firstFailingAt]
      );
      await logPipelineEvent(this.pool, {
        stage: 'ical',
        level: 'error',
        source_id: source.id,
        duration_ms: Date.now() - startMs,
        message: `iCal poll failed: ${(err as Error).message}`,
        details: {
          consecutive_failures: backoff.consecutiveFailures,
          retry_delay_mins: backoff.retryDelayMins,
          first_failing_at: backoff.firstFailingAt,
          status: nextStatus,
        },
      });
      return `iCal poll failed: ${(err as Error).message}`;
    }
  }

  async pollIcalSource(source: SourceRow): Promise<void> {
    return this.jobs.enqueueSafe(
      {
        type: 'poll_source',
        label: `Polling iCal calendar: ${source.name}`,
        current_step: `Downloading ${source.url}`,
        target_url: source.url,
        uses_gpu: false,
      },
      undefined,
      async (ctx) => {
        const summary = await this.pollIcalSourceInternal(source, ctx);
        return { result: undefined, summary };
      }
    ).promise;
  }

  private async ingestMinifluxEntriesInternal(
    entries: readonly MinifluxEntry[],
    ctx: JobExecutionContext
  ): Promise<number[]> {
    if (entries.length === 0) return [];
    const startMs = Date.now();
    const allowedTags = await this.loadAllowedTags();
    const processedEntryIds: number[] = [];
    let seenIdx = 0;

    // Group entries by Miniflux feed_id
    const byFeed = new Map<number, MinifluxEntry[]>();
    for (const e of entries) {
      if (!e || !e.feed_id) continue;
      let list = byFeed.get(e.feed_id);
      if (!list) {
        list = [];
        byFeed.set(e.feed_id, list);
      }
      list.push(e);
    }

    for (const [feedId, feedEntries] of Array.from(byFeed.entries())) {
      ctx.throwIfAborted();
      const sample = feedEntries[0];
      const rawFeedUrl =
        sample.feed?.feed_url || sample.feed?.site_url || `${this.config.minifluxUrl}/feeds/${feedId}`;
      const canonFeedUrl = canonicalizeUrl(rawFeedUrl) ?? rawFeedUrl;

      let sourceRes = await this.pool.query<SourceRow>(
        `SELECT id, name, url, source_type, miniflux_feed_id, status, is_verified_hub,
                auto_tags, timezone_hint, region_hint,
                CASE WHEN default_coords IS NOT NULL THEN ST_Y(default_coords::geometry) ELSE NULL END AS default_lat,
                CASE WHEN default_coords IS NOT NULL THEN ST_X(default_coords::geometry) ELSE NULL END AS default_lng,
                last_markdown_hash, consecutive_failures, empty_polls, poll_interval_mins
         FROM sources
         WHERE miniflux_feed_id = $1::bigint OR url = $2::text
         LIMIT 1`,
        [feedId, canonFeedUrl]
      );

      let source = sourceRes.rows[0];
      if (!source) {
        const inserted = await this.pool.query<SourceRow>(
          `INSERT INTO sources (name, url, source_type, miniflux_feed_id, status)
           VALUES ($1::text, $2::text, 'rss', $3::bigint, 'active')
           ON CONFLICT (url) DO UPDATE SET miniflux_feed_id = COALESCE(sources.miniflux_feed_id, EXCLUDED.miniflux_feed_id)
           RETURNING id, name, url, source_type, miniflux_feed_id, status, is_verified_hub,
                     auto_tags, timezone_hint, region_hint,
                     NULL::float8 AS default_lat, NULL::float8 AS default_lng,
                     last_markdown_hash, consecutive_failures, empty_polls, poll_interval_mins`,
          [(sample.feed?.title || `Miniflux Feed #${feedId}`).slice(0, 140), canonFeedUrl, feedId]
        );
        source = inserted.rows[0];
      }

      if (!source || source.status !== 'active') {
        // Drop entries if tombstoned or paused, still mark read so Miniflux queue stays clean
        processedEntryIds.push(...feedEntries.map((e) => e.id));
        continue;
      }

      const candidates: CandidatePrePersist[] = [];
      for (const entry of feedEntries) {
        ctx.throwIfAborted();
        seenIdx += 1;
        const canonEntryUrl = canonicalizeUrl(entry.url, source.url);
        if (!canonEntryUrl) {
          processedEntryIds.push(entry.id);
          continue;
        }
        const urlHash = hashUrl(canonEntryUrl);
        const fp = computeRssFingerprint(entry.title, entry.content, entry.enclosures);

        // Fast pre-LLM fingerprint check
        const suCheck = await this.pool.query<{ rss_fingerprint: string | null }>(
          `SELECT rss_fingerprint FROM seen_urls WHERE url_hash = $1::text`,
          [urlHash]
        );
        if (suCheck.rows.length > 0 && suCheck.rows[0].rss_fingerprint === fp) {
          await this.pool.query(
            `UPDATE seen_urls SET last_seen_at = NOW() WHERE url_hash = $1::text`,
            [urlHash]
          );
          processedEntryIds.push(entry.id);
          continue;
        }

        const enclosureImg = entry.enclosures?.find((enc) =>
          /^image\/(jpeg|png|webp|gif|avif)$/i.test(enc.mime_type ?? '')
        )?.url;

        const mdSnippet = `# ${entry.title}\nURL: ${canonEntryUrl}\n${enclosureImg ? `Image: ${enclosureImg}\n` : ''}\n${entry.content ?? ''}`;
        try {
          ctx.update({
            current_step: `Extracting RSS item ${seenIdx}/${entries.length} with ${this.config.ollamaChatModel} from ${canonEntryUrl}`,
            target_url: canonEntryUrl,
            progress_current: seenIdx,
            progress_total: entries.length,
            uses_gpu: true,
          });
          const extracted = await this.ollama.extractFromMarkdown({
            sourceUrl: canonEntryUrl,
            sourceName: source.name,
            timezoneHint: source.timezone_hint,
            regionHint: source.region_hint,
            markdown: mdSnippet,
            allowedTags,
            isLeafScrape: true,
            signal: ctx.signal,
          });
          const pubIso = entry.published_at
            ? new Date(entry.published_at).toISOString()
            : new Date().toISOString();

          if (extracted.items.length > 0) {
            const raw = extracted.items[0];
            const isReddit = isRedditHost(canonEntryUrl);
            const built = this.buildCandidateFromExtracted(
              {
                ...raw,
                url: canonEntryUrl,
                image_url: raw.image_url || enclosureImg || null,
                // Late-2026 Reddit constraint: never 1-hop Reddit links; fail open using Google Alert snippet
                is_stub: isReddit ? false : raw.is_stub,
              },
              source,
              pubIso,
              (entry.content ?? '').slice(0, 10_000),
              isReddit ? true : !raw.is_stub,
              fp
            );
            if (built) candidates.push(built);
          }
        } catch (err) {
          if (isAbortError(err)) throw err;
          // Leave unread if Ollama is unreachable so hourly reconciler retries cleanly!
          continue;
        }
        processedEntryIds.push(entry.id);
      }

      if (candidates.length > 0) {
        const outCount = await this.processCandidateItems(source, candidates, allowedTags, ctx);
        await logPipelineEvent(this.pool, {
          stage: 'miniflux',
          level: 'info',
          source_id: source.id,
          items_in: feedEntries.length,
          items_out: outCount,
          duration_ms: Date.now() - startMs,
          message: `Ingested ${outCount}/${feedEntries.length} Miniflux entries for ${source.name}`,
        });
      }
    }

    return processedEntryIds;
  }

  async ingestMinifluxEntries(entries: readonly MinifluxEntry[]): Promise<number[]> {
    if (entries.length === 0) return [];
    const firstFeedTitle = entries[0]?.feed?.title;
    const label = firstFeedTitle
      ? `Ingesting ${entries.length} RSS item(s) from ${firstFeedTitle}`
      : `Ingesting ${entries.length} RSS/Atom item(s) from Miniflux`;
    return this.jobs.enqueueSafe(
      {
        type: 'miniflux',
        label,
        current_step: `Preparing ${entries.length} RSS item(s)`,
        target_url: entries[0]?.url ?? null,
        progress_current: 0,
        progress_total: entries.length,
        uses_gpu: true,
      },
      [],
      async (ctx) => {
        const doneIds = await this.ingestMinifluxEntriesInternal(entries, ctx);
        return {
          result: doneIds,
          summary: `Processed ${doneIds.length}/${entries.length} RSS entries`,
        };
      }
    ).promise;
  }

  private async syncMinifluxFeedListInternal(ctx: JobExecutionContext): Promise<{
    totalFeeds: number;
    importedFeeds: number;
    cleanedRejected: number;
  }> {
    ctx.throwIfAborted();
    const startMs = Date.now();
    ctx.update({
      current_step: 'Fetching subscribed RSS/Atom feed list from Miniflux (GET /v1/feeds)…',
      uses_gpu: false,
    });

    const feeds = await this.miniflux.listFeeds(ctx.signal);
    let importedFeeds = 0;
    let cleanedRejected = 0;

    for (let i = 0; i < feeds.length; i++) {
      ctx.throwIfAborted();
      const mfFeed = feeds[i];
      if (!mfFeed || !mfFeed.id || mfFeed.disabled) continue;

      const rawUrl = (mfFeed.feed_url || mfFeed.site_url || '').trim();
      if (!rawUrl) continue;
      const canonUrl = canonicalizeUrl(rawUrl) ?? rawUrl;

      const existingRes = await this.pool.query<{
        id: number;
        url: string;
        status: string;
        miniflux_feed_id: number | null;
      }>(
        `SELECT id, url, status, miniflux_feed_id
         FROM sources
         WHERE miniflux_feed_id = $1::bigint OR url = $2::text
         LIMIT 1`,
        [mfFeed.id, canonUrl]
      );

      const existing = existingRes.rows[0];
      if (existing) {
        if (existing.status === 'rejected') {
          // Tombstoned source: never re-activate, and clean up the subscription in Miniflux
          await this.miniflux.deleteFeed(Number(mfFeed.id), ctx.signal).catch((err) => {
            if (isAbortError(err)) throw err;
          });
          if (existing.miniflux_feed_id !== null) {
            await this.pool.query(
              `UPDATE sources SET miniflux_feed_id = NULL WHERE id = $1::int`,
              [existing.id]
            );
          }
          cleanedRejected += 1;
          continue;
        }

        if (
          existing.miniflux_feed_id === null ||
          Number(existing.miniflux_feed_id) !== Number(mfFeed.id)
        ) {
          await this.pool.query(
            `UPDATE sources SET miniflux_feed_id = $2::bigint WHERE id = $1::int`,
            [existing.id, mfFeed.id]
          );
        }
        continue;
      }

      const feedTitle = (mfFeed.title || canonUrl).trim().slice(0, 140);
      await this.pool.query(
        `INSERT INTO sources (name, url, source_type, miniflux_feed_id, status)
         VALUES ($1::text, $2::text, 'rss', $3::bigint, 'active')
         ON CONFLICT (url) DO UPDATE
           SET miniflux_feed_id = COALESCE(sources.miniflux_feed_id, EXCLUDED.miniflux_feed_id)
         WHERE sources.status <> 'rejected'`,
        [feedTitle, canonUrl, mfFeed.id]
      );
      importedFeeds += 1;
    }

    if (importedFeeds > 0 || cleanedRejected > 0) {
      await logPipelineEvent(this.pool, {
        stage: 'miniflux',
        level: 'info',
        items_in: feeds.length,
        items_out: importedFeeds,
        duration_ms: Date.now() - startMs,
        message: `Synced Miniflux feed list: imported ${importedFeeds} new RSS source(s), cleaned ${cleanedRejected} rejected feed(s)`,
      });
    }

    return {
      totalFeeds: feeds.length,
      importedFeeds,
      cleanedRejected,
    };
  }

  private async syncMinifluxFeedsAndUnreadInternal(
    ctx: JobExecutionContext,
    options?: { skipFeedListSync?: boolean }
  ): Promise<MinifluxSyncSummary> {
    let feedSync = { totalFeeds: 0, importedFeeds: 0, cleanedRejected: 0 };
    if (!options?.skipFeedListSync) {
      feedSync = await this.syncMinifluxFeedListInternal(ctx);
    }

    ctx.throwIfAborted();
    ctx.update({
      current_step: 'Checking Miniflux for unread RSS/Atom entries…',
      uses_gpu: false,
    });
    const unread = await this.miniflux.getUnreadEntries(100, ctx.signal);
    let ingestedEntries = 0;
    if (unread.length > 0) {
      const doneIds = await this.ingestMinifluxEntriesInternal(unread, ctx);
      ingestedEntries = doneIds.length;
      if (doneIds.length > 0) {
        await this.miniflux.markEntriesRead(doneIds, ctx.signal);
      }
    }

    return {
      ...feedSync,
      ingestedEntries,
    };
  }

  public async syncMinifluxFeedListNow(signal?: AbortSignal): Promise<{
    totalFeeds: number;
    importedFeeds: number;
    cleanedRejected: number;
  }> {
    const inlineCtx: JobExecutionContext = {
      jobId: 'inline-miniflux-feed-sync',
      signal: signal ?? new AbortController().signal,
      update: () => {},
      throwIfAborted: () => {
        if (signal?.aborted) {
          throw signal.reason ?? new Error('Aborted');
        }
      },
    };
    return this.syncMinifluxFeedListInternal(inlineCtx);
  }

  public enqueueSyncMiniflux(options?: { skipFeedListSync?: boolean }): {
    jobId: string;
    promise: Promise<MinifluxSyncSummary>;
  } {
    return this.jobs.enqueueSafe(
      {
        type: 'miniflux',
        label: 'Syncing Miniflux RSS subscriptions & unread entries',
        current_step: 'Connecting to Miniflux API…',
        uses_gpu: false,
      },
      { totalFeeds: 0, importedFeeds: 0, cleanedRejected: 0, ingestedEntries: 0 },
      async (ctx) => {
        const res = await this.syncMinifluxFeedsAndUnreadInternal(ctx, options);
        return {
          result: res,
          summary: options?.skipFeedListSync
            ? `Ingested ${res.ingestedEntries} unread RSS item(s)`
            : `Imported ${res.importedFeeds} new RSS feed(s) (${res.totalFeeds} subscribed), ingested ${res.ingestedEntries} unread item(s)`,
        };
      }
    );
  }

  private async reconcileMinifluxAndSelfHealInternal(
    ctx: JobExecutionContext,
    options?: { skipFeedListSync?: boolean }
  ): Promise<string> {
    const startMs = Date.now();
    let reconciledCount = 0;
    let importedFeedsCount = 0;
    // 1. Sync subscribed Miniflux feeds (GET /v1/feeds) & reconcile unread entries (GET /v1/entries?status=unread)
    try {
      const mfSync = await this.syncMinifluxFeedsAndUnreadInternal(ctx, options);
      reconciledCount = mfSync.ingestedEntries;
      importedFeedsCount = mfSync.importedFeeds;
    } catch (err) {
      if (isAbortError(err)) throw err;
      await logPipelineEvent(this.pool, {
        stage: 'sync',
        level: 'warn',
        message: `Miniflux hourly reconcile skipped: ${(err as Error).message}`,
      });
    }

    // 2. Self-heal NULL embeddings across tags, feeds (cardinality(seed_topics) > 0), and active items
    let healedCount = 0;
    try {
      ctx.throwIfAborted();
      const nullTags = await this.pool.query<{
        slug: string;
        name: string;
        definition: string;
      }>(`SELECT slug, name, definition FROM tags WHERE tag_embedding IS NULL LIMIT 50`);
      if (nullTags.rows.length > 0) {
        ctx.update({
          current_step: `Self-healing ${nullTags.rows.length} missing tag embeddings (${this.config.ollamaEmbedModel})`,
          uses_gpu: true,
        });
        const vecs = await this.ollama.embedBatch(
          nullTags.rows.map((t) => formatTagEmbedInput(t)),
          ctx.signal
        );
        for (let i = 0; i < nullTags.rows.length; i++) {
          await this.pool.query(
            `UPDATE tags SET tag_embedding = $2::halfvec(1024) WHERE slug = $1::text`,
            [nullTags.rows[i].slug, toPgHalfvecLiteral(vecs[i])]
          );
          healedCount++;
        }
      }

      ctx.throwIfAborted();
      const nullFeeds = await this.pool.query<{ id: number; seed_topics: string[] }>(
        `SELECT id, seed_topics FROM feeds WHERE seed_embedding IS NULL AND cardinality(seed_topics) > 0 LIMIT 50`
      );
      if (nullFeeds.rows.length > 0) {
        ctx.update({
          current_step: `Self-healing ${nullFeeds.rows.length} missing feed topic embeddings (${this.config.ollamaEmbedModel})`,
          uses_gpu: true,
        });
        const vecs = await this.ollama.embedBatch(
          nullFeeds.rows.map((f) => formatFeedSeedEmbedInput(f.seed_topics)),
          ctx.signal
        );
        for (let i = 0; i < nullFeeds.rows.length; i++) {
          await this.pool.query(
            `UPDATE feeds SET seed_embedding = $2::halfvec(1024) WHERE id = $1::int`,
            [nullFeeds.rows[i].id, toPgHalfvecLiteral(vecs[i])]
          );
          healedCount++;
        }
      }

      ctx.throwIfAborted();
      const nullItems = await this.pool.query<{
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
          current_step: `Self-healing ${nullItems.rows.length} missing item embeddings (${this.config.ollamaEmbedModel})`,
          uses_gpu: true,
        });
        const vecs = await this.ollama.embedBatch(
          nullItems.rows.map((it) => formatItemEmbedInput(it)),
          ctx.signal
        );
        for (let i = 0; i < nullItems.rows.length; i++) {
          await this.pool.query(
            `UPDATE items SET embedding = $2::halfvec(1024) WHERE id = $1::bigint`,
            [nullItems.rows[i].id, toPgHalfvecLiteral(vecs[i])]
          );
          healedCount++;
        }
      }

      if (healedCount > 0) {
        await logPipelineEvent(this.pool, {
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
      await logPipelineEvent(this.pool, {
        stage: 'embed',
        level: 'warn',
        duration_ms: Date.now() - startMs,
        message: `Self-healer embed pass failed: ${(err as Error).message}`,
      });
    }

    // 3. Self-heal any feeds stuck at POINT(0 0) / NULL coords + active items missing location_coords
    let healedFeedsGeo = 0;
    let backfilledItemsGeo = 0;
    try {
      ctx.throwIfAborted();
      healedFeedsGeo = await this.selfHealFeedCenterCoords(ctx.signal);
      backfilledItemsGeo = await this.backfillMissingItemGeocodesInternal(ctx, 25);
    } catch (err) {
      if (isAbortError(err)) throw err;
      await logPipelineEvent(this.pool, {
        stage: 'geocode',
        level: 'warn',
        duration_ms: Date.now() - startMs,
        message: `Self-healer geocode backfill failed: ${(err as Error).message}`,
      });
    }

    return `Imported ${importedFeedsCount} RSS feed(s), reconciled ${reconciledCount} RSS item(s), healed ${healedCount} embedding(s), geocoded ${healedFeedsGeo} feed(s) & ${backfilledItemsGeo} item(s)`;
  }

  /**
   * Self-heals any feeds row where center_name is non-empty and center_coords is POINT(0 0) or NULL.
   * Run automatically on API startup and during hourly self-healing.
   */
  public async selfHealFeedCenterCoords(signal?: AbortSignal): Promise<number> {
    const res = await this.pool.query<{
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
      const geo = await this.geocoder.geocode(
        {
          locationAddress: row.center_name,
          locationName: row.center_name,
        },
        signal
      );
      const valid = normalizeCoordinates(geo.lat, geo.lng);
      if (valid) {
        const wkt = `POINT(${valid.lng} ${valid.lat})`;
        await this.pool.query(
          `UPDATE feeds
           SET center_coords = ST_GeogFromText($2::text)::geography
           WHERE id = $1::int`,
          [row.id, wkt]
        );
        healed += 1;
      } else if (row.is_zero_coords) {
        // Clear poisoned Null Island coordinates so the feed stops filtering around (0, 0)
        await this.pool.query(
          `UPDATE feeds
           SET center_coords = NULL
           WHERE id = $1::int`,
          [row.id]
        );
      }
    }

    if (healed > 0) {
      await logPipelineEvent(this.pool, {
        stage: 'geocode',
        level: 'info',
        items_in: res.rows.length,
        items_out: healed,
        message: `Self-healed center_coords for ${healed} feed(s) via ${this.geocoder.provider.name}`,
      });
    }
    return healed;
  }

  private async backfillMissingItemGeocodesInternal(
    ctx?: JobExecutionContext,
    limit = 25
  ): Promise<number> {
    ctx?.throwIfAborted();
    const startMs = Date.now();
    const candidates = await this.pool.query<{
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
        current_step: `Backfilling geocode (${i + 1}/${candidates.rows.length}) via ${this.geocoder.provider.name}: ${row.location_address.slice(0, 64)}`,
        progress_current: i + 1,
        progress_total: candidates.rows.length,
        uses_gpu: false,
      });

      const geo = await this.geocoder.geocode(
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
        await this.pool.query(
          `UPDATE items
           SET location_coords = ST_GeogFromText($2::text)::geography
           WHERE id = $1::bigint`,
          [row.id, wkt]
        );
        updated += 1;
      }
    }

    if (updated > 0) {
      await logPipelineEvent(this.pool, {
        stage: 'geocode',
        level: 'info',
        items_in: candidates.rows.length,
        items_out: updated,
        duration_ms: Date.now() - startMs,
        message: `Backfilled coordinates for ${updated}/${candidates.rows.length} item(s) via ${this.geocoder.provider.name}`,
      });
    }
    return updated;
  }

  public enqueueBackfillMissingItemGeocodes(limit = 50): {
    jobId: string;
    promise: Promise<number>;
  } {
    return this.jobs.enqueueSafe(
      {
        type: 'reconcile',
        label: `Backfilling missing item coordinates (${this.geocoder.provider.name})`,
        current_step: 'Querying active events, places & listings without coordinates…',
        uses_gpu: false,
      },
      0,
      async (ctx) => {
        const healedFeeds = await this.selfHealFeedCenterCoords(ctx.signal);
        const updated = await this.backfillMissingItemGeocodesInternal(ctx, limit);
        return {
          result: updated,
          summary: `Geocoded ${updated} item(s) and ${healedFeeds} feed center(s)`,
        };
      }
    );
  }

  public async backfillMissingItemGeocodes(limit = 25): Promise<number> {
    return this.enqueueBackfillMissingItemGeocodes(limit).promise;
  }

  async reconcileMinifluxAndSelfHeal(): Promise<void> {
    return this.jobs.enqueueSafe(
      {
        type: 'reconcile',
        label: 'RSS reconciliation & missing-embedding self-healer',
        current_step: 'Checking unread RSS entries & missing vectors',
        uses_gpu: true,
      },
      undefined,
      async (ctx) => {
        const summary = await this.reconcileMinifluxAndSelfHealInternal(ctx);
        return { result: undefined, summary };
      }
    ).promise;
  }

  private async loadFeedRowForQuery(feedId: number): Promise<{
    feed: FeedRowForQuery;
    posProtos: SqlPrototypeParam[];
    negProtos: SqlPrototypeParam[];
  } | null> {
    const res = await this.pool.query<Record<string, any>>(
      `SELECT
         id, slug, name, allowed_types, require_all_tags, require_any_tags, exclude_tags,
         require_any_keywords, require_all_keywords, exclude_keywords,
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
    const r = res.rows[0];
    const validCenter = normalizeCoordinates(r.center_lat, r.center_lng);
    const feed: FeedRowForQuery = {
      id: r.id,
      slug: r.slug,
      name: r.name,
      allowed_types: r.allowed_types ?? [],
      require_all_tags: r.require_all_tags ?? [],
      require_any_tags: r.require_any_tags ?? [],
      exclude_tags: r.exclude_tags ?? [],
      require_any_keywords: r.require_any_keywords ?? [],
      require_all_keywords: r.require_all_keywords ?? [],
      exclude_keywords: r.exclude_keywords ?? [],
      center_wkt: validCenter ? `POINT(${validCenter.lng} ${validCenter.lat})` : null,
      radius_miles: r.radius_miles !== null ? Number(r.radius_miles) : null,
      include_remote: Boolean(r.include_remote),
      max_price: r.max_price !== null ? Number(r.max_price) : null,
      allow_unpriced: Boolean(r.allow_unpriced),
      only_free: Boolean(r.only_free),
      max_age_days: r.max_age_days !== null ? Number(r.max_age_days) : null,
      seed_embedding_literal: r.seed_embedding_literal,
      custom_rules: Array.isArray(r.custom_rules) ? r.custom_rules : [],
      push_notify: Boolean(r.push_notify),
      push_min_prob: Number(r.push_min_prob ?? 0.7),
    };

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

    return { feed, posProtos, negProtos };
  }

  private async syncFeedRulesInternal(
    feedId: number,
    ctx?: JobExecutionContext
  ): Promise<string> {
    ctx?.throwIfAborted();
    const startMs = Date.now();
    const loaded = await this.loadFeedRowForQuery(feedId);
    if (!loaded) return 'Feed not found';
    const { feed, posProtos, negProtos } = loaded;

    let verifiedCount = 0;
    if (feed.custom_rules.length > 0) {
      // Find top 4W-filtered candidates regardless of current rule verdict
      const preQuery = compileFeedStreamSql({
        feed,
        positivePrototypes: posProtos,
        negativePrototypes: negProtos,
        asOfTs: new Date().toISOString(),
        refreshSeed: 0,
        limit: 50,
        offset: 0,
        forAlerts: false,
        skipCustomRules: true,
      });

      const candRes = await this.pool.query<Record<string, any>>(
        preQuery.sql,
        preQuery.values
      );

      for (let i = 0; i < candRes.rows.length; i++) {
        ctx?.throwIfAborted();
        const item = candRes.rows[i];
        for (const rule of feed.custom_rules as CustomRule[]) {
          ctx?.throwIfAborted();
          const check = await this.pool.query<{ verdict: string }>(
            `SELECT verdict FROM rule_verifications
             WHERE item_id = $1::bigint AND rule_hash = $2::text AND content_hash = $3::text`,
            [item.id, rule.rule_hash, item.content_hash]
          );
          if (check.rows.length > 0) continue;

          try {
            ctx?.update({
              current_step: `Evaluating AI rule (${i + 1}/${candRes.rows.length}) with ${this.config.ollamaChatModel} for "${feed.name}"`,
              target_url: item.url ?? null,
              progress_current: i + 1,
              progress_total: candRes.rows.length,
              uses_gpu: true,
            });
            const itemDesc = `[${item.entity_type}] ${item.title}\nSummary: ${item.summary ?? ''}\nLocation: ${item.location_name ?? 'N/A'}\nPrice: ${item.is_free ? 'Free' : item.price ?? 'Unpriced'}\nTags: ${(item.tags ?? []).join(', ')}\nAttributes: ${JSON.stringify(item.attributes ?? {})}`;
            const verdictRes = await this.ollama.verifyCustomRule({
              rulePrompt: rule.prompt,
              itemText: itemDesc,
              signal: ctx?.signal,
            });
            await this.pool.query(
              `INSERT INTO rule_verifications (item_id, rule_hash, content_hash, verdict, reason, verified_at)
               VALUES ($1::bigint, $2::text, $3::text, $4::text, $5::text, NOW())
               ON CONFLICT (item_id, rule_hash) DO UPDATE
                 SET content_hash = EXCLUDED.content_hash,
                     verdict = EXCLUDED.verdict,
                     reason = EXCLUDED.reason,
                     verified_at = NOW()`,
              [
                item.id,
                rule.rule_hash,
                item.content_hash,
                verdictRes.verdict,
                verdictRes.reason,
              ]
            );
            verifiedCount++;
          } catch (err) {
            if (isAbortError(err)) throw err;
            // leave unverified for next retry
          }
        }
      }

      if (verifiedCount > 0) {
        await logPipelineEvent(this.pool, {
          stage: 'rules',
          level: 'info',
          items_in: candRes.rows.length,
          items_out: verifiedCount,
          duration_ms: Date.now() - startMs,
          message: `Verified ${verifiedCount} custom rule checks for feed ${feed.slug}`,
        });
      }
    }

    if (feed.push_notify) {
      await this.evaluateFeedAlerts(feedId, ctx?.signal);
    }

    return `Verified ${verifiedCount} rule check(s) for ${feed.name}`;
  }

  async syncFeedRules(feedId: number): Promise<void> {
    return this.jobs.enqueueSafe(
      {
        type: 'rules',
        label: `Evaluating custom AI rules (feed #${feedId})`,
        current_step: 'Loading candidate posts for custom AI rules',
        uses_gpu: true,
      },
      undefined,
      async (ctx) => {
        const summary = await this.syncFeedRulesInternal(feedId, ctx);
        return { result: undefined, summary };
      }
    ).promise;
  }

  async evaluateFeedAlerts(feedId: number, signal?: AbortSignal): Promise<void> {
    const loaded = await this.loadFeedRowForQuery(feedId);
    if (!loaded || !loaded.feed.push_notify) return;

    const alertSql = compileFeedStreamSql({
      feed: loaded.feed,
      positivePrototypes: loaded.posProtos,
      negativePrototypes: loaded.negProtos,
      asOfTs: new Date().toISOString(),
      refreshSeed: 0,
      limit: 25,
      offset: 0,
      forAlerts: true,
    });

    const matches = await this.pool.query<Record<string, any>>(
      alertSql.sql,
      alertSql.values
    );

    let sent = 0;
    for (const row of matches.rows) {
      const probPct = Math.round(Number(row.probability) * 100);
      const isPriceDrop =
        row.notified_at !== null &&
        row.entity_type === 'listing' &&
        row.eff_price !== null;
      const titlePrefix = isPriceDrop ? `[Price Drop -> $${row.eff_price}]` : `[${probPct}%]`;

      const delivered = await this.ntfy.sendAlert(
        {
          title: `${titlePrefix} ${loaded.feed.name}: ${row.title}`,
          message: row.summary || row.location_name || row.url,
          clickUrl: row.url,
          tags: row.tags ?? [],
        },
        signal
      );

      if (delivered || !this.config.ntfyUrl) {
        await this.pool.query(
          `INSERT INTO feed_interactions (feed_id, item_id, notified_at, notified_price, updated_at)
           VALUES ($1::int, $2::bigint, NOW(), $3::numeric, NOW())
           ON CONFLICT (feed_id, item_id) DO UPDATE
             SET notified_at = NOW(),
                 notified_price = EXCLUDED.notified_price,
                 updated_at = NOW()`,
          [feedId, row.id, row.eff_price]
        );
        if (delivered) sent++;
      }
    }

    if (sent > 0) {
      await logPipelineEvent(this.pool, {
        stage: 'alerts',
        level: 'info',
        items_in: matches.rows.length,
        items_out: sent,
        message: `Sent ${sent} ntfy push alerts for feed ${loaded.feed.slug}`,
      });
    }
  }

  private async syncAllActiveFeedsRulesAndAlertsInternal(
    ctx?: JobExecutionContext
  ): Promise<void> {
    const feeds = await this.pool.query<{ id: number }>(
      `SELECT id FROM feeds WHERE is_active = TRUE AND (jsonb_array_length(custom_rules) > 0 OR push_notify = TRUE)`
    );
    for (const f of feeds.rows) {
      ctx?.throwIfAborted();
      await this.syncFeedRulesInternal(f.id, ctx);
    }
  }

  async syncAllActiveFeedsRulesAndAlerts(): Promise<void> {
    return this.jobs.enqueueSafe(
      {
        type: 'rules',
        label: 'Evaluating custom AI rules & push alerts across active feeds',
        uses_gpu: true,
      },
      undefined,
      async (ctx) => {
        await this.syncAllActiveFeedsRulesAndAlertsInternal(ctx);
        return { result: undefined, summary: 'Evaluated active feed rules & alerts' };
      }
    ).promise;
  }

  async backfillTagRetroactive(tag: {
    slug: string;
    name: string;
    definition: string;
    embeddingLiteral: string;
  }): Promise<void> {
    return this.jobs.enqueueSafe(
      {
        type: 'tag_backfill',
        label: `Backfilling tag #${tag.slug} across existing posts`,
        current_step: `Matching candidate posts for #${tag.slug}`,
        uses_gpu: true,
      },
      undefined,
      async (ctx) => {
        const startMs = Date.now();
        try {
          const candidatesRes = await this.pool.query<{
            id: number;
            title: string;
            summary: string | null;
          }>(`SELECT id, title, summary FROM match_items_for_tag($1::halfvec(1024), 150)`, [
            tag.embeddingLiteral,
          ]);

          const matchedIds: number[] = [];
          const totalBatches = Math.max(1, Math.ceil(candidatesRes.rows.length / 25));
          for (let i = 0; i < candidatesRes.rows.length; i += 25) {
            ctx.throwIfAborted();
            const batchIdx = Math.floor(i / 25) + 1;
            ctx.update({
              current_step: `Verifying tag #${tag.slug} batch ${batchIdx}/${totalBatches} with ${this.config.ollamaChatModel}`,
              progress_current: batchIdx,
              progress_total: totalBatches,
              uses_gpu: true,
            });
            const batch = candidatesRes.rows.slice(i, i + 25);
            const ids = await this.ollama.verifyTagBatch({
              tagSlug: tag.slug,
              tagName: tag.name,
              tagDefinition: tag.definition,
              candidates: batch,
              signal: ctx.signal,
            });
            matchedIds.push(...ids);
          }

          if (matchedIds.length > 0) {
            await this.pool.query(
              `UPDATE items
               SET tags = (SELECT ARRAY(SELECT DISTINCT unnest(array_append(tags, $2::text)) ORDER BY 1))
               WHERE id = ANY($1::bigint[]) AND NOT (tags @> ARRAY[$2::text]::text[])`,
              [matchedIds, tag.slug]
            );
          }

          await this.syncAllActiveFeedsRulesAndAlertsInternal(ctx);
          await logPipelineEvent(this.pool, {
            stage: 'sync',
            level: 'info',
            items_in: candidatesRes.rows.length,
            items_out: matchedIds.length,
            duration_ms: Date.now() - startMs,
            message: `Retroactively backfilled tag "${tag.slug}" onto ${matchedIds.length} items`,
          });
          return {
            result: undefined,
            summary: `Tagged ${matchedIds.length} matching post(s) with #${tag.slug}`,
          };
        } catch (err) {
          if (isAbortError(err)) throw err;
          await logPipelineEvent(this.pool, {
            stage: 'sync',
            level: 'warn',
            duration_ms: Date.now() - startMs,
            message: `Tag backfill failed for ${tag.slug}: ${(err as Error).message}`,
          });
          return {
            result: undefined,
            summary: `Tag backfill failed: ${(err as Error).message}`,
          };
        }
      }
    ).promise;
  }

  public enqueueAutonomousScout(): { jobId: string; promise: Promise<number> } {
    return this.jobs.enqueueSafe(
      {
        type: 'scout',
        label: 'Auto-Scout: discovering new websites via SearXNG',
        current_step: 'Loading feeds with Auto-Discover enabled…',
        uses_gpu: false,
      },
      0,
      async (ctx) => {
        const startMs = Date.now();
        const feedsRes = await this.pool.query<{
          id: number;
          name: string;
          seed_topics: string[];
          center_name: string | null;
          allowed_types: EntityType[];
        }>(
          `SELECT id, name, seed_topics, center_name, allowed_types
           FROM feeds
           WHERE is_active = TRUE AND auto_scout = TRUE`
        );

        const searchPlan: Array<{
          feed: (typeof feedsRes.rows)[number];
          phrase: string;
        }> = [];
        for (const feed of feedsRes.rows) {
          for (const phrase of compileNaturalScoutPhrases(feed)) {
            searchPlan.push({ feed, phrase });
          }
        }

        let discoveredCount = 0;
        ctx.update({
          progress_current: 0,
          progress_total: searchPlan.length,
          current_step:
            searchPlan.length === 0
              ? 'No feeds have Auto-Discover enabled'
              : `Prepared ${searchPlan.length} SearXNG search phrase(s)`,
        });

        for (let idx = 0; idx < searchPlan.length; idx++) {
          ctx.throwIfAborted();
          const { feed, phrase } = searchPlan[idx];
          ctx.update({
            current_step: `Searching SearXNG (${idx + 1}/${searchPlan.length}): "${phrase}"`,
            target_url: null,
            progress_current: idx + 1,
            progress_total: searchPlan.length,
            uses_gpu: false,
          });

          let results;
          try {
            results = await this.searxng.search(phrase, ctx.signal);
          } catch (err) {
            if (isAbortError(err)) throw err;
            continue;
          }

          for (const hit of results.slice(0, 5)) {
            ctx.throwIfAborted();
            const canonUrl = canonicalizeUrl(hit.url);
            if (!canonUrl || isRedditHost(canonUrl)) continue;

            // Check existing or tombstoned source on hub URL
            const existingHub = await this.pool.query<{ id: number; status: string }>(
              `SELECT id, status FROM sources WHERE url = $1::text`,
              [canonUrl]
            );
            if (existingHub.rows.length > 0) continue;

            try {
              ctx.update({
                current_step: `Probing candidate website (${idx + 1}/${searchPlan.length}): ${canonUrl}`,
                target_url: canonUrl,
                uses_gpu: false,
              });
              const probe = await ssrfSafeFetch(canonUrl, {
                timeoutMs: 10_000,
                maxBytes: 512 * 1024,
                signal: ctx.signal,
              });
              if (probe.statusCode < 200 || probe.statusCode >= 300) continue;

              const ct = probe.contentType;
              // 1. Direct .ics feed
              if (ct.includes('text/calendar') || /\.ics$/i.test(new URL(canonUrl).pathname)) {
                await this.pool.query(
                  `INSERT INTO sources (name, url, source_type, status, region_hint)
                   VALUES ($1::text, $2::text, 'ical', 'active', $3::text)
                   ON CONFLICT (url) DO NOTHING`,
                  [(hit.title || canonUrl).slice(0, 140), canonUrl, feed.center_name]
                );
                discoveredCount++;
                continue;
              }

              // 2. Direct RSS/Atom XML
              if (/rss|atom|xml/i.test(ct)) {
                const mfId = await this.miniflux
                  .createFeed(canonUrl, 1, ctx.signal)
                  .catch((err) => {
                    if (isAbortError(err)) throw err;
                    return null;
                  });
                await this.pool.query(
                  `INSERT INTO sources (name, url, source_type, miniflux_feed_id, status, region_hint)
                   VALUES ($1::text, $2::text, 'rss', $3::bigint, 'active', $4::text)
                   ON CONFLICT (url) DO NOTHING`,
                  [(hit.title || canonUrl).slice(0, 140), canonUrl, mfId, feed.center_name]
                );
                discoveredCount++;
                continue;
              }

              // 3. HTML page -> check <link rel="alternate"> RSS/Atom first (including tombstone check!)
              if (ct.includes('text/html')) {
                const html = probe.body.toString('utf8');
                const altFeedUrl = discoverAlternateFeedUrl(html, canonUrl);
                if (altFeedUrl) {
                  const altExisting = await this.pool.query<{ id: number }>(
                    `SELECT id FROM sources WHERE url = $1::text`,
                    [altFeedUrl]
                  );
                  if (altExisting.rows.length > 0) continue;

                  const mfId = await this.miniflux
                    .createFeed(altFeedUrl, 1, ctx.signal)
                    .catch((err) => {
                      if (isAbortError(err)) throw err;
                      return null;
                    });
                  await this.pool.query(
                    `INSERT INTO sources (name, url, source_type, miniflux_feed_id, status, region_hint)
                     VALUES ($1::text, $2::text, 'rss', $3::bigint, 'active', $4::text)
                     ON CONFLICT (url) DO NOTHING`,
                    [(hit.title || altFeedUrl).slice(0, 140), altFeedUrl, mfId, feed.center_name]
                  );
                  discoveredCount++;
                } else {
                  await this.pool.query(
                    `INSERT INTO sources (name, url, source_type, status, region_hint)
                     VALUES ($1::text, $2::text, 'scrape', 'active', $3::text)
                     ON CONFLICT (url) DO NOTHING`,
                    [(hit.title || canonUrl).slice(0, 140), canonUrl, feed.center_name]
                  );
                  discoveredCount++;
                }
              }
            } catch (err) {
              if (isAbortError(err)) throw err;
              // skip unreachable/SSRF-blocked scout hits
            }
          }
        }

        await logPipelineEvent(this.pool, {
          stage: 'scout',
          level: 'info',
          items_in: feedsRes.rows.length,
          items_out: discoveredCount,
          duration_ms: Date.now() - startMs,
          message: `Autonomous scout discovered ${discoveredCount} new source(s) (ready for scheduled or per-source polling)`,
        });
        return {
          result: discoveredCount,
          summary: `Discovered ${discoveredCount} new source${discoveredCount === 1 ? '' : 's'}`,
        };
      }
    );
  }

  async runAutonomousScout(): Promise<number> {
    return this.enqueueAutonomousScout().promise;
  }

  public enqueuePollAllSources(options?: {
    forceAll?: boolean;
    includeReconcile?: boolean;
  }): { jobId: string; promise: Promise<number> } {
    const forceAll = Boolean(options?.forceAll);
    const includeReconcile = Boolean(options?.includeReconcile);
    // Controlled batch limit: scheduled 5-min ticks drain at most 3 due sources per cycle
    // so newly scouted sources never cause a 25-source GPU storm.
    const batchLimit = forceAll ? 25 : 3;

    return this.jobs.enqueueSafe(
      {
        type: 'poll_all',
        label: forceAll
          ? 'Manual poll: active websites, calendars & RSS'
          : 'Scheduled poll: due websites & calendars',
        current_step: 'Querying due sources…',
        uses_gpu: true,
      },
      0,
      async (ctx) => {
        let preSyncedFeeds = false;
        if (includeReconcile) {
          try {
            await this.syncMinifluxFeedListInternal(ctx);
            preSyncedFeeds = true;
          } catch (err) {
            if (isAbortError(err)) throw err;
            await logPipelineEvent(this.pool, {
              stage: 'miniflux',
              level: 'warn',
              message: `Miniflux feed-list sync skipped during poll: ${(err as Error).message}`,
            });
          }
        }

        const globalDefaultMins = await this.getGlobalDefaultPollIntervalMins();
        const res = await this.pool.query<SourceRow>(
          `SELECT
             id, name, url, source_type, miniflux_feed_id, status, is_verified_hub,
             auto_tags, timezone_hint, region_hint,
             CASE WHEN default_coords IS NOT NULL THEN ST_Y(default_coords::geometry) ELSE NULL END AS default_lat,
             CASE WHEN default_coords IS NOT NULL THEN ST_X(default_coords::geometry) ELSE NULL END AS default_lng,
             last_markdown_hash, consecutive_failures, first_failing_at, empty_polls, poll_interval_mins
           FROM sources
           WHERE status = 'active'
             AND source_type IN ('scrape', 'ical')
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
          [forceAll, batchLimit, globalDefaultMins]
        );

        ctx.update({
          progress_current: 0,
          progress_total: res.rows.length,
          current_step:
            res.rows.length === 0
              ? 'No scrape or iCal sources currently due'
              : `Polling ${res.rows.length} source(s)…`,
        });

        for (let i = 0; i < res.rows.length; i++) {
          ctx.throwIfAborted();
          const src = res.rows[i];
          src.timezone_hint = normalizeIanaTimezone(src.timezone_hint, 'America/Los_Angeles');
          ctx.update({
            label: `${forceAll ? 'Manual poll' : 'Scheduled poll'} (${i + 1}/${res.rows.length}): ${src.name}`,
            target_url: src.url,
            progress_current: i + 1,
            progress_total: res.rows.length,
          });
          if (src.source_type === 'ical') {
            await this.pollIcalSourceInternal(src, ctx);
          } else if (src.source_type === 'scrape') {
            await this.pollScrapeSourceInternal(src, ctx);
          }
        }

        if (includeReconcile) {
          ctx.throwIfAborted();
          await this.reconcileMinifluxAndSelfHealInternal(ctx, {
            skipFeedListSync: preSyncedFeeds,
          });
        }

        return {
          result: res.rows.length,
          summary: `Polled ${res.rows.length} source${res.rows.length === 1 ? '' : 's'}${includeReconcile ? ' + RSS/embeddings reconciled' : ''}`,
        };
      }
    );
  }

  async pollAllDueSources(forceAll = false): Promise<number> {
    if (!forceAll && this.jobs.hasActiveOrQueuedType('poll_all')) {
      return 0;
    }
    return this.enqueuePollAllSources({ forceAll, includeReconcile: false }).promise;
  }

  public async lookupSourceById(sourceId: number): Promise<SourceRow | null> {
    const res = await this.pool.query<SourceRow>(
      `SELECT
         id, name, url, source_type, miniflux_feed_id, status, is_verified_hub,
         auto_tags, timezone_hint, region_hint,
         CASE WHEN default_coords IS NOT NULL THEN ST_Y(default_coords::geometry) ELSE NULL END AS default_lat,
         CASE WHEN default_coords IS NOT NULL THEN ST_X(default_coords::geometry) ELSE NULL END AS default_lng,
         last_markdown_hash, consecutive_failures, first_failing_at, empty_polls, poll_interval_mins
       FROM sources
       WHERE id = $1::int`,
      [sourceId]
    );
    if (res.rows.length === 0) return null;
    const src = res.rows[0];
    src.timezone_hint = normalizeIanaTimezone(src.timezone_hint, 'America/Los_Angeles');
    return src;
  }

  public enqueuePollSingleSource(
    source: SourceRow,
    options?: { skipMinifluxRefresh?: boolean }
  ): {
    jobId: string;
    promise: Promise<string>;
  } {
    return this.jobs.enqueueSafe(
      {
        type: 'poll_source',
        label: `Polling ${source.source_type} source: ${source.name}`,
        current_step: `Starting poll for ${source.url}`,
        target_url: source.url,
        uses_gpu: source.source_type !== 'ical',
      },
      'Cancelled by user',
      async (ctx) => {
        if (source.source_type === 'ical') {
          const summary = await this.pollIcalSourceInternal(source, ctx);
          return { result: summary, summary };
        }
        if (source.source_type === 'scrape') {
          const summary = await this.pollScrapeSourceInternal(source, ctx);
          return { result: summary, summary };
        }

        // RSS source: refresh feed in Miniflux (unless newly added) and reconcile unread entries
        if (!options?.skipMinifluxRefresh && source.miniflux_feed_id !== null) {
          ctx.update({
            current_step: `Refreshing RSS feed in Miniflux (PUT /v1/feeds/${source.miniflux_feed_id}/refresh)…`,
            target_url: source.url,
            uses_gpu: false,
          });
          await this.miniflux.refreshFeed(Number(source.miniflux_feed_id), ctx.signal);
        }

        ctx.update({
          current_step: `Fetching unread RSS entries from Miniflux for ${source.name}`,
          target_url: source.url,
          uses_gpu: false,
        });
        const unread = await this.miniflux.getUnreadEntries(100, ctx.signal);
        const matching = unread.filter((e) => {
          if (source.miniflux_feed_id !== null && Number(e.feed_id) === Number(source.miniflux_feed_id)) {
            return true;
          }
          const entryFeedUrl = e.feed?.feed_url ? canonicalizeUrl(e.feed.feed_url) : null;
          return entryFeedUrl === source.url;
        });

        await this.pool.query(
          `UPDATE sources SET last_polled_at = NOW() WHERE id = $1::int`,
          [source.id]
        );

        if (matching.length === 0) {
          return {
            result: 'No unread RSS items waiting in Miniflux',
            summary: 'No unread RSS items waiting in Miniflux',
          };
        }

        const doneIds = await this.ingestMinifluxEntriesInternal(matching, ctx);
        if (doneIds.length > 0) {
          await this.miniflux.markEntriesRead(doneIds, ctx.signal);
        }
        const summary = `Ingested ${doneIds.length}/${matching.length} unread RSS item(s)`;
        return { result: summary, summary };
      }
    );
  }

  /**
   * Nightly 3:30 AM GC executing the exact 4 non-destructive maintenance SQL statements.
   */
  async runNightlyGc(): Promise<void> {
    return this.jobs.enqueueSafe(
      {
        type: 'gc',
        label: 'Database cleanup (expired item garbage collection)',
        current_step: 'Removing expired unbookmarked items & old logs…',
        uses_gpu: false,
      },
      undefined,
      async (ctx) => {
        ctx.throwIfAborted();
        const startMs = Date.now();
        const delItems = await this.pool.query(
          `DELETE FROM items i
           WHERE i.expires_at < NOW() - INTERVAL '24 hours'
             AND NOT EXISTS (SELECT 1 FROM bookmarks b WHERE b.item_id = i.id)
             AND NOT EXISTS (SELECT 1 FROM feed_interactions fi WHERE fi.item_id = i.id AND fi.reaction IS NOT NULL)`
        );

        const trimRaw = await this.pool.query(
          `UPDATE items i
           SET raw_text = NULL
           WHERE i.expires_at < NOW() - INTERVAL '24 hours'
             AND i.raw_text IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM bookmarks b WHERE b.item_id = i.id)`
        );

        const delRules = await this.pool.query(
          `DELETE FROM rule_verifications rv
           WHERE NOT EXISTS (
             SELECT 1
             FROM feeds f, jsonb_array_elements(f.custom_rules) r
             WHERE r->>'rule_hash' = rv.rule_hash
           )`
        );

        const delSeen = await this.pool.query(
          `DELETE FROM seen_urls
           WHERE last_seen_at < NOW() - INTERVAL '365 days'
             AND canonical_item_id IS NULL`
        );

        const delLogs = await this.pool.query(
          `DELETE FROM pipeline_logs
           WHERE created_at < NOW() - INTERVAL '7 days'`
        );

        await logPipelineEvent(this.pool, {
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

        return {
          result: undefined,
          summary: `Deleted ${delItems.rowCount ?? 0} expired item(s), pruned ${delLogs.rowCount ?? 0} old log(s)`,
        };
      }
    ).promise;
  }
}
