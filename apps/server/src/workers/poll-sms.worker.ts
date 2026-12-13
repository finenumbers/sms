import PgBoss from 'pg-boss';
import type { Database } from '../db/client.js';
import type { ProviderRegistry } from '../integrations/runexis/factory.js';
import { syncStatisticsFromProvider } from '../services/sms.service.js';

export const SMS_POLL_QUEUE = 'sms.poll';

export async function registerPollSmsWorker(
  boss: PgBoss,
  db: Database,
  registry: ProviderRegistry,
): Promise<void> {
  const queueOptions = {
    name: SMS_POLL_QUEUE,
    policy: 'stately' as const,
    retryLimit: 1,
    expireInSeconds: 120,
  };
  await boss.createQueue(SMS_POLL_QUEUE, queueOptions);
  await boss.updateQueue(SMS_POLL_QUEUE, queueOptions);

  await boss.work(SMS_POLL_QUEUE, { batchSize: 1, pollingIntervalSeconds: 2 }, async () => {
    await syncStatisticsFromProvider(db, registry);
  });
}
