import { createPaintelClient, type Feed, type TagItem } from '$lib/api/client.js';
import type { LayoutLoad } from './$types';

export const load: LayoutLoad = async ({ fetch, depends }) => {
  depends('paintel:feeds', 'paintel:tags');
  const client = createPaintelClient(fetch);

  try {
    const [feeds, tags] = await Promise.all([
      client.listFeeds(),
      client.listTags(),
    ]);
    return {
      feeds,
      tags,
      apiError: null as string | null,
    };
  } catch (err) {
    return {
      feeds: [] as Feed[],
      tags: [] as TagItem[],
      apiError: (err as Error).message,
    };
  }
};
