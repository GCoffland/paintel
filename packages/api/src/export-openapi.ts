import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApiApp } from './app.js';
import { loadApiConfig } from './config.js';
import type { DbPoolLike } from './db/pool.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function exportOpenApi(): Promise<void> {
  const noopPool: DbPoolLike = {
    async query() {
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      return {
        async query() {
          return { rows: [], rowCount: 0 };
        },
        release() {},
      };
    },
    async end() {},
  };

  const config = loadApiConfig({
    ENABLE_WORKERS: 'false',
    LOG_LEVEL: 'silent',
    PAINTEL_API_KEY: 'openapi-build-placeholder',
  });

  const app = await buildApiApp({ config, pool: noopPool });
  await app.ready();
  const spec = app.swagger();
  const outPath = path.resolve(__dirname, '../openapi.json');
  writeFileSync(outPath, JSON.stringify(spec, null, 2) + '\n', 'utf8');
  await app.close();
  console.log(`Exported OpenAPI 3.1 schema to ${outPath}`);
}

exportOpenApi().catch((err) => {
  console.error('Failed to export OpenAPI schema:', err);
  process.exit(1);
});
