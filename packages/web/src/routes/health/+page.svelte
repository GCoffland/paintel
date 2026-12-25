<script lang="ts">
  import SystemHealthView from '$lib/components/SystemHealthView.svelte';

  let { data } = $props();
</script>

<svelte:head>
  <title>System Health · paintel</title>
</svelte:head>

<SystemHealthView
  initialHealth={data.health}
  initialJobs={data.jobs}
  initialError={data.loadError}
/>
