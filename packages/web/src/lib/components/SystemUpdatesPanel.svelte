<script lang="ts">
  import { invalidate } from '$app/navigation';
  import {
    createPaintelClient,
    type PackageUpdateInfo,
    type SystemUpdatesResponse,
    type WebUpdaterResponse,
  } from '$lib/api/client.js';
  import {
    formatUpdateButtonLabel,
    formatVersionTransitionText,
  } from '$lib/update-ui-helpers.js';

  interface Props {
    onToast?: (msg: string) => void;
    onError?: (msg: string) => void;
    onUpdatesCompleted?: () => void;
  }

  let { onToast, onError, onUpdatesCompleted }: Props = $props();

  const client = createPaintelClient();

  let backendSnap = $state<SystemUpdatesResponse | null>(null);
  let frontendSnap = $state<WebUpdaterResponse | null>(null);
  let checking = $state(false);
  let applyingBackend = $state(false);
  let applyingFrontend = $state(false);
  let backendStartVer = $state<string | null>(null);
  let frontendStartVer = $state<string | null>(null);
  let initialChecked = $state(false);

  const backendInfo = $derived<PackageUpdateInfo | null>(backendSnap?.backend ?? null);
  const frontendInfo = $derived<PackageUpdateInfo | null>(frontendSnap?.frontend ?? null);

  const backendBusy = $derived(
    applyingBackend || backendInfo?.last_operation?.state === 'running'
  );
  const frontendBusy = $derived(
    applyingFrontend || frontendInfo?.last_operation?.state === 'running'
  );

  const aptRepoUrl = $derived(
    backendSnap?.apt_repo_url ?? frontendSnap?.apt_repo_url ?? null
  );
  const lastCheckedIso = $derived(
    backendSnap?.checked_at ?? frontendSnap?.checked_at ?? null
  );
  const checkWarning = $derived(
    backendSnap?.check_error ?? frontendSnap?.check_error ?? null
  );

  async function checkUpdates(refresh = false, silent = false) {
    if (!silent) checking = true;
    try {
      const [bRes, fRes] = await Promise.allSettled([
        client.getSystemUpdates(refresh),
        client.getWebUpdates(refresh),
      ]);

      if (bRes.status === 'fulfilled') {
        backendSnap = bRes.value;
        if (applyingBackend) {
          const op = bRes.value.backend.last_operation;
          const verChanged =
            backendStartVer !== null &&
            bRes.value.backend.current_version !== backendStartVer;
          if (verChanged || op?.state === 'succeeded') {
            applyingBackend = false;
            backendStartVer = null;
            onToast?.(
              `Backend updated to ${bRes.value.backend.current_version}.`
            );
            onUpdatesCompleted?.();
            await invalidate('paintel:health');
          } else if (op?.state === 'failed') {
            applyingBackend = false;
            backendStartVer = null;
            onError?.(op.message ?? 'Backend APT upgrade failed.');
          }
        }
      }

      if (fRes.status === 'fulfilled') {
        frontendSnap = fRes.value;
        if (applyingFrontend) {
          const op = fRes.value.frontend.last_operation;
          const verChanged =
            frontendStartVer !== null &&
            fRes.value.frontend.current_version !== frontendStartVer;
          if (verChanged || op?.state === 'succeeded') {
            applyingFrontend = false;
            frontendStartVer = null;
            onToast?.(
              `Frontend updated to ${fRes.value.frontend.current_version} — reloading UI…`
            );
            if (typeof window !== 'undefined' && verChanged) {
              setTimeout(() => {
                window.location.reload();
              }, 900);
            }
          } else if (op?.state === 'failed') {
            applyingFrontend = false;
            frontendStartVer = null;
            onError?.(op.message ?? 'Frontend APT upgrade failed.');
          }
        }
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('paintel:updates-changed'));
      }
    } finally {
      if (!silent) checking = false;
    }
  }

  async function handleApplyBackend() {
    if (!backendInfo) return;
    backendStartVer = backendInfo.current_version;
    applyingBackend = true;
    try {
      const ack = await client.applyBackendUpdate();
      onToast?.(ack.message);
    } catch (err) {
      applyingBackend = false;
      backendStartVer = null;
      onError?.((err as Error).message);
    }
  }

  async function handleApplyFrontend() {
    if (!frontendInfo) return;
    frontendStartVer = frontendInfo.current_version;
    applyingFrontend = true;
    try {
      const ack = await client.applyFrontendUpdate();
      onToast?.(ack.message);
    } catch (err) {
      applyingFrontend = false;
      frontendStartVer = null;
      onError?.((err as Error).message);
    }
  }

  $effect(() => {
    if (!initialChecked) {
      initialChecked = true;
      void checkUpdates(false, false);
    }
  });

  // Poll every 2 seconds while either service is running an APT upgrade (tolerating brief service restart blips)
  $effect(() => {
    if (!backendBusy && !frontendBusy) return;
    const timer = setInterval(() => {
      void checkUpdates(true, true);
    }, 2_000);
    return () => {
      clearInterval(timer);
    };
  });
