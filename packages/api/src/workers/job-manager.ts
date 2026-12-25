import { randomBytes } from 'node:crypto';
import type { JobOutcome, JobStatus, JobType } from '@paintel/shared';

export function createAbortError(message = 'Job cancelled by user'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; code?: string; cause?: unknown };
  if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return true;
  if (e.cause && e.cause !== err && isAbortError(e.cause)) return true;
  return false;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error && isAbortError(reason)) {
    throw reason;
  }
  throw createAbortError(
    typeof reason === 'string' && reason.length > 0 ? reason : 'Job cancelled by user'
  );
}

export function composeAbortSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  throwIfAborted(signal);
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    throwIfAborted(signal);
    return Promise.resolve();
  }
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface JobSnapshot {
  job_id: string;
  type: JobType;
  label: string;
  current_step: string;
  target_url: string | null;
  progress_current: number;
  progress_total: number | null;
  uses_gpu: boolean;
  enqueued_at: string;
  started_at: string | null;
  status: JobStatus;
}

export interface CompletedJobSnapshot {
  job_id: string;
  type: JobType;
  label: string;
  last_step: string;
  target_url: string | null;
  progress_current: number;
  progress_total: number | null;
  uses_gpu: boolean;
  started_at: string | null;
  finished_at: string;
  duration_ms: number;
  outcome: JobOutcome;
  summary: string;
}

export interface JobsListSnapshot {
  active: JobSnapshot[];
  queued: JobSnapshot[];
  recent: CompletedJobSnapshot[];
}

export interface JobProgressPatch {
  label?: string;
  current_step?: string;
  target_url?: string | null;
  progress_current?: number;
  progress_total?: number | null;
  uses_gpu?: boolean;
}

export interface JobExecutionContext {
  readonly jobId: string;
  readonly signal: AbortSignal;
  update(patch: JobProgressPatch): void;
  throwIfAborted(): void;
}

export interface JobEnqueueSpec {
  type: JobType;
  label: string;
  current_step?: string;
  target_url?: string | null;
  progress_current?: number;
  progress_total?: number | null;
  uses_gpu: boolean;
}

export interface JobRunOutcome<T> {
  result: T;
  summary?: string;
}

interface InternalJobEntry<T = any> {
  job_id: string;
  type: JobType;
  label: string;
  current_step: string;
  target_url: string | null;
  progress_current: number;
  progress_total: number | null;
  uses_gpu: boolean;
  enqueued_at: string;
  started_at: string | null;
  started_ms: number | null;
  status: JobStatus;
  controller: AbortController;
  fn: (ctx: JobExecutionContext) => Promise<JobRunOutcome<T>>;
  resolve: (val: T) => void;
  reject: (err: unknown) => void;
}

export class JobManager {
  private seq = 0;
  private readonly active = new Map<string, InternalJobEntry>();
  private readonly queue: InternalJobEntry[] = [];
  private readonly recent: CompletedJobSnapshot[] = [];

  constructor(
    private readonly maxConcurrent = 1,
    private readonly maxRecent = 15
  ) {}

  private nextJobId(): string {
    this.seq += 1;
    return `job-${this.seq}-${randomBytes(3).toString('hex')}`;
  }

  public getActiveAndQueuedCount(): number {
    return this.active.size + this.queue.length;
  }

  public getActiveCount(): number {
    return this.active.size;
  }

  public getQueuedCount(): number {
    return this.queue.length;
  }

  public hasActiveOrQueuedType(type: JobType): boolean {
    for (const entry of Array.from(this.active.values())) {
      if (entry.type === type && entry.status !== 'cancelling') return true;
    }
    return this.queue.some((q) => q.type === type);
  }

  public getSnapshot(): JobsListSnapshot {
    const toSnap = (e: InternalJobEntry): JobSnapshot => ({
      job_id: e.job_id,
      type: e.type,
      label: e.label,
      current_step: e.current_step,
      target_url: e.target_url,
      progress_current: e.progress_current,
      progress_total: e.progress_total,
      uses_gpu: e.uses_gpu,
      enqueued_at: e.enqueued_at,
      started_at: e.started_at,
      status: e.status,
    });

    return {
      active: Array.from(this.active.values()).map(toSnap),
      queued: this.queue.map(toSnap),
      recent: [...this.recent],
    };
  }

