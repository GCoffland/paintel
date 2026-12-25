import pLimit from 'p-limit';
import type { ApiConfig } from '../config.js';
import {
  abortableSleep,
  composeAbortSignal,
  throwIfAborted,
} from '../workers/job-manager.js';

export interface FirecrawlScrapeResult {
  ok: boolean;
  targetStatusCode: number;
  markdown: string;
  rawHtml: string;
  errorReason?: string;
}

export class FirecrawlClient {
  constructor(private readonly config: ApiConfig) {}

  async scrape(targetUrl: string, signal?: AbortSignal): Promise<FirecrawlScrapeResult> {
    throwIfAborted(signal);
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.firecrawlApiKey) {
      headers.Authorization = `Bearer ${this.config.firecrawlApiKey}`;
    }

    const res = await fetch(`${this.config.firecrawlUrl}/v1/scrape`, {
      method: 'POST',
      headers,
      signal: composeAbortSignal(60_000, signal),
      body: JSON.stringify({
        url: targetUrl,
        formats: ['markdown', 'rawHtml'],
        onlyMainContent: true,
      }),
    });

    if (!res.ok) {
      return {
        ok: false,
        targetStatusCode: res.status,
        markdown: '',
        rawHtml: '',
        errorReason: `Firecrawl HTTP ${res.status}`,
      };
    }

    const body = (await res.json()) as {
      success?: boolean;
      data?: {
        markdown?: string;
        rawHtml?: string;
        metadata?: { statusCode?: number };
      };
    };

    const statusCode = Number(body.data?.metadata?.statusCode ?? 200);
    if (!body.success || statusCode >= 400) {
      return {
        ok: false,
        targetStatusCode: statusCode,
        markdown: '',
        rawHtml: '',
        errorReason: `Target returned HTTP ${statusCode}`,
      };
    }

    const markdown = body.data?.markdown ?? '';
    // Basic CAPTCHA / Cloudflare challenge heuristic
    if (
      markdown.length < 400 &&
      /verify you are human|cf-chl-bypass|enable javascript and cookies to continue/i.test(markdown)
    ) {
      return {
        ok: false,
        targetStatusCode: 403,
        markdown: '',
        rawHtml: '',
        errorReason: 'Target returned CAPTCHA/bot challenge',
      };
    }

    return {
      ok: true,
      targetStatusCode: statusCode,
      markdown,
      rawHtml: body.data?.rawHtml ?? '',
    };
  }
}

export interface MinifluxFeed {
  id: number;
  title?: string;
  site_url?: string;
  feed_url?: string;
  disabled?: boolean;
}

export interface MinifluxCategory {
  id: number;
  title: string;
}

export interface MinifluxDiscoveredSubscription {
  url: string;
  title?: string;
  type?: string;
}

export interface MinifluxEntry {
  id: number;
  feed_id: number;
  title: string;
  url: string;
  content: string;
  author?: string;
  published_at?: string;
  feed?: {
    id: number;
    title?: string;
    site_url?: string;
    feed_url?: string;
  };
  enclosures?: Array<{
    url?: string;
    mime_type?: string;
  }>;
}

