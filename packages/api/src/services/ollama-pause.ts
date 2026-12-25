import type { DbPoolLike } from '../db/pool.js';
import { readSystemSettingJson, writeSystemSettingJson } from '../db/pool.js';
import { throwIfAborted } from '../workers/job-manager.js';

export interface OllamaPauseState {
  paused: boolean;
  pause_until: string | null;
}

const OLLAMA_PAUSE_SETTING_KEY = 'ollama_pause_state';

/**
 * VRAM-preserving async pause latch for outgoing Ollama `/api/chat` and `/api/embed` calls.
 *
 * CRITICAL INVARIANT:
 * - NEVER sends `keep_alive: 0` or any model-unload request to Ollama.
 * - Outgoing `/api/chat` and `/api/embed` calls simply await `waitUntilUnpaused(signal)` in memory
 *   while Ollama keeps loaded models resident in GPU VRAM.
 * - Read-only `GET /api/ps` probes bypass this latch so `/api/health` continues showing loaded VRAM models.
 */
export class OllamaPauseController {
  private paused = false;
  private pauseUntil: string | null = null;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly waiters = new Set<() => void>();
  private readonly stateListeners = new Set<(paused: boolean) => void>();

  constructor(private readonly pool?: DbPoolLike) {}

  public onStateChange(listener: (paused: boolean) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  public async loadFromDb(): Promise<OllamaPauseState> {
    if (!this.pool) return this.getState();
    const stored = await readSystemSettingJson<Partial<OllamaPauseState> | null>(
      this.pool,
      OLLAMA_PAUSE_SETTING_KEY,
      null
    );
    if (!stored || typeof stored !== 'object' || !stored.paused) {
      this.applyInternalState(false, null, false);
      return this.getState();
    }

    const rawUntil =
      typeof stored.pause_until === 'string' && stored.pause_until.trim()
        ? stored.pause_until.trim()
        : null;
    if (rawUntil !== null) {
      const untilMs = Date.parse(rawUntil);
      if (!Number.isFinite(untilMs) || untilMs <= Date.now()) {
        this.applyInternalState(false, null, true);
        return this.getState();
      }
    }

    this.applyInternalState(true, rawUntil, false);
    return this.getState();
  }

  public isPaused(): boolean {
    this.checkAutoExpiry();
    return this.paused;
  }

  public getState(): OllamaPauseState {
    this.checkAutoExpiry();
    return {
      paused: this.paused,
      pause_until: this.pauseUntil,
    };
  }

  public getWaitingCount(): number {
    return this.waiters.size;
  }

  public async setPause(input: {
    paused: boolean;
    duration_mins?: number | null;
  }): Promise<OllamaPauseState> {
    if (!input.paused) {
      this.applyInternalState(false, null, false);
      await this.persistState();
      return this.getState();
    }

    let pauseUntilIso: string | null = null;
    if (
      input.duration_mins !== undefined &&
      input.duration_mins !== null &&
      Number.isFinite(input.duration_mins) &&
      input.duration_mins > 0
    ) {
      pauseUntilIso = new Date(Date.now() + input.duration_mins * 60_000).toISOString();
    }

    this.applyInternalState(true, pauseUntilIso, false);
    await this.persistState();
    return this.getState();
  }

  public async waitUntilUnpaused(signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    if (!this.isPaused()) return;

    await new Promise<void>((resolve, reject) => {
      const onRelease = () => {
        cleanup();
        resolve();
      };

      const onAbort = () => {
        cleanup();
        try {
          throwIfAborted(signal);
        } catch (err) {
          reject(err);
          return;
        }
        reject(new Error('Aborted while waiting on Ollama pause latch'));
      };

      const cleanup = () => {
        this.waiters.delete(onRelease);
        signal?.removeEventListener('abort', onAbort);
      };

      this.waiters.add(onRelease);
      signal?.addEventListener('abort', onAbort, { once: true });

      // Double-check in case pause expired right as listener registered
      if (!this.isPaused()) {
        onRelease();
      }
    });

    throwIfAborted(signal);
  }

  public dispose(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    this.releaseAllWaiters();
  }

  private checkAutoExpiry(): void {
    if (!this.paused || !this.pauseUntil) return;
    const untilMs = Date.parse(this.pauseUntil);
    if (!Number.isFinite(untilMs) || untilMs <= Date.now()) {
      this.applyInternalState(false, null, true);
    }
  }

  private scheduleExpiryTimer(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    if (!this.paused || !this.pauseUntil) return;

    const remainingMs = Date.parse(this.pauseUntil) - Date.now();
    if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
      this.paused = false;
      this.pauseUntil = null;
      this.releaseAllWaiters();
      this.notifyStateListeners();
      void this.persistState().catch(() => {});
      return;
    }

    // Add +1ms cushion for CLOCK_MONOTONIC vs CLOCK_REALTIME sub-ms phase offset,
    // and re-arm automatically if monotonic timer still fires ahead of wall-clock Date.now().
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      if (!this.paused || !this.pauseUntil) return;
      if (Date.parse(this.pauseUntil) <= Date.now()) {
        this.paused = false;
        this.pauseUntil = null;
        this.releaseAllWaiters();
        this.notifyStateListeners();
        void this.persistState().catch(() => {});
      } else {
        this.scheduleExpiryTimer();
      }
    }, Math.max(1, remainingMs + 1));
    this.expiryTimer.unref?.();
  }

  private applyInternalState(
    nextPaused: boolean,
    nextPauseUntil: string | null,
    persistAsync: boolean
  ): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }

    const prevPaused = this.paused;
    this.paused = nextPaused;
    this.pauseUntil = nextPaused ? nextPauseUntil : null;

    if (!this.paused) {
      this.releaseAllWaiters();
    } else if (this.pauseUntil) {
      this.scheduleExpiryTimer();
    }

    if (prevPaused !== this.paused) {
      this.notifyStateListeners();
    }

    if (persistAsync) {
      void this.persistState().catch(() => {});
    }
  }

  private releaseAllWaiters(): void {
    if (this.waiters.size === 0) return;
    const snapshot = Array.from(this.waiters);
    this.waiters.clear();
    for (const wake of snapshot) {
      wake();
    }
  }

  private notifyStateListeners(): void {
    for (const listener of Array.from(this.stateListeners)) {
      try {
        listener(this.paused);
      } catch {
        // ignore listener failure
      }
    }
  }

  private async persistState(): Promise<void> {
    if (!this.pool) return;
    await writeSystemSettingJson(this.pool, OLLAMA_PAUSE_SETTING_KEY, {
      paused: this.paused,
      pause_until: this.pauseUntil,
    });
  }
}
