<script lang="ts">
  import { goto, invalidate } from '$app/navigation';
  import {
    createPaintelClient,
    type Feed,
    type FeedFilterCounts,
    type FeedItemCard,
    type ReactionInput,
  } from '$lib/api/client.js';
  import FunnelAndFeedBuilder from '$lib/components/FunnelAndFeedBuilder.svelte';
  import ItemCard from '$lib/components/ItemCard.svelte';
  import {
    isLikedReaction,
    shouldRemoveCardFromFilterOnReaction,
  } from '$lib/ui-helpers.js';
  import {
    buildStreamFilterHref,
    resolveActiveFeedSlug,
    type FeedStreamFilterMode,
  } from '$lib/url-state.js';

  let { data } = $props();
  const client = createPaintelClient();

  const selectedFeed = $derived(
    data.feeds.find((f) => f.slug === data.feedSlug) ?? null
  );

  interface LocalStreamOverride {
    key: string;
    items: FeedItemCard[];
    counts: FeedFilterCounts;
    asOfTs?: string;
    refreshSeed?: number;
    hasMore: boolean;
  }

  interface UndoActionState {
    key: string;
    item: FeedItemCard;
    index: number;
    previousReaction: FeedItemCard['reaction'];
    previousDismissed: boolean;
    label: string;
  }

  let localStream = $state<LocalStreamOverride | null>(null);
  let undoState = $state<UndoActionState | null>(null);
  let undoTimer: ReturnType<typeof setTimeout> | null = null;
  let streamLoading = $state(false);
  let dismissingPage = $state(false);
  let batchToast = $state<string | null>(null);
  let actionError = $state<string | null>(null);

  const activeFilter = $derived<FeedStreamFilterMode>(data.streamFilter ?? 'unseen');

  const activeStreamKey = $derived(
    `${data.feedSlug}:${activeFilter}:${data.initialStream?.as_of_ts ?? 'empty'}:${data.initialStream?.refresh_seed ?? 0}`
  );

  const items = $derived<FeedItemCard[]>(
    localStream && localStream.key === activeStreamKey
      ? localStream.items
      : (data.initialStream?.items ?? [])
  );

  const counts = $derived<FeedFilterCounts>(
    localStream && localStream.key === activeStreamKey
      ? localStream.counts
      : (data.initialStream?.counts ?? { unseen: 0, liked: 0, all: 0 })
  );

  const activeUndo = $derived<UndoActionState | null>(
    undoState && undoState.key === activeStreamKey ? undoState : null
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

  const unvotedVisibleIds = $derived(
    items.filter((it) => it.reaction === null && !it.is_dismissed).map((it) => it.id)
  );

  function commitStreamItems(
    nextItems: FeedItemCard[],
    meta?: {
      counts?: FeedFilterCounts;
      asOfTs?: string;
      refreshSeed?: number;
      hasMore?: boolean;
    }
  ) {
    localStream = {
      key: activeStreamKey,
      items: nextItems,
      counts: meta?.counts ?? counts,
      asOfTs: meta?.asOfTs ?? asOfTs,
      refreshSeed: meta?.refreshSeed ?? refreshSeed,
      hasMore: meta?.hasMore ?? hasMore,
    };
  }

  function computeAdjustedCounts(
    prevCounts: FeedFilterCounts,
    oldReaction: FeedItemCard['reaction'],
    oldDismissed: boolean,
    newReaction: FeedItemCard['reaction'],
    newDismissed: boolean
  ): FeedFilterCounts {
    const wasUnseen = oldReaction === null && !oldDismissed;
    const isNowUnseen = newReaction === null && !newDismissed;
    const wasLiked = isLikedReaction(oldReaction);
    const isNowLiked = isLikedReaction(newReaction);
    const wasInAll = !oldDismissed && oldReaction !== 'dislike' && oldReaction !== 'veto';
    const isNowInAll = !newDismissed && newReaction !== 'dislike' && newReaction !== 'veto';

    return {
      unseen: Math.max(0, prevCounts.unseen + (isNowUnseen ? 1 : 0) - (wasUnseen ? 1 : 0)),
      liked: Math.max(0, prevCounts.liked + (isNowLiked ? 1 : 0) - (wasLiked ? 1 : 0)),
      all: Math.max(0, prevCounts.all + (isNowInAll ? 1 : 0) - (wasInAll ? 1 : 0)),
    };
  }

  function describeReactionVerb(r: ReactionInput): string {
    if (r === 'love') return 'marked ❤️ Loved';
    if (r === 'like') return 'marked 👍 Liked';
    if (r === 'nudge') return 'marked ✨ Kinda into it';
    if (r === 'dislike') return 'marked 👎 Disliked';
    if (r === 'veto') return 'marked 🚫 Vetoed';
    if (r === 'dismiss') return '✓ Dismissed';
    return 'updated';
  }

  function setInlineUndo(next: UndoActionState | null) {
    if (undoTimer) {
      clearTimeout(undoTimer);
      undoTimer = null;
    }
    undoState = next;
    if (next) {
      undoTimer = setTimeout(() => {
        if (undoState?.item.id === next.item.id) {
          undoState = null;
        }
      }, 8_000);
    }
  }

  async function loadStream(resetCursor: boolean) {
    streamLoading = true;
    actionError = null;
    try {
      const res = await client.getFeedItems(data.feedSlug, {
        filter: activeFilter,
        limit: 25,
        offset: resetCursor ? 0 : items.length,
        as_of_ts: resetCursor ? undefined : asOfTs,
        refresh_seed: resetCursor ? undefined : refreshSeed,
      });
      if (resetCursor) setInlineUndo(null);
      commitStreamItems(resetCursor ? res.items : [...items, ...res.items], {
        counts: res.counts,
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
    const idx = items.findIndex((it) => it.id === itemId);
    const existingItem = idx >= 0 ? items[idx] : null;
    const prevReaction = existingItem?.reaction ?? null;
    const prevDismissed = existingItem?.is_dismissed ?? false;

    const res = await client.reactToItem(data.feedSlug, itemId, reaction);
    const nextCounts = computeAdjustedCounts(
      counts,
      prevReaction,
      prevDismissed,
      res.reaction,
      res.is_dismissed
    );

    const shouldRemove = shouldRemoveCardFromFilterOnReaction(
      activeFilter,
      res.reaction,
      res.is_dismissed
    );

    if (shouldRemove && existingItem) {
      commitStreamItems(
        items.filter((it) => it.id !== itemId),
        { counts: nextCounts }
      );
      setInlineUndo({
        key: activeStreamKey,
        item: existingItem,
        index: idx,
        previousReaction: prevReaction,
        previousDismissed: prevDismissed,
        label: describeReactionVerb(reaction),
      });
    } else {
      setInlineUndo(null);
      commitStreamItems(
        items.map((it) =>
          it.id === itemId
            ? { ...it, reaction: res.reaction, is_dismissed: res.is_dismissed }
            : it
        ),
        { counts: nextCounts }
      );
    }
    void invalidate('paintel:feeds');
  }

  async function handleUndoLastReaction() {
    if (!activeUndo) return;
    const snapshot = activeUndo;
    setInlineUndo(null);

    const restoreInput: ReactionInput = snapshot.previousDismissed
      ? 'dismiss'
      : snapshot.previousReaction ?? 'clear';
    const res = await client.reactToItem(data.feedSlug, snapshot.item.id, restoreInput);

    const restoredCard: FeedItemCard = {
      ...snapshot.item,
      reaction: res.reaction,
      is_dismissed: res.is_dismissed,
    };
    const nextList = [...items];
    const insertAt = Math.min(Math.max(0, snapshot.index), nextList.length);
    nextList.splice(insertAt, 0, restoredCard);

    // Refresh authoritative counts cleanly
    const fresh = await client
      .getFeedItems(data.feedSlug, {
        filter: activeFilter,
        limit: 1,
        offset: 0,
      })
      .catch(() => null);

    commitStreamItems(nextList, {
      counts: fresh?.counts ?? counts,
    });
    void invalidate('paintel:feeds');
  }

  async function handleDismissVisiblePage() {
    if (unvotedVisibleIds.length === 0) return;
    dismissingPage = true;
    actionError = null;
    try {
      const res = await client.dismissFeedItemsBatch(data.feedSlug, unvotedVisibleIds);
      setInlineUndo(null);
      batchToast = `Dismissed ${res.dismissed_count} unseen card${res.dismissed_count === 1 ? '' : 's'} (0 taste impact).`;
      await loadStream(true);
    } catch (err) {
      actionError = (err as Error).message;
    } finally {
      dismissingPage = false;
    }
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
    <div class="filter-pills" role="tablist" aria-label="Feed Stream Inbox Filter">
      <a
        href={buildStreamFilterHref(selectedFeed.slug, 'unseen')}
        data-sveltekit-noscroll
        class={['seg-pill', activeFilter === 'unseen' && 'seg-pill-active']}
        aria-current={activeFilter === 'unseen' ? 'page' : undefined}
      >
        ✨ Unseen <span class="seg-cnt">{counts.unseen}</span>
      </a>
      <a
        href={buildStreamFilterHref(selectedFeed.slug, 'liked')}
        data-sveltekit-noscroll
        class={['seg-pill', activeFilter === 'liked' && 'seg-pill-active']}
        aria-current={activeFilter === 'liked' ? 'page' : undefined}
      >
        ❤️ Liked <span class="seg-cnt">{counts.liked}</span>
      </a>
      <a
        href={buildStreamFilterHref(selectedFeed.slug, 'all')}
        data-sveltekit-noscroll
        class={['seg-pill', activeFilter === 'all' && 'seg-pill-active']}
        aria-current={activeFilter === 'all' ? 'page' : undefined}
      >
        📚 All <span class="seg-cnt">{counts.all}</span>
      </a>
    </div>

    <div class="toolbar-right">
      <span class="sub">
        👍 / 👎 teaches taste · ✓ Dismiss clears unseen (0 taste impact)
      </span>
      <button type="button" onclick={() => loadStream(true)} disabled={streamLoading}>
        ↻ Shuffle / Refresh
      </button>
    </div>
  </div>

  {#if activeUndo}
    <div class="undo-inline-bar" role="status">
      <span class="undo-copy">
        <strong>{activeUndo.item.title}</strong> {activeUndo.label}.
      </span>
      <div class="undo-btns">
        <button type="button" class="btn-primary undo-btn" onclick={handleUndoLastReaction}>
          ↩ Undo
        </button>
        <button type="button" class="undo-close" onclick={() => setInlineUndo(null)} aria-label="Dismiss undo notice">
          ×
        </button>
      </div>
    </div>
  {/if}

  {#if batchToast}
    <div class="batch-toast" role="status">
      <span>{batchToast}</span>
      <button type="button" class="undo-close" onclick={() => (batchToast = null)}>×</button>
    </div>
  {/if}

  {#if items.length === 0 && !streamLoading}
    <div class="empty-hero">
      {#if activeFilter === 'unseen' && counts.all > 0}
        <h3>✨ Inbox Zero — you're all caught up!</h3>
        <p>
          All {counts.all} matching post{counts.all === 1 ? ' has' : 's have'} been triaged ({counts.liked} liked).
          Browse your liked items or switch to All to revisit seen posts.
        </p>
        <div class="empty-actions">
          <a
            href={buildStreamFilterHref(selectedFeed.slug, 'liked')}
            class="cta-link"
            data-sveltekit-noscroll
          >
            ❤️ View Liked ({counts.liked})
          </a>
          <a
            href={buildStreamFilterHref(selectedFeed.slug, 'all')}
            class="cta-secondary"
            data-sveltekit-noscroll
          >
            📚 Browse All ({counts.all})
          </a>
        </div>
      {:else if activeFilter === 'liked'}
        <h3>No liked posts in this feed yet</h3>
        <p>Tap 👍 or hold for ❤️ Love on posts in Unseen to save them here and train your taste ranking.</p>
        <a
          href={buildStreamFilterHref(selectedFeed.slug, 'unseen')}
          class="cta-link"
          data-sveltekit-noscroll
        >
          ✨ Back to Unseen ({counts.unseen})
        </a>
      {:else}
        <h3>No matching posts right now</h3>
        <p>Check your active filters to see if a strict tag, word, distance, or price filter hid recent posts.</p>
        <a
          href={`/feeds/${encodeURIComponent(selectedFeed.slug)}?view=funnel`}
          class="cta-secondary"
          data-sveltekit-noscroll
        >
          ⚙️ Edit Feed &amp; Check Filters
        </a>
      {/if}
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

    <div class="bottom-stream-actions">
      {#if activeFilter === 'unseen' && unvotedVisibleIds.length > 0}
        <button
          type="button"
          class="dismiss-page-btn"
          disabled={dismissingPage || streamLoading}
          onclick={handleDismissVisiblePage}
        >
          {dismissingPage
            ? 'Dismissing Page…'
            : `✓ Dismiss Visible Page (${unvotedVisibleIds.length})`}
        </button>
      {/if}

      {#if hasMore}
        <button
          type="button"
          class="btn-primary"
          disabled={streamLoading}
          onclick={() => loadStream(false)}
        >
          {streamLoading ? 'Loading…' : 'Load More'}
        </button>
      {/if}
    </div>
  {/if}
{/if}

<style>
  .stream-toolbar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.7rem;
  }
  .filter-pills {
    display: inline-flex;
    align-items: center;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 0.22rem;
    gap: 0.2rem;
  }
  .seg-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.36rem 0.78rem;
    border-radius: 999px;
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text-secondary);
    text-decoration: none;
    transition: background 0.14s ease, color 0.14s ease;
  }
  .seg-pill:hover {
    text-decoration: none;
    color: var(--text-primary);
    background: var(--bg-hover);
  }
  .seg-pill-active {
    background: var(--accent-strong);
    color: #fff;
  }
  .seg-pill-active:hover {
    background: var(--accent-strong);
    color: #fff;
  }
  .seg-cnt {
    font-size: 0.73rem;
    padding: 0.06rem 0.42rem;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.38);
    color: inherit;
  }
  .toolbar-right {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.6rem;
  }
  .sub {
    font-size: 0.8rem;
    color: var(--text-secondary);
  }
  .undo-inline-bar,
  .batch-toast {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.6rem;
    padding: 0.55rem 0.85rem;
    background: rgba(56, 189, 248, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.38);
    border-radius: var(--radius-sm);
    font-size: 0.85rem;
  }
  .undo-copy {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .undo-btns {
    display: flex;
    align-items: center;
    gap: 0.4rem;
  }
  .undo-btn {
    padding: 0.25rem 0.65rem;
    font-size: 0.8rem;
  }
  .undo-close {
    padding: 0.2rem 0.5rem;
    font-size: 0.85rem;
    background: transparent;
    border-color: transparent;
    color: var(--text-muted);
  }
  .cards-stack {
    display: flex;
    flex-direction: column;
    gap: 0.8rem;
  }
  .bottom-stream-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    align-items: center;
    gap: 0.75rem;
    padding: 0.85rem 0;
  }
  .dismiss-page-btn {
    padding: 0.48rem 1rem;
    font-weight: 600;
    border-color: var(--border-strong);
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
  .empty-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0.6rem;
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
