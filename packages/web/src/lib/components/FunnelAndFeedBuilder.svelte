<script lang="ts">
  import {
    createPaintelClient,
    type Feed,
    type FilterFunnelResponse,
    type TagItem,
  } from '$lib/api/client.js';
  import FeedEditorForm from './FeedEditorForm.svelte';
  import FilterFunnelView from './FilterFunnelView.svelte';

  interface Props {
    feed: Feed | null;
    tags: TagItem[];
    initialFunnel?: FilterFunnelResponse | null;
    isCreateMode?: boolean;
    onSaved: (saved: Feed) => void;
    onDeleted?: (slug: string) => void;
  }

  let {
    feed,
    tags,
    initialFunnel = null,
    isCreateMode = false,
    onSaved,
    onDeleted,
  }: Props = $props();

  const client = createPaintelClient();
  let liveFunnel = $state<FilterFunnelResponse | null>(null);
  const funnel = $derived(liveFunnel ?? initialFunnel);

  async function loadFunnel(targetSlug: string) {
    try {
      liveFunnel = await client.getFeedFunnel(targetSlug);
    } catch {
      liveFunnel = null;
    }
  }

  $effect(() => {
    void feed?.slug;
    liveFunnel = null;
    if (feed && !isCreateMode && !initialFunnel) {
      void loadFunnel(feed.slug);
    }
  });

  function handleSaved(saved: Feed) {
    onSaved(saved);
    if (!isCreateMode) {
      void loadFunnel(saved.slug);
    }
  }
</script>

<div class="inspector-grid">
  {#if !isCreateMode && feed}
    <FilterFunnelView
      feedName={feed.name}
      {funnel}
      onRefresh={() => loadFunnel(feed.slug)}
    />
  {/if}

  <FeedEditorForm
    {feed}
    {tags}
    {isCreateMode}
    onSaved={handleSaved}
    {onDeleted}
  />
</div>

<style>
  .inspector-grid {
    display: flex;
    flex-direction: column;
    gap: 1.1rem;
  }
</style>
