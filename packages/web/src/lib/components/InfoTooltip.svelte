<script lang="ts">
  interface Props {
    text: string;
    example?: string;
    warning?: string;
    label?: string;
  }

  let {
    text,
    example,
    warning,
    label = 'Field explanation',
  }: Props = $props();

  const tooltipId = `tip-${Math.random().toString(36).slice(2, 9)}`;

  let open = $state(false);
  let pinned = $state(false);
  let triggerEl = $state<HTMLButtonElement | null>(null);
  let wrapperEl = $state<HTMLSpanElement | null>(null);

  let posTop = $state(0);
  let posLeft = $state(12);
  let popWidth = $state(296);
  let placeAbove = $state(false);

  function updatePosition() {
    if (!triggerEl || typeof window === 'undefined') return;
    const rect = triggerEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 12;
    const width = Math.min(308, Math.max(200, vw - margin * 2));
    popWidth = width;

    const centeredLeft = rect.left + rect.width / 2 - width / 2;
    posLeft = Math.max(margin, Math.min(centeredLeft, vw - width - margin));

    const estimatedHeight = 140 + (example ? 34 : 0) + (warning ? 44 : 0);
    if (rect.bottom + estimatedHeight + 12 > vh && rect.top > estimatedHeight) {
      placeAbove = true;
      posTop = rect.top - 8;
    } else {
      placeAbove = false;
      posTop = rect.bottom + 8;
    }
  }

  function showHover() {
    updatePosition();
    open = true;
  }

  function hideHover() {
    if (!pinned) {
      open = false;
    }
  }

  function handleTriggerClick(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (open && pinned) {
      pinned = false;
      open = false;
    } else {
      updatePosition();
      pinned = true;
      open = true;
    }
  }

  function handleKeyDown(e: KeyboardEvent) {
    if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      pinned = false;
      open = false;
    }
  }

  $effect(() => {
    if (!open) return;
    function onDocPointerDown(event: PointerEvent) {
      if (wrapperEl && event.target instanceof Node && !wrapperEl.contains(event.target)) {
        pinned = false;
        open = false;
      }
    }
    function onViewportChange() {
      if (open) updatePosition();
    }
    document.addEventListener('pointerdown', onDocPointerDown);
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);
    return () => {
      document.removeEventListener('pointerdown', onDocPointerDown);
      window.removeEventListener('scroll', onViewportChange, true);
      window.removeEventListener('resize', onViewportChange);
    };
  });
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<span
  class="tip-wrap"
  bind:this={wrapperEl}
  onmouseenter={showHover}
  onmouseleave={hideHover}
>
  <button
    bind:this={triggerEl}
    type="button"
    class={['tip-btn', open && 'tip-btn-open']}
    aria-label={label}
    aria-expanded={open}
    aria-describedby={open ? tooltipId : undefined}
    onfocus={showHover}
    onblur={() => {
      if (!pinned) open = false;
    }}
    onclick={handleTriggerClick}
    onkeydown={handleKeyDown}
  >?</button>

  {#if open}
    <div
      id={tooltipId}
      role="tooltip"
      class={['tip-pop', placeAbove && 'tip-above']}
      style={`top:${posTop}px;left:${posLeft}px;width:${popWidth}px;`}
    >
      <div class="tip-text">{text}</div>
      {#if example}
        <div class="tip-example">{example}</div>
      {/if}
      {#if warning}
        <div class="tip-warn">⚠️ {warning}</div>
      {/if}
    </div>
  {/if}
</span>

<style>
  .tip-wrap {
    display: inline-flex;
    align-items: center;
    vertical-align: middle;
  }
  .tip-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.12rem;
    height: 1.12rem;
    padding: 0;
    border-radius: 999px;
    border: 1px solid var(--border-strong);
    background: var(--bg-elevated);
    color: var(--text-secondary);
    font-size: 0.69rem;
    font-weight: 700;
    line-height: 1;
    cursor: help;
    flex-shrink: 0;
  }
  .tip-btn:hover:not(:disabled),
  .tip-btn:focus-visible,
  .tip-btn.tip-btn-open {
    border-color: var(--accent);
    background: rgba(56, 189, 248, 0.2);
    color: #f0f9ff;
    outline: none;
  }
  .tip-pop {
    position: fixed;
    z-index: 120;
    background: #141c27;
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-sm);
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.68);
    padding: 0.62rem 0.72rem;
    display: flex;
    flex-direction: column;
    gap: 0.38rem;
    font-weight: 400;
    text-transform: none;
    letter-spacing: normal;
    line-height: 1.38;
    pointer-events: auto;
  }
  .tip-pop.tip-above {
    transform: translateY(-100%);
  }
  .tip-text {
    font-size: 0.79rem;
    color: var(--text-primary);
  }
  .tip-example {
    font-size: 0.75rem;
    color: #bae6fd;
    background: rgba(56, 189, 248, 0.1);
    border-left: 2px solid var(--accent);
    padding: 0.24rem 0.45rem;
    border-radius: 3px;
  }
  .tip-warn {
    font-size: 0.74rem;
    color: #fde68a;
    background: rgba(251, 191, 36, 0.11);
    border-left: 2px solid var(--amber);
    padding: 0.24rem 0.45rem;
    border-radius: 3px;
  }
</style>
