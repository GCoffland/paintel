import { computeItemContentHash, hashUrl, type ItemRecordShape } from '@paintel/shared';
import { ssrfSafeFetch } from '../../security/ssrf-guard.js';
import { parseIcsCalendarText } from '../../services/ical-parser.js';
import { processCandidateItems } from '../item-persister.js';
import { isAbortError, type JobExecutionContext } from '../job-manager.js';
import { evaluateSourceFailureBackoff } from '../source-backoff.js';
import type { CandidatePrePersist, SourceRow, WorkerDeps } from '../types.js';

export async function pollIcalSourceInternal(
  deps: WorkerDeps,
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

    if (grouped.expireUrls.length > 0) {
      const expireHashes = grouped.expireUrls.map((u) => hashUrl(u));
      await deps.pool.query(
        `UPDATE items
         SET expires_at = NOW(),
             attributes = jsonb_set(COALESCE(attributes, '{}'::jsonb), '{status}', '"cancelled"')
         WHERE url_hash = ANY($1::text[])`,
        [expireHashes]
      );
    }

    const allowedTags = await deps.repos.tags.listAllowedTagDefinitions();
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

    await deps.repos.sources.recordIcalPollSuccess(source.id, candidates.length);

    const outCount = await processCandidateItems(deps, source, candidates, allowedTags, ctx);
    await deps.repos.logs.insertLog({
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
