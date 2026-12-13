import { formatPhoneDisplay, normalizePhone, type AdminNumberDto } from '@finenumbers/shared';
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { clientNumbers, clients, runexisNumbers } from '../db/schema.js';
import type { PstnLookupProvider } from '../integrations/pstn/pstn-client.js';
import { getProviderRegistry, type ProviderRegistry } from '../integrations/runexis/factory.js';
import { badRequest, conflict } from '../lib/errors.js';
import type { DbTx } from './billing.service.js';
import { lookupPhoneCarriersBatch } from './pstn.service.js';
import { getRawSettings, touchSyncTimestamp } from './settings.service.js';

export function canSendSms(flags: { smsDomOut: boolean; smsIntOut: boolean }): boolean {
  return flags.smsDomOut === true || flags.smsIntOut === true;
}

/**
 * Strictly READ-ONLY synchronization of numbers from Runexis DIDAPI.
 * Never buys, books, allocates, or refuses numbers.
 * Only stores numbers capable of sending outgoing SMS (smsDomOut || smsIntOut).
 */
export async function syncNumbersFromProvider(
  db: Database,
  registry: ProviderRegistry = getProviderRegistry(),
  options: { pstnProvider?: PstnLookupProvider } = {},
): Promise<{ syncedCount: number; totalScanned: number; smsEnabledCount: number }> {
  const settings = await getRawSettings(db);
  const provider = registry.getClient(settings);

  const remoteNumbers = await provider.listActiveNumbers();
  const now = new Date();
  let smsEnabledCount = 0;
  const sendablePhones: string[] = [];

  const [referencedRows, existingRows] = await Promise.all([
    db.select({ phoneNumber: clientNumbers.phoneNumber }).from(clientNumbers),
    db
      .select({
        phoneNumber: runexisNumbers.phoneNumber,
        smsIn: runexisNumbers.smsIn,
        smsDomOut: runexisNumbers.smsDomOut,
        smsIntOut: runexisNumbers.smsIntOut,
        smsInMass: runexisNumbers.smsInMass,
        blockStatus: runexisNumbers.blockStatus,
      })
      .from(runexisNumbers),
  ]);
  const referencedPhones = new Set(referencedRows.map((r) => r.phoneNumber));
  const existingMap = new Map(existingRows.map((r) => [r.phoneNumber, r]));

  const concurrency = 5;
  for (let i = 0; i < remoteNumbers.length; i += concurrency) {
    const chunk = remoteNumbers.slice(i, i + concurrency);
    await Promise.all(
      chunk.map(async (item) => {
        let smsAccount = null;
        let accountFetchFailed = false;
        try {
          smsAccount = await provider.getNumberSmsAccount(item.phoneNumber);
        } catch {
          accountFetchFailed = true;
        }

        const existing = existingMap.get(item.phoneNumber);

        // Preserve existing SMS flags on transient 5xx/network errors instead of disabling working numbers
        if (accountFetchFailed) {
          if (existing) {
            if (canSendSms(existing)) {
              smsEnabledCount += 1;
              sendablePhones.push(item.phoneNumber);
            }
            await db
              .update(runexisNumbers)
              .set({
                regionCode: item.regionCode,
                regionName: item.regionName,
                cityName: item.cityName,
                blockStatus: item.blockStatus,
                dataStatus: item.dataStatus,
                lastSyncedAt: now,
              })
              .where(eq(runexisNumbers.phoneNumber, item.phoneNumber));
          }
          return;
        }

        const smsIn = smsAccount?.in ?? false;
        const smsDomOut = smsAccount?.domOut ?? false;
        const smsIntOut = smsAccount?.intOut ?? false;
        const smsInMass = smsAccount?.inMass ?? false;
        const sendable = canSendSms({ smsDomOut, smsIntOut });

        if (sendable) {
          smsEnabledCount += 1;
          sendablePhones.push(item.phoneNumber);
          await db
            .insert(runexisNumbers)
            .values({
              phoneNumber: item.phoneNumber,
              regionCode: item.regionCode,
              regionName: item.regionName,
              cityName: item.cityName,
              blockStatus: item.blockStatus,
              dataStatus: item.dataStatus,
              smsIn,
              smsDomOut,
              smsIntOut,
              smsInMass,
              rawMeta: {
                ...item.rawMeta,
                smsAccount,
              },
              lastSyncedAt: now,
            })
            .onConflictDoUpdate({
              target: runexisNumbers.phoneNumber,
              set: {
                regionCode: item.regionCode,
                regionName: item.regionName,
                cityName: item.cityName,
                blockStatus: item.blockStatus,
                dataStatus: item.dataStatus,
                smsIn,
                smsDomOut,
                smsIntOut,
                smsInMass,
                rawMeta: {
                  ...item.rawMeta,
                  smsAccount,
                },
                lastSyncedAt: now,
              },
            });
          return;
        }

        if (existing && (referencedPhones.has(item.phoneNumber) || canSendSms(existing))) {
          await db
            .update(runexisNumbers)
            .set({
              regionCode: item.regionCode,
              regionName: item.regionName,
              cityName: item.cityName,
              blockStatus: item.blockStatus,
              dataStatus: item.dataStatus,
              smsIn,
              smsDomOut,
              smsIntOut,
              smsInMass,
              rawMeta: {
                ...item.rawMeta,
                smsAccount,
              },
              lastSyncedAt: now,
            })
            .where(eq(runexisNumbers.phoneNumber, item.phoneNumber));
        }
      }),
    );
  }

  // After a full sync (below pagination cap of 200*50=10000), disable numbers that vanished from Runexis
  if (remoteNumbers.length < 10_000) {
    const remotePhoneSet = new Set(remoteNumbers.map((r) => r.phoneNumber));
    const missingPhones = existingRows
      .filter(
        (r) =>
          !remotePhoneSet.has(r.phoneNumber) &&
          (r.smsIn || r.smsDomOut || r.smsIntOut || r.smsInMass || r.blockStatus === 'active'),
      )
      .map((r) => r.phoneNumber);

    if (missingPhones.length > 0) {
      await db
        .update(runexisNumbers)
        .set({
          blockStatus: 'inactive',
          smsIn: false,
          smsDomOut: false,
          smsIntOut: false,
          smsInMass: false,
          lastSyncedAt: now,
        })
        .where(inArray(runexisNumbers.phoneNumber, missingPhones));
    }
  }

  await db
    .delete(runexisNumbers)
    .where(
      and(
        eq(runexisNumbers.smsDomOut, false),
        eq(runexisNumbers.smsIntOut, false),
        sql`NOT EXISTS (SELECT 1 FROM ${clientNumbers} WHERE ${clientNumbers.phoneNumber} = ${runexisNumbers.phoneNumber})`,
      ),
    );

  // Best-effort warm PSTN cache for sendable numbers during background/manual sync so list endpoints stay cacheOnly
  if (sendablePhones.length > 0) {
    try {
      await lookupPhoneCarriersBatch(db, sendablePhones, {
        provider: options.pstnProvider,
        maxLiveLookups: 50,
        timeBudgetMs: 10_000,
      });
    } catch {
      // Non-fatal cache warm-up
    }
  }

  await touchSyncTimestamp(db, 'lastNumbersSyncAt');

  return {
    syncedCount: smsEnabledCount,
    totalScanned: remoteNumbers.length,
    smsEnabledCount,
  };
}

