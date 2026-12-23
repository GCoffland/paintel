<script lang="ts">
  import { goto } from '$app/navigation';
  import CalendarView from '$lib/components/CalendarView.svelte';
  import { buildCalendarUrl, type CalendarMode } from '$lib/url-state.js';

  let { data } = $props();

  const selectedFeed = $derived(
    data.feeds.find((f) => f.slug === data.feedSlug) ?? null
  );

  async function handleCalendarNavigate(next: {
    dateKey: string;
    mode: CalendarMode;
    unscheduled: boolean;
  }) {
    const href = buildCalendarUrl({
      feedSlug: data.feedSlug,
      dateKey: next.dateKey,
      mode: next.mode,
      unscheduled: next.unscheduled,
    });
    await goto(href, {
      replaceState: false,
      noScroll: true,
      keepFocus: true,
    });
  }
</script>

<svelte:head>
  <title>{selectedFeed ? `${selectedFeed.name} · Calendar` : 'Calendar'} · paintel</title>
</svelte:head>

<CalendarView
  feedSlug={data.feedSlug}
  dateKey={data.dateKey}
  mode={data.mode}
  calendar={data.calendar}
  errorMsg={data.loadError}
  showUnscheduled={data.showUnscheduled}
  onNavigate={handleCalendarNavigate}
/>
