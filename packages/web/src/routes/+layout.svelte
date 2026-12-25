<script lang="ts">
  import '../app.css';
  import { invalidate } from '$app/navigation';
  import { page } from '$app/state';
  import { createPaintelClient, type OllamaPauseState } from '$lib/api/client.js';
  import { formatPauseUntilLabel } from '$lib/ui-helpers.js';
  import { countAvailableServiceUpdates } from '$lib/update-ui-helpers.js';
  import {
    buildFeedSwitchHref,
    buildFeedViewHref,
    resolveActiveFeedSlug,
    resolveActiveSection,
  } from '$lib/url-state.js';

  let { data, children } = $props();
  const client = createPaintelClient();

  let pauseOverride = $state<OllamaPauseState | null>(null);
  let pauseBusy = $state(false);
  let pauseMenuOpen = $state(false);
  let availableUpdatesCount = $state(0);
  let checkedLayoutUpdates = $state(false);

  function refreshLayoutUpdateBadge() {
    void Promise.allSettled([
      client.getSystemUpdates(false),
      client.getWebUpdates(false),
    ]).then(([bRes, fRes]) => {
      availableUpdatesCount = countAvailableServiceUpdates(
        bRes.status === 'fulfilled' ? bRes.value.backend : null,
        fRes.status === 'fulfilled' ? fRes.value.frontend : null
      );
    });
  }

  $effect(() => {
    if (!checkedLayoutUpdates) {
      checkedLayoutUpdates = true;
      refreshLayoutUpdateBadge();
    }
    if (typeof window === 'undefined') return;
    const onChanged = () => refreshLayoutUpdateBadge();
    window.addEventListener('paintel:updates-changed', onChanged);
    return () => {
      window.removeEventListener('paintel:updates-changed', onChanged);
    };
  });

  // Sync local override whenever layout load data updates
  $effect(() => {
    void data.ollamaPause;
    pauseOverride = null;
  });

  const ollamaPause = $derived<OllamaPauseState>(
    pauseOverride ?? data.ollamaPause ?? { paused: false, pause_until: null }
  );

  const activeSection = $derived(
    resolveActiveSection(page.url.pathname, page.url.searchParams)
  );

  const selectedFeedSlug = $derived(
    resolveActiveFeedSlug({
      routeSlug: page.params.slug ?? null,
      queryFeedSlug: page.url.searchParams.get('feed'),
      feeds: data.feeds,
    })
  );

  const selectedFeed = $derived(
    data.feeds.find((f) => f.slug === selectedFeedSlug) ?? null
  );

  const isFeedSection = $derived(
    activeSection === 'stream' ||
      activeSection === 'calendar' ||
      activeSection === 'map' ||
      activeSection === 'funnel'
  );

  async function applyOllamaPause(paused: boolean, durationMins: number | null = null) {
    pauseBusy = true;
    pauseMenuOpen = false;
    try {
      const next = await client.setOllamaPause({
        paused,
        duration_mins: paused ? durationMins : null,
      });
      pauseOverride = next;
      await invalidate('paintel:health');
    } finally {
      pauseBusy = false;
    }
  }
</script>

