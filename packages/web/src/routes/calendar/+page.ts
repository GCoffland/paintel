import { redirect } from '@sveltejs/kit';
import { createPaintelClient, type CalendarResponse } from '$lib/api/client.js';
import { buildMonthGrid, buildWeekGrid } from '$lib/ui-helpers.js';
import {
  formatDateParamLocal,
  parseCalendarModeParam,
  parseDateParamLocal,
  resolveActiveFeedSlug,
} from '$lib/url-state.js';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ fetch, url, parent }) => {
  const { feeds, apiError } = await parent();
  const feedSlug = resolveActiveFeedSlug({
    queryFeedSlug: url.searchParams.get('feed'),
    feeds,
  });

  if (!feedSlug && !apiError) {
    redirect(302, '/feeds/new');
  }

  const anchorDate = parseDateParamLocal(url.searchParams.get('date'));
  const dateKey = formatDateParamLocal(anchorDate);
  const mode = parseCalendarModeParam(url.searchParams.get('mode'));
  const showUnscheduled = url.searchParams.get('unscheduled') === '1';

  const grid = mode === 'month' ? buildMonthGrid(anchorDate) : buildWeekGrid(anchorDate);

  if (!feedSlug) {
    return {
      feedSlug: '',
      dateKey,
      mode,
      showUnscheduled,
      calendar: null as CalendarResponse | null,
      loadError: apiError,
    };
  }

  const client = createPaintelClient(fetch);
  try {
    const calendar = await client.getFeedCalendar(
      feedSlug,
      grid.viewStartIso,
      grid.viewEndIso
    );
    return {
      feedSlug,
      dateKey,
      mode,
      showUnscheduled,
      calendar,
      loadError: null as string | null,
    };
  } catch (err) {
    return {
      feedSlug,
      dateKey,
      mode,
      showUnscheduled,
      calendar: null as CalendarResponse | null,
      loadError: (err as Error).message,
    };
  }
};
