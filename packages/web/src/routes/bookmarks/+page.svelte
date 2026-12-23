<script lang="ts">
  import { goto, invalidate } from '$app/navigation';
  import BookmarksView from '$lib/components/BookmarksView.svelte';

  let { data } = $props();

  async function handleSelectFolder(folder: string) {
    const href =
      folder === 'ALL' ? '/bookmarks' : `/bookmarks?folder=${encodeURIComponent(folder)}`;
    await goto(href, {
      replaceState: false,
      noScroll: true,
      keepFocus: true,
    });
  }
</script>

<svelte:head>
  <title>Bookmarks · paintel</title>
</svelte:head>

{#if data.loadError}
  <div class="err-banner">{data.loadError}</div>
{/if}

<BookmarksView
  initialBookmarks={data.bookmarks}
  selectedFolder={data.selectedFolder}
  onSelectFolder={handleSelectFolder}
  onRefresh={() => invalidate('paintel:bookmarks')}
/>

<style>
  .err-banner {
    background: rgba(251, 113, 133, 0.12);
    border: 1px solid rgba(251, 113, 133, 0.4);
    color: var(--rose);
    padding: 0.65rem 0.9rem;
    border-radius: var(--radius-sm);
    font-size: 0.86rem;
  }
</style>
