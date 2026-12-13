import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { closeDb, getDb, getPool } from './db/client.js';
import { runMigrations } from './db/migrate.js';
import { seedDatabase } from './db/seed.js';

async function main() {
  const cfg = loadConfig(process.env);
  const pool = getPool(cfg.DATABASE_URL);
  const db = getDb(cfg.DATABASE_URL);

  await runMigrations(pool);
  await seedDatabase(db);

  const instance = await buildApp({
    db,
    pool,
    enableWorkers: cfg.ENABLE_WORKERS,
    autoStartWorkers: false,
    databaseUrl: cfg.DATABASE_URL,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      instance.app.log.info(`Ignoring duplicate ${signal} during shutdown`);
      return;
    }
    shuttingDown = true;
    instance.app.log.info(`Received ${signal}, shutting down gracefully...`);

    const hardExitTimer = setTimeout(() => {
      instance.app.log.error('Graceful shutdown exceeded 22s hard limit; forcing exit');
      process.exit(1);
    }, 22_000);
    hardExitTimer.unref?.();

    try {
      await instance.close();
      await closeDb();
      clearTimeout(hardExitTimer);
      process.exit(0);
    } catch (err) {
      clearTimeout(hardExitTimer);
      instance.app.log.error(err, 'Error during shutdown');
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await instance.app.listen({ port: cfg.PORT, host: cfg.HOST });
  instance.app.log.info(`Finenumbers SMS Server listening on http://${cfg.HOST}:${cfg.PORT}`);

  try {
    await instance.startWorkers();
  } catch (err) {
    instance.app.log.error(err, 'Failed to start worker runtime after HTTP listen; shutting down');
    await instance.close().catch(() => {});
    await closeDb().catch(() => {});
    throw err;
  }
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
