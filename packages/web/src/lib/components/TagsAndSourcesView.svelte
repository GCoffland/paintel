<script lang="ts">
  import {
    createPaintelClient,
    type SourceItem,
    type TagItem,
  } from '$lib/api/client.js';
  import { parseOptionalInt, safeTrim } from '$lib/ui-helpers.js';
  import TagMultiSelect from './TagMultiSelect.svelte';

  export type SourceStatusFilter = 'all' | 'active' | 'paused' | 'rejected';

  interface Props {
    section?: 'tags' | 'sources' | 'all';
    tags: TagItem[];
    sources?: SourceItem[];
    statusFilter?: SourceStatusFilter;
    onStatusFilterChange?: (next: SourceStatusFilter) => void;
    onTagsChanged: () => Promise<void> | void;
    onSourcesChanged?: () => Promise<void> | void;
  }

  let {
    section = 'all',
    tags,
    sources = [],
    statusFilter = 'all',
    onStatusFilterChange,
    onTagsChanged,
    onSourcesChanged,
  }: Props = $props();

  const client = createPaintelClient();

  let toast = $state<string | null>(null);
  let showHealthLinkInToast = $state(false);
  let pollingSourceIds = $state<Record<number, boolean>>({});
  let syncingMiniflux = $state(false);

  let tagName = $state('');
  let tagDef = $state('');

  let srcName = $state('');
  let srcUrl = $state('');
  let srcType = $state<'scrape' | 'rss' | 'ical'>('scrape');
  let srcRegion = $state('');
  let srcInterval = $state<string | number | null>(180);
  let srcAutoTags = $state<string[]>([]);

  const visibleSources = $derived(
    statusFilter === 'all'
      ? sources
      : sources.filter((s) => s.status === statusFilter)
  );

  async function handleAddTag(e: SubmitEvent) {
    e.preventDefault();
    const created = await client.createTag({
      name: safeTrim(tagName),
      definition: safeTrim(tagDef),
    });
    tagName = '';
    tagDef = '';
    toast = `Created tag #${created.slug} and enqueued retroactive match_items_for_tag backfill.`;
    await onTagsChanged();
  }

  async function handleDeleteTag(slug: string) {
    await client.deleteTag(slug);
    toast = `Deleted tag #${slug} and cleaned array references across feeds, sources & items.`;
    await onTagsChanged();
  }

  async function handleAddSource(e: SubmitEvent) {
    e.preventDefault();
    await client.createSource({
      name: safeTrim(srcName),
      url: safeTrim(srcUrl),
      source_type: srcType,
      region_hint: safeTrim(srcRegion) || null,
      auto_tags: srcAutoTags,
      poll_interval_mins: parseOptionalInt(srcInterval) ?? 180,
    });
    srcName = '';
    srcUrl = '';
    srcRegion = '';
    srcAutoTags = [];
    toast = 'Registered ingestion source.';
    await onSourcesChanged?.();
  }

  async function setSourceStatus(src: SourceItem, status: 'active' | 'paused' | 'rejected') {
    await client.patchSource(src.id, {
      status,
      reject_reason: status === 'rejected' ? 'Manually tombstoned via UI' : null,
    });
    await onSourcesChanged?.();
  }

  function scheduleSourcesRefreshForJob(jobId: string | undefined, showFinalSummary: boolean) {
    setTimeout(() => {
      void onSourcesChanged?.();
    }, 800);
    if (!jobId) return;

    let checks = 0;
    const timer = setInterval(async () => {
      checks += 1;
      try {
        const snap = await client.getJobs();
        const stillRunning =
          snap.active.some((j) => j.job_id === jobId) ||
          snap.queued.some((j) => j.job_id === jobId);
        if (!stillRunning) {
          clearInterval(timer);
          await onSourcesChanged?.();
          if (showFinalSummary) {
            const finished = snap.recent.find((r) => r.job_id === jobId);
            if (finished?.summary) {
              toast = finished.summary;
            }
          }
        } else if (checks >= 12) {
          clearInterval(timer);
        }
      } catch {
        clearInterval(timer);
      }
    }, 1500);
  }

  async function runPollNow() {
    const res = await client.triggerPoll();
    toast = res.message;
    showHealthLinkInToast = true;
    scheduleSourcesRefreshForJob(res.job_id, false);
  }

  async function runMinifluxSyncNow() {
    syncingMiniflux = true;
    try {
      const res = await client.triggerMinifluxSync();
      toast = res.message;
      showHealthLinkInToast = true;
      scheduleSourcesRefreshForJob(res.job_id, true);
    } finally {
      syncingMiniflux = false;
    }
  }

  async function runScoutNow() {
    const res = await client.triggerScout();
    toast = res.message;
    showHealthLinkInToast = true;
  }

  async function runPollSingleSource(src: SourceItem) {
    pollingSourceIds = { ...pollingSourceIds, [src.id]: true };
    try {
      const res = await client.pollSource(src.id);
      toast = res.message;
      showHealthLinkInToast = true;
    } finally {
      const next = { ...pollingSourceIds };
      delete next[src.id];
      pollingSourceIds = next;
    }
  }
