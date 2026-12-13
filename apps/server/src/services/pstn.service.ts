import { normalizePhone, type PhoneCarrierInfoDto } from '@finenumbers/shared';
import { and, eq, gt, gte, lte, or, sql } from 'drizzle-orm';
import { getConfig } from '../config.js';
import type { Database } from '../db/client.js';
import { pstnRangeCache } from '../db/schema.js';
import {
  getDefaultPstnProvider,
  type PstnLookupProvider,
  type PstnRangeMatch,
} from '../integrations/pstn/pstn-client.js';

export interface ParsedRuNational10 {
  normalized: string; // 7XXXXXXXXXX
  phone10: string; // XXXXXXXXXX
  abc: string; // 3 digits
  localNum: number; // 0..9999999
}

export function extractRuNational10(rawPhone: string): ParsedRuNational10 | null {
  const norm = normalizePhone(rawPhone);
  if (!norm.valid || !norm.normalized || norm.direction !== 'ru') {
    return null;
  }
  if (norm.normalized.length !== 11 || !norm.normalized.startsWith('7')) {
    return null;
  }
  const phone10 = norm.normalized.slice(1);
  if (!/^\d{10}$/.test(phone10)) {
    return null;
  }
  return {
    normalized: norm.normalized,
    phone10,
    abc: phone10.slice(0, 3),
    localNum: Number(phone10.slice(3)),
  };
}

interface CachedRangeEntry extends PstnRangeMatch {
  expiresAtMs: number;
}

const POSITIVE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours (PSTN updates daily at 18:00 MSK)
const NEGATIVE_TTL_MS = 60 * 60 * 1000; // 1 hour
const MAX_MEMORY_RANGES = 10_000;
const MAX_NEGATIVE_ENTRIES = 10_000;
const PSTN_CIRCUIT_FAILURE_THRESHOLD = 5;
const PSTN_CIRCUIT_OPEN_MS = 60_000;
const DEFAULT_BATCH_TIME_BUDGET_MS = 4_000;

const rangesByAbc = new Map<string, CachedRangeEntry[]>();
let totalMemoryRanges = 0;
const negativeByPhone10 = new Map<string, number>();
const inFlightByPhone10 = new Map<string, Promise<PstnRangeMatch | null>>();
let consecutiveUpstreamFailures = 0;
let circuitOpenUntilMs = 0;

export function resetPstnMemoryCacheForTests(): void {
  rangesByAbc.clear();
  totalMemoryRanges = 0;
  negativeByPhone10.clear();
  inFlightByPhone10.clear();
  consecutiveUpstreamFailures = 0;
  circuitOpenUntilMs = 0;
}

function isCircuitOpen(nowMs: number = Date.now()): boolean {
  return circuitOpenUntilMs > nowMs;
}

function getFromMemoryCache(
  abc: string,
  localNum: number,
  nowMs: number,
): PstnRangeMatch | null {
  const list = rangesByAbc.get(abc);
  if (!list || list.length === 0) return null;

  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (entry.expiresAtMs <= nowMs) {
      list.splice(i, 1);
      totalMemoryRanges = Math.max(0, totalMemoryRanges - 1);
      i--;
      continue;
    }
    if (localNum >= entry.rangeStart && localNum <= entry.rangeEnd) {
      return {
        abc: entry.abc,
        rangeStart: entry.rangeStart,
        rangeEnd: entry.rangeEnd,
        operator: entry.operator,
        garTerritory: entry.garTerritory,
      };
    }
  }
  return null;
}

function putInMemoryCache(match: PstnRangeMatch, nowMs: number, explicitExpiresAtMs?: number): void {
  const expiresAtMs =
    explicitExpiresAtMs !== undefined
      ? Math.min(nowMs + POSITIVE_TTL_MS, explicitExpiresAtMs)
      : nowMs + POSITIVE_TTL_MS;
  if (expiresAtMs <= nowMs) {
    return;
  }
  if (totalMemoryRanges >= MAX_MEMORY_RANGES) {
    rangesByAbc.clear();
    totalMemoryRanges = 0;
  }
  let list = rangesByAbc.get(match.abc);
  if (!list) {
    list = [];
    rangesByAbc.set(match.abc, list);
  }
  const existingIdx = list.findIndex(
    (e) => e.rangeStart === match.rangeStart && e.rangeEnd === match.rangeEnd,
  );
  if (existingIdx >= 0) {
    list[existingIdx] = { ...match, expiresAtMs };
  } else {
    list.push({ ...match, expiresAtMs });
    totalMemoryRanges += 1;
  }
}

