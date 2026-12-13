// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  apiRequest,
  buildQuery,
  getCsrfToken,
  setAuthRedirectPath,
  setCsrfToken,
} from '../src/lib/api';

describe('web api client', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    setCsrfToken(null);
    setAuthRedirectPath('/login');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('buildQuery omits null, undefined, and blank strings', () => {
    expect(
      buildQuery({
        limit: 30,
        cursor: null,
        search: '   ',
        active: true,
        status: 'sent',
      }),
    ).toBe('?limit=30&active=true&status=sent');
    expect(buildQuery({ a: '', b: undefined, c: null })).toBe('');
  });

  it('injects X-CSRF-Token only on non-GET requests and serializes JSON body', async () => {
    setCsrfToken('csrf-secret-123');
    expect(getCsrfToken()).toBe('csrf-secret-123');

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    await apiRequest('/api/client/balance');
    const getCall = fetchMock.mock.calls[0][1] as RequestInit;
    expect((getCall.headers as Record<string, string>)['X-CSRF-Token']).toBeUndefined();
    expect(getCall.cache).toBe('no-store');

    await apiRequest('/api/client/outgoing/single', {
      method: 'POST',
      body: { text: 'hello' },
    });
    const postCall = fetchMock.mock.calls[1][1] as RequestInit;
    expect((postCall.headers as Record<string, string>)['X-CSRF-Token']).toBe('csrf-secret-123');
    expect((postCall.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(postCall.body).toBe(JSON.stringify({ text: 'hello' }));
  });

  it('sanitizes HTML proxy errors (502/504/413) instead of exposing raw HTML in ApiError', async () => {
    const html502 = '<html><head><title>502 Bad Gateway</title></head><body><h1>502</h1></body></html>';
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(html502, {
        status: 502,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    ) as unknown as typeof fetch;

    await expect(apiRequest('/api/client/outgoing')).rejects.toMatchObject({
      name: 'ApiError',
      status: 502,
      message: 'Сервис временно недоступен. Повторите попытку позже',
    });

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('<!DOCTYPE html><html><body>413 Request Entity Too Large</body></html>', {
        status: 413,
        headers: { 'content-type': 'text/html' },
      }),
    ) as unknown as typeof fetch;

    await expect(apiRequest('/api/client/campaigns/parse-xlsx', { method: 'POST' })).rejects.toMatchObject({
      status: 413,
      message: 'Размер загружаемых данных превышает допустимый лимит',
    });

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('<html><body>504 Gateway Time-out</body></html>', {
        status: 504,
        headers: { 'content-type': 'text/html' },
      }),
    ) as unknown as typeof fetch;

    await expect(apiRequest('/api/client/outgoing')).rejects.toMatchObject({
      status: 504,
      message: 'Превышено время ожидания ответа сервера',
    });
  });

  it('parses JSON error payloads and handles 401 redirectOn401=false cleanly', async () => {
    globalThis.fetch = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ error: 'Недостаточно средств' }), {
          status: 402,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    ) as unknown as typeof fetch;

    await expect(apiRequest('/api/client/outgoing/single', { method: 'POST' })).rejects.toThrow(
      ApiError,
    );
    await expect(apiRequest('/api/client/outgoing/single', { method: 'POST' })).rejects.toMatchObject(
      {
        status: 402,
        message: 'Недостаточно средств',
      },
    );

    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: 'Неверный пароль' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    ) as unknown as typeof fetch;

    await expect(
      apiRequest('/api/auth/login', { method: 'POST', redirectOn401: false }),
    ).rejects.toMatchObject({
      status: 401,
      message: 'Неверный пароль',
    });
  });
});