export async function listAdminNumbers(
  db: Database,
  filters: {
    status?: 'all' | 'free' | 'assigned';
    search?: string;
    pstnProvider?: PstnLookupProvider;
  } = {},
): Promise<AdminNumberDto[]> {
  const [allNums, activeAssignments] = await Promise.all([
    db
      .select()
      .from(runexisNumbers)
      .where(or(eq(runexisNumbers.smsDomOut, true), eq(runexisNumbers.smsIntOut, true))),
    db
      .select({
        phoneNumber: clientNumbers.phoneNumber,
        clientId: clientNumbers.clientId,
        assignedAt: clientNumbers.assignedAt,
        companyName: clients.companyName,
      })
      .from(clientNumbers)
      .innerJoin(clients, eq(clientNumbers.clientId, clients.id))
      .where(isNull(clientNumbers.unassignedAt)),
  ]);

  const assignMap = new Map(activeAssignments.map((a) => [a.phoneNumber, a]));
  const sendableNums = allNums.filter((n) => canSendSms(n));
  const carrierMap = await lookupPhoneCarriersBatch(
    db,
    sendableNums.map((n) => n.phoneNumber),
    { provider: filters.pstnProvider, maxLiveLookups: 20, timeBudgetMs: 3_000 },
  );

  let result: AdminNumberDto[] = sendableNums.map((n) => {
    const assigned = assignMap.get(n.phoneNumber);
    const norm = normalizePhone(n.phoneNumber);
    const key = norm.valid && norm.normalized ? norm.normalized : n.phoneNumber;
    const carrier = carrierMap.get(key);
    const operator = carrier?.found && carrier.operator ? carrier.operator : null;
    const garTerritory = carrier?.found && carrier.garTerritory ? carrier.garTerritory : null;

    return {
      phoneNumber: n.phoneNumber,
      regionCode: n.regionCode || null,
      regionName: n.regionName || null,
      cityName: n.cityName || null,
      operator,
      garTerritory,
      blockStatus: n.blockStatus || null,
      dataStatus: n.dataStatus || null,
      smsIn: n.smsIn,
      smsDomOut: n.smsDomOut,
      smsIntOut: n.smsIntOut,
      smsInMass: n.smsInMass,
      assignedClientId: assigned?.clientId ?? null,
      assignedClientName: assigned?.companyName ?? null,
      lastSyncedAt: n.lastSyncedAt.toISOString(),
    };
  });

  if (filters.status === 'free') {
    result = result.filter((n) => n.assignedClientId === null);
  } else if (filters.status === 'assigned') {
    result = result.filter((n) => n.assignedClientId !== null);
  }

  if (filters.search && filters.search.trim().length > 0) {
    const q = filters.search.trim().toLowerCase();
    const qDigits = q.replace(/\D/g, '');
    result = result.filter(
      (n) =>
        n.phoneNumber.toLowerCase().includes(q) ||
        formatPhoneDisplay(n.phoneNumber).toLowerCase().includes(q) ||
        (qDigits.length >= 2 && n.phoneNumber.includes(qDigits)) ||
        (n.operator?.toLowerCase().includes(q) ?? false) ||
        (n.garTerritory?.toLowerCase().includes(q) ?? false) ||
        (n.cityName?.toLowerCase().includes(q) ?? false) ||
        (n.regionName?.toLowerCase().includes(q) ?? false) ||
        (n.assignedClientName?.toLowerCase().includes(q) ?? false),
    );
  }

  result.sort((a, b) => a.phoneNumber.localeCompare(b.phoneNumber));
  return result;
}

