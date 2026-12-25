import type { JobLane } from '@paintel/shared';
import type { DbPoolLike } from '../pool.js';

export interface PersistedJobRow {
  id: number;
  kind: string;
  lane: JobLane;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  label: string;
  target_name: string | null;
  source_id: number | null;
  feed_id: number | null;
  payload: Record<string, unknown>;
  progress_message: string | null;
  result_summary: string | null;
  error_message: string | null;
  attempts: number;
  max_attempts: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export class JobsRepository {
  constructor(private readonly pool: DbPoolLike) {}

  async insertQueuedJob(params: {
    kind: string;
    lane: JobLane;
    label: string;
    targetName: string | null;
    sourceId: number | null;
    feedId: number | null;
    payload: Record<string, unknown>;
    progressMessage: string;
    maxAttempts?: number;
  }): Promise<number | null> {
    try {
      const res = await this.pool.query<{ id: string | number }>(
        `INSERT INTO background_jobs (
           kind, lane, status, label, target_name, source_id, feed_id,
           payload, progress_message, max_attempts
         ) VALUES (
           $1::text, $2::text, 'queued'::text, $3::text, $4::text, $5::int, $6::int,
           $7::jsonb, $8::text, $9::int
         )
         RETURNING id`,
        [
          params.kind,
          params.lane,
          params.label,
          params.targetName,
          params.sourceId,
          params.feedId,
          JSON.stringify(params.payload ?? {}),
          params.progressMessage,
          params.maxAttempts ?? 2,
        ]
      );
      if (!res.rows || res.rows.length === 0) return null;
      const numId = Number(res.rows[0].id);
      return Number.isFinite(numId) && numId > 0 ? numId : null;
    } catch {
      return null;
    }
  }

  async markJobRunning(dbId: number, progressMessage: string): Promise<void> {
    try {
      await this.pool.query(
        `UPDATE background_jobs
         SET status = 'running'::text,
             attempts = attempts + 1,
             started_at = NOW(),
             progress_message = $2::text
         WHERE id = $1::bigint`,
        [dbId, progressMessage]
      );
    } catch {
      // non-fatal on mock pools
    }
  }

  async updateJobProgress(params: {
    dbId: number;
    label: string;
    targetName: string | null;
    progressMessage: string;
  }): Promise<void> {
    try {
      await this.pool.query(
        `UPDATE background_jobs
         SET label = $2::text,
             target_name = $3::text,
             progress_message = $4::text
         WHERE id = $1::bigint AND status = 'running'::text`,
        [params.dbId, params.label, params.targetName, params.progressMessage]
      );
    } catch {
      // non-fatal on mock pools
    }
  }

  async markJobFinished(params: {
    dbId: number;
    status: 'succeeded' | 'failed' | 'cancelled';
    progressMessage: string;
    resultSummary: string | null;
    errorMessage: string | null;
  }): Promise<void> {
    try {
      await this.pool.query(
        `UPDATE background_jobs
         SET status = $2::text,
             progress_message = $3::text,
             result_summary = $4::text,
             error_message = $5::text,
             finished_at = NOW()
         WHERE id = $1::bigint`,
        [
          params.dbId,
          params.status,
          params.progressMessage,
          params.resultSummary,
          params.errorMessage,
        ]
      );
    } catch {
      // non-fatal on mock pools
    }
  }

  async claimNextOrphanedQueuedJob(
    lane: JobLane,
    excludeDbIds: readonly number[]
  ): Promise<PersistedJobRow | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query<Record<string, any>>(
        `SELECT *
         FROM background_jobs
         WHERE status = 'queued'::text
           AND lane = $1::text
           AND NOT (id = ANY($2::bigint[]))
         ORDER BY created_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1`,
        [lane, [...excludeDbIds]]
      );
      if (res.rows.length === 0) {
        await client.query('COMMIT');
        return null;
      }
      const row = res.rows[0];
      const dbId = Number(row.id);
      await client.query(
        `UPDATE background_jobs
         SET status = 'running'::text,
             attempts = attempts + 1,
             started_at = NOW(),
             progress_message = COALESCE(progress_message, 'Resumed after restart…'::text)
         WHERE id = $1::bigint`,
        [dbId]
      );
      await client.query('COMMIT');
      return {
        id: dbId,
        kind: String(row.kind),
        lane: row.lane === 'gpu' ? 'gpu' : 'io',
        status: 'running',
        label: String(row.label),
        target_name: row.target_name ?? null,
        source_id: row.source_id !== null && row.source_id !== undefined ? Number(row.source_id) : null,
        feed_id: row.feed_id !== null && row.feed_id !== undefined ? Number(row.feed_id) : null,
        payload:
          row.payload && typeof row.payload === 'object'
            ? (row.payload as Record<string, unknown>)
            : {},
        progress_message: row.progress_message ?? null,
        result_summary: row.result_summary ?? null,
        error_message: row.error_message ?? null,
        attempts: Number(row.attempts ?? 0) + 1,
        max_attempts: Number(row.max_attempts ?? 2),
        created_at: new Date(row.created_at ?? Date.now()).toISOString(),
        started_at: new Date().toISOString(),
        finished_at: null,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async recoverOrphanedRunningJobs(): Promise<{ requeued: number; failed: number }> {
    const failedRes = await this.pool.query(
      `UPDATE background_jobs
       SET status = 'failed'::text,
           finished_at = NOW(),
           error_message = 'Interrupted by process restart (max attempts reached)'::text
       WHERE status = 'running'::text
         AND attempts >= max_attempts`
    );
    const requeuedRes = await this.pool.query(
      `UPDATE background_jobs
       SET status = 'queued'::text,
           started_at = NULL,
           progress_message = 'Re-queued after process restart'::text
       WHERE status = 'running'::text
         AND attempts < max_attempts`
    );
    return {
      requeued: Number(requeuedRes.rowCount ?? 0),
      failed: Number(failedRes.rowCount ?? 0),
    };
  }
}