export class MinifluxClient {
  constructor(private readonly config: ApiConfig) {}

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'X-Auth-Token': this.config.minifluxApiKey,
    };
  }

  async listFeeds(signal?: AbortSignal): Promise<MinifluxFeed[]> {
    if (!this.config.minifluxApiKey) return [];
    const res = await fetch(`${this.config.minifluxUrl}/v1/feeds`, {
      method: 'GET',
      headers: this.headers(),
      signal: composeAbortSignal(15_000, signal),
    });
    if (!res.ok) {
      throw new Error(`Miniflux GET /v1/feeds failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as MinifluxFeed[] | { feeds?: MinifluxFeed[] };
    if (Array.isArray(body)) return body;
    return Array.isArray(body?.feeds) ? body.feeds : [];
  }

  async getUnreadEntries(limit = 100, signal?: AbortSignal): Promise<MinifluxEntry[]> {
    if (!this.config.minifluxApiKey) return [];
    const res = await fetch(
      `${this.config.minifluxUrl}/v1/entries?status=unread&limit=${limit}`,
      {
        method: 'GET',
        headers: this.headers(),
        signal: composeAbortSignal(15_000, signal),
      }
    );
    if (!res.ok) {
      throw new Error(`Miniflux GET /v1/entries failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as { entries?: MinifluxEntry[] };
    return Array.isArray(body.entries) ? body.entries : [];
  }

  async markEntriesRead(entryIds: readonly number[], signal?: AbortSignal): Promise<void> {
    if (!this.config.minifluxApiKey || entryIds.length === 0) return;
    const res = await fetch(`${this.config.minifluxUrl}/v1/entries`, {
      method: 'PUT',
      headers: this.headers(),
      signal: composeAbortSignal(15_000, signal),
      body: JSON.stringify({
        entry_ids: [...entryIds],
        status: 'read',
      }),
    });
    if (!res.ok) {
      throw new Error(`Miniflux PUT /v1/entries failed: HTTP ${res.status}`);
    }
  }

  async discoverSubscriptions(
    targetUrl: string,
    signal?: AbortSignal
  ): Promise<MinifluxDiscoveredSubscription[]> {
    if (!this.config.minifluxApiKey) return [];
    const res = await fetch(`${this.config.minifluxUrl}/v1/discover`, {
      method: 'POST',
      headers: this.headers(),
      signal: composeAbortSignal(20_000, signal),
      body: JSON.stringify({ url: targetUrl }),
    });
    if (res.status === 404) {
      return [];
    }
    if (!res.ok) {
      throw new Error(`Miniflux POST /v1/discover failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as unknown;
    if (!Array.isArray(body)) return [];
    return body.filter(
      (item): item is MinifluxDiscoveredSubscription =>
        Boolean(item && typeof item === 'object' && typeof (item as any).url === 'string')
    );
  }

  async ensureDefaultCategoryId(signal?: AbortSignal): Promise<number> {
    if (!this.config.minifluxApiKey) return 1;
    const listRes = await fetch(`${this.config.minifluxUrl}/v1/categories`, {
      method: 'GET',
      headers: this.headers(),
      signal: composeAbortSignal(15_000, signal),
    });
    if (listRes.status === 404) {
      return 1;
    }
    if (!listRes.ok) {
      throw new Error(`Miniflux GET /v1/categories failed: HTTP ${listRes.status}`);
    }
    const categories = (await listRes.json()) as MinifluxCategory[];
    if (Array.isArray(categories) && categories.length > 0) {
      const preferred =
        categories.find((c) => c.title?.toLowerCase() === 'paintel') ?? categories[0];
      if (preferred?.id) return Number(preferred.id);
    }

    const createRes = await fetch(`${this.config.minifluxUrl}/v1/categories`, {
      method: 'POST',
      headers: this.headers(),
      signal: composeAbortSignal(15_000, signal),
      body: JSON.stringify({ title: 'paintel' }),
    });
    if (!createRes.ok) {
      throw new Error(`Miniflux POST /v1/categories failed: HTTP ${createRes.status}`);
    }
    const created = (await createRes.json()) as { id?: number };
    return Number(created.id || 1);
  }

  async createFeed(feedUrl: string, categoryId?: number, signal?: AbortSignal): Promise<number> {
    const resolvedCategoryId =
      categoryId !== undefined && categoryId !== null
        ? categoryId
        : await this.ensureDefaultCategoryId(signal).catch(() => 1);

    const res = await fetch(`${this.config.minifluxUrl}/v1/feeds`, {
      method: 'POST',
      headers: this.headers(),
      signal: composeAbortSignal(20_000, signal),
      body: JSON.stringify({
        feed_url: feedUrl,
        category_id: resolvedCategoryId,
      }),
    });
    if (!res.ok) {
      // Idempotent fallback if feed URL is already subscribed in Miniflux
      const existing = await this.listFeeds(signal).catch(() => []);
      const match = existing.find((f) => f.feed_url === feedUrl);
      if (match?.id) return Number(match.id);
      throw new Error(`Miniflux POST /v1/feeds failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as { feed_id?: number };
    if (!body.feed_id) {
      throw new Error('Miniflux POST /v1/feeds returned no feed_id');
    }
    return body.feed_id;
  }

  async updateFeed(
    minifluxFeedId: number,
    patch: { disabled?: boolean; title?: string; category_id?: number },
    signal?: AbortSignal
  ): Promise<void> {
    if (!this.config.minifluxApiKey) return;
    const res = await fetch(`${this.config.minifluxUrl}/v1/feeds/${minifluxFeedId}`, {
      method: 'PUT',
      headers: this.headers(),
      signal: composeAbortSignal(15_000, signal),
      body: JSON.stringify(patch),
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Miniflux PUT /v1/feeds/${minifluxFeedId} failed: HTTP ${res.status}`);
    }
  }

  async refreshFeed(minifluxFeedId: number, signal?: AbortSignal): Promise<void> {
    if (!this.config.minifluxApiKey) return;
    const res = await fetch(`${this.config.minifluxUrl}/v1/feeds/${minifluxFeedId}/refresh`, {
      method: 'PUT',
      headers: this.headers(),
      signal: composeAbortSignal(30_000, signal),
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(
        `Miniflux PUT /v1/feeds/${minifluxFeedId}/refresh failed: HTTP ${res.status}`
      );
    }
  }

  async importOpml(opmlXml: string, signal?: AbortSignal): Promise<{ message?: string }> {
    if (!this.config.minifluxApiKey) {
      throw new Error('Miniflux API key is not configured');
    }
    const res = await fetch(`${this.config.minifluxUrl}/v1/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/xml',
        'X-Auth-Token': this.config.minifluxApiKey,
      },
      signal: composeAbortSignal(30_000, signal),
      body: opmlXml,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Miniflux POST /v1/import failed: HTTP ${res.status} ${errText.slice(0, 200)}`);
    }
    return (await res.json().catch(() => ({}))) as { message?: string };
  }

  async deleteFeed(minifluxFeedId: number, signal?: AbortSignal): Promise<void> {
    if (!this.config.minifluxApiKey) return;
    const res = await fetch(`${this.config.minifluxUrl}/v1/feeds/${minifluxFeedId}`, {
      method: 'DELETE',
      headers: this.headers(),
      signal: composeAbortSignal(15_000, signal),
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Miniflux DELETE /v1/feeds/${minifluxFeedId} failed: HTTP ${res.status}`);
    }
  }
}

export interface SearxngSearchResult {
  url: string;
  title: string;
  content?: string;
}

export class SearxngClient {
  private readonly mutex = pLimit(1);
  private lastQueryMs = 0;

  constructor(
    private readonly config: ApiConfig,
    private readonly minIntervalMs = 10_000
  ) {}

  async search(query: string, signal?: AbortSignal): Promise<SearxngSearchResult[]> {
    throwIfAborted(signal);
    return this.mutex(async () => {
      throwIfAborted(signal);
      const elapsed = Date.now() - this.lastQueryMs;
      if (elapsed < this.minIntervalMs) {
        await abortableSleep(this.minIntervalMs - elapsed, signal);
      }

      const u = new URL(`${this.config.searxngUrl}/search`);
      u.searchParams.set('q', query);
      u.searchParams.set('format', 'json');

      const res = await fetch(u.toString(), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: composeAbortSignal(20_000, signal),
      });
      this.lastQueryMs = Date.now();

      if (!res.ok) {
        throw new Error(`SearXNG GET /search failed: HTTP ${res.status}`);
      }
      const data = (await res.json()) as { results?: SearxngSearchResult[] };
      return Array.isArray(data.results) ? data.results : [];
    });
  }
}

export class NtfyClient {
  constructor(private readonly config: ApiConfig) {}

  async sendAlert(
    params: {
      title: string;
      message: string;
      clickUrl: string;
      tags?: string[];
    },
    signal?: AbortSignal
  ): Promise<boolean> {
    if (!this.config.ntfyUrl) return false;
    const headers: Record<string, string> = {
      Title: params.title.slice(0, 200),
      Click: params.clickUrl,
      Priority: 'default',
    };
    if (params.tags && params.tags.length > 0) {
      headers.Tags = params.tags.slice(0, 5).join(',');
    }
    if (this.config.ntfyToken) {
      headers.Authorization = `Bearer ${this.config.ntfyToken}`;
    }

    const res = await fetch(
      `${this.config.ntfyUrl}/${encodeURIComponent(this.config.ntfyTopic)}`,
      {
        method: 'POST',
        headers,
        body: params.message,
        signal: composeAbortSignal(10_000, signal),
      }
    );
    return res.ok;
  }
}
