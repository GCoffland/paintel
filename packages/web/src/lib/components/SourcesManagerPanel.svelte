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
    buildPatchSourcePayload,
    formatMinutesCompact,
    formatPollIntervalShort,
    normalizeSourceUrlInput,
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

  // Inline Edit Source drawer state
  let editingSourceId = $state<number | null>(null);
  let editName = $state('');
  let editImapMailbox = $state('');
  let editRegion = $state('');
  let editAutoTags = $state<string[]>([]);
  let editIntervalSelect = $state<string>('global');
  let editIntervalCustom = $state<string | number | null>(null);
  let editExtractionMode = $state<SourceItem['extraction_mode']>('llm_extract');
  let editDefaultEntityType = $state<SourceItem['default_entity_type']>('article');
  let savingEdit = $state(false);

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

  function openEditDrawer(src: SourceItem) {
    if (editingSourceId === src.id) {
      editingSourceId = null;
      return;
    }
    onError(null);
    editingSourceId = src.id;
    editName = src.name;
    editImapMailbox = src.source_type === 'imap' ? src.url.replace(/^imaps?:\/\//i, '') : src.url;
    editRegion = src.region_hint ?? '';
    editAutoTags = [...(src.auto_tags ?? [])];
    editExtractionMode = src.extraction_mode ?? 'llm_extract';
    editDefaultEntityType = src.default_entity_type ?? 'article';

    if (src.poll_interval_mins === null || src.poll_interval_mins === undefined) {
      editIntervalSelect = 'global';
      editIntervalCustom = defaultPollIntervalMins;
    } else if (POLL_INTERVAL_PRESETS.some((p) => p.mins === src.poll_interval_mins)) {
      editIntervalSelect = String(src.poll_interval_mins);
      editIntervalCustom = src.poll_interval_mins;
    } else {
      editIntervalSelect = 'custom';
      editIntervalCustom = src.poll_interval_mins;
    }
  }

  function cancelEditDrawer() {
    editingSourceId = null;
    onError(null);
  }

  async function handleSaveEditSource(src: SourceItem, e: SubmitEvent) {
    e.preventDefault();
    onError(null);
    let payload;
    try {
      payload = buildPatchSourcePayload({
        sourceType: src.source_type,
        name: editName,
        imapMailbox: src.source_type === 'imap' ? editImapMailbox : undefined,
        autoTags: editAutoTags,
        regionHint: editRegion,
        intervalSelect: editIntervalSelect,
        intervalCustom: editIntervalCustom,
        extractionMode: src.source_type === 'rss' ? editExtractionMode : undefined,
        defaultEntityType: src.source_type === 'rss' ? editDefaultEntityType : undefined,
      });
    } catch (err) {
      onError((err as Error).message);
      return;
    }

    savingEdit = true;
    try {
      const updated = await client.patchSource(src.id, payload);
      editingSourceId = null;
      const geoSuffix =
        updated.region_hint && updated.default_lat !== null && updated.default_lng !== null
          ? ` (geocoded ${updated.region_hint} → ${updated.default_lat.toFixed(3)}, ${updated.default_lng.toFixed(3)})`
          : '';
      onToast(`Updated source "${updated.name}"${geoSuffix}.`, false);
      await onSourcesChanged?.();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      savingEdit = false;
    }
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

    const normalizedUrl = normalizeSourceUrlInput(srcUrl, srcType);
    if (!normalizedUrl) {
      onError(
        srcType === 'imap'
          ? 'Enter a Gmail label or IMAP mailbox path (e.g. paintel-nsfw).'
          : 'Enter a valid source URL.'
      );
      return;
    }

    addingSource = true;
    try {
      const created = await client.createSource({
        name: safeTrim(srcName),
        url: normalizedUrl,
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
      } else if (created.source_type === 'imap') {
        onToast(`Registered IMAP email label "${created.name}" (${created.url}).`, false);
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
        Applies to scrape, iCal &amp; IMAP sources set to "Follow Global Default" (and per-source overrides on RSS).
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
      <input
        type="text"
        bind:value={srcName}
        required
        placeholder={srcType === 'imap' ? 'Label Name (e.g. FetLife Alerts)' : 'Venue / Blog / Feed Name'}
      />
      <input
        type="text"
        bind:value={srcUrl}
        required
        placeholder={srcType === 'imap'
          ? 'Gmail label or IMAP mailbox path (e.g. paintel-nsfw)'
          : 'https://site.org (auto-detects RSS), .ics / webcal://, or feed.xml'}
      />
      <select aria-label="Source ingestion mode" bind:value={srcType}>
        <option value="auto">Auto-Detect (Prefer RSS)</option>
        <option value="rss">RSS / Atom (Miniflux)</option>
        <option value="ical">Calendar (.ics / webcal)</option>
        <option value="scrape">Website Scrape (Firecrawl)</option>
        <option value="imap">Email / IMAP Label</option>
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
        {addingSource ? (srcType === 'imap' ? 'Saving…' : 'Detecting…') : '+ Add Source'}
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
        helpText="Automatically attaches these tags to every post collected from this website, RSS/calendar feed, or IMAP email label."
        helpExample="Example: Attach #nsfw to an IMAP notification label or #live-music to a concert venue."
        onChange={(next) => (srcAutoTags = next)}
      />
    {/if}
  </form>

  <div class="filter-tabs">
    {#each ['all', 'active', 'paused', 'rejected'] as const as st}
      <button
        type="button"
        class={[statusFilter === st && 'btn-primary']}
        onclick={() => onStatusFilterChange?.(st)}
      >
        {st}
      </button>
    {/each}
  </div>

  <div class="src-list">
    {#each visibleSources as s (s.id)}
      <div class={['src-card', editingSourceId === s.id && 'src-card-editing']}>
        <div class="src-row">
          <div class="src-info">
            <div class="src-title-line">
              <span class="pill pill-type">{s.source_type}</span>
              <span class="pill status-{s.status}">{s.status}</span>
              {#if s.source_type === 'rss' && s.extraction_mode === 'fast_rss'}
                <span class="pill">⚡ Fast-Track ({s.default_entity_type})</span>
              {/if}
              {#if s.is_verified_hub}<span class="pill">✓ Verified Hub</span>{/if}
              <strong class="src-name" title={s.name}>{s.name}</strong>
              {#each s.auto_tags ?? [] as at}
                <span class="pill pill-tag">#{at}</span>
              {/each}
            </div>
            {#if s.source_type === 'imap'}
              <span class="src-url src-imap-label" title={s.url}>📬 {s.url}</span>
            {:else}
              <a
                href={s.url}
                target="_blank"
                rel="noopener noreferrer"
                class="src-url"
                title={s.url}
              >
                {s.url}
              </a>
            {/if}
            <div class="sub">
              Rate: {formatPollIntervalShort(s.poll_interval_mins, defaultPollIntervalMins)} · Failures: {s.consecutive_failures}
              {#if s.region_hint}
                · Region: {s.region_hint}{s.default_lat !== null && s.default_lng !== null ? ' ✓' : ''}
              {/if}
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

            {#if s.status !== 'rejected'}
              <select
                class="row-rate-select"
                aria-label={`Polling rate for ${s.name}`}
                value={sourceIntervalSelectValue(s)}
                onchange={(e) =>
                  handleRowIntervalSelect(s, (e.currentTarget as HTMLSelectElement).value)}
              >
                <option value="global">
                  {s.source_type === 'rss'
                    ? 'Miniflux Default'
                    : `Global (${formatMinutesCompact(defaultPollIntervalMins)})`}
                </option>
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

            <button
              type="button"
              class={[editingSourceId === s.id && 'btn-primary']}
              onclick={() => openEditDrawer(s)}
            >
              ✏️ Edit
            </button>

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
              <button
                type="button"
                class="btn-danger"
                onclick={() => setSourceStatus(s, 'rejected')}
              >
                Reject (Tombstone)
              </button>
            {/if}
          </div>
        </div>

        {#if editingSourceId === s.id}
          <form class="edit-drawer" onsubmit={(e) => handleSaveEditSource(s, e)}>
            <div class="edit-grid">
              <label class="edit-field">
                <span class="field-label">Source Name</span>
                <input
                  type="text"
                  bind:value={editName}
                  required
                  maxlength="140"
                  placeholder="Source display name"
                />
              </label>

              {#if s.source_type === 'imap'}
                <label class="edit-field">
                  <span class="field-label">Gmail Label / IMAP Mailbox Path</span>
                  <input
                    type="text"
                    bind:value={editImapMailbox}
                    required
                    placeholder="e.g. paintel-nsfw"
                  />
                </label>
              {/if}

              <label class="edit-field">
                <span class="field-label">
                  Region Hint
                  {#if s.default_lat !== null && s.default_lng !== null}
                    <span class="sub">({s.default_lat.toFixed(3)}, {s.default_lng.toFixed(3)})</span>
                  {/if}
                </span>
                <input
                  type="text"
                  bind:value={editRegion}
                  placeholder="City / Region (re-geocodes fallback coords)"
                />
              </label>

              <label class="edit-field">
                <span class="field-label">Polling Interval</span>
                <div class="edit-interval-inline">
                  <select aria-label="Edit source polling interval" bind:value={editIntervalSelect}>
                    <option value="global">
                      {s.source_type === 'rss'
                        ? 'Miniflux Default (No override)'
                        : `Follow Global (${formatMinutesCompact(defaultPollIntervalMins)})`}
                    </option>
                    {#each POLL_INTERVAL_PRESETS as preset (preset.mins)}
                      <option value={String(preset.mins)}>Every {preset.label}</option>
                    {/each}
                    <option value="custom">Custom (minutes)…</option>
                  </select>
                  {#if editIntervalSelect === 'custom'}
                    <input
                      type="number"
                      min="1"
                      max="10080"
                      class="mins-input"
                      bind:value={editIntervalCustom}
                      placeholder="Mins"
                    />
                  {/if}
                </div>
              </label>

              {#if s.source_type === 'rss'}
                <label class="edit-field">
                  <span class="field-label">RSS Extraction Tier</span>
                  <select bind:value={editExtractionMode}>
                    <option value="llm_extract">Full AI Extraction (Events, Venues &amp; Tags)</option>
                    <option value="fast_rss">Fast-Track Embed-Only</option>
                  </select>
                </label>
                {#if editExtractionMode === 'fast_rss'}
                  <label class="edit-field">
                    <span class="field-label">Default Post Type</span>
                    <select bind:value={editDefaultEntityType}>
                      <option value="article">article</option>
                      <option value="media">media</option>
                      <option value="discussion">discussion</option>
                      <option value="listing">listing</option>
                    </select>
                  </label>
                {/if}
              {/if}
            </div>

            {#if tags.length > 0}
              <TagMultiSelect
                label="Auto-apply Tags"
                {tags}
                selected={editAutoTags}
                variant="primary"
                optional={true}
                placeholder="Search tags to auto-apply (e.g. #nsfw, #live-music)…"
                helpText="Every newly ingested post from this source automatically inherits these tags."
                onChange={(next) => (editAutoTags = next)}
              />
            {/if}

            <div class="edit-actions">
              <button type="submit" class="btn-primary" disabled={savingEdit}>
                {savingEdit ? 'Saving & Geocoding…' : 'Save Changes'}
              </button>
              <button type="button" onclick={cancelEditDrawer} disabled={savingEdit}>
                Cancel
              </button>
            </div>
          </form>
        {/if}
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
  .src-card {
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
    padding: 0.75rem 0.85rem;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }
  .src-card-editing {
    border-color: var(--accent, #6366f1);
  }
  .src-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 0.85rem;
  }
  @media (max-width: 780px) {
    .src-row {
      grid-template-columns: 1fr;
      align-items: flex-start;
    }
  }
  .src-info {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.22rem;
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
  .rss-tier-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
    align-items: center;
  }
  .src-title-line {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    align-items: center;
    min-width: 0;
  }
  .src-name {
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .src-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.42rem;
    align-items: center;
  }
  @media (max-width: 780px) {
    .src-actions {
      justify-content: flex-start;
    }
    .src-name {
      white-space: normal;
      overflow-wrap: anywhere;
    }
  }
  .src-url {
    display: block;
    max-width: 100%;
    font-size: 0.82rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .src-imap-label {
    color: var(--text-muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  .edit-drawer {
    border-top: 1px solid var(--border);
    padding-top: 0.75rem;
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
  }
  .edit-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 0.65rem;
  }
  .edit-field {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 0;
  }
  .field-label {
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--text-muted);
  }
  .edit-interval-inline {
    display: flex;
    gap: 0.4rem;
    align-items: center;
  }
  .edit-interval-inline select {
    flex: 1;
    min-width: 0;
  }
  .edit-actions {
    display: flex;
    gap: 0.5rem;
    align-items: center;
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
