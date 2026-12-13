import { badRequest } from './errors.js';

export interface TimeIdCursor {
  /** Lossless PostgreSQL UTC timestamp string: YYYY-MM-DD"T"HH24:MI:SS.US"Z" */
  ts: string;
  id: string;
}

export interface TimeIntIdCursor {
  ts: string;
  id: number;
}

const ISO_UTC_TS_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_INT4 = 2_147_483_647;

export function encodeTimeIdCursor(ts: string | Date, id: string | number): string {
  const tsStr = ts instanceof Date ? ts.toISOString() : ts;
  const payload = JSON.stringify({ t: tsStr, id: String(id) });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

function parseRawCursor(raw?: string): TimeIdCursor | null {
  if (!raw || raw.trim().length === 0) return null;
  try {
    const decoded = Buffer.from(raw.trim(), 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as { t?: unknown; id?: unknown };
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed.t !== 'string' ||
      typeof parsed.id !== 'string' ||
      parsed.id.length === 0 ||
      parsed.id.length > 128
    ) {
      throw new Error('invalid shape');
    }

    const match = ISO_UTC_TS_REGEX.exec(parsed.t);
    if (!match) {
      throw new Error('invalid ts format');
    }

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);

    // Guard against JS Date silent rollover (e.g. 2026-02-31 -> 2026-03-03) that triggers PG 22008
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      hour > 23 ||
      minute > 59 ||
      second > 59
    ) {
      throw new Error('invalid calendar components');
    }

    const checkDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    if (
      Number.isNaN(checkDate.getTime()) ||
      checkDate.getUTCFullYear() !== year ||
      checkDate.getUTCMonth() + 1 !== month ||
      checkDate.getUTCDate() !== day ||
      checkDate.getUTCHours() !== hour ||
      checkDate.getUTCMinutes() !== minute ||
      checkDate.getUTCSeconds() !== second
    ) {
      throw new Error('calendar date rollover');
    }

    return { ts: parsed.t, id: parsed.id };
  } catch {
    throw badRequest('Некорректный курсор пагинации', 'INVALID_CURSOR');
  }
}

export function decodeTimeTextIdCursor(raw?: string): TimeIdCursor | null {
  return parseRawCursor(raw);
}

export function decodeTimeUuidCursor(raw?: string): TimeIdCursor | null {
  const parsed = parseRawCursor(raw);
  if (!parsed) return null;
  if (!UUID_REGEX.test(parsed.id)) {
    throw badRequest('Некорректный курсор пагинации', 'INVALID_CURSOR');
  }
  return parsed;
}

export function decodeTimeIntIdCursor(raw?: string): TimeIntIdCursor | null {
  const parsed = parseRawCursor(raw);
  if (!parsed) return null;
  const num = Number(parsed.id);
  if (
    !Number.isSafeInteger(num) ||
    num <= 0 ||
    num > MAX_INT4 ||
    String(num) !== parsed.id
  ) {
    throw badRequest('Некорректный курсор пагинации', 'INVALID_CURSOR');
  }
  return { ts: parsed.ts, id: num };
}
