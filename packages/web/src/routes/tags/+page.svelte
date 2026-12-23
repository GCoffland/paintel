<script lang="ts">
  import { invalidate } from '$app/navigation';
  import TagsAndSourcesView from '$lib/components/TagsAndSourcesView.svelte';

  let { data } = $props();
</script>

<svelte:head>
  <title>Semantic Tags · paintel</title>
</svelte:head>

<TagsAndSourcesView
  section="tags"
  tags={data.tags}
  onTagsChanged={() => invalidate('paintel:tags')}
/>
