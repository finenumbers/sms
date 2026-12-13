export class ApiError extends Error {
  status: number;
  details?: unknown;

  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

let csrfToken: string | null = null;
let authRedirectPath = '/login';

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function getCsrfToken(): string | null {
  return csrfToken;
}

export function setAuthRedirectPath(path: string): void {
  authRedirectPath = path;
}

export interface ApiRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  redirectOn401?: boolean;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

function sanitizeNonJsonErrorText(status: number, contentType: string, rawText: string): string {
  const trimmed = rawText.trim();
  const looksLikeHtml =
    contentType.toLowerCase().includes('text/html') ||
    /^\s*<(?:!doctype|html|head|body|title|h1|h2|p|div|center)\b/i.test(trimmed);

  if (!trimmed || looksLikeHtml || trimmed.length > 240) {
    if (status === 413) {
      return 'Размер загружаемых данных превышает допустимый лимит';
    }
    if (status === 429) {
      return 'Слишком много запросов. Повторите попытку чуть позже';
    }
    if (status === 502 || status === 503) {
      return 'Сервис временно недоступен. Повторите попытку позже';
    }
    if (status === 504) {
      return 'Превышено время ожидания ответа сервера';
    }
    return `Ошибка сервера (${status})`;
  }

  return trimmed;
}

export async function apiRequest<T>(url: string, options: ApiRequestOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(options.headers ?? {}),
  };

  let body: BodyInit | undefined;
  if (options.body !== undefined) {
    if (options.body instanceof FormData) {
      body = options.body;
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
  }

  if (method !== 'GET' && csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }

  const response = await fetch(url, {
    method,
    headers,
    body,
    credentials: 'same-origin',
    cache: method === 'GET' ? 'no-store' : 'default',
    signal: options.signal,
  });

  if (response.status === 401 && options.redirectOn401 !== false) {
    window.location.href = authRedirectPath;
    throw new ApiError(401, 'Требуется авторизация');
  }

  const contentType = response.headers.get('content-type') ?? '';
  let payload: unknown = null;
  if (contentType.includes('application/json')) {
    payload = await response.json().catch(() => null);
  } else {
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      payload = { message: sanitizeNonJsonErrorText(response.status, contentType, text) };
    } else {
      payload = text ? { message: text } : null;
    }
  }

  if (!response.ok) {
    const record = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const msg =
      (typeof record.error === 'string' && record.error) ||
      (typeof record.message === 'string' && record.message) ||
      `Ошибка запроса (${response.status})`;
    throw new ApiError(response.status, msg, payload);
  }

  return payload as T;
}

export function buildQuery(params: Record<string, string | number | boolean | null | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      sp.set(k, String(v));
    }
  }
  const str = sp.toString();
  return str ? `?${str}` : '';
}
