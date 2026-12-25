import { normalizeIanaTimezone } from '@paintel/shared';
import type { ApiConfig } from '../config.js';
import type { DbPoolLike } from '../db/pool.js';
import { createRepositories, type Repositories } from '../db/repositories/index.js';
import {
  FirecrawlClient,
  MinifluxClient,
  NtfyClient,
  SearxngClient,
  type MinifluxEntry,
} from '../services/external-clients.js';
import {
  createGeocoderService,
  type GeocoderProvider,
  type GeocoderService,
} from '../services/geocoder/index.js';
import { OllamaPauseController } from '../services/ollama-pause.js';
import { OllamaService } from '../services/ollama.js';
import { evaluateFeedAlerts } from './alerts.js';
import { pollIcalSourceInternal } from './ingestors/ical-ingestor.js';
import {
  ingestMinifluxEntriesInternal,
  pollSingleRssSourceInternal,
  syncMinifluxFeedListInternal,
  syncMinifluxFeedsAndUnreadInternal,
} from './ingestors/rss-ingestor.js';
import { pollScrapeSourceInternal } from './ingestors/scrape-ingestor.js';
import { processCandidateItems } from './item-persister.js';
import {
  JobManager,
  isAbortError,
  type JobExecutionContext,
} from './job-manager.js';
import {
  backfillMissingItemGeocodesInternal,
  reconcileMinifluxAndSelfHealInternal,
  runNightlyGcInternal,
  selfHealFeedCenterCoords,
} from './maintenance.js';
import {
  backfillTagRetroactiveInternal,
  syncAllActiveFeedsRulesAndAlertsInternal,
  syncFeedRulesInternal,
} from './rule-verifier.js';
import { runAutonomousScoutInternal } from './scout.js';
import type {
  CandidatePrePersist,
  MinifluxSyncSummary,
  SourceRow,
  WorkerDeps,
} from './types.js';

export type { MinifluxSyncSummary, SourceRow };

