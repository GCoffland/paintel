import type { PipelineStage } from '@paintel/shared';
import { logPipelineEvent, type DbPoolLike, type PipelineLogEntry } from '../pool.js';

export interface StageLogRow {
  id: number;
  created_at: string;
  stage: string;
  level: string;
  source_id: number | null;
  source_name: string | null;
  source_url: string | null;
  items_in: number;
  items_out: number;
  duration_ms: number | null;
  message: string;
}

export class LogsRepository {
  constructor(private readonly pool: DbPoolLike) {}

  async insertLog(entry: PipelineLogEntry): Promise<void> {
    await logPipelineEvent(this.pool, entry);
  }

  async listLogs(params: {
    stage?: PipelineStage | null;
    limit?: number;
  }): Promise<StageLogRow[]> {
    const stage = params.stage ?? null;
    const limit = params.limit ?? 25;
    const res = await this.pool.query<Record<string, any>>(
      `SELECT
         pl.id,
         pl.created_at,
         pl.stage,
         pl.level,
         pl.source_id,
         s.name AS source_name,
         s.url AS source_url,
         pl.items_in,
         pl.items_out,
         pl.duration_ms,
         pl.message
       FROM pipeline_logs pl
       LEFT JOIN sources s ON s.id = pl.source_id
       WHERE ($1::text IS NULL OR pl.stage = $1::text)
       ORDER BY pl.created_at DESC, pl.id DESC
       LIMIT $2::int`,
      [stage, limit]
    );

    return res.rows.map((r) => ({
      id: Number(r.id),
      created_at: new Date(r.created_at).toISOString(),
      stage: String(r.stage),
      level: String(r.level),
      source_id: r.source_id !== null && r.source_id !== undefined ? Number(r.source_id) : null,
      source_name: r.source_name ?? null,
      source_url: r.source_url ?? null,
      items_in: Number(r.items_in ?? 0),
      items_out: Number(r.items_out ?? 0),
      duration_ms:
        r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
      message: String(r.message ?? ''),
    }));
  }

  async getHealthMetrics24h(): Promise<{
    funnelRows: Array<{
      stage: string;
      runs: number;
      items_in: number;
      items_out: number;
      errors: number;
      avg_duration_ms: number | null;
    }>;
    recentErrors: Array<{
      id: number;
      created_at: string;
      stage: string;
      source_id: number | null;
      message: string;
    }>;
    pendingNullEmbeddings: number;
    pendingStubs: number;
  }> {
    const [fRes, eRes, qRes] = await Promise.all([
      this.pool.query(
        `SELECT
           stage,
           COUNT(*)::int AS runs,
           COALESCE(SUM(items_in), 0)::int AS items_in,
           COALESCE(SUM(items_out), 0)::int AS items_out,
           COUNT(*) FILTER (WHERE level = 'error')::int AS errors,
           ROUND(AVG(duration_ms))::int AS avg_duration_ms
         FROM pipeline_logs
         WHERE created_at >= NOW() - INTERVAL '24 hours'
         GROUP BY stage
         ORDER BY stage ASC`
      ),
      this.pool.query(
        `SELECT id, created_at, stage, source_id, message
         FROM pipeline_logs
         WHERE level = 'error'
         ORDER BY created_at DESC
         LIMIT 20`
      ),
      this.pool.query(
        `SELECT
           (SELECT COUNT(*)::int FROM items WHERE embedding IS NULL AND (expires_at IS NULL OR expires_at > NOW())) AS pending_null_embeddings,
           (SELECT COUNT(*)::int FROM items WHERE is_leaf_enriched = FALSE AND (expires_at IS NULL OR expires_at > NOW())) AS pending_unenriched_stubs`
      ),
    ]);

    return {
      funnelRows: fRes.rows.map((r) => ({
        stage: String(r.stage),
        runs: Number(r.runs ?? 0),
        items_in: Number(r.items_in ?? 0),
        items_out: Number(r.items_out ?? 0),
        errors: Number(r.errors ?? 0),
        avg_duration_ms: r.avg_duration_ms !== null ? Number(r.avg_duration_ms) : null,
      })),
      recentErrors: eRes.rows.map((r) => ({
        id: Number(r.id),
        created_at: new Date(r.created_at).toISOString(),
        stage: String(r.stage),
        source_id: r.source_id !== null ? Number(r.source_id) : null,
        message: String(r.message),
      })),
      pendingNullEmbeddings: Number(qRes.rows[0]?.pending_null_embeddings ?? 0),
      pendingStubs: Number(qRes.rows[0]?.pending_unenriched_stubs ?? 0),
    };
  }
}
