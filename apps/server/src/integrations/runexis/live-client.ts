import type {
  ProviderAccountInfo,
  ProviderNumberRecord,
  ProviderNumberSmsAccount,
  ProviderSendSmsInput,
  ProviderSendSmsResult,
  ProviderSmsSettings,
  ProviderSmsStatItem,
  ProviderSmsStatQuery,
  ProviderSmsStatResponse,
  SmsProviderClient,
} from './types.js';

export interface LiveRunexisOptions {
  baseUrl: string;
  email: string;
  password: string;
  timeoutMs?: number;
}

interface TokenState {
  token: string;
  refreshToken: string;
  tokenExpireMs: number;
  refreshTokenExpireMs: number;
  tokenExpireIso: string;
}

interface RunexisApiEnvelope<T> {
  data?: T;
  meta?: {
    total?: number;
    page?: number;
    limit?: number;
  };
  success?: boolean;
  code?: number;
  message?: string;
  request_id?: string;
}

export class RunexisApiError extends Error {
  public readonly statusCode: number;
  public readonly requestId?: string;
  public readonly rawBody?: string;

  constructor(statusCode: number, message: string, requestId?: string, rawBody?: string) {
    super(message);
    this.name = 'RunexisApiError';
    this.statusCode = statusCode;
    this.requestId = requestId;
    this.rawBody = rawBody;
  }
}

/**
 * Live Runexis DIDAPI client.
 * STRICTLY READ-ONLY for numbers — never implements purchase, booking, allocation, or refuse calls.
 */
export class LiveRunexisClient implements SmsProviderClient {
  private readonly baseUrl: string;
  private readonly email: string;
  private readonly password: string;
  private readonly timeoutMs: number;

  private tokenState: TokenState | null = null;
  private refreshInFlight: Promise<string> | null = null;
  private authGeneration = 0;

  constructor(options: LiveRunexisOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.email = options.email;
    this.password = options.password;
    this.timeoutMs = options.timeoutMs ?? 20000;
  }

  public clearAuthCache(): void {
    this.authGeneration += 1;
    this.tokenState = null;
    this.refreshInFlight = null;
  }

  private async login(expectedGeneration: number): Promise<TokenState> {
    if (!this.email || !this.password) {
      throw new RunexisApiError(400, 'Не заданы email или пароль для Runexis DIDAPI');
    }

    const res = await this.rawFetch<{
      token: string;
      refresh_token: string;
      token_expire: string;
      refresh_token_expire: string;
    }>('POST', '/api/v1/login', {
      body: { email: this.email, password: this.password },
      auth: false,
    });

    const data = res.data;
    if (!data?.token) {
      throw new RunexisApiError(502, 'Runexis login did not return a token');
    }

    const state: TokenState = {
      token: data.token,
      refreshToken: data.refresh_token,
      tokenExpireMs: Date.parse(data.token_expire) || Date.now() + 50 * 60 * 1000,
      refreshTokenExpireMs:
        Date.parse(data.refresh_token_expire) || Date.now() + 24 * 60 * 60 * 1000,
      tokenExpireIso: data.token_expire,
    };
    if (this.authGeneration === expectedGeneration) {
      this.tokenState = state;
    }
    return state;
  }

  private async refreshToken(
    currentRefreshToken: string,
    expectedGeneration: number,
  ): Promise<TokenState> {
    const res = await this.rawFetch<{
      token: string;
      refresh_token: string;
      token_expire: string;
      refresh_token_expire: string;
    }>('POST', '/api/v1/refresh', {
      body: { token: currentRefreshToken },
      auth: false,
    });

    const data = res.data;
    if (!data?.token) {
      throw new RunexisApiError(502, 'Runexis refresh did not return a token');
    }

    const state: TokenState = {
      token: data.token,
      refreshToken: data.refresh_token,
      tokenExpireMs: Date.parse(data.token_expire) || Date.now() + 50 * 60 * 1000,
      refreshTokenExpireMs:
        Date.parse(data.refresh_token_expire) || Date.now() + 24 * 60 * 60 * 1000,
      tokenExpireIso: data.token_expire,
    };
    if (this.authGeneration === expectedGeneration) {
      this.tokenState = state;
    }
    return state;
  }

  private async getValidToken(forceRelogin = false): Promise<string> {
    const now = Date.now();
    const safetyWindowMs = 60_000;

    if (!forceRelogin && this.tokenState && this.tokenState.tokenExpireMs - safetyWindowMs > now) {
      return this.tokenState.token;
    }

    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const gen = this.authGeneration;
    let inflight!: Promise<string>;
    inflight = (async () => {
      try {
        const snapshot = this.tokenState;
        if (
          !forceRelogin &&
          snapshot &&
          snapshot.refreshToken &&
          snapshot.refreshTokenExpireMs - safetyWindowMs > Date.now()
        ) {
          try {
            const refreshed = await this.refreshToken(snapshot.refreshToken, gen);
            return refreshed.token;
          } catch {
            // Fall back to fresh login if refresh failed
          }
        }
        const loggedIn = await this.login(gen);
        return loggedIn.token;
      } finally {
        if (this.refreshInFlight === inflight) {
          this.refreshInFlight = null;
        }
      }
    })();

    this.refreshInFlight = inflight;
    return inflight;
  }