  private pushRecent(entry: CompletedJobSnapshot): void {
    this.recent.unshift(entry);
    if (this.recent.length > this.maxRecent) {
      this.recent.length = this.maxRecent;
    }
  }

  public enqueue<T>(
    spec: JobEnqueueSpec,
    fn: (ctx: JobExecutionContext) => Promise<JobRunOutcome<T>>
  ): { jobId: string; promise: Promise<T> } {
    const jobId = this.nextJobId();
    let resolveFn!: (val: T) => void;
    let rejectFn!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolveFn = res;
      rejectFn = rej;
    });

    const entry: InternalJobEntry<T> = {
      job_id: jobId,
      type: spec.type,
      label: spec.label,
      current_step: spec.current_step ?? 'Waiting in queue…',
      target_url: spec.target_url ?? null,
      progress_current: spec.progress_current ?? 0,
      progress_total: spec.progress_total ?? null,
      uses_gpu: spec.uses_gpu,
      enqueued_at: new Date().toISOString(),
      started_at: null,
      started_ms: null,
      status: 'queued',
      controller: new AbortController(),
      fn,
      resolve: resolveFn,
      reject: rejectFn,
    };

    this.queue.push(entry);
    this.pump();
    return { jobId, promise };
  }

  /**
   * Enqueues a job and resolves to `fallbackOnCancel` if cancelled by user,
   * while still recording `outcome: 'cancelled'` in `recent` history.
   */
  public enqueueSafe<T>(
    spec: JobEnqueueSpec,
    fallbackOnCancel: T,
    fn: (ctx: JobExecutionContext) => Promise<JobRunOutcome<T>>
  ): { jobId: string; promise: Promise<T> } {
    const { jobId, promise } = this.enqueue(spec, fn);
    const safePromise = promise.catch((err) => {
      if (isAbortError(err)) {
        return fallbackOnCancel;
      }
      throw err;
    });
    return { jobId, promise: safePromise };
  }

  public cancelJob(jobId: string): {
    ok: boolean;
    job_id: string;
    status: 'cancelling' | 'cancelled' | 'not_found';
    message: string;
  } {
    const qIdx = this.queue.findIndex((q) => q.job_id === jobId);
    if (qIdx !== -1) {
      const [removed] = this.queue.splice(qIdx, 1);
      const abortErr = createAbortError('Cancelled before starting');
      removed.controller.abort(abortErr);
      this.pushRecent({
        job_id: removed.job_id,
        type: removed.type,
        label: removed.label,
        last_step: 'Cancelled while queued',
        target_url: removed.target_url,
        progress_current: removed.progress_current,
        progress_total: removed.progress_total,
        uses_gpu: removed.uses_gpu,
        started_at: null,
        finished_at: new Date().toISOString(),
        duration_ms: 0,
        outcome: 'cancelled',
        summary: 'Cancelled from queue by user',
      });
      removed.reject(abortErr);
      return {
        ok: true,
        job_id: jobId,
        status: 'cancelled',
        message: `Removed queued job "${removed.label}"`,
      };
    }

    const running = this.active.get(jobId);
    if (running) {
      running.status = 'cancelling';
      running.current_step = `Stopping: ${running.current_step}`;
      running.controller.abort(createAbortError('Cancelled by user'));
      return {
        ok: true,
        job_id: jobId,
        status: 'cancelling',
        message: `Sent abort signal to "${running.label}"`,
      };
    }

    return {
      ok: false,
      job_id: jobId,
      status: 'not_found',
      message: `Job ${jobId} is no longer active or queued`,
    };
  }

  public cancelAll(): {
    ok: true;
    cancelled_queued: number;
    aborted_running: number;
    message: string;
  } {
    const queuedItems = this.queue.splice(0, this.queue.length);
    const nowIso = new Date().toISOString();
    for (const q of queuedItems) {
      const abortErr = createAbortError('Cancelled by Stop All');
      q.controller.abort(abortErr);
      this.pushRecent({
        job_id: q.job_id,
        type: q.type,
        label: q.label,
        last_step: 'Cancelled while queued',
        target_url: q.target_url,
        progress_current: q.progress_current,
        progress_total: q.progress_total,
        uses_gpu: q.uses_gpu,
        started_at: null,
        finished_at: nowIso,
        duration_ms: 0,
        outcome: 'cancelled',
        summary: 'Cleared from queue via Stop All Jobs',
      });
      q.reject(abortErr);
    }

    let abortedRunning = 0;
    for (const running of Array.from(this.active.values())) {
      abortedRunning += 1;
      running.status = 'cancelling';
      running.current_step = `Stopping: ${running.current_step}`;
      running.controller.abort(createAbortError('Cancelled by Stop All'));
    }

    return {
      ok: true,
      cancelled_queued: queuedItems.length,
      aborted_running: abortedRunning,
      message: `Aborted ${abortedRunning} running job(s) and cleared ${queuedItems.length} queued job(s)`,
    };
  }

  private pump(): void {
    while (this.active.size < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift()!;
      next.status = 'running';
      next.started_ms = Date.now();
      next.started_at = new Date(next.started_ms).toISOString();
      if (next.current_step === 'Waiting in queue…') {
        next.current_step = 'Starting…';
      }
      this.active.set(next.job_id, next);
      void this.executeEntry(next);
    }
  }

  private async executeEntry<T>(entry: InternalJobEntry<T>): Promise<void> {
    const ctx: JobExecutionContext = {
      jobId: entry.job_id,
      signal: entry.controller.signal,
      update: (patch: JobProgressPatch) => {
        if (patch.label !== undefined) entry.label = patch.label;
        if (patch.current_step !== undefined && entry.status !== 'cancelling') {
          entry.current_step = patch.current_step;
        }
        if (patch.target_url !== undefined) entry.target_url = patch.target_url;
        if (patch.progress_current !== undefined) entry.progress_current = patch.progress_current;
        if (patch.progress_total !== undefined) entry.progress_total = patch.progress_total;
        if (patch.uses_gpu !== undefined) entry.uses_gpu = patch.uses_gpu;
      },
      throwIfAborted: () => throwIfAborted(entry.controller.signal),
    };

    try {
      ctx.throwIfAborted();
      const out = await entry.fn(ctx);
      ctx.throwIfAborted();
      const finishedMs = Date.now();
      this.active.delete(entry.job_id);
      this.pushRecent({
        job_id: entry.job_id,
        type: entry.type,
        label: entry.label,
        last_step: entry.current_step,
        target_url: entry.target_url,
        progress_current: entry.progress_current,
        progress_total: entry.progress_total,
        uses_gpu: entry.uses_gpu,
        started_at: entry.started_at,
        finished_at: new Date(finishedMs).toISOString(),
        duration_ms: Math.max(0, finishedMs - (entry.started_ms ?? finishedMs)),
        outcome: 'completed',
        summary: out.summary ?? 'Completed',
      });
      entry.resolve(out.result);
    } catch (err) {
      const finishedMs = Date.now();
      this.active.delete(entry.job_id);
      const cancelled = entry.controller.signal.aborted || isAbortError(err);
      this.pushRecent({
        job_id: entry.job_id,
        type: entry.type,
        label: entry.label,
        last_step: entry.current_step,
        target_url: entry.target_url,
        progress_current: entry.progress_current,
        progress_total: entry.progress_total,
        uses_gpu: entry.uses_gpu,
        started_at: entry.started_at,
        finished_at: new Date(finishedMs).toISOString(),
        duration_ms: Math.max(0, finishedMs - (entry.started_ms ?? finishedMs)),
        outcome: cancelled ? 'cancelled' : 'failed',
        summary: cancelled
          ? 'Cancelled by user'
          : (err as Error)?.message || 'Job failed',
      });
      entry.reject(cancelled ? createAbortError('Cancelled by user') : err);
    } finally {
      this.pump();
    }
  }
}
