<script lang="ts">
  import { createPaintelClient, type BookmarkItem } from '$lib/api/client.js';
  import {
    computePriceDropDisplay,
    safeTrim,
    shouldRenderItemSummary,
  } from '$lib/ui-helpers.js';

  interface Props {
    initialBookmarks: BookmarkItem[];
    selectedFolder?: string;
    onSelectFolder: (folder: string) => void;
    onRefresh: () => Promise<void> | void;
  }

  let {
    initialBookmarks,
    selectedFolder = 'ALL',
    onSelectFolder,
    onRefresh,
  }: Props = $props();

  const client = createPaintelClient();

  let editingId = $state<number | null>(null);
  let editFolder = $state('');
  let editNote = $state('');

  const folders = $derived.by(() => {
    const s = new Set<string>(['Saved']);
    for (const b of initialBookmarks) s.add(b.folder);
    return Array.from(s).sort();
  });

  const filtered = $derived(
    selectedFolder === 'ALL'
      ? initialBookmarks
      : initialBookmarks.filter((b) => b.folder === selectedFolder)
  );

  function beginEdit(b: BookmarkItem) {
    editingId = b.item_id;
    editFolder = b.folder;
    editNote = b.note ?? '';
  }

  async function saveEdit(itemId: number) {
    await client.patchBookmark(itemId, {
      folder: safeTrim(editFolder) || 'Saved',
      note: safeTrim(editNote) || null,
    });
    editingId = null;
    await onRefresh();
  }

  async function removeBookmark(itemId: number) {
    await client.deleteBookmark(itemId);
    await onRefresh();
  }
</script>

<section class="bm-wrap">
  <div class="bm-head">
    <h2>🔖 Saved Bookmarks ({filtered.length})</h2>
    <div class="folder-tabs">
      <button
        type="button"
        class={selectedFolder === 'ALL' ? 'btn-primary' : ''}
        onclick={() => onSelectFolder('ALL')}
      >All</button>
      {#each folders as f}
        <button
          type="button"
          class={selectedFolder === f ? 'btn-primary' : ''}
          onclick={() => onSelectFolder(f)}
        >{f}</button>
      {/each}
    </div>
  </div>

  {#if filtered.length === 0}
    <p class="muted">No saved items in this folder yet.</p>
  {:else}
    <div class="bm-list">
      {#each filtered as b (b.item_id)}
        <article class="bm-card">
          <div class="bm-top">
            <div class="bm-badges">
              <span class="pill pill-type">{b.entity_type}</span>
              <span class="pill">📁 {b.folder}</span>
              {#if computePriceDropDisplay(b.price, b.is_free, b.attributes).currentText}
                <span class="pill">
                  {#if computePriceDropDisplay(b.price, b.is_free, b.attributes).previousText}<span class="price-old">{computePriceDropDisplay(b.price, b.is_free, b.attributes).previousText}</span>{/if}
                  <span class="price-new">{computePriceDropDisplay(b.price, b.is_free, b.attributes).currentText}</span>
                </span>
              {/if}
            </div>
            <div class="bm-btns">
              {#if b.entity_type === 'event' && b.starts_at}
                <a class="pill" href={`/api/items/${b.item_id}/calendar.ics`} download>📅 .ics</a>
              {/if}
              <button type="button" onclick={() => beginEdit(b)}>✎ Note / Folder</button>
              <button type="button" class="btn-danger" onclick={() => removeBookmark(b.item_id)}>Remove</button>
            </div>
          </div>

          <h3><a href={b.url} target="_blank" rel="noopener noreferrer">{b.title}</a></h3>

          {#if b.entity_type === 'media' && b.image_url}
            <img
              class="bm-media"
              src={b.image_url}
              alt={b.title}
              referrerpolicy="no-referrer"
              loading="lazy"
            />
          {:else if shouldRenderItemSummary(b.entity_type, b.summary)}
            <p class="bm-sum">{b.summary}</p>
          {/if}

          {#if b.note && editingId !== b.item_id}
            <div class="bm-note">📝 {b.note}</div>
          {/if}

          {#if editingId === b.item_id}
            <div class="edit-box">
              <input type="text" bind:value={editFolder} placeholder="Folder name" />
              <textarea rows="2" bind:value={editNote} placeholder="Personal note…"></textarea>
              <div class="bm-btns">
                <button type="button" class="btn-primary" onclick={() => saveEdit(b.item_id)}>Save</button>
                <button type="button" onclick={() => (editingId = null)}>Cancel</button>
              </div>
            </div>
          {/if}
        </article>
      {/each}
    </div>
  {/if}
</section>

<style>
  .bm-wrap {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }
  .bm-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.6rem;
  }
  .bm-head h2 {
    margin: 0;
  }
  .folder-tabs,
  .bm-badges,
  .bm-btns {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    align-items: center;
  }
  .bm-list {
    display: flex;
    flex-direction: column;
    gap: 0.8rem;
  }
  .bm-card {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 0.95rem 1.05rem;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }
  .bm-top {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .bm-card h3 {
    margin: 0;
    font-size: 1.02rem;
  }
  .bm-sum {
    margin: 0;
    color: var(--text-secondary);
    font-size: 0.9rem;
  }
  .bm-media {
    max-width: 360px;
    max-height: 280px;
    border-radius: var(--radius-sm);
    object-fit: contain;
  }
  .bm-note {
    background: var(--bg-elevated);
    border-left: 3px solid var(--amber);
    padding: 0.45rem 0.65rem;
    border-radius: 4px;
    font-size: 0.86rem;
  }
  .edit-box {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }
  .muted {
    color: var(--text-secondary);
  }
</style>
