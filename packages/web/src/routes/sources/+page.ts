import {
  createPaintelClient,
  type SourceItem,
  type SystemSettings,
} from '$lib/api/client.js';
import type { PageLoad } from './$types';

type SourceStatusFilter = 'all' | 'active' | 'paused' | 'rejected';

function parseSourceStatus(raw: string | null): SourceStatusFilter {
  if (raw === 'active' || raw === 'paused' || raw === 'rejected') return raw;
  return 'all';
}

export const load: PageLoad = async ({ fetch, url, depends }) => {
  depends('paintel:sources', 'paintel:settings');
  const statusFilter = parseSourceStatus(url.searchParams.get('status'));
  const client = createPaintelClient(fetch);

  try {
    const [sources, settings] = await Promise.all([
      client.listSources(),
      client.getSettings().catch((): SystemSettings => ({ default_poll_interval_mins: 180 })),
    ]);
    return {
      sources,
      defaultPollIntervalMins: settings.default_poll_interval_mins,
      statusFilter,
      loadError: null as string | null,
    };
  } catch (err) {
    return {
      sources: [] as SourceItem[],
      defaultPollIntervalMins: 180,
      statusFilter,
      loadError: (err as Error).message,
    };
  }
};
