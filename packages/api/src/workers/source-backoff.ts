export const MAX_RETRY_BACKOFF_MINS = 360;
export const MAX_BACKOFF_EXPONENT = 6;
export const AUTO_PAUSE_MIN_FAILURES = 6;
export const AUTO_PAUSE_MIN_SPAN_MS = 24 * 60 * 60 * 1000;

export function resolveEffectivePollIntervalMins(
  pollIntervalMins: number | null | undefined,
  globalDefaultMins: number
): number {
  const safeGlobal =
    Number.isFinite(globalDefaultMins) && globalDefaultMins >= 1
      ? Math.round(globalDefaultMins)
      : 180;
  if (
    pollIntervalMins === null ||
    pollIntervalMins === undefined ||
    !Number.isFinite(pollIntervalMins) ||
    pollIntervalMins < 1
  ) {
    return safeGlobal;
  }
  return Math.round(pollIntervalMins);
}

/**
 * Computes the minutes required since `last_polled_at` before a source is eligible for polling.
 * - Healthy sources (`consecutiveFailures <= 0`): `effective_interval`
 * - Failing sources (`consecutiveFailures >= 1`):
 *   `LEAST(360, effective_interval * power(2, LEAST(consecutive_failures, 6)))`
 */
export function computePollDelayMinutes(
  pollIntervalMins: number | null | undefined,
  globalDefaultMins: number,
  consecutiveFailures: number
): number {
  const effectiveInterval = resolveEffectivePollIntervalMins(pollIntervalMins, globalDefaultMins);
  if (!Number.isFinite(consecutiveFailures) || consecutiveFailures <= 0) {
    return effectiveInterval;
  }
  const exp = Math.min(Math.max(1, Math.trunc(consecutiveFailures)), MAX_BACKOFF_EXPONENT);
  return Math.min(MAX_RETRY_BACKOFF_MINS, effectiveInterval * Math.pow(2, exp));
}

export interface SourceFailureBackoffOutcome {
  consecutiveFailures: number;
  firstFailingAt: string;
  effectiveIntervalMins: number;
  retryDelayMins: number;
  failureSpanMs: number;
  shouldAutoPause: boolean;
}

/**
 * Evaluates exponential retry backoff + 24-hour minimum failure span before auto-pausing:
 * - Preserves `first_failing_at = COALESCE(first_failing_at, NOW())`
 * - Increments `consecutive_failures`
 * - Only sets `shouldAutoPause = true` when BOTH `consecutive_failures >= 6`
 *   AND `(now - first_failing_at) >= 24 hours`.
 */
export function evaluateSourceFailureBackoff(params: {
  pollIntervalMins: number | null | undefined;
  globalDefaultMins: number;
  prevConsecutiveFailures: number;
  prevFirstFailingAt: string | Date | null | undefined;
  now?: Date;
}): SourceFailureBackoffOutcome {
  const now = params.now ?? new Date();
  const consecutiveFailures = Math.max(0, Math.trunc(params.prevConsecutiveFailures || 0)) + 1;

  let firstFailingMs = now.getTime();
  if (params.prevFirstFailingAt) {
    const parsed =
      params.prevFirstFailingAt instanceof Date
        ? params.prevFirstFailingAt.getTime()
        : Date.parse(params.prevFirstFailingAt);
    if (Number.isFinite(parsed)) {
      firstFailingMs = parsed;
    }
  }

  const firstFailingAt = new Date(firstFailingMs).toISOString();
  const effectiveIntervalMins = resolveEffectivePollIntervalMins(
    params.pollIntervalMins,
    params.globalDefaultMins
  );
  const retryDelayMins = computePollDelayMinutes(
    params.pollIntervalMins,
    params.globalDefaultMins,
    consecutiveFailures
  );
  const failureSpanMs = Math.max(0, now.getTime() - firstFailingMs);
  const shouldAutoPause =
    consecutiveFailures >= AUTO_PAUSE_MIN_FAILURES && failureSpanMs >= AUTO_PAUSE_MIN_SPAN_MS;

  return {
    consecutiveFailures,
    firstFailingAt,
    effectiveIntervalMins,
    retryDelayMins,
    failureSpanMs,
    shouldAutoPause,
  };
}
