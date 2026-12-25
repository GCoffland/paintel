<script lang="ts" module>
  import type { SourceStatusFilter as _SourceStatusFilter } from './SourcesManagerPanel.svelte';
  export type SourceStatusFilter = _SourceStatusFilter;
</script>

<script lang="ts">
  import type { SourceItem, TagItem } from '$lib/api/client.js';
  import SemanticTagsPanel from './SemanticTagsPanel.svelte';
  import SourcesManagerPanel from './SourcesManagerPanel.svelte';

  interface Props {
    section?: 'tags' | 'sources' | 'all';
    tags: TagItem[];
    sources?: SourceItem[];
    defaultPollIntervalMins?: number;
    statusFilter?: SourceStatusFilter;
    onStatusFilterChange?: (next: SourceStatusFilter) => void;
    onTagsChanged: () => Promise<void> | void;
    onSourcesChanged?: () => Promise<void> | void;
  }

  let {
    section = 'all',
    tags,
    sources = [],
    defaultPollIntervalMins = 180,
    statusFilter = 'all',
    onStatusFilterChange,
    onTagsChanged,
    onSourcesChanged,
  }: Props = $props();

  let toast = $state<string | null>(null);
  let errBanner = $state<string | null>(null);
  let showHealthLinkInToast = $state(false);

  function handleToast(msg: string, showLink: boolean) {
    toast = msg;
    showHealthLinkInToast = showLink;
  }

  function handleError(msg: string | null) {
    errBanner = msg;
  }
</script>

<div class="ts-wrap">
  {#if errBanner}
    <div class="err-bar">{errBanner}</div>
  {/if}

  {#if toast}
    <div class="toast-bar">
      <span>{toast}</span>
      {#if showHealthLinkInToast}
        <a href="/health" class="toast-link" data-sveltekit-noscroll>
          View live progress or stop on System Health →
        </a>
      {/if}
    </div>
  {/if}

  {#if section === 'tags' || section === 'all'}
    <SemanticTagsPanel
      {tags}
      {onTagsChanged}
      onToast={handleToast}
      onError={(msg) => handleError(msg)}
    />
  {/if}

  {#if section === 'sources' || section === 'all'}
    <SourcesManagerPanel
      {tags}
      {sources}
      {defaultPollIntervalMins}
      {statusFilter}
      {onStatusFilterChange}
      {onSourcesChanged}
      onToast={handleToast}
      onError={handleError}
    />
  {/if}
</div>

<style>
  .ts-wrap {
    display: flex;
    flex-direction: column;
    gap: 1.2rem;
  }
  .err-bar {
    background: rgba(251, 113, 133, 0.14);
    border: 1px solid var(--rose);
    color: var(--rose);
    padding: 0.6rem 0.9rem;
    border-radius: var(--radius-sm);
    font-size: 0.86rem;
  }
  .toast-bar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.6rem;
    background: rgba(52, 211, 153, 0.14);
    border: 1px solid var(--emerald);
    color: var(--emerald);
    padding: 0.6rem 0.9rem;
    border-radius: var(--radius-sm);
    font-size: 0.88rem;
  }
  .toast-link {
    font-weight: 700;
    color: var(--accent);
  }
</style>
