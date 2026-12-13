import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getInsecureProductionConfigWarnings,
  loadConfig,
  resetConfigForTests,
} from '../src/config.js';
import { runMigrations } from '../src/db/migrate.js';
import { LivePstnClient, PstnApiError } from '../src/integrations/pstn/pstn-client.js';
import { LiveRunexisClient, RunexisApiError } from '../src/integrations/runexis/live-client.js';
import {
  DOCUMENTED_DLR_KEYS,
  DOCUMENTED_INBOUND_KEYS,
  extractUndocumentedFields,
  parseDlrWebhook,
  parseInboundWebhook,
  parseProviderDate,
} from '../src/integrations/runexis/webhook-parser.js';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  verifyPassword,
} from '../src/lib/crypto.js';
import {
  decodeTimeIntIdCursor,
  decodeTimeTextIdCursor,
  decodeTimeUuidCursor,
  encodeTimeIdCursor,
} from '../src/lib/cursor.js';
import { sanitizeClientError } from '../src/lib/errors.js';
import { isPrivateOrReservedIp } from '../src/lib/ip.js';
import {
  SlidingWindowRateLimiter,
  clearLoginPairLimit,
  consumeLoginAttempt,
  consumePstnLookupAttempt,
  resetAllLoginRateLimits,
} from '../src/lib/rate-limit.js';
import { redactWebhookPath } from '../src/lib/redact.js';
import { validateRunexisBaseUrl } from '../src/services/settings.service.js';
import {
  escapeCsvField,
  sanitizeSpreadsheetCell,
  exportIncomingDetailsCsv,
  exportIncomingDetailsXlsx,
  exportOutgoingDetailsCsv,
  exportOutgoingDetailsXlsx,
  formatDateRu,
  writeStreamingWorkbook,
} from '../src/services/export.service.js';
import { canSendSms } from '../src/services/numbers.service.js';
import { extractRuNational10 } from '../src/services/pstn.service.js';
import { inspectXlsxZipSafety, isTransientSendError } from '../src/services/sms.service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

describe('Crypto & Security utilities', () => {
  it('encrypts and decrypts secrets with AES-256-GCM using unique random IVs', () => {
    const plaintext = 'SuperSecretRunexisPass!@#2026';
    const enc1 = encryptSecret(plaintext, 'test-key-material');
    const enc2 = encryptSecret(plaintext, 'test-key-material');

    expect(enc1).not.toBe(plaintext);
    expect(enc1).not.toBe(enc2);
    expect(decryptSecret(enc1, 'test-key-material')).toBe(plaintext);
    expect(decryptSecret(enc2, 'test-key-material')).toBe(plaintext);
  });

  it('rejects tampered ciphertext or wrong decryption key', () => {
    const enc = encryptSecret('secret-value', 'key-a');
    expect(() => decryptSecret(enc, 'key-b')).toThrow();
    const parts = enc.split(':');
    const tampered = `${parts[0]}:${parts[1]}:${Buffer.from('tampered').toString('base64')}`;
    expect(() => decryptSecret(tampered, 'key-a')).toThrow();
  });

  it('hashes and verifies passwords via scrypt', async () => {
    const hash = await hashPassword('Admin12345!');
    expect(hash.startsWith('scrypt:')).toBe(true);
    expect(await verifyPassword('Admin12345!', hash)).toBe(true);
    expect(await verifyPassword('WrongPass!', hash)).toBe(false);
  });
});

describe('Webhook parser & White-label sanitizer', () => {
  it('parses diverse DLR webhook formats', () => {
    const ev1 = parseDlrWebhook({ sms_id: 'uuid-1', delivered: true, sent: true, pdu: 2 });
    expect(ev1).toEqual([
      expect.objectContaining({ providerMessageId: 'uuid-1', delivered: true, sent: true, pdu: 2 }),
    ]);

    const ev2 = parseDlrWebhook({
      data: [{ message_id: 'uuid-2', status: 'UNDELIV', reason: 'Subscriber absent' }],
    });
    expect(ev2).toEqual([
      expect.objectContaining({
        providerMessageId: 'uuid-2',
        delivered: false,
        sent: false,
        errorRaw: 'Subscriber absent',
      }),
    ]);
  });

  it('parses exact Runexis live DLR payloads (message_status 0/2 vs 1/3, donedate +03:00, ignores sub=23, jmx_id fallback)', () => {
    const liveSuccessPayload = {
      message_status: 2,
      donedate: '2026-08-14T18:01:41+03:00',
      sub: 23,
      err: '',
      id_smsc: 'sms',
      dlvrd: '',
      subdate: '2026-08-14T18:01:41+03:00',
      id: '0ca3c3ed-97f1-11f1-a65b-000c296c1599',
      jmx_id: '0ca3c3ed-97f1-11f1-a65b-000c296c1599',
      level: '2',
    };

    const [ok2] = parseDlrWebhook(liveSuccessPayload);
    expect(ok2).toMatchObject({
      providerMessageId: '0ca3c3ed-97f1-11f1-a65b-000c296c1599',
      delivered: true,
      sent: true,
      messageStatus: '2',
      errorRaw: undefined,
      pdu: undefined,
    });
    expect(ok2.deliveredAt?.toISOString()).toBe('2026-08-14T15:01:41.000Z');
    expect(ok2.submittedAt?.toISOString()).toBe('2026-08-14T15:01:41.000Z');
    expect(extractUndocumentedFields(ok2.rawItem, DOCUMENTED_DLR_KEYS)).toBeNull();

    const [ok0] = parseDlrWebhook({ ...liveSuccessPayload, message_status: 0 });
    expect(ok0.delivered).toBe(true);

    const [fail1] = parseDlrWebhook({ ...liveSuccessPayload, message_status: 1 });
    expect(fail1.delivered).toBe(false);
    expect(fail1.errorRaw).toBe('DLR failed (message_status=1)');
    expect(fail1.deliveredAt).toBeUndefined();

    const [fail3] = parseDlrWebhook({ ...liveSuccessPayload, message_status: 3 });
    expect(fail3.delivered).toBe(false);
    expect(fail3.errorRaw).toBe('DLR failed (message_status=3)');

    const [failWithSubstatus] = parseDlrWebhook({
      ...liveSuccessPayload,
      message_status: 3,
      err: 'UNDELIV_SUBSCRIBER_BARRED',
    });
    expect(failWithSubstatus.delivered).toBe(false);
    expect(failWithSubstatus.errorRaw).toBe('UNDELIV_SUBSCRIBER_BARRED');

    // Future explicit boolean `delivered` takes precedence over `message_status`
    const [futureBool] = parseDlrWebhook({
      ...liveSuccessPayload,
      message_status: 3,
      delivered: true,
    });
    expect(futureBool.delivered).toBe(true);

    // Divergent id vs jmx_id captures fallback
    const [divergent] = parseDlrWebhook({
      ...liveSuccessPayload,
      id: 'carrier-ext-999',
      jmx_id: '0ca3c3ed-97f1-11f1-a65b-000c296c1599',
    });
    expect(divergent.providerMessageId).toBe('carrier-ext-999');
    expect(divergent.fallbackProviderMessageId).toBe('0ca3c3ed-97f1-11f1-a65b-000c296c1599');
  });

  it('parses diverse inbound SMS webhook formats including live Runexis src_number/dst_number/content/smsc_id', () => {
    const ev = parseInboundWebhook({
      sms_id: 'in-123',
      from_number: '79991112233',
      to_number: '79391125968',
      message: 'Привет!',
      pdu: 1,
      date: '2026-05-01 10:20:30',
    });
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({
      providerMessageId: 'in-123',
      senderNumber: '79991112233',
      receiverNumber: '79391125968',
      text: 'Привет!',
      pdu: 1,
    });
    expect(ev[0].receivedAt.toISOString()).toBe('2026-05-01T10:20:30.000Z');

    const liveInboundPayload = {
      src_number: '79994504444',
      dst_number: '79391125968',
      content: 'Kuching',
      date: '2026-12-09T22:36:41+03:00',
      smsc_id: 'dbafc43e-f407-11f1-801d-00163e5a8c29',
    };
    const [liveEv] = parseInboundWebhook(liveInboundPayload);
    expect(liveEv).toMatchObject({
      providerMessageId: 'dbafc43e-f407-11f1-801d-00163e5a8c29',
      senderNumber: '79994504444',
      receiverNumber: '79391125968',
      text: 'Kuching',
      pdu: 1,
    });
    expect(liveEv.receivedAt.toISOString()).toBe('2026-12-09T19:36:41.000Z');
    expect(extractUndocumentedFields(liveEv.rawItem, DOCUMENTED_INBOUND_KEYS)).toBeNull();

    // Multi-part Cyrillic inbound text without explicit pdu calculates PDU accurately
    const [longEv] = parseInboundWebhook({
      ...liveInboundPayload,
      smsc_id: 'long-inbound-uuid',
      content: 'А'.repeat(80),
    });
    expect(longEv.pdu).toBe(2);
  });

  it('never leaks Runexis or DIDAPI in sanitized client errors', () => {
    const msg = sanitizeClientError('Runexis DIDAPI returned HTTP 503 Service Unavailable');
    expect(msg.toLowerCase()).not.toContain('runexis');
    expect(msg.toLowerCase()).not.toContain('didapi');
  });
});

