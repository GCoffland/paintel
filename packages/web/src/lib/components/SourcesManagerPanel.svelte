<script lang="ts" module>
  export type SourceStatusFilter = 'all' | 'active' | 'paused' | 'rejected';
</script>

<script lang="ts">
  import {
    createPaintelClient,
    type CreateSourceBody,
    type SourceItem,
    type TagItem,
  } from '$lib/api/client.js';
  import {
    POLL_INTERVAL_PRESETS,
    formatMinutesCompact,
    formatPollIntervalShort,
    parseOptionalInt,
    safeTrim,
  } from '$lib/ui-helpers.js';
  import TagMultiSelect from './TagMultiSelect.svelte';

  interface Props {
    tags: TagItem[];
    sources: SourceItem[];
    defaultPollIntervalMins: number;
    statusFilter: SourceStatusFilter;
    onStatusFilterChange?: (next: SourceStatusFilter) => void;
    onSourcesChanged?: () => Promise<void> | void;
    onToast: (msg: string, showHealthLink: boolean) => void;
    onError: (msg: string | null) => void;
  }

  let {
    tags,
    sources,
    defaultPollIntervalMins,
    statusFilter,
    onStatusFilterChange,
    onSourcesChanged,
    onToast,
    onError,
  }: Props = $props();

  const client = createPaintelClient();

  let pollingSourceIds = $state<Record<number, boolean>>({});
  let syncingMiniflux = $state(false);
  let importingOpml = $state(false);
  let savingGlobalRate = $state(false);
  let opmlFileInput = $state<HTMLInputElement | null>(null);

  let globalRateSelect = $state<string>('180');
  let globalRateCustom = $state<string | number | null>(180);

  $effect(() => {
    const cur = defaultPollIntervalMins || 180;
    const matchesPreset = POLL_INTERVAL_PRESETS.some((p) => p.mins === cur);
    globalRateSelect = matchesPreset ? String(cur) : 'custom';
    globalRateCustom = cur;
  });

  let srcName = $state('');
  let srcUrl = $state('');
  let srcType = $state<NonNullable<CreateSourceBody['source_type']>>('auto');
  let srcExtractionMode =
    $state<NonNullable<CreateSourceBody['extraction_mode']>>('llm_extract');
  let srcDefaultEntityType =
    $state<NonNullable<CreateSourceBody['default_entity_type']>>('article');
  let srcRegion = $state('');
  let srcIntervalSelect = $state<string>('global');
  let srcIntervalCustom = $state<string | number | null>(null);
  let srcAutoTags = $state<string[]>([]);
  let addingSource = $state(false);

  let customRowOpen = $state<Record<number, boolean>>({});
  let customRowInputs = $state<Record<number, string | number | null>>({});

  const visibleSources = $derived(
    statusFilter === 'all'
      ? sources
      : sources.filter((s) => s.status === statusFilter)
  );

  function sourceIntervalSelectValue(src: SourceItem): string {
    if (customRowOpen[src.id]) return 'custom';
    if (src.poll_interval_mins === null || src.poll_interval_mins === undefined) {
      return 'global';
    }
    const isPreset = POLL_INTERVAL_PRESETS.some((p) => p.mins === src.poll_interval_mins);
    return isPreset ? String(src.poll_interval_mins) : 'custom';
  }

  async function handleSaveGlobalRate() {
    const nextMins =
      globalRateSelect === 'custom'
        ? parseOptionalInt(globalRateCustom)
        : parseOptionalInt(globalRateSelect);
    if (!nextMins || nextMins < 1) {
      onError('Global polling rate must be an integer >= 1 minute.');
      return;
    }
    savingGlobalRate = true;
    onError(null);
    try {
      const updated = await client.patchSettings({
        default_poll_interval_mins: nextMins,
      });
      onToast(
        `Updated Global Default Polling Rate to every ${formatMinutesCompact(updated.default_poll_interval_mins)}.`,
        false
      );
      await onSourcesChanged?.();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      savingGlobalRate = false;
    }
  }

  async function handleAddSource(e: SubmitEvent) {
    e.preventDefault();
    onError(null);
    let pollInterval: number | null = null;
    if (srcIntervalSelect === 'custom') {
      const parsed = parseOptionalInt(srcIntervalCustom);
      if (!parsed || parsed < 1) {
        onError('Custom source polling interval must be >= 1 minute.');
        return;
      }
      pollInterval = parsed;
    } else if (srcIntervalSelect !== 'global') {
      pollInterval = parseOptionalInt(srcIntervalSelect);
    }

    addingSource = true;
    try {
      const created = await client.createSource({
        name: safeTrim(srcName),
        url: safeTrim(srcUrl),
        source_type: srcType,
        region_hint: safeTrim(srcRegion) || null,
        auto_tags: srcAutoTags,
        poll_interval_mins: pollInterval,
        extraction_mode: srcType === 'auto' || srcType === 'rss' ? srcExtractionMode : 'llm_extract',
        default_entity_type:
          (srcType === 'auto' || srcType === 'rss') && srcExtractionMode === 'fast_rss'
            ? srcDefaultEntityType
            : 'article',
      });
      srcName = '';
      srcUrl = '';
      srcType = 'auto';
      srcExtractionMode = 'llm_extract';
      srcDefaultEntityType = 'article';
      srcRegion = '';
      srcIntervalSelect = 'global';
      srcIntervalCustom = null;
      srcAutoTags = [];

      if (created.source_type === 'rss' && created.miniflux_feed_id) {
        onToast(
          `Registered RSS feed "${created.name}" in headless Miniflux (#${created.miniflux_feed_id}) and queued initial posts sync.`,
          true
        );
      } else {
        onToast(`Registered ${created.source_type} source "${created.name}".`, false);
      }
      await onSourcesChanged?.();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      addingSource = false;
    }
  }

  async function handleOpmlFileChange(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    importingOpml = true;
    onError(null);
    try {
      const xmlText = await file.text();
      const res = await client.importOpml(xmlText);
      onToast(res.message, true);
      await onSourcesChanged?.();
      scheduleSourcesRefreshForJob(res.job_id, true);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      importingOpml = false;
      input.value = '';
    }
  }

  async function handleRowIntervalSelect(src: SourceItem, val: string) {
    onError(null);
    if (val === 'custom') {
      customRowOpen = { ...customRowOpen, [src.id]: true };
      customRowInputs = {
        ...customRowInputs,
        [src.id]: src.poll_interval_mins ?? defaultPollIntervalMins,
      };
      return;
    }
    const nextOpen = { ...customRowOpen };
    delete nextOpen[src.id];
    customRowOpen = nextOpen;

    const nextInterval = val === 'global' ? null : parseOptionalInt(val);
    await client.patchSource(src.id, { poll_interval_mins: nextInterval });
    await onSourcesChanged?.();
  }

  async function handleSaveRowCustomInterval(src: SourceItem) {
    const mins = parseOptionalInt(customRowInputs[src.id]);
    if (!mins || mins < 1) {
      onError('Custom polling rate must be an integer >= 1 minute.');
      return;
    }
    onError(null);
    await client.patchSource(src.id, { poll_interval_mins: mins });
    const nextOpen = { ...customRowOpen };
    delete nextOpen[src.id];
    customRowOpen = nextOpen;
    await onSourcesChanged?.();
  }

  async function setSourceStatus(src: SourceItem, status: 'active' | 'paused' | 'rejected') {
    await client.patchSource(src.id, {
      status,
      reject_reason: status === 'rejected' ? 'Manually tombstoned via UI' : null,
    });
    await onSourcesChanged?.();
  }

  async function handleRowExtractionMode(
    src: SourceItem,
    mode: SourceItem['extraction_mode']
  ) {
    onError(null);
    await client.patchSource(src.id, { extraction_mode: mode });
    await onSourcesChanged?.();
  }

  async function handleRowDefaultEntityType(
    src: SourceItem,
    entityType: SourceItem['default_entity_type']
  ) {
    onError(null);
    await client.patchSource(src.id, { default_entity_type: entityType });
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
              onToast(finished.summary, true);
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
    onToast(res.message, true);
    scheduleSourcesRefreshForJob(res.job_id, false);
  }

  async function runMinifluxSyncNow() {
    syncingMiniflux = true;
    try {
      const res = await client.triggerMinifluxSync();
      onToast(res.message, true);
      scheduleSourcesRefreshForJob(res.job_id, true);
    } finally {
      syncingMiniflux = false;
    }
  }

  async function runScoutNow() {
    const res = await client.triggerScout();
    onToast(res.message, true);
  }

  async function runPollSingleSource(src: SourceItem) {
    pollingSourceIds = { ...pollingSourceIds, [src.id]: true };
    try {
      const res = await client.pollSource(src.id);
      onToast(res.message, true);
    } finally {
      const next = { ...pollingSourceIds };
      delete next[src.id];
      pollingSourceIds = next;
    }
  }
