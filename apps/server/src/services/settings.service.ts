import type { SystemSettingsDto, UpdateSystemSettingsRequest } from '@finenumbers/shared';
import { eq } from 'drizzle-orm';
import { getConfig } from '../config.js';
import type { Database } from '../db/client.js';
import { systemSettings, type SystemSettingsRow } from '../db/schema.js';
import { getProviderRegistry, type ProviderRegistry } from '../integrations/runexis/factory.js';
import { encryptSecret, generateRandomToken } from '../lib/crypto.js';
import { badRequest } from '../lib/errors.js';

export type AdminSystemSettingsView = SystemSettingsDto & {
  lastTtlCheckAt?: string | null;
  updatedAt?: string;
};

export interface UpdateSettingsInput extends UpdateSystemSettingsRequest {
  clearRunexisPassword?: boolean;
}

export function buildWebhookUrls(publicBaseUrl: string, webhookSecret: string): {
  dlrWebhookUrl?: string;
  inboundWebhookUrl?: string;
} {
  const base = publicBaseUrl.trim().replace(/\/+$/, '');
  if (!base || !webhookSecret) {
    return {};
  }
  return {
    dlrWebhookUrl: `${base}/api/hooks/delivery/${webhookSecret}`,
    inboundWebhookUrl: `${base}/api/hooks/inbound/${webhookSecret}`,
  };
}

export function toAdminSettingsView(
  row: SystemSettingsRow,
  providerWebhooks?: { dlrUrl?: string | null; hookUrl?: string | null },
): AdminSystemSettingsView {
  const { dlrWebhookUrl, inboundWebhookUrl } = buildWebhookUrls(
    row.publicBaseUrl,
    row.webhookSecret,
  );
  return {
    runexisBaseUrl: row.runexisBaseUrl,
    runexisEmail: row.runexisEmail,
    runexisPasswordSet: Boolean(row.runexisPasswordEncrypted),
    dlrTtlHours: row.dlrTtlHours,
    sendRatePerSec: row.sendRatePerSec,
    maxXlsxRows: row.maxXlsxRows,
    maxSmsPdu: row.maxSmsPdu,
    pollIntervalSec: row.pollIntervalSec,
    numbersSyncIntervalMin: row.numbersSyncIntervalMin,
    publicBaseUrl: row.publicBaseUrl,
    webhookSecret: row.webhookSecret,
    dlrWebhookUrl,
    inboundWebhookUrl,
    ...(providerWebhooks !== undefined
      ? {
          runexisCurrentDlrUrl: providerWebhooks.dlrUrl ?? null,
          runexisCurrentHookUrl: providerWebhooks.hookUrl ?? null,
        }
      : {}),
    lastNumbersSyncAt: row.lastNumbersSyncAt?.toISOString() ?? null,
    lastPollAt: row.lastStatsSyncAt?.toISOString() ?? null,
    lastTtlCheckAt: row.lastTtlCheckAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function getRawSettings(db: Database): Promise<SystemSettingsRow> {
  const rows = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.id, 1))
    .limit(1);

  if (rows.length > 0) {
    return rows[0];
  }

  const cfg = getConfig();
  const encryptedPass = cfg.RUNEXIS_PASSWORD ? encryptSecret(cfg.RUNEXIS_PASSWORD) : null;
  const [inserted] = await db
    .insert(systemSettings)
    .values({
      id: 1,
      runexisBaseUrl: cfg.RUNEXIS_BASE_URL,
      runexisEmail: cfg.RUNEXIS_EMAIL,
      runexisPasswordEncrypted: encryptedPass,
      dlrTtlHours: cfg.DLR_TTL_HOURS,
      sendRatePerSec: cfg.SEND_RATE_PER_SEC,
      maxXlsxRows: cfg.MAX_XLSX_ROWS,
      maxSmsPdu: cfg.MAX_SMS_PDU,
      pollIntervalSec: cfg.POLL_INTERVAL_SEC,
      numbersSyncIntervalMin: cfg.NUMBERS_SYNC_INTERVAL_MIN,
      publicBaseUrl: cfg.PUBLIC_BASE_URL,
      webhookSecret: cfg.WEBHOOK_SECRET || generateRandomToken(24),
    })
    .onConflictDoNothing({ target: systemSettings.id })
    .returning();

  if (inserted) return inserted;

  const [reloaded] = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.id, 1))
    .limit(1);
  return reloaded;
}

export async function getAdminSettings(
  db: Database,
  registry: ProviderRegistry = getProviderRegistry(),
  includeRemoteWebhooks = false,
): Promise<AdminSystemSettingsView> {
  const row = await getRawSettings(db);
  let providerWebhooks: { dlrUrl?: string | null; hookUrl?: string | null } | undefined;

  if (includeRemoteWebhooks) {
    try {
      const client = registry.getClient(row);
      const remote = await client.getSmsSettings();
      providerWebhooks = {
        dlrUrl: remote.dlrUrl ?? null,
        hookUrl: remote.hookUrl ?? null,
      };
    } catch {
      providerWebhooks = undefined;
    }
  }

  return toAdminSettingsView(row, providerWebhooks);
}

