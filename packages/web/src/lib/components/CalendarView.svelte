<script lang="ts">
  import {
    type CalendarOccurrence,
    type CalendarResponse,
    type UnscheduledEvent,
  } from '$lib/api/client.js';
  import {
    bucketOccurrencesByDateKey,
    buildMonthGrid,
    buildWeekGrid,
    formatShortTime,
    isLikedReaction,
  } from '$lib/ui-helpers.js';
  import {
    formatDateParamLocal,
    parseDateParamLocal,
    type CalendarMode,
  } from '$lib/url-state.js';

  interface Props {
    feedSlug: string;
    dateKey: string;
    mode: CalendarMode;
    calendar: CalendarResponse | null;
    errorMsg?: string | null;
    showUnscheduled?: boolean;
    onNavigate: (next: {
      dateKey: string;
      mode: CalendarMode;
      unscheduled: boolean;
    }) => void;
  }

  let {
    feedSlug,
    dateKey,
    mode,
    calendar,
    errorMsg = null,
    showUnscheduled = false,
    onNavigate,
  }: Props = $props();

  const anchorDate = $derived(parseDateParamLocal(dateKey));
  const grid = $derived(
    mode === 'month' ? buildMonthGrid(anchorDate) : buildWeekGrid(anchorDate)
  );
  const occurrences = $derived<CalendarOccurrence[]>(calendar?.occurrences ?? []);
  const unscheduled = $derived<UnscheduledEvent[]>(calendar?.unscheduled_events ?? []);
  const byDate = $derived(bucketOccurrencesByDateKey(occurrences));

  function shiftPeriod(dir: -1 | 1) {
    const d = new Date(anchorDate);
    if (mode === 'month') {
      d.setMonth(d.getMonth() + dir);
    } else {
      d.setDate(d.getDate() + dir * 7);
    }
    onNavigate({
      dateKey: formatDateParamLocal(d),
      mode,
      unscheduled: showUnscheduled,
    });
  }

  function goToday() {
    onNavigate({
      dateKey: formatDateParamLocal(new Date()),
      mode,
      unscheduled: showUnscheduled,
    });
  }

  function setMode(nextMode: CalendarMode) {
    if (nextMode === mode) return;
    onNavigate({
      dateKey,
      mode: nextMode,
      unscheduled: showUnscheduled,
    });
  }

  function toggleUnscheduled() {
    onNavigate({
      dateKey,
      mode,
      unscheduled: !showUnscheduled,
    });
  }
</script>

