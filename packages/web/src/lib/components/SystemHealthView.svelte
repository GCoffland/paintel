<script lang="ts">
  import { invalidate } from '$app/navigation';
  import {
    createPaintelClient,
    type HealthData,
    type JobsListResponse,
  } from '$lib/api/client.js';
  import { createJobPollerController } from '$lib/job-poller.js';
  import { shouldAutoPollJobs } from '$lib/pipeline-stages.js';
  import { formatPauseUntilLabel } from '$lib/ui-helpers.js';
  import HealthOverviewCards from './HealthOverviewCards.svelte';
  import LiveJobsPanel from './LiveJobsPanel.svelte';
  import PipelineStageFunnel from './PipelineStageFunnel.svelte';
  import SystemUpdatesPanel from './SystemUpdatesPanel.svelte';

  interface Props {
    initialHealth?: HealthData | null;
    initialJobs?: JobsListResponse | null;
    initialError?: string | null;
  }

  let {
    initialHealth = null,
    initialJobs = null,
    initialError = null,
  }: Props = $props();

  const client = createPaintelClient();

  let liveHealth = $state<HealthData | null>(null);
  let liveJobs = $state<JobsListResponse | null>(null);
  let loading = $state(false);
  let liveErr = $state<string | null>(null);
  let actionToast = $state<string | null>(null);
  let stoppingIds = $state<Record<string, boolean>>({});
  let stoppingAll = $state(false);
  let backfillingGeo = $state(false);
  let togglingPause = $state(false);
  let nowMs = $state(Date.now());

  const health = $derived(liveHealth ?? initialHealth);
  const jobs = $derived(
    liveJobs ?? initialJobs ?? { active: [], queued: [], recent: [] }
  );
  const errText = $derived(liveErr ?? initialError);
  const hasActiveOrQueued = $derived(shouldAutoPollJobs(jobs));

  async function refreshAll(silent = false) {
    if (!silent) loading = true;
    liveErr = null;
    try {
      const [h, j] = await Promise.all([client.getHealth(), client.getJobs()]);
      liveHealth = h;
      liveJobs = j;
      nowMs = Date.now();
    } catch (err) {
      liveErr = (err as Error).message;
    } finally {
      if (!silent) loading = false;
    }
  }

  async function handleStopJob(jobId: string) {
    stoppingIds = { ...stoppingIds, [jobId]: true };
    try {
      const res = await client.cancelJob(jobId);
      actionToast = res.message;
      await refreshAll(true);
    } catch (err) {
      liveErr = (err as Error).message;
    } finally {
      const next = { ...stoppingIds };
      delete next[jobId];
      stoppingIds = next;
    }
  }

  async function handleStopAllJobs() {
    stoppingAll = true;
    try {
      const res = await client.cancelAllJobs();
      actionToast = res.message;
      await refreshAll(true);
    } catch (err) {
      liveErr = (err as Error).message;
    } finally {
      stoppingAll = false;
    }
  }

  async function handleGeocodeBackfill() {
    backfillingGeo = true;
    try {
      const res = await client.triggerGeocodeBackfill();
      actionToast = res.message;
      await refreshAll(true);
    } catch (err) {
      liveErr = (err as Error).message;
    } finally {
      backfillingGeo = false;
    }
  }

  async function handleSetOllamaPause(paused: boolean, durationMins: number | null = null) {
    togglingPause = true;
    try {
      const next = await client.setOllamaPause({
        paused,
        duration_mins: paused ? durationMins : null,
      });
      actionToast = next.paused
        ? `Paused outgoing Ollama requests (${formatPauseUntilLabel(next.pause_until, nowMs)}). Resident VRAM models remain loaded.`
        : 'Resumed Ollama processing — draining held tasks.';
      await Promise.all([refreshAll(true), invalidate('paintel:health')]);
    } catch (err) {
      liveErr = (err as Error).message;
    } finally {
      togglingPause = false;
    }
  }

  $effect(() => {
    if (!initialHealth && !initialError) {
      void refreshAll();
    }
  });

  $effect(() => {
    if (!hasActiveOrQueued) return;

    const poller = createJobPollerController({
      intervalMs: 2_000,
      onTick: () => refreshAll(true),
    });
    poller.setShouldPoll(true);

    const clockTimer = setInterval(() => {
      nowMs = Date.now();
    }, 1_000);

    return () => {
      clearInterval(clockTimer);
      poller.dispose();
    };
  });
