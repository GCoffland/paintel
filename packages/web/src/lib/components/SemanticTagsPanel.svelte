<script lang="ts">
  import { createPaintelClient, type TagItem } from '$lib/api/client.js';
  import { safeTrim } from '$lib/ui-helpers.js';

  interface Props {
    tags: TagItem[];
    onTagsChanged: () => Promise<void> | void;
    onToast: (msg: string, showHealthLink: boolean) => void;
    onError: (msg: string) => void;
  }

  let { tags, onTagsChanged, onToast, onError }: Props = $props();
  const client = createPaintelClient();

  let tagName = $state('');
  let tagDef = $state('');

  async function handleAddTag(e: SubmitEvent) {
    e.preventDefault();
    try {
      const created = await client.createTag({
        name: safeTrim(tagName),
        definition: safeTrim(tagDef),
      });
      tagName = '';
      tagDef = '';
      onToast(
        `Created tag #${created.slug} and enqueued retroactive match_items_for_tag backfill.`,
        true
      );
      await onTagsChanged();
    } catch (err) {
      onError((err as Error).message);
    }
  }

  async function handleDeleteTag(slug: string) {
    try {
      await client.deleteTag(slug);
      onToast(
        `Deleted tag #${slug} and cleaned array references across feeds, sources & items.`,
        false
      );
      await onTagsChanged();
    } catch (err) {
      onError((err as Error).message);
    }
  }
</script>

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

<style>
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
  .add-tag-form {
    display: grid;
    grid-template-columns: 220px 1fr auto;
    gap: 0.55rem;
  }
  @media (max-width: 1020px) {
    .add-tag-form {
      grid-template-columns: 1fr;
    }
  }
  .tags-table {
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }
  .tag-row {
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
  .sub {
    font-size: 0.78rem;
    color: var(--text-muted);
  }
</style>
