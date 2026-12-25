import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DbPoolLike } from './pool.js';

const MIGRATION_ADVISORY_LOCK_ID = 78421091;
const REQUIRED_PG_EXTENSIONS = ['vector', 'postgis'] as const;

export function resolveMigrationsDir(customDir?: string): string {
  if (customDir) return customDir;
  return fileURLToPath(new URL('../../migrations', import.meta.url));
}

export async function checkRequiredExtensions(pool: DbPoolLike): Promise<{
  ok: boolean;
  missing: string[];
}> {
  const res = await pool.query<{ extname: string }>(
    `SELECT extname
     FROM pg_extension
     WHERE extname = ANY($1::text[])`,
    [[...REQUIRED_PG_EXTENSIONS]]
  );
  const installed = new Set(res.rows.map((r) => String(r.extname)));
  const missing = REQUIRED_PG_EXTENSIONS.filter((ext) => !installed.has(ext));
  return {
    ok: missing.length === 0,
    missing,
  };
}

export interface MigrationRunSummary {
  applied: string[];
  alreadyApplied: string[];
}

/**
 * Executes versioned non-destructive SQL migrations in lexicographical order.
 * - Preflight-checks `pg_extension` for `vector` and `postgis`.
 * - Tracks SHA-256 checksums in `schema_migrations` under a transaction-scoped advisory lock.
 * - Never executes DROP/TRUNCATE or superuser CREATE EXTENSION statements.
 */
export async function runMigrations(
  pool: DbPoolLike,
  options?: { migrationsDir?: string }
): Promise<MigrationRunSummary> {
  const extCheck = await checkRequiredExtensions(pool);
  if (!extCheck.ok) {
    throw new Error(
      `Missing required PostgreSQL extension(s): ${extCheck.missing.join(', ')}. ` +
        `Enable them once as a database superuser: ${extCheck.missing
          .map((e) => `CREATE EXTENSION IF NOT EXISTS ${e};`)
          .join(' ')}`
    );
  }

  const dir = resolveMigrationsDir(options?.migrationsDir);
  const files = readdirSync(dir)
    .filter((f) => /^\d+_[a-z0-9_]+\.sql$/i.test(f))
    .sort((a, b) => a.localeCompare(b));

  const client = await pool.connect();
  const applied: string[] = [];
  const alreadyApplied: string[] = [];

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version VARCHAR(128) PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const existingRes = await client.query<{ version: string; checksum: string }>(
      `SELECT version, checksum FROM schema_migrations ORDER BY version ASC`
    );
    const existingMap = new Map<string, string>(
      existingRes.rows.map((r) => [String(r.version), String(r.checksum)])
    );

    for (const file of files) {
      const fullPath = path.join(dir, file);
      const sql = readFileSync(fullPath, 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');

      const recordedChecksum = existingMap.get(file);
      if (recordedChecksum !== undefined) {
        if (recordedChecksum !== checksum) {
          throw new Error(
            `Migration checksum mismatch for ${file}: recorded ${recordedChecksum}, found ${checksum}`
          );
        }
        alreadyApplied.push(file);
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(`SELECT pg_advisory_xact_lock($1::bigint)`, [
          MIGRATION_ADVISORY_LOCK_ID,
        ]);

        // Re-check inside lock in case a concurrent startup applied it first
        const recheck = await client.query<{ checksum: string }>(
          `SELECT checksum FROM schema_migrations WHERE version = $1::text`,
          [file]
        );
        if (recheck.rows.length > 0) {
          if (String(recheck.rows[0].checksum) !== checksum) {
            throw new Error(
              `Migration checksum mismatch for ${file}: recorded ${recheck.rows[0].checksum}, found ${checksum}`
            );
          }
          await client.query('COMMIT');
          alreadyApplied.push(file);
          continue;
        }

        await client.query(sql);
        await client.query(
          `INSERT INTO schema_migrations (version, checksum, applied_at)
           VALUES ($1::text, $2::text, NOW())`,
          [file, checksum]
        );
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }
    }
  } finally {
    client.release();
  }

  return { applied, alreadyApplied };
}
