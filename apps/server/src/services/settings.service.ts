import dns from 'node:dns/promises';
import net from 'node:net';
import { isPrivateOrReservedIp } from '../lib/ip.js';
import type {
  RemoteWebhooksStatusDto,
  SystemSettingsDto,
  UpdateSystemSettingsRequest,
} from '@finenumbers/shared';
import { eq } from 'drizzle-orm';
import { getConfig } from '../config.js';
import type { Database } from '../db/client.js';
import { systemSettings, type SystemSettingsRow } from '../db/schema.js';
import { getProviderRegistry, type ProviderRegistry } from '../integrations/runexis/factory.js';
import { encryptSecret, generateRandomToken } from '../lib/crypto.js';
import { badRequest } from '../lib/errors.js';

export { isPrivateOrReservedIp };

export async function validateRunexisBaseUrl(
  rawUrl: string,
  options: {
    strict?: boolean;
    resolveDns?: boolean;
    lookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
  } = {},
): Promise<{ normalized: string; origin: string }> {
  const strict = options.strict ?? getConfig().NODE_ENV !== 'test';
  const resolveDns = options.resolveDns ?? strict;
  const trimmed = rawUrl.trim().replace(/\/+$/, '');

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw badRequest('Некорректный Base URL для Runexis DIDAPI');
  }

  if (parsed.username || parsed.password) {
    throw badRequest('Base URL не должен содержать учётные данные');
  }

  if (parsed.search || parsed.hash) {
    throw badRequest('Base URL не должен содержать query-параметры или фрагмент (#)');
  }

  if (strict) {
    if (parsed.protocol !== 'https:') {
      throw badRequest('Base URL для Runexis DIDAPI должен использовать протокол https://');
    }
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw badRequest('Некорректный Base URL для Runexis DIDAPI');
  }

  const rawHost = parsed.hostname.trim().replace(/\.+$/, '').toLowerCase();
  const unbracketedHost = rawHost.replace(/^\[|\]$/g, '');

  if (!unbracketedHost) {
    throw badRequest('Некорректный Base URL для Runexis DIDAPI');
  }

  if (strict) {
    if (
      unbracketedHost === 'localhost' ||
      unbracketedHost.endsWith('.localhost') ||
      unbracketedHost.endsWith('.local') ||
      unbracketedHost.endsWith('.internal') ||
      unbracketedHost.endsWith('.localdomain') ||
      unbracketedHost === 'metadata' ||
      unbracketedHost === 'metadata.google.internal'
    ) {
      throw badRequest('Запрещено указывать локальные или внутренние адреса для Runexis Base URL');
    }

    if (net.isIP(unbracketedHost)) {
      if (isPrivateOrReservedIp(unbracketedHost)) {
        throw badRequest('Запрещено указывать приватные, loopback или metadata IP-адреса');
      }
    } else {
      // Reject single-label internal Docker/hostnames (e.g. postgres, redis) and numeric IP encodings
      if (!unbracketedHost.includes('.') || /^(?:0x[0-9a-f]+|\d+)$/i.test(unbracketedHost)) {
        throw badRequest('Укажите публичное доменное имя для Runexis Base URL');
      }

      if (resolveDns) {
        const lookup =
          options.lookupFn ??
          ((hostname: string) => dns.lookup(hostname, { all: true }));
        let resolved: Array<{ address: string }>;
        try {
          resolved = await lookup(unbracketedHost);
        } catch {
          throw badRequest(
            'Не удалось разрешить DNS для указанного домена Runexis Base URL',
          );
        }
        if (!Array.isArray(resolved) || resolved.length === 0) {
          throw badRequest(
            'Не удалось разрешить DNS для указанного домена Runexis Base URL',
          );
        }
        for (const entry of resolved) {
          if (isPrivateOrReservedIp(entry.address)) {
            throw badRequest(
              'Домен Runexis Base URL указывает на приватный или локальный IP-адрес',
            );
          }
        }
      }
    }
  }

  return { normalized: trimmed, origin: parsed.origin };
}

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
  providerWebhooks?: {
    dlrUrl?: string | null;
    hookUrl?: string | null;
    fetchError?: string | null;
  },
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
          runexisWebhooksFetchError: providerWebhooks.fetchError ?? null,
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

export async function getRemoteProviderWebhooks(
  db: Database,
  registry: ProviderRegistry = getProviderRegistry(),
  timeoutMs = 8_000,
): Promise<RemoteWebhooksStatusDto> {
  const row = await getRawSettings(db);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const client = registry.getClient(row);
    const remote = await Promise.race([
      client.getSmsSettings(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error('Таймаут запроса настроек вебхуков из Runexis'));
        }, Math.max(500, timeoutMs));
        timer.unref?.();
      }),
    ]);
    return {
      runexisCurrentDlrUrl: remote.dlrUrl ?? null,
      runexisCurrentHookUrl: remote.hookUrl ?? null,
      runexisWebhooksFetchError: null,
    };
  } catch (err) {
    return {
      runexisCurrentDlrUrl: null,
      runexisCurrentHookUrl: null,
      runexisWebhooksFetchError:
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : 'Не удалось получить настройки вебхуков из Runexis',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function getAdminSettings(
  db: Database,
  registry: ProviderRegistry = getProviderRegistry(),
  includeRemoteWebhooks = false,
): Promise<AdminSystemSettingsView> {
  const row = await getRawSettings(db);
  let providerWebhooks:
    | { dlrUrl?: string | null; hookUrl?: string | null; fetchError?: string | null }
    | undefined;

  if (includeRemoteWebhooks) {
    const remote = await getRemoteProviderWebhooks(db, registry);
    providerWebhooks = {
      dlrUrl: remote.runexisCurrentDlrUrl,
      hookUrl: remote.runexisCurrentHookUrl,
      fetchError: remote.runexisWebhooksFetchError,
    };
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
  let hostOriginChanged = false;

  if (input.runexisBaseUrl !== undefined) {
    const { normalized, origin } = await validateRunexisBaseUrl(input.runexisBaseUrl);
    patch.runexisBaseUrl = normalized;
    if (normalized !== current.runexisBaseUrl) {
      shouldClearAuthCache = true;
      try {
        const currentOrigin = new URL(current.runexisBaseUrl).origin;
        hostOriginChanged = origin !== currentOrigin;
      } catch {
        hostOriginChanged = true;
      }
    }
  }

  if (input.runexisEmail !== undefined) {
    patch.runexisEmail = input.runexisEmail.trim();
    if (patch.runexisEmail !== current.runexisEmail) shouldClearAuthCache = true;
  }

  const hasNewPassword = input.runexisPassword !== undefined && input.runexisPassword.length > 0;
  if (input.clearRunexisPassword) {
    patch.runexisPasswordEncrypted = null;
    shouldClearAuthCache = true;
  } else if (hasNewPassword) {
    patch.runexisPasswordEncrypted = encryptSecret(input.runexisPassword!);
    shouldClearAuthCache = true;
  } else if (hostOriginChanged && current.runexisPasswordEncrypted) {
    // Prevent credential exfiltration to a different host: require re-entering the password on host change
    patch.runexisPasswordEncrypted = null;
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
  at: Date = new Date(),
): Promise<void> {
  await db
    .update(systemSettings)
    .set({ [field]: at })
    .where(eq(systemSettings.id, 1));
}
