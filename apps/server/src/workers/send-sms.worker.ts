import PgBoss from 'pg-boss';
import type { Database } from '../db/client.js';
import type { ProviderRegistry } from '../integrations/runexis/factory.js';
import { getRawSettings } from '../services/settings.service.js';
import { dispatchOutgoingMessage } from '../services/sms.service.js';

export const SMS_SEND_QUEUE = 'sms.send';

export interface SendSmsJobData {
  messageId: string;
}

let lastSendTimestampMs = 0;

async function throttleByDynamicRate(db: Database): Promise<void> {
  const settings = await getRawSettings(db);
  const rate = Math.max(1, Math.min(100, settings.sendRatePerSec));
  const minIntervalMs = Math.ceil(1000 / rate);
  const now = Date.now();
  const waitMs = lastSendTimestampMs + minIntervalMs - now;
  if (waitMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  lastSendTimestampMs = Date.now();
}

export async function registerSendSmsWorker(
  boss: PgBoss,
  db: Database,
  registry: ProviderRegistry,
): Promise<void> {
  await boss.createQueue(SMS_SEND_QUEUE, {
    name: SMS_SEND_QUEUE,
    retryLimit: 2,
    retryDelay: 5,
    retryBackoff: true,
    expireInSeconds: 120,
  });

  await boss.work<SendSmsJobData>(
    SMS_SEND_QUEUE,
    { batchSize: 10, pollingIntervalSeconds: 1 },
    async (jobs) => {
      for (const job of jobs) {
        await throttleByDynamicRate(db);
        await dispatchOutgoingMessage(db, job.data.messageId, registry);
      }
    },
  );
}
