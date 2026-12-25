import { buildApiApp } from './app.js';
import { loadApiConfig } from './config.js';
import {
  createDbPool,
  runStartupMigrations,
  verifyLiveSchemaNonDestructive,
} from './db/pool.js';

async function main(): Promise<void> {
  const config = loadApiConfig(process.env);
  const pool = createDbPool(config.databaseUrl);

  try {
    await runStartupMigrations(pool);
    const schemaCheck = await verifyLiveSchemaNonDestructive(pool);
    if (!schemaCheck.ok) {
      console.warn(
        `[paintel-api] Warning: live database schema check reported missing tables=[${schemaCheck.missingTables.join(',')}] match_items_for_tag=${schemaCheck.hasMatchItemsFn}`
      );
    }
  } catch (err) {
    console.warn(
      `[paintel-api] Database not yet reachable at startup (${(err as Error).message}); continuing boot`
    );
  }

  const app = await buildApiApp({ config, pool });

  void app.pipeline
    .selfHealFeedCenterCoords()
    .then((healed) => {
      if (healed > 0) {
        app.log.info({ healed }, 'Self-healed feed center_coords on startup');
      }
    })
    .catch((err) => {
      app.log.warn({ err }, 'Startup feed center_coords self-heal skipped');
    });

  if (config.enableWorkers) {
    void app.pipeline
      .recoverOrphanedJobs()
      .then(({ requeued, failed }) => {
        if (requeued > 0 || failed > 0) {
          app.log.info({ requeued, failed }, 'Recovered orphaned background_jobs on startup');
        }
      })
      .catch((err) => {
        app.log.warn({ err }, 'Startup background_jobs crash recovery skipped');
      });
    app.scheduler.start();
  }

  const shutdown = async (signal: string) => {
    app.log.info(`Received ${signal}; shutting down paintel-api gracefully`);
    try {
      await app.close();
      await pool.end();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ host: config.host, port: config.port });
}

main().catch((err) => {
  console.error('[paintel-api] Fatal startup error:', err);
  process.exit(1);
});
