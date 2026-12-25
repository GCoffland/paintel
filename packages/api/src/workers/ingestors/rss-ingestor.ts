import {
  canonicalizeUrl,
  hashUrl,
  isRedditHost,
  type SourceDefaultEntityType,
} from '@paintel/shared';
import type { MinifluxEntry } from '../../services/external-clients.js';
import type { ExtractedRawItem } from '../../services/ollama.js';
import { buildCandidateFromExtracted, processCandidateItems } from '../item-persister.js';
import { isAbortError, type JobExecutionContext } from '../job-manager.js';
import { computeRssFingerprint } from '../pipeline-helpers.js';
import type {
  CandidatePrePersist,
  MinifluxSyncSummary,
  SourceRow,
  WorkerDeps,
} from '../types.js';

function stripHtmlToPlainText(rawHtml: string | null | undefined): string {
  if (!rawHtml) return '';
  return rawHtml
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|blockquote)>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function pickBestRssImage(entry: MinifluxEntry, baseUrl: string): string | null {
  const enclosureImg = entry.enclosures?.find((enc) =>
    /^image\/(jpeg|png|webp|gif|avif)$/i.test(enc.mime_type ?? '')
  )?.url;
  if (enclosureImg) {
    return canonicalizeUrl(enclosureImg, baseUrl) ?? enclosureImg;
  }
  const html = entry.content ?? '';
  const imgMatch = /<img\b[^>]*?\bsrc=["']([^"']+)["']/i.exec(html);
  if (imgMatch?.[1]) {
    return canonicalizeUrl(imgMatch[1], baseUrl);
  }
  return null;
}

function buildFastRssExtractedDraft(
  entry: MinifluxEntry,
  canonEntryUrl: string,
  source: SourceRow
): ExtractedRawItem {
  const entityType: SourceDefaultEntityType = source.default_entity_type ?? 'article';
  const plainText = stripHtmlToPlainText(entry.content);
  const heroImg = pickBestRssImage(entry, source.url);
  const cleanTitle = (entry.title || '').trim() || source.name;

  if (entityType === 'media') {
    const vibeCaption = (plainText || cleanTitle).slice(0, 220);
    return {
      entity_type: 'media',
      title: cleanTitle,
      summary: null,
      url: canonEntryUrl,
      image_url: heroImg,
      starts_at: null,
      ends_at: null,
      is_all_day: false,
      rrule: null,
      rrule_until: null,
      location_name: null,
      location_address: null,
      is_remote: true,
      price: null,
      is_free: false,
      is_stub: false,
      tags: [...(source.auto_tags ?? [])],
      attributes: vibeCaption ? [{ key: 'vibe', value: vibeCaption }] : [],
    };
  }

  const summary = plainText ? plainText.slice(0, 360) : null;
  const attrs: Array<{ key: string; value: string }> = [];
  if (entry.author && entry.author.trim()) {
    attrs.push({ key: 'author', value: entry.author.trim().slice(0, 120) });
  }
  attrs.push({ key: 'publication', value: source.name.slice(0, 120) });

  return {
    entity_type: entityType,
    title: cleanTitle,
    summary,
    url: canonEntryUrl,
    image_url: heroImg,
    starts_at: null,
    ends_at: null,
    is_all_day: false,
    rrule: null,
    rrule_until: null,
    location_name: null,
    location_address: null,
    is_remote: entityType === 'discussion' || entityType === 'article',
    price: null,
    is_free: false,
    is_stub: false,
    tags: [...(source.auto_tags ?? [])],
    attributes: attrs,
  };
}

