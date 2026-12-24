import * as pgNS from 'pg';
import type { PipelineStage } from '@paintel/shared';

const pgResolved =
  (pgNS as unknown as { default?: typeof pgNS }).default ?? pgNS;
const { Pool } = pgResolved;

export interface QueryResultLike<T = Record<string, any>> {
  rows: T[];
  rowCount: number | null;
}

export interface DbClientLike {
  query<T = Record<string, any>>(text: string, values?: unknown[]): Promise<QueryResultLike<T>>;
  release(): void;
}

export interface DbPoolLike {
  query<T = Record<string, any>>(text: string, values?: unknown[]): Promise<QueryResultLike<T>>;
  connect(): Promise<DbClientLike>;
  end(): Promise<void>;
}

export function createDbPool(databaseUrl: string): DbPoolLike {
  return new Pool({
    connectionString: databaseUrl,
    max: 16,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  }) as unknown as DbPoolLike;
}

const REQUIRED_TABLES = [
  'tags',
  'sources',
  'geocache',
  'items',
  'seen_urls',
  'feeds',
  'feed_taste_prototypes',
  'feed_interactions',
  'bookmarks',
  'rule_verifications',
  'pipeline_logs',
] as const;

/**
 * Non-destructive live Stage-1 PostgreSQL schema check.
 * NEVER drops tables or modifies global roles or PUBLIC permissions.
 */
export async function verifyLiveSchemaNonDestructive(pool: DbPoolLike): Promise<{
  ok: boolean;
  missingTables: string[];
  hasMatchItemsFn: boolean;
}> {
  const tablesRes = await pool.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [Array.from(REQUIRED_TABLES)]
  );
  const found = new Set(tablesRes.rows.map((r) => r.table_name));
  const missingTables = REQUIRED_TABLES.filter((t) => !found.has(t));

  const fnRes = await pool.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM pg_proc WHERE proname = 'match_items_for_tag'
     ) AS exists`
  );
  const hasMatchItemsFn = Boolean(fnRes.rows[0]?.exists);

  return {
    ok: missingTables.length === 0 && hasMatchItemsFn,
    missingTables,
    hasMatchItemsFn,
  };
}

export interface PipelineLogEntry {
  stage: PipelineStage;
  level: 'info' | 'warn' | 'error';
  source_id?: number | null;
  items_in?: number;
  items_out?: number;
  duration_ms?: number | null;
  message: string;
  details?: Record<string, unknown>;
}

export async function logPipelineEvent(
  pool: DbPoolLike,
  entry: PipelineLogEntry
): Promise<void> {
  try {
    await pool.query(
      `INSERT INTO pipeline_logs
         (stage, level, source_id, items_in, items_out, duration_ms, message, details)
       VALUES ($1::text, $2::text, $3::int, $4::int, $5::int, $6::int, $7::text, $8::jsonb)`,
      [
        entry.stage,
        entry.level,
        entry.source_id ?? null,
        entry.items_in ?? 0,
        entry.items_out ?? 0,
        entry.duration_ms ?? null,
        entry.message,
        JSON.stringify(entry.details ?? {}),
      ]
    );
  } catch {
    // Pipeline logging must never crash caller workers
  }
}
