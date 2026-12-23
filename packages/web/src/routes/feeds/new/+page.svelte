<script lang="ts">
  import { goto, invalidate } from '$app/navigation';
  import type { Feed } from '$lib/api/client.js';
  import FunnelAndFeedBuilder from '$lib/components/FunnelAndFeedBuilder.svelte';

  let { data } = $props();

  async function handleFeedSaved(saved: Feed) {
    await invalidate('paintel:feeds');
    await goto(`/feeds/${encodeURIComponent(saved.slug)}`, {
      replaceState: false,
      noScroll: true,
    });
  }
</script>

<svelte:head>
  <title>Create Feed · paintel</title>
</svelte:head>

<FunnelAndFeedBuilder
  feed={null}
  tags={data.tags}
  isCreateMode={true}
  onSaved={handleFeedSaved}
/>
