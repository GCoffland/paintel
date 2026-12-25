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

export const DEFAULT_POLL_INTERVAL_MINS = 180;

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
  'system_settings',
] as const;

/**
 * Runs idempotent startup schema migrations owned by `paintel_user` (zero superuser privileges required):
 * 1. `system_settings` key-value JSONB table seeded with `default_poll_interval_mins = 180`
 * 2. Nullable `sources.poll_interval_mins` (`NULL` = Follow Global Default) + `sources.first_failing_at`
 */
export async function runStartupMigrations(pool: DbPoolLike): Promise<void> {
  await pool.query(
    `CREATE TABLE IF NOT EXISTS system_settings (
       key VARCHAR(64) PRIMARY KEY,
       value_json JSONB NOT NULL,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`
  );
  await pool.query(
    `INSERT INTO system_settings (key, value_json, updated_at)
     VALUES ($1::text, $2::jsonb, NOW())
     ON CONFLICT (key) DO NOTHING`,
    ['default_poll_interval_mins', JSON.stringify(DEFAULT_POLL_INTERVAL_MINS)]
  );
  await pool.query(`ALTER TABLE sources ALTER COLUMN poll_interval_mins DROP NOT NULL`);
  await pool.query(`ALTER TABLE sources ALTER COLUMN poll_interval_mins SET DEFAULT NULL`);
  await pool.query(`ALTER TABLE sources ADD COLUMN IF NOT EXISTS first_failing_at TIMESTAMPTZ`);
}

export async function readSystemSettingJson<T>(
  pool: DbPoolLike,
  key: string,
  fallback: T
): Promise<T> {
  try {
    const res = await pool.query<{ value_json: T }>(
      `SELECT value_json FROM system_settings WHERE key = $1::text`,
      [key]
    );
    if (res.rows.length === 0 || res.rows[0].value_json === undefined) {
      return fallback;
    }
    return res.rows[0].value_json;
  } catch {
    return fallback;
  }
}

export async function writeSystemSettingJson(
  pool: DbPoolLike,
  key: string,
  value: unknown
): Promise<void> {
  await pool.query(
    `INSERT INTO system_settings (key, value_json, updated_at)
     VALUES ($1::text, $2::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE
       SET value_json = EXCLUDED.value_json,
           updated_at = NOW()`,
    [key, JSON.stringify(value)]
  );
}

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
