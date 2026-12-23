<script lang="ts">
  import { invalidateAll } from '$app/navigation';
</script>

<div class="empty-hero">
  <h2>Connecting to paintel-api…</h2>
  <p>Unable to load feeds from the backend API. Verify paintel-api is running and retry.</p>
  <button type="button" class="btn-primary" onclick={() => invalidateAll()}>
    ↻ Retry Connection
  </button>
</div>

<style>
  .empty-hero {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: 2.2rem;
    text-align: center;
  }
  .empty-hero p {
    color: var(--text-secondary);
    margin-bottom: 1.1rem;
  }
</style>
