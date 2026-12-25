<script lang="ts">
  import type { FilterFunnelResponse } from '$lib/api/client.js';

  interface Props {
    feedName: string;
    funnel: FilterFunnelResponse | null;
    onRefresh: () => void;
  }

  let { feedName, funnel, onRefresh }: Props = $props();

  const funnelStages = $derived.by(() => {
    if (!funnel) return [];
    const s = funnel.stages;
    const base = Math.max(1, s.total_live);
    const raw = [
      { label: '1. Active posts (not dismissed or disliked)', count: s.total_live },
      { label: '2. Selected post types', count: s.after_types },
      { label: '3. Source filters (included & hidden sources)', count: s.after_sources },
      { label: '4. Tag filters (included & hidden tags)', count: s.after_tags },
      { label: '5. Exact word filters', count: s.after_keywords },
      { label: '6. Location & distance', count: s.after_geography },
      { label: '7. Price limits', count: s.after_price },
      { label: '8. Schedule & post age', count: s.after_temporal },
      { label: '9. Custom AI rules', count: s.after_custom_rules },
    ];
    return raw.map((st, idx) => {
      const prev = idx === 0 ? st.count : raw[idx - 1].count;
      return {
        ...st,
        pctOfTotal: Math.round((st.count / base) * 100),
        dropped: Math.max(0, prev - st.count),
      };
    });
  });
</script>

<section class="panel">
  <div class="panel-head">
    <div>
      <h3>🔍 How Filters Affect "{feedName}"</h3>
      <p class="panel-sub">Shows how many live posts survive each filter step from top to bottom.</p>
    </div>
    <button type="button" onclick={onRefresh}>↻ Refresh Counts</button>
  </div>

  {#if funnel}
    <div class="funnel-list">
      {#each funnelStages as st}
        <div class="funnel-row">
          <div class="funnel-meta">
            <span>{st.label}</span>
            <span>
              <strong>{st.count}</strong>
              {#if st.dropped > 0}
                <span class="drop-note">(-{st.dropped} filtered out)</span>
              {/if}
            </span>
          </div>
          <div class="bar-track">
            <div class="bar-fill" style={`width: ${st.pctOfTotal}%`}></div>
          </div>
        </div>
      {/each}
      {#if funnel.stages.verifying_pending > 0}
        <div class="pending-note">
          ⏳ {funnel.stages.verifying_pending} candidate posts are currently being checked against your Custom AI Rules in the background.
        </div>
      {/if}
    </div>
  {:else}
    <p class="muted">Filter breakdown unavailable.</p>
  {/if}
</section>

<style>
  .panel {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 1.2rem;
  }
  .panel h3 {
    margin: 0;
  }
  .panel-sub {
    margin: 0.25rem 0 0;
    font-size: 0.84rem;
    color: var(--text-secondary);
  }
  .panel-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 0.75rem;
    margin-bottom: 0.75rem;
  }
  .funnel-list {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }
  .funnel-meta {
    display: flex;
    justify-content: space-between;
    font-size: 0.85rem;
    margin-bottom: 0.22rem;
  }
  .drop-note {
    color: var(--rose);
    font-size: 0.78rem;
    margin-left: 0.3rem;
  }
  .bar-track {
    height: 10px;
    background: var(--bg-root);
    border-radius: 999px;
    overflow: hidden;
  }
  .bar-fill {
    height: 100%;
    background: linear-gradient(90deg, var(--accent-strong), var(--emerald));
    border-radius: 999px;
  }
  .pending-note,
  .muted {
    font-size: 0.85rem;
    color: var(--amber);
  }
</style>
