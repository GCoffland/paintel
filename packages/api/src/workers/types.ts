import type { ItemRecordShape } from '@paintel/shared';
import type { ApiConfig } from '../config.js';
import type { DbPoolLike } from '../db/pool.js';
import type { Repositories, SourceRow } from '../db/repositories/index.js';
import type {
  FirecrawlClient,
  MinifluxClient,
  NtfyClient,
  SearxngClient,
} from '../services/external-clients.js';
import type { GeocoderService } from '../services/geocoder/index.js';
import type { OllamaPauseController } from '../services/ollama-pause.js';
import type { OllamaService } from '../services/ollama.js';
import type { ImapMailboxAdapter } from './ingestors/imap-ingestor.js';
import type { JobManager } from './job-manager.js';

export type { SourceRow };

export interface CandidatePrePersist {
  item: ItemRecordShape;
  urlHash: string;
  isStub: boolean;
  rssFingerprint?: string | null;
  isFastRss?: boolean;
}

export interface MinifluxSyncSummary {
  totalFeeds: number;
  importedFeeds: number;
  cleanedRejected: number;
  ingestedEntries: number;
}

export interface WorkerDeps {
  readonly pool: DbPoolLike;
  readonly config: ApiConfig;
  readonly repos: Repositories;
  readonly ollamaPause: OllamaPauseController;
  readonly ollama: OllamaService;
  readonly firecrawl: FirecrawlClient;
  readonly miniflux: MinifluxClient;
  readonly searxng: SearxngClient;
  readonly ntfy: NtfyClient;
  readonly geocoder: GeocoderService;
  readonly imapAdapter: ImapMailboxAdapter;
  readonly jobs: JobManager;
}
