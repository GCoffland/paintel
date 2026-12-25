<script lang="ts">
  import type { FeedItemCard, ReactionInput } from '$lib/api/client.js';
  import {
    computePriceDropDisplay,
    formatEventDateBadge,
    partitionDisplayAttributes,
    shouldRenderItemSummary,
  } from '$lib/ui-helpers.js';

  interface Props {
    item: FeedItemCard;
    onReact: (itemId: number, reaction: ReactionInput) => Promise<void> | void;
    onToggleBookmark: (item: FeedItemCard, folder?: string) => Promise<void> | void;
  }

  let { item, onReact, onToggleBookmark }: Props = $props();

  let expandedAttrs = $state(false);
  let openPopover = $state<'pos' | 'neg' | null>(null);
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let holdTriggered = false;

  const isMedia = $derived(item.entity_type === 'media');
  const showSummary = $derived(shouldRenderItemSummary(item.entity_type, item.summary));
  const attrParts = $derived(partitionDisplayAttributes(item.attributes, 3));
  const priceDisplay = $derived(
    computePriceDropDisplay(item.price, item.is_free, item.attributes)
  );
  const eventBadge = $derived(
    item.entity_type === 'event'
      ? formatEventDateBadge(item.starts_at, item.is_all_day, item.timezone)
      : null
  );
  const probPct = $derived(Math.round(item.probability * 100));
  const isPositiveVote = $derived(
    item.reaction === 'love' || item.reaction === 'like' || item.reaction === 'nudge'
  );
  const isNegativeVote = $derived(
    item.reaction === 'dislike' || item.reaction === 'veto'
  );

  function startHold(kind: 'pos' | 'neg') {
    holdTriggered = false;
    if (holdTimer) clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      holdTriggered = true;
      openPopover = kind;
    }, 340);
  }

  function clearHold() {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
  }

  function handleQuickPosClick() {
    clearHold();
    if (holdTriggered) {
      holdTriggered = false;
      return;
    }
    openPopover = null;
    void onReact(item.id, isPositiveVote ? 'clear' : 'like');
  }

  function handleQuickNegClick() {
    clearHold();
    if (holdTriggered) {
      holdTriggered = false;
      return;
    }
    openPopover = null;
    void onReact(item.id, isNegativeVote ? 'clear' : 'dislike');
  }

  function pickReaction(r: ReactionInput) {
    openPopover = null;
    void onReact(item.id, r);
  }
</script>

