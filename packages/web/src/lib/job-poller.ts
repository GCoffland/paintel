export interface JobPollerController {
  setShouldPoll(shouldPoll: boolean): void;
  isRunning(): boolean;
  dispose(): void;
}

/**
 * Pure interval lifecycle controller for live job polling:
 * - Starts an interval only while `shouldPoll` is true.
 * - Guards async `onTick` execution with an `inFlight` mutex so slow network responses never stack.
 * - Tears down cleanly on `setShouldPoll(false)` or `dispose()`.
 */
export function createJobPollerController(params: {
  intervalMs: number;
  onTick: () => Promise<void> | void;
}): JobPollerController {
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let disposed = false;

  function stopTimer() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    setShouldPoll(shouldPoll: boolean): void {
      if (disposed) return;
      if (!shouldPoll) {
        stopTimer();
        return;
      }
      if (timer !== null) return;
      timer = setInterval(async () => {
        if (disposed || inFlight) return;
        inFlight = true;
        try {
          await params.onTick();
        } finally {
          inFlight = false;
        }
      }, params.intervalMs);
    },
    isRunning(): boolean {
      return timer !== null && !disposed;
    },
    dispose(): void {
      disposed = true;
      stopTimer();
    },
  };
}
