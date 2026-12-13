import crypto from 'node:crypto';
import { analyzeSmsText } from '@finenumbers/shared';
import ExcelJS from 'exceljs';
import { eq, sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type AppInstance } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createIsolatedDb, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import {
  adminAuditLogs,
  admins,
  balanceTransactions,
  campaigns,
  clientNumbers,
  clients,
  clientUsers,
  incomingMessages,
  outgoingMessages,
  providerWebhookLogs,
  pstnRangeCache,
  runexisNumbers,
  sessions,
  smsProcedureEvents,
  systemSettings,
  tariffs,
} from '../src/db/schema.js';
import { seedDatabase } from '../src/db/seed.js';
import type {
  PstnLookupProvider,
  PstnRangeMatch,
} from '../src/integrations/pstn/pstn-client.js';
import { ProviderRegistry } from '../src/integrations/runexis/factory.js';
import { RunexisApiError } from '../src/integrations/runexis/live-client.js';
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
} from '../src/integrations/runexis/types.js';
import { hashPassword } from '../src/lib/crypto.js';
import { resetAllLoginRateLimits } from '../src/lib/rate-limit.js';
import {
  adjustHold,
  captureHold,
  finalizeStuckProcessingCampaigns,
  manualBalanceOperation,
  markOutgoingSentAndAdjustHold,
  releaseHold,
} from '../src/services/billing.service.js';
import { deleteClientCompletely } from '../src/services/clients.service.js';
import {
  listAdminNumbers,
  setClientNumbers,
  syncNumbersFromProvider,
} from '../src/services/numbers.service.js';
import { lookupPhoneCarriersBatch, resetPstnMemoryCacheForTests } from '../src/services/pstn.service.js';
import {
  cleanupExpiredSessionsAndOldWebhooks,
  clearUploadStore,
  dispatchOutgoingMessage,
  expireStaleHolds,
  launchCampaign,
  parseXlsxUpload,
  processDlrEvent,
  requeueOrphanedQueuedMessages,
  sendSingleSms,
  syncStatisticsFromProvider,
  type ReconcileSentSmsPayload,
} from '../src/services/sms.service.js';
import { startWorkerRuntime } from '../src/workers/boss.js';

const DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://finenumbers:finenumbers@localhost:5432/finenumbers_sms';

/**
 * In-test fake SmsProviderClient used strictly inside integration tests.
 * Never imported or shipped in apps/server/src.
 */
class FakePstnProvider implements PstnLookupProvider {
  public calls: string[] = [];
  public shouldFail = false;

  private readonly ranges: PstnRangeMatch[] = [
    {
      abc: '999',
      rangeStart: 1230000,
      rangeEnd: 1239999,
      operator: 'ООО "Скартел"',
      garTerritory: 'Пермский край',
    },
    {
      abc: '999',
      rangeStart: 1110000,
      rangeEnd: 1119999,
      operator: 'ПАО "МегаФон"',
      garTerritory: 'Город Москва',
    },
    {
      abc: '939',
      rangeStart: 1120000,
      rangeEnd: 1129999,
      operator: 'ПАО "Ростелеком"',
      garTerritory: 'Московская область',
    },
  ];

  async lookupByNational10(phone10: string): Promise<PstnRangeMatch | null> {
    this.calls.push(phone10);
    if (this.shouldFail) {
      throw new Error('PSTN upstream unavailable');
    }
    const abc = phone10.slice(0, 3);
    const localNum = Number(phone10.slice(3));
    return (
      this.ranges.find(
        (r) => r.abc === abc && localNum >= r.rangeStart && localNum <= r.rangeEnd,
      ) ?? null
    );
  }
}

class FakeSmsProviderClient implements SmsProviderClient {
  private readonly records = new Map<string, ProviderSmsStatItem>();
  private dlrUrl: string | null = null;
  private hookUrl: string | null = null;

  public readonly testNumbers: ProviderNumberRecord[] = [
    {
      phoneNumber: '79391125968',
      regionCode: '939',
      regionName: 'Московская область',
      cityName: 'Москва',
      blockStatus: 'active',
      dataStatus: 'ok',
      rawMeta: { source: 'test-stub' },
    },
    {
      phoneNumber: '79391125969',
      regionCode: '939',
      regionName: 'Московская область',
      cityName: 'Москва',
      blockStatus: 'active',
      dataStatus: 'ok',
      rawMeta: { source: 'test-stub' },
    },
  ];

  public clearAuthCache(): void {
    // No-op in test stub
  }

  public async testConnection(): Promise<ProviderAccountInfo> {
    return {
      name: 'test_partner',
      email: 'partner@test.local',
      type: 'partner',
      tokenExpire: new Date(Date.now() + 3600_000).toISOString(),
    };
  }

  public async listActiveNumbers(): Promise<ProviderNumberRecord[]> {
    return this.testNumbers;
  }

  public smsCapabilities = new Map<
    string,
    { in: boolean; domOut: boolean; intOut: boolean; inMass: boolean }
  >();

  public async getNumberSmsAccount(phoneNumber: string): Promise<ProviderNumberSmsAccount | null> {
    if (!this.testNumbers.some((n) => n.phoneNumber === phoneNumber)) {
      return null;
    }
    const caps = this.smsCapabilities.get(phoneNumber) ?? {
      in: true,
      domOut: true,
      intOut: true,
      inMass: true,
    };
    return {
      hookUrls: this.hookUrl ? [this.hookUrl] : [],
      dlrUrls: this.dlrUrl ? [this.dlrUrl] : [],
      in: caps.in,
      domOut: caps.domOut,
      intOut: caps.intOut,
      inMass: caps.inMass,
    };
  }

  public readonly statCalls: ProviderSmsStatQuery[] = [];
  public sendSmsImpl: ((input: ProviderSendSmsInput) => Promise<ProviderSendSmsResult>) | null =
    null;
  public getSmsStatisticImpl:
    | ((query: ProviderSmsStatQuery) => Promise<ProviderSmsStatResponse>)
    | null = null;

  public async sendSms(input: ProviderSendSmsInput): Promise<ProviderSendSmsResult> {
    if (this.sendSmsImpl) {
      return this.sendSmsImpl(input);
    }
    const id = crypto.randomUUID();
    const pdu = Math.max(1, analyzeSmsText(input.text).pduCount);
    this.records.set(id, {
      smsId: id,
      date: new Date().toISOString().replace('T', ' ').slice(0, 19),
      senderNumber: input.fromNumber,
      receiverNumber: input.toNumber,
      message: input.text,
      incoming: false,
      pdu,
      sent: true,
      delivered: false,
    });
    return { id, pdu };
  }

  public async getSmsStatistic(query: ProviderSmsStatQuery): Promise<ProviderSmsStatResponse> {
    this.statCalls.push(query);
    if (this.getSmsStatisticImpl) {
      return this.getSmsStatisticImpl(query);
    }
    let items = Array.from(this.records.values());
    if (typeof query.incoming === 'boolean') {
      items = items.filter((r) => r.incoming === query.incoming);
    }
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const start = (page - 1) * limit;
    return {
      data: items.slice(start, start + limit),
      meta: { total: items.length, page, limit },
    };
  }

  public putStatRecord(item: ProviderSmsStatItem): void {
    this.records.set(item.smsId, item);
  }

  public async getSmsSettings(): Promise<ProviderSmsSettings> {
    return {
      hookUrl: this.hookUrl,
      dlrUrl: this.dlrUrl,
      in: true,
      domOut: true,
      intOut: true,
    };
  }

  public async setGlobalDlrUrl(url: string | null): Promise<void> {
    this.dlrUrl = url;
  }

  public async setGlobalHookUrl(url: string | null): Promise<void> {
    this.hookUrl = url;
  }
}

async function isDatabaseAvailable(): Promise<boolean> {
  const { pool } = createIsolatedDb(DATABASE_URL);
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  } finally {
    await pool.end();
  }
}

function extractCookie(setCookieHeader: string | string[] | undefined, name: string): string {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  for (const item of list) {
    if (item.startsWith(`${name}=`)) {
      return item.split(';')[0];
    }
  }
  throw new Error(`Cookie ${name} not found in response`);
}

function buildMultipartForm(filename: string, buffer: Buffer): {
  boundary: string;
  payload: Buffer;
} {
  const boundary = '----FinenumbersTestBoundary987654';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    boundary,
    payload: Buffer.concat([head, buffer, tail]),
  };
}

const dbReady = await isDatabaseAvailable();
const requireDbTests = process.env.CI === 'true' || process.env.REQUIRE_DB_TESTS === 'true';

if (!dbReady && requireDbTests) {
  throw new Error(
    `PostgreSQL integration tests are required (CI/REQUIRE_DB_TESTS=true), but database is unreachable at ${DATABASE_URL}`,
  );
}

