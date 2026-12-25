import { createHash } from 'node:crypto';
import { buildCandidateFromExtracted, processCandidateItems } from '../item-persister.js';
import type { JobExecutionContext } from '../job-manager.js';
import { evaluateSourceFailureBackoff } from '../source-backoff.js';
import type { CandidatePrePersist, SourceRow, WorkerDeps } from '../types.js';

export async function pollScrapeSourceInternal(
  deps: WorkerDeps,
  source: SourceRow,
  ctx: JobExecutionContext
): Promise<string> {
  const startMs = Date.now();
  ctx.update({
    current_step: `Fetching web page via Firecrawl: ${source.url}`,
    target_url: source.url,
    uses_gpu: false,
  });
  const scrapeRes = await deps.firecrawl.scrape(source.url, ctx.signal);

  if (!scrapeRes.ok) {
    const globalDefaultMins = await deps.repos.settings.getDefaultPollIntervalMins();
    const backoff = evaluateSourceFailureBackoff({
      pollIntervalMins: source.poll_interval_mins,
      globalDefaultMins,
      prevConsecutiveFailures: source.consecutive_failures,
      prevFirstFailingAt: source.first_failing_at ?? null,
    });
    const nextStatus = backoff.shouldAutoPause ? 'paused' : source.status;
    await deps.repos.sources.recordPollFailure({
      sourceId: source.id,
      consecutiveFailures: backoff.consecutiveFailures,
      nextStatus,
      firstFailingAt: backoff.firstFailingAt,
    });
    await deps.repos.logs.insertLog({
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

  await deps.repos.sources.recordPollSuccess(source.id);

  const mdHash = createHash('sha256').update(scrapeRes.markdown).digest('hex');
  const allowedTags = await deps.repos.tags.listAllowedTagDefinitions();

  if (source.last_markdown_hash && mdHash === source.last_markdown_hash) {
    await deps.pool.query(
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
    await deps.pool.query(
      `UPDATE seen_urls su
       SET last_seen_at = NOW()
       FROM items i
       WHERE su.canonical_item_id = i.id
         AND i.source_id = $1::int
         AND (i.expires_at IS NULL OR i.expires_at > NOW())`,
      [source.id]
    );

    const stubsRes = await deps.pool.query<Record<string, any>>(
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
      await processCandidateItems(deps, source, stubCandidates, allowedTags, ctx);
    }

    await deps.repos.logs.insertLog({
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
    current_step: `Extracting structured posts with ${deps.config.ollamaChatModel} from ${source.url}`,
    target_url: source.url,
    uses_gpu: true,
  });
  const extracted = await deps.ollama.extractFromMarkdown({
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
            ? `Extracting chunk ${chunkIndex}/${totalChunks} with ${deps.config.ollamaChatModel} from ${source.url}`
            : `Extracting structured posts with ${deps.config.ollamaChatModel} from ${source.url}`,
        target_url: source.url,
        progress_current: chunkIndex,
        progress_total: totalChunks,
        uses_gpu: true,
      });
    },
  });

  if (
    extracted.page_type === 'leaf' &&
    !source.is_verified_hub &&
    extracted.items.length <= 1
  ) {
    await deps.pool.query(
      `UPDATE sources
       SET status = 'rejected',
           reject_reason = 'Auto-rejected single leaf page (not a recurring multi-item hub)',
           last_markdown_hash = $2::text
       WHERE id = $1::int`,
      [source.id, mdHash]
    );
    await deps.repos.logs.insertLog({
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
    const built = buildCandidateFromExtracted(raw, source, nowIso, null, false);
    if (built) candidates.push(built);
  }

  const becameVerified = source.is_verified_hub || candidates.length >= 3;
  await deps.pool.query(
    `UPDATE sources
     SET last_markdown_hash = $2::text,
         is_verified_hub = $3::boolean,
         empty_polls = CASE WHEN $4::int = 0 THEN empty_polls + 1 ELSE 0 END
     WHERE id = $1::int`,
    [source.id, mdHash, becameVerified, candidates.length]
  );

  const outCount = await processCandidateItems(deps, source, candidates, allowedTags, ctx);
  await deps.repos.logs.insertLog({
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
