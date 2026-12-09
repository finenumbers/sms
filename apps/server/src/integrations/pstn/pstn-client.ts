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

function parseRangeRow(raw: unknown): PstnRangeMatch | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const abc = typeof obj.abc === 'string' ? obj.abc.trim() : '';
  const rangeStart = Number(obj.rangeStart);
  const rangeEnd = Number(obj.rangeEnd);
  const operator = typeof obj.operator === 'string' ? obj.operator.trim() : '';
  const garTerritory = typeof obj.garTerritory === 'string' ? obj.garTerritory.trim() : '';

  if (
    !/^\d{3}$/.test(abc) ||
    !Number.isInteger(rangeStart) ||
    !Number.isInteger(rangeEnd) ||
    rangeStart < 0 ||
    rangeEnd < rangeStart ||
    !operator
  ) {
    return null;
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

      const json = (await res.json()) as Record<string, unknown>;

      if (useExternalLookup) {
        if (!json || json.found !== true) {
          return null;
        }
        return parseRangeRow(json.data);
      }

      const rows = Array.isArray(json?.data) ? json.data : [];
      if (rows.length === 0) {
        return null;
      }
      return parseRangeRow(rows[0]);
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