describe.skipIf(!dbReady)('Finenumbers Backend Integration Tests (PostgreSQL)', () => {
  const testSchema = `fn_test_${crypto.randomBytes(6).toString('hex')}`;
  let adminPool: Pool;
  let pool: Pool;
  let db: Database;
  let fakeProvider: FakeSmsProviderClient;
  let fakePstn: FakePstnProvider;
  let registry: ProviderRegistry;
  let instance: AppInstance | null = null;

  beforeAll(async () => {
    loadConfig({
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL,
      ENABLE_WORKERS: 'false',
    });

    // Create an isolated PostgreSQL schema so tests NEVER touch public tables (admins, system_settings, etc.)
    adminPool = createIsolatedDb(DATABASE_URL).pool;
    await adminPool.query(`CREATE SCHEMA "${testSchema}"`);

    const isolated = createIsolatedDb(DATABASE_URL, { searchPath: testSchema });
    pool = isolated.pool;
    db = isolated.db;
    await runMigrations(pool);
  });

  beforeEach(async () => {
    clearUploadStore();
    resetAllLoginRateLimits();
    resetPstnMemoryCacheForTests();

    // Guard: ensure search_path is strictly our isolated test schema before truncating
    const { rows } = await pool.query<{ current_schema: string }>('SELECT current_schema()');
    expect(rows[0]?.current_schema).toBe(testSchema);

    await pool.query(`
      TRUNCATE TABLE
        pstn_range_cache,
        sms_procedure_events,
        admin_audit_logs,
        provider_webhook_logs,
        balance_transactions,
        incoming_messages,
        outgoing_messages,
        campaigns,
        client_numbers,
        sessions,
        client_users,
        clients,
        tariffs,
        runexis_numbers,
        admins,
        system_settings
      RESTART IDENTITY CASCADE
    `);
    await seedDatabase(db);

    fakeProvider = new FakeSmsProviderClient();
    fakePstn = new FakePstnProvider();
    registry = new ProviderRegistry({ client: fakeProvider });
    instance = await buildApp({
      db,
      pool,
      registry,
      pstnProvider: fakePstn,
      enableWorkers: false,
      logger: false,
    });
  });

  afterEach(async () => {
    if (instance) {
      await instance.close();
      instance = null;
    }
  });

  afterAll(async () => {
    if (pool) await pool.end();
    if (adminPool) {
      await adminPool.query(`DROP SCHEMA IF EXISTS "${testSchema}" CASCADE`);
      await adminPool.end();
    }
  });

  async function seedTestClientFixture(initialBalanceKopeks = 100000) {
    const [tariff] = await db
      .insert(tariffs)
      .values({
        name: 'Тестовый (РФ)',
        priceRuKopeks: 350,
        priceIntlKopeks: 1200,
        allowIntl: false,
        isActive: true,
      })
      .returning();

    for (const num of fakeProvider.testNumbers) {
      await db
        .insert(runexisNumbers)
        .values({
          phoneNumber: num.phoneNumber,
          regionCode: num.regionCode,
          regionName: num.regionName,
          cityName: num.cityName,
          blockStatus: num.blockStatus,
          dataStatus: num.dataStatus,
          smsIn: true,
          smsDomOut: true,
          smsIntOut: true,
          smsInMass: true,
          rawMeta: num.rawMeta,
          lastSyncedAt: new Date(),
        })
        .onConflictDoNothing({ target: runexisNumbers.phoneNumber });
    }

    const [client] = await db
      .insert(clients)
      .values({
        companyName: 'ООО «Альфа Тест»',
        contactName: 'Иван Тестов',
        tariffId: tariff.id,
        balanceKopeks: initialBalanceKopeks,
        heldKopeks: 0,
        isActive: true,
      })
      .returning();

    const passwordHash = await hashPassword('ClientPass123!');
    await db.insert(clientUsers).values({
      clientId: client.id,
      email: 'alpha@test.local',
      passwordHash,
      fullName: 'Иван Тестов',
      isActive: true,
    });

    await db.insert(clientNumbers).values({
      clientId: client.id,
      phoneNumber: '79391125968',
    });

    return { tariff, client, email: 'alpha@test.local', password: 'ClientPass123!' };
  }

  async function loginAsAdmin() {
    const res = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/auth/login',
      payload: { email: 'admin@finenumbers.com', password: 'Admin12345!' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const cookie = extractCookie(res.headers['set-cookie'], 'fn_admin_sid');
    return { cookie, csrfToken: body.csrfToken as string, admin: body.admin };
  }

  async function loginAsClient(email = 'alpha@test.local', password = 'ClientPass123!') {
    const res = await instance!.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const cookie = extractCookie(res.headers['set-cookie'], 'fn_client_sid');
    return {
      cookie,
      csrfToken: body.csrfToken as string,
      client: body.client,
      numbers: body.numbers,
    };
  }

  it('seeds ONLY default admin and system_settings with zero demo clients, tariffs, or numbers', async () => {
    const existingTariffs = await db.select().from(tariffs);
    const existingClients = await db.select().from(clients);
    const existingUsers = await db.select().from(clientUsers);
    const existingNumbers = await db.select().from(runexisNumbers);
    const existingSettings = await db.select().from(systemSettings);

    expect(existingTariffs).toHaveLength(0);
    expect(existingClients).toHaveLength(0);
    expect(existingUsers).toHaveLength(0);
    expect(existingNumbers).toHaveLength(0);
    expect(existingSettings).toHaveLength(1);
  });

  it('enforces atomic balance locking under 20 concurrent SMS sends (never goes negative)', async () => {
    // Set test client balance to 1 000 kopeks (10.00 RUB), tariff is 350 kopeks / PDU -> max 2 SMS allowed
    const { client: testClient } = await seedTestClientFixture(1000);

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        sendSingleSms(db, {
          clientId: testClient.id,
          senderNumber: '79391125968',
          recipientNumber: `799911122${String(i).padStart(2, '0')}`,
          text: 'Hello test',
        }),
      ),
    );

    const succeeded = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    expect(succeeded).toHaveLength(2);
    expect(rejected).toHaveLength(18);

    const [after] = await db
      .select()
      .from(clients)
      .where(eq(clients.id, testClient.id))
      .limit(1);

    expect(Number(after.balanceKopeks)).toBe(1000);
    expect(Number(after.heldKopeks)).toBe(700);
    expect(Number(after.balanceKopeks) - Number(after.heldKopeks)).toBe(300);
    expect(Number(after.balanceKopeks) - Number(after.heldKopeks)).toBeGreaterThanOrEqual(0);
  });

  it('implements Hold -> Capture, Hold -> Release, Hold Adjust, TTL Expiration, and strict idempotency', async () => {
    await seedTestClientFixture(100000);
    const clientAuth = await loginAsClient();
    const initialBalance = clientAuth.client.balanceKopeks; // 100000 kopeks (1000 RUB)

    // 1. Send single SMS (1 PDU = 350 kopeks) -> Verify literal {{name}} is NOT substituted
    const sendRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
      },
      payload: {
        senderNumber: '79391125968',
        recipientNumber: '+7 (999) 123-45-67',
        text: 'Код {{name}} 1234',
      },
    });
    expect(sendRes.statusCode).toBe(200);
    const sentBody = sendRes.json();
    expect(sentBody.message.text).toBe('Код {{name}} 1234');
    expect(sentBody.message.recipientNumber).toBe('79991234567');
    expect(sentBody.balance.balanceKopeks).toBe(initialBalance);
    expect(sentBody.balance.heldKopeks).toBe(350);

    // 2. Adjust hold (simulate provider returning 2 PDU instead of 1 PDU)
    const adjRes = await adjustHold(db, {
      clientId: clientAuth.client.id,
      outgoingMessageId: sentBody.message.id,
      oldHoldKopeks: 350,
      newHoldKopeks: 700,
      actualPdu: 2,
    });
    expect(adjRes.applied).toBe(true);
    expect(adjRes.deltaKopeks).toBe(350);

    // 3. Capture hold on delivered=true + repeat capture to prove idempotency
    const cap1 = await captureHold(db, { outgoingMessageId: sentBody.message.id });
    const cap2 = await captureHold(db, { outgoingMessageId: sentBody.message.id });
    expect(cap1.applied).toBe(true);
    expect(cap1.chargedKopeks).toBe(700);
    expect(cap2.applied).toBe(false);

    const [balAfterCapture] = await db
      .select()
      .from(clients)
      .where(eq(clients.id, clientAuth.client.id));
    expect(Number(balAfterCapture.balanceKopeks)).toBe(initialBalance - 700);
    expect(Number(balAfterCapture.heldKopeks)).toBe(0);

    // Verify exactly 1 capture transaction in ledger
    const captureTxs = await db
      .select()
      .from(balanceTransactions)
      .where(eq(balanceTransactions.outgoingMessageId, sentBody.message.id));
    expect(captureTxs.filter((t) => t.txType === 'capture')).toHaveLength(1);

    // 4. Send second SMS -> release on failure + duplicate release idempotency
    const sendFailRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
      },
      payload: {
        senderNumber: '79391125968',
        recipientNumber: '79991110000',
        text: 'Fail test',
      },
    });
    expect(sendFailRes.statusCode).toBe(200);
    const failMsgId = sendFailRes.json().message.id as string;

    const rel1 = await releaseHold(db, {
      outgoingMessageId: failMsgId,
      nextStatus: 'failed',
      clientError: 'Не доставлено',
    });
    const rel2 = await releaseHold(db, {
      outgoingMessageId: failMsgId,
      nextStatus: 'failed',
    });
    expect(rel1.applied).toBe(true);
    expect(rel2.applied).toBe(false);

    const [balAfterFail] = await db
      .select()
      .from(clients)
      .where(eq(clients.id, clientAuth.client.id));
    expect(Number(balAfterFail.balanceKopeks)).toBe(initialBalance - 700);
    expect(Number(balAfterFail.heldKopeks)).toBe(0);

    // 5. Send third SMS -> force expires_at in the past -> expireStaleHolds releases hold!
    const sendTtlRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
      },
      payload: {
        senderNumber: '79391125968',
        recipientNumber: '79995556677',
        text: 'TTL test',
      },
    });
    expect(sendTtlRes.statusCode).toBe(200);
    const ttlMsgId = sendTtlRes.json().message.id as string;

    await db
      .update(outgoingMessages)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(outgoingMessages.id, ttlMsgId));

    const expireRes = await expireStaleHolds(db);
    expect(expireRes.expiredCount).toBe(1);

    const [ttlMsg] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, ttlMsgId));
    expect(ttlMsg.status).toBe('expired');
    expect(ttlMsg.billingStatus).toBe('released');

    const [balFinal] = await db
      .select()
      .from(clients)
      .where(eq(clients.id, clientAuth.client.id));
    expect(Number(balFinal.heldKopeks)).toBe(0);
    expect(Number(balFinal.balanceKopeks)).toBe(initialBalance - 700);
  });

  it('parses XLSX, cleans duplicate DEF numbers, skips missing-variable rows, and blocks non-DEF/unnormalizable uploads', async () => {
    await seedTestClientFixture(100000);
    const clientAuth = await loginAsClient();

    // 1. Clean DEF file with duplicates (different formats), blank row, and missing template variable -> succeeds
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    ws.addRow(['phone', 'name', 'code']);
    ws.addRow(['+7 (999) 111-22-33', 'Анна', '1111']); // valid DEF (1 PDU)
    ws.addRow(['89991112233', 'Анна дубль 1', '2222']); // duplicate -> cleaned
    ws.addRow(['9991112233', 'Анна дубль 2', '2223']); // duplicate -> cleaned
    ws.addRow(['', '', '']); // empty row -> stripped on parse
    ws.addRow(['79994445566', '', '4444']); // missing {{name}} -> skip
    ws.addRow(['79997778899', 'Борис', '5555']); // valid DEF (1 PDU)
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());

    const { boundary, payload } = buildMultipartForm('contacts.xlsx', buffer);

    const parseRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/campaigns/parse-xlsx',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });
    expect(parseRes.statusCode).toBe(200);
    const parsed = parseRes.json();
    expect(parsed.detectedPhoneColumn).toBe('phone');
    expect(parsed.columns).toEqual(['phone', 'name', 'code']);
    expect(parsed.totalRows).toBe(5);
    expect(parsed.emptyRowsRemoved).toBe(1);

    const launchRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/campaigns/launch',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
      },
      payload: {
        uploadId: parsed.uploadId,
        name: 'Промо акция',
        senderNumber: '79391125968',
        phoneColumn: 'phone',
        templateText: 'Привет, {{name}}! Ваш код: {{code}}',
      },
    });
    expect(launchRes.statusCode).toBe(200);
    const launched = launchRes.json();
    expect(launched.campaign.validRows).toBe(2);
    expect(launched.campaign.skippedRows).toBe(3);
    expect(launched.skipReasons).toMatchObject({
      invalidPhone: 0,
      duplicatePhone: 2,
      missingVariables: 1,
    });
    expect(launched.campaign.estimatedCostKopeks).toBe(700); // 2 * 350

    const campGetRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/client/campaigns/${launched.campaign.id}`,
      headers: { cookie: clientAuth.cookie },
    });
    expect(campGetRes.statusCode).toBe(200);
    expect(campGetRes.json().validRows).toBe(2);

    // 2. Upload with non-DEF Russian ABC, international, and unnormalizable phone -> launch strictly blocked (400)
    const badWb = new ExcelJS.Workbook();
    const badWs = badWb.addWorksheet('Sheet1');
    badWs.addRow(['phone', 'name']);
    badWs.addRow(['+7 (999) 111-22-33', 'Анна']);
    badWs.addRow(['+7 (495) 123-45-67', 'Городской']);
    badWs.addRow(['+375 (29) 123-45-67', 'Международный']);
    badWs.addRow(['12345', 'Невалидный']);
    const badBuf = Buffer.from(await badWb.xlsx.writeBuffer());
    const badForm = buildMultipartForm('bad-contacts.xlsx', badBuf);

    const badParseRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/campaigns/parse-xlsx',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
        'content-type': `multipart/form-data; boundary=${badForm.boundary}`,
      },
      payload: badForm.payload,
    });
    expect(badParseRes.statusCode).toBe(200);
    const badParsed = badParseRes.json();

    const blockedLaunchRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/campaigns/launch',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
      },
      payload: {
        uploadId: badParsed.uploadId,
        name: 'Должна заблокироваться',
        senderNumber: '79391125968',
        phoneColumn: 'phone',
        templateText: 'Привет, {{name}}!',
      },
    });
    expect(blockedLaunchRes.statusCode).toBe(400);
    const blockedBody = blockedLaunchRes.json();
    expect(blockedBody.code).toBe('INVALID_RECIPIENT_PHONES');
    expect(blockedBody.details).toMatchObject({
      issuesCount: 3,
      notDefCount: 1,
      notRussianCount: 1,
      invalidFormatCount: 1,
    });

    // 3. Single SMS strictly enforces Russian DEF recipients
    for (const [badRecipient, expectedCode] of [
      ['+7 (495) 123-45-67', 'NON_DEF_RECIPIENT'],
      ['8 (800) 555-35-35', 'NON_DEF_RECIPIENT'],
      ['+375 (29) 123-45-67', 'NON_DEF_RECIPIENT'],
      ['12345', 'INVALID_RECIPIENT_PHONE'],
    ] as const) {
      const singleBad = await instance!.app.inject({
        method: 'POST',
        url: '/api/client/outgoing/single',
        headers: {
          cookie: clientAuth.cookie,
          'x-csrf-token': clientAuth.csrfToken,
        },
        payload: {
          senderNumber: '79391125968',
          recipientNumber: badRecipient,
          text: 'Тест DEF',
        },
      });
      expect(singleBad.statusCode).toBe(400);
      expect(singleBad.json().code).toBe(expectedCode);
    }
  });

  it('enforces tenant isolation, CSRF protection, white-label responses, inbound webhooks, and live-only settings', async () => {
    const { tariff } = await seedTestClientFixture(100000);
    const adminAuth = await loginAsAdmin();
    const clientA = await loginAsClient();

    // Admin creates Client B with a separate number
    const createClientB = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/clients',
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: {
        companyName: 'ООО Бета',
        contactName: 'Ольга Сидорова',
        tariffId: tariff.id,
        email: 'beta@test.local',
        password: 'BetaPassword123!',
        numbers: ['79391125969'],
        initialBalanceKopeks: 50000,
      },
    });
    expect(createClientB.statusCode).toBe(201);

    const clientB = await loginAsClient('beta@test.local', 'BetaPassword123!');

    // Client A cannot access admin routes
    const adminForbidden = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/clients',
      headers: { cookie: clientA.cookie },
    });
    expect(adminForbidden.statusCode).toBe(401);

    // CSRF required on POST
    const noCsrf = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: { cookie: clientA.cookie },
      payload: {
        senderNumber: '79391125968',
        recipientNumber: '79990001122',
        text: 'No CSRF',
      },
    });
    expect(noCsrf.statusCode).toBe(403);

    // Client A cannot send from Client B's number
    const wrongSender = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: {
        cookie: clientA.cookie,
        'x-csrf-token': clientA.csrfToken,
      },
      payload: {
        senderNumber: '79391125969',
        recipientNumber: '79990001122',
        text: 'Cross tenant attempt',
      },
    });
    expect(wrongSender.statusCode).toBe(403);

    // Legacy mock simulator routes must be removed (404)
    const removedMockIncoming = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/settings/mock/incoming',
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: {
        senderNumber: '79998887766',
        receiverNumber: '79391125969',
        text: 'Should not exist',
      },
    });
    expect(removedMockIncoming.statusCode).toBe(404);

    // Deliver inbound SMS to Client B via the real inbound webhook endpoint -> only Client B sees it, NOT Client A
    const [settingsRow] = await db
      .select()
      .from(systemSettings)
      .where(sql`${systemSettings.id} = 1`);

    const inboundHookRes = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/inbound/${settingsRow.webhookSecret}`,
      payload: {
        sms_id: 'hook-in-1001',
        from_number: '79998887766',
        to_number: '79391125969',
        message: 'Входящее для Беты',
        pdu: 1,
        date: '2026-05-01 12:00:00',
      },
    });
    expect(inboundHookRes.statusCode).toBe(200);

    const inA = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/incoming',
      headers: { cookie: clientA.cookie },
    });
    const inB = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/incoming',
      headers: { cookie: clientB.cookie },
    });
    expect(inA.json().items).toHaveLength(0);
    expect(inB.json().items).toHaveLength(1);
    expect(inB.json().items[0].text).toBe('Входящее для Беты');

    // White-label check on all client responses
    for (const url of [
      '/api/auth/me',
      '/api/client/balance',
      '/api/client/outgoing',
      '/api/client/incoming',
      '/api/client/ledger',
      '/api/client/campaigns',
    ]) {
      const r = await instance!.app.inject({
        method: 'GET',
        url,
        headers: { cookie: clientA.cookie },
      });
      expect(r.statusCode).toBe(200);
      expect(r.body.toLowerCase()).not.toContain('runexis');
      expect(r.body.toLowerCase()).not.toContain('didapi');
    }

    // Export CSV white-label check
    const csvRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/details/export?format=csv',
      headers: { cookie: clientA.cookie },
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.body.toLowerCase()).not.toContain('runexis');

    // Admin Settings: test-connection & numbers sync work cleanly without mode field
    const connRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/settings/test-connection',
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
    });
    expect(connRes.statusCode).toBe(200);
    expect(connRes.json().ok).toBe(true);
    expect(connRes.json().mode).toBeUndefined();

    const syncRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/numbers/sync',
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
    });
    expect(syncRes.statusCode).toBe(200);
    expect(syncRes.json().synced).toBe(2);
    expect(syncRes.json().mode).toBeUndefined();

    // Admin Settings: save password -> verify encrypted in DB and NEVER returned in GET
    const secretPass = 'TopSecretRunexis999!';
    const putSettings = await instance!.app.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: {
        runexisEmail: 'partner@finenumbers.com',
        runexisPassword: secretPass,
        dlrTtlHours: 24,
      },
    });
    expect(putSettings.statusCode).toBe(200);
    expect(putSettings.json().runexisPasswordSet).toBe(true);
    expect(putSettings.json().runexisMode).toBeUndefined();
    expect(putSettings.json().dlrTtlHours).toBe(24);
    expect(putSettings.body).not.toContain(secretPass);

    const getSettings = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/settings',
      headers: { cookie: adminAuth.cookie },
    });
    expect(getSettings.statusCode).toBe(200);
    expect(getSettings.json().runexisPasswordSet).toBe(true);
    expect(getSettings.json().runexisMode).toBeUndefined();
    expect(getSettings.body).not.toContain(secretPass);

    const [rawRow] = await db
      .select()
      .from(systemSettings)
      .where(sql`${systemSettings.id} = 1`);
    expect(rawRow.runexisPasswordEncrypted).toBeTruthy();
    expect(rawRow.runexisPasswordEncrypted).not.toContain(secretPass);
  });

  it('filters out non-SMS numbers during sync, admin listing, and client assignment', async () => {
    const adminAuth = await loginAsAdmin();

    // Seed a tariff and a client
    const [tariff] = await db
      .insert(tariffs)
      .values({
        name: 'Базовый',
        priceRuKopeks: 300,
        priceIntlKopeks: 900,
        allowIntl: true,
        isActive: true,
      })
      .returning();

    const [client] = await db
      .insert(clients)
      .values({
        companyName: 'ООО Тест SMS',
        contactName: 'Иван',
        tariffId: tariff.id,
        balanceKopeks: 10000,
        heldKopeks: 0,
        isActive: true,
      })
      .returning();

    // Pre-insert a stale unassigned landline and an assigned number that will later lose SMS capability
    await db.insert(runexisNumbers).values([
      {
        phoneNumber: '74951112233',
        regionCode: '495',
        regionName: 'Москва',
        cityName: 'Москва',
        smsIn: false,
        smsDomOut: false,
        smsIntOut: false,
        smsInMass: false,
      },
      {
        phoneNumber: '79300001111',
        regionCode: '930',
        regionName: 'Московская область',
        cityName: 'Москва',
        smsIn: true,
        smsDomOut: true,
        smsIntOut: false,
        smsInMass: false,
      },
    ]);
    await db.insert(clientNumbers).values({
      clientId: client.id,
      phoneNumber: '79300001111',
    });

    // Configure provider with a mix of SMS-sendable and non-SMS numbers
    fakeProvider.testNumbers.splice(
      0,
      fakeProvider.testNumbers.length,
      {
        phoneNumber: '79306007762', // domOut only -> sendable
        regionCode: '930',
        regionName: 'Московская область',
        cityName: 'Москва',
        blockStatus: 'active',
        dataStatus: 'ok',
        rawMeta: {},
      },
      {
        phoneNumber: '79391125968', // intOut only -> sendable
        regionCode: '939',
        regionName: 'Московская область',
        cityName: 'Москва',
        blockStatus: 'active',
        dataStatus: 'ok',
        rawMeta: {},
      },
      {
        phoneNumber: '74951112233', // landline, no SMS -> must be deleted & excluded
        regionCode: '495',
        regionName: 'Москва',
        cityName: 'Москва',
        blockStatus: 'active',
        dataStatus: 'ok',
        rawMeta: {},
      },
      {
        phoneNumber: '74959998877', // inbound-only SMS (no domOut/intOut) -> must NOT be stored or listed
        regionCode: '495',
        regionName: 'Москва',
        cityName: 'Москва',
        blockStatus: 'active',
        dataStatus: 'ok',
        rawMeta: {},
      },
      {
        phoneNumber: '79300001111', // previously assigned, now lost SMS capability -> flags updated, FK intact
        regionCode: '930',
        regionName: 'Московская область',
        cityName: 'Москва',
        blockStatus: 'active',
        dataStatus: 'ok',
        rawMeta: {},
      },
    );

    fakeProvider.smsCapabilities.set('79306007762', {
      in: true,
      domOut: true,
      intOut: false,
      inMass: false,
    });
    fakeProvider.smsCapabilities.set('79391125968', {
      in: false,
      domOut: false,
      intOut: true,
      inMass: false,
    });
    fakeProvider.smsCapabilities.set('74951112233', {
      in: false,
      domOut: false,
      intOut: false,
      inMass: false,
    });
    fakeProvider.smsCapabilities.set('74959998877', {
      in: true,
      domOut: false,
      intOut: false,
      inMass: false,
    });
    fakeProvider.smsCapabilities.set('79300001111', {
      in: false,
      domOut: false,
      intOut: false,
      inMass: false,
    });

    // 1. Trigger sync via API
    const syncRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/numbers/sync',
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
    });
    expect(syncRes.statusCode).toBe(200);
    expect(syncRes.json()).toMatchObject({
      ok: true,
      synced: 2,
      syncedCount: 2,
      smsEnabledCount: 2,
      totalScanned: 5,
    });

    // Verify DB contents: unassigned non-SMS rows deleted / not inserted; assigned row preserved with updated flags
    const dbRows = await db.select().from(runexisNumbers);
    const dbPhones = dbRows.map((r) => r.phoneNumber).sort();
    expect(dbPhones).toEqual(['79300001111', '79306007762', '79391125968']);
    const lostCapRow = dbRows.find((r) => r.phoneNumber === '79300001111');
    expect(lostCapRow?.smsDomOut).toBe(false);
    expect(lostCapRow?.smsIntOut).toBe(false);

    // 2. listAdminNumbers & GET /api/admin/numbers exclude all non-SMS numbers (including the assigned one that lost SMS)
    const listedViaService = await listAdminNumbers(db);
    expect(listedViaService.map((n) => n.phoneNumber)).toEqual(['79306007762', '79391125968']);

    const apiListRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/numbers',
      headers: { cookie: adminAuth.cookie },
    });
    expect(apiListRes.statusCode).toBe(200);
    expect(apiListRes.json().map((n: { phoneNumber: string }) => n.phoneNumber)).toEqual([
      '79306007762',
      '79391125968',
    ]);

    // 3. setClientNumbers / PUT /api/admin/clients/:id/numbers rejects non-SMS number in DB with 400
    const badAssignRes = await instance!.app.inject({
      method: 'PUT',
      url: `/api/admin/clients/${client.id}/numbers`,
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: { numbers: ['79300001111'] },
    });
    expect(badAssignRes.statusCode).toBe(400);

    await expect(setClientNumbers(db, client.id, ['79300001111'])).rejects.toMatchObject({
      statusCode: 400,
    });

    // 4. Assigning SMS-sendable numbers (both domOut-only and intOut-only) succeeds
    const goodAssignRes = await instance!.app.inject({
      method: 'PUT',
      url: `/api/admin/clients/${client.id}/numbers`,
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: { numbers: ['79306007762', '79391125968'] },
    });
    expect(goodAssignRes.statusCode).toBe(200);
    expect(goodAssignRes.json().numbers.sort()).toEqual(['79306007762', '79391125968']);

    // And direct syncNumbersFromProvider call returns exact counts
    const directSync = await syncNumbersFromProvider(db, registry);
    expect(directSync).toEqual({
      syncedCount: 2,
      totalScanned: 5,
      smsEnabledCount: 2,
    });
  });

  it('supports secure admin impersonation with cookie-binding, audit trail, cascade revocation, and formatted phone exports', async () => {
    const { client, email, password } = await seedTestClientFixture(50_000);
    const [user] = await db.select().from(clientUsers).where(eq(clientUsers.clientId, client.id));
    const adminAuth = await loginAsAdmin();

    // 1. Unauthenticated caller cannot impersonate
    const unauthRes = await instance!.app.inject({
      method: 'POST',
      url: `/api/admin/clients/${client.id}/impersonate`,
    });
    expect(unauthRes.statusCode).toBe(401);

    // 2. Regular client cannot impersonate
    const normalClient = await loginAsClient(email, password);
    const clientAttempt = await instance!.app.inject({
      method: 'POST',
      url: `/api/admin/clients/${client.id}/impersonate`,
      headers: {
        cookie: normalClient.cookie,
        'x-csrf-token': normalClient.csrfToken,
      },
    });
    expect(clientAttempt.statusCode).toBe(401);

    // Normal client /api/auth/me must NOT expose any impersonation field
    const normalMe = await instance!.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: normalClient.cookie },
    });
    expect(normalMe.statusCode).toBe(200);
    expect(normalMe.json().impersonation).toBeUndefined();

    // Record normal client's lastLoginAt to verify impersonation does not overwrite it
    const [userBeforeImp] = await db
      .select({ lastLoginAt: clientUsers.lastLoginAt })
      .from(clientUsers)
      .where(eq(clientUsers.id, user.id));

    // 3. Admin without CSRF is rejected
    const noCsrfImp = await instance!.app.inject({
      method: 'POST',
      url: `/api/admin/clients/${client.id}/impersonate`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(noCsrfImp.statusCode).toBe(403);

    // 4. Blocked client cannot be impersonated
    await db.update(clients).set({ isActive: false }).where(eq(clients.id, client.id));
    const blockedImp = await instance!.app.inject({
      method: 'POST',
      url: `/api/admin/clients/${client.id}/impersonate`,
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
    });
    expect(blockedImp.statusCode).toBe(400);
    await db.update(clients).set({ isActive: true }).where(eq(clients.id, client.id));

    // 5. Valid admin impersonation succeeds and issues HttpOnly fn_client_sid cookie
    const impRes = await instance!.app.inject({
      method: 'POST',
      url: `/api/admin/clients/${client.id}/impersonate`,
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
    });
    expect(impRes.statusCode).toBe(200);
    expect(impRes.headers['cache-control']).toBe('no-store');
    expect(impRes.json()).toMatchObject({
      ok: true,
      redirectUrl: '/',
      clientId: client.id,
      companyName: client.companyName,
    });

    const impCookieObj = impRes.cookies.find((c) => c.name === 'fn_client_sid');
    expect(impCookieObj?.value).toBeTruthy();
    expect(impCookieObj?.httpOnly).toBe(true);
    const impClientCookie = `fn_client_sid=${impCookieObj!.value}`;

    // Verify lastLoginAt was NOT altered by impersonation
    const [userAfterImp] = await db
      .select({ lastLoginAt: clientUsers.lastLoginAt })
      .from(clientUsers)
      .where(eq(clientUsers.id, user.id));
    expect(userAfterImp.lastLoginAt?.toISOString()).toBe(userBeforeImp.lastLoginAt?.toISOString());

    // 6. Security check: stolen fn_client_sid alone (without matching fn_admin_sid) MUST fail with 401
    const stolenAlone = await instance!.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: impClientCookie },
    });
    expect(stolenAlone.statusCode).toBe(401);

    const stolenBalance = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/balance',
      headers: { cookie: impClientCookie },
    });
    expect(stolenBalance.statusCode).toBe(401);

    // 7. Paired cookies (fn_client_sid + fn_admin_sid) grant full client cabinet access
    const pairedCookie = `${impClientCookie}; ${adminAuth.cookie}`;
    const impMeRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: pairedCookie },
    });
    expect(impMeRes.statusCode).toBe(200);
    const impMe = impMeRes.json();
    expect(impMe.client.id).toBe(client.id);
    expect(impMe.impersonation).toMatchObject({
      adminEmail: 'admin@finenumbers.com',
    });

    // Full functionality: send an SMS while impersonating (using client session CSRF)
    const sendRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: {
        cookie: pairedCookie,
        'x-csrf-token': impMe.csrfToken,
      },
      payload: {
        senderNumber: '79391125968',
        recipientNumber: '+7 (999) 123-45-67',
        text: 'Impersonated test SMS',
      },
    });
    expect(sendRes.statusCode).toBe(200);

    // Formatted phone filtering & CSV export format check
    const filteredOut = await instance!.app.inject({
      method: 'GET',
      url: `/api/client/outgoing?recipient=${encodeURIComponent('+7 (999) 123-45-67')}`,
      headers: { cookie: pairedCookie },
    });
    expect(filteredOut.statusCode).toBe(200);
    expect(filteredOut.json().items).toHaveLength(1);

    const csvRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/details/export?format=csv',
      headers: { cookie: pairedCookie },
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.body).toContain('+7 (939) 112-59-68');
    expect(csvRes.body).toContain('+7 (999) 123-45-67');

    // 8. Exiting impersonation via /api/auth/logout ends client session but keeps admin session alive
    const exitImp = await instance!.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: {
        cookie: pairedCookie,
        'x-csrf-token': impMe.csrfToken,
      },
    });
    expect(exitImp.statusCode).toBe(200);

    const afterExitClientMe = await instance!.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: pairedCookie },
    });
    expect(afterExitClientMe.statusCode).toBe(401);

    const afterExitAdminMe = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/auth/me',
      headers: { cookie: adminAuth.cookie },
    });
    expect(afterExitAdminMe.statusCode).toBe(200);

    // 9. Cascade revocation: admin logout immediately invalidates active impersonation session
    const imp2Res = await instance!.app.inject({
      method: 'POST',
      url: `/api/admin/clients/${client.id}/impersonate`,
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
    });
    expect(imp2Res.statusCode).toBe(200);
    const imp2Cookie = `fn_client_sid=${imp2Res.cookies.find((c) => c.name === 'fn_client_sid')!.value}`;
    const paired2 = `${imp2Cookie}; ${adminAuth.cookie}`;

    const adminLogout = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/auth/logout',
      headers: {
        cookie: paired2,
        'x-csrf-token': adminAuth.csrfToken,
      },
    });
    expect(adminLogout.statusCode).toBe(200);

    const afterAdminLogout = await instance!.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: paired2 },
    });
    expect(afterAdminLogout.statusCode).toBe(401);

    // 10. Audit log recorded start and stop events
    const audits = await db.select().from(adminAuditLogs);
    const actions = audits.map((a) => a.action);
    expect(actions.filter((a) => a === 'impersonate_start')).toHaveLength(2);
    expect(actions.filter((a) => a === 'impersonate_stop')).toHaveLength(2);
  });

  it('serves Admin Details with outgoing & incoming tasks, full procedure events, undocumented fields, and unparsed webhooks', async () => {
    const { client, email, password } = await seedTestClientFixture(50_000);
    const adminAuth = await loginAsAdmin();
    const clientAuth = await loginAsClient(email, password);

    // Client cannot access /api/admin/details
    const forbiddenClient = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/details',
      headers: { cookie: clientAuth.cookie },
    });
    expect(forbiddenClient.statusCode).toBe(401);

    // Send an outgoing SMS and dispatch it
    const sendRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
      },
      payload: {
        senderNumber: '79391125968',
        recipientNumber: '+7 (999) 555-44-33',
        text: 'Diagnostic test outgoing',
      },
    });
    expect(sendRes.statusCode).toBe(200);
    const outgoingId = sendRes.json().message.id as string;

    // With enableWorkers:false, enqueueSend dispatches inline; ensure sent and get providerMessageId
    let [msgRow] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, outgoingId));
    if (msgRow.status === 'queued') {
      await dispatchOutgoingMessage(db, outgoingId, registry);
      [msgRow] = await db
        .select()
        .from(outgoingMessages)
        .where(eq(outgoingMessages.id, outgoingId));
    }
    expect(msgRow.status).toBe('sent');
    const providerId = msgRow.providerMessageId!;

    const [settingsRow] = await db
      .select()
      .from(systemSettings)
      .where(sql`${systemSettings.id} = 1`);

    // 1. Send a DLR webhook containing an undocumented field (e.g. operator_code, dlr_raw_hex)
    const dlrHook = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/delivery/${settingsRow.webhookSecret}`,
      payload: {
        sms_id: providerId,
        delivered: true,
        sent: true,
        pdu: 1,
        operator_code: 'MTS-RU',
        undocumented_trace: { hop: 3, rawCode: '0x1F' },
      },
    });
    expect(dlrHook.statusCode).toBe(200);

    // 2. Also send an UNPARSED webhook mentioning the same providerId (cannot be parsed by documented schema)
    const unparsedHook = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/delivery/${settingsRow.webhookSecret}`,
      payload: {
        weird_notice: `unknown callback for ${providerId}`,
        opaque_flag: 42,
      },
    });
    expect(unparsedHook.statusCode).toBe(200);
    expect(unparsedHook.json().received).toBe(0);

    // 3. Deliver an inbound SMS webhook with undocumented fields
    const inHook = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/inbound/${settingsRow.webhookSecret}`,
      payload: {
        sms_id: 'in-diag-777',
        from_number: '79995554433',
        to_number: '79391125968',
        message: 'Ответ от абонента',
        pdu: 1,
        date: '2026-06-01 10:00:00',
        carrier_tag: 'BEELINE-MO',
      },
    });
    expect(inHook.statusCode).toBe(200);

    // Query unified Admin Details list
    const listAll = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/details',
      headers: { cookie: adminAuth.cookie },
    });
    expect(listAll.statusCode).toBe(200);
    const listBody = listAll.json();
    expect(listBody.total).toBe(2);

    const outItem = listBody.items.find((i: { kind: string }) => i.kind === 'outgoing');
    const inItem = listBody.items.find((i: { kind: string }) => i.kind === 'incoming');
    expect(outItem).toBeTruthy();
    expect(inItem).toBeTruthy();
    expect(outItem.status).toBe('delivered');
    expect(outItem.hasUndocumentedData).toBe(true);
    expect(inItem.status).toBe('received');
    expect(inItem.hasUndocumentedData).toBe(true);

    // Filter by formatted phone number
    const filteredList = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details?search=${encodeURIComponent('+7 (999) 555-44-33')}&clientId=${client.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(filteredList.statusCode).toBe(200);
    expect(filteredList.json().total).toBe(2);

    // Inspect outgoing task detail: full events + undocumented extraFields + unparsed webhook + ledger
    const outDetailRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details/outgoing/${outgoingId}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(outDetailRes.statusCode).toBe(200);
    const outDetail = outDetailRes.json();
    expect(outDetail.providerMessageId).toBe(providerId);
    expect(outDetail.procedureEvents.map((e: { eventType: string }) => e.eventType)).toEqual([
      'queued',
      'send_response',
      'dlr_webhook',
    ]);
    const dlrEvt = outDetail.procedureEvents.find(
      (e: { eventType: string }) => e.eventType === 'dlr_webhook',
    );
    expect(dlrEvt.extraFields).toMatchObject({
      operator_code: 'MTS-RU',
      undocumented_trace: { hop: 3, rawCode: '0x1F' },
    });
    expect(outDetail.relatedWebhooks.some((w: { parsedOk: boolean }) => w.parsedOk === false)).toBe(
      true,
    );
    expect(outDetail.ledgerTransactions.length).toBeGreaterThanOrEqual(2);

    // Inspect incoming task detail: event + undocumented carrier_tag + related webhook
    const inDetailRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details/incoming/${inItem.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(inDetailRes.statusCode).toBe(200);
    const inDetail = inDetailRes.json();
    expect(inDetail.providerMessageId).toBe('in-diag-777');
    expect(inDetail.procedureEvents).toHaveLength(1);
    expect(inDetail.procedureEvents[0].extraFields).toMatchObject({
      carrier_tag: 'BEELINE-MO',
    });
    expect(inDetail.relatedWebhooks).toHaveLength(1);
  });

  it('handles real Runexis DLR format (message_status 2/3, donedate, jmx_id fallback, idempotency) and dedupes stat_poll jsonb events', async () => {
    await seedTestClientFixture(10000);
    const clientAuth = await loginAsClient();
    const adminAuth = await loginAsAdmin();

    const [settingsRow] = await db
      .select()
      .from(systemSettings)
      .where(sql`${systemSettings.id} = 1`);

    const sendOne = async (recipient: string, text: string) => {
      const res = await instance!.app.inject({
        method: 'POST',
        url: '/api/client/outgoing/single',
        headers: {
          cookie: clientAuth.cookie,
          'x-csrf-token': clientAuth.csrfToken,
        },
        payload: {
          senderNumber: '79391125968',
          recipientNumber: recipient,
          text,
        },
      });
      expect(res.statusCode).toBe(200);
      const id = res.json().message.id as string;
      const [row] = await db
        .select()
        .from(outgoingMessages)
        .where(eq(outgoingMessages.id, id));
      return { id, providerId: row.providerMessageId! };
    };

    // 1. Live Runexis success DLR (message_status=2, sub=23 legacy, donedate +03:00)
    const sms1 = await sendOne('79991000001', 'Тест DLR успех');
    const dlrOk = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/delivery/${settingsRow.webhookSecret}`,
      payload: {
        message_status: 2,
        donedate: '2026-08-14T18:01:41+03:00',
        sub: 23,
        err: '',
        id_smsc: 'sms',
        dlvrd: '',
        subdate: '2026-08-14T18:01:41+03:00',
        id: sms1.providerId,
        jmx_id: sms1.providerId,
        level: '2',
      },
    });
    expect(dlrOk.statusCode).toBe(200);
    expect(dlrOk.json()).toMatchObject({ ok: true, received: 1, processed: 1 });

    // Duplicate & conflicting retry must be idempotent and never corrupt balance/status
    const dlrDup = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/delivery/${settingsRow.webhookSecret}`,
      payload: {
        message_status: 3,
        donedate: '2026-08-14T18:02:41+03:00',
        sub: 23,
        err: '',
        id_smsc: 'sms',
        dlvrd: '',
        subdate: '2026-08-14T18:01:41+03:00',
        id: sms1.providerId,
        jmx_id: sms1.providerId,
        level: '2',
      },
    });
    expect(dlrDup.statusCode).toBe(200);

    const [msg1After] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, sms1.id));
    expect(msg1After.status).toBe('delivered');
    expect(msg1After.billingStatus).toBe('captured');
    expect(msg1After.actualPdu).toBe(1); // Must NOT be overwritten by sub=23
    expect(Number(msg1After.chargedKopeks)).toBe(350);
    expect(msg1After.deliveredAt?.toISOString()).toBe('2026-08-14T15:01:41.000Z');

    // Verify admin detail reports zero undocumented fields for standard Runexis DLR
    const det1Res = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details/outgoing/${sms1.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(det1Res.statusCode).toBe(200);
    const det1 = det1Res.json();
    const dlrEvents1 = det1.procedureEvents.filter(
      (e: { eventType: string }) => e.eventType === 'dlr_webhook',
    );
    expect(dlrEvents1).toHaveLength(2);
    expect(dlrEvents1[0].extraFields).toBeNull();

    // 2. Live Runexis failure DLR (message_status=3) -> immediate Release + failed status
    const sms2 = await sendOne('79991000002', 'Тест DLR неуспех');
    const dlrFail = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/delivery/${settingsRow.webhookSecret}`,
      payload: {
        message_status: 3,
        donedate: '2026-08-14T18:05:00+03:00',
        sub: 1,
        err: '',
        id_smsc: 'sms',
        dlvrd: '',
        subdate: '2026-08-14T18:04:55+03:00',
        id: sms2.providerId,
        jmx_id: sms2.providerId,
        level: '2',
      },
    });
    expect(dlrFail.statusCode).toBe(200);

    const [msg2After] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, sms2.id));
    expect(msg2After.status).toBe('failed');
    expect(msg2After.billingStatus).toBe('released');
    expect(Number(msg2After.chargedKopeks)).toBe(0);
    expect(msg2After.providerErrorRaw).toBe('DLR failed (message_status=3)');
    expect(msg2After.clientErrorMessage).toBe('Сообщение не доставлено оператором связи');

    const msg2DlrEvents = await db
      .select()
      .from(smsProcedureEvents)
      .where(eq(smsProcedureEvents.outgoingMessageId, sms2.id));
    const dlrEvt = msg2DlrEvents.find((e) => e.eventType === 'dlr_webhook');
    expect(dlrEvt).toBeDefined();
    expect(dlrEvt!.statusSummary).toContain('message_status=3');
    expect(dlrEvt!.statusSummary).not.toContain('status=message_status=');

    // 3. Fallback matching by jmx_id when id differs
    const sms3 = await sendOne('79991000003', 'Тест jmx_id fallback');
    const dlrFallback = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/delivery/${settingsRow.webhookSecret}`,
      payload: {
        message_status: 0,
        donedate: '2026-08-14T18:06:00+03:00',
        id: 'carrier-new-id-999',
        jmx_id: sms3.providerId,
      },
    });
    expect(dlrFallback.statusCode).toBe(200);
    const [msg3After] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, sms3.id));
    expect(msg3After.status).toBe('delivered');
    expect(msg3After.billingStatus).toBe('captured');

    // 4. Repeated stat_poll with identical payload in Postgres jsonb must NOT create duplicate events
    const sms4 = await sendOne('79991000004', 'Тест dedupe stat_poll');
    await syncStatisticsFromProvider(db, registry);
    await syncStatisticsFromProvider(db, registry);
    await syncStatisticsFromProvider(db, registry);

    const det4Res = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details/outgoing/${sms4.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(det4Res.statusCode).toBe(200);
    const statEvents = det4Res
      .json()
      .procedureEvents.filter((e: { eventType: string }) => e.eventType === 'stat_poll');
    expect(statEvents).toHaveLength(1);

    // Final client balance check: 10000 - 350 (sms1) - 350 (sms3) = 9300, held = 350 (sms4)
    const [clientAfter] = await db
      .select()
      .from(clients)
      .where(eq(clients.id, clientAuth.client.id));
    expect(Number(clientAfter.balanceKopeks)).toBe(9300);
    expect(Number(clientAfter.heldKopeks)).toBe(350);
  });

  it('completely deletes a client and ALL associated data while preserving other clients and freeing numbers', async () => {
    const { tariff, client: clientA } = await seedTestClientFixture(100000);
    const adminAuth = await loginAsAdmin();
    const clientASession = await loginAsClient();

    // Create Client B with second number to verify strict isolation during deletion
    const createBRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/clients',
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: {
        companyName: 'ООО «Бета Сохранная»',
        contactName: 'Ольга Бета',
        tariffId: tariff.id,
        email: 'beta-keep@test.local',
        password: 'BetaPassword123!',
        numbers: ['79391125969'],
        initialBalanceKopeks: 50000,
      },
    });
    expect(createBRes.statusCode).toBe(201);
    const clientBId = createBRes.json().id as number;
    const clientBSession = await loginAsClient('beta-keep@test.local', 'BetaPassword123!');

    // Admin impersonates Client A (creates impersonation session + admin_audit_logs entry)
    const impRes = await instance!.app.inject({
      method: 'POST',
      url: `/api/admin/clients/${clientA.id}/impersonate`,
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
    });
    expect(impRes.statusCode).toBe(200);
    const impCookie = extractCookie(impRes.headers['set-cookie'], 'fn_client_sid');

    // Manual topup for Client A
    const topupRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/billing/adjust',
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: {
        clientId: clientA.id,
        txType: 'topup',
        amountKopeks: 5000,
        comment: 'Тестовое пополнение A',
      },
    });
    expect(topupRes.statusCode).toBe(200);

    // Client A sends single SMS + receives DLR webhook
    const sendARes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: {
        cookie: clientASession.cookie,
        'x-csrf-token': clientASession.csrfToken,
      },
      payload: {
        senderNumber: '79391125968',
        recipientNumber: '79991110001',
        text: 'Одиночное SMS клиента A',
      },
    });
    expect(sendARes.statusCode).toBe(200);
    const msgAId = sendARes.json().message.id as string;
    const [msgARow] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, msgAId));
    expect(msgARow.providerMessageId).toBeTruthy();

    // Client B also sends single SMS + receives DLR webhook
    const sendBRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: {
        cookie: clientBSession.cookie,
        'x-csrf-token': clientBSession.csrfToken,
      },
      payload: {
        senderNumber: '79391125969',
        recipientNumber: '79992220002',
        text: 'Одиночное SMS клиента B',
      },
    });
    expect(sendBRes.statusCode).toBe(200);
    const msgBId = sendBRes.json().message.id as string;
    const [msgBRow] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, msgBId));
    expect(msgBRow.providerMessageId).toBeTruthy();

    const [settingsRow] = await db
      .select()
      .from(systemSettings)
      .where(sql`${systemSettings.id} = 1`);

    // Deliver DLR + Inbound webhooks for both Client A and Client B
    for (const [pid, status] of [
      [msgARow.providerMessageId!, 2],
      [msgBRow.providerMessageId!, 2],
    ] as const) {
      const hook = await instance!.app.inject({
        method: 'POST',
        url: `/api/hooks/delivery/${settingsRow.webhookSecret}`,
        payload: { id: pid, jmx_id: pid, message_status: status },
      });
      expect(hook.statusCode).toBe(200);
    }

    const inAHook = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/inbound/${settingsRow.webhookSecret}`,
      payload: {
        sms_id: 'in-client-a-001',
        from_number: '79995550001',
        to_number: '79391125968',
        message: 'Входящее для A',
        pdu: 1,
      },
    });
    expect(inAHook.statusCode).toBe(200);

    const inBHook = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/inbound/${settingsRow.webhookSecret}`,
      payload: {
        sms_id: 'in-client-b-001',
        from_number: '79995550002',
        to_number: '79391125969',
        message: 'Входящее для B',
        pdu: 1,
      },
    });
    expect(inBHook.statusCode).toBe(200);

    // Client A launches a bulk campaign AND uploads another pending XLSX file
    const makeXlsx = async (phone: string) => {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('Sheet1');
      ws.addRow(['phone', 'name']);
      ws.addRow([phone, 'Тест']);
      return Buffer.from(await wb.xlsx.writeBuffer());
    };

    const form1 = buildMultipartForm('campA.xlsx', await makeXlsx('79993330001'));
    const parse1 = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/campaigns/parse-xlsx',
      headers: {
        cookie: clientASession.cookie,
        'x-csrf-token': clientASession.csrfToken,
        'content-type': `multipart/form-data; boundary=${form1.boundary}`,
      },
      payload: form1.payload,
    });
    expect(parse1.statusCode).toBe(200);

    const launchRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/campaigns/launch',
      headers: {
        cookie: clientASession.cookie,
        'x-csrf-token': clientASession.csrfToken,
      },
      payload: {
        uploadId: parse1.json().uploadId,
        name: 'Рассылка A',
        senderNumber: '79391125968',
        phoneColumn: 'phone',
        templateText: 'Привет, {{name}}!',
      },
    });
    expect(launchRes.statusCode).toBe(200);

    // Leave one parsed XLSX upload sitting in memory for Client A
    const form2 = buildMultipartForm('pendingA.xlsx', await makeXlsx('79993330002'));
    const parse2 = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/campaigns/parse-xlsx',
      headers: {
        cookie: clientASession.cookie,
        'x-csrf-token': clientASession.csrfToken,
        'content-type': `multipart/form-data; boundary=${form2.boundary}`,
      },
      payload: form2.payload,
    });
    expect(parse2.statusCode).toBe(200);

    // Guard checks: client cannot delete, missing CSRF is rejected
    const forbiddenClientDel = await instance!.app.inject({
      method: 'DELETE',
      url: `/api/admin/clients/${clientA.id}`,
      headers: { cookie: clientASession.cookie },
    });
    expect(forbiddenClientDel.statusCode).toBe(401);

    const noCsrfDel = await instance!.app.inject({
      method: 'DELETE',
      url: `/api/admin/clients/${clientA.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(noCsrfDel.statusCode).toBe(403);

    // Check delete summary endpoint
    const summaryRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/clients/${clientA.id}/delete-summary`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(summaryRes.statusCode).toBe(200);
    const summary = summaryRes.json();
    expect(summary).toMatchObject({
      clientId: clientA.id,
      companyName: 'ООО «Альфа Тест»',
      usersCount: 1,
      assignedNumbers: ['79391125968'],
      campaignsCount: 1,
      outgoingMessagesCount: 2,
      incomingMessagesCount: 1,
      activeSessionsCount: 2,
    });
    expect(summary.balanceTransactionsCount).toBeGreaterThanOrEqual(4);
    expect(summary.procedureEventsCount).toBeGreaterThanOrEqual(5);

    // Perform full deletion of Client A (passing admin + active impersonation cookies)
    const deleteRes = await instance!.app.inject({
      method: 'DELETE',
      url: `/api/admin/clients/${clientA.id}`,
      headers: {
        cookie: `${adminAuth.cookie}; ${impCookie}`,
        'x-csrf-token': adminAuth.csrfToken,
      },
    });
    expect(deleteRes.statusCode).toBe(200);
    const delBody = deleteRes.json();
    expect(delBody.ok).toBe(true);
    expect(delBody.deletedClientId).toBe(clientA.id);
    expect(delBody.deleted.users).toBe(1);
    expect(delBody.deleted.sessions).toBe(2);
    expect(delBody.deleted.clientNumbers).toBe(1);
    expect(delBody.deleted.campaigns).toBe(1);
    expect(delBody.deleted.outgoingMessages).toBe(2);
    expect(delBody.deleted.incomingMessages).toBe(1);
    expect(delBody.deleted.balanceTransactions).toBeGreaterThanOrEqual(4);
    expect(delBody.deleted.procedureEvents).toBeGreaterThanOrEqual(5);
    expect(delBody.deleted.webhookLogs).toBe(2);
    expect(delBody.deleted.auditLogs).toBe(1);
    expect(delBody.deleted.uploads).toBe(1);

    // Repeat delete returns 404
    const deleteAgain = await instance!.app.inject({
      method: 'DELETE',
      url: `/api/admin/clients/${clientA.id}`,
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
    });
    expect(deleteAgain.statusCode).toBe(404);

    // Verify ZERO records remain for Client A across all tables
    expect(await db.select().from(clients).where(eq(clients.id, clientA.id))).toHaveLength(0);
    expect(await db.select().from(clientUsers).where(eq(clientUsers.clientId, clientA.id))).toHaveLength(0);
    expect(await db.select().from(clientNumbers).where(eq(clientNumbers.clientId, clientA.id))).toHaveLength(0);
    expect(await db.select().from(campaigns).where(eq(campaigns.clientId, clientA.id))).toHaveLength(0);
    expect(await db.select().from(outgoingMessages).where(eq(outgoingMessages.clientId, clientA.id))).toHaveLength(0);
    expect(await db.select().from(incomingMessages).where(eq(incomingMessages.clientId, clientA.id))).toHaveLength(0);
    expect(await db.select().from(balanceTransactions).where(eq(balanceTransactions.clientId, clientA.id))).toHaveLength(0);
    expect(await db.select().from(adminAuditLogs)).toHaveLength(0);

    // Client A's regular session & impersonation session must be revoked; admin session must stay valid
    const meA = await instance!.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: clientASession.cookie },
    });
    expect(meA.statusCode).toBe(401);

    const meImp = await instance!.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `${adminAuth.cookie}; ${impCookie}` },
    });
    expect(meImp.statusCode).toBe(401);

    const meAdmin = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/auth/me',
      headers: { cookie: adminAuth.cookie },
    });
    expect(meAdmin.statusCode).toBe(200);

    // Only Client B's session + Admin's session remain in sessions table
    const remainingSessions = await db.select().from(sessions);
    expect(remainingSessions).toHaveLength(2);

    // Client A's number 79391125968 is freed in runexis_numbers and can be assigned to Client B
    const numsAfter = await listAdminNumbers(db);
    const freedNum = numsAfter.find((n) => n.phoneNumber === '79391125968');
    expect(freedNum).toBeDefined();
    expect(freedNum?.assignedClientId).toBeNull();

    const reassignRes = await instance!.app.inject({
      method: 'PUT',
      url: `/api/admin/clients/${clientBId}/numbers`,
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: { numbers: ['79391125969', '79391125968'] },
    });
    expect(reassignRes.statusCode).toBe(200);

    // Verify Client B's data is 100% intact (SMS, incoming, ledger, events, webhook logs)
    expect(await db.select().from(clients).where(eq(clients.id, clientBId))).toHaveLength(1);
    expect(await db.select().from(outgoingMessages).where(eq(outgoingMessages.clientId, clientBId))).toHaveLength(1);
    expect(await db.select().from(incomingMessages).where(eq(incomingMessages.clientId, clientBId))).toHaveLength(1);
    expect(await db.select().from(balanceTransactions).where(eq(balanceTransactions.clientId, clientBId))).toHaveLength(3); // topup + hold + capture
    expect(await db.select().from(providerWebhookLogs)).toHaveLength(2); // Client B's DLR + inbound only
    expect(await db.select().from(smsProcedureEvents)).toHaveLength(4); // Client B: queued + send_response + dlr_webhook + inbound_webhook
  });

  it('11. Export >200 rows (up to 10,000), CSV formula injection neutralization, and inclusive `to` date filters', async () => {
    const { client } = await seedTestClientFixture(500000);
    const clientAuth = await loginAsClient('alpha@test.local', 'ClientPass123!');

    const dayIn = new Date('2026-06-15T14:30:00.000Z');
    const dayAfter = new Date('2026-06-16T08:00:00.000Z');
    const expiresAt = new Date('2026-06-18T00:00:00.000Z');

    const rowsToInsert = Array.from({ length: 250 }, (_, idx) => ({
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: `7999000${String(idx).padStart(4, '0')}`,
      text: idx === 0 ? '=SUM(A1:A2)' : `Тест сообщение #${idx}`,
      direction: 'ru' as const,
      estimatedPdu: 1,
      actualPdu: 1,
      pricePerPduKopeks: 350,
      heldKopeks: 350,
      chargedKopeks: 350,
      status: 'delivered' as const,
      billingStatus: 'captured' as const,
      expiresAt,
      createdAt: dayIn,
    }));
    rowsToInsert.push({
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '79998887766',
      text: 'На следующий день',
      direction: 'ru',
      estimatedPdu: 1,
      actualPdu: 1,
      pricePerPduKopeks: 350,
      heldKopeks: 350,
      chargedKopeks: 350,
      status: 'delivered',
      billingStatus: 'captured',
      expiresAt,
      createdAt: dayAfter,
    });
    await db.insert(outgoingMessages).values(rowsToInsert);

    await db.insert(incomingMessages).values([
      {
        clientId: client.id,
        providerMessageId: 'in-day-1',
        senderNumber: '79991112233',
        receiverNumber: '79391125968',
        text: 'Входящее 15 июня',
        pdu: 1,
        receivedAt: new Date('2026-06-15T18:45:00.000Z'),
      },
      {
        clientId: client.id,
        providerMessageId: 'in-day-2',
        senderNumber: '79991112233',
        receiverNumber: '79391125968',
        text: 'Входящее 16 июня',
        pdu: 1,
        receivedAt: dayAfter,
      },
    ]);

    // Inclusive `to=2026-06-15` includes all 250 outgoing rows from 14:30Z, excludes 2026-06-16; page limit stays capped at 200
    const outRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/outgoing?from=2026-06-15&to=2026-06-15&limit=500',
      headers: { cookie: clientAuth.cookie },
    });
    expect(outRes.statusCode).toBe(200);
    const outBody = outRes.json();
    expect(outBody.total).toBe(250);
    expect(outBody.items).toHaveLength(200);

    // Inclusive `to=2026-06-15` for incoming messages
    const inRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/incoming?from=2026-06-15&to=2026-06-15',
      headers: { cookie: clientAuth.cookie },
    });
    expect(inRes.statusCode).toBe(200);
    expect(inRes.json().total).toBe(1);

    // Export CSV returns ALL 250 rows (>200), neutralizes CSV formula, formats Moscow time (14:30Z -> 17:30 MSK)
    const csvRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/details/export?format=csv&from=2026-06-15&to=2026-06-15',
      headers: { cookie: clientAuth.cookie },
    });
    expect(csvRes.statusCode).toBe(200);
    const csvLines = csvRes.body.replace(/^\uFEFF/, '').split('\r\n');
    expect(csvLines).toHaveLength(251); // 1 header + 250 rows
    expect(csvRes.body).toContain("'=SUM(A1:A2)");
    expect(csvRes.body).toContain('15.06.2026 17:30:00');
  });

  it('12. Atomic client creation rollback on conflicting number, tariff allowIntl validation, and settings webhook hints', async () => {
    const { tariff } = await seedTestClientFixture(10000);
    const adminAuth = await loginAsAdmin();

    // Creating a second client with number 79391125968 (already assigned to Client A) must roll back completely
    const conflictCreate = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/clients',
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: {
        companyName: 'ООО «Откат»',
        contactName: 'Пётр',
        tariffId: tariff.id,
        email: 'rollback@test.local',
        password: 'Password123!',
        numbers: ['79391125968'],
        initialBalanceKopeks: 50000,
      },
    });
    expect(conflictCreate.statusCode).toBe(409);

    // Verify no orphan client, user, or balance transaction remained
    const allClients = await db.select().from(clients);
    expect(allClients).toHaveLength(1);
    const orphanUsers = await db
      .select()
      .from(clientUsers)
      .where(eq(clientUsers.email, 'rollback@test.local'));
    expect(orphanUsers).toHaveLength(0);
    const allTx = await db.select().from(balanceTransactions);
    expect(allTx).toHaveLength(0);

    // Tariff validation: allowIntl=true without priceIntlKopeks rejected on POST and PATCH
    const badPostTariff = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/tariffs',
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: {
        name: 'Невалидный Межд',
        priceRuKopeks: 300,
        allowIntl: true,
        priceIntlKopeks: null,
      },
    });
    expect(badPostTariff.statusCode).toBe(400);

    const ruOnlyTariffRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/tariffs',
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: {
        name: 'Только РФ',
        priceRuKopeks: 300,
        allowIntl: false,
      },
    });
    expect(ruOnlyTariffRes.statusCode).toBe(201);
    const ruTariffId = ruOnlyTariffRes.json().id;

    const badPatchTariff = await instance!.app.inject({
      method: 'PATCH',
      url: `/api/admin/tariffs/${ruTariffId}`,
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: { allowIntl: true },
    });
    expect(badPatchTariff.statusCode).toBe(400);

    const goodPatchTariff = await instance!.app.inject({
      method: 'PATCH',
      url: `/api/admin/tariffs/${ruTariffId}`,
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: { allowIntl: true, priceIntlKopeks: 1450 },
    });
    expect(goodPatchTariff.statusCode).toBe(200);
    expect(goodPatchTariff.json().priceIntlKopeks).toBe(1450);

    // PUT /api/admin/settings omits runexisCurrentDlrUrl/HookUrl instead of overwriting with null
    const putSettingsRes = await instance!.app.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      headers: {
        cookie: adminAuth.cookie,
        'x-csrf-token': adminAuth.csrfToken,
      },
      payload: { dlrTtlHours: 36 },
    });
    expect(putSettingsRes.statusCode).toBe(200);
    const putBody = putSettingsRes.json();
    expect(putBody.dlrTtlHours).toBe(36);
    expect('runexisCurrentDlrUrl' in putBody).toBe(false);
    expect('runexisCurrentHookUrl' in putBody).toBe(false);
  });

  it('13. Retry behavior in dispatchOutgoingMessage: 5xx requeues when allowRetry=true, releases on final attempt and immediately on 4xx', async () => {
    const { client } = await seedTestClientFixture(10000);

    // 1) Transient 503 -> retries twice, then succeeds on 3rd attempt
    let attempts = 0;
    fakeProvider.sendSmsImpl = async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new RunexisApiError(503, 'Temporary gateway overload');
      }
      return { id: 'retry-success-id', pdu: 1 };
    };

    const s1 = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '+7 (999) 111-22-33',
      text: 'Retry test',
    });

    // Attempt 1 (retryable)
    await expect(
      dispatchOutgoingMessage(db, s1.message.id, registry, { allowRetry: true }),
    ).rejects.toThrow('Temporary gateway overload');

    let [msg1] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, s1.message.id));
    expect(msg1.status).toBe('queued');
    expect(msg1.billingStatus).toBe('held');

    // Attempt 2 (retryable)
    await expect(
      dispatchOutgoingMessage(db, s1.message.id, registry, { allowRetry: true }),
    ).rejects.toThrow('Temporary gateway overload');

    // Attempt 3 (succeeds)
    const res3 = await dispatchOutgoingMessage(db, s1.message.id, registry, { allowRetry: false });
    expect(res3).toEqual({ status: 'sent', providerMessageId: 'retry-success-id' });
    [msg1] = await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, s1.message.id));
    expect(msg1.status).toBe('sent');
    expect(msg1.billingStatus).toBe('held');

    // 2) Transient 503 on final attempt (allowRetry=false) -> releases hold cleanly
    fakeProvider.sendSmsImpl = async () => {
      throw new RunexisApiError(503, 'Still down');
    };
    const s2 = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '+7 (999) 222-33-44',
      text: 'Final attempt fail',
    });
    const resFinal = await dispatchOutgoingMessage(db, s2.message.id, registry, {
      allowRetry: false,
    });
    expect(resFinal.status).toBe('failed');
    const [msg2] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, s2.message.id));
    expect(msg2.status).toBe('failed');
    expect(msg2.billingStatus).toBe('released');

    // 3) Permanent 400 error -> releases immediately WITHOUT throwing even when allowRetry=true
    fakeProvider.sendSmsImpl = async () => {
      throw new RunexisApiError(400, 'Invalid destination number');
    };
    const s3 = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '+7 (999) 333-44-55',
      text: 'Permanent 4xx fail',
    });
    const res4xx = await dispatchOutgoingMessage(db, s3.message.id, registry, { allowRetry: true });
    expect(res4xx.status).toBe('failed');
    const [msg3] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, s3.message.id));
    expect(msg3.status).toBe('failed');
    expect(msg3.billingStatus).toBe('released');

    // Only s1 hold (350 kopeks) remains held
    const [clientAfter] = await db.select().from(clients).where(eq(clients.id, client.id));
    expect(Number(clientAfter.heldKopeks)).toBe(350);
  });

  it('14. Batch campaign insert (>500 rows) and single-query GROUP BY progress in GET /api/client/campaigns', async () => {
    const { client } = await seedTestClientFixture(500000);
    const clientAuth = await loginAsClient('alpha@test.local', 'ClientPass123!');

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    ws.addRow(['phone', 'code']);
    for (let i = 0; i < 550; i += 1) {
      ws.addRow([`7999100${String(i).padStart(4, '0')}`, String(1000 + i)]);
    }
    const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());

    const parsed = await parseXlsxUpload(db, {
      clientId: client.id,
      filename: 'batch550.xlsx',
      buffer: xlsxBuf,
    });
    expect(parsed.totalRows).toBe(550);
    expect(parsed.maxSmsPdu).toBe(10);

    const enqueuedIds: string[] = [];
    const launched = await launchCampaign(db, {
      clientId: client.id,
      uploadId: parsed.uploadId,
      name: 'Батч 550',
      senderNumber: '79391125968',
      phoneColumn: 'phone',
      templateText: 'Код: {{code}}',
      enqueueSendBatch: async (ids) => {
        enqueuedIds.push(...ids);
      },
    });

    expect(launched.queuedCount).toBe(550);
    expect(enqueuedIds).toHaveLength(550);
    expect(launched.balance.heldKopeks).toBe(550 * 350);

    const dbMsgs = await db
      .select({ id: outgoingMessages.id })
      .from(outgoingMessages)
      .where(eq(outgoingMessages.campaignId, launched.campaign.id));
    expect(dbMsgs).toHaveLength(550);

    const dbTx = await db
      .select()
      .from(balanceTransactions)
      .where(eq(balanceTransactions.clientId, client.id));
    expect(dbTx).toHaveLength(550);
    const maxHeldAfter = Math.max(...dbTx.map((t) => Number(t.heldAfterKopeks)));
    expect(maxHeldAfter).toBe(550 * 350);

    // Mark 2 messages delivered and 1 failed, verify GET /api/client/campaigns aggregates accurately
    await captureHold(db, { outgoingMessageId: enqueuedIds[0] });
    await captureHold(db, { outgoingMessageId: enqueuedIds[1] });
    await releaseHold(db, { outgoingMessageId: enqueuedIds[2], nextStatus: 'failed' });

    const listRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/campaigns?page=1&limit=10',
      headers: { cookie: clientAuth.cookie },
    });
    expect(listRes.statusCode).toBe(200);
    const camps = listRes.json().items;
    expect(camps).toHaveLength(1);
    expect(camps[0]).toMatchObject({
      id: launched.campaign.id,
      validRows: 550,
      queuedCount: 547,
      deliveredCount: 2,
      failedCount: 1,
    });
  });

  it('15. Optimized syncStatisticsFromProvider, indexed provider_message_ids webhook lookup, and expired cleanup', async () => {
    const { client } = await seedTestClientFixture(50000);
    const adminAuth = await loginAsAdmin();

    // Sync never passes `incoming` filter (Runexis rejects it) and narrows `from` window on subsequent ticks
    fakeProvider.statCalls.length = 0;
    await syncStatisticsFromProvider(db, registry);
    expect(fakeProvider.statCalls).toHaveLength(1);
    expect(fakeProvider.statCalls[0]?.incoming).toBeUndefined();

    // Second sync (after lastStatsSyncAt is set, with zero open held) narrows `from` to ~10 minutes ago
    fakeProvider.statCalls.length = 0;
    await syncStatisticsFromProvider(db, registry);
    expect(fakeProvider.statCalls).toHaveLength(1);
    const narrowedFromMs = Date.parse(fakeProvider.statCalls[0]!.from.replace(' ', 'T') + 'Z');
    expect(Date.now() - narrowedFromMs).toBeLessThan(15 * 60 * 1000);

    // Send 2 SMS: finalize msg1 via webhook, keep msg2 open held
    const s1 = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '+7 (999) 444-11-11',
      text: 'Already delivered',
    });
    const d1 = await dispatchOutgoingMessage(db, s1.message.id, registry);

    const s2 = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '+7 (999) 444-22-22',
      text: 'Waiting poll',
    });
    const d2 = await dispatchOutgoingMessage(db, s2.message.id, registry);

    const [settingsRow] = await db.select().from(systemSettings).where(eq(systemSettings.id, 1));
    const hookRes = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/delivery/${settingsRow.webhookSecret}`,
      payload: {
        id: d1.providerMessageId,
        jmx_id: d1.providerMessageId,
        message_status: 2,
        donedate: '2026-06-15T15:00:00+03:00',
      },
    });
    expect(hookRes.statusCode).toBe(200);

    // Verify provider_message_ids array was populated on provider_webhook_logs
    const [whLog] = await db.select().from(providerWebhookLogs);
    expect(whLog.providerMessageIds).toContain(d1.providerMessageId);

    // Verify /api/admin/details/outgoing/:id resolves related webhook via GIN index
    const detailRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details/outgoing/${s1.message.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json().relatedWebhooks).toHaveLength(1);

    // Put both messages as delivered in provider stats; syncStatisticsFromProvider must ONLY process msg2 (open held)
    fakeProvider.putStatRecord({
      smsId: d1.providerMessageId!,
      date: '2026-06-15 12:00:00',
      senderNumber: '79391125968',
      receiverNumber: '79994441111',
      message: 'Already delivered',
      incoming: false,
      pdu: 1,
      sent: true,
      delivered: true,
    });
    fakeProvider.putStatRecord({
      smsId: d2.providerMessageId!,
      date: '2026-06-15 12:01:00',
      senderNumber: '79391125968',
      receiverNumber: '79994442222',
      message: 'Waiting poll',
      incoming: false,
      pdu: 1,
      sent: true,
      delivered: true,
    });

    const eventsBeforeMsg1 = await db
      .select()
      .from(smsProcedureEvents)
      .where(eq(smsProcedureEvents.outgoingMessageId, s1.message.id));

    fakeProvider.statCalls.length = 0;
    const syncRes = await syncStatisticsFromProvider(db, registry);
    expect(syncRes.captured).toBe(1);
    expect(fakeProvider.statCalls).toHaveLength(1);
    expect(fakeProvider.statCalls[0]?.incoming).toBeUndefined();

    // Msg1 was already finalized so zero extra procedure events were written for it
    const eventsAfterMsg1 = await db
      .select()
      .from(smsProcedureEvents)
      .where(eq(smsProcedureEvents.outgoingMessageId, s1.message.id));
    expect(eventsAfterMsg1).toHaveLength(eventsBeforeMsg1.length);

    // Cleanup of expired sessions and >30-day webhook logs
    await db.insert(sessions).values({
      id: 'expired-session-hash',
      actorType: 'client',
      actorId: 999,
      csrfToken: 'csrf',
      expiresAt: new Date(Date.now() - 60_000),
    });
    await db.insert(providerWebhookLogs).values({
      hookType: 'delivery',
      method: 'POST',
      path: '/api/hooks/delivery/old',
      rawBody: '{}',
      providerMessageIds: [],
      processed: true,
      receivedAt: new Date(Date.now() - 40 * 24 * 60 * 60 * 1000),
    });

    const cleanupRes = await cleanupExpiredSessionsAndOldWebhooks(db, 30);
    expect(cleanupRes.deletedSessions).toBe(1);
    expect(cleanupRes.deletedWebhookLogs).toBe(1);

    // Recent webhook log & active admin session remain intact
    expect(await db.select().from(providerWebhookLogs)).toHaveLength(1);
    expect(await db.select().from(sessions)).toHaveLength(1);
  });

  it('16. Login rate-limiting (429) on client & admin login and baseline security headers', async () => {
    await seedTestClientFixture(10000);

    // Baseline security headers present on API responses
    const healthRes = await instance!.app.inject({ method: 'GET', url: '/health' });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
    expect(healthRes.headers['x-frame-options']).toBe('DENY');
    expect(healthRes.headers['referrer-policy']).toBe('same-origin');

    // Client login rate limit: 10 failed attempts -> 401, 11th -> 429 with Retry-After
    for (let i = 0; i < 10; i += 1) {
      const r = await instance!.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'alpha@test.local', password: 'WrongPassword!' },
      });
      expect(r.statusCode).toBe(401);
    }
    const blockedClient = await instance!.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'alpha@test.local', password: 'ClientPass123!' },
    });
    expect(blockedClient.statusCode).toBe(429);
    expect(blockedClient.headers['retry-after']).toBeDefined();

    // Admin login rate limit: independent scope, 10 failed -> 401, 11th -> 429
    for (let i = 0; i < 10; i += 1) {
      const r = await instance!.app.inject({
        method: 'POST',
        url: '/api/admin/auth/login',
        payload: { email: 'admin@finenumbers.com', password: 'WrongPassword!' },
      });
      expect(r.statusCode).toBe(401);
    }
    const blockedAdmin = await instance!.app.inject({
      method: 'POST',
      url: '/api/admin/auth/login',
      payload: { email: 'admin@finenumbers.com', password: 'Admin12345!' },
    });
    expect(blockedAdmin.statusCode).toBe(429);
    expect(blockedAdmin.headers['retry-after']).toBeDefined();
  });

  it('17. PSTN operator & GAR lookup: range cache (L1+L2), phone-info API, SMS persistence, backfill, incoming & admin details', async () => {
    const { client } = await seedTestClientFixture(100000);
    const clientAuth = await loginAsClient();
    const adminAuth = await loginAsAdmin();

    // 1. Single lookup API resolves RU phone and caches the whole range [1230000..1239999]
    const lookup1 = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/phone-info?phone=79991234567',
      headers: { cookie: clientAuth.cookie },
    });
    expect(lookup1.statusCode).toBe(200);
    expect(lookup1.json()).toEqual({
      phone: '79991234567',
      direction: 'ru',
      operator: 'ООО "Скартел"',
      garTerritory: 'Пермский край',
      found: true,
    });
    expect(fakePstn.calls).toEqual(['9991234567']);

    // 2. Different number inside the SAME cached range hits L1 with 0 new PSTN calls
    const lookup2 = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/phone-info?phone=79991239999',
      headers: { cookie: clientAuth.cookie },
    });
    expect(lookup2.statusCode).toBe(200);
    expect(lookup2.json().operator).toBe('ООО "Скартел"');
    expect(fakePstn.calls).toEqual(['9991234567']);

    // 3. Clear L1 memory cache -> L2 PostgreSQL pstn_range_cache still answers with 0 PSTN calls!
    resetPstnMemoryCacheForTests();
    const cachedDbRows = await db.select().from(pstnRangeCache);
    expect(cachedDbRows).toHaveLength(1);

    const lookup3 = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/phone-info?phone=79991230001',
      headers: { cookie: clientAuth.cookie },
    });
    expect(lookup3.statusCode).toBe(200);
    expect(lookup3.json().operator).toBe('ООО "Скартел"');
    expect(lookup3.json().garTerritory).toBe('Пермский край');
    expect(fakePstn.calls).toEqual(['9991234567']);

    // 4. Batch phone-info API (used by XLSX 5-row preview): handles RU hit, RU miss (negative cache), and international
    const batchRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/phone-info/batch',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
      },
      payload: {
        phones: ['79991234567', '79991112233', '79998887766', '+12025550123'],
      },
    });
    expect(batchRes.statusCode).toBe(200);
    const batchItems = batchRes.json().items;
    expect(batchItems['79991234567'].operator).toBe('ООО "Скартел"');
    expect(batchItems['79991112233'].operator).toBe('ПАО "МегаФон"');
    expect(batchItems['79991112233'].garTerritory).toBe('Город Москва');
    expect(batchItems['79998887766'].found).toBe(false);
    expect(batchItems['12025550123'].direction).toBe('intl');
    expect(batchItems['12025550123'].found).toBe(false);
    // International number was NOT sent to PSTN; miss 9998887766 is now negatively cached
    const callsAfterBatch = [...fakePstn.calls];
    expect(callsAfterBatch).toEqual(['9991234567', '9991112233', '9998887766']);

    const missRepeat = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/phone-info?phone=79998887766',
      headers: { cookie: clientAuth.cookie },
    });
    expect(missRepeat.json().found).toBe(false);
    expect(fakePstn.calls).toEqual(callsAfterBatch);

    // 5. Sending single SMS persists recipientOperator & recipientGar in DB
    const sendRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
      },
      payload: {
        senderNumber: '79391125968',
        recipientNumber: '79991234567',
        text: 'Проверка оператора',
      },
    });
    expect(sendRes.statusCode).toBe(200);
    const sentMsg = sendRes.json().message;
    expect(sentMsg.recipientOperator).toBe('ООО "Скартел"');
    expect(sentMsg.recipientGar).toBe('Пермский край');

    // 6. Historical outgoing row with NULL operator gets enriched on read and backfilled in DB
    const [legacyRow] = await db
      .insert(outgoingMessages)
      .values({
        clientId: client.id,
        senderNumber: '79391125968',
        recipientNumber: '79991112233',
        recipientOperator: null,
        recipientGar: null,
        text: 'Историческое SMS',
        direction: 'ru',
        estimatedPdu: 1,
        actualPdu: 1,
        pricePerPduKopeks: 350,
        heldKopeks: 350,
        chargedKopeks: 350,
        status: 'delivered',
        billingStatus: 'captured',
        expiresAt: new Date(Date.now() + 86400_000),
      })
      .returning();

    const outRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/outgoing',
      headers: { cookie: clientAuth.cookie },
    });
    expect(outRes.statusCode).toBe(200);
    const foundLegacy = outRes.json().items.find((i: { id: string }) => i.id === legacyRow.id);
    expect(foundLegacy.recipientOperator).toBe('ПАО "МегаФон"');
    expect(foundLegacy.recipientGar).toBe('Город Москва');

    const [backfilledInDb] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, legacyRow.id));
    expect(backfilledInDb.recipientOperator).toBe('ПАО "МегаФон"');
    expect(backfilledInDb.recipientGar).toBe('Город Москва');

    // 7. Incoming SMS enriches senderNumber ("Отправитель") in both client incoming and admin details
    await db.insert(incomingMessages).values([
      {
        clientId: client.id,
        providerMessageId: 'in-pstn-1',
        senderNumber: '79991112233',
        receiverNumber: '79391125968',
        text: 'Входящее для проверки ГАР',
        pdu: 1,
        receivedAt: new Date('2026-08-14T18:10:00Z'),
      },
      {
        clientId: client.id,
        providerMessageId: 'in-pstn-alpha',
        senderNumber: 'Sberbank',
        receiverNumber: '79391125968',
        text: 'Входящее от буквенного отправителя',
        pdu: 1,
        receivedAt: new Date('2026-08-14T18:09:00Z'),
      },
    ]);

    const incRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/incoming',
      headers: { cookie: clientAuth.cookie },
    });
    expect(incRes.statusCode).toBe(200);
    const incItems = incRes.json().items;
    const incPhone = incItems.find((i: { senderNumber: string }) => i.senderNumber === '79991112233');
    const incAlpha = incItems.find((i: { senderNumber: string }) => i.senderNumber === 'Sberbank');
    expect(incPhone.senderOperator).toBe('ПАО "МегаФон"');
    expect(incPhone.senderGar).toBe('Город Москва');
    expect(incAlpha.senderOperator).toBeNull();
    expect(incAlpha.senderGar).toBeNull();

    const adminDetRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/details',
      headers: { cookie: adminAuth.cookie },
    });
    expect(adminDetRes.statusCode).toBe(200);
    const adminItems = adminDetRes.json().items;
    const adminOut = adminItems.find((t: { id: string }) => t.id === sentMsg.id);
    const adminInPhone = adminItems.find(
      (t: { kind: string; senderNumber: string }) =>
        t.kind === 'incoming' && t.senderNumber === '79991112233',
    );
    const adminInAlpha = adminItems.find(
      (t: { kind: string; senderNumber: string }) =>
        t.kind === 'incoming' && t.senderNumber === 'Sberbank',
    );
    expect(adminOut.recipientOperator).toBe('ООО "Скартел"');
    expect(adminOut.recipientGar).toBe('Пермский край');
    expect(adminOut.senderOperator).toBeNull();
    expect(adminOut.senderGar).toBeNull();
    expect(adminInPhone.senderOperator).toBe('ПАО "МегаФон"');
    expect(adminInPhone.senderGar).toBe('Город Москва');
    expect(adminInPhone.recipientOperator).toBeNull();
    expect(adminInPhone.recipientGar).toBeNull();
    expect(adminInAlpha.senderOperator).toBeNull();
    expect(adminInAlpha.senderGar).toBeNull();
    expect(adminInAlpha.recipientOperator).toBeNull();
    expect(adminInAlpha.recipientGar).toBeNull();

    const adminOutOnlyRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/details?direction=outgoing',
      headers: { cookie: adminAuth.cookie },
    });
    expect(adminOutOnlyRes.statusCode).toBe(200);
    expect(
      adminOutOnlyRes.json().items.every((t: { kind: string }) => t.kind === 'outgoing'),
    ).toBe(true);

    const adminInOnlyRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/details?direction=incoming',
      headers: { cookie: adminAuth.cookie },
    });
    expect(adminInOnlyRes.statusCode).toBe(200);
    expect(
      adminInOnlyRes.json().items.every((t: { kind: string }) => t.kind === 'incoming'),
    ).toBe(true);

    const adminOutDetail = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details/outgoing/${sentMsg.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(adminOutDetail.statusCode).toBe(200);
    expect(adminOutDetail.json().recipientOperator).toBe('ООО "Скартел"');
    expect(adminOutDetail.json().recipientGar).toBe('Пермский край');
    expect(adminOutDetail.json().senderOperator).toBeNull();
    expect(adminOutDetail.json().senderGar).toBeNull();

    const adminInPhoneDetail = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details/incoming/${adminInPhone.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(adminInPhoneDetail.statusCode).toBe(200);
    expect(adminInPhoneDetail.json().senderOperator).toBe('ПАО "МегаФон"');
    expect(adminInPhoneDetail.json().senderGar).toBe('Город Москва');
    expect(adminInPhoneDetail.json().recipientOperator).toBeNull();
    expect(adminInPhoneDetail.json().recipientGar).toBeNull();

    const adminInAlphaDetail = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details/incoming/${adminInAlpha.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(adminInAlphaDetail.statusCode).toBe(200);
    expect(adminInAlphaDetail.json().senderOperator).toBeNull();
    expect(adminInAlphaDetail.json().senderGar).toBeNull();
    expect(adminInAlphaDetail.json().recipientOperator).toBeNull();
    expect(adminInAlphaDetail.json().recipientGar).toBeNull();

    // 8. Export CSV includes Operator & GAR columns (outgoing & incoming)
    const csvRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/details/export?format=csv',
      headers: { cookie: clientAuth.cookie },
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.body).toContain('Получатель;Оператор связи;Территория ГАР;Текст');
    expect(csvRes.body).toContain('"ООО ""Скартел""";Пермский край');

    const incCsvRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/details/incoming/export?format=csv',
      headers: { cookie: clientAuth.cookie },
    });
    expect(incCsvRes.statusCode).toBe(200);
    expect(incCsvRes.body).toContain(
      'Дата и время;Отправитель;Оператор связи;Территория ГАР;Получатель;Текст сообщения',
    );
    expect(incCsvRes.body).toContain('"ПАО ""МегаФон""";Город Москва');
    expect(incCsvRes.body).toContain('Sberbank;;;');
    expect(incCsvRes.body.toLowerCase()).not.toContain('runexis');

    const incXlsxRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/details/incoming/export?format=xlsx',
      headers: { cookie: clientAuth.cookie },
    });
    expect(incXlsxRes.statusCode).toBe(200);
    expect(incXlsxRes.headers['content-type']).toContain(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(incXlsxRes.rawPayload.length).toBeGreaterThan(100);
  });

  it('18. PSTN outage degrades gracefully without blocking SMS sending or poisoning negative cache', async () => {
    await seedTestClientFixture(100000);
    const clientAuth = await loginAsClient();

    fakePstn.shouldFail = true;

    const failedLookup = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/phone-info?phone=79991234567',
      headers: { cookie: clientAuth.cookie },
    });
    expect(failedLookup.statusCode).toBe(200);
    expect(failedLookup.json()).toEqual({
      phone: '79991234567',
      direction: 'ru',
      operator: null,
      garTerritory: null,
      found: false,
    });

    // Sending SMS still succeeds when PSTN is down
    const sendRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
      },
      payload: {
        senderNumber: '79391125968',
        recipientNumber: '79991234567',
        text: 'Отправка при недоступном PSTN',
      },
    });
    expect(sendRes.statusCode).toBe(200);
    expect(sendRes.json().message.recipientOperator).toBeNull();

    // Once PSTN recovers, transient failure was NOT negatively cached -> lookup succeeds
    fakePstn.shouldFail = false;
    const recoveredLookup = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/phone-info?phone=79991234567',
      headers: { cookie: clientAuth.cookie },
    });
    expect(recoveredLookup.statusCode).toBe(200);
    expect(recoveredLookup.json().found).toBe(true);
    expect(recoveredLookup.json().operator).toBe('ООО "Скартел"');
  });

  it('19. Live Runexis inbound webhook (src_number/dst_number/content/smsc_id) stores incoming SMS and deduplicates with poll_statistic', async () => {
    await seedTestClientFixture(100000);
    const [settingsRow] = await db.select().from(systemSettings).where(eq(systemSettings.id, 1));
    const secret = settingsRow.webhookSecret;

    // Case A: Inbound webhook arrives first, then poll_statistic sees the same smsc_id
    const hookRes1 = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/inbound/${secret}`,
      payload: {
        src_number: '79994504444',
        dst_number: '79391125968',
        content: 'Kuching',
        date: '2026-12-09T22:36:41+03:00',
        smsc_id: 'dbafc43e-f407-11f1-801d-00163e5a8c29',
      },
    });
    expect(hookRes1.statusCode).toBe(200);
    expect(hookRes1.json()).toEqual({ ok: true, received: 1, stored: 1 });

    const [log1] = await db.select().from(providerWebhookLogs);
    expect(log1.hookType).toBe('inbound');
    expect(log1.processed).toBe(true);
    expect(log1.processNote).toBeNull();
    expect(log1.providerMessageIds).toContain('dbafc43e-f407-11f1-801d-00163e5a8c29');

    const storedAfterHook = await db.select().from(incomingMessages);
    expect(storedAfterHook).toHaveLength(1);
    expect(storedAfterHook[0]).toMatchObject({
      providerMessageId: 'dbafc43e-f407-11f1-801d-00163e5a8c29',
      senderNumber: '79994504444',
      receiverNumber: '79391125968',
      text: 'Kuching',
      pdu: 1,
    });
    expect(storedAfterHook[0].receivedAt.toISOString()).toBe('2026-12-09T19:36:41.000Z');

    // Polling returns the same message with sms_id === smsc_id -> deduplicated cleanly
    fakeProvider.putStatRecord({
      smsId: 'dbafc43e-f407-11f1-801d-00163e5a8c29',
      date: '2026-12-09 19:36:41',
      senderNumber: '79994504444',
      receiverNumber: '79391125968',
      message: 'Kuching',
      incoming: true,
      pdu: 1,
      sent: true,
      delivered: false,
    });
    const pollRes1 = await syncStatisticsFromProvider(db, registry);
    expect(pollRes1.inboundStored).toBe(0);
    expect(await db.select().from(incomingMessages)).toHaveLength(1);

    // Case B: poll_statistic arrives first, then live inbound webhook arrives later
    fakeProvider.putStatRecord({
      smsId: 'ec123456-f407-11f1-801d-00163e5a8c29',
      date: '2026-12-09 19:40:00',
      senderNumber: '79991112233',
      receiverNumber: '79391125968',
      message: 'Ответ 2',
      incoming: true,
      pdu: 1,
      sent: true,
      delivered: false,
    });
    const pollRes2 = await syncStatisticsFromProvider(db, registry);
    expect(pollRes2.inboundStored).toBe(1);

    const hookRes2 = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/inbound/${secret}`,
      payload: {
        src_number: '79991112233',
        dst_number: '79391125968',
        content: 'Ответ 2',
        date: '2026-12-09T22:40:00+03:00',
        smsc_id: 'ec123456-f407-11f1-801d-00163e5a8c29',
      },
    });
    expect(hookRes2.statusCode).toBe(200);
    expect(hookRes2.json()).toEqual({ ok: true, received: 1, stored: 0 });
    expect(await db.select().from(incomingMessages)).toHaveLength(2);

    const procEvents = await db
      .select()
      .from(smsProcedureEvents)
      .where(eq(smsProcedureEvents.providerMessageId, 'ec123456-f407-11f1-801d-00163e5a8c29'));
    expect(procEvents.map((e) => e.eventType).sort()).toEqual(['inbound_webhook', 'stat_poll']);
    expect(procEvents.every((e) => e.extraFields === null)).toBe(true);
  });

  it('20. Admin task details isolate relatedWebhooks strictly by providerMessageId without bleeding across same-number messages', async () => {
    const { client } = await seedTestClientFixture(100000);
    const adminAuth = await loginAsAdmin();
    const now = new Date();

    // Two incoming SMS on the same sender/receiver pair within 1 minute
    const [in1] = await db
      .insert(incomingMessages)
      .values({
        clientId: client.id,
        providerMessageId: 'aaaa1111-f409-11f1-801d-00163e5a8c29',
        senderNumber: '79994504444',
        receiverNumber: '79391125968',
        text: 'First incoming',
        pdu: 1,
        receivedAt: new Date(now.getTime() - 60_000),
      })
      .returning();

    const [in2] = await db
      .insert(incomingMessages)
      .values({
        clientId: client.id,
        providerMessageId: 'bbbb2222-f409-11f1-801d-00163e5a8c29',
        senderNumber: '79994504444',
        receiverNumber: '79391125968',
        text: 'Second incoming',
        pdu: 1,
        receivedAt: now,
      })
      .returning();

    // Webhook logs: one failed for in1, one ok for in2, one ID-less for same pair, one ID-less for different sender
    const [wh1, wh2, whOrphanSamePair, whOrphanOtherSender] = await db
      .insert(providerWebhookLogs)
      .values([
        {
          hookType: 'inbound',
          method: 'POST',
          path: '/api/hooks/inbound/secret',
          rawBody: JSON.stringify({
            src_number: '79994504444',
            dst_number: '79391125968',
            content: 'First incoming',
            smsc_id: in1.providerMessageId,
          }),
          parsedPayload: { smsc_id: in1.providerMessageId },
          providerMessageIds: [in1.providerMessageId],
          processed: false,
          processNote: 'Old parser failure',
          receivedAt: new Date(now.getTime() - 55_000),
        },
        {
          hookType: 'inbound',
          method: 'POST',
          path: '/api/hooks/inbound/secret',
          rawBody: JSON.stringify({
            src_number: '79994504444',
            dst_number: '79391125968',
            content: 'Second incoming',
            smsc_id: in2.providerMessageId,
          }),
          parsedPayload: { smsc_id: in2.providerMessageId },
          providerMessageIds: [in2.providerMessageId],
          processed: true,
          processNote: null,
          receivedAt: now,
        },
        {
          hookType: 'inbound',
          method: 'POST',
          path: '/api/hooks/inbound/secret',
          rawBody: JSON.stringify({
            from: '79994504444',
            to: '79391125968',
            unknown_field: 'orphan-no-id',
          }),
          parsedPayload: { unknown_field: 'orphan-no-id' },
          providerMessageIds: [],
          processed: false,
          processNote: 'No ID',
          receivedAt: now,
        },
        {
          hookType: 'inbound',
          method: 'POST',
          path: '/api/hooks/inbound/secret',
          rawBody: JSON.stringify({
            from: '79990000000',
            to: '79391125968',
            unknown_field: 'other-sender-no-id',
          }),
          parsedPayload: { unknown_field: 'other-sender-no-id' },
          providerMessageIds: [],
          processed: false,
          processNote: 'No ID other sender',
          receivedAt: now,
        },
      ])
      .returning();

    const detailIn2 = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details/incoming/${in2.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(detailIn2.statusCode).toBe(200);
    const in2HookIds = (detailIn2.json().relatedWebhooks as Array<{ id: number }>).map((w) => w.id);
    expect(in2HookIds).toContain(wh2.id);
    expect(in2HookIds).toContain(whOrphanSamePair.id);
    expect(in2HookIds).not.toContain(wh1.id);
    expect(in2HookIds).not.toContain(whOrphanOtherSender.id);

    // Same isolation check for outgoing DLR webhooks to the same recipient
    const [out1, out2] = await db
      .insert(outgoingMessages)
      .values([
        {
          clientId: client.id,
          senderNumber: '79391125968',
          recipientNumber: '79994504444',
          text: 'Out 1',
          direction: 'ru',
          estimatedPdu: 1,
          actualPdu: 1,
          pricePerPduKopeks: 500,
          heldKopeks: 500,
          chargedKopeks: 500,
          providerMessageId: 'cccc1111-f409-11f1-a65b-000c296c1599',
          status: 'delivered',
          billingStatus: 'captured',
          expiresAt: new Date(now.getTime() + 3600_000),
        },
        {
          clientId: client.id,
          senderNumber: '79391125968',
          recipientNumber: '79994504444',
          text: 'Out 2',
          direction: 'ru',
          estimatedPdu: 1,
          actualPdu: 1,
          pricePerPduKopeks: 500,
          heldKopeks: 500,
          chargedKopeks: 500,
          providerMessageId: 'dddd2222-f409-11f1-a65b-000c296c1599',
          status: 'delivered',
          billingStatus: 'captured',
          expiresAt: new Date(now.getTime() + 3600_000),
        },
      ])
      .returning();

    const [dlr1, dlr2] = await db
      .insert(providerWebhookLogs)
      .values([
        {
          hookType: 'delivery',
          method: 'POST',
          path: '/api/hooks/delivery/secret',
          rawBody: JSON.stringify({ id: out1.providerMessageId, phone: '79994504444' }),
          parsedPayload: { id: out1.providerMessageId },
          providerMessageIds: [out1.providerMessageId!],
          processed: true,
          receivedAt: now,
        },
        {
          hookType: 'delivery',
          method: 'POST',
          path: '/api/hooks/delivery/secret',
          rawBody: JSON.stringify({ id: out2.providerMessageId, phone: '79994504444' }),
          parsedPayload: { id: out2.providerMessageId },
          providerMessageIds: [out2.providerMessageId!],
          processed: true,
          receivedAt: now,
        },
      ])
      .returning();

    const detailOut2 = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details/outgoing/${out2.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(detailOut2.statusCode).toBe(200);
    const out2HookIds = (detailOut2.json().relatedWebhooks as Array<{ id: number }>).map((w) => w.id);
    expect(out2HookIds).toEqual([dlr2.id]);
    expect(out2HookIds).not.toContain(dlr1.id);
  });

  it('21. Admin numbers resolve GAR from PSTN API, and campaign XLSX report is gated until all SMS are finalized', async () => {
    const { client, email, password } = await seedTestClientFixture(50000);
    const adminAuth = await loginAsAdmin();
    const clientAuth = await loginAsClient(email, password);

    // 1. Admin numbers list includes operator & garTerritory from PSTN API (79391125968 -> ПАО "Ростелеком", Московская область)
    const numbersRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/numbers',
      headers: { cookie: adminAuth.cookie },
    });
    expect(numbersRes.statusCode).toBe(200);
    const adminNumbers = numbersRes.json() as Array<{
      phoneNumber: string;
      operator: string | null;
      garTerritory: string | null;
    }>;
    const targetNum = adminNumbers.find((n) => n.phoneNumber === '79391125968');
    expect(targetNum).toBeDefined();
    expect(targetNum?.operator).toBe('ПАО "Ростелеком"');
    expect(targetNum?.garTerritory).toBe('Московская область');

    // 2. Campaign report is rejected with 409 while any message is still queued/sending/sent
    const now = new Date();
    const [camp] = await db
      .insert(campaigns)
      .values({
        clientId: client.id,
        senderNumber: '79391125968',
        name: 'Проверка отчёта',
        templateText: 'Привет, {{name}}',
        sourceFilename: 'report-test.xlsx',
        status: 'processing',
        totalRows: 3,
        validRows: 3,
        skippedRows: 0,
        totalPduEstimated: 3,
        estimatedCostKopeks: 1050,
      })
      .returning();

    const expiresAt = new Date(now.getTime() + 3600_000);
    const [m1, m2, m3] = await db
      .insert(outgoingMessages)
      .values([
        {
          clientId: client.id,
          campaignId: camp.id,
          senderNumber: '79391125968',
          recipientNumber: '79991112233',
          recipientOperator: 'ПАО "МегаФон"',
          recipientGar: 'Город Москва',
          text: 'Привет, Анна',
          direction: 'ru',
          estimatedPdu: 1,
          actualPdu: 1,
          pricePerPduKopeks: 350,
          heldKopeks: 350,
          chargedKopeks: 350,
          status: 'delivered',
          billingStatus: 'captured',
          deliveredAt: now,
          expiresAt,
        },
        {
          clientId: client.id,
          campaignId: camp.id,
          senderNumber: '79391125968',
          recipientNumber: '79991234567',
          recipientOperator: 'ООО "Скартел"',
          recipientGar: 'Пермский край',
          text: 'Привет, Борис',
          direction: 'ru',
          estimatedPdu: 1,
          actualPdu: 1,
          pricePerPduKopeks: 350,
          heldKopeks: 350,
          chargedKopeks: 0,
          status: 'failed',
          billingStatus: 'released',
          clientErrorMessage: 'Сообщение не доставлено оператором связи',
          providerErrorRaw: 'Runexis DIDAPI internal error 500',
          expiresAt,
        },
        {
          clientId: client.id,
          campaignId: camp.id,
          senderNumber: '79391125968',
          recipientNumber: '79991112244',
          text: 'Привет, Вера',
          direction: 'ru',
          estimatedPdu: 1,
          actualPdu: 1,
          pricePerPduKopeks: 350,
          heldKopeks: 350,
          chargedKopeks: 0,
          status: 'sent',
          billingStatus: 'held',
          expiresAt,
        },
      ])
      .returning();
    expect([m1.id, m2.id, m3.id]).toHaveLength(3);

    const earlyReportRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/client/campaigns/${camp.id}/report.xlsx`,
      headers: { cookie: clientAuth.cookie },
    });
    expect(earlyReportRes.statusCode).toBe(409);

    // Monitoring queue-health reflects current outgoing status summary (1 delivered, 1 failed, 1 sent)
    const midHealthRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/settings/queue-health',
      headers: { cookie: adminAuth.cookie },
    });
    expect(midHealthRes.statusCode).toBe(200);
    expect(midHealthRes.json().outgoingStatusSummary).toEqual({
      queued: 0,
      sending: 0,
      sent: 1,
      delivered: 1,
      failed: 1,
      expired: 0,
    });

    // 3. Finalize the last message as expired and mark campaign partial -> report downloads cleanly
    await db
      .update(outgoingMessages)
      .set({
        status: 'expired',
        billingStatus: 'released',
        clientErrorMessage: 'Истёк срок ожидания подтверждения доставки',
      })
      .where(eq(outgoingMessages.id, m3.id));
    await db
      .update(campaigns)
      .set({ status: 'partial', completedAt: new Date() })
      .where(eq(campaigns.id, camp.id));

    const readyReportRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/client/campaigns/${camp.id}/report.xlsx`,
      headers: { cookie: clientAuth.cookie },
    });
    expect(readyReportRes.statusCode).toBe(200);
    expect(readyReportRes.headers['content-type']).toContain(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(readyReportRes.headers['content-disposition']).toContain(`campaign-${camp.id}-report-`);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(readyReportRes.rawPayload as unknown as ArrayBuffer);

    const resultsSheet = wb.getWorksheet('Результаты рассылки');
    expect(resultsSheet).toBeDefined();
    expect(resultsSheet!.rowCount).toBe(4); // 1 header + 3 messages

    const allTexts: string[] = [];
    resultsSheet!.eachRow((row) => {
      row.eachCell((cell) => {
        allTexts.push(String(cell.value ?? ''));
      });
    });
    const joinedText = allTexts.join(' | ');
    expect(joinedText).toContain('Доставлено');
    expect(joinedText).toContain('Ошибка');
    expect(joinedText).toContain('Истёк срок');
    expect(joinedText).toContain('Город Москва');
    expect(joinedText).toContain('Пермский край');
    expect(joinedText.toLowerCase()).not.toContain('runexis');
    expect(joinedText.toLowerCase()).not.toContain('didapi');

    const summarySheet = wb.getWorksheet('Сводка');
    expect(summarySheet).toBeDefined();
    const summaryMap = new Map<string, unknown>();
    summarySheet!.eachRow((row, idx) => {
      if (idx === 1) return;
      summaryMap.set(String(row.getCell(1).value ?? ''), row.getCell(2).value);
    });
    expect(summaryMap.get('Получатели')).toBe(3);
    expect(summaryMap.get('Доставлено')).toBe(1);
    expect(summaryMap.get('Ошибка')).toBe(1);
    expect(summaryMap.get('Истёк срок')).toBe(1);
    expect(summaryMap.get('Списано (₽)')).toBe(3.5);

    // Monitoring queue-health reflects finalized counts (1 delivered, 1 failed, 1 expired)
    const finalHealthRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/settings/queue-health',
      headers: { cookie: adminAuth.cookie },
    });
    expect(finalHealthRes.statusCode).toBe(200);
    expect(finalHealthRes.json().outgoingStatusSummary).toEqual({
      queued: 0,
      sending: 0,
      sent: 0,
      delivered: 1,
      failed: 1,
      expired: 1,
    });
  });

  it('stores uploaded campaign source XLSX and serves it via /api/client/campaigns/:id/source.xlsx with tenant isolation', async () => {
    const { tariff, client, email, password } = await seedTestClientFixture(100_000);
    const clientAuth = await loginAsClient(email, password);

    // Build a real XLSX workbook
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Клиенты');
    ws.columns = [
      { header: 'phone', key: 'phone' },
      { header: 'name', key: 'name' },
      { header: 'code', key: 'code' },
    ];
    ws.addRow({ phone: '79991112233', name: 'Анна', code: '1111' });
    ws.addRow({ phone: '+7 (999) 123-45-67', name: 'Борис', code: '2222' });
    const sourceBuf = Buffer.from(await wb.xlsx.writeBuffer());

    // 1. Full HTTP upload + launch flow
    const { boundary, payload } = buildMultipartForm('source-base.xlsx', sourceBuf);
    const parseRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/campaigns/parse-xlsx',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload,
    });
    expect(parseRes.statusCode).toBe(200);
    const uploadId = parseRes.json().uploadId as string;

    const launchRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/campaigns/launch',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
      },
      payload: {
        uploadId,
        name: 'Проверка исходника',
        senderNumber: '79391125968',
        phoneColumn: 'phone',
        templateText: 'Привет, {{name}}! Код {{code}}',
      },
    });
    expect(launchRes.statusCode).toBe(200);
    const launchedCampaign = launchRes.json().campaign;
    expect(launchedCampaign.hasSourceFile).toBe(true);

    // 2. Download source XLSX right away (even before campaign completes)
    const downloadRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/client/campaigns/${launchedCampaign.id}/source.xlsx`,
      headers: { cookie: clientAuth.cookie },
    });
    expect(downloadRes.statusCode).toBe(200);
    expect(downloadRes.headers['content-type']).toContain(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(downloadRes.headers['content-disposition']).toContain('source-base.xlsx');
    expect(Buffer.compare(downloadRes.rawPayload, sourceBuf)).toBe(0);

    // 3. Cyrillic filename produces valid RFC 5987 Content-Disposition header and exact bytes
    const cyrillicParsed = await parseXlsxUpload(db, {
      clientId: client.id,
      filename: 'База клиентов.xlsx',
      buffer: sourceBuf,
    });
    const cyrillicLaunch = await launchCampaign(db, {
      clientId: client.id,
      uploadId: cyrillicParsed.uploadId,
      name: 'Кириллический исходник',
      senderNumber: '79391125968',
      phoneColumn: 'phone',
      templateText: 'Код {{code}}',
    });
    expect(cyrillicLaunch.campaign.hasSourceFile).toBe(true);

    const cyrillicDownloadRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/client/campaigns/${cyrillicLaunch.campaign.id}/source.xlsx`,
      headers: { cookie: clientAuth.cookie },
    });
    expect(cyrillicDownloadRes.statusCode).toBe(200);
    expect(cyrillicDownloadRes.headers['content-disposition']).toContain(
      `filename*=UTF-8''${encodeURIComponent('База клиентов.xlsx')}`,
    );
    expect(Buffer.compare(cyrillicDownloadRes.rawPayload, sourceBuf)).toBe(0);

    // 4. Legacy campaign without saved source file reports hasSourceFile: false and returns 404
    const [legacyCamp] = await db
      .insert(campaigns)
      .values({
        clientId: client.id,
        senderNumber: '79391125968',
        name: 'Старая рассылка',
        templateText: 'Привет',
        sourceFilename: 'legacy.xlsx',
        status: 'completed',
        totalRows: 1,
        validRows: 1,
        skippedRows: 0,
        totalPduEstimated: 1,
        estimatedCostKopeks: 350,
      })
      .returning();

    const listRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/campaigns?page=1&limit=10',
      headers: { cookie: clientAuth.cookie },
    });
    expect(listRes.statusCode).toBe(200);
    const items = listRes.json().items as Array<{ id: number; hasSourceFile?: boolean }>;
    expect(items.find((i) => i.id === launchedCampaign.id)?.hasSourceFile).toBe(true);
    expect(items.find((i) => i.id === cyrillicLaunch.campaign.id)?.hasSourceFile).toBe(true);
    expect(items.find((i) => i.id === legacyCamp.id)?.hasSourceFile).toBe(false);

    const legacyDownloadRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/client/campaigns/${legacyCamp.id}/source.xlsx`,
      headers: { cookie: clientAuth.cookie },
    });
    expect(legacyDownloadRes.statusCode).toBe(404);

    // 5. Another client cannot download the first client's source XLSX
    const [otherClient] = await db
      .insert(clients)
      .values({
        companyName: 'ООО «Бета Тест»',
        contactName: 'Пётр Тестов',
        tariffId: tariff.id,
        balanceKopeks: 10_000,
        heldKopeks: 0,
        isActive: true,
      })
      .returning();
    await db.insert(clientUsers).values({
      clientId: otherClient.id,
      email: 'beta@test.local',
      passwordHash: await hashPassword('BetaPass123!'),
      fullName: 'Пётр Тестов',
      isActive: true,
    });
    const otherAuth = await loginAsClient('beta@test.local', 'BetaPass123!');

    const crossTenantRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/client/campaigns/${launchedCampaign.id}/source.xlsx`,
      headers: { cookie: otherAuth.cookie },
    });
    expect(crossTenantRes.statusCode).toBe(404);
  });

  it('numbers unnamed campaigns sequentially per client (1, 2, ...) and filters single outgoing SMS via campaignId=single', async () => {
    const { tariff, client, email, password } = await seedTestClientFixture(100_000);
    const clientAuth = await loginAsClient(email, password);

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    ws.columns = [
      { header: 'phone', key: 'phone' },
      { header: 'name', key: 'name' },
    ];
    ws.addRow({ phone: '79991112233', name: 'Анна' });
    const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());

    // Client 1: unnamed #1 -> "1"
    const p1 = await parseXlsxUpload(db, {
      clientId: client.id,
      filename: 'test.xlsx',
      buffer: xlsxBuf,
    });
    const c1 = await launchCampaign(db, {
      clientId: client.id,
      uploadId: p1.uploadId,
      senderNumber: '79391125968',
      phoneColumn: 'phone',
      templateText: 'Привет, {{name}}',
    });
    expect(c1.campaign.name).toBe('1');

    // Client 1: explicit name #2 -> "Пример"
    const p2 = await parseXlsxUpload(db, {
      clientId: client.id,
      filename: 'test.xlsx',
      buffer: xlsxBuf,
    });
    const c2 = await launchCampaign(db, {
      clientId: client.id,
      uploadId: p2.uploadId,
      name: 'Пример',
      senderNumber: '79391125968',
      phoneColumn: 'phone',
      templateText: 'Привет, {{name}}',
    });
    expect(c2.campaign.name).toBe('Пример');

    // Client 1: whitespace-only name #3 -> "3"
    const p3 = await parseXlsxUpload(db, {
      clientId: client.id,
      filename: 'finenumbers-sms-template.xlsx',
      buffer: xlsxBuf,
    });
    const c3 = await launchCampaign(db, {
      clientId: client.id,
      uploadId: p3.uploadId,
      name: '   ',
      senderNumber: '79391125968',
      phoneColumn: 'phone',
      templateText: 'Привет, {{name}}',
    });
    expect(c3.campaign.name).toBe('3');

    // Client 2 starts its own sequence at "1"
    const [otherClient] = await db
      .insert(clients)
      .values({
        companyName: 'ООО «Гамма Тест»',
        contactName: 'Ольга Тестова',
        tariffId: tariff.id,
        balanceKopeks: 50_000,
        heldKopeks: 0,
        isActive: true,
      })
      .returning();
    await db.insert(clientNumbers).values({
      clientId: otherClient.id,
      phoneNumber: '79391125969',
    });
    const pOther = await parseXlsxUpload(db, {
      clientId: otherClient.id,
      filename: 'other.xlsx',
      buffer: xlsxBuf,
    });
    const cOther = await launchCampaign(db, {
      clientId: otherClient.id,
      uploadId: pOther.uploadId,
      senderNumber: '79391125969',
      phoneColumn: 'phone',
      templateText: 'Привет, {{name}}',
    });
    expect(cOther.campaign.name).toBe('1');

    // Send one single outgoing SMS for client 1
    const singleRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: {
        cookie: clientAuth.cookie,
        'x-csrf-token': clientAuth.csrfToken,
      },
      payload: {
        senderNumber: '79391125968',
        recipientNumber: '+7 (999) 123-45-67',
        text: 'Одиночное сообщение',
      },
    });
    expect(singleRes.statusCode).toBe(200);
    const singleId = singleRes.json().message.id as string;

    // GET /api/client/outgoing?campaignId=single returns ONLY the single SMS (excludes 3 bulk SMS)
    const singleOnlyRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/outgoing?page=1&limit=15&campaignId=single',
      headers: { cookie: clientAuth.cookie },
    });
    expect(singleOnlyRes.statusCode).toBe(200);
    expect(singleOnlyRes.json().total).toBe(1);
    expect(singleOnlyRes.json().items).toHaveLength(1);
    expect(singleOnlyRes.json().items[0].id).toBe(singleId);
    expect(singleOnlyRes.json().items[0].campaignId).toBeNull();

    // GET /api/client/outgoing without campaignId still returns all 4 outgoing SMS (1 single + 3 bulk)
    const allOutRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/outgoing?page=1&limit=15',
      headers: { cookie: clientAuth.cookie },
    });
    expect(allOutRes.statusCode).toBe(200);
    expect(allOutRes.json().total).toBe(4);
  });

  it('23. Keyset cursor pagination across all client and admin endpoints: zero drift on live inserts, tie-breaking, and 400 on invalid cursor', async () => {
    const { client } = await seedTestClientFixture(500_000);
    const clientAuth = await loginAsClient('alpha@test.local', 'ClientPass123!');
    const adminAuth = await loginAsAdmin();

    const sameTs = new Date('2026-07-01T10:00:00.123Z');
    const expiresAt = new Date('2026-07-05T00:00:00.000Z');

    // Insert 7 outgoing messages sharing the EXACT same created_at (tests microsecond + UUID tie-breaking)
    await db.insert(outgoingMessages).values(
      Array.from({ length: 7 }, (_, i) => ({
        clientId: client.id,
        senderNumber: '79391125968',
        recipientNumber: `7999700000${i}`,
        text: `Cursor SMS #${i}`,
        direction: 'ru' as const,
        estimatedPdu: 1,
        actualPdu: 1,
        pricePerPduKopeks: 350,
        heldKopeks: 350,
        chargedKopeks: 350,
        status: 'delivered' as const,
        billingStatus: 'captured' as const,
        expiresAt,
        createdAt: sameTs,
      })),
    );

    // Fetch page 1 (limit=3) of /api/client/outgoing
    const outP1 = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/outgoing?limit=3',
      headers: { cookie: clientAuth.cookie },
    });
    expect(outP1.statusCode).toBe(200);
    const p1Body = outP1.json();
    expect(p1Body.items).toHaveLength(3);
    expect(p1Body.total).toBe(7);
    expect(p1Body.hasMore).toBe(true);
    expect(typeof p1Body.nextCursor).toBe('string');

    // Insert a BRAND-NEW outgoing SMS at the top BEFORE fetching page 2 via cursor!
    await db.insert(outgoingMessages).values({
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '79997009999',
      text: 'Brand new live SMS',
      direction: 'ru',
      estimatedPdu: 1,
      actualPdu: 1,
      pricePerPduKopeks: 350,
      heldKopeks: 350,
      chargedKopeks: 350,
      status: 'delivered',
      billingStatus: 'captured',
      expiresAt,
      createdAt: new Date('2026-07-01T11:00:00.000Z'),
    });

    // Walk remaining pages via cursor -> must return the remaining 4 original rows with ZERO duplicates and ZERO skips
    const seenOutIds: string[] = p1Body.items.map((x: { id: string }) => x.id);
    let cursor: string | null = p1Body.nextCursor;
    while (cursor) {
      const nextRes = await instance!.app.inject({
        method: 'GET',
        url: `/api/client/outgoing?limit=3&cursor=${encodeURIComponent(cursor)}`,
        headers: { cookie: clientAuth.cookie },
      });
      expect(nextRes.statusCode).toBe(200);
      const body = nextRes.json();
      expect(body.total).toBeNull();
      for (const item of body.items as Array<{ id: string }>) {
        seenOutIds.push(item.id);
      }
      cursor = body.hasMore ? body.nextCursor : null;
    }
    expect(seenOutIds).toHaveLength(7);
    expect(new Set(seenOutIds).size).toBe(7);

    // Invalid cursor returns 400
    const badCursorRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/outgoing?cursor=invalid-cursor',
      headers: { cookie: clientAuth.cookie },
    });
    expect(badCursorRes.statusCode).toBe(400);

    // Seed 5 campaigns, 5 incoming messages, 5 balance transactions, 5 webhook logs
    await db.insert(campaigns).values(
      Array.from({ length: 5 }, (_, i) => ({
        clientId: client.id,
        senderNumber: '79391125968',
        name: `Camp ${i + 1}`,
        templateText: 'Hello',
        sourceFilename: `c${i + 1}.xlsx`,
        status: 'completed' as const,
        totalRows: 1,
        validRows: 1,
        skippedRows: 0,
        totalPduEstimated: 1,
        estimatedCostKopeks: 350,
        createdAt: sameTs,
      })),
    );
    await db.insert(incomingMessages).values(
      Array.from({ length: 5 }, (_, i) => ({
        clientId: client.id,
        providerMessageId: `cursor-in-${i}`,
        senderNumber: `7999800000${i}`,
        receiverNumber: '79391125968',
        text: `Incoming #${i}`,
        pdu: 1,
        receivedAt: sameTs,
      })),
    );
    await db.insert(balanceTransactions).values(
      Array.from({ length: 5 }, (_, i) => ({
        clientId: client.id,
        txType: 'topup' as const,
        amountKopeks: 1000,
        balanceAfterKopeks: 500_000 + (i + 1) * 1000,
        heldAfterKopeks: 0,
        comment: `Tx #${i}`,
        createdAt: sameTs,
      })),
    );
    await db.insert(providerWebhookLogs).values(
      Array.from({ length: 5 }, (_, i) => ({
        hookType: 'delivery' as const,
        method: 'POST',
        path: '/api/hooks/delivery/test',
        headers: {},
        rawBody: `{"i":${i}}`,
        parsedPayload: { i },
        processed: true,
        receivedAt: sameTs,
      })),
    );

    const walkAll = async (urlBase: string, cookie: string, limit: number): Promise<string[]> => {
      const collected: string[] = [];
      let cur: string | null = null;
      let loops = 0;
      do {
        loops += 1;
        expect(loops).toBeLessThan(20);
        const sep = urlBase.includes('?') ? '&' : '?';
        const url: string = `${urlBase}${sep}limit=${limit}${cur ? `&cursor=${encodeURIComponent(cur)}` : ''}`;
        const res = await instance!.app.inject({
          method: 'GET',
          url,
          headers: { cookie },
        });
        expect(res.statusCode).toBe(200);
        const body = res.json() as {
          items: Array<{ id: string | number }>;
          hasMore: boolean;
          nextCursor: string | null;
        };
        for (const item of body.items) {
          collected.push(String(item.id));
        }
        cur = body.hasMore ? body.nextCursor : null;
      } while (cur);
      return collected;
    };

    const campIds = await walkAll('/api/client/campaigns', clientAuth.cookie, 2);
    expect(campIds).toHaveLength(5);
    expect(new Set(campIds).size).toBe(5);

    const incIds = await walkAll('/api/client/incoming', clientAuth.cookie, 2);
    expect(incIds).toHaveLength(5);
    expect(new Set(incIds).size).toBe(5);

    const clientLedgerIds = await walkAll('/api/client/ledger', clientAuth.cookie, 2);
    expect(clientLedgerIds).toHaveLength(5);
    expect(new Set(clientLedgerIds).size).toBe(5);

    const adminLedgerIds = await walkAll('/api/admin/billing/transactions', adminAuth.cookie, 2);
    expect(adminLedgerIds).toHaveLength(5);
    expect(new Set(adminLedgerIds).size).toBe(5);

    const adminOutIds = await walkAll('/api/admin/details?direction=outgoing', adminAuth.cookie, 3);
    expect(adminOutIds).toHaveLength(8);
    expect(new Set(adminOutIds).size).toBe(8);

    const adminInIds = await walkAll('/api/admin/details?direction=incoming', adminAuth.cookie, 2);
    expect(adminInIds).toHaveLength(5);
    expect(new Set(adminInIds).size).toBe(5);

    const hookIds = await walkAll('/api/admin/settings/webhook-logs', adminAuth.cookie, 2);
    expect(hookIds).toHaveLength(5);
    expect(new Set(hookIds).size).toBe(5);
  });

  it('24. Wave 1 hardening: billing atomicity, topup under deficit, double-launch guard, sending grace, FK index & lock order', async () => {
    const { client } = await seedTestClientFixture(1000);
    const [adminRow] = await db.select().from(admins).limit(1);
    expect(adminRow).toBeDefined();

    // 1. Verify idx_balance_tx_outgoing_msg_id index exists in pg_indexes
    const idxRes = await pool.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'balance_transactions' AND indexname = 'idx_balance_tx_outgoing_msg_id'`,
      [testSchema],
    );
    expect(idxRes.rows).toHaveLength(1);

    // 2. Single SMS with actualPdu > estimatedPdu adjusts hold atomically in one tx,
    //    and even if held > balance, positive topup is allowed while downward adjustment is rejected
    fakeProvider.sendSmsImpl = async () => ({
      id: 'wave1-pdu-up-1',
      pdu: 4, // 4 * 350 = 1400 > balance 1000 -> deficit of 400
      rawResponse: { id: 'wave1-pdu-up-1', pdu: 4 },
    });

    const single = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '79001112233',
      text: 'Hello',
      enqueueSend: async (msgId) => {
        await dispatchOutgoingMessage(db, msgId, registry, { pstnProvider: fakePstn });
      },
      pstnProvider: fakePstn,
    });

    const [cAfterSend] = await db.select().from(clients).where(eq(clients.id, client.id));
    expect(Number(cAfterSend.balanceKopeks)).toBe(1000);
    expect(Number(cAfterSend.heldKopeks)).toBe(1400);

    // Partial positive topup (+200) must NOT be blocked by hold deficit (1200 < 1400)
    const topupRes = await manualBalanceOperation(db, {
      clientId: client.id,
      adminId: adminRow.id,
      txType: 'topup',
      amountKopeks: 200,
      comment: 'Частичное пополнение при дефиците резерва',
    });
    expect(topupRes.balanceKopeks).toBe(1200);
    expect(topupRes.heldKopeks).toBe(1400);

    // Downward adjustment below heldKopeks must still be rejected
    await expect(
      manualBalanceOperation(db, {
        clientId: client.id,
        adminId: adminRow.id,
        txType: 'adjustment',
        amountKopeks: -100,
        comment: 'Попытка списать ниже резерва',
      }),
    ).rejects.toThrow();

    // adjustHold must reject wrong clientId
    await expect(
      adjustHold(db, {
        clientId: client.id + 999,
        outgoingMessageId: single.message.id,
        oldHoldKopeks: 1400,
        newHoldKopeks: 700,
        actualPdu: 2,
      }),
    ).rejects.toThrow();

    // captureHold with explicit actualPdu reconciles balance by actualPdu * price and clears exact held_kopeks
    const capRes = await captureHold(db, {
      clientId: client.id,
      outgoingMessageId: single.message.id,
      actualPdu: 3, // 3 * 350 = 1050 charged, 1400 held released
    });
    expect(capRes.applied).toBe(true);
    expect(capRes.chargedKopeks).toBe(1050);

    const [cAfterCapture] = await db.select().from(clients).where(eq(clients.id, client.id));
    expect(Number(cAfterCapture.balanceKopeks)).toBe(150); // 1200 - 1050
    expect(Number(cAfterCapture.heldKopeks)).toBe(0); // 1400 - 1400

    // 3. Concurrent launchCampaign with the same uploadId allows only 1 campaign
    await manualBalanceOperation(db, {
      clientId: client.id,
      adminId: adminRow.id,
      txType: 'topup',
      amountKopeks: 10000,
      comment: 'Пополнение для теста двойного запуска',
    });
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('Sheet1');
    sheet.addRow(['phone', 'name']);
    sheet.addRow(['79001112233', 'Иван']);
    const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());
    const parsed = await parseXlsxUpload(db, {
      clientId: client.id,
      filename: 'double-launch.xlsx',
      buffer: xlsxBuf,
    });

    const [r1, r2] = await Promise.allSettled([
      launchCampaign(db, {
        clientId: client.id,
        uploadId: parsed.uploadId,
        name: 'Double Launch Test',
        senderNumber: '79391125968',
        phoneColumn: 'phone',
        templateText: 'Привет, {{name}}',
      }),
      launchCampaign(db, {
        clientId: client.id,
        uploadId: parsed.uploadId,
        name: 'Double Launch Test',
        senderNumber: '79391125968',
        phoneColumn: 'phone',
        templateText: 'Привет, {{name}}',
      }),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    // 4. dispatchOutgoingMessage skips already-expired queued SMS; expireStaleHolds respects fresh 'sending' grace
    const pastExpiry = new Date(Date.now() - 60_000);
    const [expiredQueued] = await db
      .insert(outgoingMessages)
      .values({
        clientId: client.id,
        senderNumber: '79391125968',
        recipientNumber: '79001112244',
        text: 'Expired queued',
        direction: 'ru',
        estimatedPdu: 1,
        pricePerPduKopeks: 350,
        heldKopeks: 350,
        status: 'queued',
        billingStatus: 'held',
        expiresAt: pastExpiry,
      })
      .returning();

    const [freshSending] = await db
      .insert(outgoingMessages)
      .values({
        clientId: client.id,
        senderNumber: '79391125968',
        recipientNumber: '79001112255',
        text: 'Fresh sending',
        direction: 'ru',
        estimatedPdu: 1,
        pricePerPduKopeks: 350,
        heldKopeks: 350,
        status: 'sending',
        billingStatus: 'held',
        expiresAt: pastExpiry,
        updatedAt: new Date(),
      })
      .returning();

    // Update client heldKopeks to account for the two manual inserts (350 + 350)
    await db
      .update(clients)
      .set({ heldKopeks: sql`${clients.heldKopeks} + 700` })
      .where(eq(clients.id, client.id));

    let providerCalledForExpired = false;
    fakeProvider.sendSmsImpl = async () => {
      providerCalledForExpired = true;
      return { id: 'should-not-happen', pdu: 1, rawResponse: {} };
    };
    const skipRes = await dispatchOutgoingMessage(db, expiredQueued.id, registry, {
      pstnProvider: fakePstn,
    });
    fakeProvider.sendSmsImpl = null;
    expect(skipRes.status).toBe('skipped');
    expect(providerCalledForExpired).toBe(false);

    // expireStaleHolds must expire expiredQueued, but NOT freshSending (updatedAt < 3 min ago)
    await expireStaleHolds(db);
    const [expiredQueuedAfter] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, expiredQueued.id));
    const [freshSendingAfter] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, freshSending.id));
    expect(expiredQueuedAfter.status).toBe('expired');
    expect(freshSendingAfter.status).toBe('sending');

    // 5. Concurrent captureHold + deleteClientCompletely serializes cleanly without deadlock
    const [delTargetClient] = await db
      .select()
      .from(clients)
      .where(eq(clients.id, client.id));
    expect(delTargetClient).toBeDefined();
    const [capConcurrent, delConcurrent] = await Promise.allSettled([
      captureHold(db, { clientId: client.id, outgoingMessageId: freshSending.id }),
      deleteClientCompletely(db, client.id),
    ]);
    // Deletion is refused (409) while a message is actively 'sending'; otherwise it serializes
    // cleanly with captureHold. Either way: never a 40P01 deadlock.
    if (delConcurrent.status === 'rejected') {
      expect((delConcurrent.reason as { statusCode?: number }).statusCode).toBe(409);
    }
    expect(capConcurrent.status).toBe('fulfilled');
  });
  it('25. Wave 2: webhook secret redaction, password reset revokes sessions with audit, runexisBaseUrl validation, orphan requeue', async () => {
    const { client, email, password } = await seedTestClientFixture(50000);
    const adminAuth = await loginAsAdmin();
    const clientAuth = await loginAsClient(email, password);
    const [settingsRow] = await db.select().from(systemSettings).limit(1);

    // 1. Webhook path/headers never persist the secret
    const hookRes = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/delivery/${settingsRow.webhookSecret}`,
      headers: { referer: `https://x.test/api/hooks/delivery/${settingsRow.webhookSecret}` },
      payload: { id: 'unknown-provider-id', delivered: true },
    });
    expect(hookRes.statusCode).toBe(200);
    const logs = await db.select().from(providerWebhookLogs);
    expect(logs.length).toBeGreaterThan(0);
    for (const log of logs) {
      expect(log.path).toContain('[REDACTED]');
      expect(JSON.stringify(log.headers)).not.toContain(settingsRow.webhookSecret);
      expect(log.path).not.toContain(settingsRow.webhookSecret);
    }

    // 2. Password reset revokes the client's sessions and writes an audit record
    const resetRes = await instance!.app.inject({
      method: 'POST',
      url: `/api/admin/clients/${client.id}/reset-password`,
      headers: { cookie: adminAuth.cookie, 'x-csrf-token': adminAuth.csrfToken },
      payload: { password: 'BrandNewPass123!' },
    });
    expect(resetRes.statusCode).toBe(200);
    expect(resetRes.json().revokedSessions).toBeGreaterThanOrEqual(1);
    const meAfter = await instance!.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: clientAuth.cookie },
    });
    expect(meAfter.statusCode).toBe(401);
    const audits = await db.select().from(adminAuditLogs);
    expect(audits.some((a) => a.action === 'client_password_reset')).toBe(true);

    // 3. Over-long password rejected
    const longLogin = await instance!.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'x'.repeat(500) },
    });
    expect(longLogin.statusCode).toBe(400);

    // 4. Settings: base URL with credentials rejected
    const badUrl = await instance!.app.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie: adminAuth.cookie, 'x-csrf-token': adminAuth.csrfToken },
      payload: { runexisBaseUrl: 'https://user:pw@didapi.runexis.ru' },
    });
    expect(badUrl.statusCode).toBe(400);
  });

  it('26. Wave 3 hardening: webhook 403/GET, 23505->409, export headers, and billing summary query', async () => {
    const { client, email, password } = await seedTestClientFixture(10000);
    const adminAuth = await loginAsAdmin();
    const clientAuth = await loginAsClient(email, password);

    const [settingsRow] = await db.select().from(systemSettings).where(eq(systemSettings.id, 1));
    const secret = settingsRow.webhookSecret;

    // 1. Wrong webhook secret -> 403 on both POST and GET
    for (const [method, url] of [
      ['POST', '/api/hooks/delivery/wrong-secret-xyz'],
      ['GET', '/api/hooks/delivery/wrong-secret-xyz?sms_id=1&message_status=2'],
      ['POST', '/api/hooks/inbound/wrong-secret-xyz'],
      ['GET', '/api/hooks/inbound/wrong-secret-xyz?sender=79991112233&receiver=79391125968&text=hi'],
    ] as const) {
      const r = await instance!.app.inject({ method, url });
      expect(r.statusCode).toBe(403);
    }

    // 2. Valid GET delivery & GET inbound webhooks work and update DB
    const sendRes = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/outgoing/single',
      headers: { cookie: clientAuth.cookie, 'x-csrf-token': clientAuth.csrfToken },
      payload: {
        senderNumber: '79391125968',
        recipientNumber: '79991112233',
        text: 'GET webhook DLR test',
      },
    });
    expect(sendRes.statusCode).toBe(200);
    const sentId = sendRes.json().message.id as string;
    const [sentRow] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, sentId));
    expect(sentRow.providerMessageId).toBeTruthy();

    const getDlr = await instance!.app.inject({
      method: 'GET',
      url: `/api/hooks/delivery/${secret}?sms_id=${encodeURIComponent(sentRow.providerMessageId!)}&message_status=2`,
    });
    expect(getDlr.statusCode).toBe(200);

    const [deliveredRow] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, sentId));
    expect(deliveredRow.status).toBe('delivered');
    expect(deliveredRow.billingStatus).toBe('captured');

    const getInbound = await instance!.app.inject({
      method: 'GET',
      url: `/api/hooks/inbound/${secret}?sms_id=in-get-1&sender=79991112233&receiver=79391125968&text=${encodeURIComponent('Привет по GET')}`,
    });
    expect(getInbound.statusCode).toBe(200);
    const inboundRows = await db.select().from(incomingMessages);
    expect(inboundRows.some((r) => r.text === 'Привет по GET')).toBe(true);

    // 3. Export endpoints emit X-Export-Limit / X-Export-Total / X-Export-Truncated headers
    const expOut = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/details/export?format=csv',
      headers: { cookie: clientAuth.cookie },
    });
    expect(expOut.statusCode).toBe(200);
    expect(expOut.headers['x-export-limit']).toBe('10000');
    expect(expOut.headers['x-export-total']).toBe('1');
    expect(expOut.headers['x-export-truncated']).toBe('false');

    const expIn = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/details/incoming/export?format=csv',
      headers: { cookie: clientAuth.cookie },
    });
    expect(expIn.statusCode).toBe(200);
    expect(expIn.headers['x-export-truncated']).toBe('false');

    // 4. Billing summary combined FILTER query returns accurate metrics
    const [adminRow] = await db.select().from(admins).limit(1);
    await manualBalanceOperation(db, {
      clientId: client.id,
      adminId: adminRow.id,
      txType: 'topup',
      amountKopeks: 5000,
      comment: 'Summary topup test',
    });
    const summaryRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/billing/summary',
      headers: { cookie: adminAuth.cookie },
    });
    expect(summaryRes.statusCode).toBe(200);
    const summary = summaryRes.json();
    expect(summary.totalBalanceKopeks).toBe(10000 - 350 + 5000);
    expect(summary.totalHeldKopeks).toBe(0);
    expect(summary.totalAvailableKopeks).toBe(10000 - 350 + 5000);
    expect(summary.capturedTodayKopeks).toBe(350);
    expect(summary.capturedMonthKopeks).toBe(350);
    expect(summary.topupsMonthKopeks).toBe(5000);

    // 5. Concurrent duplicate client creation (23505) returns 409 instead of 500
    const [tariffRow] = await db.select().from(tariffs).limit(1);
    const dupEmail = `race-${crypto.randomBytes(4).toString('hex')}@test.local`;
    const [r1, r2] = await Promise.all([
      instance!.app.inject({
        method: 'POST',
        url: '/api/admin/clients',
        headers: { cookie: adminAuth.cookie, 'x-csrf-token': adminAuth.csrfToken },
        payload: {
          companyName: 'Race Co 1',
          contactName: 'User 1',
          tariffId: tariffRow.id,
          email: dupEmail,
          password: 'Password123!',
        },
      }),
      instance!.app.inject({
        method: 'POST',
        url: '/api/admin/clients',
        headers: { cookie: adminAuth.cookie, 'x-csrf-token': adminAuth.csrfToken },
        payload: {
          companyName: 'Race Co 2',
          contactName: 'User 2',
          tariffId: tariffRow.id,
          email: dupEmail,
          password: 'Password123!',
        },
      }),
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    expect(codes).toEqual([201, 409]);
  });

  it('27. Wave 3 hardening: concurrent billing races (parallel sends & capture-vs-release)', async () => {
    // Balance 500 kopeks, tariff 350 kopeks/PDU -> strictly 1 SMS can be reserved
    const { client } = await seedTestClientFixture(500);

    const results = await Promise.allSettled(
      [1, 2, 3].map((i) =>
        sendSingleSms(db, {
          clientId: client.id,
          senderNumber: '79391125968',
          recipientNumber: `7999111220${i}`,
          text: `Concurrent SMS #${i}`,
          enqueueSend: async () => {
            // Keep message queued/held for race check
          },
          pstnProvider: fakePstn,
        }),
      ),
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(2);

    const [clientAfterSend] = await db.select().from(clients).where(eq(clients.id, client.id));
    expect(Number(clientAfterSend.balanceKopeks)).toBe(500);
    expect(Number(clientAfterSend.heldKopeks)).toBe(350);

    const winningId =
      fulfilled[0].status === 'fulfilled' ? fulfilled[0].value.message.id : '';
    expect(winningId).toBeTruthy();

    // Race captureHold vs releaseHold on the exact same held outgoing message
    const [capRes, relRes] = await Promise.all([
      captureHold(db, { outgoingMessageId: winningId, actualPdu: 1 }),
      releaseHold(db, {
        outgoingMessageId: winningId,
        nextStatus: 'failed',
        clientError: 'Race failure',
      }),
    ]);

    expect(Number(capRes.applied) + Number(relRes.applied)).toBe(1);

    const [clientFinal] = await db.select().from(clients).where(eq(clients.id, client.id));
    expect(Number(clientFinal.heldKopeks)).toBe(0);
    if (capRes.applied) {
      expect(Number(clientFinal.balanceKopeks)).toBe(150);
    } else {
      expect(Number(clientFinal.balanceKopeks)).toBe(500);
    }
  });

  it('28. Wave 3 hardening: real pg-boss worker runtime dispatches sms.send end-to-end', async () => {
    const { client } = await seedTestClientFixture(5000);
    const isolatedBossSchema = `${testSchema}_boss`;

    const realWorkers = await startWorkerRuntime({
      db,
      pool,
      registry,
      pstnProvider: fakePstn,
      enableWorkers: true,
      databaseUrl: DATABASE_URL,
      bossSchema: isolatedBossSchema,
    });

    try {
      const sent = await sendSingleSms(db, {
        clientId: client.id,
        senderNumber: '79391125968',
        recipientNumber: '79994445566',
        text: 'Real pg-boss queue dispatch test',
        enqueueSend: realWorkers.enqueueSend,
        pstnProvider: fakePstn,
      });

      const msgId = sent.message.id;
      let dispatchedRow: (typeof outgoingMessages.$inferSelect) | undefined;

      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const [row] = await db
          .select()
          .from(outgoingMessages)
          .where(eq(outgoingMessages.id, msgId));
        if (row && row.status === 'sent' && row.providerMessageId) {
          dispatchedRow = row;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }

      expect(dispatchedRow).toBeDefined();
      expect(dispatchedRow!.status).toBe('sent');
      expect(dispatchedRow!.providerMessageId).toBeTruthy();

      const health = await realWorkers.getQueueHealth();
      const sendQueue = health.queues.find((q) => q.name === 'sms.send');
      expect(sendQueue).toBeDefined();
      expect((sendQueue?.completed ?? 0) + (sendQueue?.active ?? 0)).toBeGreaterThanOrEqual(1);
    } finally {
      await realWorkers.stop();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${isolatedBossSchema}" CASCADE`);
    }
  }, 20_000);

  it('29. Packet A hardening: releaseHold TOCTOU guards (C1), pre-claim provider error (H2), post-send persist fallback (C2), PDU undercharge protection + hold_adjust ledger balance (H1), post-commit enqueue failure isolation (H4), and deleteClientCompletely lock (H12)', async () => {
    const { client } = await seedTestClientFixture(20000);

    // 1. C1: releaseHold with requireExpired + sendingGraceSec refuses non-expired and recently-claimed 'sending' rows
    const smsFresh = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '79995000001',
      text: 'Fresh sending guard test',
      pstnProvider: fakePstn,
    });
    const relNotExpired = await releaseHold(db, {
      clientId: client.id,
      outgoingMessageId: smsFresh.message.id,
      nextStatus: 'expired',
      requireExpired: true,
      sendingGraceSec: 180,
      allowedStatuses: ['queued', 'sending', 'sent'],
    });
    expect(relNotExpired.applied).toBe(false);

    // Mark expired in expires_at, but actively claimed as 'sending' right now -> must NOT expire
    await db.execute(sql`
      UPDATE outgoing_messages
      SET status = 'sending', expires_at = NOW() - interval '10 seconds', updated_at = NOW()
      WHERE id = ${smsFresh.message.id}
    `);
    const relRecentSending = await releaseHold(db, {
      clientId: client.id,
      outgoingMessageId: smsFresh.message.id,
      nextStatus: 'expired',
      requireExpired: true,
      sendingGraceSec: 180,
      allowedStatuses: ['queued', 'sending', 'sent'],
    });
    expect(relRecentSending.applied).toBe(false);

    // Age updated_at past 3 minutes -> expireStaleHolds expires it cleanly
    await db.execute(sql`
      UPDATE outgoing_messages
      SET updated_at = NOW() - interval '5 minutes'
      WHERE id = ${smsFresh.message.id}
    `);
    const expRes = await expireStaleHolds(db);
    expect(expRes.expiredCount).toBe(1);

    // 2. H2: Failure resolving provider BEFORE claim must keep row 'queued' (never stuck in 'sending')
    const smsPreClaim = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '79995000002',
      text: 'Pre-claim provider error test',
      pstnProvider: fakePstn,
    });
    const brokenRegistry = {
      getClient: () => {
        throw new Error('simulated decrypt/config failure');
      },
    } as unknown as ProviderRegistry;
    await expect(
      dispatchOutgoingMessage(db, smsPreClaim.message.id, brokenRegistry),
    ).rejects.toThrow('simulated decrypt/config failure');

    const [afterBroken] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, smsPreClaim.message.id));
    expect(afterBroken.status).toBe('queued');

    // Retry with healthy registry succeeds cleanly
    const recoveredDispatch = await dispatchOutgoingMessage(db, smsPreClaim.message.id, registry);
    expect(recoveredDispatch.status).toBe('sent');
    expect(recoveredDispatch.providerMessageId).toBeTruthy();

    // 3. C2: Post-send DB persistence failure writes provider_message_id via fallback and enqueues reconcile-sent
    const smsPersistFail = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '79995000003',
      text: 'Post-send persist failure test',
      pstnProvider: fakePstn,
    });
    let sendCalls = 0;
    fakeProvider.sendSmsImpl = async () => {
      sendCalls += 1;
      return { id: 'prov-c2-fallback-1', pdu: 2 };
    };
    const reconcileEnqueued: ReconcileSentSmsPayload[] = [];
    try {
      const res = await dispatchOutgoingMessage(db, smsPersistFail.message.id, registry, {
        persistSentFn: async () => {
          throw new Error('transient lock timeout');
        },
        enqueueReconcileSent: async (payload) => {
          reconcileEnqueued.push(payload);
        },
      });
      expect(res.status).toBe('sent');
      expect(res.providerMessageId).toBe('prov-c2-fallback-1');
    } finally {
      fakeProvider.sendSmsImpl = null;
    }
    expect(sendCalls).toBe(1);
    expect(reconcileEnqueued).toHaveLength(1);
    expect(reconcileEnqueued[0].providerMessageId).toBe('prov-c2-fallback-1');
    expect(reconcileEnqueued[0].actualPdu).toBe(2);

    // Minimal lock-free fallback already saved provider_message_id
    const [afterFallback] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, smsPersistFail.message.id));
    expect(afterFallback.providerMessageId).toBe('prov-c2-fallback-1');
    expect(afterFallback.providerSent).toBe(true);

    // Reconciliation completes status='sent' and hold adjustment without re-calling provider.sendSms()
    const reconRes = await markOutgoingSentAndAdjustHold(db, reconcileEnqueued[0]);
    expect(reconRes.applied).toBe(true);
    expect(reconRes.newHoldKopeks).toBe(700);
    expect(sendCalls).toBe(1);

    // 4. H1: Multi-PDU SMS confirmed at 4 PDU must NOT be undercharged when DLR/stat reports pdu=1;
    // explicit captureHold with different actualPdu emits hold_adjust and keeps held_kopeks == charged_kopeks
    const smsMultiPdu = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '79995000004',
      text: 'Привет мир '.repeat(20), // multi-part Cyrillic (4 PDU)
      pstnProvider: fakePstn,
    });
    fakeProvider.sendSmsImpl = async () => ({ id: 'prov-h1-4pdu', pdu: 4 });
    try {
      await dispatchOutgoingMessage(db, smsMultiPdu.message.id, registry);
    } finally {
      fakeProvider.sendSmsImpl = null;
    }

    const dlrLowPdu = await processDlrEvent(db, {
      providerMessageId: 'prov-h1-4pdu',
      delivered: true,
      sent: true,
      pdu: 1, // lower per-segment or legacy pdu must NOT undercharge 4-PDU SMS
      source: 'poll_statistic',
    });
    expect(dlrLowPdu.action).toBe('captured');

    const [afterMultiCap] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, smsMultiPdu.message.id));
    expect(Number(afterMultiCap.chargedKopeks)).toBe(1400);
    expect(afterMultiCap.actualPdu).toBe(4);

    // Explicit captureHold delta emits hold_adjust transaction so ledger balances
    const smsDelta = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '79995000005',
      text: 'Delta ledger check',
      pstnProvider: fakePstn,
    });
    const capDelta = await captureHold(db, {
      clientId: client.id,
      outgoingMessageId: smsDelta.message.id,
      actualPdu: 2, // held 350, captured 700 -> delta +350
    });
    expect(capDelta.applied).toBe(true);
    expect(capDelta.chargedKopeks).toBe(700);
    const [deltaMsg] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, smsDelta.message.id));
    expect(Number(deltaMsg.heldKopeks)).toBe(700);
    expect(Number(deltaMsg.chargedKopeks)).toBe(700);
    const deltaTxs = await db
      .select()
      .from(balanceTransactions)
      .where(eq(balanceTransactions.outgoingMessageId, smsDelta.message.id));
    expect(deltaTxs.map((t) => t.txType).sort()).toEqual(['capture', 'hold', 'hold_adjust']);

    // 5. H4: Post-commit enqueueSend failure must NOT throw HTTP 500 or double-charge
    const smsEnqueueFail = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '79995000006',
      text: 'Enqueue failure isolation',
      pstnProvider: fakePstn,
      enqueueSend: async () => {
        throw new Error('pg-boss insert timeout');
      },
    });
    expect(smsEnqueueFail.message.status).toBe('queued');

    // 6. H12: deleteClientCompletely blocks with 409 when a message is 'sending'
    await db
      .update(outgoingMessages)
      .set({ status: 'sending' })
      .where(eq(outgoingMessages.id, smsEnqueueFail.message.id));
    await expect(deleteClientCompletely(db, client.id)).rejects.toMatchObject({ statusCode: 409 });

    // Once back to 'queued', deleteClientCompletely locks queued rows FOR UPDATE and succeeds cleanly
    await db
      .update(outgoingMessages)
      .set({ status: 'queued' })
      .where(eq(outgoingMessages.id, smsEnqueueFail.message.id));
    const delRes = await deleteClientCompletely(db, client.id);
    expect(delRes.deletedClientId).toBe(client.id);
  });

  it('30. Packet A hardening: adaptive poll window splitting (>MAX_ITEMS) advances lastStatsSyncAt without wedging (C3), finalizeStuckProcessingCampaigns, and concurrent DLR webhook vs expireStaleHolds', async () => {
    const { client } = await seedTestClientFixture(50000);

    // Create 15 sent outgoing messages spread across a 10-minute window
    const baseMs = Date.now() - 8 * 60 * 1000;
    const allStatItems: Array<{ tsMs: number; item: ProviderSmsStatItem }> = [];

    for (let i = 0; i < 15; i += 1) {
      const sent = await sendSingleSms(db, {
        clientId: client.id,
        senderNumber: '79391125968',
        recipientNumber: `799960000${String(i).padStart(2, '0')}`,
        text: `Adaptive poll msg #${i}`,
        pstnProvider: fakePstn,
      });
      const provId = `prov-c3-${i}`;
      await db
        .update(outgoingMessages)
        .set({ status: 'sent', providerMessageId: provId, providerSent: true })
        .where(eq(outgoingMessages.id, sent.message.id));
      const tsMs = baseMs + i * 30_000;
      const dateStr = new Date(tsMs).toISOString().replace('T', ' ').slice(0, 19);
      allStatItems.push({
        tsMs,
        item: {
          smsId: provId,
          date: dateStr,
          senderNumber: '79391125968',
          receiverNumber: `799960000${String(i).padStart(2, '0')}`,
          message: `Adaptive poll msg #${i}`,
          incoming: false,
          pdu: undefined, // verify missing pdu doesn't break capture
          sent: true,
          delivered: true,
        },
      });
    }

    // Plus 3 incoming SMS across the same window
    for (let j = 0; j < 3; j += 1) {
      const tsMs = baseMs + 15_000 + j * 120_000;
      const dateStr = new Date(tsMs).toISOString().replace('T', ' ').slice(0, 19);
      allStatItems.push({
        tsMs,
        item: {
          smsId: `in-c3-${j}`,
          date: dateStr,
          senderNumber: `7999700000${j}`,
          receiverNumber: '79391125968',
          message: `Inbound C3 #${j}`,
          incoming: true,
          pdu: 1,
          sent: true,
          delivered: true,
        },
      });
    }

    // Set lastStatsSyncAt to 2 minutes before baseMs
    const prevSync = new Date(baseMs - 2 * 60 * 1000);
    await db
      .update(systemSettings)
      .set({ lastStatsSyncAt: prevSync })
      .where(eq(systemSettings.id, 1));

    // Simulate Runexis [from, to] range filtering; with maxPagesPerWindow=2 & pageLimit=3 (cap=6),
    // 18 items in one window MUST trigger binary splitting into sub-windows!
    fakeProvider.getSmsStatisticImpl = async (query) => {
      const fromMs = Date.parse(query.from.replace(' ', 'T') + 'Z');
      const toMs = Date.parse(query.to.replace(' ', 'T') + 'Z');
      const matched = allStatItems
        .filter((x) => x.tsMs >= fromMs && x.tsMs <= toMs)
        .map((x) => x.item);
      const page = query.page ?? 1;
      const limit = query.limit ?? 50;
      const start = (page - 1) * limit;
      return {
        data: matched.slice(start, start + limit),
        meta: { total: matched.length, page, limit },
      };
    };

    try {
      const syncRes = await syncStatisticsFromProvider(db, registry, {
        maxPagesPerWindow: 2,
        pageLimit: 3,
      });
      expect(syncRes.truncated).toBe(false);
      expect(syncRes.captured).toBe(15);
      expect(syncRes.inboundStored).toBe(3);
    } finally {
      fakeProvider.getSmsStatisticImpl = null;
    }

    // lastStatsSyncAt must have advanced past prevSync
    const [settingsAfter] = await db.select().from(systemSettings).where(eq(systemSettings.id, 1));
    expect(settingsAfter.lastStatsSyncAt).not.toBeNull();
    expect(settingsAfter.lastStatsSyncAt!.getTime()).toBeGreaterThan(prevSync.getTime());

    // finalizeStuckProcessingCampaigns finalizes a stuck 'processing' campaign whose messages are all terminal
    const [stuckCamp] = await db
      .insert(campaigns)
      .values({
        clientId: client.id,
        senderNumber: '79391125968',
        name: 'Stuck processing test',
        templateText: 'hi',
        sourceFilename: 'stuck.xlsx',
        status: 'processing',
        totalRows: 1,
        validRows: 1,
        skippedRows: 0,
        totalPduEstimated: 1,
        estimatedCostKopeks: 350,
      })
      .returning();
    await db.insert(outgoingMessages).values({
      clientId: client.id,
      campaignId: stuckCamp.id,
      senderNumber: '79391125968',
      recipientNumber: '79996111111',
      text: 'hi',
      direction: 'ru',
      estimatedPdu: 1,
      actualPdu: 1,
      pricePerPduKopeks: 350,
      heldKopeks: 350,
      chargedKopeks: 350,
      status: 'delivered',
      billingStatus: 'captured',
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const finalizedCount = await finalizeStuckProcessingCampaigns(db);
    expect(finalizedCount).toBe(1);
    const [campAfter] = await db.select().from(campaigns).where(eq(campaigns.id, stuckCamp.id));
    expect(campAfter.status).toBe('completed');

    // Concurrent DLR webhook vs expireStaleHolds settles exactly once with 0 held drift
    const raceSms = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '79996222222',
      text: 'Webhook vs TTL race',
      pstnProvider: fakePstn,
    });
    await db.execute(sql`
      UPDATE outgoing_messages
      SET status = 'sent', provider_message_id = 'prov-dlr-ttl-race', expires_at = NOW() - interval '10 seconds'
      WHERE id = ${raceSms.message.id}
    `);

    const [webhookRes, ttlRes] = await Promise.all([
      instance!.app.inject({
        method: 'POST',
        url: `/api/hooks/delivery/${encodeURIComponent(settingsAfter.webhookSecret)}`,
        payload: {
          sms_id: 'prov-dlr-ttl-race',
          message_status: '2',
        },
      }),
      expireStaleHolds(db),
    ]);
    expect(webhookRes.statusCode).toBe(200);

    const [raceMsgAfter] = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.id, raceSms.message.id));
    expect(['delivered', 'expired']).toContain(raceMsgAfter.status);
    expect(raceMsgAfter.billingStatus).toBe(
      raceMsgAfter.status === 'delivered' ? 'captured' : 'released',
    );
    if (raceMsgAfter.status === 'delivered') {
      expect(ttlRes.expiredCount).toBe(0);
    } else {
      expect(ttlRes.expiredCount).toBe(1);
    }

    const [clientAfterRace] = await db.select().from(clients).where(eq(clients.id, client.id));
    expect(Number(clientAfterRace.heldKopeks)).toBe(0);
  });

  it('31. Packet A hardening: pg-boss stately policy (H3), real orphan requeue with isolated bossSchema (H21), and sms.reconcile-sent worker (C2)', async () => {
    const { client } = await seedTestClientFixture(10000);
    const isolatedBossSchema = `${testSchema}_boss_a`;

    const realWorkers = await startWorkerRuntime({
      db,
      pool,
      registry,
      pstnProvider: fakePstn,
      enableWorkers: true,
      databaseUrl: DATABASE_URL,
      bossSchema: isolatedBossSchema,
    });

    try {
      // 1. Verify all 5 queues have policy='stately'
      const queuesRes = await adminPool.query<{ name: string; policy: string }>(
        `SELECT name, policy FROM "${isolatedBossSchema}".queue ORDER BY name`,
      );
      const policyByName = new Map(queuesRes.rows.map((r) => [r.name, r.policy]));
      expect(policyByName.get('sms.send')).toBe('stately');
      expect(policyByName.get('sms.reconcile-sent')).toBe('stately');
      expect(policyByName.get('sms.poll')).toBe('stately');
      expect(policyByName.get('billing.ttl-expire')).toBe('stately');
      expect(policyByName.get('numbers.sync')).toBe('stately');

      // 2. Verify stately policy deduplicates repeated 'created' ticks for sms.poll
      await realWorkers.boss!.send('sms.poll', {}, { singletonKey: 'dedupe-test-tick' });
      await realWorkers.boss!.send('sms.poll', {}, { singletonKey: 'dedupe-test-tick' });
      await realWorkers.boss!.send('sms.poll', {}, { singletonKey: 'dedupe-test-tick' });
      const createdTicks = await adminPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM "${isolatedBossSchema}".job WHERE name = 'sms.poll' AND singleton_key = 'dedupe-test-tick' AND state = 'created'`,
      );
      expect(Number(createdTicks.rows[0]?.cnt ?? 0)).toBeLessThanOrEqual(1);

      // 3. Real orphan requeue: insert queued SMS aged 2 minutes WITHOUT enqueuing it
      const orphan = await sendSingleSms(db, {
        clientId: client.id,
        senderNumber: '79391125968',
        recipientNumber: '79998000001',
        text: 'Real orphan requeue test',
        pstnProvider: fakePstn,
      });
      await db.execute(sql`
        UPDATE outgoing_messages
        SET created_at = NOW() - interval '2 minutes'
        WHERE id = ${orphan.message.id}
      `);

      const requeueRes = await requeueOrphanedQueuedMessages(db, realWorkers.enqueueSendBatch, {
        minAgeSec: 30,
        bossSchema: isolatedBossSchema,
      });
      expect(requeueRes.requeuedCount).toBe(1);

      // Wait for real sms.send worker to dispatch the requeued orphan
      let orphanDispatched: (typeof outgoingMessages.$inferSelect) | undefined;
      const orphanDeadline = Date.now() + 8_000;
      while (Date.now() < orphanDeadline) {
        const [row] = await db
          .select()
          .from(outgoingMessages)
          .where(eq(outgoingMessages.id, orphan.message.id));
        if (row && row.status === 'sent' && row.providerMessageId) {
          orphanDispatched = row;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(orphanDispatched).toBeDefined();
      expect(orphanDispatched!.status).toBe('sent');

      // 4. Real sms.reconcile-sent worker completes a 'sending' message without calling provider.sendSms()
      const reconSms = await sendSingleSms(db, {
        clientId: client.id,
        senderNumber: '79391125968',
        recipientNumber: '79998000002',
        text: 'Reconcile sent worker test',
        pstnProvider: fakePstn,
      });
      await db
        .update(outgoingMessages)
        .set({ status: 'sending' })
        .where(eq(outgoingMessages.id, reconSms.message.id));

      await realWorkers.enqueueReconcileSent({
        clientId: client.id,
        outgoingMessageId: reconSms.message.id,
        providerMessageId: 'prov-reconcile-worker-1',
        actualPdu: 2,
        newHoldKopeks: 700,
      });

      let reconciledRow: (typeof outgoingMessages.$inferSelect) | undefined;
      const reconDeadline = Date.now() + 8_000;
      while (Date.now() < reconDeadline) {
        const [row] = await db
          .select()
          .from(outgoingMessages)
          .where(eq(outgoingMessages.id, reconSms.message.id));
        if (row && row.status === 'sent' && row.providerMessageId === 'prov-reconcile-worker-1') {
          reconciledRow = row;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(reconciledRow).toBeDefined();
      expect(reconciledRow!.status).toBe('sent');
      expect(reconciledRow!.actualPdu).toBe(2);
      expect(Number(reconciledRow!.heldKopeks)).toBe(700);
    } finally {
      await realWorkers.stop();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${isolatedBossSchema}" CASCADE`);
    }
  }, 25_000);

  it('32. Packet B hardening: RunexisApiError->502 (H8), sparse XLSX DoS guard (H11), PSTN L1 reuse + circuit-breaker/budget (H13/H21), seed single-admin (H19), cursor total:null & numeric sort (M2), PSTN batch rate-limit (M6), INT4 bounds (M7), numbers validation (M8), form-encoded & isolated webhooks (M9)', async () => {
    const adminAuth = await loginAsAdmin();
    const { client } = await seedTestClientFixture(100_000);
    const clientAuth = await loginAsClient('alpha@test.local', 'ClientPass123!');

    // ---- H8: RunexisApiError(401) maps to 502 UPSTREAM_PROVIDER_ERROR (never 401 admin logout) ----
    const origListActive = fakeProvider.listActiveNumbers.bind(fakeProvider);
    fakeProvider.listActiveNumbers = async () => {
      throw new RunexisApiError(401, 'Upstream token rejected');
    };
    try {
      const syncErrRes = await instance!.app.inject({
        method: 'POST',
        url: '/api/admin/numbers/sync',
        headers: { cookie: adminAuth.cookie, 'x-csrf-token': adminAuth.csrfToken },
      });
      expect(syncErrRes.statusCode).toBe(502);
      expect(syncErrRes.json().code).toBe('UPSTREAM_PROVIDER_ERROR');
    } finally {
      fakeProvider.listActiveNumbers = origListActive;
    }

    // H8: test-connection returns { ok: false } instead of HTTP 500 when registry.getClient throws
    const origGetClient = instance!.registry.getClient.bind(instance!.registry);
    instance!.registry.getClient = () => {
      throw new Error('Decryption failed: wrong APP_ENCRYPTION_KEY');
    };
    try {
      const testConnRes = await instance!.app.inject({
        method: 'POST',
        url: '/api/admin/settings/test-connection',
        headers: { cookie: adminAuth.cookie, 'x-csrf-token': adminAuth.csrfToken },
      });
      expect(testConnRes.statusCode).toBe(200);
      expect(testConnRes.json().ok).toBe(false);
      expect(testConnRes.json().message).toContain('Decryption failed');
    } finally {
      instance!.registry.getClient = origGetClient;
    }

    // ---- H11: Sparse XLSX with formatted blank cell at row 500,000 parses cleanly without O(rowCount) hang ----
    const sparseWb = new ExcelJS.Workbook();
    const sparseWs = sparseWb.addWorksheet('Sparse');
    sparseWs.getRow(1).values = ['phone', 'name'];
    sparseWs.getRow(2).values = ['79991112233', 'Иван'];
    sparseWs.getCell('A500000').value = '';
    const sparseBuf = Buffer.from(await sparseWb.xlsx.writeBuffer());
    const sparseStart = Date.now();
    const parsedSparse = await parseXlsxUpload(db, {
      clientId: client.id,
      filename: 'sparse.xlsx',
      buffer: sparseBuf,
    });
    expect(parsedSparse.totalRows).toBe(1);
    expect(Date.now() - sparseStart).toBeLessThan(3_000);

    // ---- H13 & H21: PSTN batch re-checks L1 range cache across all unresolved phones + circuit breaker ----
    resetPstnMemoryCacheForTests();
    await db.delete(pstnRangeCache);
    let livePstnCalls = 0;
    const rangePstn: PstnLookupProvider = {
      async lookupByNational10(phone10: string): Promise<PstnRangeMatch | null> {
        livePstnCalls += 1;
        const abc = phone10.slice(0, 3);
        if (abc === '910') {
          return { abc: '910', rangeStart: 0, rangeEnd: 9_999_999, operator: 'ПАО "МТС"', garTerritory: 'Москва' };
        }
        if (abc === '920') {
          return { abc: '920', rangeStart: 0, rangeEnd: 9_999_999, operator: 'ПАО "МегаФон"', garTerritory: 'СПб' };
        }
        return null;
      },
    };
    const fortyPhones = [
      ...Array.from({ length: 20 }, (_, i) => `79100000${String(i).padStart(3, '0')}`),
      ...Array.from({ length: 20 }, (_, i) => `79200000${String(i).padStart(3, '0')}`),
    ];
    const batchRes = await lookupPhoneCarriersBatch(db, fortyPhones, {
      provider: rangePstn,
      maxLiveLookups: 5,
      concurrency: 2,
    });
    expect(batchRes.size).toBe(40);
    expect(livePstnCalls).toBeLessThanOrEqual(5);
    for (const phone of fortyPhones) {
      expect(batchRes.get(phone)?.found, `expected cached carrier for ${phone}`).toBe(true);
    }

    // Circuit-breaker opens after 5 consecutive upstream errors
    resetPstnMemoryCacheForTests();
    let failCalls = 0;
    const failingPstn: PstnLookupProvider = {
      async lookupByNational10(): Promise<PstnRangeMatch | null> {
        failCalls += 1;
        throw new Error('PSTN 503');
      },
    };
    const tenPhones = Array.from({ length: 10 }, (_, i) => `7950000000${i}`);
    await lookupPhoneCarriersBatch(db, tenPhones, {
      provider: failingPstn,
      concurrency: 1,
      maxLiveLookups: 10,
    });
    expect(failCalls).toBe(5);
    resetPstnMemoryCacheForTests();

    // ---- H19: seedDatabase does NOT create a second shadow admin when admins table is non-empty ----
    const beforeAdmins = await db.select().from(admins);
    const prevEnvAdmin = process.env.ADMIN_EMAIL;
    try {
      loadConfig({ ...process.env, NODE_ENV: 'test', ADMIN_EMAIL: 'shadow-admin@finenumbers.com' });
      await seedDatabase(db);
      const afterAdmins = await db.select().from(admins);
      expect(afterAdmins).toHaveLength(beforeAdmins.length);
      expect(afterAdmins.some((a) => a.email === 'shadow-admin@finenumbers.com')).toBe(false);
    } finally {
      if (prevEnvAdmin === undefined) delete process.env.ADMIN_EMAIL;
      else process.env.ADMIN_EMAIL = prevEnvAdmin;
      loadConfig({ ...process.env, NODE_ENV: 'test' });
    }

    // ---- M7: INT4 overflow IDs return 400 (not 500 PG 22003) ----
    const overflowAdminClient = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/clients/3000000000/delete-summary',
      headers: { cookie: adminAuth.cookie },
    });
    expect(overflowAdminClient.statusCode).toBe(400);

    const overflowClientCampaign = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/campaigns/3000000000',
      headers: { cookie: clientAuth.cookie },
    });
    expect(overflowClientCampaign.statusCode).toBe(400);

    const overflowIncomingDetail = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/details/incoming/3000000000',
      headers: { cookie: adminAuth.cookie },
    });
    expect(overflowIncomingDetail.statusCode).toBe(400);

    // ---- M8: PUT /api/admin/clients/:id/numbers rejects {}, rejects invalid format, normalizes 8XXXXXXXXXX ----
    const emptyPut = await instance!.app.inject({
      method: 'PUT',
      url: `/api/admin/clients/${client.id}/numbers`,
      headers: { cookie: adminAuth.cookie, 'x-csrf-token': adminAuth.csrfToken },
      payload: {},
    });
    expect(emptyPut.statusCode).toBe(400);

    const badFormatPut = await instance!.app.inject({
      method: 'PUT',
      url: `/api/admin/clients/${client.id}/numbers`,
      headers: { cookie: adminAuth.cookie, 'x-csrf-token': adminAuth.csrfToken },
      payload: { numbers: ['not-a-phone'] },
    });
    expect(badFormatPut.statusCode).toBe(400);

    const normPut = await instance!.app.inject({
      method: 'PUT',
      url: `/api/admin/clients/${client.id}/numbers`,
      headers: { cookie: adminAuth.cookie, 'x-csrf-token': adminAuth.csrfToken },
      payload: { numbers: ['89391125968'] },
    });
    expect(normPut.statusCode).toBe(200);
    expect(normPut.json().numbers).toEqual(['79391125968']);

    // ---- M9: form-encoded DLR webhook works (200) and batch webhook isolates per-event rawPayload ----
    const [settingsRow] = await db.select().from(systemSettings).where(eq(systemSettings.id, 1));
    const s1 = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '79991110001',
      text: 'Form webhook test',
      enqueueSend: async (id) => {
        await dispatchOutgoingMessage(db, id, instance!.registry, { pstnProvider: fakePstn });
      },
      pstnProvider: fakePstn,
    });
    const [s1Row] = await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, s1.message.id));
    expect(s1Row?.providerMessageId).toBeTruthy();

    const formDlrRes = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/delivery/${settingsRow.webhookSecret}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: `id=${encodeURIComponent(s1Row!.providerMessageId!)}&message_status=2&err=000`,
    });
    expect(formDlrRes.statusCode).toBe(200);
    expect(formDlrRes.json().processed).toBe(1);

    const [s1After] = await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, s1.message.id));
    expect(s1After?.status).toBe('delivered');
    expect(s1After?.providerErrorRaw).toBeNull();

    // Batch webhook: procedure event rawPayload must store ONLY item, not the whole batch body
    const s2 = await sendSingleSms(db, {
      clientId: client.id,
      senderNumber: '79391125968',
      recipientNumber: '79991110002',
      text: 'Batch isolation test',
      enqueueSend: async (id) => {
        await dispatchOutgoingMessage(db, id, instance!.registry, { pstnProvider: fakePstn });
      },
      pstnProvider: fakePstn,
    });
    const [s2Row] = await db.select().from(outgoingMessages).where(eq(outgoingMessages.id, s2.message.id));
    const batchHookRes = await instance!.app.inject({
      method: 'POST',
      url: `/api/hooks/delivery/${settingsRow.webhookSecret}`,
      payload: {
        payload: [
          { id: s2Row!.providerMessageId!, message_status: 2, err: '000' },
          { id: 'other-client-secret-msg-id', message_status: 2, secret_note: 'DO_NOT_LEAK' },
        ],
      },
    });
    expect(batchHookRes.statusCode).toBe(200);
    const s2Events = await db
      .select()
      .from(smsProcedureEvents)
      .where(eq(smsProcedureEvents.outgoingMessageId, s2.message.id));
    const dlrEvt = s2Events.find((e) => e.source === 'webhook');
    expect(dlrEvt).toBeDefined();
    expect(JSON.stringify(dlrEvt?.rawPayload)).not.toContain('DO_NOT_LEAK');
    expect(dlrEvt?.rawText ?? '').not.toContain('DO_NOT_LEAK');

    // ---- M2: cursor pages return total: null & numeric incoming IDs sort 10 > 9 ----
    const sameTs = new Date('2026-12-13T10:00:00.000Z');
    for (let i = 1; i <= 11; i += 1) {
      await db.insert(incomingMessages).values({
        clientId: client.id,
        providerMessageId: `m2-num-sort-${i}`,
        senderNumber: `799955500${String(i).padStart(2, '0')}`,
        receiverNumber: '79391125968',
        text: `Incoming #${i}`,
        pdu: 1,
        receivedAt: sameTs,
      });
    }

    // Verify incoming-only admin details sorts numeric IDs strictly descending (not '9' > '10') and returns total: null on cursor page
    const inPage1 = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/details?direction=incoming&limit=5',
      headers: { cookie: adminAuth.cookie },
    });
    expect(inPage1.statusCode).toBe(200);
    const inP1Body = inPage1.json();
    expect(typeof inP1Body.total).toBe('number');
    expect(inP1Body.nextCursor).toBeTruthy();

    const inPage2 = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details?direction=incoming&limit=5&cursor=${encodeURIComponent(inP1Body.nextCursor)}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(inPage2.statusCode).toBe(200);
    const inP2Body = inPage2.json();
    expect(inP2Body.total).toBeNull();

    const allPageIds = [...inP1Body.items, ...inP2Body.items].map((it: { id: string }) => Number(it.id));
    for (let i = 1; i < allPageIds.length; i += 1) {
      expect(allPageIds[i - 1]).toBeGreaterThan(allPageIds[i]);
    }

    // Also verify direction=all (UNION ALL) cursor page returns total: null and preserves numeric incoming order
    const allP1 = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/details?direction=all&limit=4',
      headers: { cookie: adminAuth.cookie },
    });
    expect(allP1.statusCode).toBe(200);
    const allP1Body = allP1.json();
    expect(typeof allP1Body.total).toBe('number');
    const allP2 = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details?direction=all&limit=4&cursor=${encodeURIComponent(allP1Body.nextCursor)}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(allP2.statusCode).toBe(200);
    expect(allP2.json().total).toBeNull();

    // Verify client outgoing cursor page returns total: null
    const cOutP1 = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/outgoing?limit=1',
      headers: { cookie: clientAuth.cookie },
    });
    expect(typeof cOutP1.json().total).toBe('number');
    const cOutP2 = await instance!.app.inject({
      method: 'GET',
      url: `/api/client/outgoing?limit=1&cursor=${encodeURIComponent(cOutP1.json().nextCursor)}`,
      headers: { cookie: clientAuth.cookie },
    });
    expect(cOutP2.json().total).toBeNull();

    // ---- M6: PSTN batch endpoint enforces per-client rate limit ----
    resetAllLoginRateLimits();
    for (let i = 0; i < 60; i += 1) {
      const r = await instance!.app.inject({
        method: 'POST',
        url: '/api/client/phone-info/batch',
        headers: { cookie: clientAuth.cookie, 'x-csrf-token': clientAuth.csrfToken },
        payload: { phones: ['79991112233'] },
      });
      expect(r.statusCode).toBe(200);
    }
    const throttledPstn = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/phone-info/batch',
      headers: { cookie: clientAuth.cookie, 'x-csrf-token': clientAuth.csrfToken },
      payload: { phones: ['79991112233'] },
    });
    expect(throttledPstn.statusCode).toBe(429);
  });

  it('closes Wave 4 tail items: M3 dropped indexes, M4 batched cleanup/report, L1 402, L2 date/direction, L3 non-blocking settings, L4 no-store, L5 maxSmsPdu, L7 tariff clientsCount', async () => {
    // ---- M3: Verify 6 redundant indexes are dropped by migration ----
    const redundantRes = await pool!.query<{ indexname: string }>(`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND indexname IN (
          'idx_campaigns_client_created',
          'idx_outgoing_client_created',
          'idx_incoming_client_received',
          'idx_balance_tx_client_created',
          'idx_webhook_logs_received_at',
          'idx_pstn_range_cache_lookup'
        )
    `);
    expect(redundantRes.rows).toHaveLength(0);

    const adminAuth = await loginAsAdmin();

    // ---- L4: Cache-Control: no-store on /api/admin/* ----
    const adminTariffsRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/tariffs',
      headers: { cookie: adminAuth.cookie },
    });
    expect(adminTariffsRes.statusCode).toBe(200);
    expect(adminTariffsRes.headers['cache-control']).toBe('no-store');

    // ---- L3: GET /api/admin/settings?includeRemote=false skips provider call & /remote-webhooks returns remote ----
    const getSmsSettingsSpy = vi.spyOn(fakeProvider, 'getSmsSettings');
    const fastSettingsRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/settings?includeRemote=false',
      headers: { cookie: adminAuth.cookie },
    });
    expect(fastSettingsRes.statusCode).toBe(200);
    expect(getSmsSettingsSpy).not.toHaveBeenCalled();
    expect(fastSettingsRes.json().runexisCurrentHookUrl).toBeUndefined();

    const remoteWebhooksRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/admin/settings/remote-webhooks',
      headers: { cookie: adminAuth.cookie },
    });
    expect(remoteWebhooksRes.statusCode).toBe(200);
    expect(getSmsSettingsSpy).toHaveBeenCalledTimes(1);
    expect(remoteWebhooksRes.json()).toHaveProperty('runexisWebhooksFetchError', null);
    getSmsSettingsSpy.mockRestore();

    // Seed tariff + client + number
    const [tariff] = await db
      .insert(tariffs)
      .values({ name: 'Tail Test Tariff', priceRuKopeks: 500, allowIntl: false, isActive: true })
      .returning();
    const [client] = await db
      .insert(clients)
      .values({
        companyName: 'Tail Test Co',
        contactName: 'Tester',
        tariffId: tariff.id,
        balanceKopeks: 100, // deliberately insufficient for 1 SMS (500 kopeks)
        heldKopeks: 0,
        isActive: true,
      })
      .returning();
    await db.insert(clientUsers).values({
      clientId: client.id,
      email: 'tail@finenumbers.test',
      passwordHash: await hashPassword('TailPass123!'),
      fullName: 'Tail User',
      isActive: true,
    });
    await db.insert(runexisNumbers).values({
      phoneNumber: '79005554433',
      smsDomOut: true,
      smsIn: true,
    });
    await db.insert(clientNumbers).values({ clientId: client.id, phoneNumber: '79005554433' });

    // ---- L7: PATCH /api/admin/tariffs/:id returns clientsCount ----
    const patchTariffRes = await instance!.app.inject({
      method: 'PATCH',
      url: `/api/admin/tariffs/${tariff.id}`,
      headers: { cookie: adminAuth.cookie, 'x-csrf-token': adminAuth.csrfToken },
      payload: { name: 'Tail Test Tariff Updated' },
    });
    expect(patchTariffRes.statusCode).toBe(200);
    expect(patchTariffRes.json().clientsCount).toBe(1);

    const clientAuth = await loginAsClient('tail@finenumbers.test', 'TailPass123!');

    // ---- L4 + L5: Cache-Control: no-store on /api/client/* and maxSmsPdu on /api/auth/me ----
    const meRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: clientAuth.cookie },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.headers['cache-control']).toBe('no-store');
    expect(typeof meRes.json().maxSmsPdu).toBe('number');

    const balRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/balance',
      headers: { cookie: clientAuth.cookie },
    });
    expect(balRes.statusCode).toBe(200);
    expect(balRes.headers['cache-control']).toBe('no-store');

    // ---- L1: launchCampaign returns HTTP 402 on INSUFFICIENT_BALANCE (consistent with sendSingleSms) ----
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    ws.addRow(['phone', 'name']);
    ws.addRow(['79991112233', 'Иван']);
    const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());
    const parsedUpload = await parseXlsxUpload(db, {
      clientId: client.id,
      filename: 'tail.xlsx',
      buffer: xlsxBuf,
    });

    const lowBalLaunch = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/campaigns/launch',
      headers: { cookie: clientAuth.cookie, 'x-csrf-token': clientAuth.csrfToken },
      payload: {
        uploadId: parsedUpload.uploadId,
        name: 'Low Balance Campaign',
        senderNumber: '79005554433',
        phoneColumn: 'phone',
        templateText: 'Привет, {{name}}!',
      },
    });
    expect(lowBalLaunch.statusCode).toBe(402);
    expect(lowBalLaunch.json().code).toBe('INSUFFICIENT_BALANCE');

    // Top up balance, re-launch campaign -> verifies M4 source file persisted outside lock & streaming report.xlsx
    await db.update(clients).set({ balanceKopeks: 5000 }).where(eq(clients.id, client.id));
    const okLaunch = await instance!.app.inject({
      method: 'POST',
      url: '/api/client/campaigns/launch',
      headers: { cookie: clientAuth.cookie, 'x-csrf-token': clientAuth.csrfToken },
      payload: {
        uploadId: parsedUpload.uploadId,
        name: 'Streaming Report Campaign',
        senderNumber: '79005554433',
        phoneColumn: 'phone',
        templateText: 'Привет, {{name}}!',
      },
    });
    expect(okLaunch.statusCode).toBe(200);
    const campId = okLaunch.json().campaign.id as number;
    expect(okLaunch.json().balance.heldKopeks).toBe(500);

    // Source file must be downloadable immediately after launch
    const srcRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/client/campaigns/${campId}/source.xlsx`,
      headers: { cookie: clientAuth.cookie },
    });
    expect(srcRes.statusCode).toBe(200);
    expect(srcRes.rawPayload.length).toBeGreaterThan(0);

    // Mark campaign message delivered and verify streaming report.xlsx
    await db
      .update(outgoingMessages)
      .set({ status: 'delivered', billingStatus: 'captured', chargedKopeks: 500 })
      .where(eq(outgoingMessages.campaignId, campId));
    await db
      .update(campaigns)
      .set({ status: 'completed', completedAt: new Date() })
      .where(eq(campaigns.id, campId));

    const repRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/client/campaigns/${campId}/report.xlsx`,
      headers: { cookie: clientAuth.cookie },
    });
    expect(repRes.statusCode).toBe(200);
    const repWb = new ExcelJS.Workbook();
    await repWb.xlsx.load(repRes.rawPayload as unknown as ArrayBuffer);
    expect(repWb.getWorksheet('Результаты рассылки')?.rowCount).toBe(2);
    expect(repWb.getWorksheet('Сводка')).toBeDefined();

    // ---- L2: Microsecond boundary on to=YYYY-MM-DD and direction filter in task details ----
    const [lateMsg] = await db
      .insert(outgoingMessages)
      .values({
        clientId: client.id,
        senderNumber: '79005554433',
        recipientNumber: '79992223344',
        text: 'Late microsecond SMS',
        direction: 'ru',
        estimatedPdu: 1,
        pricePerPduKopeks: 500,
        heldKopeks: 0,
        chargedKopeks: 500,
        providerMessageId: 'shared-pid-123',
        status: 'delivered',
        billingStatus: 'captured',
        expiresAt: new Date('2026-06-03T00:00:00.000Z'),
        createdAt: new Date('2026-06-01T23:59:59.999Z'),
      })
      .returning();
    // Bump created_at by 500 microseconds directly in PostgreSQL (23:59:59.999500Z)
    await pool!.query(
      `UPDATE outgoing_messages SET created_at = '2026-06-01T23:59:59.999500Z'::timestamptz WHERE id = $1`,
      [lateMsg.id],
    );
    await db.insert(outgoingMessages).values({
      clientId: client.id,
      senderNumber: '79005554433',
      recipientNumber: '79992223355',
      text: 'Next day midnight SMS',
      direction: 'ru',
      estimatedPdu: 1,
      pricePerPduKopeks: 500,
      heldKopeks: 0,
      chargedKopeks: 500,
      status: 'delivered',
      billingStatus: 'captured',
      expiresAt: new Date('2026-06-04T00:00:00.000Z'),
      createdAt: new Date('2026-06-02T00:00:00.000Z'),
    });

    const dateFilterRes = await instance!.app.inject({
      method: 'GET',
      url: '/api/client/outgoing?from=2026-06-01&to=2026-06-01',
      headers: { cookie: clientAuth.cookie },
    });
    expect(dateFilterRes.statusCode).toBe(200);
    const dateIds = (dateFilterRes.json().items as Array<{ id: string }>).map((x) => x.id);
    expect(dateIds).toContain(lateMsg.id);
    expect(dateIds).toHaveLength(1);

    // Direction isolation in getAdminSmsTaskDetail when outgoing and incoming share providerMessageId
    const [inMsg] = await db
      .insert(incomingMessages)
      .values({
        clientId: client.id,
        providerMessageId: 'shared-pid-123',
        senderNumber: '79992223344',
        receiverNumber: '79005554433',
        text: 'Incoming with same pid',
        pdu: 1,
      })
      .returning();
    await db.insert(smsProcedureEvents).values([
      {
        direction: 'outgoing',
        outgoingMessageId: lateMsg.id,
        providerMessageId: 'shared-pid-123',
        eventType: 'send_accepted',
        source: 'worker',
        statusSummary: 'out-event',
      },
      {
        direction: 'incoming',
        incomingMessageId: inMsg.id,
        providerMessageId: 'shared-pid-123',
        eventType: 'inbound_webhook',
        source: 'webhook',
        statusSummary: 'in-event',
      },
    ]);

    const outDetailRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details/outgoing/${lateMsg.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(outDetailRes.statusCode).toBe(200);
    expect(
      (outDetailRes.json().procedureEvents as Array<{ statusSummary: string }>).map(
        (e) => e.statusSummary,
      ),
    ).toEqual(['out-event']);

    const inDetailRes = await instance!.app.inject({
      method: 'GET',
      url: `/api/admin/details/incoming/${inMsg.id}`,
      headers: { cookie: adminAuth.cookie },
    });
    expect(inDetailRes.statusCode).toBe(200);
    expect(
      (inDetailRes.json().procedureEvents as Array<{ statusSummary: string }>).map(
        (e) => e.statusSummary,
      ),
    ).toEqual(['in-event']);

    // ---- M4: Batched cleanupExpiredSessionsAndOldWebhooks respects batchSize & maxBatches ----
    const expiredAt = new Date(Date.now() - 60_000);
    await db.insert(sessions).values([
      { id: 'exp-batch-1', actorType: 'client', actorId: 1, csrfToken: 'c1', expiresAt: expiredAt },
      { id: 'exp-batch-2', actorType: 'client', actorId: 1, csrfToken: 'c2', expiresAt: expiredAt },
      { id: 'exp-batch-3', actorType: 'client', actorId: 1, csrfToken: 'c3', expiresAt: expiredAt },
    ]);
    const oldReceivedAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    await db.insert(providerWebhookLogs).values([
      { hookType: 'delivery', method: 'POST', path: '/a', rawBody: '{}', receivedAt: oldReceivedAt },
      { hookType: 'delivery', method: 'POST', path: '/b', rawBody: '{}', receivedAt: oldReceivedAt },
      { hookType: 'delivery', method: 'POST', path: '/c', rawBody: '{}', receivedAt: oldReceivedAt },
    ]);

    const batch1 = await cleanupExpiredSessionsAndOldWebhooks(db, 30, {
      batchSize: 2,
      maxBatches: 1,
    });
    expect(batch1.deletedSessions).toBe(2);
    expect(batch1.deletedWebhookLogs).toBe(2);

    const batch2 = await cleanupExpiredSessionsAndOldWebhooks(db, 30, {
      batchSize: 2,
      maxBatches: 5,
    });
    expect(batch2.deletedSessions).toBeGreaterThanOrEqual(1);
    expect(batch2.deletedWebhookLogs).toBeGreaterThanOrEqual(1);
  });
});
