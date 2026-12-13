import PgBoss from 'pg-boss';
import type { Database } from '../db/client.js';
import type { PstnLookupProvider } from '../integrations/pstn/pstn-client.js';
import type { ProviderRegistry } from '../integrations/runexis/factory.js';
import { markOutgoingSentAndAdjustHold } from '../services/billing.service.js';
import { getRawSettings } from '../services/settings.service.js';
import {
  dispatchOutgoingMessage,
  type ReconcileSentSmsPayload,
} from '../services/sms.service.js';

export const SMS_SEND_QUEUE = 'sms.send';
export const SMS_RECONCILE_SENT_QUEUE = 'sms.reconcile-sent';

export interface SendSmsJobData {
  messageId: string;
}

const RATE_CACHE_TTL_MS = 5_000;
let lastSendTimestampMs = 0;
let cachedSendRatePerSec = 10;
let cachedSendRateAtMs = 0;

export function resetSendRateCacheForTests(): void {
  lastSendTimestampMs = 0;
  cachedSendRatePerSec = 10;
  cachedSendRateAtMs = 0;
}

async function getCachedSendRatePerSec(db: Database): Promise<number> {
  const now = Date.now();
  if (now - cachedSendRateAtMs > RATE_CACHE_TTL_MS) {
    try {
      const settings = await getRawSettings(db);
      cachedSendRatePerSec = Math.max(1, Math.min(100, settings.sendRatePerSec));
    } catch (err) {
      // Preserve last known sendRatePerSec on transient DB hiccups so we never fail an entire batch
      console.error('Failed to refresh sendRatePerSec setting (using cached rate):', err);
    } finally {
      cachedSendRateAtMs = now;
    }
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
  enqueueReconcileSent?: (payload: ReconcileSentSmsPayload) => Promise<void>,
): Promise<void> {
  const expireInSeconds = 300;
  // Stop starting new jobs in a batch well before pg-boss expires the active lock
  const batchSafetyWindowMs = (expireInSeconds - 60) * 1000;

  const queueOptions = {
    name: SMS_SEND_QUEUE,
    policy: 'stately' as const,
    retryLimit: 2,
    retryDelay: 5,
    retryBackoff: true,
    expireInSeconds,
  };
  await boss.createQueue(SMS_SEND_QUEUE, queueOptions);
  await boss.updateQueue(SMS_SEND_QUEUE, queueOptions);

  await boss.work<SendSmsJobData>(
    SMS_SEND_QUEUE,
    { batchSize: 5, pollingIntervalSeconds: 0.5, includeMetadata: true },
    async (jobs) => {
      const batchDeadlineMs = Date.now() + batchSafetyWindowMs;
      for (const job of jobs) {
        const canRetry = job.retryCount < job.retryLimit;
        if (Date.now() >= batchDeadlineMs && canRetry) {
          if (jobs.length === 1) {
            throw new Error('Batch deadline exceeded before dispatch');
          }
          await boss.fail(SMS_SEND_QUEUE, job.id, {
            message: 'Batch deadline exceeded before dispatch',
          });
          continue;
        }
        try {
          await throttleByDynamicRate(db);
          await dispatchOutgoingMessage(db, job.data.messageId, registry, {
            allowRetry: canRetry,
            pstnProvider,
            enqueueReconcileSent,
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

export async function registerReconcileSentWorker(boss: PgBoss, db: Database): Promise<void> {
  const queueOptions = {
    name: SMS_RECONCILE_SENT_QUEUE,
    policy: 'stately' as const,
    retryLimit: 10,
    retryDelay: 5,
    retryBackoff: true,
    expireInSeconds: 120,
  };
  await boss.createQueue(SMS_RECONCILE_SENT_QUEUE, queueOptions);
  await boss.updateQueue(SMS_RECONCILE_SENT_QUEUE, queueOptions);

  await boss.work<ReconcileSentSmsPayload>(
    SMS_RECONCILE_SENT_QUEUE,
    { batchSize: 5, pollingIntervalSeconds: 2 },
    async (jobs) => {
      for (const job of jobs) {
        try {
          await markOutgoingSentAndAdjustHold(db, job.data);
        } catch (err) {
          if (jobs.length === 1) {
            throw err;
          }
          await boss.fail(SMS_RECONCILE_SENT_QUEUE, job.id, {
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
  );
}