  private async reloginIfStale(usedToken: string | undefined): Promise<string> {
    const safetyWindowMs = 60_000;

    // If another concurrent request already rotated the token, reuse the fresh token
    if (
      this.tokenState &&
      this.tokenState.token !== usedToken &&
      this.tokenState.tokenExpireMs - safetyWindowMs > Date.now()
    ) {
      return this.tokenState.token;
    }

    // If a refresh/login is already in flight, wait for it before initiating another
    if (this.refreshInFlight) {
      const nextToken = await this.refreshInFlight;
      if (nextToken && nextToken !== usedToken) {
        return nextToken;
      }
    }

    if (this.tokenState && this.tokenState.token === usedToken) {
      this.tokenState = null;
    }

    return this.getValidToken(true);
  }

  private async rawFetch<T>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    opts: {
      query?: URLSearchParams;
      body?: unknown;
      auth?: boolean;
      retried?: boolean;
    } = {},
  ): Promise<RunexisApiEnvelope<T>> {
    const useAuth = opts.auth ?? true;
    const url = new URL(`${this.baseUrl}${path}`);
    if (opts.query) {
      url.search = opts.query.toString();
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };

    let usedToken: string | undefined;
    if (useAuth) {
      usedToken = await this.getValidToken(false);
      headers.Authorization = `Bearer ${usedToken}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await fetch(url.toString(), {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: controller.signal,
      });

      const rawText = await response.text();
      let parsed: RunexisApiEnvelope<T> = {};
      if (rawText) {
        try {
          parsed = JSON.parse(rawText) as RunexisApiEnvelope<T>;
        } catch {
          parsed = { message: rawText };
        }
      }

      if (response.status === 401 && useAuth && !opts.retried) {
        await this.reloginIfStale(usedToken);
        return this.rawFetch<T>(method, path, { ...opts, retried: true });
      }

      if (!response.ok || parsed.success === false) {
        throw new RunexisApiError(
          response.status,
          parsed.message ?? `Runexis HTTP ${response.status}`,
          parsed.request_id,
          rawText,
        );
      }

      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  public async testConnection(): Promise<ProviderAccountInfo> {
    this.clearAuthCache();
    await this.getValidToken(true);
    const res = await this.rawFetch<{
      name: string;
      email: string;
      type: string;
      first_name?: string;
      last_name?: string;
      mid_name?: string;
      created_at?: string;
    }>('GET', '/api/v1/me');

    const d = res.data;
    return {
      name: d?.name ?? '',
      email: d?.email ?? this.email,
      type: d?.type ?? 'unknown',
      firstName: d?.first_name,
      lastName: d?.last_name,
      midName: d?.mid_name,
      createdAt: d?.created_at,
      tokenExpire: this.tokenState?.tokenExpireIso ?? null,
    };
  }

  public async listActiveNumbers(): Promise<ProviderNumberRecord[]> {
    const all: ProviderNumberRecord[] = [];
    const limit = 50;
    let page = 1;
    let total = Infinity;

    while (all.length < total && page <= 200) {
      const query = new URLSearchParams({
        block_status: 'active',
        page: String(page),
        limit: String(limit),
      });

      const res = await this.rawFetch<
        Array<{
          region_code?: string;
          phone_number?: string;
          region_name?: string;
          city_name?: string;
          block_status?: string;
          data_status?: string;
          [key: string]: unknown;
        }>
      >('GET', '/api/v1/numbers', { query });

      const items = Array.isArray(res.data) ? res.data : [];
      for (const item of items) {
        const regionCode = String(item.region_code ?? '').replace(/\D/g, '');
        const localNum = String(item.phone_number ?? '').replace(/\D/g, '');
        const fullPhone =
          localNum.length === 11 && localNum.startsWith('7')
            ? localNum
            : `7${regionCode}${localNum}`;
        if (fullPhone.length >= 10) {
          all.push({
            phoneNumber: fullPhone,
            regionCode,
            regionName: String(item.region_name ?? ''),
            cityName: String(item.city_name ?? ''),
            blockStatus: String(item.block_status ?? 'active'),
            dataStatus: String(item.data_status ?? 'ok'),
            rawMeta: item,
          });
        }
      }

      total = res.meta?.total ?? all.length;
      if (items.length < limit) break;
      page += 1;
    }

    return all;
  }

  public async getNumberSmsAccount(phoneNumber: string): Promise<ProviderNumberSmsAccount | null> {
    try {
      const res = await this.rawFetch<{
        hook_urls?: string[];
        dlr_urls?: string[];
        in?: boolean;
        dom_out?: boolean;
        int_out?: boolean;
        in_mass?: boolean;
      }>('GET', `/api/v1/numbers/${encodeURIComponent(phoneNumber)}/sms/account`);

      const d = res.data;
      if (!d) return null;
      return {
        hookUrls: Array.isArray(d.hook_urls) ? d.hook_urls : [],
        dlrUrls: Array.isArray(d.dlr_urls) ? d.dlr_urls : [],
        in: Boolean(d.in),
        domOut: Boolean(d.dom_out),
        intOut: Boolean(d.int_out),
        inMass: Boolean(d.in_mass),
      };
    } catch (err) {
      if (err instanceof RunexisApiError && (err.statusCode === 404 || err.statusCode === 400)) {
        return null;
      }
      throw err;
    }
  }

  public async sendSms(input: ProviderSendSmsInput): Promise<ProviderSendSmsResult> {
    const res = await this.rawFetch<{ id: string; pdu: number }>('POST', '/api/v1/sms/send', {
      body: {
        from_number: input.fromNumber,
        to_number: input.toNumber,
        text: input.text,
      },
    });

    const d = res.data;
    if (!d?.id) {
      throw new RunexisApiError(502, 'Runexis sms/send did not return message id');
    }

    return {
      id: String(d.id),
      pdu: Math.max(1, Number(d.pdu) || 1),
      requestId: res.request_id,
      rawResponse: res,
    };
  }

  public async getSmsStatistic(query: ProviderSmsStatQuery): Promise<ProviderSmsStatResponse> {
    const params = new URLSearchParams();
    params.set('from', query.from);
    params.set('to', query.to);
    if (query.senderNumbers) {
      for (const s of query.senderNumbers) {
        params.append('sender_numbers[]', s);
      }
    }
    if (query.receiverNumbers) {
      for (const r of query.receiverNumbers) {
        params.append('receiver_numbers[]', r);
      }
    }
    // Note: Runexis DIDAPI rejects incoming=true/false with HTTP 400 and returns HTTP 500 for incoming=1/0,
    // so we intentionally omit `incoming` from the query string and filter by `item.incoming` client-side.
    params.set('page', String(query.page ?? 1));
    params.set('limit', String(Math.min(50, Math.max(1, query.limit ?? 50))));

    const res = await this.rawFetch<
      Array<{
        sms_id: string;
        date: string;
        sender_number: string;
        receiver_number: string;
        message: string;
        incoming: boolean;
        pdu: number;
        sent: boolean;
        delivered: boolean;
        [key: string]: unknown;
      }>
    >('GET', '/api/v1/sms/statistic', { query: params });

    const items: ProviderSmsStatItem[] = (Array.isArray(res.data) ? res.data : []).map((row) => {
      const parsedPdu = Number(row.pdu);
      return {
        smsId: String(row.sms_id),
        date: String(row.date),
        senderNumber: String(row.sender_number),
        receiverNumber: String(row.receiver_number),
        message: String(row.message ?? ''),
        incoming: Boolean(row.incoming),
        pdu: Number.isInteger(parsedPdu) && parsedPdu >= 1 ? parsedPdu : undefined,
        sent: Boolean(row.sent),
        delivered: Boolean(row.delivered),
        rawItem: row,
      };
    });

    return {
      data: items,
      meta: {
        total: res.meta?.total ?? items.length,
        page: res.meta?.page ?? query.page ?? 1,
        limit: res.meta?.limit ?? query.limit ?? 50,
      },
    };
  }

  public async getSmsSettings(): Promise<ProviderSmsSettings> {
    const res = await this.rawFetch<{
      hook_url?: string | null;
      dlr_url?: string | null;
      in?: boolean;
      dom_out?: boolean;
      int_out?: boolean;
    }>('GET', '/api/v1/sms/settings');

    const d = res.data ?? {};
    return {
      hookUrl: d.hook_url ?? null,
      dlrUrl: d.dlr_url ?? null,
      in: Boolean(d.in),
      domOut: Boolean(d.dom_out),
      intOut: Boolean(d.int_out),
    };
  }

  public async setGlobalDlrUrl(url: string | null): Promise<void> {
    await this.rawFetch('PATCH', '/api/v1/sms/dlr-url', {
      body: { url },
    });
  }

  public async setGlobalHookUrl(url: string | null): Promise<void> {
    await this.rawFetch('PATCH', '/api/v1/sms/hook-url', {
      body: { url },
    });
  }
}
