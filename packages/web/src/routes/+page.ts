import { redirect } from '@sveltejs/kit';
import { resolveActiveFeedSlug } from '$lib/url-state.js';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ parent }) => {
  const { feeds, apiError } = await parent();
  if (apiError) {
    return { apiError };
  }

  const targetSlug = resolveActiveFeedSlug({ feeds });
  if (targetSlug) {
    redirect(302, `/feeds/${encodeURIComponent(targetSlug)}`);
  }
  redirect(302, '/feeds/new');
};