function isNegativelyCached(phone10: string, nowMs: number): boolean {
  const exp = negativeByPhone10.get(phone10);
  if (exp === undefined) return false;
  if (exp <= nowMs) {
    negativeByPhone10.delete(phone10);
    return false;
  }
  return true;
}

function putNegativeCache(phone10: string, nowMs: number): void {
  if (negativeByPhone10.size >= MAX_NEGATIVE_ENTRIES) {
    negativeByPhone10.clear();
  }
  negativeByPhone10.set(phone10, nowMs + NEGATIVE_TTL_MS);
}

async function upsertRangeInDb(db: Database, match: PstnRangeMatch): Promise<void> {
  try {
    await db
      .insert(pstnRangeCache)
      .values({
        abc: match.abc,
        rangeStart: match.rangeStart,
        rangeEnd: match.rangeEnd,
        operator: match.operator,
        garTerritory: match.garTerritory,
        fetchedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [pstnRangeCache.abc, pstnRangeCache.rangeStart, pstnRangeCache.rangeEnd],
        set: {
          operator: match.operator,
          garTerritory: match.garTerritory,
          fetchedAt: new Date(),
        },
      });
  } catch {
    // Cache persistence failure is non-fatal
  }
}

async function queryRangesFromDb(
  db: Database,
  items: ParsedRuNational10[],
): Promise<Map<string, PstnRangeMatch>> {
  const result = new Map<string, PstnRangeMatch>();
  if (items.length === 0) return result;

  const cutoff = new Date(Date.now() - POSITIVE_TTL_MS);
  const nowMs = Date.now();

  try {
    // Chunk DB OR predicates to stay comfortably small
    const CHUNK_SIZE = 50;
    for (let i = 0; i < items.length; i += CHUNK_SIZE) {
      const chunk = items.slice(i, i + CHUNK_SIZE);
      const predicates = chunk.map((it) =>
        and(
          eq(pstnRangeCache.abc, it.abc),
          lte(pstnRangeCache.rangeStart, it.localNum),
          gte(pstnRangeCache.rangeEnd, it.localNum),
        )!,
      );
      const rows = await db
        .select()
        .from(pstnRangeCache)
        .where(and(gt(pstnRangeCache.fetchedAt, cutoff), or(...predicates)));

      for (const row of rows) {
        const match: PstnRangeMatch = {
          abc: row.abc,
          rangeStart: row.rangeStart,
          rangeEnd: row.rangeEnd,
          operator: row.operator,
          garTerritory: row.garTerritory,
        };
        const dbExpiresAtMs = row.fetchedAt.getTime() + POSITIVE_TTL_MS;
        putInMemoryCache(match, nowMs, dbExpiresAtMs);
        for (const it of chunk) {
          if (
            it.abc === match.abc &&
            it.localNum >= match.rangeStart &&
            it.localNum <= match.rangeEnd
          ) {
            result.set(it.phone10, match);
          }
        }
      }
    }
  } catch {
    // DB cache lookup error is non-fatal; caller falls through to upstream/graceful null
  }

  return result;
}

