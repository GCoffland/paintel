<script lang="ts">
  import '../app.css';
  import { page } from '$app/state';
  import {
    buildFeedSwitchHref,
    buildFeedViewHref,
    resolveActiveFeedSlug,
    resolveActiveSection,
  } from '$lib/url-state.js';

  let { data, children } = $props();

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
</script>

<div class="shell">
  <aside class="sidebar">
    <a href="/" class="brand" data-sveltekit-noscroll>
      <div class="brand-logo">◉ paintel</div>
      <div class="brand-sub">Standing-Query World Model</div>
    </a>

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
      >🩺 System Health</a>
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
    gap: 1.4rem;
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
