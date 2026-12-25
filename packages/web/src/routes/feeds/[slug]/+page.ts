import { redirect } from '@sveltejs/kit';
import {
  createPaintelClient,
  type FeedItemsResponse,
  type FilterFunnelResponse,
} from '$lib/api/client.js';
import {
  parseStreamFilterParam,
  type FeedStreamFilterMode,
} from '$lib/url-state.js';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ fetch, params, url, depends }) => {
  const slug = params.slug;
  const viewParam = url.searchParams.get('view');

  if (viewParam === 'calendar') {
    redirect(302, `/calendar?feed=${encodeURIComponent(slug)}`);
  }
  if (viewParam === 'map') {
    redirect(302, `/map?feed=${encodeURIComponent(slug)}`);
  }

  const isFunnel = viewParam === 'funnel' || url.searchParams.get('edit') === '1';
  const streamFilter: FeedStreamFilterMode = parseStreamFilterParam(
    url.searchParams.get('filter')
  );
  depends(`paintel:feed:${slug}`);

  const client = createPaintelClient(fetch);

  if (isFunnel) {
    try {
      const funnel = await client.getFeedFunnel(slug);
      return {
        feedSlug: slug,
        isFunnel: true,
        streamFilter,
        initialFunnel: funnel,
        initialStream: null as FeedItemsResponse | null,
        loadError: null as string | null,
      };
    } catch (err) {
      return {
        feedSlug: slug,
        isFunnel: true,
        streamFilter,
        initialFunnel: null as FilterFunnelResponse | null,
        initialStream: null as FeedItemsResponse | null,
        loadError: (err as Error).message,
      };
    }
  }

  try {
    const initialStream = await client.getFeedItems(slug, {
      filter: streamFilter,
      limit: 25,
      offset: 0,
    });
    return {
      feedSlug: slug,
      isFunnel: false,
      streamFilter,
      initialFunnel: null as FilterFunnelResponse | null,
      initialStream,
      loadError: null as string | null,
    };
  } catch (err) {
    return {
      feedSlug: slug,
      isFunnel: false,
      streamFilter,
      initialFunnel: null as FilterFunnelResponse | null,
      initialStream: null as FeedItemsResponse | null,
      loadError: (err as Error).message,
    };
  }
};
