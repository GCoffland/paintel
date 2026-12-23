<script lang="ts">
  import type { TagItem } from '$lib/api/client.js';
  import { filterAvailableTags } from '$lib/ui-helpers.js';
  import InfoTooltip from './InfoTooltip.svelte';

  interface Props {
    label: string;
    tags: TagItem[];
    selected: string[];
    variant?: 'primary' | 'danger';
    placeholder?: string;
    optional?: boolean;
    helpText?: string;
    helpExample?: string;
    helpWarning?: string;
    onChange: (nextSelected: string[]) => void;
  }

  let {
    label,
    tags,
    selected,
    variant = 'primary',
    placeholder = 'Search tags by #slug or name…',
    optional = true,
    helpText,
    helpExample,
    helpWarning,
    onChange,
  }: Props = $props();

  let query = $state('');
  let isOpen = $state(false);
  let activeIndex = $state(0);
  let rootEl = $state<HTMLDivElement | null>(null);
  let inputEl = $state<HTMLInputElement | null>(null);
  const listboxId = `tag-listbox-${Math.random().toString(36).slice(2, 9)}`;

  const filteredTags = $derived(filterAvailableTags(tags, selected, query));
  const tagBySlug = $derived(new Map(tags.map((t) => [t.slug, t])));

  function tagTooltip(slug: string): string {
    const meta = tagBySlug.get(slug);
    return meta ? `${meta.name}: ${meta.definition}` : `#${slug}`;
  }

  $effect(() => {
    if (activeIndex >= filteredTags.length) {
      activeIndex = Math.max(0, filteredTags.length - 1);
    }
  });

  $effect(() => {
    function handlePointerDown(event: PointerEvent) {
      if (rootEl && event.target instanceof Node && !rootEl.contains(event.target)) {
        isOpen = false;
      }
    }
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  });

  function selectTag(slug: string) {
    if (!selected.includes(slug)) {
      onChange([...selected, slug]);
    }
    query = '';
    isOpen = true;
    activeIndex = 0;
    inputEl?.focus();
  }

  function removeTag(slug: string) {
    onChange(selected.filter((s) => s !== slug));
  }

  function handleInputKeyDown(event: KeyboardEvent) {
    if (event.key === 'Enter') {
      // CRITICAL FORM GUARD: never let Enter inside the tag combobox submit the outer <form>
      event.preventDefault();
      if (!isOpen) {
        isOpen = true;
        activeIndex = 0;
        return;
      }
      const picked = filteredTags[activeIndex];
      if (picked) {
        selectTag(picked.slug);
      }
      return;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!isOpen) {
        isOpen = true;
        activeIndex = 0;
      } else if (filteredTags.length > 0) {
        activeIndex = (activeIndex + 1) % filteredTags.length;
      }
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) {
        isOpen = true;
        activeIndex = Math.max(0, filteredTags.length - 1);
      } else if (filteredTags.length > 0) {
        activeIndex = (activeIndex - 1 + filteredTags.length) % filteredTags.length;
      }
      return;
    }

    if (event.key === 'Escape') {
      if (isOpen) {
        event.preventDefault();
        event.stopPropagation();
        isOpen = false;
      }
      return;
    }

    if (event.key === 'Backspace' && query === '' && selected.length > 0) {
      event.preventDefault();
      removeTag(selected[selected.length - 1]);
    }
  }
</script>

