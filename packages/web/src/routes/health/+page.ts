import { createPaintelClient, type HealthData } from '$lib/api/client.js';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ fetch }) => {
  const client = createPaintelClient(fetch);
  try {
    const health = await client.getHealth();
    return {
      health,
      loadError: null as string | null,
    };
  } catch (err) {
    return {
      health: null as HealthData | null,
      loadError: (err as Error).message,
    };
  }
};
