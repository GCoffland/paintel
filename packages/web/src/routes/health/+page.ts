import {
  createPaintelClient,
  type HealthData,
  type JobsListResponse,
} from '$lib/api/client.js';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ fetch }) => {
  const client = createPaintelClient(fetch);
  try {
    const [health, jobs] = await Promise.all([
      client.getHealth(),
      client.getJobs(),
    ]);
    return {
      health,
      jobs,
      loadError: null as string | null,
    };
  } catch (err) {
    return {
      health: null as HealthData | null,
      jobs: null as JobsListResponse | null,
      loadError: (err as Error).message,
    };
  }
};
