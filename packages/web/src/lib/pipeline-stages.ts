export type KnownPipelineStage =
  | 'scout'
  | 'scrape'
  | 'miniflux'
  | 'ical'
  | 'imap'
  | 'one_hop'
  | 'extract'
  | 'geocode'
  | 'image_hash'
  | 'embed'
  | 'rules'
  | 'alerts'
  | 'sync'
  | 'gc';

export interface PipelineStageMeta {
  stage: string;
  title: string;
  usesGpu: boolean;
  badgeLabel: 'GPU' | 'CPU/Net';
  description: string;
  example?: string;
}

export const ALL_PIPELINE_STAGES: readonly KnownPipelineStage[] = [
  'scout',
  'scrape',
  'miniflux',
  'ical',
  'imap',
  'one_hop',
  'extract',
  'geocode',
  'image_hash',
  'embed',
  'rules',
  'alerts',
  'sync',
  'gc',
] as const;

export const PIPELINE_STAGE_METADATA: Record<KnownPipelineStage, PipelineStageMeta> = {
  scout: {
    stage: 'scout',
    title: 'Website Discovery (Auto-Scout)',
    usesGpu: false,
    badgeLabel: 'CPU/Net',
    description:
      'Searches SearXNG for new event calendars, RSS/Atom feeds, and listing hubs matching your feeds, saving discovered sources without immediately scraping them all at once.',
    example:
      'Example: Finds a neighborhood concert calendar or .ics feed and registers it for paced background polling.',
  },
  scrape: {
    stage: 'scrape',
    title: 'Web Page Fetch (Firecrawl)',
    usesGpu: false,
    badgeLabel: 'CPU/Net',
    description:
      'Renders websites in headless Chromium into clean Markdown and skips unchanged hub pages via SHA-256 content hashes while renewing recurring event leases.',
    example:
      'Example: Fetches a venue calendar page; if the page has not changed since last poll, skips re-running LLM extraction.',
  },
  miniflux: {
    stage: 'miniflux',
    title: 'RSS & Atom Feed Sync (Miniflux)',
    usesGpu: true,
    badgeLabel: 'GPU',
    description:
      'Ingests new RSS/Atom entries pushed from Miniflux, skipping unchanged entries by fingerprint and parsing new posts into structured items with the local LLM.',
    example:
      'Example: Parses a new RSS post from a community forum or blog into an article, discussion, or listing card.',
  },
  ical: {
    stage: 'ical',
    title: 'Calendar Feed Import (.ics)',
    usesGpu: false,
    badgeLabel: 'CPU/Net',
    description:
      'Downloads .ics calendar feeds over the SSRF-guarded HTTP fetcher, groups recurring series with rescheduled/cancelled exceptions, and updates event schedules.',
    example:
      'Example: Imports weekly recurring meetups and marks a single cancelled holiday date without deleting the series.',
  },
  imap: {
    stage: 'imap',
    title: 'Email Notification Poll (Direct IMAP)',
    usesGpu: true,
    badgeLabel: 'GPU',
    description:
      'Connects to an IMAP mailbox/label, fetches UNSEEN notification emails (e.g. F5Bot Reddit alerts and FetLife event/group notifications), strips footer boilerplate, extracts the target content URL and structured post fields with the local LLM, and marks processed emails Read.',
    example:
      'Example: Polls Gmail label imap://paintel-nsfw, extracts an event or Reddit thread URL, applies #nsfw auto-tags, and marks the email \\Seen.',
  },
  one_hop: {
    stage: 'one_hop',
    title: 'Deep Link Follow-Up (1-Hop Detail Scrape)',
    usesGpu: true,
    badgeLabel: 'GPU',
    description:
      'Clicks into preview/stub cards missing full start times, prices, or descriptions (capped at 10 per source poll), scrapes the detail page, and extracts complete fields with the local LLM.',
    example:
      'Example: Follows an event listing teaser link to pull the exact ticket price, street address, and doors-open time.',
  },
  extract: {
    stage: 'extract',
    title: 'AI Post Extraction & Vision OCR',
    usesGpu: true,
    badgeLabel: 'GPU',
    description:
      'Parses scraped web pages and event flyer/meme images into structured events, listings, personals, articles, discussions, places, or media using the local chat/vision LLM.',
    example:
      'Example: Extracts structured dates, prices, tags, and attributes from a multi-event calendar page or flyer image.',
  },
  geocode: {
    stage: 'geocode',
    title: 'Address Geocoding (Photon / OSM)',
    usesGpu: false,
    badgeLabel: 'CPU/Net',
    description:
      'Converts venue names and street addresses into latitude/longitude coordinates for radius filtering and the Hotspots Map via the configured geocoder adapter (Photon or Nominatim) backed by a PostgreSQL geocache.',
    example:
      'Example: Resolves "410 4th Ave N, Edmonds, WA 98020" once and reuses the cached coordinates on future polls.',
  },
  image_hash: {
    stage: 'image_hash',
    title: 'Image Fingerprint Dedup (64-bit dHash)',
    usesGpu: false,
    badgeLabel: 'CPU/Net',
    description:
      'Downloads raster images safely (8 MB cap) and computes 64-bit perceptual difference hashes to catch reposted memes before running vision OCR or embeddings.',
    example:
      'Example: Detects the same meme reposted across two feeds even if resized or JPEG-recompressed.',
  },
  embed: {
    stage: 'embed',
    title: 'Semantic Vector Embedding',
    usesGpu: true,
    badgeLabel: 'GPU',
    description:
      'Generates 1024-dimensional semantic vectors with the Ollama embedding model so posts can be ranked by your topics, vibes, and learned likes/dislikes.',
    example:
      'Example: Embeds newly ingested posts and self-heals any items whose vector generation was previously deferred.',
  },
  rules: {
    stage: 'rules',
    title: 'Custom AI Rule Verification',
    usesGpu: true,
    badgeLabel: 'GPU',
    description:
      'Checks candidate posts that already passed fast SQL filters against a feed’s plain-English strict or permissive AI rules, caching verdicts by content hash.',
    example:
      'Example: Verifies "Must be beginner-friendly or hands-on" on candidate workshops.',
  },
  alerts: {
    stage: 'alerts',
    title: 'Push Alert Delivery (ntfy)',
    usesGpu: false,
    badgeLabel: 'CPU/Net',
    description:
      'Sends ntfy phone/desktop push notifications for high-match posts and >= 5% listing price drops without re-alerting items already notified at the same price.',
  },
  sync: {
    stage: 'sync',
    title: 'Background Sync & Tag Backfill',
    usesGpu: true,
    badgeLabel: 'GPU',
    description:
      'Reconciles unread RSS items hourly and retroactively scans existing posts with the LLM whenever you create a new semantic tag.',
  },
  gc: {
    stage: 'gc',
    title: 'Database Cleanup (Expired Item Garbage Collection)',
    usesGpu: false,
    badgeLabel: 'CPU/Net',
    description:
      'Runs nightly at 3:30 AM to delete expired posts that were neither bookmarked nor voted on, trim stale raw scrape text, and prune pipeline logs older than 7 days.',
  },
};

