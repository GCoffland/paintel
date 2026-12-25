import { env } from '$env/dynamic/private';
import { json } from '@sveltejs/kit';
import { WebPackageUpdater } from '$lib/server/web-updater.js';
import type { RequestHandler } from './$types';

let singletonUpdater: WebPackageUpdater | null = null;

function getWebUpdater(): WebPackageUpdater {
  if (!singletonUpdater) {
    singletonUpdater = new WebPackageUpdater({
      aptRepoUrl: env.APT_REPO_URL || undefined,
    });
  }
  return singletonUpdater;
}

export const GET: RequestHandler = async ({ url }) => {
  const refresh = url.searchParams.get('refresh') === 'true';
  const snapshot = await getWebUpdater().getStatus({ refresh });
  return json(snapshot);
};

export const POST: RequestHandler = async () => {
  try {
    const ack = await getWebUpdater().triggerUpdate();
    return json(ack, { status: 202 });
  } catch (err) {
    const status = (err as Error & { statusCode?: number }).statusCode ?? 409;
    return json(
      {
        error: 'UpdateUnavailable',
        message: (err as Error).message,
      },
      { status }
    );
  }
};