export async function setClientNumbersInTx(
  tx: DbTx,
  clientId: number,
  phoneNumbers: string[],
): Promise<string[]> {
  const uniquePhones: string[] = [];
  const seenPhones = new Set<string>();
  for (const raw of phoneNumbers) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    const digits = trimmed.replace(/\D/g, '');
    const normalized =
      digits.length === 11 && digits.startsWith('8') && !trimmed.startsWith('+')
        ? `7${digits.slice(1)}`
        : digits;
    if (!normalized || normalized.length < 10 || normalized.length > 15) {
      throw badRequest(`Некорректный формат номера: ${trimmed || '(пусто)'}`);
    }
    if (!seenPhones.has(normalized)) {
      seenPhones.add(normalized);
      uniquePhones.push(normalized);
    }
  }

  if (uniquePhones.length > 0) {
    const existingNums = await tx
      .select({
        phoneNumber: runexisNumbers.phoneNumber,
        smsDomOut: runexisNumbers.smsDomOut,
        smsIntOut: runexisNumbers.smsIntOut,
      })
      .from(runexisNumbers)
      .where(inArray(runexisNumbers.phoneNumber, uniquePhones));

    const existingMap = new Map(existingNums.map((r) => [r.phoneNumber, r]));
    const missing = uniquePhones.filter((p) => !existingMap.has(p));
    if (missing.length > 0) {
      throw badRequest(`Номера не найдены в справочнике: ${missing.join(', ')}`);
    }

    const nonSms = uniquePhones.filter((p) => !canSendSms(existingMap.get(p)!));
    if (nonSms.length > 0) {
      throw badRequest(
        `Номера не поддерживают отправку исходящих SMS: ${nonSms.join(', ')}`,
      );
    }

    const conflicting = await tx
      .select({
        phoneNumber: clientNumbers.phoneNumber,
        clientId: clientNumbers.clientId,
      })
      .from(clientNumbers)
      .where(
        and(
          inArray(clientNumbers.phoneNumber, uniquePhones),
          isNull(clientNumbers.unassignedAt),
          ne(clientNumbers.clientId, clientId),
        ),
      );

    if (conflicting.length > 0) {
      throw conflict(
        `Номера уже назначены другому клиенту: ${conflicting.map((c) => c.phoneNumber).join(', ')}`,
      );
    }
  }

  const currentActive = await tx
    .select()
    .from(clientNumbers)
    .where(and(eq(clientNumbers.clientId, clientId), isNull(clientNumbers.unassignedAt)));

  const currentSet = new Set(currentActive.map((r) => r.phoneNumber));
  const targetSet = new Set(uniquePhones);

  const toUnassign = currentActive.filter((r) => !targetSet.has(r.phoneNumber));
  const toAssign = uniquePhones.filter((p) => !currentSet.has(p));

  if (toUnassign.length > 0) {
    await tx
      .update(clientNumbers)
      .set({ unassignedAt: new Date() })
      .where(
        inArray(
          clientNumbers.id,
          toUnassign.map((r) => r.id),
        ),
      );
  }

  if (toAssign.length > 0) {
    await tx.insert(clientNumbers).values(
      toAssign.map((phone) => ({
        clientId,
        phoneNumber: phone,
      })),
    );
  }

  return uniquePhones;
}