describe('Static security & compliance assertions', () => {
  it('has ZERO number purchase/booking/allocation/refuse endpoints in apps/server/src', () => {
    const srcDir = path.resolve(__dirname, '../src');
    const files = collectTsFiles(srcDir);
    const forbiddenPatterns = [
      /\/numbers\/book/i,
      /\/numbers\/allocate/i,
      /\/numbers\/refuse/i,
      /\/numbers\/showcase/i,
      /\/numbers\/buy/i,
      /\/numbers\/purchase/i,
    ];

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(content, `Forbidden endpoint pattern ${pattern} found in ${file}`).not.toMatch(
          pattern,
        );
      }
    }
  });

  it('has ZERO mentions of runexis or didapi in client.routes.ts', () => {
    const clientRoutesPath = path.resolve(__dirname, '../src/routes/client.routes.ts');
    const content = fs.readFileSync(clientRoutesPath, 'utf8');
    expect(content.toLowerCase()).not.toContain('runexis');
    expect(content.toLowerCase()).not.toContain('didapi');
  });

  it('has ZERO mock-mode implementation or demo client seeding in apps/server/src', () => {
    const mockClientPath = path.resolve(__dirname, '../src/integrations/runexis/mock-client.ts');
    expect(fs.existsSync(mockClientPath)).toBe(false);

    const srcDir = path.resolve(__dirname, '../src');
    const files = collectTsFiles(srcDir);
    const forbiddenPatterns = [
      /MockRunexisClient/,
      /RUNEXIS_MODE/,
      /runexisMode/,
      /\/mock\/incoming/,
      /\/mock\/dlr/,
      /client@finenumbers\.com/i,
    ];

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      for (const pattern of forbiddenPatterns) {
        expect(content, `Forbidden mock/demo pattern ${pattern} found in ${file}`).not.toMatch(
          pattern,
        );
      }
    }
  });
});

describe('LiveRunexisClient auth mutex & API calls', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('deduplicates concurrent login calls via in-flight mutex and parses numbers', async () => {
    let loginCalls = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/api/v1/login')) {
        loginCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              token: 'jwt-1',
              refresh_token: 'ref-1',
              token_expire: new Date(Date.now() + 3600_000).toISOString(),
              refresh_token_expire: new Date(Date.now() + 86400_000).toISOString(),
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/v1/numbers?')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                region_code: '939',
                phone_number: '1125968',
                region_name: 'Московская область',
                city_name: 'Москва',
                block_status: 'active',
                data_status: 'ok',
              },
            ],
            meta: { total: 1, page: 1, limit: 50 },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    });

    vi.stubGlobal('fetch', fetchMock);

    const client = new LiveRunexisClient({
      baseUrl: 'https://didapi.runexis.ru',
      email: 'partner@example.com',
      password: 'secret',
    });

    const [r1, r2, r3] = await Promise.all([
      client.listActiveNumbers(),
      client.listActiveNumbers(),
      client.listActiveNumbers(),
    ]);

    expect(loginCalls).toBe(1);
    expect(r1[0]?.phoneNumber).toBe('79391125968');
    expect(r2).toHaveLength(1);
    expect(r3).toHaveLength(1);
  });
});

describe('Numbers SMS capability predicate', () => {
  it('returns true only when smsDomOut or smsIntOut is enabled', () => {
    expect(canSendSms({ smsDomOut: true, smsIntOut: false })).toBe(true);
    expect(canSendSms({ smsDomOut: false, smsIntOut: true })).toBe(true);
    expect(canSendSms({ smsDomOut: true, smsIntOut: true })).toBe(true);
    expect(canSendSms({ smsDomOut: false, smsIntOut: false })).toBe(false);
  });
});

