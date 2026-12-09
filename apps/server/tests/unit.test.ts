import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveRunexisClient } from '../src/integrations/runexis/live-client.js';
import {
  DOCUMENTED_DLR_KEYS,
  extractUndocumentedFields,
  parseDlrWebhook,
  parseInboundWebhook,
} from '../src/integrations/runexis/webhook-parser.js';
import {
  decryptSecret,
  encryptSecret,
  hashPassword,
  verifyPassword,
} from '../src/lib/crypto.js';
import { sanitizeClientError } from '../src/lib/errors.js';
import { canSendSms } from '../src/services/numbers.service.js';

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

  it('parses diverse inbound SMS webhook formats', () => {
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
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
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