export async function updateAdminSettings(
  db: Database,
  input: UpdateSettingsInput,
  registry: ProviderRegistry = getProviderRegistry(),
): Promise<AdminSystemSettingsView> {
  const current = await getRawSettings(db);

  const patch: Partial<typeof systemSettings.$inferInsert> = {
    updatedAt: new Date(),
  };

  let shouldClearAuthCache = false;

  if (input.runexisBaseUrl !== undefined) {
    const trimmed = input.runexisBaseUrl.trim().replace(/\/+$/, '');
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('protocol');
      }
    } catch {
      throw badRequest('Некорректный Base URL для Runexis DIDAPI');
    }
    patch.runexisBaseUrl = trimmed;
    if (trimmed !== current.runexisBaseUrl) shouldClearAuthCache = true;
  }

  if (input.runexisEmail !== undefined) {
    patch.runexisEmail = input.runexisEmail.trim();
    if (patch.runexisEmail !== current.runexisEmail) shouldClearAuthCache = true;
  }

  if (input.clearRunexisPassword) {
    patch.runexisPasswordEncrypted = null;
    shouldClearAuthCache = true;
  } else if (input.runexisPassword !== undefined && input.runexisPassword.length > 0) {
    patch.runexisPasswordEncrypted = encryptSecret(input.runexisPassword);
    shouldClearAuthCache = true;
  }

  if (input.dlrTtlHours !== undefined) {
    if (!Number.isInteger(input.dlrTtlHours) || input.dlrTtlHours < 1 || input.dlrTtlHours > 168) {
      throw badRequest('TTL возврата холда должен быть от 1 до 168 часов');
    }
    patch.dlrTtlHours = input.dlrTtlHours;
  }

  if (input.sendRatePerSec !== undefined) {
    if (
      !Number.isInteger(input.sendRatePerSec) ||
      input.sendRatePerSec < 1 ||
      input.sendRatePerSec > 100
    ) {
      throw badRequest('Скорость отправки должна быть от 1 до 100 SMS/сек');
    }
    patch.sendRatePerSec = input.sendRatePerSec;
  }

  if (input.maxXlsxRows !== undefined) {
    if (
      !Number.isInteger(input.maxXlsxRows) ||
      input.maxXlsxRows < 10 ||
      input.maxXlsxRows > 100000
    ) {
      throw badRequest('Лимит строк XLSX должен быть от 10 до 100 000');
    }
    patch.maxXlsxRows = input.maxXlsxRows;
  }

  if (input.maxSmsPdu !== undefined) {
    if (!Number.isInteger(input.maxSmsPdu) || input.maxSmsPdu < 1 || input.maxSmsPdu > 20) {
      throw badRequest('Максимум PDU в SMS должен быть от 1 до 20');
    }
    patch.maxSmsPdu = input.maxSmsPdu;
  }

  if (input.pollIntervalSec !== undefined) {
    if (
      !Number.isInteger(input.pollIntervalSec) ||
      input.pollIntervalSec < 5 ||
      input.pollIntervalSec > 300
    ) {
      throw badRequest('Интервал поллинга должен быть от 5 до 300 секунд');
    }
    patch.pollIntervalSec = input.pollIntervalSec;
  }

  if (input.numbersSyncIntervalMin !== undefined) {
    if (
      !Number.isInteger(input.numbersSyncIntervalMin) ||
      input.numbersSyncIntervalMin < 5 ||
      input.numbersSyncIntervalMin > 1440
    ) {
      throw badRequest('Интервал синхронизации номеров должен быть от 5 до 1440 минут');
    }
    patch.numbersSyncIntervalMin = input.numbersSyncIntervalMin;
  }

  if (input.publicBaseUrl !== undefined) {
    const trimmed = input.publicBaseUrl.trim().replace(/\/+$/, '');
    if (trimmed.length > 0) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('protocol');
        }
      } catch {
        throw badRequest('Некорректный публичный URL сервиса');
      }
    }
    patch.publicBaseUrl = trimmed;
  }

  const [updated] = await db
    .update(systemSettings)
    .set(patch)
    .where(eq(systemSettings.id, 1))
    .returning();

  if (shouldClearAuthCache) {
    registry.invalidateLiveCache();
  }

  return toAdminSettingsView(updated);
}

export async function regenerateWebhookSecret(db: Database): Promise<AdminSystemSettingsView> {
  await getRawSettings(db);
  const nextSecret = generateRandomToken(24);
  const [updated] = await db
    .update(systemSettings)
    .set({
      webhookSecret: nextSecret,
      updatedAt: new Date(),
    })
    .where(eq(systemSettings.id, 1))
    .returning();
  return toAdminSettingsView(updated);
}

export async function touchSyncTimestamp(
  db: Database,
  field: 'lastNumbersSyncAt' | 'lastStatsSyncAt' | 'lastTtlCheckAt',
): Promise<void> {
  await db
    .update(systemSettings)
    .set({ [field]: new Date() })
    .where(eq(systemSettings.id, 1));
}