</script>

<section class="panel">
  <div class="src-head">
    <h2>🌐 Ingestion Sources ({visibleSources.length})</h2>
    <div class="job-btns">
      <button type="button" class="btn-primary" onclick={runPollNow}>⚡ Poll All Active Sources</button>
      <button type="button" onclick={runMinifluxSyncNow} disabled={syncingMiniflux}>
        {syncingMiniflux ? 'Syncing…' : '↻ Sync Miniflux RSS'}
      </button>
      <input
        type="file"
        accept=".opml,.xml,application/xml,text/xml"
        class="sr-only-file"
        bind:this={opmlFileInput}
        onchange={handleOpmlFileChange}
      />
      <button
        type="button"
        disabled={importingOpml}
        onclick={() => opmlFileInput?.click()}
      >
        {importingOpml ? 'Importing OPML…' : '📥 Import OPML'}
      </button>
      <button type="button" onclick={runScoutNow}>🧭 Auto-Discover Websites</button>
    </div>
  </div>

  <div class="global-rate-bar">
    <div class="global-rate-label">
      <strong>⏱ Global Default Polling Rate</strong>
      <span class="sub">
        Applies to all scrape &amp; iCal sources set to "Follow Global Default" (scheduler checks due sources every 60s).
      </span>
    </div>
    <div class="global-rate-controls">
      <select aria-label="Global Default Polling Rate" bind:value={globalRateSelect}>
        {#each POLL_INTERVAL_PRESETS as preset (preset.mins)}
          <option value={String(preset.mins)}>Every {preset.label}</option>
        {/each}
        <option value="custom">Custom (minutes)…</option>
      </select>
      {#if globalRateSelect === 'custom'}
        <input
          type="number"
          min="1"
          max="10080"
          class="mins-input"
          aria-label="Custom global polling minutes"
          bind:value={globalRateCustom}
          placeholder="Mins"
        />
      {/if}
      <button
        type="button"
        class="btn-primary"
        disabled={savingGlobalRate}
        onclick={handleSaveGlobalRate}
      >
        {savingGlobalRate ? 'Saving…' : 'Save Rate'}
      </button>
    </div>
  </div>

  <form class="add-src-stack" onsubmit={handleAddSource}>
    <div class="add-src-form">
      <input type="text" bind:value={srcName} required placeholder="Venue / Blog / Feed Name" />
      <input
        type="text"
        bind:value={srcUrl}
        required
        placeholder="https://site.org (auto-detects RSS), .ics / webcal://, or feed.xml"
      />
      <select aria-label="Source ingestion mode" bind:value={srcType}>
        <option value="auto">Auto-Detect (Prefer RSS)</option>
        <option value="rss">RSS / Atom (Miniflux)</option>
        <option value="ical">Calendar (.ics / webcal)</option>
        <option value="scrape">Website Scrape (Firecrawl)</option>
      </select>
      <input type="text" bind:value={srcRegion} placeholder="Region hint (e.g. Seattle, WA)" />
      <select aria-label="New source polling interval" bind:value={srcIntervalSelect}>
        <option value="global">Follow Global ({formatMinutesCompact(defaultPollIntervalMins)})</option>
        {#each POLL_INTERVAL_PRESETS as preset (preset.mins)}
          <option value={String(preset.mins)}>Every {preset.label}</option>
        {/each}
        <option value="custom">Custom mins…</option>
      </select>
      {#if srcIntervalSelect === 'custom'}
        <input
          type="number"
          min="1"
          max="10080"
          class="mins-input"
          bind:value={srcIntervalCustom}
          placeholder="Mins (>=1)"
        />
      {/if}
      <button type="submit" class="btn-primary" disabled={addingSource}>
        {addingSource ? 'Detecting…' : '+ Add Source'}
      </button>
    </div>

    {#if srcType === 'auto' || srcType === 'rss'}
      <div class="rss-tier-row">
        <span class="sub">RSS Extraction Tier:</span>
        <select aria-label="RSS Extraction Tier" bind:value={srcExtractionMode}>
          <option value="llm_extract">Full AI Extraction (Events, Venues &amp; Tags — Default)</option>
          <option value="fast_rss">Fast-Track Embed-Only (Blogs, News &amp; Memes — ~100x faster)</option>
        </select>
        {#if srcExtractionMode === 'fast_rss'}
          <span class="sub">Default Post Type:</span>
          <select aria-label="Fast-Track default post type" bind:value={srcDefaultEntityType}>
            <option value="article">article (Blogs &amp; News)</option>
            <option value="media">media (Images &amp; Memes)</option>
            <option value="discussion">discussion (Forum Threads)</option>
            <option value="listing">listing (Marketplace Deals)</option>
          </select>
        {/if}
      </div>
    {/if}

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
            {#if s.source_type === 'rss' && s.extraction_mode === 'fast_rss'}
              <span class="pill">⚡ Fast-Track ({s.default_entity_type})</span>
            {/if}
            {#if s.is_verified_hub}<span class="pill">✓ Verified Hub</span>{/if}
            <strong>{s.name}</strong>
            {#each s.auto_tags ?? [] as at}
              <span class="pill pill-tag">#{at}</span>
            {/each}
          </div>
          <a href={s.url} target="_blank" rel="noopener noreferrer" class="src-url">{s.url}</a>
          <div class="sub">
            Rate: {formatPollIntervalShort(s.poll_interval_mins, defaultPollIntervalMins)} · Failures: {s.consecutive_failures}
            {#if s.miniflux_feed_id} · Headless Miniflux #{s.miniflux_feed_id}{/if}
            {#if s.reject_reason} · Tombstone: {s.reject_reason}{/if}
          </div>
        </div>

        <div class="src-actions">
          {#if s.status !== 'rejected' && s.source_type === 'rss'}
            <select
              class="row-rate-select"
              aria-label={`RSS extraction mode for ${s.name}`}
              value={s.extraction_mode}
              onchange={(e) =>
                handleRowExtractionMode(
                  s,
                  (e.currentTarget as HTMLSelectElement).value as SourceItem['extraction_mode']
                )}
            >
              <option value="llm_extract">Full AI (Events/Tags)</option>
              <option value="fast_rss">⚡ Fast-Track (Embed-Only)</option>
            </select>
            {#if s.extraction_mode === 'fast_rss'}
              <select
                class="row-rate-select"
                aria-label={`Default post type for ${s.name}`}
                value={s.default_entity_type}
                onchange={(e) =>
                  handleRowDefaultEntityType(
                    s,
                    (e.currentTarget as HTMLSelectElement).value as SourceItem['default_entity_type']
                  )}
              >
                <option value="article">article</option>
                <option value="media">media</option>
                <option value="discussion">discussion</option>
                <option value="listing">listing</option>
              </select>
            {/if}
          {/if}

          {#if s.status !== 'rejected' && s.source_type !== 'rss'}
            <select
              class="row-rate-select"
              aria-label={`Polling rate for ${s.name}`}
              value={sourceIntervalSelectValue(s)}
              onchange={(e) => handleRowIntervalSelect(s, (e.currentTarget as HTMLSelectElement).value)}
            >
              <option value="global">Global ({formatMinutesCompact(defaultPollIntervalMins)})</option>
              {#each POLL_INTERVAL_PRESETS as preset (preset.mins)}
                <option value={String(preset.mins)}>Every {preset.label}</option>
              {/each}
              <option value="custom">
                {s.poll_interval_mins !== null &&
                !POLL_INTERVAL_PRESETS.some((p) => p.mins === s.poll_interval_mins)
                  ? `Custom (${s.poll_interval_mins}m)`
                  : 'Custom…'}
              </option>
            </select>
            {#if customRowOpen[s.id]}
              <input
                type="number"
                min="1"
                max="10080"
                class="mins-input"
                bind:value={customRowInputs[s.id]}
                placeholder="Mins"
              />
              <button type="button" onclick={() => handleSaveRowCustomInterval(s)}>Set</button>
            {/if}
          {/if}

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

<style>
  .sr-only-file {
    display: none;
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
  .global-rate-bar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.7rem;
    padding: 0.7rem 0.85rem;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }
  .global-rate-label {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }
  .global-rate-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
  }
  .mins-input {
    width: 90px;
  }
  .row-rate-select {
    font-size: 0.78rem;
    padding: 0.28rem 0.5rem;
  }
  .add-src-stack {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }
  .add-src-form {
    display: grid;
    grid-template-columns: 160px 1fr 195px 155px 155px auto;
    gap: 0.55rem;
  }
  @media (max-width: 1020px) {
    .add-src-form {
      grid-template-columns: 1fr;
    }
  }
  .src-list {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }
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
  .src-title-line,
  .rss-tier-row {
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