<div class="tag-select-root" bind:this={rootEl}>
  <div class="tag-lbl-row">
    <div class="tag-lbl-left">
      <span class="tag-lbl">{label}</span>
      {#if optional}
        <span class="opt-tag">(Optional)</span>
      {/if}
      {#if helpText}
        <InfoTooltip
          text={helpText}
          example={helpExample}
          warning={helpWarning}
          label={`About ${label}`}
        />
      {/if}
    </div>
    {#if selected.length > 0}
      <button
        type="button"
        class="clear-link"
        onclick={() => onChange([])}
      >
        Clear ({selected.length})
      </button>
    {/if}
  </div>

  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class={['combo-box', isOpen && 'combo-open', variant === 'danger' && 'combo-danger']}
    onclick={() => {
      isOpen = true;
      inputEl?.focus();
    }}
  >
    {#each selected as slug (slug)}
      <span
        class={['tag-chip', variant === 'danger' ? 'chip-danger' : 'chip-primary']}
        title={tagTooltip(slug)}
      >
        <span>#{slug}</span>
        <button
          type="button"
          class="chip-remove"
          aria-label={`Remove #${slug}`}
          onclick={(e) => {
            e.stopPropagation();
            removeTag(slug);
          }}
        >
          ×
        </button>
      </span>
    {/each}

    <input
      bind:this={inputEl}
      type="text"
      class="combo-input"
      bind:value={query}
      {placeholder}
      autocomplete="off"
      role="combobox"
      aria-label={label}
      aria-controls={listboxId}
      aria-expanded={isOpen}
      aria-autocomplete="list"
      onfocus={() => {
        isOpen = true;
      }}
      oninput={() => {
        isOpen = true;
        activeIndex = 0;
      }}
      onkeydown={handleInputKeyDown}
    />
  </div>

  {#if isOpen}
    <div id={listboxId} class="dropdown-menu" role="listbox" aria-label={`${label} options`}>
      {#if filteredTags.length === 0}
        <div class="dropdown-empty">
          {tags.length === selected.length
            ? 'All available tags selected.'
            : `No matching unselected tags for "${query}".`}
        </div>
      {:else}
        {#each filteredTags as tg, idx (tg.slug)}
          <button
            type="button"
            role="option"
            aria-selected={idx === activeIndex}
            class={[
              'dropdown-opt',
              idx === activeIndex && 'opt-active',
              variant === 'danger' && idx === activeIndex && 'opt-active-danger',
            ]}
            onmouseenter={() => (activeIndex = idx)}
            onmousedown={(e) => e.preventDefault()}
            onclick={() => selectTag(tg.slug)}
          >
            <div class="opt-top">
              <span class={['opt-slug', variant === 'danger' && 'opt-slug-danger']}>#{tg.slug}</span>
              <span class="opt-name">{tg.name}</span>
              {#if tg.item_count !== undefined}
                <span class="opt-count">{tg.item_count}</span>
              {/if}
            </div>
            {#if tg.definition}
              <div class="opt-def">{tg.definition}</div>
            {/if}
          </button>
        {/each}
      {/if}
    </div>
  {/if}
</div>

<style>
  .tag-select-root {
    position: relative;
    display: flex;
    flex-direction: column;
  }
  .tag-lbl-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 0.32rem;
    gap: 0.4rem;
  }
  .tag-lbl-left {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.36rem;
  }
  .tag-lbl {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-primary);
  }
  .opt-tag {
    font-size: 0.73rem;
    color: var(--text-muted);
    font-weight: 400;
  }
  .clear-link {
    background: transparent;
    border: none;
    color: var(--text-muted);
    font-size: 0.74rem;
    padding: 0.05rem 0.3rem;
  }
  .clear-link:hover:not(:disabled) {
    background: transparent;
    color: var(--text-primary);
    text-decoration: underline;
  }
  .combo-box {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.35rem;
    min-height: 2.35rem;
    padding: 0.3rem 0.5rem;
    background: var(--bg-root);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    cursor: text;
    transition: border-color 0.14s ease, box-shadow 0.14s ease;
  }
  .combo-box.combo-open {
    border-color: var(--accent);
    box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.25);
  }
  .combo-box.combo-danger.combo-open {
    border-color: var(--rose);
    box-shadow: 0 0 0 1px rgba(251, 113, 133, 0.25);
  }
  .tag-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.77rem;
    font-weight: 600;
    padding: 0.16rem 0.35rem 0.16rem 0.52rem;
    border-radius: 999px;
    white-space: nowrap;
  }
  .chip-primary {
    background: rgba(56, 189, 248, 0.18);
    border: 1px solid rgba(56, 189, 248, 0.55);
    color: #bae6fd;
  }
  .chip-danger {
    background: rgba(251, 113, 133, 0.18);
    border: 1px solid rgba(251, 113, 133, 0.6);
    color: #fecdd3;
  }
  .chip-remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    border: none;
    color: inherit;
    font-size: 0.92rem;
    line-height: 1;
    padding: 0 0.2rem;
    border-radius: 999px;
    opacity: 0.8;
  }
  .chip-remove:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.14);
    opacity: 1;
  }
  .combo-input {
    flex: 1 1 140px;
    min-width: 110px;
    width: auto;
    border: none;
    background: transparent;
    padding: 0.18rem 0.2rem;
    font-size: 0.86rem;
  }
  .combo-input:focus {
    outline: none;
    border: none;
  }
  .dropdown-menu {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    right: 0;
    z-index: 40;
    max-height: 240px;
    overflow-y: auto;
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    box-shadow: 0 10px 26px rgba(0, 0, 0, 0.55);
    padding: 0.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }
  .dropdown-empty {
    padding: 0.55rem 0.65rem;
    font-size: 0.82rem;
    color: var(--text-muted);
  }
  .dropdown-opt {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.15rem;
    width: 100%;
    text-align: left;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 4px;
    padding: 0.42rem 0.55rem;
  }
  .dropdown-opt.opt-active {
    background: rgba(56, 189, 248, 0.14);
    border-color: rgba(56, 189, 248, 0.38);
  }
  .dropdown-opt.opt-active-danger {
    background: rgba(251, 113, 133, 0.14);
    border-color: rgba(251, 113, 133, 0.42);
  }
  .opt-top {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    width: 100%;
  }
  .opt-slug {
    font-size: 0.76rem;
    font-weight: 700;
    color: var(--accent);
  }
  .opt-slug-danger {
    color: var(--rose);
  }
  .opt-name {
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text-primary);
  }
  .opt-count {
    margin-left: auto;
    font-size: 0.72rem;
    color: var(--text-muted);
  }
  .opt-def {
    font-size: 0.75rem;
    color: var(--text-secondary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 100%;
  }
</style>
