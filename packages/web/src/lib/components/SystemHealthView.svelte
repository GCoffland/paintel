<script lang="ts">
  import { invalidate } from '$app/navigation';
  import {
    createPaintelClient,
    type HealthData,
    type JobsListResponse,
    type PipelineStageLogItem,
  } from '$lib/api/client.js';
  import {
    formatDurationSeconds,
    formatLiveElapsed,
    getPipelineStageMeta,
    shouldAutoPollJobs,
  } from '$lib/pipeline-stages.js';
  import { formatPauseUntilLabel } from '$lib/ui-helpers.js';
  import InfoTooltip from './InfoTooltip.svelte';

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

  let expandedStage = $state<string | null>(null);
  let stageLogsMap = $state<Record<string, PipelineStageLogItem[]>>({});
  let stageLogsLoading = $state<string | null>(null);
  let stageLogsError = $state<string | null>(null);

  const health = $derived(liveHealth ?? initialHealth);
  const jobs = $derived(
    liveJobs ?? initialJobs ?? { active: [], queued: [], recent: [] }
  );
  const errText = $derived(liveErr ?? initialError);
  const hasActiveOrQueued = $derived(shouldAutoPollJobs(jobs));

  function jobProgressPct(job: JobsListResponse['active'][number]): number | null {
    if (!job.progress_total || job.progress_total <= 0) return null;
    return Math.min(100, Math.round((job.progress_current / job.progress_total) * 100));
  }

  function isJobStopping(job: JobsListResponse['active'][number]): boolean {
    return job.status === 'cancelling' || Boolean(stoppingIds[job.job_id]);
  }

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

  async function toggleStageLogs(stage: string) {
    if (expandedStage === stage) {
      expandedStage = null;
      return;
    }
    expandedStage = stage;
    stageLogsError = null;
    stageLogsLoading = stage;
    try {
      const res = await client.getHealthLogs(stage, 25);
      stageLogsMap = { ...stageLogsMap, [stage]: res.logs };
    } catch (err) {
      stageLogsError = (err as Error).message;
    } finally {
      if (stageLogsLoading === stage) {
        stageLogsLoading = null;
      }
    }
  }

  // Initial client fetch fallback if SSR returned empty
  $effect(() => {
    if (!initialHealth && !initialError) {
      void refreshAll();
    }
  });

  // Adaptive 2-second live job polling & 1-second elapsed timer while jobs are active/queued
  $effect(() => {
    if (!hasActiveOrQueued) return;

    let pollInFlight = false;
    const clockTimer = setInterval(() => {
      nowMs = Date.now();
    }, 1_000);

    const pollTimer = setInterval(() => {
      if (pollInFlight) return;
      pollInFlight = true;
      void refreshAll(true).finally(() => {
        pollInFlight = false;
      });
    }, 2_000);

    return () => {
      clearInterval(clockTimer);
      clearInterval(pollTimer);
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

  <!-- 1. LIVE RUNNING & QUEUED JOBS CONTROL PANEL -->
  <div class={['panel', 'jobs-panel', hasActiveOrQueued && 'jobs-panel-active']}>
    <div class="jobs-head">
      <div class="jobs-head-left">
        <h3>⚡ Running &amp; Queued Jobs</h3>
        <span class="pill">
          {jobs.active.length} running · {jobs.queued.length} queued
        </span>
      </div>

      {#if hasActiveOrQueued}
        <button
          type="button"
          class="btn-stop-all"
          disabled={stoppingAll}
          onclick={handleStopAllJobs}
        >
          {stoppingAll ? 'Stopping All…' : '🛑 Stop All Jobs'}
        </button>
      {/if}
    </div>

    {#if !hasActiveOrQueued}
      <p class="muted idle-note">
        Idle — no background scrapes, discoveries, or AI jobs are running right now.
      </p>
    {:else}
      <div class="active-jobs-list">
        {#each jobs.active as job (job.job_id)}
          <div class="job-card job-card-running">
            <div class="job-top-row">
              <div class="job-title-wrap">
                <span class={['compute-badge', job.uses_gpu ? 'badge-gpu' : 'badge-cpu']}>
                  {job.uses_gpu ? 'GPU' : 'CPU/Net'}
                </span>
                <strong>{job.label}</strong>
                <span class="job-timer" title="Elapsed run time">
                  ⏱ {formatLiveElapsed(job.started_at, nowMs)}
                </span>
              </div>

              <button
                type="button"
                class="btn-danger btn-stop-one"
                disabled={isJobStopping(job)}
                onclick={() => handleStopJob(job.job_id)}
              >
                {isJobStopping(job) ? 'Stopping…' : '⏹ Stop'}
              </button>
            </div>

            <div class="job-step">{job.current_step}</div>

            {#if job.target_url}
              <a
                href={job.target_url}
                target="_blank"
                rel="noopener noreferrer"
                class="job-url"
                title={job.target_url}
              >{job.target_url}</a>
            {/if}

            <div class="progress-row">
              <div class="progress-track">
                {#if jobProgressPct(job) !== null}
                  <div class="progress-fill" style={`width:${jobProgressPct(job)}%;`}></div>
                {:else}
                  <div class="progress-fill progress-indeterminate"></div>
                {/if}
              </div>
              {#if job.progress_total && job.progress_total > 0}
                <span class="progress-nums">
                  {job.progress_current} / {job.progress_total}
                </span>
              {/if}
            </div>
          </div>
        {/each}

        {#each jobs.queued as q, idx (q.job_id)}
          <div class="job-card job-card-queued">
            <div class="job-top-row">
              <div class="job-title-wrap">
                <span class="pill">Queued #{idx + 1}</span>
                <span class={['compute-badge', q.uses_gpu ? 'badge-gpu' : 'badge-cpu']}>
                  {q.uses_gpu ? 'GPU' : 'CPU/Net'}
                </span>
                <strong>{q.label}</strong>
              </div>

              <button
                type="button"
                class="btn-danger btn-stop-one"
                disabled={Boolean(stoppingIds[q.job_id])}
                onclick={() => handleStopJob(q.job_id)}
              >
                {stoppingIds[q.job_id] ? 'Removing…' : '⏹ Stop'}
              </button>
            </div>
            {#if q.target_url}
              <a
                href={q.target_url}
                target="_blank"
                rel="noopener noreferrer"
                class="job-url"
              >{q.target_url}</a>
            {/if}
          </div>
        {/each}
      </div>
    {/if}

    {#if jobs.recent.length > 0}
      <details class="recent-jobs-details">
        <summary>Recent Completed &amp; Cancelled Jobs ({jobs.recent.length})</summary>
        <div class="recent-jobs-list">
          {#each jobs.recent as rec (rec.job_id)}
            <div class="recent-row">
              <div class="recent-left">
                <span class={['outcome-pill', `outcome-${rec.outcome}`]}>
                  {rec.outcome}
                </span>
                <span class={['compute-badge', rec.uses_gpu ? 'badge-gpu' : 'badge-cpu']}>
                  {rec.uses_gpu ? 'GPU' : 'CPU/Net'}
                </span>
                <strong>{rec.label}</strong>
                <span class="muted">— {rec.summary}</span>
              </div>
              <div class="recent-right muted">
                {formatDurationSeconds(rec.duration_ms)} · {new Date(rec.finished_at).toLocaleTimeString()}
              </div>
            </div>
          {/each}
        </div>
      </details>
    {/if}
  </div>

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
        <span class="q-lbl">
          Running &amp; Queued Jobs
          <InfoTooltip
            text="Number of background jobs currently executing or waiting in the serialized worker queue."
            label="Running and queued jobs explanation"
          />
        </span>
        <strong>{jobs.active.length + jobs.queued.length}</strong>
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

    <!-- 2. HUMAN-READABLE 24H PIPELINE STAGE FUNNEL WITH DRILL-DOWN LOGS -->
    <div class="panel">
      <div class="funnel-head">
        <h3>24-Hour Pipeline Activity by Stage</h3>
        <span class="muted">Click any stage row to inspect its recent log entries</span>
      </div>
      {#if health.funnel_24h.length === 0}
        <p class="muted">No background pipeline stages have run in the past 24 hours.</p>
      {:else}
        <table>
          <thead>
            <tr>
              <th>Pipeline Stage</th>
              <th>Compute</th>
              <th>Runs</th>
              <th>Items In → Out</th>
              <th>Errors</th>
              <th>Avg Time</th>
            </tr>
          </thead>
          <tbody>
            {#each health.funnel_24h as row (row.stage)}
              <tr
                class={['stage-row', expandedStage === row.stage && 'stage-row-open']}
                onclick={() => toggleStageLogs(row.stage)}
              >
                <td>
                  <div class="stage-cell">
                    <button
                      type="button"
                      class="stage-expand-btn"
                      aria-expanded={expandedStage === row.stage}
                      onclick={(e) => {
                        e.stopPropagation();
                        void toggleStageLogs(row.stage);
                      }}
                    >{expandedStage === row.stage ? '▾' : '▸'}</button>
                    <span class="stage-title">{getPipelineStageMeta(row.stage).title}</span>
                    <InfoTooltip
                      text={getPipelineStageMeta(row.stage).description}
                      example={getPipelineStageMeta(row.stage).example}
                      label={`What ${getPipelineStageMeta(row.stage).title} does`}
                    />
                  </div>
                </td>
                <td>
                  <span
                    class={[
                      'compute-badge',
                      getPipelineStageMeta(row.stage).usesGpu ? 'badge-gpu' : 'badge-cpu',
                    ]}
                  >
                    {getPipelineStageMeta(row.stage).badgeLabel}
                  </span>
                </td>
                <td>{row.runs}</td>
                <td>{row.items_in} → {row.items_out}</td>
                <td class={row.errors > 0 ? 'err-cnt' : ''}>{row.errors}</td>
                <td>{formatDurationSeconds(row.avg_duration_ms)}</td>
              </tr>

              {#if expandedStage === row.stage}
                <tr class="drilldown-row">
                  <td colspan="6">
                    <div class="drilldown-box">
                      {#if stageLogsLoading === row.stage}
                        <div class="muted">
                          Loading recent {getPipelineStageMeta(row.stage).title} logs…
                        </div>
                      {:else if stageLogsError}
                        <div class="err-box">{stageLogsError}</div>
                      {:else if (stageLogsMap[row.stage] ?? []).length === 0}
                        <div class="muted">No log entries found for this stage.</div>
                      {:else}
                        <div class="logs-list">
                          {#each stageLogsMap[row.stage] ?? [] as log (log.id)}
                            <div class="log-entry">
                              <div class="log-meta">
                                <span class={['level-pill', `level-${log.level}`]}>
                                  {log.level}
                                </span>
                                <span class="muted">
                                  {new Date(log.created_at).toLocaleString()}
                                </span>
                                <span class="pill">
                                  {log.items_in} → {log.items_out} items
                                </span>
                                <span class="pill">
                                  {formatDurationSeconds(log.duration_ms)}
                                </span>
                                {#if log.source_url}
                                  <a
                                    href={log.source_url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    class="log-src-link"
                                    title={log.source_url}
                                  >{log.source_name || log.source_url}</a>
                                {/if}
                              </div>
                              <div class="log-msg">{log.message}</div>
                            </div>
                          {/each}
                        </div>
                      {/if}
                    </div>
                  </td>
                </tr>
              {/if}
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
          {#each health.recent_errors as e (e.id)}
            <div class="err-item">
              <div class="err-item-head">
                <span
                  class={[
                    'compute-badge',
                    getPipelineStageMeta(e.stage).usesGpu ? 'badge-gpu' : 'badge-cpu',
                  ]}
                >
                  {getPipelineStageMeta(e.stage).badgeLabel}
                </span>
                <strong>{getPipelineStageMeta(e.stage).title}</strong>
                <span class="muted">{new Date(e.created_at).toLocaleString()}</span>
              </div>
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
  .jobs-panel-active {
    border-color: rgba(56, 189, 248, 0.48);
    box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.15);
  }
  .jobs-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.65rem;
    margin-bottom: 0.65rem;
  }
  .jobs-head-left {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.55rem;
  }
  .jobs-head h3 {
    margin: 0;
    font-size: 1.02rem;
  }
  .btn-stop-all {
    background: rgba(251, 113, 133, 0.22);
    border-color: var(--rose);
    color: #ffe4e6;
    font-weight: 700;
    padding: 0.44rem 0.85rem;
  }
  .btn-stop-all:hover:not(:disabled) {
    background: rgba(251, 113, 133, 0.34);
  }
  .idle-note {
    margin: 0.2rem 0 0;
  }
  .active-jobs-list {
    display: flex;
    flex-direction: column;
    gap: 0.65rem;
  }
  .job-card {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 0.75rem 0.85rem;
    display: flex;
    flex-direction: column;
    gap: 0.42rem;
  }
  .job-card-running {
    border-color: rgba(56, 189, 248, 0.38);
  }
  .job-top-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
  }
  .job-title-wrap {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.48rem;
  }
  .job-timer {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.8rem;
    color: var(--accent);
    background: rgba(56, 189, 248, 0.12);
    padding: 0.12rem 0.48rem;
    border-radius: 999px;
  }
  .btn-stop-one {
    padding: 0.28rem 0.65rem;
    font-size: 0.8rem;
    font-weight: 600;
  }
  .job-step {
    font-size: 0.86rem;
    color: var(--text-primary);
  }
  .job-url {
    font-size: 0.78rem;
    word-break: break-all;
    color: var(--accent);
  }
  .progress-row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    margin-top: 0.15rem;
  }
  .progress-track {
    flex: 1;
    height: 7px;
    background: var(--bg-root);
    border-radius: 999px;
    overflow: hidden;
    border: 1px solid var(--border);
  }
  .progress-fill {
    height: 100%;
    background: linear-gradient(90deg, var(--accent-strong), var(--accent));
    transition: width 0.25s ease;
  }
  .progress-indeterminate {
    width: 38%;
    animation: pulse-bar 1.4s ease-in-out infinite alternate;
  }
  @keyframes pulse-bar {
    from {
      margin-left: 0%;
    }
    to {
      margin-left: 62%;
    }
  }
  .progress-nums {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.76rem;
    color: var(--text-secondary);
    white-space: nowrap;
  }
  .compute-badge {
    display: inline-flex;
    align-items: center;
    font-size: 0.69rem;
    font-weight: 700;
    letter-spacing: 0.03em;
    padding: 0.14rem 0.48rem;
    border-radius: 999px;
    white-space: nowrap;
  }
  .badge-gpu {
    color: #fde68a;
    background: rgba(251, 191, 36, 0.16);
    border: 1px solid rgba(251, 191, 36, 0.42);
  }
  .badge-cpu {
    color: var(--text-secondary);
    background: var(--bg-root);
    border: 1px solid var(--border);
  }
  .recent-jobs-details {
    margin-top: 0.75rem;
    border-top: 1px solid var(--border);
    padding-top: 0.6rem;
    font-size: 0.83rem;
  }
  .recent-jobs-details summary {
    cursor: pointer;
    color: var(--text-secondary);
    font-weight: 600;
  }
  .recent-jobs-list {
    display: flex;
    flex-direction: column;
    gap: 0.42rem;
    margin-top: 0.55rem;
  }
  .recent-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.5rem;
    padding: 0.45rem 0.6rem;
    background: var(--bg-elevated);
    border-radius: var(--radius-sm);
  }
  .recent-left {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.42rem;
  }
  .outcome-pill,
  .level-pill {
    font-size: 0.68rem;
    font-weight: 700;
    text-transform: uppercase;
    padding: 0.12rem 0.44rem;
    border-radius: 999px;
  }
  .outcome-completed,
  .level-info {
    color: var(--emerald);
    background: rgba(52, 211, 153, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.35);
  }
  .outcome-cancelled,
  .level-warn {
    color: var(--amber);
    background: rgba(251, 191, 36, 0.14);
    border: 1px solid rgba(251, 191, 36, 0.35);
  }
  .outcome-failed,
  .level-error {
    color: var(--rose);
    background: rgba(251, 113, 133, 0.14);
    border: 1px solid rgba(251, 113, 133, 0.4);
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
  .funnel-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 0.5rem;
    margin-bottom: 0.65rem;
  }
  .funnel-head h3 {
    margin: 0;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.86rem;
  }
  th,
  td {
    text-align: left;
    padding: 0.55rem 0.5rem;
    border-bottom: 1px solid var(--border);
  }
  .stage-row {
    cursor: pointer;
    transition: background 0.12s ease;
  }
  .stage-row:hover,
  .stage-row-open {
    background: var(--bg-elevated);
  }
  .stage-cell {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
  }
  .stage-expand-btn {
    padding: 0.1rem 0.38rem;
    font-size: 0.78rem;
    line-height: 1;
  }
  .stage-title {
    font-weight: 600;
  }
  .drilldown-row td {
    background: var(--bg-root);
    padding: 0.75rem;
  }
  .drilldown-box {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .logs-list {
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
    max-height: 340px;
    overflow-y: auto;
  }
  .log-entry {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 0.55rem 0.7rem;
    display: flex;
    flex-direction: column;
    gap: 0.28rem;
  }
  .log-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.45rem;
    font-size: 0.78rem;
  }
  .log-src-link {
    font-size: 0.78rem;
    word-break: break-all;
  }
  .log-msg {
    font-size: 0.83rem;
    color: var(--text-primary);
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
    flex-direction: column;
    gap: 0.35rem;
    font-size: 0.86rem;
  }
  .ps-row {
    flex-direction: row;
    flex-wrap: wrap;
    justify-content: space-between;
  }
  .err-item-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.48rem;
  }
  .err-box {
    color: var(--rose);
  }
</style>
