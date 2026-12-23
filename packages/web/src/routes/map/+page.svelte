<script lang="ts">
  import { goto } from '$app/navigation';
  import MapView from '$lib/components/MapView.svelte';

  let { data } = $props();

  const selectedFeed = $derived(
    data.feeds.find((f) => f.slug === data.feedSlug) ?? null
  );

  async function handleRadiusCommit(radius: number) {
    const qs = new URLSearchParams();
    if (data.feedSlug) qs.set('feed', data.feedSlug);
    qs.set('radius', String(radius));
    await goto(`/map?${qs.toString()}`, {
      replaceState: false,
      noScroll: true,
      keepFocus: true,
    });
  }
</script>

<svelte:head>
  <title>{selectedFeed ? `${selectedFeed.name} · Hotspots Map` : 'Hotspots Map'} · paintel</title>
</svelte:head>

<MapView
  feedSlug={data.feedSlug}
  mapData={data.mapData}
  errorMsg={data.loadError}
  urlRadiusMiles={data.urlRadiusMiles}
  onRadiusCommit={handleRadiusCommit}
/>