async function fetchUpstreamDeduplicated(
  db: Database,
  parsed: ParsedRuNational10,
  provider: PstnLookupProvider,
): Promise<PstnRangeMatch | null> {
  const nowMs = Date.now();
  const memHit = getFromMemoryCache(parsed.abc, parsed.localNum, nowMs);
  if (memHit) return memHit;
  if (isNegativelyCached(parsed.phone10, nowMs)) return null;

  if (isCircuitOpen(nowMs)) return null;

  const existing = inFlightByPhone10.get(parsed.phone10);
  if (existing) return existing;

  const promise = (async (): Promise<PstnRangeMatch | null> => {
    try {
      const match = await provider.lookupByNational10(parsed.phone10);
      consecutiveUpstreamFailures = 0;
      circuitOpenUntilMs = 0;
      const doneMs = Date.now();
      if (match) {
        putInMemoryCache(match, doneMs);
        await upsertRangeInDb(db, match);
        return match;
      }
      putNegativeCache(parsed.phone10, doneMs);
      return null;
    } catch {
      consecutiveUpstreamFailures += 1;
      if (consecutiveUpstreamFailures >= PSTN_CIRCUIT_FAILURE_THRESHOLD) {
        circuitOpenUntilMs = Date.now() + PSTN_CIRCUIT_OPEN_MS;
      }
      // Transient upstream failure: do NOT store in negative cache, degrade gracefully
      return null;
    } finally {
      inFlightByPhone10.delete(parsed.phone10);
    }
  })();

  inFlightByPhone10.set(parsed.phone10, promise);
  return promise;
}

export interface LookupCarrierOptions {
  provider?: PstnLookupProvider;
  cacheOnly?: boolean;
  concurrency?: number;
  maxLiveLookups?: number;
  timeBudgetMs?: number;
}

export async function lookupPhoneCarrier(
  db: Database,
  rawPhone: string,
  options: LookupCarrierOptions = {},
): Promise<PhoneCarrierInfoDto> {
  const norm = normalizePhone(rawPhone);
  if (!norm.valid || !norm.normalized || !norm.direction) {
    return {
      phone: rawPhone.trim(),
      direction: null,
      operator: null,
      garTerritory: null,
      found: false,
    };
  }

  if (norm.direction !== 'ru') {
    return {
      phone: norm.normalized,
      direction: norm.direction,
      operator: null,
      garTerritory: null,
      found: false,
    };
  }

  const map = await lookupPhoneCarriersBatch(db, [norm.normalized], options);
  return (
    map.get(norm.normalized) ?? {
      phone: norm.normalized,
      direction: 'ru',
      operator: null,
      garTerritory: null,
      found: false,
    }
  );
}

