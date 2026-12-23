import { createPaintelClient, type SourceItem } from '$lib/api/client.js';
import type { PageLoad } from './$types';

type SourceStatusFilter = 'all' | 'active' | 'paused' | 'rejected';

function parseSourceStatus(raw: string | null): SourceStatusFilter {
  if (raw === 'active' || raw === 'paused' || raw === 'rejected') return raw;
  return 'all';
}

export const load: PageLoad = async ({ fetch, url, depends }) => {
  depends('paintel:sources');
  const statusFilter = parseSourceStatus(url.searchParams.get('status'));
  const client = createPaintelClient(fetch);

  try {
    const sources = await client.listSources();
    return {
      sources,
      statusFilter,
      loadError: null as string | null,
    };
  } catch (err) {
    return {
      sources: [] as SourceItem[],
      statusFilter,
      loadError: (err as Error).message,
    };
  }
};
