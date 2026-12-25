import type { paths } from './openapi-types.js';

export type HealthData =
  paths['/api/health']['get']['responses'][200]['content']['application/json'];
export type OllamaPauseState = HealthData['ollama_pause'];
export type SystemSettings =
  paths['/api/settings']['get']['responses'][200]['content']['application/json'];
export type ImportOpmlResponse =
  paths['/api/sources/import-opml']['post']['responses'][202]['content']['application/json'];
export type DismissBatchResponse =
  paths['/api/feeds/{slug}/dismiss-batch']['post']['responses'][200]['content']['application/json'];
export type HealthStageLogsResponse =
  paths['/api/health/logs']['get']['responses'][200]['content']['application/json'];
export type PipelineStageLogItem = HealthStageLogsResponse['logs'][number];
export type JobsListResponse =
  paths['/api/jobs']['get']['responses'][200]['content']['application/json'];
export type JobSnapshot = JobsListResponse['active'][number];
export type CompletedJobSnapshot = JobsListResponse['recent'][number];
export type CancelJobResponse =
  paths['/api/jobs/{id}/cancel']['post']['responses'][200]['content']['application/json'];
export type CancelAllJobsResponse =
  paths['/api/jobs/cancel-all']['post']['responses'][200]['content']['application/json'];
export type Feed =
  paths['/api/feeds']['get']['responses'][200]['content']['application/json'][number];
export type UpsertFeedBody =
  NonNullable<paths['/api/feeds']['post']['requestBody']>['content']['application/json'];
export type FeedItemsResponse =
  paths['/api/feeds/{slug}/items']['get']['responses'][200]['content']['application/json'];
export type FeedStreamFilter = FeedItemsResponse['filter'];
export type FeedFilterCounts = FeedItemsResponse['counts'];
export type FeedItemCard = FeedItemsResponse['items'][number];
export type FilterFunnelResponse =
  paths['/api/feeds/{slug}/funnel']['get']['responses'][200]['content']['application/json'];
export type CalendarResponse =
  paths['/api/feeds/{slug}/calendar']['get']['responses'][200]['content']['application/json'];
export type CalendarOccurrence = CalendarResponse['occurrences'][number];
export type UnscheduledEvent = CalendarResponse['unscheduled_events'][number];
export type MapResponse =
  paths['/api/feeds/{slug}/map']['get']['responses'][200]['content']['application/json'];
export type MapPin = MapResponse['pins'][number];
export type ReactionInput =
  NonNullable<paths['/api/feeds/{slug}/items/{id}/react']['post']['requestBody']>['content']['application/json']['reaction'];
export type BookmarkItem =
  paths['/api/bookmarks']['get']['responses'][200]['content']['application/json'][number];
export type TagItem =
  paths['/api/tags']['get']['responses'][200]['content']['application/json'][number];
export type CreateTagBody =
  NonNullable<paths['/api/tags']['post']['requestBody']>['content']['application/json'];
export type SourceItem =
  paths['/api/sources']['get']['responses'][200]['content']['application/json'][number];
export type CreateSourceBody =
  NonNullable<paths['/api/sources']['post']['requestBody']>['content']['application/json'];
export type PatchSourceBody =
  NonNullable<paths['/api/sources/{id}']['patch']['requestBody']>['content']['application/json'];
export type SystemUpdatesResponse =
  paths['/api/system/updates']['get']['responses'][200]['content']['application/json'];
export type PackageUpdateInfo = SystemUpdatesResponse['backend'];
export type ApplyUpdateResponse =
  paths['/api/system/updates/apply']['post']['responses'][202]['content']['application/json'];

export interface WebUpdaterResponse {
  apt_repo_url: string;
  checked_at: string;
  check_error: string | null;
  frontend: PackageUpdateInfo;
}

