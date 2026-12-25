<script lang="ts">
  import { goto, invalidate } from '$app/navigation';
  import TagsAndSourcesView, {
    type SourceStatusFilter,
  } from '$lib/components/TagsAndSourcesView.svelte';

  let { data } = $props();

  async function handleStatusChange(next: SourceStatusFilter) {
    const href = next === 'all' ? '/sources' : `/sources?status=${encodeURIComponent(next)}`;
    await goto(href, {
      replaceState: false,
      noScroll: true,
      keepFocus: true,
    });
  }
</script>

<svelte:head>
  <title>Ingestion Sources · paintel</title>
</svelte:head>

{#if data.loadError}
  <div class="err-banner">{data.loadError}</div>
{/if}

<TagsAndSourcesView
  section="sources"
  tags={data.tags}
  sources={data.sources}
  defaultPollIntervalMins={data.defaultPollIntervalMins}
  statusFilter={data.statusFilter}
  onStatusFilterChange={handleStatusChange}
  onTagsChanged={() => invalidate('paintel:tags')}
  onSourcesChanged={() => {
    void invalidate('paintel:sources');
    void invalidate('paintel:settings');
  }}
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
