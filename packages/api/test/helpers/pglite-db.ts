import { PGlite } from '@electric-sql/pglite';
import { postgis } from '@electric-sql/pglite-postgis';
import { vector } from '@electric-sql/pglite-pgvector';
import { runMigrations } from '../../src/db/migrations.js';
import type { DbClientLike, DbPoolLike, QueryResultLike } from '../../src/db/pool.js';

export interface PgliteTestPool extends DbPoolLike {
  readonly pglite: PGlite;
}

let cachedMigratedTarballPromise: Promise<Blob | File> | null = null;

async function getMigratedSnapshotBlob(): Promise<Blob | File> {
  if (!cachedMigratedTarballPromise) {
    cachedMigratedTarballPromise = (async () => {
      const seedPool = await createPgliteTestPool();
      try {
        await runMigrations(seedPool);
        return await seedPool.pglite.dumpDataDir('none');
      } finally {
        await seedPool.end();
      }
    })();
  }
  return cachedMigratedTarballPromise;
}

/**
 * Clones a pre-migrated WASM PostgreSQL 17 + pgvector + PostGIS snapshot in ~150ms
 * so multiple repository/SQL contract test suites run fast without re-bootstrapping PostGIS DDL.
 */
export async function createMigratedPglitePool(): Promise<PgliteTestPool> {
  const snapshot = await getMigratedSnapshotBlob();
  return createPgliteTestPool({ loadDataDir: snapshot, skipCreateExtension: true });
}

/**
 * Creates an in-memory WASM PostgreSQL 17 instance with real `pgvector` and `postgis`
 * extensions enabled, wrapped in `DbPoolLike`.
 * - Parameterless queries execute via `pg.exec()` (PostgreSQL simple-query protocol, matching
 *   `node-postgres` support for multi-statement DDL scripts).
 * - Parameterized queries execute via `pg.query(text, values)` (PostgreSQL extended protocol).
 */
export async function createPgliteTestPool(options?: {
  enableExtensions?: boolean;
  loadDataDir?: Blob | File;
  skipCreateExtension?: boolean;
}): Promise<PgliteTestPool> {
  const pg = await PGlite.create({
    loadDataDir: options?.loadDataDir,
    extensions: {
      vector,
      postgis,
    },
  });

  if (options?.enableExtensions !== false && !options?.skipCreateExtension) {
    await pg.exec(`
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE EXTENSION IF NOT EXISTS postgis;
    `);
  }

  let txQueue: Promise<unknown> = Promise.resolve();

  const runQuery = async <T = Record<string, any>>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResultLike<T>> => {
    if (!values || values.length === 0) {
      const results = await pg.exec(text);
      const last = results[results.length - 1];
      const rows = (last?.rows ?? []) as T[];
      return {
        rows,
        rowCount: last?.affectedRows ?? rows.length,
      };
    }
    const res = await pg.query<T>(text, [...values]);
    return {
      rows: res.rows,
      rowCount: res.affectedRows ?? res.rows.length,
    };
  };

  return {
    pglite: pg,
    async query<T = Record<string, any>>(
      text: string,
      values?: unknown[]
    ): Promise<QueryResultLike<T>> {
      const next = txQueue.then(() => runQuery<T>(text, values));
      txQueue = next.catch(() => {});
      return next;
    },
    async connect(): Promise<DbClientLike> {
      let releaseLock!: () => void;
      const prev = txQueue;
      txQueue = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      await prev;
      let released = false;
      return {
        async query<T = Record<string, any>>(
          text: string,
          values?: unknown[]
        ): Promise<QueryResultLike<T>> {
          return runQuery<T>(text, values);
        },
        release(): void {
          if (!released) {
            released = true;
            releaseLock();
          }
        },
      };
    },
    async end(): Promise<void> {
      await txQueue;
      await pg.close();
    },
  };
}
