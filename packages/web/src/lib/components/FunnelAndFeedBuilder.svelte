<script lang="ts">
  import {
    createPaintelClient,
    type Feed,
    type FilterFunnelResponse,
    type TagItem,
  } from '$lib/api/client.js';
  import {
    ALL_FEED_ENTITY_TYPES,
    DEFAULT_CENTER_RADIUS_MILES,
    ENTITY_TYPE_METADATA,
    buildUpsertFeedPayload,
    countActiveAdvancedFilters,
    parseOptionalNumber,
    probabilityToPercent,
    safeTrim,
  } from '$lib/ui-helpers.js';
  import InfoTooltip from './InfoTooltip.svelte';
  import TagMultiSelect from './TagMultiSelect.svelte';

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
  let saving = $state(false);
  let statusMsg = $state<string | null>(null);

  let name = $state('');
  let slug = $state('');
  let allowedTypes = $state<Feed['allowed_types']>([...ALL_FEED_ENTITY_TYPES]);
  let hoveredEntityType = $state<Feed['allowed_types'][number] | null>(null);
  let seedTopicsText = $state('');
  let requireAllTags = $state<string[]>([]);
  let requireAnyTags = $state<string[]>([]);
  let excludeTags = $state<string[]>(['nsfw']);
  let requireAnyKwText = $state('');
  let requireAllKwText = $state('');
  let excludeKwText = $state('');
  let centerName = $state('');
  let centerLat = $state<string | number | null>('');
  let centerLng = $state<string | number | null>('');
  let radiusMiles = $state<string | number | null>('');
  let includeRemote = $state(true);
  let onlyFree = $state(false);
  let maxPrice = $state<string | number | null>('');
  let allowUnpriced = $state(true);
  let maxAgeDays = $state<string | number | null>(21);
  let customRules = $state<Array<{ prompt: string; mode: 'strict' | 'permissive' }>>([]);
  let autoScout = $state(true);
  let pushNotify = $state(false);
  let pushMinMatchPct = $state<string | number | null>(70);
  let advancedOpen = $state(false);

  const activeAdvanced = $derived(
    countActiveAdvancedFilters({
      isCreateMode,
      slug,
      requireAnyTags,
      requireAllTags,
      requireAnyKwText,
      requireAllKwText,
      excludeKwText,
      maxPrice,
      onlyFree,
      allowUnpriced,
      maxAgeDays,
      autoScout,
      pushNotify,
      customRules,
    })
  );

  function syncFormFromFeed(f: Feed | null) {
    if (!f || isCreateMode) {
      name = '';
      slug = '';
      allowedTypes = [...ALL_FEED_ENTITY_TYPES];
      seedTopicsText = '';
      requireAllTags = [];
      requireAnyTags = [];
      excludeTags = ['nsfw'];
      requireAnyKwText = '';
      requireAllKwText = '';
      excludeKwText = '';
      centerName = '';
      centerLat = '';
      centerLng = '';
      radiusMiles = '';
      includeRemote = true;
      onlyFree = false;
      maxPrice = '';
      allowUnpriced = true;
      maxAgeDays = 21;
      customRules = [];
      autoScout = true;
      pushNotify = false;
      pushMinMatchPct = 70;
      advancedOpen = false;
      liveFunnel = null;
      return;
    }

    liveFunnel = null;
    name = f.name;
    slug = f.slug;
    allowedTypes = [...f.allowed_types];
    seedTopicsText = f.seed_topics.join(', ');
    requireAllTags = [...f.require_all_tags];
    requireAnyTags = [...f.require_any_tags];
    excludeTags = [...f.exclude_tags];
    requireAnyKwText = f.require_any_keywords.join(', ');
    requireAllKwText = f.require_all_keywords.join(', ');
    excludeKwText = f.exclude_keywords.join(', ');
    centerName = f.center_name ?? '';
    centerLat = f.center_lat !== null ? f.center_lat : '';
    centerLng = f.center_lng !== null ? f.center_lng : '';
    radiusMiles = f.radius_miles !== null ? f.radius_miles : '';
    includeRemote = f.include_remote;
    onlyFree = f.only_free;
    maxPrice = f.max_price !== null ? f.max_price : '';
    allowUnpriced = f.allow_unpriced;
    maxAgeDays = f.max_age_days !== null ? f.max_age_days : '';
    customRules = f.custom_rules.map((r) => ({ prompt: r.prompt, mode: r.mode }));
    autoScout = f.auto_scout;
    pushNotify = f.push_notify;
    pushMinMatchPct = probabilityToPercent(f.push_min_prob);

    const existingAdv = countActiveAdvancedFilters({
      isCreateMode: false,
      slug: f.slug,
      requireAnyTags: f.require_any_tags,
      requireAllTags: f.require_all_tags,
      requireAnyKwText: f.require_any_keywords.join(', '),
      requireAllKwText: f.require_all_keywords.join(', '),
      excludeKwText: f.exclude_keywords.join(', '),
      maxPrice: f.max_price,
      onlyFree: f.only_free,
      allowUnpriced: f.allow_unpriced,
      maxAgeDays: f.max_age_days,
      autoScout: f.auto_scout,
      pushNotify: f.push_notify,
      customRules: f.custom_rules,
    });
    advancedOpen = existingAdv.count > 0;
  }

  async function loadFunnel(targetSlug: string) {
    try {
      liveFunnel = await client.getFeedFunnel(targetSlug);
    } catch {
      liveFunnel = null;
    }
  }

  $effect(() => {
    syncFormFromFeed(feed);
    if (feed && !isCreateMode && !initialFunnel) {
      void loadFunnel(feed.slug);
    }
  });

  function toggleInList<T>(arr: T[], item: T): T[] {
    return arr.includes(item) ? arr.filter((x) => x !== item) : [...arr, item];
  }

  function handleCenterBlur() {
    if (safeTrim(centerName) && parseOptionalNumber(radiusMiles) === null) {
      radiusMiles = DEFAULT_CENTER_RADIUS_MILES;
    }
  }

  async function handleSave(e: SubmitEvent) {
    e.preventDefault();
    if (allowedTypes.length === 0) {
      statusMsg = 'Error: Select at least one post type to include.';
      return;
    }
    saving = true;
    statusMsg = null;
    try {
      const centerChanged =
        isCreateMode ||
        !feed ||
        safeTrim(centerName).toLowerCase() !== safeTrim(feed.center_name).toLowerCase();

      const payload = buildUpsertFeedPayload({
        name,
        slug: isCreateMode ? slug : undefined,
        allowedTypes,
        seedTopicsText,
        requireAllTags,
        requireAnyTags,
        excludeTags,
        requireAnyKwText,
        requireAllKwText,
        excludeKwText,
        centerName,
        centerLat: centerChanged ? null : centerLat,
        centerLng: centerChanged ? null : centerLng,
        radiusMiles,
        includeRemote,
        onlyFree,
        maxPrice,
        allowUnpriced,
        maxAgeDays,
        customRules,
        autoScout,
        pushNotify,
        pushMinMatchPct,
      });

      if (typeof payload.radius_miles === 'number' && parseOptionalNumber(radiusMiles) === null) {
        radiusMiles = payload.radius_miles;
      }

      const saved =
        isCreateMode || !feed
          ? await client.createFeed(payload)
          : await client.updateFeed(feed.slug, payload);
      statusMsg = 'Saved feed.';
      onSaved(saved);
      if (!isCreateMode) {
        await loadFunnel(saved.slug);
      }
    } catch (err) {
      statusMsg = `Error: ${(err as Error).message}`;
    } finally {
      saving = false;
    }
  }

  async function handleDelete() {
    if (!feed || !onDeleted) return;
    saving = true;
    try {
      await client.deleteFeed(feed.slug);
      onDeleted(feed.slug);
    } catch (err) {
      statusMsg = `Delete failed: ${(err as Error).message}`;
    } finally {
      saving = false;
    }
  }

  const funnelStages = $derived.by(() => {
    if (!funnel) return [];
    const s = funnel.stages;
    const base = Math.max(1, s.total_live);
    const raw = [
      { label: '1. Active posts (not dismissed or disliked)', count: s.total_live },
      { label: '2. Selected post types', count: s.after_types },
      { label: '3. Tag filters (included & hidden tags)', count: s.after_tags },
      { label: '4. Exact word filters', count: s.after_keywords },
      { label: '5. Location & distance', count: s.after_geography },
      { label: '6. Price limits', count: s.after_price },
      { label: '7. Schedule & post age', count: s.after_temporal },
      { label: '8. Custom AI rules', count: s.after_custom_rules },
    ];
    return raw.map((st, idx) => {
      const prev = idx === 0 ? st.count : raw[idx - 1].count;
      return {
        ...st,
        pctOfTotal: Math.round((st.count / base) * 100),
        dropped: Math.max(0, prev - st.count),
      };
    });
  });
