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

  export type SourceStatusFilter = 'all' | 'active' | 'paused' | 'rejected';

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

  const client = createPaintelClient();

  let toast = $state<string | null>(null);
  let errBanner = $state<string | null>(null);
  let showHealthLinkInToast = $state(false);
  let pollingSourceIds = $state<Record<number, boolean>>({});
  let syncingMiniflux = $state(false);
  let importingOpml = $state(false);
  let savingGlobalRate = $state(false);
  let opmlFileInput = $state<HTMLInputElement | null>(null);

  let tagName = $state('');
  let tagDef = $state('');

  // Global Default Polling Rate form state
  let globalRateSelect = $state<string>('180');
  let globalRateCustom = $state<string | number | null>(180);

  $effect(() => {
    const cur = defaultPollIntervalMins || 180;
    const matchesPreset = POLL_INTERVAL_PRESETS.some((p) => p.mins === cur);
    globalRateSelect = matchesPreset ? String(cur) : 'custom';
    globalRateCustom = cur;
  });

  // + Add Source form state (defaults to "auto" = Auto-Detect Prefer RSS, and "global" = Follow Global Default)
  let srcName = $state('');
  let srcUrl = $state('');
  let srcType = $state<NonNullable<CreateSourceBody['source_type']>>('auto');
  let srcRegion = $state('');
  let srcIntervalSelect = $state<string>('global');
  let srcIntervalCustom = $state<string | number | null>(null);
  let srcAutoTags = $state<string[]>([]);
  let addingSource = $state(false);

  // Per-source custom interval editor state (for sources whose interval is a custom non-preset integer)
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
      errBanner = 'Global polling rate must be an integer >= 1 minute.';
      return;
    }
    savingGlobalRate = true;
    errBanner = null;
    try {
      const updated = await client.patchSettings({
        default_poll_interval_mins: nextMins,
      });
      toast = `Updated Global Default Polling Rate to every ${formatMinutesCompact(updated.default_poll_interval_mins)}.`;
      showHealthLinkInToast = false;
      await onSourcesChanged?.();
    } catch (err) {
      errBanner = (err as Error).message;
    } finally {
      savingGlobalRate = false;
    }
  }

  async function handleAddTag(e: SubmitEvent) {
    e.preventDefault();
    const created = await client.createTag({
      name: safeTrim(tagName),
      definition: safeTrim(tagDef),
    });
    tagName = '';
    tagDef = '';
    toast = `Created tag #${created.slug} and enqueued retroactive match_items_for_tag backfill.`;
    showHealthLinkInToast = true;
    await onTagsChanged();
  }

  async function handleDeleteTag(slug: string) {
    await client.deleteTag(slug);
    toast = `Deleted tag #${slug} and cleaned array references across feeds, sources & items.`;
    showHealthLinkInToast = false;
    await onTagsChanged();
  }

  async function handleAddSource(e: SubmitEvent) {
    e.preventDefault();
    errBanner = null;
    let pollInterval: number | null = null;
    if (srcIntervalSelect === 'custom') {
      const parsed = parseOptionalInt(srcIntervalCustom);
      if (!parsed || parsed < 1) {
        errBanner = 'Custom source polling interval must be >= 1 minute.';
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
      });
      srcName = '';
      srcUrl = '';
      srcType = 'auto';
      srcRegion = '';
      srcIntervalSelect = 'global';
      srcIntervalCustom = null;
      srcAutoTags = [];

      if (created.source_type === 'rss' && created.miniflux_feed_id) {
        toast = `Registered RSS feed "${created.name}" in headless Miniflux (#${created.miniflux_feed_id}) and queued initial posts sync.`;
        showHealthLinkInToast = true;
      } else {
        toast = `Registered ${created.source_type} source "${created.name}".`;
        showHealthLinkInToast = false;
      }
      await onSourcesChanged?.();
    } catch (err) {
      errBanner = (err as Error).message;
    } finally {
      addingSource = false;
    }
  }

  async function handleOpmlFileChange(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    importingOpml = true;
    errBanner = null;
    try {
      const xmlText = await file.text();
      const res = await client.importOpml(xmlText);
      toast = res.message;
      showHealthLinkInToast = true;
      await onSourcesChanged?.();
      scheduleSourcesRefreshForJob(res.job_id, true);
    } catch (err) {
      errBanner = (err as Error).message;
    } finally {
      importingOpml = false;
      input.value = '';
    }
  }

  async function handleRowIntervalSelect(src: SourceItem, val: string) {
    errBanner = null;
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
      errBanner = 'Custom polling rate must be an integer >= 1 minute.';
      return;
    }
    errBanner = null;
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
        <button type="submit" class="btn-primary">+ Create &amp; Backfill</button>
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

      <!-- Global Default Polling Rate Control -->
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
                Rate: {formatPollIntervalShort(s.poll_interval_mins, defaultPollIntervalMins)} · Failures: {s.consecutive_failures}
                {#if s.miniflux_feed_id} · Headless Miniflux #{s.miniflux_feed_id}{/if}
                {#if s.reject_reason} · Tombstone: {s.reject_reason}{/if}
              </div>
            </div>

            <div class="src-actions">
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
    grid-template-columns: 160px 1fr 195px 155px 155px auto;
    gap: 0.55rem;
  }
  @media (max-width: 1020px) {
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
