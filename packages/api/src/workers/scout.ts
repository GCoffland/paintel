import { canonicalizeUrl, isRedditHost, type EntityType } from '@paintel/shared';
import { ssrfSafeFetch } from '../security/ssrf-guard.js';
import { isAbortError, type JobExecutionContext } from './job-manager.js';
import { compileNaturalScoutPhrases, discoverAlternateFeedUrl } from './pipeline-helpers.js';
import type { WorkerDeps } from './types.js';

export async function runAutonomousScoutInternal(
  deps: WorkerDeps,
  ctx: JobExecutionContext
): Promise<number> {
  const startMs = Date.now();
  const feedsRes = await deps.pool.query<{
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
      results = await deps.searxng.search(phrase, ctx.signal);
    } catch (err) {
      if (isAbortError(err)) throw err;
      continue;
    }

    for (const hit of results.slice(0, 5)) {
      ctx.throwIfAborted();
      const canonUrl = canonicalizeUrl(hit.url);
      if (!canonUrl || isRedditHost(canonUrl)) continue;

      const existingHub = await deps.pool.query<{ id: number; status: string }>(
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
        if (ct.includes('text/calendar') || /\.ics$/i.test(new URL(canonUrl).pathname)) {
          await deps.pool.query(
            `INSERT INTO sources (name, url, source_type, status, region_hint)
             VALUES ($1::text, $2::text, 'ical', 'active', $3::text)
             ON CONFLICT (url) DO NOTHING`,
            [(hit.title || canonUrl).slice(0, 140), canonUrl, feed.center_name]
          );
          discoveredCount++;
          continue;
        }

        if (/rss|atom|xml/i.test(ct)) {
          const mfId = await deps.miniflux
            .createFeed(canonUrl, 1, ctx.signal)
            .catch((err) => {
              if (isAbortError(err)) throw err;
              return null;
            });
          await deps.pool.query(
            `INSERT INTO sources (name, url, source_type, miniflux_feed_id, status, region_hint)
             VALUES ($1::text, $2::text, 'rss', $3::bigint, 'active', $4::text)
             ON CONFLICT (url) DO NOTHING`,
            [(hit.title || canonUrl).slice(0, 140), canonUrl, mfId, feed.center_name]
          );
          discoveredCount++;
          continue;
        }

        if (ct.includes('text/html')) {
          const html = probe.body.toString('utf8');
          const altFeedUrl = discoverAlternateFeedUrl(html, canonUrl);
          if (altFeedUrl) {
            const altExisting = await deps.pool.query<{ id: number }>(
              `SELECT id FROM sources WHERE url = $1::text`,
              [altFeedUrl]
            );
            if (altExisting.rows.length > 0) continue;

            const mfId = await deps.miniflux
              .createFeed(altFeedUrl, 1, ctx.signal)
              .catch((err) => {
                if (isAbortError(err)) throw err;
                return null;
              });
            await deps.pool.query(
              `INSERT INTO sources (name, url, source_type, miniflux_feed_id, status, region_hint)
               VALUES ($1::text, $2::text, 'rss', $3::bigint, 'active', $4::text)
               ON CONFLICT (url) DO NOTHING`,
              [(hit.title || altFeedUrl).slice(0, 140), altFeedUrl, mfId, feed.center_name]
            );
            discoveredCount++;
          } else {
            await deps.pool.query(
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
      }
    }
  }

  await deps.repos.logs.insertLog({
    stage: 'scout',
    level: 'info',
    items_in: feedsRes.rows.length,
    items_out: discoveredCount,
    duration_ms: Date.now() - startMs,
    message: `Autonomous scout discovered ${discoveredCount} new source(s) (ready for scheduled or per-source polling)`,
  });
  return discoveredCount;
}
