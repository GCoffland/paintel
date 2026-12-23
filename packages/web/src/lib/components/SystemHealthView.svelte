<script lang="ts">
  import { createPaintelClient, type HealthData } from '$lib/api/client.js';

  interface Props {
    initialHealth?: HealthData | null;
    initialError?: string | null;
  }

  let { initialHealth = null, initialError = null }: Props = $props();

  const client = createPaintelClient();

  let liveHealth = $state<HealthData | null>(null);
  let loading = $state(false);
  let liveErr = $state<string | null>(null);

  const health = $derived(liveHealth ?? initialHealth);
  const errText = $derived(liveErr ?? initialError);

  async function refresh() {
    loading = true;
    liveErr = null;
    try {
      liveHealth = await client.getHealth();
    } catch (err) {
      liveErr = (err as Error).message;
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    if (!initialHealth && !initialError) {
      void refresh();
    }
  });
</script>

<section class="health-wrap">
  <div class="head-bar">
    <h2>🩺 System Health & 24h Ingestion Funnel</h2>
    <button type="button" onclick={refresh} disabled={loading}>
      {loading ? 'Probing…' : '↻ Refresh Status'}
    </button>
  </div>

  {#if errText}
    <div class="err-box">{errText}</div>
  {/if}

  {#if health}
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
        <span class="q-lbl">Active Worker Jobs</span>
        <strong>{health.queues.active_jobs}</strong>
      </div>
      <div class="q-card">
        <span class="q-lbl">Pending NULL Embeddings</span>
        <strong>{health.queues.pending_null_embeddings}</strong>
      </div>
      <div class="q-card">
        <span class="q-lbl">Pending 1-Hop Leaf Stubs</span>
        <strong>{health.queues.pending_unenriched_stubs}</strong>
      </div>
    </div>

    <div class="panel">
      <h3>Active Ollama Models (GET /api/ps)</h3>
      {#if health.ollama_ps.length === 0}
        <p class="muted">No models currently loaded in VRAM.</p>
      {:else}
        <div class="ps-list">
          {#each health.ollama_ps as m}
            <div class="ps-row">
              <strong>{m.name}</strong>
              <span>
                VRAM: {m.size_vram ? `${(m.size_vram / 1024 ** 3).toFixed(2)} GiB` : 'N/A'} ·
                num_ctx: {m.context_length ?? 'default'}
              </span>
            </div>
          {/each}
        </div>
      {/if}
    </div>

    <div class="panel">
      <h3>24-Hour Pipeline Stage Funnel</h3>
      {#if health.funnel_24h.length === 0}
        <p class="muted">No pipeline runs logged in the past 24 hours.</p>
      {:else}
        <table>
          <thead>
            <tr>
              <th>Stage</th>
              <th>Runs</th>
              <th>Items In</th>
              <th>Items Out</th>
              <th>Errors</th>
              <th>Avg Duration</th>
            </tr>
          </thead>
          <tbody>
            {#each health.funnel_24h as row}
              <tr>
                <td><span class="pill pill-type">{row.stage}</span></td>
                <td>{row.runs}</td>
                <td>{row.items_in}</td>
                <td>{row.items_out}</td>
                <td class={row.errors > 0 ? 'err-cnt' : ''}>{row.errors}</td>
                <td>{row.avg_duration_ms !== null ? `${row.avg_duration_ms} ms` : '—'}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </div>

    <div class="panel">
      <h3>Recent Pipeline Errors ({health.recent_errors.length})</h3>
      {#if health.recent_errors.length === 0}
        <p class="muted">Zero recent pipeline errors.</p>
      {:else}
        <div class="err-list">
          {#each health.recent_errors as e}
            <div class="err-item">
              <span class="pill pill-type">{e.stage}</span>
              <span class="muted">{new Date(e.created_at).toLocaleString()}</span>
              <div>{e.message}</div>
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</section>

<style>
  .health-wrap {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }
  .head-bar {
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .head-bar h2 {
    margin: 0;
  }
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
    padding: 0.9rem 1rem;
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
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.86rem;
  }
  th,
  td {
    text-align: left;
    padding: 0.5rem;
    border-bottom: 1px solid var(--border);
  }
  .err-cnt {
    color: var(--rose);
    font-weight: 700;
  }
  .ps-list,
  .err-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .ps-row,
  .err-item {
    background: var(--bg-elevated);
    padding: 0.6rem 0.75rem;
    border-radius: var(--radius-sm);
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.5rem;
    font-size: 0.86rem;
  }
  .err-box {
    color: var(--rose);
  }
</style>
