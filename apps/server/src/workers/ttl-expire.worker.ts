import PgBoss from 'pg-boss';
import type { Database } from '../db/client.js';
import { finalizeStuckProcessingCampaigns } from '../services/billing.service.js';
import { cleanupOldPstnRangeCache } from '../services/pstn.service.js';
import {
  cleanupExpiredSessionsAndOldWebhooks,
  expireStaleHolds,
} from '../services/sms.service.js';

export const TTL_EXPIRE_QUEUE = 'billing.ttl-expire';

export async function registerTtlExpireWorker(boss: PgBoss, db: Database): Promise<void> {
  const queueOptions = {
    name: TTL_EXPIRE_QUEUE,
    policy: 'stately' as const,
    retryLimit: 1,
    expireInSeconds: 120,
  };
  await boss.createQueue(TTL_EXPIRE_QUEUE, queueOptions);
  await boss.updateQueue(TTL_EXPIRE_QUEUE, queueOptions);

  await boss.work(TTL_EXPIRE_QUEUE, { batchSize: 1, pollingIntervalSeconds: 5 }, async () => {
    await expireStaleHolds(db);
    await finalizeStuckProcessingCampaigns(db);
    await cleanupExpiredSessionsAndOldWebhooks(db);
    await cleanupOldPstnRangeCache(db);
  });
}
