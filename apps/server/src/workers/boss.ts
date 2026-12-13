import type { QueueHealthDto, QueueStatsDto } from '@finenumbers/shared';
import PgBoss from 'pg-boss';
import type { Pool } from 'pg';
import { getConfig } from '../config.js';
import type { Database } from '../db/client.js';
import type { PstnLookupProvider } from '../integrations/pstn/pstn-client.js';
import type { ProviderRegistry } from '../integrations/runexis/factory.js';
import { getRawSettings } from '../services/settings.service.js';
import {
  dispatchOutgoingMessage,
  requeueOrphanedQueuedMessages,
  type ReconcileSentSmsPayload,
} from '../services/sms.service.js';
import { registerPollSmsWorker, SMS_POLL_QUEUE } from './poll-sms.worker.js';
import {
  registerReconcileSentWorker,
  registerSendSmsWorker,
  SMS_RECONCILE_SENT_QUEUE,
  SMS_SEND_QUEUE,
} from './send-sms.worker.js';
import { NUMBERS_SYNC_QUEUE, registerSyncNumbersWorker } from './sync-numbers.worker.js';
import { registerTtlExpireWorker, TTL_EXPIRE_QUEUE } from './ttl-expire.worker.js';

export const ALL_QUEUES = [
  SMS_SEND_QUEUE,
  SMS_RECONCILE_SENT_QUEUE,
  SMS_POLL_QUEUE,
  TTL_EXPIRE_QUEUE,
  NUMBERS_SYNC_QUEUE,
] as const;

export interface WorkerRuntime {
  boss: PgBoss | null;
  enqueueSend: (messageId: string) => Promise<void>;
  enqueueSendBatch: (messageIds: string[]) => Promise<void>;
  enqueueReconcileSent: (payload: ReconcileSentSmsPayload) => Promise<void>;
  getQueueHealth: () => Promise<QueueHealthDto>;
  stop: () => Promise<void>;
}

