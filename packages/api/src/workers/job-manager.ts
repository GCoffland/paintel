import { randomBytes } from 'node:crypto';
import type { JobLane, JobOutcome, JobStatus, JobType } from '@paintel/shared';
import type { JobsRepository, PersistedJobRow } from '../db/repositories/jobs-repo.js';
import type { OllamaPauseController } from '../services/ollama-pause.js';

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
  lane: JobLane;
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
  lane: JobLane;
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
  lane?: JobLane;
  label: string;
  current_step?: string;
  target_url?: string | null;
  source_id?: number | null;
  feed_id?: number | null;
  payload?: Record<string, unknown>;
  progress_current?: number;
  progress_total?: number | null;
  uses_gpu: boolean;
}

export interface JobRunOutcome<T> {
  result: T;
  summary?: string;
}

export type DurableJobHandler = (
  row: PersistedJobRow,
  ctx: JobExecutionContext
) => Promise<{ summary?: string }>;

export interface JobManagerOptions {
  ioConcurrency?: number;
  gpuConcurrency?: number;
  maxRecent?: number;
  ollamaPause?: OllamaPauseController;
  jobsRepo?: JobsRepository;
}

interface InternalJobEntry<T = any> {
  job_id: string;
  db_id: number | null;
  db_insert_promise: Promise<number | null> | null;
  type: JobType;
  lane: JobLane;
  label: string;
  current_step: string;
  target_url: string | null;
  source_id: number | null;
  feed_id: number | null;
  payload: Record<string, unknown>;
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
  private readonly twoLaneMode: boolean;
  private readonly singleMaxConcurrent: number;
  private readonly ioConcurrency: number;
  private readonly gpuConcurrency: number;
  private readonly maxRecent: number;
  private readonly ollamaPause?: OllamaPauseController;
  private readonly jobsRepo?: JobsRepository;
  private readonly unsubscribePause?: () => void;

  private readonly active = new Map<string, InternalJobEntry>();
  private readonly queue: InternalJobEntry[] = [];
  private readonly recent: CompletedJobSnapshot[] = [];
  private readonly pendingWrites = new Set<Promise<void>>();
  private readonly durableHandlers = new Map<string, DurableJobHandler>();

  constructor(maxConcurrentOrOptions: number | JobManagerOptions = 1, maxRecentLegacy = 15) {
    if (typeof maxConcurrentOrOptions === 'number') {
      this.twoLaneMode = false;
      this.singleMaxConcurrent = Math.max(1, maxConcurrentOrOptions);
      this.ioConcurrency = this.singleMaxConcurrent;
      this.gpuConcurrency = this.singleMaxConcurrent;
      this.maxRecent = maxRecentLegacy;
    } else {
      this.twoLaneMode = true;
      this.ioConcurrency = Math.max(1, maxConcurrentOrOptions.ioConcurrency ?? 2);
      this.gpuConcurrency = Math.max(1, maxConcurrentOrOptions.gpuConcurrency ?? 1);
      this.singleMaxConcurrent = this.ioConcurrency + this.gpuConcurrency;
      this.maxRecent = maxConcurrentOrOptions.maxRecent ?? 15;
      this.ollamaPause = maxConcurrentOrOptions.ollamaPause;
      this.jobsRepo = maxConcurrentOrOptions.jobsRepo;

      if (this.ollamaPause) {
        this.unsubscribePause = this.ollamaPause.onStateChange((paused) => {
          if (!paused) {
            this.pump();
          }
        });
      }
    }
  }

  public dispose(): void {
    this.unsubscribePause?.();
  }

  public registerDurableHandler(kind: JobType | string, handler: DurableJobHandler): void {
    this.durableHandlers.set(kind, handler);
  }

  public hasDurableHandler(kind: JobType | string): boolean {
    return this.durableHandlers.has(kind);
  }

  private trackWrite(work: Promise<unknown>): void {
    const p = work.then(
      () => undefined,
      () => undefined
    );
    this.pendingWrites.add(p);
    void p.finally(() => {
      this.pendingWrites.delete(p);
    });
  }

  public async flushPersistence(): Promise<void> {
    while (this.pendingWrites.size > 0) {
      await Promise.all(Array.from(this.pendingWrites));
    }
  }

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