export function getPipelineStageMeta(stage: string): PipelineStageMeta {
  const key = stage.trim().toLowerCase() as KnownPipelineStage;
  if (key in PIPELINE_STAGE_METADATA) {
    return PIPELINE_STAGE_METADATA[key];
  }
  const human = stage
    .trim()
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
  return {
    stage,
    title: human || stage,
    usesGpu: false,
    badgeLabel: 'CPU/Net',
    description: `Background pipeline stage "${stage}".`,
  };
}

export function formatDurationSeconds(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) {
    return '—';
  }
  const ms = Math.max(0, durationMs);
  if (ms >= 60_000) {
    const mins = Math.floor(ms / 60_000);
    const secs = Math.round((ms % 60_000) / 1000);
    return `${mins}m ${secs}s`;
  }
  if (ms >= 10_000) {
    return `${(Math.round(ms / 100) / 10).toFixed(1)}s`;
  }
  return `${(Math.round(ms / 10) / 100).toFixed(2)}s`;
}

export function formatLiveElapsed(
  startedAtIso: string | null | undefined,
  nowMs: number = Date.now()
): string {
  if (!startedAtIso) return 'Queued';
  const startMs = Date.parse(startedAtIso);
  if (!Number.isFinite(startMs)) return '00:00';
  const totalSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

export function shouldAutoPollJobs(
  jobs: { active: readonly unknown[]; queued: readonly unknown[] } | null | undefined
): boolean {
  if (!jobs) return false;
  return jobs.active.length + jobs.queued.length > 0;
}
