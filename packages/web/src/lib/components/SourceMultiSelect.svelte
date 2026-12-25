<script lang="ts">
  import type { SourceItem } from '$lib/api/client.js';
  import { filterAvailableSources } from '$lib/ui-helpers.js';
  import InfoTooltip from './InfoTooltip.svelte';

  interface Props {
    label: string;
    sources: SourceItem[];
    selectedIds: number[];
    variant?: 'primary' | 'danger';
    placeholder?: string;
    optional?: boolean;
    helpText?: string;
    helpExample?: string;
    helpWarning?: string;
    onChange: (nextSelected: number[]) => void;
  }

  let {
    label,
    sources,
    selectedIds,
    variant = 'primary',
    placeholder = 'Search sources by name or URL…',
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
  const listboxId = `src-listbox-${Math.random().toString(36).slice(2, 9)}`;

  const filteredSources = $derived(filterAvailableSources(sources, selectedIds, query));
  const sourceById = $derived(new Map(sources.map((s) => [s.id, s])));

  function sourceLabel(id: number): string {
    return sourceById.get(id)?.name ?? `Source #${id}`;
  }

  function sourceTooltip(id: number): string {
    const meta = sourceById.get(id);
    return meta ? `${meta.name} (${meta.source_type}): ${meta.url}` : `Source #${id}`;
  }

  $effect(() => {
    if (activeIndex >= filteredSources.length) {
      activeIndex = Math.max(0, filteredSources.length - 1);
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

  function selectSource(id: number) {
    if (!selectedIds.includes(id)) {
      onChange([...selectedIds, id]);
    }
    query = '';
    isOpen = true;
    activeIndex = 0;
    inputEl?.focus();
  }

  function removeSource(id: number) {
    onChange(selectedIds.filter((s) => s !== id));
  }

  function handleInputKeyDown(event: KeyboardEvent) {
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!isOpen) {
        isOpen = true;
        activeIndex = 0;
        return;
      }
      const picked = filteredSources[activeIndex];
      if (picked) {
        selectSource(picked.id);
      }
      return;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!isOpen) {
        isOpen = true;
        activeIndex = 0;
      } else if (filteredSources.length > 0) {
        activeIndex = (activeIndex + 1) % filteredSources.length;
      }
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) {
        isOpen = true;
        activeIndex = Math.max(0, filteredSources.length - 1);
      } else if (filteredSources.length > 0) {
        activeIndex = (activeIndex - 1 + filteredSources.length) % filteredSources.length;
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

    if (event.key === 'Backspace' && query === '' && selectedIds.length > 0) {
      event.preventDefault();
      removeSource(selectedIds[selectedIds.length - 1]);
    }
  }
</script>

<div class="src-select-root" bind:this={rootEl}>
  <div class="src-lbl-row">
    <div class="src-lbl-left">
      <span class="src-lbl">{label}</span>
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
    {#if selectedIds.length > 0}
      <button
        type="button"
        class="clear-link"
        onclick={() => onChange([])}
      >
        Clear ({selectedIds.length})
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
    {#each selectedIds as id (id)}
      <span
        class={['src-chip', variant === 'danger' ? 'chip-danger' : 'chip-primary']}
        title={sourceTooltip(id)}
      >
        <span>{sourceLabel(id)}</span>
        <button
          type="button"
          class="chip-remove"
          aria-label={`Remove ${sourceLabel(id)}`}
          onclick={(e) => {
            e.stopPropagation();
            removeSource(id);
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
      role="combobox"
      aria-label={label}
      aria-expanded={isOpen}
      aria-controls={listboxId}
      aria-autocomplete="list"
      onfocus={() => (isOpen = true)}
      oninput={() => {
        isOpen = true;
        activeIndex = 0;
      }}
      onkeydown={handleInputKeyDown}
    />
  </div>

  {#if isOpen}
    <div id={listboxId} class="dropdown-menu" role="listbox" aria-label={`${label} options`}>
      {#if filteredSources.length === 0}
        <div class="dropdown-empty">
          {query.trim()
            ? `No unselected sources match "${query.trim()}"`
            : 'All active sources are already selected'}
        </div>
      {:else}
        {#each filteredSources as src, idx (src.id)}
          <button
            type="button"
            role="option"
            aria-selected={idx === activeIndex}
            class={['dropdown-option', idx === activeIndex && 'option-active']}
            onmouseenter={() => (activeIndex = idx)}
            onmousedown={(e) => {
              e.preventDefault();
              selectSource(src.id);
            }}
          >
            <div class="opt-head">
              <span class="opt-type">{src.source_type}</span>
              <span class="opt-name">{src.name}</span>
            </div>
            <div class="opt-url">{src.url}</div>
          </button>
        {/each}
      {/if}
    </div>
  {/if}
</div>

<style>
  .src-select-root {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 0.32rem;
  }
  .src-lbl-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
  }
  .src-lbl-left {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.35rem;
  }
  .src-lbl {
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
    font-size: 0.75rem;
    padding: 0.1rem 0.3rem;
  }
  .clear-link:hover:not(:disabled) {
    color: var(--text-primary);
    background: transparent;
  }
  .combo-box {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.36rem;
    min-height: 2.35rem;
    background: var(--bg-root);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    padding: 0.3rem 0.45rem;
    cursor: text;
  }
  .combo-box.combo-open {
    border-color: var(--accent);
    box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.25);
  }
  .combo-box.combo-danger.combo-open {
    border-color: var(--rose);
    box-shadow: 0 0 0 1px rgba(251, 113, 133, 0.25);
  }
  .src-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.28rem;
    font-size: 0.76rem;
    font-weight: 600;
    padding: 0.14rem 0.3rem 0.14rem 0.52rem;
    border-radius: 999px;
    line-height: 1.2;
  }
  .chip-primary {
    background: rgba(56, 189, 248, 0.16);
    border: 1px solid rgba(56, 189, 248, 0.45);
    color: #bae6fd;
  }
  .chip-danger {
    background: rgba(251, 113, 133, 0.16);
    border: 1px solid rgba(251, 113, 133, 0.45);
    color: #fecdd3;
  }
  .chip-remove {
    background: transparent;
    border: none;
    color: inherit;
    font-size: 0.92rem;
    line-height: 1;
    padding: 0 0.2rem;
    border-radius: 999px;
    opacity: 0.8;
  }
  .combo-input {
    flex: 1 1 135px;
    min-width: 110px;
    background: transparent;
    border: none;
    outline: none;
    padding: 0.18rem 0.2rem;
    font-size: 0.84rem;
    color: var(--text-primary);
  }
  .dropdown-menu {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    right: 0;
    z-index: 60;
    max-height: 240px;
    overflow-y: auto;
    background: var(--bg-elevated);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.5);
    padding: 0.25rem;
    display: flex;
    flex-direction: column;
    gap: 0.12rem;
  }
  .dropdown-empty {
    padding: 0.6rem 0.7rem;
    font-size: 0.8rem;
    color: var(--text-muted);
  }
  .dropdown-option {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.12rem;
    width: 100%;
    text-align: left;
    background: transparent;
    border: none;
    border-radius: 6px;
    padding: 0.42rem 0.55rem;
  }
  .dropdown-option.option-active,
  .dropdown-option:hover:not(:disabled) {
    background: rgba(56, 189, 248, 0.15);
  }
  .opt-head {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    width: 100%;
  }
  .opt-type {
    font-size: 0.69rem;
    font-weight: 700;
    text-transform: uppercase;
    color: var(--accent);
    background: rgba(56, 189, 248, 0.12);
    padding: 0.08rem 0.38rem;
    border-radius: 999px;
  }
  .opt-name {
    font-size: 0.82rem;
    color: var(--text-primary);
    font-weight: 600;
  }
  .opt-url {
    font-size: 0.73rem;
    color: var(--text-muted);
    word-break: break-all;
  }
</style>
