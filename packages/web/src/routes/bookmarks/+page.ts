import { createPaintelClient, type BookmarkItem } from '$lib/api/client.js';
import { safeTrim } from '$lib/ui-helpers.js';
import type { PageLoad } from './$types';

export const load: PageLoad = async ({ fetch, url, depends }) => {
  depends('paintel:bookmarks');
  const selectedFolder = safeTrim(url.searchParams.get('folder')) || 'ALL';
  const client = createPaintelClient(fetch);

  try {
    const bookmarks = await client.listBookmarks();
    return {
      bookmarks,
      selectedFolder,
      loadError: null as string | null,
    };
  } catch (err) {
    return {
      bookmarks: [] as BookmarkItem[],
      selectedFolder,
      loadError: (err as Error).message,
    };
  }
};
