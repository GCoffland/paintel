export type ActiveSection =
  | 'stream'
  | 'funnel'
  | 'calendar'
  | 'map'
  | 'new-feed'
  | 'bookmarks'
  | 'tags'
  | 'sources'
  | 'health';

export type CalendarMode = 'month' | 'week';
export type FeedStreamFilterMode = 'unseen' | 'liked' | 'all';

export function parseStreamFilterParam(
  raw: string | null | undefined
): FeedStreamFilterMode {
  if (raw === 'liked' || raw === 'all' || raw === 'unseen') return raw;
  return 'unseen';
}

export function buildStreamFilterHref(
  feedSlug: string,
  filter: FeedStreamFilterMode
): string {
  const encoded = encodeURIComponent(feedSlug);
  if (filter === 'unseen') return `/feeds/${encoded}`;
  return `/feeds/${encoded}?filter=${encodeURIComponent(filter)}`;
}

const DATE_PARAM_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatDateParamLocal(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * Parses a `YYYY-MM-DD` URL query parameter into a local noon `Date` so neither
 * UTC-midnight parsing nor DST transitions shift the calendar day backward/forward.
 */
export function parseDateParamLocal(
  dateStr: string | null | undefined,
  fallback: Date = new Date()
): Date {
  if (!dateStr || typeof dateStr !== 'string') return fallback;
  const match = DATE_PARAM_RE.exec(dateStr.trim());
  if (!match) return fallback;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return fallback;

  const candidate = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (
    Number.isNaN(candidate.getTime()) ||
    candidate.getFullYear() !== year ||
    candidate.getMonth() !== month - 1 ||
    candidate.getDate() !== day
  ) {
    return fallback;
  }
  return candidate;
}

export function parseCalendarModeParam(modeStr: string | null | undefined): CalendarMode {
  return modeStr === 'week' ? 'week' : 'month';
}

export function resolveActiveSection(
  pathname: string,
  searchParams: URLSearchParams
): ActiveSection {
  const cleanPath = pathname.replace(/\/+$/, '') || '/';

  if (cleanPath === '/feeds/new') return 'new-feed';
  if (cleanPath.startsWith('/feeds/')) {
    if (searchParams.get('view') === 'funnel' || searchParams.get('edit') === '1') {
      return 'funnel';
    }
    return 'stream';
  }
  if (cleanPath === '/calendar') return 'calendar';
  if (cleanPath === '/map') return 'map';
  if (cleanPath === '/bookmarks') return 'bookmarks';
  if (cleanPath === '/tags') return 'tags';
  if (cleanPath === '/sources') return 'sources';
  if (cleanPath === '/health') return 'health';

  return 'stream';
}

export function resolveActiveFeedSlug(params: {
  routeSlug?: string | null;
  queryFeedSlug?: string | null;
  feeds: ReadonlyArray<{ slug: string; is_active?: boolean }>;
}): string {
  const routeSlug = params.routeSlug?.trim() || '';
  if (routeSlug) return routeSlug;

  const querySlug = params.queryFeedSlug?.trim() || '';
  if (querySlug) {
    if (params.feeds.length === 0 || params.feeds.some((f) => f.slug === querySlug)) {
      return querySlug;
    }
  }

  if (params.feeds.length === 0) return '';
  const firstActive = params.feeds.find((f) => f.is_active !== false);
  return firstActive ? firstActive.slug : params.feeds[0].slug;
}

export function buildCalendarUrl(params: {
  feedSlug: string;
  dateKey?: string | null;
  mode?: CalendarMode | null;
  unscheduled?: boolean;
}): string {
  const qs = new URLSearchParams();
  if (params.feedSlug) qs.set('feed', params.feedSlug);
  if (params.dateKey) qs.set('date', params.dateKey);
  if (params.mode === 'week') qs.set('mode', 'week');
  if (params.unscheduled) qs.set('unscheduled', '1');
  const suffix = qs.toString();
  return suffix ? `/calendar?${suffix}` : '/calendar';
}

export function buildFeedViewHref(
  feedSlug: string,
  view: 'stream' | 'calendar' | 'map' | 'funnel',
  currentUrl?: URL
): string {
  const encoded = encodeURIComponent(feedSlug);
  if (view === 'stream') {
    const filter = parseStreamFilterParam(currentUrl?.searchParams.get('filter'));
    return buildStreamFilterHref(feedSlug, filter);
  }
  if (view === 'funnel') return `/feeds/${encoded}?view=funnel`;
  if (view === 'map') {
    const qs = new URLSearchParams({ feed: feedSlug });
    const radius = currentUrl?.searchParams.get('radius');
    if (radius) qs.set('radius', radius);
    return `/map?${qs.toString()}`;
  }

  // calendar view: preserve active ?date and ?mode if present on currentUrl
  const qs = new URLSearchParams({ feed: feedSlug });
  const dateParam = currentUrl?.searchParams.get('date');
  const modeParam = currentUrl?.searchParams.get('mode');
  if (dateParam) qs.set('date', dateParam);
  if (modeParam === 'week') qs.set('mode', 'week');
  return `/calendar?${qs.toString()}`;
}

export function buildFeedSwitchHref(targetSlug: string, currentUrl: URL): string {
  const section = resolveActiveSection(currentUrl.pathname, currentUrl.searchParams);
  if (section === 'calendar') {
    return buildFeedViewHref(targetSlug, 'calendar', currentUrl);
  }
  if (section === 'map') {
    return buildFeedViewHref(targetSlug, 'map', currentUrl);
  }
  if (section === 'funnel') {
    return buildFeedViewHref(targetSlug, 'funnel', currentUrl);
  }
  return buildFeedViewHref(targetSlug, 'stream', currentUrl);
}
