<script lang="ts">
  import { goto, invalidate } from '$app/navigation';
  import {
    createPaintelClient,
    type Feed,
    type FeedItemCard,
    type ReactionInput,
  } from '$lib/api/client.js';
  import FunnelAndFeedBuilder from '$lib/components/FunnelAndFeedBuilder.svelte';
  import ItemCard from '$lib/components/ItemCard.svelte';
  import { resolveActiveFeedSlug } from '$lib/url-state.js';

  let { data } = $props();
  const client = createPaintelClient();

  const selectedFeed = $derived(
    data.feeds.find((f) => f.slug === data.feedSlug) ?? null
  );

  interface LocalStreamOverride {
    key: string;
    items: FeedItemCard[];
    asOfTs?: string;
    refreshSeed?: number;
    hasMore: boolean;
  }

  let localStream = $state<LocalStreamOverride | null>(null);
  let streamLoading = $state(false);
  let actionError = $state<string | null>(null);

  const activeStreamKey = $derived(
    `${data.feedSlug}:${data.initialStream?.as_of_ts ?? 'empty'}:${data.initialStream?.refresh_seed ?? 0}`
  );

  const items = $derived<FeedItemCard[]>(
    localStream && localStream.key === activeStreamKey
      ? localStream.items
      : (data.initialStream?.items ?? [])
  );
  const asOfTs = $derived(
    localStream && localStream.key === activeStreamKey
      ? localStream.asOfTs
      : data.initialStream?.as_of_ts
  );
  const refreshSeed = $derived(
    localStream && localStream.key === activeStreamKey
      ? localStream.refreshSeed
      : data.initialStream?.refresh_seed
  );
  const hasMore = $derived(
    localStream && localStream.key === activeStreamKey
      ? localStream.hasMore
      : (data.initialStream?.has_more ?? false)
  );

  function commitStreamItems(
    nextItems: FeedItemCard[],
    meta?: { asOfTs?: string; refreshSeed?: number; hasMore?: boolean }
  ) {
    localStream = {
      key: activeStreamKey,
      items: nextItems,
      asOfTs: meta?.asOfTs ?? asOfTs,
      refreshSeed: meta?.refreshSeed ?? refreshSeed,
      hasMore: meta?.hasMore ?? hasMore,
    };
  }

  async function loadStream(resetCursor: boolean) {
    streamLoading = true;
    actionError = null;
    try {
      const res = await client.getFeedItems(data.feedSlug, {
        limit: 25,
        offset: resetCursor ? 0 : items.length,
        as_of_ts: resetCursor ? undefined : asOfTs,
        refresh_seed: resetCursor ? undefined : refreshSeed,
      });
      commitStreamItems(resetCursor ? res.items : [...items, ...res.items], {
        asOfTs: res.as_of_ts,
        refreshSeed: res.refresh_seed,
        hasMore: res.has_more,
      });
    } catch (err) {
      actionError = (err as Error).message;
    } finally {
      streamLoading = false;
    }
  }

  async function handleReact(itemId: number, reaction: ReactionInput) {
    const res = await client.reactToItem(data.feedSlug, itemId, reaction);
    if (res.is_dismissed || res.reaction === 'dislike' || res.reaction === 'veto') {
      commitStreamItems(items.filter((it) => it.id !== itemId));
    } else {
      commitStreamItems(
        items.map((it) =>
          it.id === itemId
            ? { ...it, reaction: res.reaction, is_dismissed: res.is_dismissed }
            : it
        )
      );
    }
    void invalidate('paintel:feeds');
  }

  async function handleToggleBookmark(item: FeedItemCard) {
    if (item.is_bookmarked) {
      await client.deleteBookmark(item.id);
      commitStreamItems(
        items.map((it) =>
          it.id === item.id ? { ...it, is_bookmarked: false, bookmark_folder: null } : it
        )
      );
    } else {
      const saved = await client.saveBookmark(item.id, 'Saved');
      commitStreamItems(
        items.map((it) =>
          it.id === item.id
            ? { ...it, is_bookmarked: true, bookmark_folder: saved.folder }
            : it
        )
      );
    }
  }

  async function handleFeedSaved(saved: Feed) {
    await invalidate('paintel:feeds');
    await invalidate(`paintel:feed:${saved.slug}`);
    await goto(`/feeds/${encodeURIComponent(saved.slug)}`, {
      replaceState: false,
      noScroll: true,
    });
  }

  async function handleFeedDeleted(deletedSlug: string) {
    const remaining = data.feeds.filter((f) => f.slug !== deletedSlug);
    await invalidate('paintel:feeds');
    const nextSlug = resolveActiveFeedSlug({ feeds: remaining });
    if (nextSlug) {
      await goto(`/feeds/${encodeURIComponent(nextSlug)}`, {
        replaceState: false,
        noScroll: true,
      });
    } else {
      await goto('/feeds/new', { replaceState: false, noScroll: true });
    }
  }
