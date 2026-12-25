<script lang="ts">
  import type { HealthData } from '$lib/api/client.js';
  import InfoTooltip from './InfoTooltip.svelte';

  interface Props {
    health: HealthData;
    activeAndQueuedJobsCount: number;
  }

  let { health, activeAndQueuedJobsCount }: Props = $props();
</script>

<div class="svc-grid">
  {#each Object.entries(health.services) as [name, hb]}
    <div class={['svc-card', hb.ok ? 'svc-ok' : 'svc-down']}>
      <div class="svc-name">
        <span>{hb.ok ? '🟢' : '🔴'} {name}</span>
        {#if hb.latency_ms !== null}
          <span class="lat">{hb.latency_ms} ms</span>
        {/if}
      </div>
      <div class="svc-detail">{hb.detail || (hb.ok ? 'Healthy' : 'Unreachable')}</div>
    </div>
  {/each}
</div>

<div class="queues-grid">
  <div class="q-card">
    <span class="q-lbl">
      Running &amp; Queued Jobs
      <InfoTooltip
        text="Number of background jobs currently executing or waiting in the worker queue."
        label="Running and queued jobs explanation"
      />
    </span>
    <strong>{activeAndQueuedJobsCount}</strong>
  </div>
  <div class="q-card">
    <span class="q-lbl">
      Posts Waiting for Vector Embedding
      <InfoTooltip
        text="Active posts whose 1024-dimensional semantic vector has not been generated yet. Automatically healed by the hourly background sync."
        label="Pending vector embeddings explanation"
      />
    </span>
    <strong>{health.queues.pending_null_embeddings}</strong>
  </div>
  <div class="q-card">
    <span class="q-lbl">
      Preview Cards Waiting for Detail Scrape
      <InfoTooltip
        text="Teaser/stub posts waiting for a 1-hop follow-up detail scrape to fill in full event times, prices, or descriptions (drained up to 10 per source poll)."
        label="Pending 1-hop detail stubs explanation"
      />
    </span>
    <strong>{health.queues.pending_unenriched_stubs}</strong>
  </div>
</div>

<div class="panel">
  <h3>Active Ollama Models in Memory (GET /api/ps)</h3>
  {#if health.ollama_ps.length === 0}
    <p class="muted">No models currently loaded in GPU/system memory.</p>
  {:else}
    <div class="ps-list">
      {#each health.ollama_ps as m}
        <div class="ps-row">
          <strong>{m.name}</strong>
          <span>
            VRAM: {m.size_vram ? `${(m.size_vram / 1024 ** 3).toFixed(2)} GiB` : 'N/A'} ·
            Context window: {m.context_length ?? 'default'}
          </span>
        </div>
      {/each}
    </div>
  {/if}
</div>

<style>
  .svc-grid,
  .queues-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: 0.75rem;
  }
  .svc-card,
  .q-card,
  .panel {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 0.95rem 1.05rem;
  }
  .svc-ok {
    border-color: rgba(52, 211, 153, 0.35);
  }
  .svc-down {
    border-color: rgba(251, 113, 133, 0.45);
  }
  .svc-name {
    display: flex;
    justify-content: space-between;
    font-weight: 700;
    text-transform: capitalize;
  }
  .lat,
  .svc-detail,
  .q-lbl,
  .muted {
    font-size: 0.8rem;
    color: var(--text-secondary);
  }
  .q-lbl {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
  }
  .q-card strong {
    display: block;
    font-size: 1.55rem;
    margin-top: 0.25rem;
    color: var(--accent);
  }
  .panel h3 {
    margin: 0 0 0.75rem;
    font-size: 1rem;
  }
  .ps-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .ps-row {
    background: var(--bg-elevated);
    padding: 0.6rem 0.75rem;
    border-radius: var(--radius-sm);
    display: flex;
    flex-direction: row;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.35rem;
    font-size: 0.86rem;
  }
</style>
