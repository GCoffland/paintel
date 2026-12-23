<script lang="ts">
  import { onMount } from 'svelte';
  import 'leaflet/dist/leaflet.css';
  import { type MapPin, type MapResponse } from '$lib/api/client.js';

  interface Props {
    feedSlug: string;
    mapData: MapResponse | null;
    errorMsg?: string | null;
    urlRadiusMiles?: number | null;
    onRadiusCommit?: (radius: number) => void;
  }

  let {
    feedSlug,
    mapData,
    errorMsg = null,
    urlRadiusMiles = null,
    onRadiusCommit,
  }: Props = $props();

  let mapContainer: HTMLDivElement | null = null;
  let leafletMod: typeof import('leaflet') | null = null;
  let mapInstance: import('leaflet').Map | null = null;
  let layerGroup: import('leaflet').LayerGroup | null = null;

  let draftRadius = $state<number | null>(null);
  let lastSyncedKey = $state('');

  $effect(() => {
    const syncKey = `${feedSlug}:${urlRadiusMiles ?? ''}:${mapData?.radius_miles ?? ''}`;
    if (syncKey !== lastSyncedKey) {
      lastSyncedKey = syncKey;
      draftRadius = urlRadiusMiles ?? mapData?.radius_miles ?? null;
    }
  });

  function escapeHtml(s: string): string {
    return s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function renderLayers() {
    if (!leafletMod || !mapInstance || !layerGroup || !mapData) return;
    const L = leafletMod;
    layerGroup.clearLayers();

    const centerLat = mapData.center_lat ?? mapData.pins[0]?.lat ?? 39.8283;
    const centerLng = mapData.center_lng ?? mapData.pins[0]?.lng ?? -98.5795;

    const activeRadius = draftRadius ?? urlRadiusMiles ?? mapData.radius_miles;
    if (mapData.center_lat !== null && mapData.center_lng !== null && activeRadius) {
      const circle = L.circle([mapData.center_lat, mapData.center_lng], {
        radius: activeRadius * 1609.344,
        color: '#38bdf8',
        weight: 2,
        fillColor: '#38bdf8',
        fillOpacity: 0.08,
        dashArray: '6 4',
      });
      circle.addTo(layerGroup);
    }

    const boundsPoints: Array<[number, number]> = [];
    if (mapData.center_lat !== null && mapData.center_lng !== null) {
      boundsPoints.push([mapData.center_lat, mapData.center_lng]);
    }

    for (const pin of mapData.pins as MapPin[]) {
      const probPct = Math.round(pin.probability * 100);
      const color =
        probPct >= 75 ? '#34d399' : probPct >= 50 ? '#38bdf8' : '#a78bfa';

      const marker = L.circleMarker([pin.lat, pin.lng], {
        radius: pin.approx_location ? 9 : 7,
        color,
        weight: pin.approx_location ? 1.5 : 2,
        dashArray: pin.approx_location ? '3 3' : undefined,
        fillColor: color,
        fillOpacity: pin.approx_location ? 0.45 : 0.85,
      });

      const imgHtml = pin.image_url
        ? `<img src="${escapeHtml(pin.image_url)}" referrerpolicy="no-referrer" style="max-width:180px;max-height:110px;border-radius:6px;display:block;margin:6px 0;" />`
        : '';
      const approxNote = pin.approx_location ? ' <em>(approx region)</em>' : '';
      marker.bindPopup(
        `<div style="min-width:180px;">
          <div style="font-size:11px;color:#98a6ba;text-transform:uppercase;">${escapeHtml(pin.entity_type)} · ${probPct}%</div>
          <a href="${escapeHtml(pin.url)}" target="_blank" rel="noopener noreferrer" style="font-weight:700;color:#38bdf8;">${escapeHtml(pin.title)}</a>
          ${imgHtml}
          <div style="font-size:12px;color:#e6edf5;">${escapeHtml(pin.location_name || '')}${approxNote}</div>
        </div>`
      );
      marker.addTo(layerGroup);
      boundsPoints.push([pin.lat, pin.lng]);
    }

    if (boundsPoints.length > 1) {
      mapInstance.fitBounds(boundsPoints, { padding: [32, 32], maxZoom: 13 });
    } else if (mapData.center_lat !== null && mapData.center_lng !== null) {
      mapInstance.setView([centerLat, centerLng], 11);
    } else if (boundsPoints.length === 1) {
      mapInstance.setView(boundsPoints[0], 12);
    } else {
      mapInstance.setView([centerLat, centerLng], 4);
    }
  }

  onMount(() => {
    let disposed = false;
    void (async () => {
      const mod = await import('leaflet');
      if (disposed || !mapContainer) return;
      const L = (mod.default ?? mod) as typeof import('leaflet');
      leafletMod = L;
      mapInstance = L.map(mapContainer, {
        center: [39.8283, -98.5795],
        zoom: 4,
      });
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; OpenStreetMap contributors',
        maxZoom: 19,
      }).addTo(mapInstance);
      layerGroup = L.layerGroup().addTo(mapInstance);
      renderLayers();
    })();

    return () => {
      disposed = true;
      if (mapInstance) {
        mapInstance.remove();
        mapInstance = null;
      }
    };
  });

  $effect(() => {
    void feedSlug;
    void mapData;
    void draftRadius;
    renderLayers();
  });
</script>

<section class="map-wrap" data-feed={feedSlug}>
  <div class="map-bar">
    <div>
      <strong>Nearby Hotspots</strong>
      {#if mapData?.center_name}
        <span class="sub"> · Center: {mapData.center_name}</span>
      {/if}
      <span class="sub"> · {mapData?.pins.length ?? 0} geotagged items</span>
    </div>

    {#if mapData?.center_lat !== null && mapData?.center_lat !== undefined}
      <label class="radius-slider">
        <span>Radius preview: <strong>{draftRadius ?? urlRadiusMiles ?? mapData?.radius_miles ?? 20} mi</strong></span>
        <input
          type="range"
          min="1"
          max="100"
          step="1"
          value={draftRadius ?? urlRadiusMiles ?? mapData?.radius_miles ?? 20}
          oninput={(e) => {
            draftRadius = Number((e.currentTarget as HTMLInputElement).value);
          }}
          onchange={(e) => {
            const val = Number((e.currentTarget as HTMLInputElement).value);
            draftRadius = val;
            onRadiusCommit?.(val);
          }}
        />
      </label>
    {/if}
  </div>

  {#if errorMsg}
    <div class="err-banner">{errorMsg}</div>
  {/if}

  <div class="map-canvas paintel-dark-tiles" bind:this={mapContainer}></div>
</section>

<style>
  .map-wrap {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  .map-bar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 0.7rem 1rem;
  }
  .sub {
    color: var(--text-secondary);
    font-size: 0.85rem;
  }
  .radius-slider {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    font-size: 0.84rem;
  }
  .radius-slider input {
    width: 140px;
  }
  .map-canvas {
    width: 100%;
    height: 560px;
    border-radius: var(--radius-md);
    border: 1px solid var(--border);
    overflow: hidden;
  }
  .err-banner {
    color: var(--rose);
    padding: 0.5rem;
  }
</style>