export async function ingestMinifluxEntriesInternal(
  deps: WorkerDeps,
  entries: readonly MinifluxEntry[],
  ctx: JobExecutionContext
): Promise<number[]> {
  if (entries.length === 0) return [];
  const startMs = Date.now();
  const allowedTags = await deps.repos.tags.listAllowedTagDefinitions();
  const processedEntryIds: number[] = [];
  let seenIdx = 0;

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
      sample.feed?.feed_url ||
      sample.feed?.site_url ||
      `${deps.config.minifluxUrl}/feeds/${feedId}`;
    const canonFeedUrl = canonicalizeUrl(rawFeedUrl) ?? rawFeedUrl;

    const sourceRes = await deps.pool.query<SourceRow>(
      `SELECT id, name, url, source_type, miniflux_feed_id, status, is_verified_hub,
              auto_tags, timezone_hint, region_hint,
              CASE WHEN default_coords IS NOT NULL THEN ST_Y(default_coords::geometry) ELSE NULL END AS default_lat,
              CASE WHEN default_coords IS NOT NULL THEN ST_X(default_coords::geometry) ELSE NULL END AS default_lng,
              last_markdown_hash, consecutive_failures, empty_polls, poll_interval_mins,
              extraction_mode, default_entity_type
       FROM sources
       WHERE miniflux_feed_id = $1::bigint OR url = $2::text
       LIMIT 1`,
      [feedId, canonFeedUrl]
    );

    let source = sourceRes.rows[0];
    if (!source) {
      const inserted = await deps.pool.query<SourceRow>(
        `INSERT INTO sources (name, url, source_type, miniflux_feed_id, status)
         VALUES ($1::text, $2::text, 'rss', $3::bigint, 'active')
         ON CONFLICT (url) DO UPDATE SET miniflux_feed_id = COALESCE(sources.miniflux_feed_id, EXCLUDED.miniflux_feed_id)
         RETURNING id, name, url, source_type, miniflux_feed_id, status, is_verified_hub,
                   auto_tags, timezone_hint, region_hint,
                   NULL::float8 AS default_lat, NULL::float8 AS default_lng,
                   last_markdown_hash, consecutive_failures, empty_polls, poll_interval_mins,
                   extraction_mode, default_entity_type`,
        [(sample.feed?.title || `Miniflux Feed #${feedId}`).slice(0, 140), canonFeedUrl, feedId]
      );
      source = inserted.rows[0];
    }

    if (!source || source.status !== 'active') {
      processedEntryIds.push(...feedEntries.map((e) => e.id));
      continue;
    }

    const isFastRss = source.extraction_mode === 'fast_rss';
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

      const suCheck = await deps.pool.query<{
        rss_fingerprint: string | null;
        canonical_item_id: number | null;
      }>(
        `SELECT rss_fingerprint, canonical_item_id FROM seen_urls WHERE url_hash = $1::text`,
        [urlHash]
      );
      if (suCheck.rows.length > 0 && suCheck.rows[0].rss_fingerprint === fp) {
        await deps.repos.items.touchSeenUrl(urlHash);
        if (suCheck.rows[0].canonical_item_id) {
          await deps.repos.items.upsertItemSource(
            Number(suCheck.rows[0].canonical_item_id),
            source.id
          );
        }
        processedEntryIds.push(entry.id);
        continue;
      }

      const pubIso = entry.published_at
        ? new Date(entry.published_at).toISOString()
        : new Date().toISOString();

      if (isFastRss) {
        ctx.update({
          current_step: `Fast-Track RSS (${seenIdx}/${entries.length}): "${(entry.title || '').slice(0, 60)}"`,
          target_url: canonEntryUrl,
          progress_current: seenIdx,
          progress_total: entries.length,
          uses_gpu: true,
        });
        const draft = buildFastRssExtractedDraft(entry, canonEntryUrl, source);
        const built = buildCandidateFromExtracted(
          draft,
          source,
          pubIso,
          stripHtmlToPlainText(entry.content).slice(0, 10_000),
          true,
          fp
        );
        if (built) {
          candidates.push({ ...built, isFastRss: true });
        }
        processedEntryIds.push(entry.id);
        continue;
      }

      const enclosureImg = pickBestRssImage(entry, source.url);
      const mdSnippet = `# ${entry.title}\nURL: ${canonEntryUrl}\n${enclosureImg ? `Image: ${enclosureImg}\n` : ''}\n${entry.content ?? ''}`;
      try {
        ctx.update({
          current_step: `Extracting RSS item ${seenIdx}/${entries.length} with ${deps.config.ollamaChatModel} from ${canonEntryUrl}`,
          target_url: canonEntryUrl,
          progress_current: seenIdx,
          progress_total: entries.length,
          uses_gpu: true,
        });
        const extracted = await deps.ollama.extractFromMarkdown({
          sourceUrl: canonEntryUrl,
          sourceName: source.name,
          timezoneHint: source.timezone_hint,
          regionHint: source.region_hint,
          markdown: mdSnippet,
          allowedTags,
          isLeafScrape: true,
          signal: ctx.signal,
        });

        if (extracted.items.length > 0) {
          const raw = extracted.items[0];
          const isReddit = isRedditHost(canonEntryUrl);
          const built = buildCandidateFromExtracted(
            {
              ...raw,
              url: canonEntryUrl,
              image_url: raw.image_url || enclosureImg || null,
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
        continue;
      }
      processedEntryIds.push(entry.id);
    }

    if (candidates.length > 0) {
      const outCount = await processCandidateItems(deps, source, candidates, allowedTags, ctx);
      await deps.repos.logs.insertLog({
        stage: 'miniflux',
        level: 'info',
        source_id: source.id,
        items_in: feedEntries.length,
        items_out: outCount,
        duration_ms: Date.now() - startMs,
        message: `Ingested ${outCount}/${feedEntries.length} Miniflux entries for ${source.name}${isFastRss ? ' (fast_rss)' : ''}`,
      });
    }
  }

  return processedEntryIds;
}

export async function syncMinifluxFeedListInternal(
  deps: WorkerDeps,
  ctx: JobExecutionContext
): Promise<{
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

  const feeds = await deps.miniflux.listFeeds(ctx.signal);
  let importedFeeds = 0;
  let cleanedRejected = 0;

  for (let i = 0; i < feeds.length; i++) {
    ctx.throwIfAborted();
    const mfFeed = feeds[i];
    if (!mfFeed || !mfFeed.id || mfFeed.disabled) continue;

    const rawUrl = (mfFeed.feed_url || mfFeed.site_url || '').trim();
    if (!rawUrl) continue;
    const canonUrl = canonicalizeUrl(rawUrl) ?? rawUrl;

    const existingRes = await deps.pool.query<{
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
        await deps.miniflux.deleteFeed(Number(mfFeed.id), ctx.signal).catch((err) => {
          if (isAbortError(err)) throw err;
        });
        if (existing.miniflux_feed_id !== null) {
          await deps.pool.query(`UPDATE sources SET miniflux_feed_id = NULL WHERE id = $1::int`, [
            existing.id,
          ]);
        }
        cleanedRejected += 1;
        continue;
      }

      if (
        existing.miniflux_feed_id === null ||
        Number(existing.miniflux_feed_id) !== Number(mfFeed.id)
      ) {
        await deps.pool.query(
          `UPDATE sources SET miniflux_feed_id = $2::bigint WHERE id = $1::int`,
          [existing.id, mfFeed.id]
        );
      }
      continue;
    }

    const feedTitle = (mfFeed.title || canonUrl).trim().slice(0, 140);
    await deps.pool.query(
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
    await deps.repos.logs.insertLog({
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

export async function syncMinifluxFeedsAndUnreadInternal(
  deps: WorkerDeps,
  ctx: JobExecutionContext,
  options?: { skipFeedListSync?: boolean }
): Promise<MinifluxSyncSummary> {
  let feedSync = { totalFeeds: 0, importedFeeds: 0, cleanedRejected: 0 };
  if (!options?.skipFeedListSync) {
    feedSync = await syncMinifluxFeedListInternal(deps, ctx);
  }

  ctx.throwIfAborted();
  ctx.update({
    current_step: 'Checking Miniflux for unread RSS/Atom entries…',
    uses_gpu: false,
  });
  const unread = await deps.miniflux.getUnreadEntries(100, ctx.signal);
  let ingestedEntries = 0;
  if (unread.length > 0) {
    const doneIds = await ingestMinifluxEntriesInternal(deps, unread, ctx);
    ingestedEntries = doneIds.length;
    if (doneIds.length > 0) {
      await deps.miniflux.markEntriesRead(doneIds, ctx.signal);
    }
  }

  return {
    ...feedSync,
    ingestedEntries,
  };
}

export async function pollSingleRssSourceInternal(
  deps: WorkerDeps,
  source: SourceRow,
  ctx: JobExecutionContext,
  options?: { skipMinifluxRefresh?: boolean }
): Promise<string> {
  if (!options?.skipMinifluxRefresh && source.miniflux_feed_id !== null) {
    ctx.update({
      current_step: `Refreshing RSS feed in Miniflux (PUT /v1/feeds/${source.miniflux_feed_id}/refresh)…`,
      target_url: source.url,
      uses_gpu: false,
    });
    await deps.miniflux.refreshFeed(Number(source.miniflux_feed_id), ctx.signal);
  }

  ctx.update({
    current_step: `Fetching unread RSS entries from Miniflux for ${source.name}`,
    target_url: source.url,
    uses_gpu: false,
  });
  const unread = await deps.miniflux.getUnreadEntries(100, ctx.signal);
  const matching = unread.filter((e) => {
    if (
      source.miniflux_feed_id !== null &&
      Number(e.feed_id) === Number(source.miniflux_feed_id)
    ) {
      return true;
    }
    const entryFeedUrl = e.feed?.feed_url ? canonicalizeUrl(e.feed.feed_url) : null;
    return entryFeedUrl === source.url;
  });

  await deps.repos.sources.touchLastPolled(source.id);

  if (matching.length === 0) {
    return 'No unread RSS items waiting in Miniflux';
  }

  const doneIds = await ingestMinifluxEntriesInternal(deps, matching, ctx);
  if (doneIds.length > 0) {
    await deps.miniflux.markEntriesRead(doneIds, ctx.signal);
  }
  return `Ingested ${doneIds.length}/${matching.length} unread RSS item(s)`;
}