</script>

<section class="panel updates-panel">
  <div class="panel-head">
    <div>
      <h3>📦 Software Updates (Signed APT Repository)</h3>
      <div class="sub">
        {#if aptRepoUrl}
          Repository: <code>{aptRepoUrl}</code>
        {/if}
        {#if lastCheckedIso}
          · Checked {new Date(lastCheckedIso).toLocaleTimeString()}
        {/if}
      </div>
    </div>
    <button
      type="button"
      disabled={checking || backendBusy || frontendBusy}
      onclick={() => checkUpdates(true, false)}
    >
      {checking ? 'Checking…' : '↻ Check for Updates'}
    </button>
  </div>

  {#if checkWarning}
    <div class="warn-note">
      Could not reach APT Packages index: {checkWarning}
    </div>
  {/if}

  <div class="cards-grid">
    <!-- Backend (paintel-api) -->
    <div class={['upd-card', backendInfo?.update_available && 'upd-available']}>
      <div class="upd-top">
        <div>
          <div class="pkg-title">
            <strong>Backend Service</strong>
            <code>paintel-api</code>
          </div>
          <div class="ver-line">
            {#if backendInfo?.update_available && backendInfo.target_version}
              <span class="ver-from">{backendInfo.current_version}</span>
              <span class="ver-arrow">→</span>
              <span class="ver-to">{backendInfo.target_version}</span>
            {:else}
              <span class="ver-cur">{formatVersionTransitionText(backendInfo)}</span>
            {/if}
          </div>
        </div>

        {#if backendBusy}
          <span class="status-pill pill-running">Updating…</span>
        {:else if backendInfo?.update_available}
          <span class="status-pill pill-avail">Update Available</span>
        {:else if backendInfo}
          <span class="status-pill pill-ok">Up to Date</span>
        {/if}
      </div>

      {#if backendInfo && !backendInfo.deb_managed}
        <div class="sub">Running outside dpkg/APT (development mode).</div>
      {:else if backendInfo && !backendInfo.updater_ready}
        <div class="sub">systemd updater unit not active on backend host yet.</div>
      {/if}

      {#if backendInfo?.last_operation?.message && (backendBusy || backendInfo.last_operation.state === 'failed')}
        <div class={['op-msg', backendInfo.last_operation.state === 'failed' && 'op-err']}>
          {backendInfo.last_operation.message}
        </div>
      {/if}

      <button
        type="button"
        class={[backendInfo?.update_available && backendInfo.updater_ready && 'btn-primary']}
        disabled={
          !backendInfo ||
          !backendInfo.update_available ||
          !backendInfo.deb_managed ||
          !backendInfo.updater_ready ||
          backendBusy
        }
        onclick={handleApplyBackend}
      >
        {formatUpdateButtonLabel('Backend', backendInfo, backendBusy)}
      </button>
    </div>

    <!-- Frontend (paintel-web) -->
    <div class={['upd-card', frontendInfo?.update_available && 'upd-available']}>
      <div class="upd-top">
        <div>
          <div class="pkg-title">
            <strong>Frontend Web UI</strong>
            <code>paintel-web</code>
          </div>
          <div class="ver-line">
            {#if frontendInfo?.update_available && frontendInfo.target_version}
              <span class="ver-from">{frontendInfo.current_version}</span>
              <span class="ver-arrow">→</span>
              <span class="ver-to">{frontendInfo.target_version}</span>
            {:else}
              <span class="ver-cur">{formatVersionTransitionText(frontendInfo)}</span>
            {/if}
          </div>
        </div>

        {#if frontendBusy}
          <span class="status-pill pill-running">Updating…</span>
        {:else if frontendInfo?.update_available}
          <span class="status-pill pill-avail">Update Available</span>
        {:else if frontendInfo}
          <span class="status-pill pill-ok">Up to Date</span>
        {/if}
      </div>

      {#if frontendInfo && !frontendInfo.deb_managed}
        <div class="sub">Running outside dpkg/APT (development mode).</div>
      {:else if frontendInfo && !frontendInfo.updater_ready}
        <div class="sub">systemd updater unit not active on web host yet.</div>
      {/if}

      {#if frontendInfo?.last_operation?.message && (frontendBusy || frontendInfo.last_operation.state === 'failed')}
        <div class={['op-msg', frontendInfo.last_operation.state === 'failed' && 'op-err']}>
          {frontendInfo.last_operation.message}
        </div>
      {/if}

      <button
        type="button"
        class={[frontendInfo?.update_available && frontendInfo.updater_ready && 'btn-primary']}
        disabled={
          !frontendInfo ||
          !frontendInfo.update_available ||
          !frontendInfo.deb_managed ||
          !frontendInfo.updater_ready ||
          frontendBusy
        }
        onclick={handleApplyFrontend}
      >
        {formatUpdateButtonLabel('Frontend', frontendInfo, frontendBusy)}
      </button>
    </div>
  </div>
</section>

<style>
  .panel {
    background: var(--bg-surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 1.1rem;
    display: flex;
    flex-direction: column;
    gap: 0.9rem;
  }
  .panel-head {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
  }
  .panel-head h3 {
    margin: 0 0 0.2rem;
    font-size: 1rem;
  }
  .sub {
    font-size: 0.8rem;
    color: var(--text-secondary);
  }
  .cards-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
    gap: 0.85rem;
  }
  .upd-card {
    background: var(--bg-elevated);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 0.95rem;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 0.75rem;
  }
  .upd-card.upd-available {
    border-color: rgba(56, 189, 248, 0.55);
    background: rgba(56, 189, 248, 0.06);
  }
  .upd-top {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 0.65rem;
  }
  .pkg-title {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    margin-bottom: 0.3rem;
  }
  .pkg-title code,
  .sub code {
    font-size: 0.75rem;
    color: var(--text-muted);
    background: var(--bg-root);
    padding: 0.1rem 0.38rem;
    border-radius: 4px;
  }
  .ver-line {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.88rem;
  }
  .ver-from {
    color: var(--text-secondary);
  }
  .ver-arrow {
    color: var(--accent);
    font-weight: 700;
  }
  .ver-to {
    color: var(--emerald);
    font-weight: 700;
  }
  .ver-cur {
    color: var(--text-secondary);
    font-size: 0.82rem;
  }
  .status-pill {
    font-size: 0.72rem;
    font-weight: 700;
    padding: 0.18rem 0.52rem;
    border-radius: 999px;
    white-space: nowrap;
  }
  .pill-avail {
    background: rgba(56, 189, 248, 0.18);
    border: 1px solid rgba(56, 189, 248, 0.45);
    color: var(--accent);
  }
  .pill-ok {
    background: rgba(52, 211, 153, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.38);
    color: var(--emerald);
  }
  .pill-running {
    background: rgba(251, 191, 36, 0.16);
    border: 1px solid rgba(251, 191, 36, 0.45);
    color: var(--amber);
  }
  .warn-note {
    font-size: 0.82rem;
    color: var(--amber);
    background: rgba(251, 191, 36, 0.1);
    border: 1px solid rgba(251, 191, 36, 0.35);
    padding: 0.45rem 0.7rem;
    border-radius: var(--radius-sm);
  }
  .op-msg {
    font-size: 0.78rem;
    color: var(--text-secondary);
  }
  .op-msg.op-err {
    color: var(--rose);
  }
</style>
