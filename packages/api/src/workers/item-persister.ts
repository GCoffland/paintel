import {
  atomicRatchetMerge,
  canOneHopEnrich,
  canonicalizeUrl,
  clampAndNormalizeSchedule,
  computeExpiresAt,
  computeItemContentHash,
  enforceAttributeKeyCap,
  formatItemEmbedInput,
  hashUrl,
  mintHubItemUrl,
  toPgHalfvecLiteral,
  type ItemRecordShape,
} from '@paintel/shared';
import { ssrfSafeFetchImage } from '../security/ssrf-guard.js';
import { computeImageDHash, isDedupEligibleDHash } from '../services/image-dhash.js';
import { kvArrayToAttributes, type ExtractedRawItem } from '../services/ollama.js';
import { isAbortError, type JobExecutionContext } from './job-manager.js';
import { classifySeenUrlState } from './pipeline-helpers.js';
import { syncAllActiveFeedsRulesAndAlertsInternal } from './rule-verifier.js';
import type { CandidatePrePersist, SourceRow, WorkerDeps } from './types.js';

export function buildCandidateFromExtracted(
  raw: ExtractedRawItem,
  source: SourceRow,
  publishedAtIso: string,
  rawTextFallback: string | null,
  isLeafEnriched: boolean,
  rssFingerprint?: string | null
): CandidatePrePersist | null {
  const title =
    typeof raw.title === 'string' ? raw.title.trim() : String(raw.title ?? '').trim();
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
    raw.price !== null &&
    raw.price !== undefined &&
    Number.isFinite(raw.price) &&
    raw.price >= 0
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
    location_name:
      typeof raw.location_name === 'string' ? raw.location_name.trim() || null : null,
    location_address:
      typeof raw.location_address === 'string' ? raw.location_address.trim() || null : null,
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

export async function processCandidateItems(
  deps: WorkerDeps,
  source: SourceRow,
  candidates: CandidatePrePersist[],
  allowedTags: Array<{ slug: string; definition: string }>,
  ctx?: JobExecutionContext
): Promise<number> {
  if (candidates.length === 0) return 0;
  ctx?.throwIfAborted();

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

  const existingMap = await deps.repos.items.lookupSeenUrls3State(hashes);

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

      if (verdict === 'zombie') {
        await deps.repos.items.touchSeenUrl(cand.urlHash);
        continue;
      }

      if (verdict === 'alias') {
        await deps.repos.items.touchSeenUrl(cand.urlHash);
        await deps.repos.items.touchItemLease(Number(row.item_id));
        await deps.repos.items.upsertItemSource(Number(row.item_id), source.id);
        continue;
      }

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
        await deps.repos.items.touchSeenUrl(cand.urlHash);
        await deps.repos.items.touchItemLastSeen(Number(row.item_id));
        await deps.repos.items.upsertItemSource(Number(row.item_id), source.id);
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
          price:
            row.price !== null && row.price !== undefined ? Number(row.price) : null,
          is_free: Boolean(row.is_free),
          tags: Array.isArray(row.tags) ? row.tags : [],
          attributes: row.attributes ?? {},
          raw_text: row.raw_text,
          is_leaf_enriched: Boolean(row.is_leaf_enriched),
          content_hash: row.content_hash,
        }
      : null;

    let workingItem = cand.item;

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
        const leafScrape = await deps.firecrawl.scrape(workingItem.url, ctx?.signal);
        if (leafScrape.ok && leafScrape.markdown.trim().length > 0) {
          ctx?.update({
            current_step: `Extracting 1-hop details with ${deps.config.ollamaChatModel} from ${workingItem.url}`,
            target_url: workingItem.url,
            uses_gpu: true,
          });
          const leafExtract = await deps.ollama.extractFromMarkdown({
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
            const leafBuilt = buildCandidateFromExtracted(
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
        await deps.repos.logs.insertLog({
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
        await deps.repos.logs.insertLog({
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

    let imageDhashBits: string | null = null;
    let imageDedupEligible = false;
    if (
      workingItem.image_url &&
      (workingItem.entity_type === 'media' ||
        (!workingItem.summary && !workingItem.is_leaf_enriched))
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

        if (workingItem.entity_type === 'media' && imageDedupEligible && !existingItem) {
          const dupMedia = await deps.repos.items.findDuplicateMediaByDhash(imageDhashBits);
          if (dupMedia) {
            await deps.repos.items.upsertSeenUrl({
              urlHash: cand.urlHash,
              url: workingItem.url,
              canonicalItemId: dupMedia.id,
              rssFingerprint: cand.rssFingerprint ?? null,
            });
            await deps.repos.items.upsertItemSource(dupMedia.id, source.id);
            continue;
          }
        }

        if (
          !cand.isFastRss &&
          ((workingItem.entity_type === 'media' && !workingItem.attributes.vibe) ||
            (workingItem.entity_type === 'event' && !workingItem.starts_at))
        ) {
          ctx?.update({
            current_step: `Running vision OCR with ${deps.config.ollamaChatModel} on ${workingItem.image_url}`,
            target_url: workingItem.image_url,
            uses_gpu: true,
          });
          const ocr = await deps.ollama.extractFromVisionImage({
            imageBase64: imgRes.body.toString('base64'),
            sourceUrl: workingItem.url,
            titleHint: workingItem.title,
            timezoneHint: source.timezone_hint,
            allowedTags,
            signal: ctx?.signal,
          });
          if (ocr.items.length > 0) {
            const ocrBuilt = buildCandidateFromExtracted(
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
      }
    }

    let merged = existingItem ? atomicRatchetMerge(existingItem, workingItem) : workingItem;

    if (existingItem && merged.content_hash === existingItem.content_hash) {
      await deps.pool.query(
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
      await deps.pool.query(
        `UPDATE seen_urls
         SET rss_fingerprint = COALESCE($2::text, rss_fingerprint),
             last_seen_at = NOW()
         WHERE url_hash = $1::text`,
        [cand.urlHash, cand.rssFingerprint ?? null]
      );
      await deps.repos.items.upsertItemSource(Number(row!.item_id), source.id);
      continue;
    }

    let coordsWkt: string | null = null;
    if (!merged.is_remote || merged.location_address || merged.location_name) {
      ctx?.update({
        current_step: `Geocoding (${deps.geocoder.provider.name}) location for "${merged.title.slice(0, 64)}"`,
        uses_gpu: false,
      });
      const geo = await deps.geocoder.geocode(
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

    let embeddingLiteral: string | null = null;
    try {
      ctx?.update({
        current_step: `Embedding item with ${deps.config.ollamaEmbedModel}: "${merged.title.slice(0, 64)}"`,
        target_url: merged.url,
        uses_gpu: true,
      });
      const embedText = formatItemEmbedInput(merged);
      const [vec] = await deps.ollama.embedBatch([embedText], ctx?.signal);
      embeddingLiteral = toPgHalfvecLiteral(vec);
    } catch (err) {
      if (isAbortError(err)) throw err;
      await deps.repos.logs.insertLog({
        stage: 'embed',
        level: 'warn',
        source_id: source.id,
        items_in: 1,
        items_out: 0,
        message: `Item embed deferred to hourly self-healer: ${(err as Error).message}`,
      });
    }

    if (cand.isFastRss && embeddingLiteral) {
      const matchedCosineTags = await deps.repos.tags.matchTagsByCosine(embeddingLiteral, 0.62);
      if (matchedCosineTags.length > 0) {
        const unionTags = Array.from(new Set([...merged.tags, ...matchedCosineTags])).sort();
        if (unionTags.length !== merged.tags.length) {
          merged = {
            ...merged,
            tags: unionTags,
          };
          merged.content_hash = computeItemContentHash(merged);
        }
      }
    }

    if (
      !existingItem &&
      merged.entity_type === 'event' &&
      merged.starts_at !== null &&
      coordsWkt !== null
    ) {
      const isApprox = Boolean(merged.attributes.approx_location);
      const canonRow = await deps.repos.items.findCrossSourceEventDuplicate({
        excludeUrlHash: cand.urlHash,
        startsAt: merged.starts_at,
        isApproxLocation: isApprox,
        coordsWkt,
        embeddingLiteral,
      });

      if (canonRow) {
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
          rrule_until: canonRow.rrule_until
            ? new Date(canonRow.rrule_until).toISOString()
            : null,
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

        await deps.pool.query(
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

        await deps.repos.items.upsertSeenUrl({
          urlHash: cand.urlHash,
          url: merged.url,
          canonicalItemId: Number(canonRow.id),
          rssFingerprint: cand.rssFingerprint ?? null,
        });
        await deps.repos.items.upsertItemSource(Number(canonRow.id), source.id);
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

    const systemMeta: Record<string, unknown> = {};
    if (cand.rssFingerprint) {
      systemMeta.rss_fingerprint = cand.rssFingerprint;
    }

    const savedId = await deps.repos.items.upsertItem({
      sourceId: source.id,
      url: merged.url,
      urlHash: cand.urlHash,
      entityType: merged.entity_type,
      title: merged.title,
      summary: merged.summary,
      imageUrl: merged.image_url,
      imageDhashBits,
      publishedAt: merged.published_at,
      startsAt: merged.starts_at,
      endsAt: merged.ends_at,
      isAllDay: merged.is_all_day,
      timezone: merged.timezone,
      rrule: merged.rrule,
      rruleUntil: merged.rrule_until,
      expiresAt,
      locationName: merged.location_name,
      locationAddress: merged.location_address,
      coordsWkt,
      isRemote: merged.is_remote,
      price: merged.price,
      isFree: merged.is_free,
      tags: merged.tags,
      attributes: merged.attributes,
      systemMeta,
      rawText: merged.raw_text ?? null,
      isLeafEnriched: merged.is_leaf_enriched,
      contentHash: merged.content_hash ?? computeItemContentHash(merged),
      embeddingLiteral,
    });

    if (savedId) {
      persistedCount++;
      await deps.repos.items.upsertSeenUrl({
        urlHash: cand.urlHash,
        url: merged.url,
        canonicalItemId: savedId,
        rssFingerprint: cand.rssFingerprint ?? null,
      });
    }
  }

  if (persistedCount > 0) {
    await syncAllActiveFeedsRulesAndAlertsInternal(deps, ctx);
  }

  return persistedCount;
}