  private getActiveLaneCount(lane: JobLane): number {
    let count = 0;
    for (const entry of Array.from(this.active.values())) {
      if (entry.lane === lane) count += 1;
    }
    return count;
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
      lane: e.lane,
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
    fn: (ctx: JobExecutionContext) => Promise<JobRunOutcome<T>>,
    existingDbId?: number | null
  ): { jobId: string; promise: Promise<T> } {
    const jobId = existingDbId ? `job-db-${existingDbId}` : this.nextJobId();
    const lane: JobLane = spec.lane ?? (spec.uses_gpu ? 'gpu' : 'io');

    let resolveFn!: (val: T) => void;
    let rejectFn!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolveFn = res;
      rejectFn = rej;
    });

    const initialStep = spec.current_step ?? 'Waiting in queue…';

    let dbInsertPromise: Promise<number | null> | null = null;
    if (existingDbId) {
      dbInsertPromise = Promise.resolve(existingDbId);
    } else if (this.jobsRepo) {
      dbInsertPromise = this.jobsRepo.insertQueuedJob({
        kind: spec.type,
        lane,
        label: spec.label,
        targetName: spec.target_url ?? null,
        sourceId: spec.source_id ?? null,
        feedId: spec.feed_id ?? null,
        payload: spec.payload ?? {},
        progressMessage: initialStep,
      });
      this.trackWrite(dbInsertPromise);
    }

    const entry: InternalJobEntry<T> = {
      job_id: jobId,
      db_id: existingDbId ?? null,
      db_insert_promise: dbInsertPromise,
      type: spec.type,
      lane,
      label: spec.label,
      current_step: initialStep,
      target_url: spec.target_url ?? null,
      source_id: spec.source_id ?? null,
      feed_id: spec.feed_id ?? null,
      payload: spec.payload ?? {},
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

    if (dbInsertPromise && !existingDbId) {
      void dbInsertPromise.then((id) => {
        if (id !== null) entry.db_id = id;
      });
    }

    this.queue.push(entry);
    this.pump();
    return { jobId, promise };
  }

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

  private persistJobFinished(
    entry: InternalJobEntry,
    status: 'succeeded' | 'failed' | 'cancelled',
    progressMessage: string,
    resultSummary: string | null,
    errorMessage: string | null
  ): void {
    if (!this.jobsRepo || !entry.db_insert_promise) return;
    const repo = this.jobsRepo;
    this.trackWrite(
      entry.db_insert_promise.then(async (dbId) => {
        if (dbId === null) return;
        await repo.markJobFinished({
          dbId,
          status,
          progressMessage,
          resultSummary,
          errorMessage,
        });
      })
    );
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
      this.persistJobFinished(
        removed,
        'cancelled',
        'Cancelled while queued',
        'Cancelled from queue by user',
        null
      );
      this.pushRecent({
        job_id: removed.job_id,
        type: removed.type,
        lane: removed.lane,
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
      this.persistJobFinished(
        q,
        'cancelled',
        'Cancelled while queued',
        'Cleared from queue via Stop All Jobs',
        null
      );
      this.pushRecent({
        job_id: q.job_id,
        type: q.type,
        lane: q.lane,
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

  public async recoverOrphanedJobs(): Promise<{ requeued: number; failed: number }> {
    if (!this.jobsRepo) return { requeued: 0, failed: 0 };
    const counts = await this.jobsRepo.recoverOrphanedRunningJobs();
    await this.drainPersistedOrphanQueue('io');
    if (!this.ollamaPause?.isPaused()) {
      await this.drainPersistedOrphanQueue('gpu');
    }
    return counts;
  }

  private async drainPersistedOrphanQueue(lane: JobLane): Promise<void> {
    if (!this.jobsRepo) return;
    const knownIds = [
      ...Array.from(this.active.values()).map((e) => e.db_id),
      ...this.queue.map((e) => e.db_id),
    ].filter((id): id is number => typeof id === 'number' && id > 0);

    while (true) {
      const claimed = await this.jobsRepo.claimNextOrphanedQueuedJob(lane, knownIds);
      if (!claimed) break;
      knownIds.push(claimed.id);

      const handler = this.durableHandlers.get(claimed.kind);
      if (!handler) {
        await this.jobsRepo.markJobFinished({
          dbId: claimed.id,
          status: 'failed',
          progressMessage: 'No durable handler registered',
          resultSummary: null,
          errorMessage: `No durable job handler registered for kind "${claimed.kind}"`,
        });
        continue;
      }

      const handle = this.enqueue(
        {
          type: claimed.kind as JobType,
          lane: claimed.lane,
          label: claimed.label,
          current_step: claimed.progress_message ?? 'Resumed after restart…',
          target_url: claimed.target_name,
          source_id: claimed.source_id,
          feed_id: claimed.feed_id,
          payload: claimed.payload,
          uses_gpu: claimed.lane === 'gpu',
        },
        async (ctx) => {
          const res = await handler(claimed, ctx);
          return { result: undefined, summary: res.summary ?? 'Completed recovered job' };
        },
        claimed.id
      );
      void handle.promise.catch(() => {});
    }
  }

  private canStartEntry(entry: InternalJobEntry): boolean {
    if (!this.twoLaneMode) {
      return this.active.size < this.singleMaxConcurrent;
    }
    if (entry.lane === 'io') {
      return this.getActiveLaneCount('io') < this.ioConcurrency;
    }
    if (this.ollamaPause?.isPaused()) {
      return false;
    }
    return this.getActiveLaneCount('gpu') < this.gpuConcurrency;
  }

  private pump(): void {
    let progressed = true;
    while (progressed && this.queue.length > 0) {
      progressed = false;
      for (let i = 0; i < this.queue.length; i++) {
        const candidate = this.queue[i];
        if (!this.canStartEntry(candidate)) continue;

        this.queue.splice(i, 1);
        candidate.status = 'running';
        candidate.started_ms = Date.now();
        candidate.started_at = new Date(candidate.started_ms).toISOString();
        if (candidate.current_step === 'Waiting in queue…') {
          candidate.current_step = 'Starting…';
        }
        this.active.set(candidate.job_id, candidate);

        if (this.jobsRepo && candidate.db_insert_promise) {
          const repo = this.jobsRepo;
          const stepMsg = candidate.current_step;
          this.trackWrite(
            candidate.db_insert_promise.then(async (dbId) => {
              if (dbId !== null) {
                await repo.markJobRunning(dbId, stepMsg);
              }
            })
          );
        }

        void this.executeEntry(candidate);
        progressed = true;
        break;
      }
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

        if (this.jobsRepo && entry.db_insert_promise) {
          const repo = this.jobsRepo;
          const snapLabel = entry.label;
          const snapTarget = entry.target_url;
          const snapStep = entry.current_step;
          this.trackWrite(
            entry.db_insert_promise.then(async (dbId) => {
              if (dbId !== null) {
                await repo.updateJobProgress({
                  dbId,
                  label: snapLabel,
                  targetName: snapTarget,
                  progressMessage: snapStep,
                });
              }
            })
          );
        }
      },
      throwIfAborted: () => throwIfAborted(entry.controller.signal),
    };

    try {
      ctx.throwIfAborted();
      const out = await entry.fn(ctx);
      ctx.throwIfAborted();
      const finishedMs = Date.now();
      this.active.delete(entry.job_id);
      const summary = out.summary ?? 'Completed';
      this.persistJobFinished(entry, 'succeeded', entry.current_step, summary, null);
      this.pushRecent({
        job_id: entry.job_id,
        type: entry.type,
        lane: entry.lane,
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
        summary,
      });
      entry.resolve(out.result);
    } catch (err) {
      const finishedMs = Date.now();
      this.active.delete(entry.job_id);
      const cancelled = entry.controller.signal.aborted || isAbortError(err);
      const errMsg = (err as Error)?.message || 'Job failed';
      const summary = cancelled ? 'Cancelled by user' : errMsg;
      this.persistJobFinished(
        entry,
        cancelled ? 'cancelled' : 'failed',
        entry.current_step,
        cancelled ? summary : null,
        cancelled ? null : errMsg
      );
      this.pushRecent({
        job_id: entry.job_id,
        type: entry.type,
        lane: entry.lane,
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
        summary,
      });
      entry.reject(cancelled ? createAbortError('Cancelled by user') : err);
    } finally {
      this.pump();
    }
  }
}
