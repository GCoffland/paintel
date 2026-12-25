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

  let migrationError: string | null = null;
  let migrationsCompleted = false;
  let retryInFlight: Promise<void> | null = null;

  const attemptMigrations = async (): Promise<void> => {
    if (migrationsCompleted) return;
    if (retryInFlight) return retryInFlight;
    retryInFlight = (async () => {
      try {
        await runStartupMigrations(pool);
        const schemaCheck = await verifyLiveSchemaNonDestructive(pool);
        if (!schemaCheck.ok) {
          migrationError = `Missing tables=[${schemaCheck.missingTables.join(',')}] match_items_for_tag=${schemaCheck.hasMatchItemsFn}`;
          console.error(`[paintel-api] Database schema verification failed: ${migrationError}`);
          return;
        }
        migrationError = null;
        migrationsCompleted = true;
      } catch (err) {
        migrationError = (err as Error).message;
        console.error(`[paintel-api] Database startup migration failed: ${migrationError}`);
      } finally {
        retryInFlight = null;
      }
    })();
    return retryInFlight;
  };

  await attemptMigrations();

  const app = await buildApiApp({
    config,
    pool,
    getMigrationError: () => {
      if (!migrationsCompleted && !retryInFlight) {
        void attemptMigrations();
      }
      return migrationError;
    },
  });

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