<section class="cal-wrap" data-feed={feedSlug}>
  <div class="cal-toolbar">
    <div class="nav-group">
      <button type="button" onclick={() => shiftPeriod(-1)}>◀ Prev</button>
      <button type="button" onclick={goToday}>Today</button>
      <button type="button" onclick={() => shiftPeriod(1)}>Next ▶</button>
      <h2 class="cal-heading">{grid.headerTitle}</h2>
    </div>

    <div class="mode-group">
      <button
        type="button"
        class={mode === 'week' ? 'btn-primary' : ''}
        onclick={() => setMode('week')}
      >
        Week
      </button>
      <button
        type="button"
        class={mode === 'month' ? 'btn-primary' : ''}
        onclick={() => setMode('month')}
      >
        Month
      </button>
    </div>
  </div>

  {#if errorMsg}
    <div class="err-banner">{errorMsg}</div>
  {/if}

  <div class="weekday-header">
    {#each ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as wd}
      <div>{wd}</div>
    {/each}
  </div>

  <div class={['cal-grid', mode === 'week' && 'week-grid']}>
    {#each grid.days as cell (cell.dateKey)}
      <div
        class={[
          'cal-cell',
          !cell.inCurrentMonth && 'outside-month',
          cell.isToday && 'today-cell',
        ]}
      >
        <div class="cell-head">
          <span class="day-num">{cell.dayNumber}</span>
          {#if (byDate.get(cell.dateKey)?.length ?? 0) > 0}
            <span class="cnt">{byDate.get(cell.dateKey)?.length ?? 0}</span>
          {/if}
        </div>
        <div class="cell-events">
          {#each byDate.get(cell.dateKey) ?? [] as ev}
            <div class={['ev-chip', isLikedReaction(ev.reaction) && 'ev-chip-liked']}>
              <div class="ev-top">
                <span class="ev-time">
                  {#if isLikedReaction(ev.reaction)}
                    <span class="ev-heart" title="Liked event">❤️</span>
                  {/if}
                  {#if ev.is_all_day}
                    All day
                  {:else}
                    {formatShortTime(ev.occurrence_start, ev.timezone)}
                  {/if}
                  {#if ev.is_recurring}↻{/if}
                </span>
                <a
                  class="ev-ics"
                  href={`/api/items/${ev.item_id}/calendar.ics`}
                  download={`paintel-event-${ev.item_id}.ics`}
                  title="Download .ics"
                >.ics</a>
              </div>
              <a
                class="ev-title"
                href={ev.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                {ev.title}
              </a>
              {#if ev.location_name}
                <div class="ev-loc">📍 {ev.location_name}</div>
              {/if}
            </div>
          {/each}
        </div>
      </div>
    {/each}
  </div>

  <!-- Collapsible Unscheduled Events Tray -->
  <div class="unscheduled-tray">
    <button
      type="button"
      class="tray-toggle"
      onclick={toggleUnscheduled}
    >
      <span>🗂 Unscheduled Events ({unscheduled.length})</span>
      <span>{showUnscheduled ? '▴' : '▾'}</span>
    </button>

    {#if showUnscheduled}
      <div class="tray-list">
        {#if unscheduled.length === 0}
          <p class="empty-msg">No unscheduled events in this feed.</p>
        {:else}
          {#each unscheduled as u}
            <div class="unsched-row">
              <div>
                {#if isLikedReaction(u.reaction)}
                  <span title="Liked event">❤️ </span>
                {/if}
                <a href={u.url} target="_blank" rel="noopener noreferrer" class="unsched-title">
                  {u.title}
                </a>
                {#if u.location_name}
                  <span class="unsched-loc"> · 📍 {u.location_name}</span>
                {/if}
              </div>
              <div class="unsched-tags">
                {#each u.tags as t}
                  <span class="pill pill-tag">#{t}</span>
                {/each}
              </div>
            </div>
          {/each}
        {/if}
      </div>
    {/if}
  </div>
</section>

<style>
  .cal-wrap {
    display: flex;
    flex-direction: column;
    gap: 0.8rem;
  }
  .cal-toolbar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.6rem;
  }
  .nav-group,
  .mode-group {
    display: flex;
    align-items: center;
    gap: 0.45rem;
  }
  .cal-heading {
    margin: 0 0 0 0.5rem;
    font-size: 1.12rem;
  }
  .weekday-header {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    text-align: center;
    font-size: 0.76rem;
    font-weight: 700;
    color: var(--text-muted);
    text-transform: uppercase;
  }
  .cal-grid {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    gap: 0.38rem;
  }
  .cal-cell {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    min-height: 115px;
    padding: 0.4rem;
    display: flex;
    flex-direction: column;
    gap: 0.32rem;
  }
  .week-grid .cal-cell {
    min-height: 280px;
  }
  .cal-cell.outside-month {
    opacity: 0.45;
  }
  .cal-cell.today-cell {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 1px rgba(56, 189, 248, 0.3);
  }
  .cell-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 0.78rem;
  }
  .day-num {
    font-weight: 700;
  }
  .cnt {
    font-size: 0.68rem;
    color: var(--accent);
  }
  .cell-events {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    overflow-y: auto;
    max-height: 220px;
  }
  .ev-chip {
    background: var(--bg-elevated);
    border-left: 3px solid var(--accent);
    border-radius: 4px;
    padding: 0.28rem 0.38rem;
    font-size: 0.75rem;
  }
  .ev-chip-liked {
    border-left-color: var(--rose);
  }
  .ev-heart {
    margin-right: 0.15rem;
  }
  .ev-top {
    display: flex;
    justify-content: space-between;
    color: var(--amber);
    font-size: 0.68rem;
    font-weight: 600;
  }
  .ev-ics {
    color: var(--text-muted);
  }
  .ev-title {
    display: block;
    color: var(--text-primary);
    font-weight: 600;
    line-height: 1.25;
    margin-top: 0.1rem;
  }
  .ev-loc {
    color: var(--text-secondary);
    font-size: 0.68rem;
    margin-top: 0.1rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .unscheduled-tray {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    overflow: hidden;
  }
  .tray-toggle {
    width: 100%;
    display: flex;
    justify-content: space-between;
    align-items: center;
    border: none;
    border-radius: 0;
    padding: 0.7rem 1rem;
    font-weight: 600;
  }
  .tray-list {
    padding: 0.7rem 1rem;
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .unsched-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.4rem;
    padding-bottom: 0.45rem;
    border-bottom: 1px solid rgba(37, 48, 66, 0.5);
  }
  .unsched-loc,
  .empty-msg {
    color: var(--text-secondary);
    font-size: 0.85rem;
  }
  .err-banner {
    background: rgba(251, 113, 133, 0.12);
    border: 1px solid var(--rose);
    color: var(--rose);
    padding: 0.6rem 0.85rem;
    border-radius: var(--radius-sm);
  }
</style>