</script>

<div class="inspector-grid">
  {#if !isCreateMode && feed}
    <section class="panel">
      <div class="panel-head">
        <div>
          <h3>🔍 How Filters Affect "{feed.name}"</h3>
          <p class="panel-sub">Shows how many live posts survive each filter step from top to bottom.</p>
        </div>
        <button type="button" onclick={() => loadFunnel(feed.slug)}>↻ Refresh Counts</button>
      </div>

      {#if funnel}
        <div class="funnel-list">
          {#each funnelStages as st}
            <div class="funnel-row">
              <div class="funnel-meta">
                <span>{st.label}</span>
                <span>
                  <strong>{st.count}</strong>
                  {#if st.dropped > 0}
                    <span class="drop-note">(-{st.dropped} filtered out)</span>
                  {/if}
                </span>
              </div>
              <div class="bar-track">
                <div class="bar-fill" style={`width: ${st.pctOfTotal}%`}></div>
              </div>
            </div>
          {/each}
          {#if funnel.stages.verifying_pending > 0}
            <div class="pending-note">
              ⏳ {funnel.stages.verifying_pending} candidate posts are currently being checked against your Custom AI Rules in the background.
            </div>
          {/if}
        </div>
      {:else}
        <p class="muted">Filter breakdown unavailable.</p>
      {/if}
    </section>
  {/if}

  <section class="panel">
    <div class="form-intro">
      <h3>{isCreateMode ? '➕ Create Feed' : `⚙️ Edit Feed — ${feed?.name ?? ''}`}</h3>
      <p class="panel-sub">
        {isCreateMode
          ? 'Start with a name, pick the kinds of posts you want, and describe topics you enjoy. Most filters are optional.'
          : 'Adjust topics, hidden tags, location radius, or open Advanced Filters & Rules below for strict filters.'}
      </p>
    </div>

    <form class="builder-form" onsubmit={handleSave}>
      <!-- 1. Feed Name (Required) -->
      <div class="field-block">
        <div class="lbl-line">
          <label class="lbl-title" for="feed-name-input">Feed Name</label>
          <span class="req-badge">Required</span>
          <InfoTooltip
            label="About Feed Name"
            text="A short, memorable title shown in your left sidebar and browser tab."
            example="Example: Weekend Local Events, Synth & Studio Deals, Neighborhood News"
          />
        </div>
        <input
          id="feed-name-input"
          type="text"
          bind:value={name}
          required
          placeholder="e.g. Weekend Local Events"
        />
      </div>

      <!-- 2. Post Types to Include (Required) -->
      <div class="field-block">
        <div class="field-lbl-row">
          <div class="lbl-line">
            <span class="lbl-title">Post Types to Include</span>
            <span class="req-badge">Required</span>
            <span class="cnt-note">({allowedTypes.length}/{ALL_FEED_ENTITY_TYPES.length} selected)</span>
            <InfoTooltip
              label="About Post Types to Include"
              text="Choose which kinds of posts can appear in this feed. Hover or focus any chip to see what it covers."
              example="Example: Select only ✓ event and ✓ place for going out, or only ✓ listing for bargain hunting."
            />
          </div>
          <div class="mini-actions">
            <button
              type="button"
              class="mini-btn"
              onclick={() => (allowedTypes = [...ALL_FEED_ENTITY_TYPES])}
            >
              All
            </button>
            <button
              type="button"
              class="mini-btn"
              onclick={() => (allowedTypes = [])}
            >
              Clear
            </button>
          </div>
        </div>

        <div class="check-pills" role="group" aria-label="Post Types to Include">
          {#each ALL_FEED_ENTITY_TYPES as t}
            <button
              type="button"
              aria-pressed={allowedTypes.includes(t)}
              title={`${ENTITY_TYPE_METADATA[t].friendlyName}: ${ENTITY_TYPE_METADATA[t].description}`}
              class={[
                'entity-toggle',
                allowedTypes.includes(t) ? 'entity-selected' : 'entity-unselected',
              ]}
              onmouseenter={() => (hoveredEntityType = t)}
              onmouseleave={() => {
                if (hoveredEntityType === t) hoveredEntityType = null;
              }}
              onfocus={() => (hoveredEntityType = t)}
              onblur={() => {
                if (hoveredEntityType === t) hoveredEntityType = null;
              }}
              onclick={() => (allowedTypes = toggleInList(allowedTypes, t))}
            >
              <span class="entity-check" aria-hidden="true">{allowedTypes.includes(t) ? '✓' : '○'}</span>
              <span>{t}</span>
            </button>
          {/each}
        </div>

        <div class="entity-hint">
          {#if hoveredEntityType}
            <strong>{ENTITY_TYPE_METADATA[hoveredEntityType].friendlyName}:</strong>
            {ENTITY_TYPE_METADATA[hoveredEntityType].description}
          {:else}
            Hover a post type chip to preview what it includes (e.g. <em>listing</em> = items for sale, <em>personal</em> = people meeting people, <em>media</em> = memes &amp; images).
          {/if}
        </div>
      </div>

      <!-- 3. Topics & Vibes You Like (Optional) -->
      <div class="field-block">
        <div class="lbl-line">
          <label class="lbl-title" for="seed-topics-input">Topics &amp; Vibes You Like</label>
          <span class="opt-badge">(Optional)</span>
          <InfoTooltip
            label="About Topics & Vibes You Like"
            text="Describe your interests, hobbies, or vibe in plain words (comma-separated). Posts with similar meaning rank higher automatically—nothing gets hidden if a post uses different wording."
            example="Example: live indie music, makerspaces, board game nights, cozy cafes"
          />
        </div>
        <input
          id="seed-topics-input"
          type="text"
          bind:value={seedTopicsText}
          placeholder="e.g. live indie music, makerspaces, board game nights"
        />
      </div>

      <!-- 4. Tags to Hide (Optional) -->
      {#if tags.length > 0}
        <TagMultiSelect
          label="Tags to Hide"
          {tags}
          selected={excludeTags}
          variant="danger"
          optional={true}
          placeholder="Search tags to hide (#nsfw, #politics…)"
          helpText="Any post carrying one of these category tags is completely hidden from this feed."
          helpExample="Example: Keep #nsfw, #politics, or #women-only here to filter them out automatically."
          onChange={(next) => (excludeTags = next)}
        />
      {/if}

      <!-- 5. Location & Distance (Optional) -->
      <div class="section-card">
        <div class="lbl-line section-card-head">
          <span class="lbl-title">📍 Location &amp; Distance</span>
          <span class="opt-badge">(Optional)</span>
          <InfoTooltip
            label="About Location & Distance"
            text="Focus this feed around a city, neighborhood, or street address. Leave Center City blank if you want posts from anywhere regardless of location."
            example="Example: Edmonds, Washington, USA with a 20 mile radius."
          />
        </div>

        <div class="loc-grid">
          <div class="field-block">
            <div class="lbl-line">
              <label class="lbl-sub" for="center-city-input">Center City / Address</label>
              <span class="opt-badge">(Optional)</span>
              <InfoTooltip
                label="About Center City / Address"
                text="City, ZIP code, or address used as the center point on the map."
                example="Example: Edmonds, WA or Austin, TX"
              />
            </div>
            <input
              id="center-city-input"
              type="text"
              bind:value={centerName}
              onblur={handleCenterBlur}
              placeholder="e.g. Edmonds, WA"
            />
          </div>

          <div class="field-block">
            <div class="lbl-line">
              <label class="lbl-sub" for="radius-miles-input">
                Radius (miles){safeTrim(centerName) && parseOptionalNumber(radiusMiles) === null ? ' · defaults to 20' : ''}
              </label>
              <span class="opt-badge">(Optional)</span>
              <InfoTooltip
                label="About Radius (miles)"
                text="Maximum distance in miles from your Center City for physical events, listings, and places. Automatically defaults to 20 miles when a city is set."
                example="Example: 10 for nearby neighborhoods, or 35 for the wider metro area."
              />
            </div>
            <input
              id="radius-miles-input"
              type="number"
              step="0.5"
              min="0.5"
              bind:value={radiusMiles}
              placeholder="Defaults to 20 mi"
            />
          </div>
        </div>

        <div class="chk-line">
          <label class="inline-chk">
            <input type="checkbox" bind:checked={includeRemote} />
            <span>Include online / remote posts</span>
          </label>
          <InfoTooltip
            label="About Include online / remote posts"
            text="When checked, online discussions, virtual streams, and shippable items still appear alongside local posts. Uncheck to require an in-person location inside your radius."
          />
        </div>
      </div>

      <!-- Collapsible Power-User Section: Advanced Filters & Rules -->
      <div class={['adv-accordion', advancedOpen && 'adv-open']}>
        <button
          type="button"
          class="adv-toggle"
          aria-expanded={advancedOpen}
          onclick={() => (advancedOpen = !advancedOpen)}
        >
          <div class="adv-toggle-left">
            <span class="adv-chevron" aria-hidden="true">{advancedOpen ? '▾' : '▸'}</span>
            <div>
              <div class="adv-title-row">
                <span class="adv-title">Advanced Filters &amp; Rules</span>
                <span class="opt-badge">(Optional)</span>
                {#if activeAdvanced.count > 0}
                  <span class="adv-active-badge">{activeAdvanced.count} active</span>
                {/if}
              </div>
              <div class="adv-subtitle">
                {#if !advancedOpen && activeAdvanced.summaries.length > 0}
                  Active: {activeAdvanced.summaries.join(' · ')}
                {:else}
                  Strict required tags, exact word gates, price &amp; age limits, push alerts, and custom AI rules
                {/if}
              </div>
            </div>
          </div>
          <span class="adv-action-hint">{advancedOpen ? 'Hide' : 'Show'}</span>
        </button>

        {#if advancedOpen}
          <div class="adv-body">
            <!-- A. Custom URL Slug (Create mode) -->
            {#if isCreateMode}
              <div class="field-block">
                <div class="lbl-line">
                  <label class="lbl-title" for="custom-slug-input">Custom URL Slug</label>
                  <span class="opt-badge">(Optional)</span>
                  <InfoTooltip
                    label="About Custom URL Slug"
                    text="Short URL identifier used in /feeds/your-slug (lowercase letters, numbers, and hyphens). Leave blank to generate automatically from Feed Name."
                    example="Example: local-events"
                  />
                </div>
                <input
                  id="custom-slug-input"
                  type="text"
                  bind:value={slug}
                  placeholder="Auto-generated from Feed Name"
                />
              </div>
            {/if}

            <!-- B. Strict Required Tags -->
            {#if tags.length > 0}
              <div class="adv-group">
                <div class="adv-group-title">Required Tag Filters</div>
                <div class="two-col tags-grid">
                  <TagMultiSelect
                    label="Must Include Tags (ANY / OR)"
                    {tags}
                    selected={requireAnyTags}
                    variant="primary"
                    optional={true}
                    placeholder="Post must have at least ONE of these…"
                    helpText="Shows a post only if it carries at least one of the tags selected here."
                    helpExample="Example: Pick #live-music and #comedy-trivia to get concerts OR trivia nights."
                    helpWarning="Strict filter: hides every post without these tags. Leave blank for general feeds."
                    onChange={(next) => (requireAnyTags = next)}
                  />
                  <TagMultiSelect
                    label="Must Include ALL Tags (AND)"
                    {tags}
                    selected={requireAllTags}
                    variant="primary"
                    optional={true}
                    placeholder="Post must have EVERY tag here…"
                    helpText="Requires every single tag selected here to appear on the same post."
                    helpExample="Example: Pick #board-games and #21-plus to see only 21+ board game events."
                    helpWarning="Very strict filter: combining multiple tags here can quickly narrow results to zero."
                    onChange={(next) => (requireAllTags = next)}
                  />
                </div>
              </div>
            {/if}

            <!-- C. Exact Keyword Gates -->
            <div class="adv-group">
              <div class="adv-group-title">Exact Word Filters</div>
              <div class="three-col">
                <div class="field-block">
                  <div class="lbl-line">
                    <label class="lbl-sub" for="kw-any-input">Match ANY Word</label>
                    <span class="opt-badge">(Optional)</span>
                    <InfoTooltip
                      label="About Match ANY Word"
                      text="Only shows posts containing at least one of these comma-separated words or phrases."
                      example="Example: synthesizer, drum machine, eurorack"
                      warning="Strict word gate: hides posts that don't mention these exact words. Prefer 'Topics & Vibes You Like' above for flexible ranking."
                    />
                  </div>
                  <input
                    id="kw-any-input"
                    type="text"
                    bind:value={requireAnyKwText}
                    placeholder="e.g. synthesizer, linux"
                  />
                </div>

                <div class="field-block">
                  <div class="lbl-line">
                    <label class="lbl-sub" for="kw-all-input">Match ALL Words</label>
                    <span class="opt-badge">(Optional)</span>
                    <InfoTooltip
                      label="About Match ALL Words"
                      text="Only shows posts where every listed word or phrase appears together in the same post."
                      example="Example: beginner, workshop"
                      warning="Very strict word gate: if even one word is missing, the post is hidden."
                    />
                  </div>
                  <input
                    id="kw-all-input"
                    type="text"
                    bind:value={requireAllKwText}
                    placeholder="e.g. workshop"
                  />
                </div>

                <div class="field-block">
                  <div class="lbl-line">
                    <label class="lbl-sub" for="kw-block-input">Block Words</label>
                    <span class="opt-badge">(Optional)</span>
                    <InfoTooltip
                      label="About Block Words"
                      text="Immediately hides any post containing any of these comma-separated words or phrases in its title, summary, venue, or body text."
                      example="Example: crypto, webinar, timeshare"
                    />
                  </div>
                  <input
                    id="kw-block-input"
                    type="text"
                    bind:value={excludeKwText}
                    placeholder="e.g. webinar, crypto"
                  />
                </div>
              </div>
            </div>

            <!-- D. Price & Freshness Controls -->
            <div class="adv-group">
              <div class="adv-group-title">Price &amp; Post Freshness</div>
              <div class="two-col">
                <div class="field-block">
                  <div class="lbl-line">
                    <label class="lbl-sub" for="max-price-input">Max Price ($)</label>
                    <span class="opt-badge">(Optional)</span>
                    <InfoTooltip
                      label="About Max Price ($)"
                      text="Hides paid events or marketplace listings priced above this dollar amount. Leave blank for no price limit."
                      example="Example: 50 to hide tickets or items over $50."
                    />
                  </div>
                  <input
                    id="max-price-input"
                    type="number"
                    step="1"
                    min="0"
                    bind:value={maxPrice}
                    placeholder="No price limit"
                  />
                </div>

                <div class="field-block">
                  <div class="lbl-line">
                    <label class="lbl-sub" for="max-age-input">Max Post Age (days)</label>
                    <span class="opt-badge">(Optional)</span>
                    <InfoTooltip
                      label="About Max Post Age (days)"
                      text="Hides older articles, listings, discussions, and unscheduled posts after this many days (upcoming scheduled events still appear until they finish). Clear this box for no age limit."
                      example="Example: 21 (past 3 weeks) or 7 (past week only)."
                    />
                  </div>
                  <input
                    id="max-age-input"
                    type="number"
                    min="1"
                    bind:value={maxAgeDays}
                    placeholder="No age limit"
                  />
                </div>
              </div>

              <div class="toggles-row">
                <div class="chk-line">
                  <label class="inline-chk">
                    <input type="checkbox" bind:checked={onlyFree} />
                    <span>Free items only</span>
                  </label>
                  <InfoTooltip
                    label="About Free items only"
                    text="Only show free events and $0 giveaways, hiding any event or listing with a paid price."
                  />
                </div>

                <div class="chk-line">
                  <label class="inline-chk">
                    <input type="checkbox" bind:checked={allowUnpriced} />
                    <span>Include posts with no price listed</span>
                  </label>
                  <InfoTooltip
                    label="About Include posts with no price listed"
                    text="Many community flyers and casual posts don't list a ticket price. Keep this checked so they aren't hidden when you set a Max Price."
                  />
                </div>
              </div>
            </div>

            <!-- E. Automation & Push Alerts -->
            <div class="adv-group">
              <div class="adv-group-title">Automation &amp; Phone Alerts</div>
              <div class="toggles-row">
                <div class="chk-line">
                  <label class="inline-chk">
                    <input type="checkbox" bind:checked={autoScout} />
                    <span>Auto-discover new websites</span>
                  </label>
                  <InfoTooltip
                    label="About Auto-discover new websites"
                    text="Periodically searches the web (via SearXNG) for new local calendars, RSS feeds, and event pages matching this feed's topics and city."
                  />
                </div>

                <div class="chk-line">
                  <label class="inline-chk">
                    <input type="checkbox" bind:checked={pushNotify} />
                    <span>Phone push alerts (ntfy)</span>
                  </label>
                  <InfoTooltip
                    label="About Phone push alerts (ntfy)"
                    text="Sends an ntfy push notification when a newly discovered post strongly matches this feed, or when a matching marketplace listing drops in price by 5% or more."
                  />
                </div>

                {#if pushNotify}
                  <div class="prob-inline">
                    <label class="lbl-sub" for="min-match-pct-input">Minimum match % for alerts:</label>
                    <input
                      id="min-match-pct-input"
                      type="number"
                      step="5"
                      min="5"
                      max="99"
                      bind:value={pushMinMatchPct}
                    />
                    <span class="pct-unit">%</span>
                    <InfoTooltip
                      label="About Minimum match % for alerts"
                      text="Only send a push notification when paintel estimates at least this % match with your feed's topics and past likes."
                      example="Example: 70% for solid matches, or 85% for only top highlights."
                    />
                  </div>
                {/if}
              </div>
            </div>

            <!-- F. Custom AI Rules -->
            <div class="rules-box">
              <div class="panel-head rules-head">
                <div class="lbl-line">
                  <span class="lbl-title">Custom AI Rules</span>
                  <span class="opt-badge">(Optional)</span>
                  <InfoTooltip
                    label="About Custom AI Rules"
                    text="Write plain-English yes/no requirements checked by the local AI model on each candidate post. Strict mode hides posts until the AI confirms they pass (and hides uncertain ones); Permissive mode shows posts right away and only hides clear mismatches."
                    example="Example: Must be beginner-friendly and hands-on (not a corporate sales pitch)."
                  />
                </div>
                <button
                  type="button"
                  onclick={() => (customRules = [...customRules, { prompt: '', mode: 'strict' }])}
                >
                  + Add Rule
                </button>
              </div>

              {#if customRules.length === 0}
                <p class="rules-empty">No custom AI rules added. Click "+ Add Rule" to filter nuances that simple tags or keywords cannot express.</p>
              {:else}
                {#each customRules as rule, idx}
                  <div class="rule-row">
                    <input
                      type="text"
                      bind:value={rule.prompt}
                      placeholder="e.g. Must welcome beginners and involve hands-on projects"
                    />
                    <select bind:value={rule.mode} aria-label="AI rule strictness">
                      <option value="strict">Strict (must pass)</option>
                      <option value="permissive">Permissive (hide clear fails)</option>
                    </select>
                    <button
                      type="button"
                      class="btn-danger"
                      aria-label="Remove rule"
                      onclick={() => (customRules = customRules.filter((_, i) => i !== idx))}
                    >✕</button>
                  </div>
                {/each}
              {/if}
            </div>
          </div>
        {/if}
      </div>

      {#if statusMsg}
        <div class="status-note">{statusMsg}</div>
      {/if}

      <div class="form-actions">
        <button type="submit" class="btn-primary" disabled={saving}>
          {saving ? 'Saving…' : isCreateMode ? 'Create Feed' : 'Save Changes'}
        </button>
        {#if !isCreateMode && feed && onDeleted}
          <button type="button" class="btn-danger" disabled={saving} onclick={handleDelete}>
            Delete Feed
          </button>
        {/if}
      </div>
    </form>
  </section>
</div>

<style>
  .inspector-grid {
    display: flex;
    flex-direction: column;
    gap: 1.1rem;
  }
  .panel {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 1.2rem;
  }
  .panel h3 {
    margin: 0;
  }
  .form-intro {
    margin-bottom: 1.05rem;
  }
  .panel-sub {
    margin: 0.25rem 0 0;
    font-size: 0.84rem;
    color: var(--text-secondary);
  }
  .panel-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 0.75rem;
    margin-bottom: 0.75rem;
  }
  .funnel-list {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }
  .funnel-meta {
    display: flex;
    justify-content: space-between;
    font-size: 0.85rem;
    margin-bottom: 0.22rem;
  }
  .drop-note {
    color: var(--rose);
    font-size: 0.78rem;
    margin-left: 0.3rem;
  }
  .bar-track {
    height: 10px;
    background: var(--bg-root);
    border-radius: 999px;
    overflow: hidden;
  }
  .bar-fill {
    height: 100%;
    background: linear-gradient(90deg, var(--accent-strong), var(--emerald));
    border-radius: 999px;
  }
  .builder-form {
    display: flex;
    flex-direction: column;
    gap: 1.05rem;
  }
  .field-block {
    display: flex;
    flex-direction: column;
    gap: 0.34rem;
  }
  .lbl-line {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.38rem;
  }
  .lbl-title {
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text-primary);
  }
  .lbl-sub {
    font-size: 0.8rem;
    font-weight: 500;
    color: var(--text-secondary);
  }
  .req-badge {
    font-size: 0.68rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--accent);
    background: rgba(56, 189, 248, 0.14);
    border: 1px solid rgba(56, 189, 248, 0.35);
    padding: 0.06rem 0.4rem;
    border-radius: 999px;
  }
  .opt-badge {
    font-size: 0.73rem;
    color: var(--text-muted);
    font-weight: 400;
  }
  .cnt-note {
    font-size: 0.76rem;
    color: var(--text-secondary);
  }
  .field-lbl-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .mini-actions {
    display: flex;
    gap: 0.35rem;
  }
  .mini-btn {
    font-size: 0.74rem;
    padding: 0.14rem 0.52rem;
    border-radius: 999px;
    background: var(--bg-elevated);
    color: var(--text-secondary);
  }
  .check-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
  }
  .entity-toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    font-size: 0.82rem;
    padding: 0.32rem 0.72rem;
    border-radius: 999px;
    transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease, opacity 0.14s ease;
  }
  .entity-toggle.entity-selected {
    background: rgba(56, 189, 248, 0.24);
    border: 1.5px solid var(--accent);
    color: #f0f9ff;
    font-weight: 700;
    box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.2);
  }
  .entity-toggle.entity-selected:hover:not(:disabled) {
    background: rgba(56, 189, 248, 0.34);
    border-color: #7dd3fc;
  }
  .entity-toggle.entity-unselected {
    background: transparent;
    border: 1px dashed var(--border-strong);
    color: var(--text-muted);
    font-weight: 500;
    opacity: 0.72;
  }
  .entity-toggle.entity-unselected:hover:not(:disabled) {
    background: var(--bg-elevated);
    color: var(--text-secondary);
    opacity: 1;
  }
  .entity-check {
    font-size: 0.8rem;
    line-height: 1;
  }
  .entity-hint {
    font-size: 0.77rem;
    color: var(--text-secondary);
    min-height: 1.15rem;
  }
  .section-card {
    background: rgba(9, 12, 16, 0.45);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 0.85rem 0.95rem;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .section-card-head {
    margin-bottom: 0.05rem;
  }
  .loc-grid,
  .two-col {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 0.75rem;
  }
  .three-col {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: 0.75rem;
  }
  .tags-grid {
    align-items: start;
  }
  .toggles-row {
    display: flex;
    flex-wrap: wrap;
    gap: 1.1rem;
    align-items: center;
  }
  .chk-line {
    display: inline-flex;
    align-items: center;
    gap: 0.38rem;
  }
  .inline-chk {
    display: inline-flex;
    align-items: center;
    gap: 0.42rem;
    font-size: 0.85rem;
    color: var(--text-primary);
    cursor: pointer;
  }
  .inline-chk input {
    width: auto;
    margin: 0;
  }
  .prob-inline {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.38rem;
  }
  .prob-inline input {
    width: 74px;
  }
  .pct-unit {
    font-size: 0.84rem;
    color: var(--text-secondary);
  }
  .adv-accordion {
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: rgba(14, 19, 26, 0.65);
    overflow: visible;
  }
  .adv-accordion.adv-open {
    border-color: var(--border-strong);
  }
  .adv-toggle {
    width: 100%;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
    text-align: left;
    background: transparent;
    border: none;
    border-radius: var(--radius-md);
    padding: 0.85rem 1rem;
  }
  .adv-toggle:hover:not(:disabled) {
    background: rgba(33, 44, 61, 0.5);
  }
  .adv-toggle-left {
    display: flex;
    align-items: flex-start;
    gap: 0.6rem;
  }
  .adv-chevron {
    color: var(--accent);
    font-size: 0.95rem;
    line-height: 1.3;
  }
  .adv-title-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.45rem;
  }
  .adv-title {
    font-size: 0.9rem;
    font-weight: 700;
    color: var(--text-primary);
  }
  .adv-active-badge {
    font-size: 0.71rem;
    font-weight: 700;
    color: #bae6fd;
    background: rgba(2, 132, 199, 0.32);
    border: 1px solid rgba(56, 189, 248, 0.55);
    padding: 0.08rem 0.48rem;
    border-radius: 999px;
  }
  .adv-subtitle {
    font-size: 0.78rem;
    color: var(--text-secondary);
    margin-top: 0.15rem;
  }
  .adv-action-hint {
    font-size: 0.78rem;
    font-weight: 600;
    color: var(--accent);
    flex-shrink: 0;
  }
  .adv-body {
    border-top: 1px solid var(--border);
    padding: 1rem;
    display: flex;
    flex-direction: column;
    gap: 1.1rem;
  }
  .adv-group {
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }
  .adv-group-title {
    font-size: 0.75rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-muted);
  }
  .rules-box {
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: rgba(9, 12, 16, 0.4);
    padding: 0.85rem;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }
  .rules-head {
    align-items: center;
    margin-bottom: 0.2rem;
  }
  .rules-empty {
    margin: 0;
    font-size: 0.8rem;
    color: var(--text-muted);
  }
  .rule-row {
    display: grid;
    grid-template-columns: 1fr 215px auto;
    gap: 0.5rem;
  }
  @media (max-width: 720px) {
    .rule-row {
      grid-template-columns: 1fr;
    }
  }
  .form-actions {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding-top: 0.2rem;
  }
  .status-note,
  .pending-note,
  .muted {
    font-size: 0.85rem;
    color: var(--amber);
  }
</style>
