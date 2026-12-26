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
  ImapFlowMailboxAdapter,
  pollImapSourceInternal,
  type ImapMailboxAdapter,
} from './ingestors/imap-ingestor.js';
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
  public readonly imapAdapter: ImapMailboxAdapter;
  public readonly jobs: JobManager;

  constructor(
    public readonly pool: DbPoolLike,
    public readonly config: ApiConfig,
    geocoderProvider?: GeocoderProvider,
    imapAdapter?: ImapMailboxAdapter
  ) {
    this.repos = createRepositories(pool);
    this.ollamaPause = new OllamaPauseController(pool);
    this.ollama = new OllamaService(config, this.ollamaPause);
    this.firecrawl = new FirecrawlClient(config);
    this.miniflux = new MinifluxClient(config);
    this.searxng = new SearxngClient(config);
    this.ntfy = new NtfyClient(config);
    this.geocoder = createGeocoderService(pool, config, geocoderProvider);
    this.imapAdapter = imapAdapter ?? new ImapFlowMailboxAdapter(config);
    this.jobs = new JobManager({
      ioConcurrency: 2,
      gpuConcurrency: 1,
      maxRecent: 15,
      ollamaPause: this.ollamaPause,
      jobsRepo: this.repos.jobs,
    });
    this.registerDurableHandlers();
  }

  private registerDurableHandlers(): void {
    this.jobs.registerDurableHandler('gc', async (_row, ctx) => {
      const summary = await runNightlyGcInternal(this, ctx);
      return { summary };
    });
    this.jobs.registerDurableHandler('scout', async (_row, ctx) => {
      const count = await runAutonomousScoutInternal(this, ctx);
      return { summary: `Discovered ${count} new source(s)` };
    });
    this.jobs.registerDurableHandler('miniflux', async (row, ctx) => {
      const skipFeedListSync = Boolean(row.payload?.skipFeedListSync);
      const res = await syncMinifluxFeedsAndUnreadInternal(this, ctx, { skipFeedListSync });
      return { summary: `Ingested ${res.ingestedEntries} unread RSS item(s)` };
    });
    this.jobs.registerDurableHandler('reconcile', async (row, ctx) => {
      if (row.lane === 'io') {
        const limit = typeof row.payload?.limit === 'number' ? row.payload.limit : 50;
        const healedFeeds = await selfHealFeedCenterCoords(this, ctx.signal);
        const updated = await backfillMissingItemGeocodesInternal(this, ctx, limit);
        return { summary: `Geocoded ${updated} item(s) and ${healedFeeds} feed center(s)` };
      }
      const summary = await reconcileMinifluxAndSelfHealInternal(this, ctx);
      return { summary };
    });
    this.jobs.registerDurableHandler('rules', async (row, ctx) => {
      if (row.feed_id) {
        const summary = await syncFeedRulesInternal(this, row.feed_id, ctx);
        return { summary };
      }
      await syncAllActiveFeedsRulesAndAlertsInternal(this, ctx);
      return { summary: 'Evaluated active feed rules & alerts' };
    });
    this.jobs.registerDurableHandler('poll_source', async (row, ctx) => {
      if (!row.source_id) return { summary: 'Skipped recovered poll_source without source_id' };
      const src = await this.lookupSourceById(row.source_id);
      if (!src) return { summary: `Source #${row.source_id} no longer exists` };
      if (src.source_type === 'ical') {
        return { summary: await pollIcalSourceInternal(this, src, ctx) };
      }
      if (src.source_type === 'scrape') {
        return { summary: await pollScrapeSourceInternal(this, src, ctx) };
      }
      if (src.source_type === 'imap') {
        return { summary: await pollImapSourceInternal(this, src, ctx) };
      }
      return { summary: await pollSingleRssSourceInternal(this, src, ctx) };
    });
    this.jobs.registerDurableHandler('poll_all', async (row, ctx) => {
      const forceAll = Boolean(row.payload?.forceAll);
      const includeReconcile = Boolean(row.payload?.includeReconcile);
      const count = await this.runPollAllSourcesInternal({ forceAll, includeReconcile }, ctx);
      return {
        summary: `Polled ${count} source${count === 1 ? '' : 's'}${includeReconcile ? ' + RSS/embeddings reconciled' : ''}`,
      };
    });
    this.jobs.registerDurableHandler('tag_backfill', async (row, ctx) => {
      const slug = typeof row.payload?.slug === 'string' ? row.payload.slug : '';
      if (!slug) return { summary: 'Skipped recovered tag_backfill without slug' };
      const tagRes = await this.pool.query<{
        slug: string;
        name: string;
        definition: string;
        emb_text: string | null;
      }>(
        `SELECT slug, name, definition, tag_embedding::text AS emb_text
         FROM tags WHERE slug = $1::text`,
        [slug]
      );
      const t = tagRes.rows[0];
      if (!t || !t.emb_text) {
        return { summary: `Tag #${slug} missing or awaiting embedding` };
      }
      const summary = await backfillTagRetroactiveInternal(
        this,
        {
          slug: t.slug,
          name: t.name,
          definition: t.definition,
          embeddingLiteral: t.emb_text,
        },
        ctx
      );
      return { summary };
    });
  }

  public async recoverOrphanedJobs(): Promise<{ requeued: number; failed: number }> {
    return this.jobs.recoverOrphanedJobs();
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
        lane: 'gpu',
        source_id: source.id,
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
        lane: 'io',
        source_id: source.id,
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
        lane: 'gpu',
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
    // Feed list sync runs immediately on the io lane even while Ollama is paused;
    // unread entry embedding/extraction queues onto the gpu lane!
    return this.jobs.enqueueSafe(
      {
        type: 'miniflux',
        lane: 'io',
        payload: { skipFeedListSync: Boolean(options?.skipFeedListSync) },
        label: 'Syncing Miniflux RSS subscriptions & checking unread queue',
        current_step: 'Connecting to Miniflux API…',
        uses_gpu: false,
      },
      { totalFeeds: 0, importedFeeds: 0, cleanedRejected: 0, ingestedEntries: 0 },
      async (ctx) => {
        let feedSync = { totalFeeds: 0, importedFeeds: 0, cleanedRejected: 0 };
        if (!options?.skipFeedListSync) {
          feedSync = await syncMinifluxFeedListInternal(this, ctx);
        }
        ctx.throwIfAborted();
        ctx.update({
          current_step: 'Checking Miniflux for unread RSS/Atom entries…',
          uses_gpu: false,
        });
        const unread = await this.miniflux.getUnreadEntries(100, ctx.signal);
        if (unread.length === 0) {
          return {
            result: { ...feedSync, ingestedEntries: 0 },
            summary: options?.skipFeedListSync
              ? 'No unread RSS entries waiting'
              : `Imported ${feedSync.importedFeeds} new RSS feed(s) (${feedSync.totalFeeds} subscribed), 0 unread`,
          };
        }

        if (this.ollamaPause.isPaused()) {
          // Stage unread entries onto GPU lane so IO job finishes cleanly while GPU job waits queued!
          void (async () => {
            const doneIds = await this.ingestMinifluxEntries(unread);
            if (doneIds.length > 0) {
              await this.miniflux.markEntriesRead(doneIds).catch(() => {});
            }
          })();
          return {
            result: { ...feedSync, ingestedEntries: 0 },
            summary: `Synced ${feedSync.totalFeeds} RSS feed(s); staged ${unread.length} unread item(s) onto GPU queue (held while Ollama is paused)`,
          };
        }

        const doneIds = await this.ingestMinifluxEntries(unread);
        if (doneIds.length > 0) {
          await this.miniflux.markEntriesRead(doneIds, ctx.signal);
        }
        const res: MinifluxSyncSummary = {
          ...feedSync,
          ingestedEntries: doneIds.length,
        };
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
        lane: 'io',
        payload: { limit },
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
        lane: 'gpu',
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
        lane: 'gpu',
        feed_id: feedId,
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
        lane: 'gpu',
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
        lane: 'gpu',
        payload: { slug: tag.slug },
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
        lane: 'io',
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

  private async runPollAllSourcesInternal(
    options: { forceAll: boolean; includeReconcile: boolean },
    ctx: JobExecutionContext
  ): Promise<number> {
    const { forceAll, includeReconcile } = options;
    const batchLimit = forceAll ? 25 : 3;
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
      } else if (src.source_type === 'imap') {
        await pollImapSourceInternal(this, src, ctx);
      } else if (src.source_type === 'rss') {
        await pollSingleRssSourceInternal(this, src, ctx);
      }
    }

    if (includeReconcile) {
      ctx.throwIfAborted();
      await reconcileMinifluxAndSelfHealInternal(this, ctx, {
        skipFeedListSync: preSyncedFeeds,
      });
    }

    return dueSources.length;
  }

  public enqueuePollAllSources(options?: {
    forceAll?: boolean;
    includeReconcile?: boolean;
  }): { jobId: string; promise: Promise<number> } {
    const forceAll = Boolean(options?.forceAll);
    const includeReconcile = Boolean(options?.includeReconcile);

    return this.jobs.enqueueSafe(
      {
        type: 'poll_all',
        lane: 'gpu',
        payload: { forceAll, includeReconcile },
        label: forceAll
          ? 'Manual poll: active websites, calendars & RSS'
          : 'Scheduled poll: due websites & calendars',
        current_step: 'Querying due sources…',
        uses_gpu: true,
      },
      0,
      async (ctx) => {
        const count = await this.runPollAllSourcesInternal({ forceAll, includeReconcile }, ctx);
        return {
          result: count,
          summary: `Polled ${count} source${count === 1 ? '' : 's'}${includeReconcile ? ' + RSS/embeddings reconciled' : ''}`,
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
    const isIcal = source.source_type === 'ical';
    return this.jobs.enqueueSafe(
      {
        type: 'poll_source',
        lane: isIcal ? 'io' : 'gpu',
        source_id: source.id,
        label: `Polling ${source.source_type} source: ${source.name}`,
        current_step: `Starting poll for ${source.url}`,
        target_url: source.url,
        uses_gpu: !isIcal,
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
        if (source.source_type === 'imap') {
          const summary = await pollImapSourceInternal(this, source, ctx);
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
        lane: 'io',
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