export async function startWorkerRuntime(options: {
  db: Database;
  pool: Pool;
  registry: ProviderRegistry;
  pstnProvider?: PstnLookupProvider;
  enableWorkers: boolean;
  databaseUrl?: string;
  bossSchema?: string;
  logger?: { info: (msg: string) => void; error: (err: unknown, msg?: string) => void };
}): Promise<WorkerRuntime> {
  const { db, pool, registry, pstnProvider, enableWorkers, bossSchema, logger } = options;

  if (!enableWorkers) {
    return {
      boss: null,
      enqueueSend: async (messageId: string) => {
        await dispatchOutgoingMessage(db, messageId, registry, { pstnProvider });
      },
      enqueueSendBatch: async (messageIds: string[]) => {
        for (const id of messageIds) {
          await dispatchOutgoingMessage(db, id, registry, { pstnProvider });
        }
      },
      enqueueReconcileSent: async () => {
        // No-op when workers are disabled
      },
      getQueueHealth: async () => ({
        queues: ALL_QUEUES.map((name) => ({
          name,
          created: 0,
          active: 0,
          completed: 0,
          failed: 0,
        })),
      }),
      stop: async () => {
        // No-op when workers are disabled
      },
    };
  }

  const boss = new PgBoss({
    connectionString: options.databaseUrl ?? getConfig().DATABASE_URL,
    ...(bossSchema ? { schema: bossSchema } : {}),
    deleteAfterDays: 7,
    archiveCompletedAfterSeconds: 3600,
    monitorStateIntervalSeconds: 30,
  });

  boss.on('error', (err) => {
    logger?.error(err, 'pg-boss error');
  });

  const enqueueReconcileSent = async (payload: ReconcileSentSmsPayload) => {
    await boss.send(SMS_RECONCILE_SENT_QUEUE, payload, {
      singletonKey: payload.outgoingMessageId,
    });
  };

  await boss.start();
  await registerReconcileSentWorker(boss, db);
  await registerSendSmsWorker(boss, db, registry, pstnProvider, enqueueReconcileSent);
  await registerPollSmsWorker(boss, db, registry);
  await registerTtlExpireWorker(boss, db);
  await registerSyncNumbersWorker(boss, db, registry, pstnProvider);

  const enqueueSend = async (messageId: string) => {
    await boss.send(SMS_SEND_QUEUE, { messageId }, { singletonKey: messageId });
  };

  const enqueueSendBatch = async (messageIds: string[]) => {
    if (messageIds.length === 0) return;
    const CHUNK_SIZE = 500;
    for (let i = 0; i < messageIds.length; i += CHUNK_SIZE) {
      const slice = messageIds.slice(i, i + CHUNK_SIZE);
      const jobs = slice.map((messageId) => ({
        name: SMS_SEND_QUEUE,
        data: { messageId },
        singletonKey: messageId,
      }));
      await boss.insert(jobs);
    }
  };

  let stopped = false;
  let pollTimer: NodeJS.Timeout | null = null;
  let ttlTimer: NodeJS.Timeout | null = null;
  let numSyncTimer: NodeJS.Timeout | null = null;
  let orphanTimer: NodeJS.Timeout | null = null;

  const schedulePollLoop = async () => {
    if (stopped) return;
    let intervalSec = 20;
    try {
      const settings = await getRawSettings(db);
      intervalSec = Math.max(5, Math.min(300, settings.pollIntervalSec));
      await boss.send(SMS_POLL_QUEUE, {}, { singletonKey: 'sms-poll-tick' });
    } catch (err) {
      logger?.error(err, 'Failed to enqueue sms.poll');
    }
    if (!stopped) {
      pollTimer = setTimeout(() => {
        void schedulePollLoop();
      }, intervalSec * 1000);
      pollTimer.unref?.();
    }
  };

  const scheduleTtlLoop = async () => {
    if (stopped) return;
    try {
      await boss.send(TTL_EXPIRE_QUEUE, {}, { singletonKey: 'billing-ttl-tick' });
    } catch (err) {
      logger?.error(err, 'Failed to enqueue billing.ttl-expire');
    }
    if (!stopped) {
      ttlTimer = setTimeout(() => {
        void scheduleTtlLoop();
      }, 5 * 60 * 1000);
      ttlTimer.unref?.();
    }
  };

  const scheduleNumbersSyncLoop = async () => {
    if (stopped) return;
    let intervalMin = 60;
    try {
      const settings = await getRawSettings(db);
      intervalMin = Math.max(5, Math.min(1440, settings.numbersSyncIntervalMin));
      await boss.send(NUMBERS_SYNC_QUEUE, {}, { singletonKey: 'numbers-sync-tick' });
    } catch (err) {
      logger?.error(err, 'Failed to enqueue numbers.sync');
    }
    if (!stopped) {
      numSyncTimer = setTimeout(() => {
        void scheduleNumbersSyncLoop();
      }, intervalMin * 60 * 1000);
      numSyncTimer.unref?.();
    }
  };

  const scheduleOrphanSweepLoop = async () => {
    if (stopped) return;
    try {
      const { requeuedCount } = await requeueOrphanedQueuedMessages(db, enqueueSendBatch, {
        bossSchema,
      });
      if (requeuedCount > 0) {
        logger?.info(`Re-enqueued ${requeuedCount} orphaned queued SMS messages`);
      }
    } catch (err) {
      logger?.error(err, 'Failed to sweep orphaned queued SMS messages');
    }
    if (!stopped) {
      orphanTimer = setTimeout(() => {
        void scheduleOrphanSweepLoop();
      }, 60 * 1000);
      orphanTimer.unref?.();
    }
  };

  // Start background scheduling loops after a short delay
  pollTimer = setTimeout(() => void schedulePollLoop(), 5000);
  pollTimer.unref?.();
  ttlTimer = setTimeout(() => void scheduleTtlLoop(), 15000);
  ttlTimer.unref?.();
  numSyncTimer = setTimeout(() => void scheduleNumbersSyncLoop(), 30000);
  numSyncTimer.unref?.();
  orphanTimer = setTimeout(() => void scheduleOrphanSweepLoop(), 10000);
  orphanTimer.unref?.();

  logger?.info('pg-boss worker runtime started');

  return {
    boss,
    enqueueSend,
    enqueueSendBatch,
    enqueueReconcileSent,
    getQueueHealth: async (): Promise<QueueHealthDto> => {
      try {
        const schemaIdent =
          bossSchema && /^[a-zA-Z0-9_]+$/.test(bossSchema) ? bossSchema : 'pgboss';
        const res = await pool.query<{
          name: string;
          created: string;
          active: string;
          completed: string;
          failed: string;
        }>(`
          SELECT
            name,
            COUNT(*) FILTER (WHERE state IN ('created', 'retry'))::text AS created,
            COUNT(*) FILTER (WHERE state = 'active')::text AS active,
            COUNT(*) FILTER (WHERE state = 'completed')::text AS completed,
            COUNT(*) FILTER (WHERE state = 'failed')::text AS failed
          FROM "${schemaIdent}".job
          WHERE name = ANY($1)
          GROUP BY name
        `, [ALL_QUEUES]);

        const byName = new Map(res.rows.map((r) => [r.name, r]));
        const queues: QueueStatsDto[] = ALL_QUEUES.map((name) => {
          const row = byName.get(name);
          return {
            name,
            created: Number(row?.created ?? 0),
            active: Number(row?.active ?? 0),
            completed: Number(row?.completed ?? 0),
            failed: Number(row?.failed ?? 0),
          };
        });
        return { queues };
      } catch {
        return {
          queues: ALL_QUEUES.map((name) => ({
            name,
            created: 0,
            active: 0,
            completed: 0,
            failed: 0,
          })),
        };
      }
    },
    stop: async () => {
      stopped = true;
      if (pollTimer) clearTimeout(pollTimer);
      if (ttlTimer) clearTimeout(ttlTimer);
      if (numSyncTimer) clearTimeout(numSyncTimer);
      if (orphanTimer) clearTimeout(orphanTimer);
      await boss.stop({ graceful: true, timeout: 10000 });
    },
  };
}