async function requestJson<T>(
  fetchFn: typeof fetch,
  url: string,
  init?: RequestInit
): Promise<T> {
  const res = await fetchFn(url, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const errBody = (await res.json()) as { message?: string };
      if (errBody?.message) msg = errBody.message;
    } catch {
      // ignore non-json error body
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export function createPaintelClient(fetchFn: typeof fetch = fetch) {
  return {
    getHealth: () => requestJson<HealthData>(fetchFn, '/api/health'),
    setOllamaPause: (body: { paused: boolean; duration_mins?: number | null }) =>
      requestJson<OllamaPauseState>(fetchFn, '/api/ollama/pause', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    getSettings: () => requestJson<SystemSettings>(fetchFn, '/api/settings'),
    patchSettings: (body: Partial<SystemSettings>) =>
      requestJson<SystemSettings>(fetchFn, '/api/settings', {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    listFeeds: () => requestJson<Feed[]>(fetchFn, '/api/feeds'),
    createFeed: (body: UpsertFeedBody) =>
      requestJson<Feed>(fetchFn, '/api/feeds', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    updateFeed: (slug: string, body: UpsertFeedBody) =>
      requestJson<Feed>(fetchFn, `/api/feeds/${encodeURIComponent(slug)}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    deleteFeed: (slug: string) =>
      requestJson<{ deleted: boolean; slug: string }>(
        fetchFn,
        `/api/feeds/${encodeURIComponent(slug)}`,
        { method: 'DELETE' }
      ),
    getFeedItems: (
      slug: string,
      params: {
        filter?: FeedStreamFilter;
        limit?: number;
        offset?: number;
        as_of_ts?: string;
        refresh_seed?: number;
      } = {}
    ) => {
      const qs = new URLSearchParams();
      if (params.filter) qs.set('filter', params.filter);
      if (params.limit !== undefined) qs.set('limit', String(params.limit));
      if (params.offset !== undefined) qs.set('offset', String(params.offset));
      if (params.as_of_ts) qs.set('as_of_ts', params.as_of_ts);
      if (params.refresh_seed !== undefined) qs.set('refresh_seed', String(params.refresh_seed));
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return requestJson<FeedItemsResponse>(
        fetchFn,
        `/api/feeds/${encodeURIComponent(slug)}/items${suffix}`
      );
    },
    dismissFeedItemsBatch: (slug: string, itemIds: readonly number[]) =>
      requestJson<DismissBatchResponse>(
        fetchFn,
        `/api/feeds/${encodeURIComponent(slug)}/dismiss-batch`,
        {
          method: 'POST',
          body: JSON.stringify({ item_ids: [...itemIds] }),
        }
      ),
    getFeedFunnel: (slug: string) =>
      requestJson<FilterFunnelResponse>(
        fetchFn,
        `/api/feeds/${encodeURIComponent(slug)}/funnel`
      ),
    getFeedCalendar: (slug: string, viewStart: string, viewEnd: string) => {
      const qs = new URLSearchParams({ view_start: viewStart, view_end: viewEnd });
      return requestJson<CalendarResponse>(
        fetchFn,
        `/api/feeds/${encodeURIComponent(slug)}/calendar?${qs.toString()}`
      );
    },
    getFeedMap: (slug: string) =>
      requestJson<MapResponse>(fetchFn, `/api/feeds/${encodeURIComponent(slug)}/map`),
    reactToItem: (slug: string, itemId: number, reaction: ReactionInput) =>
      requestJson<{
        ok: boolean;
        reaction: FeedItemCard['reaction'];
        is_dismissed: boolean;
      }>(
        fetchFn,
        `/api/feeds/${encodeURIComponent(slug)}/items/${itemId}/react`,
        {
          method: 'POST',
          body: JSON.stringify({ reaction }),
        }
      ),
    listBookmarks: (folder?: string) => {
      const suffix = folder ? `?folder=${encodeURIComponent(folder)}` : '';
      return requestJson<BookmarkItem[]>(fetchFn, `/api/bookmarks${suffix}`);
    },
    saveBookmark: (itemId: number, folder = 'Saved', note: string | null = null) =>
      requestJson<{ item_id: number; folder: string; note: string | null }>(
        fetchFn,
        '/api/bookmarks',
        {
          method: 'POST',
          body: JSON.stringify({ item_id: itemId, folder, note }),
        }
      ),
    patchBookmark: (itemId: number, patch: { folder?: string; note?: string | null }) =>
      requestJson<{ item_id: number; folder: string; note: string | null }>(
        fetchFn,
        `/api/bookmarks/${itemId}`,
        {
          method: 'PATCH',
          body: JSON.stringify(patch),
        }
      ),
    deleteBookmark: (itemId: number) =>
      requestJson<{ deleted: boolean; item_id: number }>(
        fetchFn,
        `/api/bookmarks/${itemId}`,
        { method: 'DELETE' }
      ),
    listTags: () => requestJson<TagItem[]>(fetchFn, '/api/tags'),
    createTag: (body: CreateTagBody) =>
      requestJson<TagItem>(fetchFn, '/api/tags', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    deleteTag: (slug: string) =>
      requestJson<{ deleted: boolean; slug: string }>(
        fetchFn,
        `/api/tags/${encodeURIComponent(slug)}`,
        { method: 'DELETE' }
      ),
    listSources: () => requestJson<SourceItem[]>(fetchFn, '/api/sources'),
    createSource: (body: CreateSourceBody) =>
      requestJson<SourceItem>(fetchFn, '/api/sources', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    importOpml: async (opmlXml: string) => {
      const res = await fetchFn('/api/sources/import-opml', {
        method: 'POST',
        headers: { 'Content-Type': 'application/xml' },
        body: opmlXml,
      });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const errBody = (await res.json()) as { message?: string };
          if (errBody?.message) msg = errBody.message;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      return (await res.json()) as ImportOpmlResponse;
    },
    patchSource: (id: number, body: PatchSourceBody) =>
      requestJson<SourceItem>(fetchFn, `/api/sources/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    pollSource: (id: number) =>
      requestJson<{ accepted: boolean; job: string; job_id?: string; message: string }>(
        fetchFn,
        `/api/sources/${id}/poll`,
        { method: 'POST' }
      ),
    getJobs: () => requestJson<JobsListResponse>(fetchFn, '/api/jobs'),
    cancelJob: (jobId: string) =>
      requestJson<CancelJobResponse>(
        fetchFn,
        `/api/jobs/${encodeURIComponent(jobId)}/cancel`,
        { method: 'POST' }
      ),
    cancelAllJobs: () =>
      requestJson<CancelAllJobsResponse>(fetchFn, '/api/jobs/cancel-all', {
        method: 'POST',
      }),
    getHealthLogs: (stage?: string, limit = 25) => {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (stage) qs.set('stage', stage);
      return requestJson<HealthStageLogsResponse>(
        fetchFn,
        `/api/health/logs?${qs.toString()}`
      );
    },
    triggerPoll: () =>
      requestJson<{ accepted: boolean; job_id?: string; message: string }>(
        fetchFn,
        '/api/jobs/poll',
        {
          method: 'POST',
        }
      ),
    triggerScout: () =>
      requestJson<{ accepted: boolean; job_id?: string; message: string }>(
        fetchFn,
        '/api/jobs/scout',
        {
          method: 'POST',
        }
      ),
    triggerGeocodeBackfill: () =>
      requestJson<{ accepted: boolean; job_id?: string; message: string }>(
        fetchFn,
        '/api/jobs/geocode-backfill',
        {
          method: 'POST',
        }
      ),
    triggerMinifluxSync: () =>
      requestJson<{ accepted: boolean; job: string; job_id?: string; message: string }>(
        fetchFn,
        '/api/jobs/miniflux-sync',
        {
          method: 'POST',
        }
      ),
    getSystemUpdates: (refresh = false) =>
      requestJson<SystemUpdatesResponse>(
        fetchFn,
        `/api/system/updates${refresh ? '?refresh=true' : ''}`
      ),
    applyBackendUpdate: () =>
      requestJson<ApplyUpdateResponse>(fetchFn, '/api/system/updates/apply', {
        method: 'POST',
      }),
    getWebUpdates: (refresh = false) =>
      requestJson<WebUpdaterResponse>(
        fetchFn,
        `/api/web-updater${refresh ? '?refresh=true' : ''}`
      ),
    applyFrontendUpdate: () =>
      requestJson<ApplyUpdateResponse>(fetchFn, '/api/web-updater', {
        method: 'POST',
      }),
  };
}