</script>

<svelte:head>
  <title>
    {selectedFeed
      ? `${selectedFeed.name}${data.isFunnel ? ' · Funnel & Rules' : ''} · paintel`
      : 'Feed · paintel'}
  </title>
</svelte:head>

{#if actionError || data.loadError}
  <div class="err-banner">{actionError ?? data.loadError}</div>
{/if}

{#if !selectedFeed}
  <div class="empty-hero">
    <h2>Feed "{data.feedSlug}" not found</h2>
    <p>This feed may have been renamed or deleted.</p>
    <a href="/feeds/new" class="cta-link">+ Create Feed</a>
  </div>
{:else if data.isFunnel}
  <FunnelAndFeedBuilder
    feed={selectedFeed}
    tags={data.tags}
    initialFunnel={data.initialFunnel}
    onSaved={handleFeedSaved}
    onDeleted={handleFeedDeleted}
  />
{:else}
  <div class="stream-toolbar">
    <span class="sub">
      Ranked to your taste · Click, hold, or right-click 👍 / 👎 to teach this feed what you like
    </span>
    <button type="button" onclick={() => loadStream(true)} disabled={streamLoading}>
      ↻ Shuffle / Refresh
    </button>
  </div>

  {#if items.length === 0 && !streamLoading}
    <div class="empty-hero">
      <h3>No matching posts right now</h3>
      <p>Check your active filters to see if a strict tag, word, distance, or price filter hid recent posts.</p>
      <a
        href={`/feeds/${encodeURIComponent(selectedFeed.slug)}?view=funnel`}
        class="cta-secondary"
        data-sveltekit-noscroll
      >
        ⚙️ Edit Feed &amp; Check Filters
      </a>
    </div>
  {:else}
    <div class="cards-stack">
      {#each items as item (item.id)}
        <ItemCard
          {item}
          onReact={handleReact}
          onToggleBookmark={handleToggleBookmark}
        />
      {/each}
    </div>

    {#if hasMore}
      <div class="load-more-row">
        <button
          type="button"
          class="btn-primary"
          disabled={streamLoading}
          onclick={() => loadStream(false)}
        >
          {streamLoading ? 'Loading…' : 'Load More'}
        </button>
      </div>
    {/if}
  {/if}
{/if}

<style>
  .stream-toolbar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
  }
  .sub {
    font-size: 0.82rem;
    color: var(--text-secondary);
  }
  .cards-stack {
    display: flex;
    flex-direction: column;
    gap: 0.8rem;
  }
  .load-more-row {
    display: flex;
    justify-content: center;
    padding: 0.8rem 0;
  }
  .empty-hero {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: 2.2rem;
    text-align: center;
  }
  .empty-hero p {
    color: var(--text-secondary);
    margin-bottom: 1.1rem;
  }
  .cta-link,
  .cta-secondary {
    display: inline-block;
    padding: 0.45rem 0.85rem;
    border-radius: var(--radius-sm);
    text-decoration: none;
    font-weight: 600;
  }
  .cta-link {
    background: var(--accent-strong);
    border: 1px solid var(--accent);
    color: #fff;
  }
  .cta-secondary {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    color: var(--text-primary);
  }
  .cta-link:hover,
  .cta-secondary:hover {
    text-decoration: none;
  }
  .err-banner {
    background: rgba(251, 113, 133, 0.12);
    border: 1px solid rgba(251, 113, 133, 0.4);
    color: var(--rose);
    padding: 0.65rem 0.9rem;
    border-radius: var(--radius-sm);
    font-size: 0.86rem;
  }
</style>
