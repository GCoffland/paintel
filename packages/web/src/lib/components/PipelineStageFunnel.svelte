<script lang="ts">
  import {
    createPaintelClient,
    type HealthData,
    type PipelineStageLogItem,
  } from '$lib/api/client.js';
  import {
    formatDurationSeconds,
    getPipelineStageMeta,
  } from '$lib/pipeline-stages.js';
  import InfoTooltip from './InfoTooltip.svelte';

  interface Props {
    health: HealthData;
  }

  let { health }: Props = $props();
  const client = createPaintelClient();

  let expandedStage = $state<string | null>(null);
  let stageLogsMap = $state<Record<string, PipelineStageLogItem[]>>({});
  let stageLogsLoading = $state<string | null>(null);
  let stageLogsError = $state<string | null>(null);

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
</script>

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

<style>
  .panel {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 0.95rem 1.05rem;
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
  .level-pill {
    font-size: 0.68rem;
    font-weight: 700;
    text-transform: uppercase;
    padding: 0.12rem 0.44rem;
    border-radius: 999px;
  }
  .level-info {
    color: var(--emerald);
    background: rgba(52, 211, 153, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.35);
  }
  .level-warn {
    color: var(--amber);
    background: rgba(251, 191, 36, 0.14);
    border: 1px solid rgba(251, 191, 36, 0.35);
  }
  .level-error {
    color: var(--rose);
    background: rgba(251, 113, 133, 0.14);
    border: 1px solid rgba(251, 113, 133, 0.4);
  }
  .err-list {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .err-item {
    background: var(--bg-elevated);
    padding: 0.6rem 0.75rem;
    border-radius: var(--radius-sm);
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
    font-size: 0.86rem;
  }
  .err-item-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.48rem;
  }
  .muted {
    font-size: 0.8rem;
    color: var(--text-secondary);
  }
  .err-box {
    color: var(--rose);
  }
</style>
