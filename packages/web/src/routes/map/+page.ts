import { redirect } from '@sveltejs/kit';
import { createPaintelClient, type MapResponse } from '$lib/api/client.js';
import { parseOptionalNumber } from '$lib/ui-helpers.js';
import { resolveActiveFeedSlug } from '$lib/url-state.js';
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

  const urlRadiusMiles = parseOptionalNumber(url.searchParams.get('radius'));

  if (!feedSlug) {
    return {
      feedSlug: '',
      urlRadiusMiles,
      mapData: null as MapResponse | null,
      loadError: apiError,
    };
  }

  const client = createPaintelClient(fetch);
  try {
    const mapData = await client.getFeedMap(feedSlug);
    return {
      feedSlug,
      urlRadiusMiles,
      mapData,
      loadError: null as string | null,
    };
  } catch (err) {
    return {
      feedSlug,
      urlRadiusMiles,
      mapData: null as MapResponse | null,
      loadError: (err as Error).message,
    };
  }
};
