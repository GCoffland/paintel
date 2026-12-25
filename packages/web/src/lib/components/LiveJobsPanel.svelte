<script lang="ts">
  import type { JobsListResponse } from '$lib/api/client.js';
  import {
    formatDurationSeconds,
    formatLiveElapsed,
    shouldAutoPollJobs,
  } from '$lib/pipeline-stages.js';

  interface Props {
    jobs: JobsListResponse;
    nowMs: number;
    stoppingIds: Record<string, boolean>;
    stoppingAll: boolean;
    onStopJob: (jobId: string) => void;
    onStopAll: () => void;
  }

  let {
    jobs,
    nowMs,
    stoppingIds,
    stoppingAll,
    onStopJob,
    onStopAll,
  }: Props = $props();

  const hasActiveOrQueued = $derived(shouldAutoPollJobs(jobs));

  function jobProgressPct(job: JobsListResponse['active'][number]): number | null {
    if (!job.progress_total || job.progress_total <= 0) return null;
    return Math.min(100, Math.round((job.progress_current / job.progress_total) * 100));
  }

  function isJobStopping(job: JobsListResponse['active'][number]): boolean {
    return job.status === 'cancelling' || Boolean(stoppingIds[job.job_id]);
  }
</script>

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
        onclick={onStopAll}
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
              <span class={['compute-badge', job.lane === 'gpu' || job.uses_gpu ? 'badge-gpu' : 'badge-cpu']}>
                {job.lane === 'gpu' || job.uses_gpu ? 'GPU Lane' : 'IO Lane'}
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
              onclick={() => onStopJob(job.job_id)}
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
              <span class={['compute-badge', q.lane === 'gpu' || q.uses_gpu ? 'badge-gpu' : 'badge-cpu']}>
                {q.lane === 'gpu' || q.uses_gpu ? 'GPU Lane' : 'IO Lane'}
              </span>
              <strong>{q.label}</strong>
            </div>

            <button
              type="button"
              class="btn-danger btn-stop-one"
              disabled={Boolean(stoppingIds[q.job_id])}
              onclick={() => onStopJob(q.job_id)}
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
              <span class={['compute-badge', rec.lane === 'gpu' || rec.uses_gpu ? 'badge-gpu' : 'badge-cpu']}>
                {rec.lane === 'gpu' || rec.uses_gpu ? 'GPU Lane' : 'IO Lane'}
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

<style>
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
  .outcome-pill {
    font-size: 0.68rem;
    font-weight: 700;
    text-transform: uppercase;
    padding: 0.12rem 0.44rem;
    border-radius: 999px;
  }
  .outcome-completed {
    color: var(--emerald);
    background: rgba(52, 211, 153, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.35);
  }
  .outcome-cancelled {
    color: var(--amber);
    background: rgba(251, 191, 36, 0.14);
    border: 1px solid rgba(251, 191, 36, 0.35);
  }
  .outcome-failed {
    color: var(--rose);
    background: rgba(251, 113, 133, 0.14);
    border: 1px solid rgba(251, 113, 133, 0.4);
  }
  .muted {
    font-size: 0.8rem;
    color: var(--text-secondary);
  }
</style>
