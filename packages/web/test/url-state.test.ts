import { describe, it, expect } from 'vitest';
import {
  parseDateParamLocal,
  formatDateParamLocal,
  parseCalendarModeParam,
  resolveActiveSection,
  resolveActiveFeedSlug,
  buildFeedSwitchHref,
  buildFeedViewHref,
  buildCalendarUrl,
  parseStreamFilterParam,
  buildStreamFilterHref,
} from '../src/lib/url-state.js';

describe('paintel-web URL Routing & State Persistence Helpers', () => {
  it('parses and formats YYYY-MM-DD calendar date query params in local wall-clock time without UTC-midnight off-by-one day shift', () => {
    const parsed = parseDateParamLocal('2026-08-15');
    expect(parsed.getFullYear()).toBe(2026);
    expect(parsed.getMonth()).toBe(7); // August (0-indexed)
    expect(parsed.getDate()).toBe(15);
    expect(formatDateParamLocal(parsed)).toBe('2026-08-15');

    // Invalid or impossible calendar dates fall back cleanly
    const fallback = new Date(2026, 11, 23, 12, 0, 0);
    expect(formatDateParamLocal(parseDateParamLocal('not-a-date', fallback))).toBe('2026-12-23');
    expect(formatDateParamLocal(parseDateParamLocal('2026-02-31', fallback))).toBe('2026-12-23');
    expect(formatDateParamLocal(parseDateParamLocal(null, fallback))).toBe('2026-12-23');
  });

  it('parses calendar view mode query param safely', () => {
    expect(parseCalendarModeParam('week')).toBe('week');
    expect(parseCalendarModeParam('month')).toBe('month');
    expect(parseCalendarModeParam('invalid')).toBe('month');
    expect(parseCalendarModeParam(null)).toBe('month');
  });

  it('resolves active navigation section from SvelteKit pathname and search params', () => {
    const sec = (rawUrl: string) => {
      const u = new URL(rawUrl, 'https://paintel.example.com');
      return resolveActiveSection(u.pathname, u.searchParams);
    };

    expect(sec('/feeds/new')).toBe('new-feed');
    expect(sec('/feeds/local-events')).toBe('stream');
    expect(sec('/feeds/local-events?view=funnel')).toBe('funnel');
    expect(sec('/feeds/local-events?edit=1')).toBe('funnel');
    expect(sec('/calendar?feed=local-events&date=2026-08-15&mode=week')).toBe('calendar');
    expect(sec('/map?feed=local-events')).toBe('map');
    expect(sec('/bookmarks?folder=Saved')).toBe('bookmarks');
    expect(sec('/tags')).toBe('tags');
    expect(sec('/sources?status=active')).toBe('sources');
    expect(sec('/health')).toBe('health');
  });

  it('resolves selected feed slug from route param, ?feed query param, or first active feed', () => {
    const feeds = [
      { slug: 'paused-feed', is_active: false },
      { slug: 'local-events', is_active: true },
      { slug: 'tech-news', is_active: true },
    ];

    // Route slug takes top precedence
    expect(
      resolveActiveFeedSlug({ routeSlug: 'tech-news', queryFeedSlug: 'local-events', feeds })
    ).toBe('tech-news');

    // Valid ?feed=<slug> query param on /calendar or /map
    expect(
      resolveActiveFeedSlug({ routeSlug: null, queryFeedSlug: 'paused-feed', feeds })
    ).toBe('paused-feed');

    // Missing or stale ?feed=<slug> falls back to first active feed
    expect(resolveActiveFeedSlug({ routeSlug: null, queryFeedSlug: null, feeds })).toBe(
      'local-events'
    );
    expect(
      resolveActiveFeedSlug({ routeSlug: null, queryFeedSlug: 'deleted-slug', feeds })
    ).toBe('local-events');

    // Empty feeds list
    expect(resolveActiveFeedSlug({ routeSlug: null, queryFeedSlug: null, feeds: [] })).toBe('');
  });

  it('preserves active view and calendar date/mode when switching feeds in the sidebar, and builds clean tab & calendar URLs', () => {
    expect(
      buildFeedSwitchHref(
        'tech-news',
        new URL('https://paintel.example.com/calendar?feed=local-events&date=2026-08-15&mode=week')
      )
    ).toBe('/calendar?feed=tech-news&date=2026-08-15&mode=week');

    expect(
      buildFeedSwitchHref(
        'tech-news',
        new URL('https://paintel.example.com/map?feed=local-events')
      )
    ).toBe('/map?feed=tech-news');

    expect(
      buildFeedSwitchHref(
        'tech-news',
        new URL('https://paintel.example.com/feeds/local-events?view=funnel')
      )
    ).toBe('/feeds/tech-news?view=funnel');

    expect(
      buildFeedSwitchHref(
        'tech-news',
        new URL('https://paintel.example.com/bookmarks?folder=Saved')
      )
    ).toBe('/feeds/tech-news');

    expect(buildFeedViewHref('local-events', 'stream')).toBe('/feeds/local-events');
    expect(buildFeedViewHref('local-events', 'funnel')).toBe('/feeds/local-events?view=funnel');
    expect(
      buildFeedViewHref(
        'local-events',
        'calendar',
        new URL('https://paintel.example.com/calendar?feed=local-events&date=2026-09-01&mode=week')
      )
    ).toBe('/calendar?feed=local-events&date=2026-09-01&mode=week');
    expect(buildFeedViewHref('local-events', 'map')).toBe('/map?feed=local-events');

    expect(
      buildCalendarUrl({
        feedSlug: 'local-events',
        dateKey: '2026-10-05',
        mode: 'week',
      })
    ).toBe('/calendar?feed=local-events&date=2026-10-05&mode=week');
  });

  it('parses and builds Inbox stream ?filter= URLs (defaulting to unseen) and preserves ?filter= across feed switches', () => {
    expect(parseStreamFilterParam(null)).toBe('unseen');
    expect(parseStreamFilterParam('')).toBe('unseen');
    expect(parseStreamFilterParam('unknown')).toBe('unseen');
    expect(parseStreamFilterParam('unseen')).toBe('unseen');
    expect(parseStreamFilterParam('liked')).toBe('liked');
    expect(parseStreamFilterParam('all')).toBe('all');

    expect(buildStreamFilterHref('local-events', 'unseen')).toBe('/feeds/local-events');
    expect(buildStreamFilterHref('local-events', 'liked')).toBe('/feeds/local-events?filter=liked');
    expect(buildStreamFilterHref('local-events', 'all')).toBe('/feeds/local-events?filter=all');

    expect(
      buildFeedSwitchHref(
        'tech-news',
        new URL('https://paintel.example.com/feeds/local-events?filter=liked')
      )
    ).toBe('/feeds/tech-news?filter=liked');
  });
});