</script>

<div class="ts-wrap">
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
    <section class="panel">
      <h2>🏷️ Semantic Tags ({tags.length})</h2>
      <form class="add-tag-form" onsubmit={handleAddTag}>
        <input type="text" bind:value={tagName} required placeholder="Tag name (e.g. Hardware Hacking)" />
        <input
          type="text"
          bind:value={tagDef}
          required
          placeholder="Clear semantic definition used for embedding & LLM verification"
        />
        <button type="submit" class="btn-primary">+ Create & Backfill</button>
      </form>

      <div class="tags-table">
        {#each tags as t (t.slug)}
          <div class="tag-row">
            <div>
              <span class="pill pill-tag">#{t.slug}</span>
              <strong>{t.name}</strong>
              <span class="sub"> · {t.item_count ?? 0} live items</span>
              <p class="def">{t.definition}</p>
            </div>
            <button type="button" class="btn-danger" onclick={() => handleDeleteTag(t.slug)}>
              Delete
            </button>
          </div>
        {/each}
      </div>
    </section>
  {/if}

  {#if section === 'sources' || section === 'all'}
    <section class="panel">
      <div class="src-head">
        <h2>🌐 Ingestion Sources ({visibleSources.length})</h2>
        <div class="job-btns">
          <button type="button" class="btn-primary" onclick={runPollNow}>⚡ Poll All Active Sources</button>
          <button type="button" onclick={runMinifluxSyncNow} disabled={syncingMiniflux}>
            {syncingMiniflux ? 'Syncing…' : '↻ Sync Miniflux RSS'}
          </button>
          <button type="button" onclick={runScoutNow}>🧭 Auto-Discover Websites</button>
        </div>
      </div>

      <form class="add-src-stack" onsubmit={handleAddSource}>
        <div class="add-src-form">
          <input type="text" bind:value={srcName} required placeholder="Venue / Feed Name" />
          <input type="url" bind:value={srcUrl} required placeholder="https://venue.org/calendar or .ics / .xml" />
          <select bind:value={srcType}>
            <option value="scrape">scrape (Firecrawl)</option>
            <option value="rss">rss (Miniflux)</option>
            <option value="ical">ical (.ics)</option>
          </select>
          <input type="text" bind:value={srcRegion} placeholder="Region hint (e.g. Austin, TX)" />
          <button type="submit" class="btn-primary">+ Add Source</button>
        </div>
        {#if tags.length > 0}
          <TagMultiSelect
            label="Auto-apply Tags to Ingested Posts"
            {tags}
            selected={srcAutoTags}
            variant="primary"
            optional={true}
            placeholder="Search tags to auto-apply to posts from this source…"
            helpText="Automatically attaches these tags to every post collected from this website or RSS/calendar feed."
            helpExample="Example: Attach #live-music to a concert venue's calendar."
            onChange={(next) => (srcAutoTags = next)}
          />
        {/if}
      </form>

      <div class="filter-tabs">
        {#each ['all', 'active', 'paused', 'rejected'] as const as st}
          <button
            type="button"
            class={statusFilter === st ? 'btn-primary' : ''}
            onclick={() => onStatusFilterChange?.(st)}
          >
            {st}
          </button>
        {/each}
      </div>

      <div class="src-list">
        {#each visibleSources as s (s.id)}
          <div class="src-row">
            <div class="src-info">
              <div class="src-title-line">
                <span class="pill pill-type">{s.source_type}</span>
                <span class="pill status-{s.status}">{s.status}</span>
                {#if s.is_verified_hub}<span class="pill">✓ Verified Hub</span>{/if}
                <strong>{s.name}</strong>
                {#each s.auto_tags ?? [] as at}
                  <span class="pill pill-tag">#{at}</span>
                {/each}
              </div>
              <a href={s.url} target="_blank" rel="noopener noreferrer" class="src-url">{s.url}</a>
              <div class="sub">
                Every {s.poll_interval_mins}m · Failures: {s.consecutive_failures}
                {#if s.miniflux_feed_id} · Miniflux #{s.miniflux_feed_id}{/if}
                {#if s.reject_reason} · Tombstone: {s.reject_reason}{/if}
              </div>
            </div>

            <div class="src-actions">
              {#if s.status !== 'rejected'}
                <button
                  type="button"
                  class="btn-primary"
                  disabled={Boolean(pollingSourceIds[s.id])}
                  onclick={() => runPollSingleSource(s)}
                >
                  {pollingSourceIds[s.id] ? 'Enqueuing…' : '⚡ Poll This Source'}
                </button>
              {/if}
              {#if s.status !== 'active'}
                <button type="button" onclick={() => setSourceStatus(s, 'active')}>Activate</button>
              {/if}
              {#if s.status === 'active'}
                <button type="button" onclick={() => setSourceStatus(s, 'paused')}>Pause</button>
              {/if}
              {#if s.status !== 'rejected'}
                <button type="button" class="btn-danger" onclick={() => setSourceStatus(s, 'rejected')}>
                  Reject (Tombstone)
                </button>
              {/if}
            </div>
          </div>
        {/each}
      </div>
    </section>
  {/if}
</div>

<style>
  .ts-wrap {
    display: flex;
    flex-direction: column;
    gap: 1.2rem;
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
  .panel {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 1.1rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }
  .panel h2 {
    margin: 0;
    font-size: 1.15rem;
  }
  .add-tag-form {
    display: grid;
    grid-template-columns: 220px 1fr auto;
    gap: 0.55rem;
  }
  .add-src-stack {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }
  .add-src-form {
    display: grid;
    grid-template-columns: 180px 1fr 150px 180px auto;
    gap: 0.55rem;
  }
  @media (max-width: 860px) {
    .add-tag-form,
    .add-src-form {
      grid-template-columns: 1fr;
    }
  }
  .tags-table,
  .src-list {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }
  .tag-row,
  .src-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.6rem;
    padding: 0.7rem;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }
  .def {
    margin: 0.25rem 0 0;
    font-size: 0.84rem;
    color: var(--text-secondary);
  }
  .src-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.6rem;
  }
  .job-btns,
  .filter-tabs,
  .src-actions,
  .src-title-line {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
    align-items: center;
  }
  .src-url {
    font-size: 0.82rem;
    word-break: break-all;
  }
  .sub {
    font-size: 0.78rem;
    color: var(--text-muted);
  }
  .status-active {
    color: var(--emerald);
  }
  .status-paused {
    color: var(--amber);
  }
  .status-rejected {
    color: var(--rose);
  }
</style>