describe('CSV export formula injection & Europe/Moscow timezone', () => {
  it('neutralizes CSV formula prefixes and preserves safe quoting', () => {
    expect(escapeCsvField('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(escapeCsvField('+7 (999) 111-22-33')).toBe("'+7 (999) 111-22-33");
    expect(escapeCsvField('-2+3')).toBe("'-2+3");
    expect(escapeCsvField('@cmd|calc')).toBe("'@cmd|calc");
    expect(escapeCsvField('=1+1;2')).toBe('"\'=1+1;2"');
    expect(escapeCsvField('Обычный текст')).toBe('Обычный текст');
  });

  it('formats dates explicitly in Europe/Moscow timezone (UTC+3)', () => {
    expect(formatDateRu('2026-06-15T12:34:56.000Z')).toBe('15.06.2026 15:34:56');
    expect(formatDateRu('2026-12-09T22:10:05.000Z')).toBe('10.12.2026 01:10:05');
  });

  it('exports CSV with BOM, formula neutralization, and Moscow timestamps', () => {
    const csv = exportOutgoingDetailsCsv([
      {
        createdAt: '2026-06-15T12:00:00.000Z',
        campaignName: '=HYPERLINK("http://evil")',
        senderNumber: '79391125968',
        recipientNumber: '79991112233',
        text: '@CMD("calc")',
        pdu: 1,
        status: 'delivered',
        billingStatus: 'captured',
        heldKopeks: 350,
        chargedKopeks: 350,
        errorMessage: null,
      },
    ]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('15.06.2026 15:00:00');
    expect(csv).toContain('"\'=HYPERLINK(""http://evil"")"');
    expect(csv).toContain("'+7 (939) 112-59-68");
    expect(csv).toContain('"\'@CMD(""calc"")"');
  });
});

describe('Transient send error classification', () => {
  it('retries 5xx, 408, 429 and network/abort errors, but not permanent 4xx errors', () => {
    expect(isTransientSendError(new RunexisApiError(500, 'Internal'))).toBe(true);
    expect(isTransientSendError(new RunexisApiError(502, 'Bad Gateway'))).toBe(true);
    expect(isTransientSendError(new RunexisApiError(503, 'Unavailable'))).toBe(true);
    expect(isTransientSendError(new RunexisApiError(429, 'Too Many Requests'))).toBe(true);
    expect(isTransientSendError(new RunexisApiError(408, 'Request Timeout'))).toBe(true);

    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    expect(isTransientSendError(abortErr)).toBe(true);
    expect(isTransientSendError(new TypeError('fetch failed'))).toBe(true);

    expect(isTransientSendError(new RunexisApiError(400, 'Bad Request'))).toBe(false);
    expect(isTransientSendError(new RunexisApiError(401, 'Unauthorized'))).toBe(false);
    expect(isTransientSendError(new RunexisApiError(403, 'Forbidden'))).toBe(false);
    expect(isTransientSendError(new RunexisApiError(422, 'Unprocessable'))).toBe(false);
  });
});

describe('SlidingWindowRateLimiter & Production config warnings', () => {
  it('enforces sliding window limit and expires old entries', () => {
    const limiter = new SlidingWindowRateLimiter({ windowMs: 10_000, maxAttempts: 3 });
    expect(limiter.consume('k1', 1000).allowed).toBe(true);
    expect(limiter.consume('k1', 2000).allowed).toBe(true);
    expect(limiter.consume('k1', 3000).allowed).toBe(true);
    const blocked = limiter.consume('k1', 4000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThanOrEqual(7);

    // After first attempt expires at 11_001
    expect(limiter.consume('k1', 11_001).allowed).toBe(true);
  });

  afterEach(() => {
    resetConfigForTests();
  });

  it('warns only in production when default/dev secrets or insecure cookies are active', () => {
    const devCfg = loadConfig({ NODE_ENV: 'development' });
    expect(getInsecureProductionConfigWarnings(devCfg)).toHaveLength(0);

    // Default encryption key / admin password in production is now fatal (fail-closed)
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        APP_ENCRYPTION_KEY: 'finenumbers-dev-encryption-key-change-in-production',
        ADMIN_PASSWORD: 'Admin12345!',
        COOKIE_SECURE: 'false',
      }),
    ).toThrow(/FATAL CONFIG ERROR/);
    expect(() => loadConfig({ NODE_ENV: 'production' })).toThrow(/APP_ENCRYPTION_KEY/);

    // Non-fatal warning: insecure cookies with strong secrets
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cookieInsecure = loadConfig({
      NODE_ENV: 'production',
      APP_ENCRYPTION_KEY: 'a-very-strong-random-prod-encryption-key-11223344',
      ADMIN_PASSWORD: 'StrongProdAdminPassword!2026',
      COOKIE_SECURE: 'false',
    });
    expect(getInsecureProductionConfigWarnings(cookieInsecure).length).toBeGreaterThanOrEqual(1);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();

    // COOKIE_SECURE defaults to true in production, false elsewhere; TRUST_PROXY defaults to 1 hop
    const prodDefaults = loadConfig({
      NODE_ENV: 'production',
      APP_ENCRYPTION_KEY: 'a-very-strong-random-prod-encryption-key-11223344',
      ADMIN_PASSWORD: 'StrongProdAdminPassword!2026',
    });
    expect(prodDefaults.COOKIE_SECURE).toBe(true);
    expect(prodDefaults.TRUST_PROXY).toBe(1);
    expect(loadConfig({ NODE_ENV: 'development' }).COOKIE_SECURE).toBe(false);
    expect(loadConfig({ NODE_ENV: 'development', TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false);

    const safeProd = loadConfig({
      NODE_ENV: 'production',
      APP_ENCRYPTION_KEY: 'a-very-strong-random-prod-encryption-key-11223344',
      ADMIN_PASSWORD: 'StrongProdAdminPassword!2026',
      WEBHOOK_SECRET: 'random-prod-webhook-secret-55667788',
      COOKIE_SECURE: 'true',
    });
    expect(getInsecureProductionConfigWarnings(safeProd)).toHaveLength(0);

    // L4: case-insensitive boolean parsing for PSTN_ENABLED and ENABLE_WORKERS
    expect(loadConfig({ NODE_ENV: 'test', PSTN_ENABLED: 'FALSE', ENABLE_WORKERS: 'False' })).toMatchObject({
      PSTN_ENABLED: false,
      ENABLE_WORKERS: false,
    });
    expect(loadConfig({ NODE_ENV: 'test', PSTN_ENABLED: '0', ENABLE_WORKERS: 'off' })).toMatchObject({
      PSTN_ENABLED: false,
      ENABLE_WORKERS: false,
    });
    expect(loadConfig({ NODE_ENV: 'test', PSTN_ENABLED: 'TRUE', ENABLE_WORKERS: '1' })).toMatchObject({
      PSTN_ENABLED: true,
      ENABLE_WORKERS: true,
    });
  });
});

describe('PSTN client & phone carrier helpers', () => {
  it('extractRuNational10 parses Russian formats and ignores international/invalid numbers', () => {
    expect(extractRuNational10('+7 (999) 123-45-67')).toEqual({
      normalized: '79991234567',
      phone10: '9991234567',
      abc: '999',
      localNum: 1234567,
    });
    expect(extractRuNational10('89990000001')).toEqual({
      normalized: '79990000001',
      phone10: '9990000001',
      abc: '999',
      localNum: 1,
    });
    expect(extractRuNational10('+12025550123')).toBeNull();
    expect(extractRuNational10('abc')).toBeNull();
  });

  it('LivePstnClient queries /api/ranges when apiKey is empty and parses operator + GAR', async () => {
    let seenUrl = '';
    let seenApiKey: string | null = null;
    const fakeFetch: typeof fetch = async (input, init) => {
      seenUrl = String(input);
      seenApiKey = new Headers(init?.headers).get('X-Api-Key');
      if (seenUrl.includes('9991234567')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                abc: '999',
                rangeStart: 1230000,
                rangeEnd: 1239999,
                operator: 'ООО "Скартел"',
                garTerritory: 'Пермский край',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const client = new LivePstnClient({
      baseUrl: 'https://pstn.finenumbers.com/',
      fetchImpl: fakeFetch,
    });

    const hit = await client.lookupByNational10('9991234567');
    expect(seenUrl).toBe(
      'https://pstn.finenumbers.com/api/ranges?filters.phoneNumber=9991234567&pageSize=1',
    );
    expect(seenApiKey).toBeNull();
    expect(hit).toEqual({
      abc: '999',
      rangeStart: 1230000,
      rangeEnd: 1239999,
      operator: 'ООО "Скартел"',
      garTerritory: 'Пермский край',
    });

    const miss = await client.lookupByNational10('0000000000');
    expect(miss).toBeNull();
  });

  it('LivePstnClient queries /api/v1/lookup with X-Api-Key when apiKey is set and handles 404/500', async () => {
    let seenUrl = '';
    let seenApiKey: string | null = null;
    const fakeFetch: typeof fetch = async (input, init) => {
      seenUrl = String(input);
      seenApiKey = new Headers(init?.headers).get('X-Api-Key');
      if (seenUrl.includes('9991234567')) {
        return new Response(
          JSON.stringify({
            found: true,
            phone: '9991234567',
            data: {
              abc: '999',
              rangeStart: 1230000,
              rangeEnd: 1239999,
              operator: 'ООО "Скартел"',
              garTerritory: 'Пермский край',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (seenUrl.includes('9990000000')) {
        return new Response(JSON.stringify({ found: false }), { status: 404 });
      }
      return new Response('Internal Error', { status: 500 });
    };

    const client = new LivePstnClient({
      baseUrl: 'https://pstn.finenumbers.com',
      apiKey: 'secret-pstn-key',
      fetchImpl: fakeFetch,
    });

    const hit = await client.lookupByNational10('9991234567');
    expect(seenUrl).toBe('https://pstn.finenumbers.com/api/v1/lookup?phone=9991234567');
    expect(seenApiKey).toBe('secret-pstn-key');
    expect(hit?.operator).toBe('ООО "Скартел"');

    const miss = await client.lookupByNational10('9990000000');
    expect(miss).toBeNull();

    await expect(client.lookupByNational10('9995555555')).rejects.toThrow(PstnApiError);
  });

  it('CSV and XLSX exports include Operator and GAR columns right after Recipient', async () => {
    const rows = [
      {
        createdAt: '2026-06-15T12:00:00.000Z',
        campaignName: null,
        senderNumber: '79391125968',
        recipientNumber: '79991234567',
        recipientOperator: 'ООО "Скартел"',
        recipientGar: 'Пермский край',
        text: 'Привет',
        pdu: 1,
        status: 'delivered',
        billingStatus: 'captured',
        heldKopeks: 350,
        chargedKopeks: 350,
        errorMessage: null,
      },
    ];
    const csv = exportOutgoingDetailsCsv(rows);
    expect(csv).toContain('Получатель;Оператор связи;Территория ГАР;Текст');
    expect(csv).toContain('"ООО ""Скартел""";Пермский край');

    const xlsxBuf = await exportOutgoingDetailsXlsx(rows);
    expect(xlsxBuf.length).toBeGreaterThan(100);

    const incomingRows = [
      {
        receivedAt: '2026-06-15T12:00:00.000Z',
        senderNumber: '79991112233',
        senderOperator: 'ПАО "МегаФон"',
        senderGar: 'Город Москва',
        receiverNumber: '79391125968',
        text: '=CMD("calc")',
      },
    ];
    const incCsv = exportIncomingDetailsCsv(incomingRows);
    expect(incCsv.startsWith('\uFEFF')).toBe(true);
    expect(incCsv).toContain(
      'Дата и время;Отправитель;Оператор связи;Территория ГАР;Получатель;Текст сообщения',
    );
    expect(incCsv).toContain('15.06.2026 15:00:00');
    expect(incCsv).toContain("'+7 (999) 111-22-33");
    expect(incCsv).toContain('"ПАО ""МегаФон""";Город Москва');
    expect(incCsv).toContain('"\'=CMD(""calc"")"');

    const incXlsxBuf = await exportIncomingDetailsXlsx(incomingRows);
    expect(incXlsxBuf.length).toBeGreaterThan(100);
  });
});

describe('Keyset cursor codec', () => {
  it('encodes and decodes microsecond UTC timestamps with text, uuid, and integer ids', () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    const ts = '2026-12-10T14:05:06.123456Z';

    const uuidCur = encodeTimeIdCursor(ts, uuid);
    expect(decodeTimeUuidCursor(uuidCur)).toEqual({ ts, id: uuid });
    expect(decodeTimeTextIdCursor(uuidCur)).toEqual({ ts, id: uuid });

    const intCur = encodeTimeIdCursor(ts, 42);
    expect(decodeTimeIntIdCursor(intCur)).toEqual({ ts, id: 42 });

    expect(decodeTimeUuidCursor(undefined)).toBeNull();
    expect(decodeTimeIntIdCursor('')).toBeNull();
    expect(decodeTimeTextIdCursor('   ')).toBeNull();
  });

  it('rejects malformed cursors with HTTP 400 INVALID_CURSOR', () => {
    expect(() => decodeTimeTextIdCursor('not-valid-json!')).toThrow(/Некорректный курсор/);
    const badDate = Buffer.from(JSON.stringify({ t: '2026-99-99', id: '1' })).toString('base64url');
    expect(() => decodeTimeIntIdCursor(badDate)).toThrow(/Некорректный курсор/);
    const badUuid = encodeTimeIdCursor('2026-12-10T14:00:00.000Z', 'not-a-uuid');
    expect(() => decodeTimeUuidCursor(badUuid)).toThrow(/Некорректный курсор/);
    const badInt = encodeTimeIdCursor('2026-12-10T14:00:00.000Z', '0');
    expect(() => decodeTimeIntIdCursor(badInt)).toThrow(/Некорректный курсор/);
  });
});


describe('Wave 2 security helpers', () => {
  it('redacts webhook secret in paths', () => {
    expect(redactWebhookPath('/api/hooks/delivery/abc123?x=1')).toBe(
      '/api/hooks/delivery/[REDACTED]?x=1',
    );
    expect(redactWebhookPath('/api/hooks/inbound/secret')).toBe('/api/hooks/inbound/[REDACTED]');
    expect(redactWebhookPath('/api/client/outgoing')).toBe('/api/client/outgoing');
  });

  it('classifies private/reserved IPs', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
      expect(isPrivateOrReservedIp(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111']) {
      expect(isPrivateOrReservedIp(ip), ip).toBe(false);
    }
  });

  it('validates runexisBaseUrl strictly outside test mode', async () => {
    const strict = { strict: true, resolveDns: false };
    await expect(validateRunexisBaseUrl('http://didapi.runexis.ru', strict)).rejects.toThrow(/https/);
    await expect(validateRunexisBaseUrl('https://127.0.0.1', strict)).rejects.toThrow();
    await expect(validateRunexisBaseUrl('https://169.254.169.254/latest', strict)).rejects.toThrow();
    await expect(validateRunexisBaseUrl('https://localhost', strict)).rejects.toThrow();
    await expect(validateRunexisBaseUrl('https://postgres', strict)).rejects.toThrow();
    await expect(validateRunexisBaseUrl('https://user:pw@didapi.runexis.ru', strict)).rejects.toThrow();
    await expect(validateRunexisBaseUrl('https://didapi.runexis.ru/', strict)).resolves.toMatchObject({
      normalized: 'https://didapi.runexis.ru',
    });
    await expect(validateRunexisBaseUrl('http://localhost:9999', { strict: false })).resolves.toBeDefined();
  });

  it('rate limiter evicts LRU keys and limits per-email across IPs', () => {
    const limiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxAttempts: 2, maxBuckets: 10 });
    for (let i = 0; i < 50; i += 1) limiter.consume(`k${i}`, 1000 + i);
    expect(limiter.size).toBeLessThanOrEqual(10);

    resetAllLoginRateLimits();
    let blocked = false;
    for (let i = 0; i < 25; i += 1) {
      const res = consumeLoginAttempt('client', `1.1.1.${i}`, 'victim@test.local', 5000 + i);
      if (!res.allowed) blocked = true;
    }
    expect(blocked).toBe(true);
    resetAllLoginRateLimits();
  });

  it('neutralizes formula injection incl. leading whitespace', () => {
    expect(sanitizeSpreadsheetCell('=1+1')).toBe("'=1+1");
    expect(sanitizeSpreadsheetCell('  @SUM(A1)')).toBe("'  @SUM(A1)");
    expect(sanitizeSpreadsheetCell('Привет')).toBe('Привет');
  });

  it('rejects calendar rollover and INT4 overflow cursors', () => {
    const rollover = encodeTimeIdCursor('2026-02-31T00:00:00.000Z', '1');
    expect(() => decodeTimeIntIdCursor(rollover)).toThrow(/Некорректный курсор/);
    const big = encodeTimeIdCursor('2026-12-10T14:00:00.000Z', '3000000000');
    expect(() => decodeTimeIntIdCursor(big)).toThrow(/Некорректный курсор/);
  });
});

describe('Wave 3 hardening: Runexis token refresh, XLSX injection & truncation, errors & PSTN edge cases', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('LiveRunexisClient refreshes near-expiry token via /api/v1/refresh and retries once on 401 via reloginIfStale', async () => {
    let loginCount = 0;
    let refreshCount = 0;
    let smsSettingsCalls = 0;
    const seenAuthHeaders: string[] = [];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (url.endsWith('/api/v1/login')) {
        loginCount += 1;
        // First login returns a token already inside the 60s safety window so the next call refreshes
        const tokenExpire =
          loginCount === 1
            ? new Date(Date.now() + 10_000).toISOString()
            : new Date(Date.now() + 3_600_000).toISOString();
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              token: `login-tok-${loginCount}`,
              refresh_token: `ref-tok-${loginCount}`,
              token_expire: tokenExpire,
              refresh_token_expire: new Date(Date.now() + 86_400_000).toISOString(),
            },
          }),
          { status: 200 },
        );
      }

      if (url.endsWith('/api/v1/refresh')) {
        refreshCount += 1;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              token: `refreshed-tok-${refreshCount}`,
              refresh_token: `ref-tok-next-${refreshCount}`,
              token_expire: new Date(Date.now() + 3_600_000).toISOString(),
              refresh_token_expire: new Date(Date.now() + 86_400_000).toISOString(),
            },
          }),
          { status: 200 },
        );
      }

      if (url.endsWith('/api/v1/sms/settings')) {
        smsSettingsCalls += 1;
        seenAuthHeaders.push(headers.Authorization ?? '');
        // Simulate server rejecting the refreshed token once with 401 -> must relogin and retry
        if (headers.Authorization === 'Bearer refreshed-tok-1' && smsSettingsCalls === 2) {
          return new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 });
        }
        return new Response(
          JSON.stringify({ success: true, data: { hook_url: 'https://sms.finenumbers.com/hook' } }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    });

    vi.stubGlobal('fetch', fetchMock);

    const client = new LiveRunexisClient({
      baseUrl: 'https://didapi.runexis.ru',
      email: 'api@test.local',
      password: 'secret',
    });

    // Call 1: logs in and gets short-lived token login-tok-1
    await client.getSmsSettings();
    // Call 2: sees token inside safety window -> calls /api/v1/refresh -> gets refreshed-tok-1 ->
    // hits 401 -> reloginIfStale triggers login #2 -> retries with login-tok-2 and succeeds!
    const settings = await client.getSmsSettings();

    expect(settings.hookUrl).toBe('https://sms.finenumbers.com/hook');
    expect(loginCount).toBe(2);
    expect(refreshCount).toBe(1);
    expect(seenAuthHeaders).toEqual([
      'Bearer login-tok-1',
      'Bearer refreshed-tok-1',
      'Bearer login-tok-2',
    ]);
  });

  it('neutralizes formula injection in generated XLSX/CSV files and includes truncation warning when truncated', async () => {
    const outgoingRows = [
      {
        createdAt: '2026-12-10T10:00:00.000Z',
        campaignName: '=CMD|"calc"!A0',
        senderNumber: '79391125968',
        recipientNumber: '79991112233',
        recipientOperator: '+МТС',
        recipientGar: '@Москва',
        text: '=HYPERLINK("https://evil.example","Click")',
        pdu: 1,
        status: 'delivered',
        billingStatus: 'captured',
        heldKopeks: 350,
        chargedKopeks: 350,
        errorMessage: '-1+1',
      },
    ];

    const xlsxBuf = await exportOutgoingDetailsXlsx(outgoingRows, {
      truncated: true,
      totalRows: 12345,
      exportLimit: 10000,
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf as unknown as ArrayBuffer);

    const dataSheet = wb.getWorksheet('Детализация SMS');
    expect(dataSheet).toBeDefined();
    const row2 = dataSheet!.getRow(2);
    expect(String(row2.getCell(2).value)).toBe(`'=CMD|"calc"!A0`);
    expect(String(row2.getCell(5).value)).toBe(`'+МТС`);
    expect(String(row2.getCell(6).value)).toBe(`'@Москва`);
    expect(String(row2.getCell(7).value)).toBe(`'=HYPERLINK("https://evil.example","Click")`);
    expect(String(row2.getCell(12).value)).toBe(`'-1+1`);

    const noteSheet = wb.getWorksheet('Примечание');
    expect(noteSheet).toBeDefined();
    expect(String(noteSheet!.getRow(2).getCell(1).value)).toContain('10');
    expect(String(noteSheet!.getRow(2).getCell(1).value)).toContain('12');

    const csv = exportOutgoingDetailsCsv(outgoingRows, {
      truncated: true,
      totalRows: 12345,
      exportLimit: 10000,
    });
    expect(csv).toContain(`'=HYPERLINK`);
    expect(csv).toContain('выгрузка ограничена');

    const incXlsx = await exportIncomingDetailsXlsx(
      [
        {
          receivedAt: '2026-12-10T10:00:00.000Z',
          senderNumber: '79991112233',
          senderOperator: '=OP',
          senderGar: null,
          receiverNumber: '79391125968',
          text: '\t=SUM(A1:A2)',
        },
      ],
      { truncated: true, totalRows: 10500, exportLimit: 10000 },
    );
    const incWb = new ExcelJS.Workbook();
    await incWb.xlsx.load(incXlsx as unknown as ArrayBuffer);
    expect(String(incWb.getWorksheet('Входящие SMS')!.getRow(2).getCell(6).value)).toBe(
      `'\t=SUM(A1:A2)`,
    );
    expect(incWb.getWorksheet('Примечание')).toBeDefined();
    const incCsv = exportIncomingDetailsCsv(
      [
        {
          receivedAt: '2026-12-10T10:00:00.000Z',
          senderNumber: '79991112233',
          senderOperator: null,
          senderGar: null,
          receiverNumber: '79391125968',
          text: '=2+2',
        },
      ],
      { truncated: true, totalRows: 10500, exportLimit: 10000 },
    );
    expect(incCsv).toContain(`'=2+2`);
    expect(incCsv).toContain('выгрузка ограничена');
  });

  it('sanitizeClientError maps upstream provider balance errors to carrier error instead of client balance error', () => {
    const msg1 = sanitizeClientError('Runexis DIDAPI: Insufficient funds on account balance');
    expect(msg1).not.toMatch(/runexis|didapi/i);
    expect(msg1).not.toContain('Недостаточно средств на балансе');
    expect(msg1).toContain('Временная ошибка оператора связи');

    const msg2 = sanitizeClientError('Недостаточно средств на балансе провайдера');
    expect(msg2).not.toContain('Недостаточно средств на балансе');
    expect(msg2).toContain('Временная ошибка оператора связи');
  });

  it('LivePstnClient rejects malformed range bounds, non-object JSON, and out-of-range matches', async () => {
    const responses = [
      // Malformed null/empty bounds (Number(null) === 0 must NOT slip through)
      {
        found: true,
        data: { abc: '999', rangeStart: null, rangeEnd: '', operator: 'ПАО "МТС"', garTerritory: 'Москва' },
      },
      // Mismatched range not covering queried 9991234567
      {
        found: true,
        data: { abc: '999', rangeStart: 2000000, rangeEnd: 2999999, operator: 'ПАО "МТС"', garTerritory: 'Москва' },
      },
      // Non-object JSON body
      null,
    ];
    let idx = 0;
    const client = new LivePstnClient({
      baseUrl: 'https://pstn.test.local',
      apiKey: 'k',
      fetchImpl: (async () =>
        new Response(JSON.stringify(responses[idx++]), { status: 200 })) as typeof fetch,
    });

    await expect(client.lookupByNational10('9991234567')).resolves.toBeNull();
    await expect(client.lookupByNational10('9991234567')).resolves.toBeNull();
    await expect(client.lookupByNational10('9991234567')).resolves.toBeNull();
  });

  it('writeStreamingWorkbook rejects cleanly on build error without emitting unhandledRejection (H10)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(
        writeStreamingWorkbook(() => {
          throw new Error('simulated workbook build failure');
        }),
      ).rejects.toThrow('simulated workbook build failure');
      // Allow a full macrotask/microtask turn for any unhandled rejection to surface
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('runMigrations destroys PG client (client.release(true)) when pg_advisory_unlock fails (H6)', async () => {
    const releaseMock = vi.fn();
    const fakeClient = {
      query: vi.fn(async (sqlText: string) => {
        if (sqlText.includes('pg_advisory_lock')) return { rows: [], rowCount: 1 };
        if (sqlText.includes('pg_advisory_unlock')) {
          throw new Error('unlock connection broken');
        }
        throw new Error('schema query failed');
      }),
      release: releaseMock,
    };
    const fakePool = {
      connect: vi.fn(async () => fakeClient),
    };

    await expect(runMigrations(fakePool as never)).rejects.toThrow('schema query failed');
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith(true);
  });

  it('LiveRunexisClient.getSmsStatistic preserves missing/zero pdu as undefined instead of coercing to 1 (H1)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/v1/login')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              token: 'tok-stat',
              token_expire: new Date(Date.now() + 3600_000).toISOString(),
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: [
            {
              sms_id: 'stat-missing-pdu',
              date: '2026-12-13 10:00:00',
              sender_number: '79391125968',
              receiver_number: '79991112233',
              message: 'hello',
              incoming: false,
              pdu: 0,
              sent: true,
              delivered: true,
            },
            {
              sms_id: 'stat-valid-pdu',
              date: '2026-12-13 10:01:00',
              sender_number: '79391125968',
              receiver_number: '79991112234',
              message: 'multi',
              incoming: false,
              pdu: 4,
              sent: true,
              delivered: true,
            },
          ],
          meta: { total: 2, page: 1, limit: 50 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    try {
      const client = new LiveRunexisClient({
        baseUrl: 'https://didapi.runexis.ru',
        email: 'partner@test.local',
        password: 'secret',
      });
      const res = await client.getSmsStatistic({
        from: '2026-12-13 09:00:00',
        to: '2026-12-13 11:00:00',
      });
      expect(res.data).toHaveLength(2);
      expect(res.data[0].pdu).toBeUndefined();
      expect(res.data[1].pdu).toBe(4);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

function buildSyntheticZipBuffer(entries: Array<{ name: string; compSize: number; uncompSize: number; zip64?: boolean }>): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    // Minimal local file header (30 bytes + name)
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(lfh, 30);
    localChunks.push(lfh);

    const extraBuf = e.zip64 ? Buffer.alloc(20) : Buffer.alloc(0);
    if (e.zip64) {
      extraBuf.writeUInt16LE(0x0001, 0);
      extraBuf.writeUInt16LE(16, 2);
      extraBuf.writeBigUInt64LE(BigInt(e.uncompSize), 4);
      extraBuf.writeBigUInt64LE(BigInt(e.compSize), 12);
    }

    const cdfh = Buffer.alloc(46 + nameBuf.length + extraBuf.length);
    cdfh.writeUInt32LE(0x02014b50, 0);
    cdfh.writeUInt16LE(20, 4);
    cdfh.writeUInt16LE(20, 6);
    cdfh.writeUInt32LE(e.zip64 ? 0xffffffff : e.compSize, 20);
    cdfh.writeUInt32LE(e.zip64 ? 0xffffffff : e.uncompSize, 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt16LE(extraBuf.length, 30);
    cdfh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdfh, 46);
    extraBuf.copy(cdfh, 46 + nameBuf.length);
    cdChunks.push(cdfh);

    offset += lfh.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

describe('Packet B hardening: SSRF IPv6/redirects, Runexis client, XLSX ZIP safety, webhook parser, rate limits & config', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetAllLoginRateLimits();
    loadConfig(process.env);
  });

  it('blocks all IPv6 bypass encodings, query/hash URLs, and fails closed on DNS lookup failure (H9)', async () => {
    for (const ip of [
      '0::1',
      '::0:1',
      '0:0:0:0:0:ffff:127.0.0.1',
      '::ffff:0:127.0.0.1',
      '64:ff9b::169.254.169.254',
      '64:ff9b:1::1',
      '::127.0.0.1',
      'fec0::1',
      '100::1',
      '2001:db8::1',
      '2002:7f00:1::1',
      '2002:a9fe:a9fe::1',
    ]) {
      expect(isPrivateOrReservedIp(ip), `expected private/reserved: ${ip}`).toBe(true);
    }

    for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '64:ff9b::8.8.8.8']) {
      expect(isPrivateOrReservedIp(ip), `expected public: ${ip}`).toBe(false);
    }

    await expect(
      validateRunexisBaseUrl('https://didapi.runexis.ru?foo=1', { strict: true, resolveDns: false }),
    ).rejects.toThrow(/query/);
    await expect(
      validateRunexisBaseUrl('https://didapi.runexis.ru#frag', { strict: true, resolveDns: false }),
    ).rejects.toThrow(/фрагмент/);

    // Strict DNS mode fails closed when lookup throws or returns empty
    await expect(
      validateRunexisBaseUrl('https://nonexistent.invalid', {
        strict: true,
        resolveDns: true,
        lookupFn: async () => {
          throw new Error('ENOTFOUND');
        },
      }),
    ).rejects.toThrow(/DNS/);

    await expect(
      validateRunexisBaseUrl('https://rebind.example', {
        strict: true,
        resolveDns: true,
        lookupFn: async () => [{ address: '64:ff9b::169.254.169.254' }],
      }),
    ).rejects.toThrow(/приватный/);
  });

  it('LiveRunexisClient uses redirect:error, blocks DNS rebinding, maps HTTP 200 success:false to 502, paginates without meta.total, and isolates testConnection (H8/H9/M10)', async () => {
    let observedRedirect: string | undefined;
    let loginCount = 0;
    const seenMeAuth: string[] = [];
    const seenSettingsAuth: string[] = [];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      observedRedirect = init?.redirect;
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;

      if (url.endsWith('/api/v1/login')) {
        loginCount += 1;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              token: `tok-${loginCount}`,
              refresh_token: `ref-${loginCount}`,
              token_expire: '2099-01-01 00:00:00',
              refresh_token_expire: '2099-01-02 00:00:00',
            },
          }),
          { status: 200 },
        );
      }

      if (url.endsWith('/api/v1/me')) {
        seenMeAuth.push(headers.Authorization ?? '');
        return new Response(
          JSON.stringify({ success: true, data: { name: 'Partner', email: 'p@test.local', type: 'org' } }),
          { status: 200 },
        );
      }

      if (url.endsWith('/api/v1/sms/settings')) {
        seenSettingsAuth.push(headers.Authorization ?? '');
        return new Response(JSON.stringify({ success: true, data: { hook_url: 'https://ok.example/hook' } }), {
          status: 200,
        });
      }

      if (url.endsWith('/api/v1/sms/send')) {
        // HTTP 200 OK with success: false must map to RunexisApiError(502), NOT 200!
        return new Response(JSON.stringify({ success: false, message: 'Provider rejected payload' }), {
          status: 200,
        });
      }

      if (url.includes('/api/v1/numbers?')) {
        const page = new URL(url).searchParams.get('page');
        if (page === '1') {
          const items = Array.from({ length: 50 }, (_, i) => ({
            region_code: '939',
            phone_number: String(1000000 + i),
          }));
          // Intentionally omit meta.total to verify pagination continues to page 2
          return new Response(JSON.stringify({ success: true, data: items }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            success: true,
            data: [{ region_code: '939', phone_number: '2000001' }],
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ success: true, data: {} }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new LiveRunexisClient({
      baseUrl: 'https://didapi.runexis.ru',
      email: 'p@test.local',
      password: 'secret',
    });

    // Warm singleton token (tok-1)
    await client.getSmsSettings();
    // testConnection performs isolated login (tok-2) WITHOUT clearing tok-1 for workers
    const account = await client.testConnection();
    expect(account.email).toBe('p@test.local');
    expect(seenMeAuth).toEqual(['Bearer tok-2']);
    // Subsequent worker call still reuses tok-1 without extra login!
    await client.getSmsSettings();
    expect(seenSettingsAuth).toEqual(['Bearer tok-1', 'Bearer tok-1']);
    expect(observedRedirect).toBe('error');

    // HTTP 200 + success:false -> statusCode 502
    try {
      await client.sendSms({ fromNumber: '79391000000', toNumber: '79991112233', text: 'hi' });
      expect.unreachable('expected sendSms to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(RunexisApiError);
      expect((err as RunexisApiError).statusCode).toBe(502);
    }

    // listActiveNumbers paginates past page 1 when meta.total is absent
    const nums = await client.listActiveNumbers();
    expect(nums).toHaveLength(51);

    // DNS rebinding guard blocks private IP when enforcePublicHost is true
    const strictClient = new LiveRunexisClient({
      baseUrl: 'https://rebind.example',
      email: 'p@test.local',
      password: 'secret',
      enforcePublicHost: true,
      lookupFn: async () => [{ address: '127.0.0.1' }],
    });
    await expect(strictClient.getSmsSettings()).rejects.toThrow(/запрещённый IP/);
  });

  it('inspectXlsxZipSafety accepts valid XLSX and rejects ZIP bombs before inflation (H11)', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    ws.addRow(['phone', 'name']);
    ws.addRow(['79991112233', 'Анна']);
    const realXlsx = Buffer.from(await wb.xlsx.writeBuffer());
    const info = inspectXlsxZipSafety(realXlsx);
    expect(info.entryCount).toBeGreaterThan(0);
    expect(info.totalUncompressedBytes).toBeLessThan(64 * 1024 * 1024);

    // Uncompressed size > 64 MB
    const oversized = buildSyntheticZipBuffer([
      { name: 'xl/worksheets/sheet1.xml', compSize: 100_000, uncompSize: 70 * 1024 * 1024 },
    ]);
    expect(() => inspectXlsxZipSafety(oversized)).toThrow(/64 МБ|лимит/);

    // Extreme compression ratio (> 100x above 4 MB)
    const highRatio = buildSyntheticZipBuffer([
      { name: 'xl/worksheets/sheet1.xml', compSize: 10_000, uncompSize: 10 * 1024 * 1024 },
    ]);
    expect(() => inspectXlsxZipSafety(highRatio)).toThrow(/степени сжатия/);

    // ZIP64 oversized entry
    const zip64Bomb = buildSyntheticZipBuffer([
      { name: 'xl/worksheets/sheet1.xml', compSize: 1000, uncompSize: 100 * 1024 * 1024, zip64: true },
    ]);
    expect(() => inspectXlsxZipSafety(zip64Bomb)).toThrow(/лимит/);

    // Excessive entries (> 2000)
    const manyEntries = buildSyntheticZipBuffer(
      Array.from({ length: 2005 }, (_, i) => ({ name: `f${i}.xml`, compSize: 10, uncompSize: 10 })),
    );
    expect(() => inspectXlsxZipSafety(manyEntries)).toThrow(/слишком много/);
  });

  it('enforces production config secret lengths and WEBHOOK_SECRET placeholders as fatal (H19)', () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        APP_ENCRYPTION_KEY: 'short-key-under-32-chars',
        ADMIN_PASSWORD: 'StrongProdAdminPassword!2026',
      }),
    ).toThrow(/at least 32 characters/);

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        APP_ENCRYPTION_KEY: 'a-very-strong-random-prod-encryption-key-11223344',
        ADMIN_PASSWORD: 'StrongProdAdminPassword!2026',
        WEBHOOK_SECRET: 'REPLACE_WITH_OPENSSL_RAND_HEX_24',
      }),
    ).toThrow(/WEBHOOK_SECRET/);

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        APP_ENCRYPTION_KEY: 'a-very-strong-random-prod-encryption-key-11223344',
        ADMIN_PASSWORD: 'StrongProdAdminPassword!2026',
        WEBHOOK_SECRET: 'too-short-123',
      }),
    ).toThrow(/at least 16 characters/);

    expect(() =>
      loadConfig({
        NODE_ENV: 'development',
        ADMIN_PASSWORD: 'A'.repeat(129),
      }),
    ).toThrow();
  });

  it('prevents global email lockout DoS for known login IPs while still blocking distributed brute force and enforces PSTN client rate limit (M6)', () => {
    resetAllLoginRateLimits();
    // Legitimate admin logs in from their known IP 10.20.30.40
    clearLoginPairLimit('admin', '10.20.30.40', 'admin@finenumbers.com', 1_000);

    // Attacker floods from 25 distinct external IPs -> unknown IPs get blocked
    let externalBlocked = false;
    for (let i = 0; i < 25; i += 1) {
      const res = consumeLoginAttempt('admin', `198.51.100.${i}`, 'admin@finenumbers.com', 2_000 + i);
      if (!res.allowed) externalBlocked = true;
    }
    expect(externalBlocked).toBe(true);

    // Legitimate admin on known IP 10.20.30.40 is NOT locked out!
    expect(consumeLoginAttempt('admin', '10.20.30.40', 'admin@finenumbers.com', 3_000).allowed).toBe(true);

    // Per-client PSTN lookup limiter blocks after 60 requests in 1 minute
    for (let i = 0; i < 60; i += 1) {
      expect(consumePstnLookupAttempt(777, 10_000 + i).allowed).toBe(true);
    }
    expect(consumePstnLookupAttempt(777, 10_100).allowed).toBe(false);
  });

  it('parses { payload: [...] } arrays, Unix timestamps, and ignores SMPP err="000" (M9)', () => {
    const dlrs = parseDlrWebhook({
      payload: [
        { id: 'dlr-1', message_status: 2, err: '000', donedate: 1733776601 },
        { id: 'dlr-2', message_status: 3, err: '045', donedate: '1733776601000' },
      ],
    });
    expect(dlrs).toHaveLength(2);
    expect(dlrs[0].delivered).toBe(true);
    expect(dlrs[0].errorRaw).toBeUndefined();
    expect(dlrs[0].deliveredAt?.getTime()).toBe(1733776601 * 1000);
    expect(dlrs[1].delivered).toBe(false);
    expect(dlrs[1].errorRaw).toBe('045');

    const inbounds = parseInboundWebhook({
      payload: [
        {
          smsc_id: 'in-unix-1',
          src_number: '79991112233',
          dst_number: '79391125968',
          content: 'Unix ts test',
          timestamp: 1733776601,
        },
      ],
    });
    expect(inbounds).toHaveLength(1);
    expect(inbounds[0].receivedAt.getTime()).toBe(1733776601 * 1000);
    expect(parseProviderDate('1733776601000')?.getTime()).toBe(1733776601000);
  });
});