<article class={['card', isMedia && 'card-media']}>
  <header class="card-top">
    <div class="badges-left">
      <span class="pill pill-type">{item.entity_type}</span>
      <span
        class={[
          'prob-badge',
          probPct >= 75 && 'prob-high',
          probPct >= 50 && probPct < 75 && 'prob-mid',
        ]}
        title={`z_base=${item.score_breakdown.z_base.toFixed(2)} z_pos=${item.score_breakdown.z_pos.toFixed(2)} z_src=${(item.score_breakdown.z_source ?? 0).toFixed(2)} z_neg=${item.score_breakdown.z_neg.toFixed(2)} z_age=${item.score_breakdown.z_age.toFixed(2)}`}
      >
        {probPct}%
      </span>
      {#if item.sources && item.sources.length > 0}
        <span
          class="pill"
          title={`Discovered via: ${item.sources.map((s) => s.name).join(', ')}`}
        >
          📰 {item.sources[0].name}{#if item.sources.length > 1} +{item.sources.length - 1}{/if}
        </span>
      {/if}
      {#if item.is_verifying}
        <span class="pill verifying-pill" title="LLM custom rule verification pending">
          ⏳ Verifying
        </span>
      {/if}
      {#if eventBadge}
        <span class="pill event-pill">
          📅 {eventBadge}{#if item.rrule} · ↻{/if}
        </span>
      {/if}
      {#if priceDisplay.currentText}
        <span class="pill price-pill">
          {#if priceDisplay.previousText}
            <span class="price-old">{priceDisplay.previousText}</span>
          {/if}
          <span class="price-new">
            {priceDisplay.currentText}{#if priceDisplay.dropPercent} (-{priceDisplay.dropPercent}%){/if}
          </span>
        </span>
      {/if}
    </div>

    {#if item.location_name || item.is_remote}
      <div class="loc-meta">
        {#if item.is_remote}
          <span class="pill">🌐 Remote</span>
        {/if}
        {#if item.location_name}
          <span class="loc-text">
            📍 {item.location_name}{#if item.distance_miles !== null} ({item.distance_miles.toFixed(1)} mi){/if}
          </span>
        {/if}
      </div>
    {/if}
  </header>

  {#if isMedia}
    <!-- Media / Meme Card: strictly image-only, ZERO summary text -->
    <a class="media-title-link" href={item.url} target="_blank" rel="noopener noreferrer">
      {item.title}
    </a>
    {#if item.image_url}
      <a href={item.url} target="_blank" rel="noopener noreferrer" class="media-frame">
        <img
          src={item.image_url}
          alt={item.title}
          referrerpolicy="no-referrer"
          loading="lazy"
        />
      </a>
    {/if}
  {:else}
    <div class={['card-body', Boolean(item.image_url) && 'has-thumb']}>
      <div class="card-copy">
        <h3 class="card-title">
          <a href={item.url} target="_blank" rel="noopener noreferrer">{item.title}</a>
        </h3>
        {#if showSummary}
          <p class="card-summary">{item.summary}</p>
        {/if}
      </div>
      {#if item.image_url}
        <a href={item.url} target="_blank" rel="noopener noreferrer" class="thumb-wrap">
          <img
            src={item.image_url}
            alt=""
            referrerpolicy="no-referrer"
            loading="lazy"
          />
        </a>
      {/if}
    </div>
  {/if}

  {#if item.tags.length > 0 || attrParts.visible.length > 0}
    <div class="pills-row">
      {#each item.tags as tag}
        <span class="pill pill-tag">#{tag}</span>
      {/each}

      {#each attrParts.visible as attr}
        <span class="pill attr-pill">
          <span class="attr-k">{attr.label}:</span> {attr.value}
        </span>
      {/each}

      {#if expandedAttrs}
        {#each attrParts.overflow as attr}
          <span class="pill attr-pill">
            <span class="attr-k">{attr.label}:</span> {attr.value}
          </span>
        {/each}
      {/if}

      {#if attrParts.overflow.length > 0}
        <button
          type="button"
          class="pill more-attrs-btn"
          onclick={() => (expandedAttrs = !expandedAttrs)}
        >
          {#if expandedAttrs}
            Show less ▴
          {:else}
            +{attrParts.overflow.length} more ▾
          {/if}
        </button>
      {/if}
    </div>
  {/if}

  <footer class="card-actions">
    <div class="react-group">
      <div class="popover-anchor">
        <button
          type="button"
          class={['react-btn', isPositiveVote && 'active-pos']}
          title="Click to Like · Hold or right-click for Love / Like / Kinda into it"
          onpointerdown={() => startHold('pos')}
          onpointerup={clearHold}
          onpointerleave={clearHold}
          onclick={handleQuickPosClick}
          oncontextmenu={(e) => {
            e.preventDefault();
            clearHold();
            openPopover = openPopover === 'pos' ? null : 'pos';
          }}
        >
          {#if item.reaction === 'love'}❤️ Love{:else if item.reaction === 'nudge'}✨ Kinda{:else}👍 {item.reaction === 'like' ? 'Liked' : 'Like'}{/if}
        </button>
        <button
          type="button"
          class="chevron-btn"
          aria-label="Positive reaction options"
          onclick={() => (openPopover = openPopover === 'pos' ? null : 'pos')}
        >▾</button>

        {#if openPopover === 'pos'}
          <div class="reaction-popover" role="menu">
            <button type="button" onclick={() => pickReaction('love')}>❤️ Love (+2.0)</button>
            <button type="button" onclick={() => pickReaction('like')}>👍 Like (+1.0)</button>
            <button type="button" onclick={() => pickReaction('nudge')}>✨ Kinda into it (+0.5)</button>
            {#if item.reaction}
              <button type="button" class="clear-opt" onclick={() => pickReaction('clear')}>↩ Clear vote</button>
            {/if}
          </div>
        {/if}
      </div>

      <div class="popover-anchor">
        <button
          type="button"
          class={['react-btn', isNegativeVote && 'active-neg']}
          title="Click to Dislike (-1.0) · Hold or right-click for Less like this / Veto vibe"
          onpointerdown={() => startHold('neg')}
          onpointerup={clearHold}
          onpointerleave={clearHold}
          onclick={handleQuickNegClick}
          oncontextmenu={(e) => {
            e.preventDefault();
            clearHold();
            openPopover = openPopover === 'neg' ? null : 'neg';
          }}
        >
          {#if item.reaction === 'veto'}🚫 Vetoed{:else if item.reaction === 'dislike'}👎 Disliked{:else}👎{/if}
        </button>
        <button
          type="button"
          class="chevron-btn"
          aria-label="Negative reaction options"
          onclick={() => (openPopover = openPopover === 'neg' ? null : 'neg')}
        >▾</button>

        {#if openPopover === 'neg'}
          <div class="reaction-popover" role="menu">
            <button type="button" onclick={() => pickReaction('dislike')}>👎 Less like this (-1.0)</button>
            <button type="button" class="veto-opt" onclick={() => pickReaction('veto')}>🚫 Veto vibe (-4.0)</button>
            {#if item.reaction}
              <button type="button" class="clear-opt" onclick={() => pickReaction('clear')}>↩ Clear vote</button>
            {/if}
          </div>
        {/if}
      </div>

      <button
        type="button"
        class={['dismiss-btn', item.is_dismissed && 'dismissed']}
        title="Mark seen & dismiss from Unseen (0 taste impact)"
        onclick={() => onReact(item.id, 'dismiss')}
      >
        ✓ Dismiss
      </button>
    </div>

    <div class="right-actions">
      {#if item.entity_type === 'event' && item.starts_at}
        <a
          class="ics-link"
          href={`/api/items/${item.id}/calendar.ics`}
          download={`paintel-event-${item.id}.ics`}
          title="Download RFC 5545 .ics calendar entry"
        >
          📅 .ics
        </a>
      {/if}
      <button
        type="button"
        class={['bookmark-btn', item.is_bookmarked && 'bookmarked']}
        onclick={() => onToggleBookmark(item)}
      >
        🔖 {item.is_bookmarked ? item.bookmark_folder || 'Saved' : 'Bookmark'}
      </button>
    </div>
  </footer>
</article>

<style>
  .card {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 0.95rem 1.05rem;
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
  }
  .card:hover {
    border-color: var(--border-strong);
  }
  .card-top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .badges-left {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
  }
  .prob-badge {
    font-size: 0.74rem;
    font-weight: 700;
    padding: 0.16rem 0.5rem;
    border-radius: 999px;
    background: rgba(148, 163, 184, 0.15);
    color: var(--text-secondary);
  }
  .prob-badge.prob-high {
    background: rgba(52, 211, 153, 0.16);
    color: var(--emerald);
    border: 1px solid rgba(52, 211, 153, 0.35);
  }
  .prob-badge.prob-mid {
    background: rgba(56, 189, 248, 0.15);
    color: var(--accent);
    border: 1px solid rgba(56, 189, 248, 0.3);
  }
  .event-pill {
    color: var(--amber);
    border-color: rgba(251, 191, 36, 0.3);
    background: rgba(251, 191, 36, 0.1);
  }
  .verifying-pill {
    color: var(--amber);
  }
  .loc-meta {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.78rem;
    color: var(--text-secondary);
  }
  .card-body {
    display: flex;
    gap: 0.9rem;
    justify-content: space-between;
  }
  .card-copy {
    flex: 1;
    min-width: 0;
  }
  .card-title {
    margin: 0;
    font-size: 1.04rem;
    line-height: 1.35;
  }
  .card-title a {
    color: var(--text-primary);
  }
  .card-title a:hover {
    color: var(--accent);
  }
  .card-summary {
    margin: 0.42rem 0 0;
    font-size: 0.9rem;
    line-height: 1.48;
    color: var(--text-secondary);
  }
  .thumb-wrap {
    flex-shrink: 0;
    width: 112px;
    height: 84px;
    border-radius: var(--radius-sm);
    overflow: hidden;
    border: 1px solid var(--border);
  }
  .thumb-wrap img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .media-title-link {
    font-weight: 600;
    font-size: 0.98rem;
    color: var(--text-primary);
  }
  .media-frame {
    display: block;
    border-radius: var(--radius-sm);
    overflow: hidden;
    border: 1px solid var(--border);
    background: #05070a;
    max-height: 540px;
  }
  .media-frame img {
    display: block;
    max-width: 100%;
    max-height: 540px;
    margin: 0 auto;
    object-fit: contain;
  }
  .pills-row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.36rem;
    align-items: center;
  }
  .attr-k {
    color: var(--text-muted);
  }
  .more-attrs-btn {
    cursor: pointer;
    color: var(--accent);
    border-color: rgba(56, 189, 248, 0.3);
  }
  .card-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding-top: 0.35rem;
    border-top: 1px solid rgba(37, 48, 66, 0.6);
  }
  .react-group,
  .right-actions {
    display: flex;
    align-items: center;
    gap: 0.45rem;
  }
  .popover-anchor {
    position: relative;
    display: inline-flex;
  }
  .react-btn {
    border-top-right-radius: 0;
    border-bottom-right-radius: 0;
    font-size: 0.82rem;
    padding: 0.32rem 0.62rem;
  }
  .react-btn.active-pos {
    background: rgba(52, 211, 153, 0.18);
    border-color: var(--emerald);
    color: var(--emerald);
  }
  .react-btn.active-neg {
    background: rgba(251, 113, 133, 0.16);
    border-color: var(--rose);
    color: var(--rose);
  }
  .dismiss-btn {
    font-size: 0.82rem;
    padding: 0.32rem 0.65rem;
    color: var(--text-secondary);
  }
  .dismiss-btn:hover {
    color: var(--text-primary);
    border-color: var(--border-strong);
  }
  .chevron-btn {
    border-top-left-radius: 0;
    border-bottom-left-radius: 0;
    border-left: none;
    padding: 0.32rem 0.38rem;
    font-size: 0.72rem;
    color: var(--text-muted);
  }
  .reaction-popover {
    position: absolute;
    bottom: calc(100% + 6px);
    left: 0;
    z-index: 30;
    min-width: 185px;
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-md);
    padding: 0.3rem;
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    box-shadow: 0 10px 26px rgba(0, 0, 0, 0.55);
  }
  .reaction-popover button {
    text-align: left;
    border: none;
    background: transparent;
    font-size: 0.82rem;
    padding: 0.42rem 0.55rem;
  }
  .reaction-popover button:hover {
    background: var(--bg-hover);
  }
  .reaction-popover .veto-opt {
    color: var(--rose);
  }
  .bookmark-btn {
    font-size: 0.82rem;
    padding: 0.32rem 0.65rem;
  }
  .bookmark-btn.bookmarked {
    background: rgba(251, 191, 36, 0.16);
    border-color: rgba(251, 191, 36, 0.45);
    color: var(--amber);
  }
  .ics-link {
    font-size: 0.8rem;
    padding: 0.3rem 0.55rem;
    border-radius: var(--radius-sm);
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    color: var(--text-secondary);
  }
  .ics-link:hover {
    text-decoration: none;
    border-color: var(--accent);
    color: var(--accent);
  }
</style>
