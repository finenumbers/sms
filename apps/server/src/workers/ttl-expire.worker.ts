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
  await boss.createQueue(TTL_EXPIRE_QUEUE, {
    name: TTL_EXPIRE_QUEUE,
    policy: 'singleton',
    retryLimit: 1,
    expireInSeconds: 120,
  });

  await boss.work(TTL_EXPIRE_QUEUE, { batchSize: 1, pollingIntervalSeconds: 5 }, async () => {
    await expireStaleHolds(db);
    await finalizeStuckProcessingCampaigns(db);
    await cleanupExpiredSessionsAndOldWebhooks(db);
    await cleanupOldPstnRangeCache(db);
  });
}
