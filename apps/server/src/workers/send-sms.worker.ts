import PgBoss from 'pg-boss';
import type { Database } from '../db/client.js';
import type { PstnLookupProvider } from '../integrations/pstn/pstn-client.js';
import type { ProviderRegistry } from '../integrations/runexis/factory.js';
import { getRawSettings } from '../services/settings.service.js';
import { dispatchOutgoingMessage } from '../services/sms.service.js';

export const SMS_SEND_QUEUE = 'sms.send';

export interface SendSmsJobData {
  messageId: string;
}

const RATE_CACHE_TTL_MS = 5_000;
let lastSendTimestampMs = 0;
let cachedSendRatePerSec = 10;
let cachedSendRateAtMs = 0;

async function getCachedSendRatePerSec(db: Database): Promise<number> {
  const now = Date.now();
  if (now - cachedSendRateAtMs > RATE_CACHE_TTL_MS) {
    const settings = await getRawSettings(db);
    cachedSendRatePerSec = Math.max(1, Math.min(100, settings.sendRatePerSec));
    cachedSendRateAtMs = now;
  }
  return cachedSendRatePerSec;
}

async function throttleByDynamicRate(db: Database): Promise<void> {
  const rate = await getCachedSendRatePerSec(db);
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
  pstnProvider?: PstnLookupProvider,
): Promise<void> {
  const expireInSeconds = 300;
  // Stop starting new jobs in a batch well before pg-boss expires the active lock
  const batchSafetyWindowMs = (expireInSeconds - 60) * 1000;

  await boss.createQueue(SMS_SEND_QUEUE, {
    name: SMS_SEND_QUEUE,
    retryLimit: 2,
    retryDelay: 5,
    retryBackoff: true,
    expireInSeconds,
  });

  await boss.work<SendSmsJobData>(
    SMS_SEND_QUEUE,
    { batchSize: 5, pollingIntervalSeconds: 0.5, includeMetadata: true },
    async (jobs) => {
      const batchDeadlineMs = Date.now() + batchSafetyWindowMs;
      for (const job of jobs) {
        if (Date.now() >= batchDeadlineMs) {
          if (jobs.length === 1) {
            throw new Error('Batch deadline exceeded before dispatch');
          }
          await boss.fail(SMS_SEND_QUEUE, job.id, {
            message: 'Batch deadline exceeded before dispatch',
          });
          continue;
        }
        await throttleByDynamicRate(db);
        const canRetry = job.retryCount < job.retryLimit;
        try {
          await dispatchOutgoingMessage(db, job.data.messageId, registry, {
            allowRetry: canRetry,
            pstnProvider,
          });
        } catch (err) {
          if (jobs.length === 1) {
            throw err;
          }
          await boss.fail(SMS_SEND_QUEUE, job.id, {
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
  );
}