export async function setClientNumbers(
  db: Database,
  clientId: number,
  phoneNumbers: string[],
): Promise<string[]> {
  return db.transaction(async (tx) => setClientNumbersInTx(tx, clientId, phoneNumbers));
}

export async function getClientActiveNumber(
  db: Pick<Database, 'select'>,
  clientId: number,
  phoneNumber: string,
) {
  const cleaned = phoneNumber.replace(/\D/g, '');
  const rows = await db
    .select({
      phoneNumber: runexisNumbers.phoneNumber,
      smsIn: runexisNumbers.smsIn,
      smsDomOut: runexisNumbers.smsDomOut,
      smsIntOut: runexisNumbers.smsIntOut,
    })
    .from(clientNumbers)
    .innerJoin(runexisNumbers, eq(clientNumbers.phoneNumber, runexisNumbers.phoneNumber))
    .where(
      and(
        eq(clientNumbers.clientId, clientId),
        eq(clientNumbers.phoneNumber, cleaned),
        isNull(clientNumbers.unassignedAt),
      ),
    )
    .limit(1);

  return rows[0] ?? null;
}

export async function findActiveClientIdByPhoneNumber(
  db: Database,
  phoneNumber: string,
): Promise<number | null> {
  const cleaned = phoneNumber.replace(/\D/g, '');
  const rows = await db
    .select({ clientId: clientNumbers.clientId })
    .from(clientNumbers)
    .where(and(eq(clientNumbers.phoneNumber, cleaned), isNull(clientNumbers.unassignedAt)))
    .limit(1);
  return rows[0]?.clientId ?? null;
}
