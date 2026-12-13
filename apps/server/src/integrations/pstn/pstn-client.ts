import { getConfig } from '../../config.js';

export interface PstnRangeMatch {
  abc: string;
  rangeStart: number;
  rangeEnd: number;
  operator: string;
  garTerritory: string;
}

export interface PstnLookupProvider {
  lookupByNational10(phone10: string): Promise<PstnRangeMatch | null>;
}

export class PstnApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
  ) {
    super(message);
    this.name = 'PstnApiError';
  }
}

export interface LivePstnClientOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function parseRangeBound(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 && raw <= 9_999_999 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,7}$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isInteger(n) && n >= 0 && n <= 9_999_999 ? n : null;
  }
  return null;
}

function parseRangeRow(raw: unknown, phone10?: string): PstnRangeMatch | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const abc = typeof obj.abc === 'string' ? obj.abc.trim() : '';
  const rangeStart = parseRangeBound(obj.rangeStart);
  const rangeEnd = parseRangeBound(obj.rangeEnd);
  const operator = typeof obj.operator === 'string' ? obj.operator.trim() : '';
  const garTerritory = typeof obj.garTerritory === 'string' ? obj.garTerritory.trim() : '';

  if (
    !/^\d{3}$/.test(abc) ||
    rangeStart === null ||
    rangeEnd === null ||
    rangeEnd < rangeStart ||
    !operator
  ) {
    return null;
  }

  if (phone10) {
    const phoneAbc = phone10.slice(0, 3);
    const subNum = Number(phone10.slice(3));
    if (abc !== phoneAbc || subNum < rangeStart || subNum > rangeEnd) {
      return null;
    }
  }

  return {
    abc,
    rangeStart,
    rangeEnd,
    operator,
    garTerritory,
  };
}

export class LivePstnClient implements PstnLookupProvider {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: LivePstnClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = (options.apiKey ?? '').trim();
    this.timeoutMs = options.timeoutMs ?? 3500;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async lookupByNational10(phone10: string): Promise<PstnRangeMatch | null> {
    if (!/^\d{10}$/.test(phone10)) {
      return null;
    }

    const useExternalLookup = this.apiKey.length > 0;
    const url = useExternalLookup
      ? `${this.baseUrl}/api/v1/lookup?phone=${encodeURIComponent(phone10)}`
      : `${this.baseUrl}/api/ranges?filters.phoneNumber=${encodeURIComponent(phone10)}&pageSize=1`;

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (useExternalLookup) {
      headers['X-Api-Key'] = this.apiKey;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });

      if (useExternalLookup && res.status === 404) {
        return null;
      }

      if (!res.ok) {
        throw new PstnApiError(`PSTN API HTTP ${res.status}`, res.status);
      }

      const parsedJson = (await res.json()) as unknown;
      if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
        return null;
      }
      const json = parsedJson as Record<string, unknown>;

      if (useExternalLookup) {
        if (json.found !== true) {
          return null;
        }
        return parseRangeRow(json.data, phone10);
      }

      const rows = Array.isArray(json.data) ? json.data : [];
      if (rows.length === 0) {
        return null;
      }
      return parseRangeRow(rows[0], phone10);
    } catch (err) {
      if (err instanceof PstnApiError) {
        throw err;
      }
      const message =
        err instanceof Error && err.name === 'AbortError'
          ? `PSTN API timeout after ${this.timeoutMs}ms`
          : err instanceof Error
            ? err.message
            : 'PSTN API request failed';
      throw new PstnApiError(message);
    } finally {
      clearTimeout(timer);
    }
  }
}

let defaultPstnProvider: PstnLookupProvider | null = null;

export function getDefaultPstnProvider(): PstnLookupProvider {
  if (!defaultPstnProvider) {
    const cfg = getConfig();
    defaultPstnProvider = new LivePstnClient({
      baseUrl: cfg.PSTN_BASE_URL,
      apiKey: cfg.PSTN_API_KEY,
      timeoutMs: cfg.PSTN_TIMEOUT_MS,
    });
  }
  return defaultPstnProvider;
}
