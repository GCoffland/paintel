import {
  createPaintelClient,
  type Feed,
  type OllamaPauseState,
  type TagItem,
} from '$lib/api/client.js';
import type { LayoutLoad } from './$types';

export const load: LayoutLoad = async ({ fetch, depends }) => {
  depends('paintel:feeds', 'paintel:tags', 'paintel:health');
  const client = createPaintelClient(fetch);

  const healthPromise = client.getHealth().catch(() => null);

  try {
    const [feeds, tags, health] = await Promise.all([
      client.listFeeds(),
      client.listTags(),
      healthPromise,
    ]);
    return {
      feeds,
      tags,
      ollamaPause: (health?.ollama_pause ?? {
        paused: false,
        pause_until: null,
      }) as OllamaPauseState,
      apiError: null as string | null,
    };
  } catch (err) {
    const health = await healthPromise;
    return {
      feeds: [] as Feed[],
      tags: [] as TagItem[],
      ollamaPause: (health?.ollama_pause ?? {
        paused: false,
        pause_until: null,
      }) as OllamaPauseState,
      apiError: (err as Error).message,
    };
  }
};