</script>

<section class="health-wrap">
  <div class="head-bar">
    <div class="head-title-group">
      <h2>🩺 System Health &amp; Live Background Jobs</h2>
      {#if hasActiveOrQueued}
        <span class="live-indicator" title="Automatically polling every 2 seconds while jobs are active">
          ● Live 2s auto-refresh
        </span>
      {/if}
    </div>
    <div class="head-actions">
      {#if health?.ollama_pause?.paused}
        <button
          type="button"
          class="btn-primary"
          disabled={togglingPause}
          onclick={() => handleSetOllamaPause(false)}
        >
          ▶️ Resume Ollama ({formatPauseUntilLabel(health.ollama_pause.pause_until, nowMs)})
        </button>
      {:else}
        <div class="pause-inline-group">
          <span class="sub">⏸️ Pause Ollama:</span>
          <button type="button" disabled={togglingPause} onclick={() => handleSetOllamaPause(true, 30)}>30m</button>
          <button type="button" disabled={togglingPause} onclick={() => handleSetOllamaPause(true, 60)}>1h</button>
          <button type="button" disabled={togglingPause} onclick={() => handleSetOllamaPause(true, 240)}>4h</button>
          <button type="button" disabled={togglingPause} onclick={() => handleSetOllamaPause(true, null)}>Until resumed</button>
        </div>
      {/if}
      <button type="button" onclick={handleGeocodeBackfill} disabled={backfillingGeo}>
        {backfillingGeo ? 'Enqueuing…' : '📍 Retry Missing Geocodes'}
      </button>
      <button type="button" onclick={() => refreshAll(false)} disabled={loading}>
        {loading ? 'Refreshing…' : '↻ Refresh Status'}
      </button>
    </div>
  </div>

  {#if actionToast}
    <div class="toast-box">{actionToast}</div>
  {/if}

  {#if errText}
    <div class="err-box">{errText}</div>
  {/if}

  <SystemUpdatesPanel
    onToast={(msg) => (actionToast = msg)}
    onError={(msg) => (liveErr = msg)}
    onUpdatesCompleted={() => refreshAll(true)}
  />

  <LiveJobsPanel
    {jobs}
    {nowMs}
    {stoppingIds}
    {stoppingAll}
    onStopJob={handleStopJob}
    onStopAll={handleStopAllJobs}
  />

  {#if health}
    <HealthOverviewCards
      {health}
      activeAndQueuedJobsCount={jobs.active.length + jobs.queued.length}
    />
    <PipelineStageFunnel {health} />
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
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
  }
  .head-title-group,
  .head-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.65rem;
  }
  .pause-inline-group {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.3rem;
    padding: 0.2rem 0.5rem;
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
  }
  .pause-inline-group button {
    padding: 0.22rem 0.48rem;
    font-size: 0.76rem;
  }
  .sub {
    font-size: 0.8rem;
    color: var(--text-secondary);
  }
  .head-bar h2 {
    margin: 0;
  }
  .live-indicator {
    font-size: 0.76rem;
    font-weight: 600;
    color: var(--emerald);
    background: rgba(52, 211, 153, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.38);
    padding: 0.2rem 0.58rem;
    border-radius: 999px;
  }
  .toast-box {
    background: rgba(56, 189, 248, 0.13);
    border: 1px solid rgba(56, 189, 248, 0.4);
    color: var(--accent);
    padding: 0.58rem 0.85rem;
    border-radius: var(--radius-sm);
    font-size: 0.86rem;
  }
  .err-box {
    color: var(--rose);
  }
</style>