{#if ollamaPause.paused}
  <div class="ollama-pause-banner" role="status">
    <div class="pause-banner-copy">
      <strong>⏸️ Ollama Processing Paused</strong>
      <span>
        {formatPauseUntilLabel(ollamaPause.pause_until)} · Models remain loaded in GPU VRAM; queued jobs &amp; RSS webhooks will drain automatically on resume.
      </span>
    </div>
    <button
      type="button"
      class="resume-banner-btn"
      disabled={pauseBusy}
      onclick={() => applyOllamaPause(false)}
    >
      {pauseBusy ? 'Resuming…' : '▶️ Resume Ollama'}
    </button>
  </div>
{/if}

<div class="shell">
  <aside class="sidebar">
    <div class="brand-head">
      <a href="/" class="brand" data-sveltekit-noscroll>
        <div class="brand-logo">◉ paintel</div>
        <div class="brand-sub">Standing-Query World Model</div>
      </a>

      <div class="pause-ctrl-wrap">
        {#if ollamaPause.paused}
          <button
            type="button"
            class="mini-pause-btn paused"
            disabled={pauseBusy}
            title="Resume outgoing Ollama inference calls"
            onclick={() => applyOllamaPause(false)}
          >
            ▶️ Resume Ollama
          </button>
        {:else}
          <button
            type="button"
            class="mini-pause-btn"
            disabled={pauseBusy}
            title="Pause outgoing Ollama calls without unloading VRAM models"
            onclick={() => (pauseMenuOpen = !pauseMenuOpen)}
          >
            ⏸️ Pause Ollama ▾
          </button>
          {#if pauseMenuOpen}
            <div class="pause-popover" role="menu">
              <div class="pause-pop-title">Pause GPU queue (keeps VRAM loaded)</div>
              <button type="button" onclick={() => applyOllamaPause(true, 30)}>⏸️ For 30 minutes</button>
              <button type="button" onclick={() => applyOllamaPause(true, 60)}>⏸️ For 1 hour</button>
              <button type="button" onclick={() => applyOllamaPause(true, 240)}>⏸️ For 4 hours</button>
              <button type="button" onclick={() => applyOllamaPause(true, null)}>⏸️ Until resumed</button>
            </div>
          {/if}
        {/if}
      </div>
    </div>

    <div class="nav-section">
      <div class="sec-head">
        <span>FEEDS</span>
        <a
          href="/feeds/new"
          class={['mini-btn', activeSection === 'new-feed' && 'mini-btn-active']}
          title="Create Feed"
          data-sveltekit-noscroll
        >+ New</a>
      </div>

      {#if data.feeds.length === 0}
        <p class="empty-side">No feeds configured yet.</p>
      {:else}
        {#each data.feeds as f (f.slug)}
          <a
            href={buildFeedSwitchHref(f.slug, page.url)}
            data-sveltekit-noscroll
            class={[
              'nav-item',
              isFeedSection && selectedFeedSlug === f.slug && 'active',
            ]}
          >
            <span class="feed-name">{f.name}</span>
            {#if (f.positive_prototypes_count ?? 0) + (f.negative_prototypes_count ?? 0) > 0}
              <span class="proto-cnt" title="Learned likes and dislikes for this feed">
                +{f.positive_prototypes_count ?? 0}/-{f.negative_prototypes_count ?? 0}
              </span>
            {/if}
          </a>
        {/each}
      {/if}
    </div>

    <div class="nav-section">
      <div class="sec-head"><span>WORKSPACE</span></div>
      <a
        href="/bookmarks"
        data-sveltekit-noscroll
        class={['nav-item', activeSection === 'bookmarks' && 'active']}
      >🔖 Bookmarks</a>
      <a
        href="/tags"
        data-sveltekit-noscroll
        class={['nav-item', activeSection === 'tags' && 'active']}
      >🏷️ Semantic Tags</a>
      <a
        href="/sources"
        data-sveltekit-noscroll
        class={['nav-item', activeSection === 'sources' && 'active']}
      >🌐 Ingestion Sources</a>
      <a
        href="/health"
        data-sveltekit-noscroll
        class={['nav-item', activeSection === 'health' && 'active']}
      >
        <span>🩺 System Health</span>
        {#if availableUpdatesCount > 0}
          <span
            class="upd-badge"
            title={`${availableUpdatesCount} package update${availableUpdatesCount > 1 ? 's' : ''} available`}
          >
            ⬆ {availableUpdatesCount}
          </span>
        {/if}
      </a>
    </div>
  </aside>

  <main class="workspace">
    {#if isFeedSection && selectedFeed}
      <header class="feed-header">
        <div>
          <h1>{selectedFeed.name}</h1>
          <div class="feed-sub">
            {#if selectedFeed.center_name}📍 {selectedFeed.center_name} ({selectedFeed.radius_miles ?? '∞'} mi) · {/if}
            {selectedFeed.allowed_types.join(', ')}
          </div>
        </div>

        <nav class="view-tabs" aria-label="Feed Views">
          <a
            href={buildFeedViewHref(selectedFeed.slug, 'stream', page.url)}
            data-sveltekit-noscroll
            class={['tab-link', activeSection === 'stream' && 'tab-active']}
          >Stream</a>
          <a
            href={buildFeedViewHref(selectedFeed.slug, 'calendar', page.url)}
            data-sveltekit-noscroll
            class={['tab-link', activeSection === 'calendar' && 'tab-active']}
          >Calendar</a>
          <a
            href={buildFeedViewHref(selectedFeed.slug, 'map', page.url)}
            data-sveltekit-noscroll
            class={['tab-link', activeSection === 'map' && 'tab-active']}
          >Hotspots Map</a>
          <a
            href={buildFeedViewHref(selectedFeed.slug, 'funnel', page.url)}
            data-sveltekit-noscroll
            class={['tab-link', activeSection === 'funnel' && 'tab-active']}
          >⚙️ Filters &amp; Edit</a>
        </nav>
      </header>
    {/if}

    {#if data.apiError}
      <div class="api-err">
        <strong>Backend Notice:</strong> {data.apiError}
      </div>
    {/if}

    {@render children()}
  </main>
</div>

<style>
  .ollama-pause-banner {
    position: sticky;
    top: 0;
    z-index: 60;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.55rem 1.2rem;
    background: rgba(251, 191, 36, 0.16);
    border-bottom: 1px solid rgba(251, 191, 36, 0.55);
    backdrop-filter: blur(8px);
    font-size: 0.84rem;
    color: var(--text-primary);
  }
  .pause-banner-copy {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.55rem;
  }
  .pause-banner-copy strong {
    color: var(--amber);
  }
  .resume-banner-btn {
    background: rgba(52, 211, 153, 0.2);
    border: 1px solid var(--emerald);
    color: var(--emerald);
    font-weight: 700;
    font-size: 0.8rem;
    padding: 0.3rem 0.7rem;
  }
  .shell {
    display: grid;
    grid-template-columns: 260px minmax(0, 1fr);
    min-height: 100vh;
  }
  @media (max-width: 860px) {
    .shell {
      grid-template-columns: 1fr;
    }
  }
  .sidebar {
    background: var(--bg-sidebar);
    border-right: 1px solid var(--border);
    padding: 1.1rem 0.85rem;
    display: flex;
    flex-direction: column;
    gap: 1.3rem;
  }
  .brand-head {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }
  .brand,
  .brand:hover {
    text-decoration: none;
    color: inherit;
    display: block;
  }
  .brand-logo {
    font-size: 1.25rem;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: var(--accent);
  }
  .brand-sub {
    font-size: 0.75rem;
    color: var(--text-muted);
  }
  .upd-badge {
    font-size: 0.7rem;
    font-weight: 700;
    color: var(--accent);
    background: rgba(56, 189, 248, 0.18);
    border: 1px solid rgba(56, 189, 248, 0.45);
    padding: 0.08rem 0.42rem;
    border-radius: 999px;
  }
  .pause-ctrl-wrap {
    position: relative;
  }
  .mini-pause-btn {
    width: 100%;
    text-align: left;
    font-size: 0.78rem;
    padding: 0.36rem 0.6rem;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    color: var(--text-secondary);
  }
  .mini-pause-btn.paused {
    border-color: var(--emerald);
    color: var(--emerald);
    background: rgba(52, 211, 153, 0.14);
    font-weight: 600;
  }
  .pause-popover {
    position: absolute;
    top: calc(100% + 5px);
    left: 0;
    right: 0;
    z-index: 50;
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    padding: 0.35rem;
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.55);
  }
  .pause-pop-title {
    font-size: 0.68rem;
    font-weight: 700;
    color: var(--text-muted);
    padding: 0.2rem 0.45rem;
  }
  .pause-popover button {
    text-align: left;
    border: none;
    background: transparent;
    font-size: 0.8rem;
    padding: 0.38rem 0.5rem;
  }
  .pause-popover button:hover {
    background: var(--bg-hover);
  }
  .nav-section {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
  }
  .sec-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 0.7rem;
    font-weight: 700;
    letter-spacing: 0.06em;
    color: var(--text-muted);
    padding: 0 0.4rem 0.25rem;
  }
  .mini-btn {
    padding: 0.15rem 0.48rem;
    font-size: 0.72rem;
    color: var(--accent);
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    text-decoration: none;
  }
  .mini-btn:hover {
    text-decoration: none;
    background: var(--bg-hover);
    border-color: var(--border-strong);
  }
  .mini-btn-active {
    background: var(--accent-soft);
    border-color: var(--accent);
    font-weight: 700;
  }
  .nav-item {
    display: flex;
    justify-content: space-between;
    align-items: center;
    text-align: left;
    background: transparent;
    border: 1px solid transparent;
    padding: 0.5rem 0.65rem;
    border-radius: var(--radius-sm);
    font-size: 0.88rem;
    color: var(--text-primary);
    text-decoration: none;
    transition: background 0.14s ease, border-color 0.14s ease;
  }
  .nav-item:hover {
    text-decoration: none;
    background: var(--bg-hover);
    border-color: var(--border);
  }
  .nav-item.active {
    background: var(--accent-soft);
    border-color: rgba(56, 189, 248, 0.35);
    color: var(--accent);
    font-weight: 600;
  }
  .proto-cnt {
    font-size: 0.7rem;
    color: var(--text-muted);
  }
  .empty-side {
    font-size: 0.8rem;
    color: var(--text-muted);
    padding: 0 0.4rem;
  }
  .workspace {
    padding: 1.35rem 1.6rem;
    max-width: 1180px;
    width: 100%;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }
  .feed-header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
    padding-bottom: 0.85rem;
    border-bottom: 1px solid var(--border);
  }
  .feed-header h1 {
    margin: 0;
    font-size: 1.4rem;
  }
  .feed-sub {
    font-size: 0.82rem;
    color: var(--text-secondary);
  }
  .view-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
  }
  .tab-link {
    display: inline-flex;
    align-items: center;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 0.42rem 0.75rem;
    color: var(--text-primary);
    text-decoration: none;
    font-size: 0.9rem;
    transition: background 0.14s ease, border-color 0.14s ease;
  }
  .tab-link:hover {
    text-decoration: none;
    background: var(--bg-hover);
    border-color: var(--border-strong);
  }
  .tab-link.tab-active {
    background: var(--accent-strong);
    border-color: var(--accent);
    color: #fff;
    font-weight: 600;
  }
  .api-err {
    background: rgba(251, 113, 133, 0.12);
    border: 1px solid rgba(251, 113, 133, 0.4);
    color: var(--rose);
    padding: 0.65rem 0.9rem;
    border-radius: var(--radius-sm);
    font-size: 0.86rem;
  }
</style>