export async function lookupPhoneCarriersBatch(
  db: Database,
  rawPhones: string[],
  options: LookupCarrierOptions = {},
): Promise<Map<string, PhoneCarrierInfoDto>> {
  const result = new Map<string, PhoneCarrierInfoDto>();
  if (rawPhones.length === 0) return result;

  const cfg = getConfig();
  const provider = options.provider ?? getDefaultPstnProvider();
  const allowLive =
    !options.cacheOnly &&
    (options.provider !== undefined || (cfg.PSTN_ENABLED && cfg.NODE_ENV !== 'test'));
  const concurrency = Math.max(1, Math.min(10, options.concurrency ?? 5));
  const maxLiveLookups = options.maxLiveLookups ?? Infinity;

  const ruToCheckDb: ParsedRuNational10[] = [];
  const seenPhone10 = new Set<string>();
  const nowMs = Date.now();

  for (const raw of rawPhones) {
    const norm = normalizePhone(raw);
    if (!norm.valid || !norm.normalized || !norm.direction) {
      continue;
    }
    if (result.has(norm.normalized)) {
      continue;
    }
    if (norm.direction !== 'ru') {
      result.set(norm.normalized, {
        phone: norm.normalized,
        direction: norm.direction,
        operator: null,
        garTerritory: null,
        found: false,
      });
      continue;
    }

    const parsed = extractRuNational10(norm.normalized);
    if (!parsed) {
      result.set(norm.normalized, {
        phone: norm.normalized,
        direction: 'ru',
        operator: null,
        garTerritory: null,
        found: false,
      });
      continue;
    }

    // L1 memory hit
    const memHit = getFromMemoryCache(parsed.abc, parsed.localNum, nowMs);
    if (memHit) {
      result.set(parsed.normalized, {
        phone: parsed.normalized,
        direction: 'ru',
        operator: memHit.operator,
        garTerritory: memHit.garTerritory || null,
        found: true,
      });
      continue;
    }

    // Negative cache hit
    if (isNegativelyCached(parsed.phone10, nowMs)) {
      result.set(parsed.normalized, {
        phone: parsed.normalized,
        direction: 'ru',
        operator: null,
        garTerritory: null,
        found: false,
      });
      continue;
    }

    if (!seenPhone10.has(parsed.phone10)) {
      seenPhone10.add(parsed.phone10);
      ruToCheckDb.push(parsed);
    }
  }

  if (ruToCheckDb.length === 0) {
    return result;
  }

  // L2 PostgreSQL range cache batch lookup
  const dbHits = await queryRangesFromDb(db, ruToCheckDb);
  const unresolved: ParsedRuNational10[] = [];

  for (const parsed of ruToCheckDb) {
    const hit = dbHits.get(parsed.phone10);
    if (hit) {
      result.set(parsed.normalized, {
        phone: parsed.normalized,
        direction: 'ru',
        operator: hit.operator,
        garTerritory: hit.garTerritory || null,
        found: true,
      });
    } else {
      unresolved.push(parsed);
    }
  }

  // Upstream PSTN live lookup with L1 range cache re-check across all unresolved items,
  // accurate live-call counting, circuit-breaker, and time budget (H13).
  const maxLiveCap = Number.isFinite(maxLiveLookups)
    ? Math.max(0, Math.floor(maxLiveLookups))
    : Infinity;
  const deferredForL1Pass: ParsedRuNational10[] = [];

  if (allowLive && unresolved.length > 0) {
    const timeBudgetMs = Math.max(100, options.timeBudgetMs ?? DEFAULT_BATCH_TIME_BUDGET_MS);
    const deadlineMs = Date.now() + timeBudgetMs;
    let cursor = 0;
    let liveCallsStarted = 0;

    const workers = Array.from({ length: Math.min(concurrency, unresolved.length) }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= unresolved.length) break;
        const item = unresolved[idx];
        const checkNowMs = Date.now();

        // Re-check L1 memory range cache first (free — a prior live call may have cached this entire range)
        const memHit = getFromMemoryCache(item.abc, item.localNum, checkNowMs);
        if (memHit) {
          result.set(item.normalized, {
            phone: item.normalized,
            direction: 'ru',
            operator: memHit.operator,
            garTerritory: memHit.garTerritory || null,
            found: true,
          });
          continue;
        }

        if (isNegativelyCached(item.phone10, checkNowMs)) {
          result.set(item.normalized, {
            phone: item.normalized,
            direction: 'ru',
            operator: null,
            garTerritory: null,
            found: false,
          });
          continue;
        }

        // Reuse an already in-flight lookup for the exact same phone without consuming live quota
        const existingInFlight = inFlightByPhone10.get(item.phone10);
        if (existingInFlight) {
          const match = await existingInFlight;
          result.set(item.normalized, {
            phone: item.normalized,
            direction: 'ru',
            operator: match?.operator ?? null,
            garTerritory: match?.garTerritory || null,
            found: Boolean(match),
          });
          continue;
        }

        if (liveCallsStarted >= maxLiveCap || checkNowMs >= deadlineMs || isCircuitOpen(checkNowMs)) {
          deferredForL1Pass.push(item);
          continue;
        }

        liveCallsStarted += 1;
        const match = await fetchUpstreamDeduplicated(db, item, provider);
        result.set(item.normalized, {
          phone: item.normalized,
          direction: 'ru',
          operator: match?.operator ?? null,
          garTerritory: match?.garTerritory || null,
          found: Boolean(match),
        });
      }
    });
    await Promise.all(workers);
  } else {
    deferredForL1Pass.push(...unresolved);
  }

  // Final free L1 pass for deferred items whose ranges may have been populated by concurrent workers
  if (deferredForL1Pass.length > 0) {
    const postNowMs = Date.now();
    for (const item of deferredForL1Pass) {
      const memHit = getFromMemoryCache(item.abc, item.localNum, postNowMs);
      result.set(item.normalized, {
        phone: item.normalized,
        direction: 'ru',
        operator: memHit?.operator ?? null,
        garTerritory: memHit?.garTerritory || null,
        found: Boolean(memHit),
      });
    }
  }

  return result;
}

export async function cleanupOldPstnRangeCache(db: Database): Promise<number> {
  try {
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const res = await db.execute(sql`
      DELETE FROM pstn_range_cache
      WHERE fetched_at < ${cutoff}
    `);
    return Number(res.rowCount ?? 0);
  } catch {
    return 0;
  }
}
