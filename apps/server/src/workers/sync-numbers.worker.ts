import PgBoss from 'pg-boss';
import type { Database } from '../db/client.js';
import type { PstnLookupProvider } from '../integrations/pstn/pstn-client.js';
import type { ProviderRegistry } from '../integrations/runexis/factory.js';
import { syncNumbersFromProvider } from '../services/numbers.service.js';

export const NUMBERS_SYNC_QUEUE = 'numbers.sync';

export async function registerSyncNumbersWorker(
  boss: PgBoss,
  db: Database,
  registry: ProviderRegistry,
  pstnProvider?: PstnLookupProvider,
): Promise<void> {
  const queueOptions = {
    name: NUMBERS_SYNC_QUEUE,
    policy: 'stately' as const,
    retryLimit: 1,
    expireInSeconds: 300,
  };
  await boss.createQueue(NUMBERS_SYNC_QUEUE, queueOptions);
  await boss.updateQueue(NUMBERS_SYNC_QUEUE, queueOptions);

  await boss.work(NUMBERS_SYNC_QUEUE, { batchSize: 1, pollingIntervalSeconds: 5 }, async () => {
    await syncNumbersFromProvider(db, registry, { pstnProvider });
  });
}