export class PipelineEngine implements WorkerDeps {
  public readonly repos: Repositories;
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
    this.repos = createRepositories(pool);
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
    return this.repos.settings.getDefaultPollIntervalMins();
  }

  public getActiveJobsCount(): number {
    return this.jobs.getActiveAndQueuedCount();
  }

  public async processCandidateItems(
    source: SourceRow,
    candidates: CandidatePrePersist[],
    allowedTags: Array<{ slug: string; definition: string }>,
    ctx?: JobExecutionContext
  ): Promise<number> {
    return processCandidateItems(this, source, candidates, allowedTags, ctx);
  }

  public async pollScrapeSource(source: SourceRow): Promise<void> {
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
        const summary = await pollScrapeSourceInternal(this, source, ctx);
        return { result: undefined, summary };
      }
    ).promise;
  }

  public async pollIcalSource(source: SourceRow): Promise<void> {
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
        const summary = await pollIcalSourceInternal(this, source, ctx);
        return { result: undefined, summary };
      }
    ).promise;
  }

  public async ingestMinifluxEntries(entries: readonly MinifluxEntry[]): Promise<number[]> {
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
        const doneIds = await ingestMinifluxEntriesInternal(this, entries, ctx);
        return {
          result: doneIds,
          summary: `Processed ${doneIds.length}/${entries.length} RSS entries`,
        };
      }
    ).promise;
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
    return syncMinifluxFeedListInternal(this, inlineCtx);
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
        const res = await syncMinifluxFeedsAndUnreadInternal(this, ctx, options);
        return {
          result: res,
          summary: options?.skipFeedListSync
            ? `Ingested ${res.ingestedEntries} unread RSS item(s)`
            : `Imported ${res.importedFeeds} new RSS feed(s) (${res.totalFeeds} subscribed), ingested ${res.ingestedEntries} unread item(s)`,
        };
      }
    );
  }

  public async selfHealFeedCenterCoords(signal?: AbortSignal): Promise<number> {
    return selfHealFeedCenterCoords(this, signal);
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
        const healedFeeds = await selfHealFeedCenterCoords(this, ctx.signal);
        const updated = await backfillMissingItemGeocodesInternal(this, ctx, limit);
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

  public async reconcileMinifluxAndSelfHeal(): Promise<void> {
    return this.jobs.enqueueSafe(
      {
        type: 'reconcile',
        label: 'RSS reconciliation & missing-embedding self-healer',
        current_step: 'Checking unread RSS entries & missing vectors',
        uses_gpu: true,
      },
      undefined,
      async (ctx) => {
        const summary = await reconcileMinifluxAndSelfHealInternal(this, ctx);
        return { result: undefined, summary };
      }
    ).promise;
  }

  public async syncFeedRules(feedId: number): Promise<void> {
    return this.jobs.enqueueSafe(
      {
        type: 'rules',
        label: `Evaluating custom AI rules (feed #${feedId})`,
        current_step: 'Loading candidate posts for custom AI rules',
        uses_gpu: true,
      },
      undefined,
      async (ctx) => {
        const summary = await syncFeedRulesInternal(this, feedId, ctx);
        return { result: undefined, summary };
      }
    ).promise;
  }

  public async evaluateFeedAlerts(feedId: number, signal?: AbortSignal): Promise<void> {
    return evaluateFeedAlerts(this, feedId, signal);
  }

  public async syncAllActiveFeedsRulesAndAlerts(): Promise<void> {
    return this.jobs.enqueueSafe(
      {
        type: 'rules',
        label: 'Evaluating custom AI rules & push alerts across active feeds',
        uses_gpu: true,
      },
      undefined,
      async (ctx) => {
        await syncAllActiveFeedsRulesAndAlertsInternal(this, ctx);
        return { result: undefined, summary: 'Evaluated active feed rules & alerts' };
      }
    ).promise;
  }

  public async backfillTagRetroactive(tag: {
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
        const summary = await backfillTagRetroactiveInternal(this, tag, ctx);
        return { result: undefined, summary };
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
        const discoveredCount = await runAutonomousScoutInternal(this, ctx);
        return {
          result: discoveredCount,
          summary: `Discovered ${discoveredCount} new source${discoveredCount === 1 ? '' : 's'}`,
        };
      }
    );
  }

  public async runAutonomousScout(): Promise<number> {
    return this.enqueueAutonomousScout().promise;
  }

  public enqueuePollAllSources(options?: {
    forceAll?: boolean;
    includeReconcile?: boolean;
  }): { jobId: string; promise: Promise<number> } {
    const forceAll = Boolean(options?.forceAll);
    const includeReconcile = Boolean(options?.includeReconcile);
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
            await syncMinifluxFeedListInternal(this, ctx);
            preSyncedFeeds = true;
          } catch (err) {
            if (isAbortError(err)) throw err;
            await this.repos.logs.insertLog({
              stage: 'miniflux',
              level: 'warn',
              message: `Miniflux feed-list sync skipped during poll: ${(err as Error).message}`,
            });
          }
        }

        const globalDefaultMins = await this.getGlobalDefaultPollIntervalMins();
        const dueSources = await this.repos.sources.listDueScrapeAndIcalSources({
          forceAll,
          batchLimit,
          globalDefaultMins,
        });

        ctx.update({
          progress_current: 0,
          progress_total: dueSources.length,
          current_step:
            dueSources.length === 0
              ? 'No scrape or iCal sources currently due'
              : `Polling ${dueSources.length} source(s)…`,
        });

        for (let i = 0; i < dueSources.length; i++) {
          ctx.throwIfAborted();
          const src = dueSources[i];
          src.timezone_hint = normalizeIanaTimezone(src.timezone_hint, 'America/Los_Angeles');
          ctx.update({
            label: `${forceAll ? 'Manual poll' : 'Scheduled poll'} (${i + 1}/${dueSources.length}): ${src.name}`,
            target_url: src.url,
            progress_current: i + 1,
            progress_total: dueSources.length,
          });
          if (src.source_type === 'ical') {
            await pollIcalSourceInternal(this, src, ctx);
          } else if (src.source_type === 'scrape') {
            await pollScrapeSourceInternal(this, src, ctx);
          }
        }

        if (includeReconcile) {
          ctx.throwIfAborted();
          await reconcileMinifluxAndSelfHealInternal(this, ctx, {
            skipFeedListSync: preSyncedFeeds,
          });
        }

        return {
          result: dueSources.length,
          summary: `Polled ${dueSources.length} source${dueSources.length === 1 ? '' : 's'}${includeReconcile ? ' + RSS/embeddings reconciled' : ''}`,
        };
      }
    );
  }

  public async pollAllDueSources(forceAll = false): Promise<number> {
    if (!forceAll && this.jobs.hasActiveOrQueuedType('poll_all')) {
      return 0;
    }
    return this.enqueuePollAllSources({ forceAll, includeReconcile: false }).promise;
  }

  public async lookupSourceById(sourceId: number): Promise<SourceRow | null> {
    return this.repos.sources.lookupSourceById(sourceId);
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
          const summary = await pollIcalSourceInternal(this, source, ctx);
          return { result: summary, summary };
        }
        if (source.source_type === 'scrape') {
          const summary = await pollScrapeSourceInternal(this, source, ctx);
          return { result: summary, summary };
        }
        const summary = await pollSingleRssSourceInternal(this, source, ctx, options);
        return { result: summary, summary };
      }
    );
  }

  public async runNightlyGc(): Promise<void> {
    return this.jobs.enqueueSafe(
      {
        type: 'gc',
        label: 'Database cleanup (expired item garbage collection)',
        current_step: 'Removing expired unbookmarked items & old logs…',
        uses_gpu: false,
      },
      undefined,
      async (ctx) => {
        const summary = await runNightlyGcInternal(this, ctx);
        return { result: undefined, summary };
      }
    ).promise;
  }
}
