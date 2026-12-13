import type {
  AdminBillingSummaryDto,
  AdminClientDeleteSummaryDto,
  AdminClientDto,
  AdminDeleteClientResponse,
  AdminImpersonateResponse,
  AdminLedgerTransactionDto,
  AdminTariffDto,
  PaginatedResponse,
  ProviderWebhookLogDto,
  TestConnectionResponse,
} from '@finenumbers/shared';
import { and, asc, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import {
  admins,
  balanceTransactions,
  clientNumbers,
  clients,
  clientUsers,
  providerWebhookLogs,
  sessions,
  tariffs,
} from '../db/schema.js';
import type { PstnLookupProvider } from '../integrations/pstn/pstn-client.js';
import type { ProviderRegistry } from '../integrations/runexis/factory.js';
import { hashPassword, hashToken } from '../lib/crypto.js';
import { decodeTimeIntIdCursor, encodeTimeIdCursor } from '../lib/cursor.js';
import { badRequest, conflict, notFound, unauthorized } from '../lib/errors.js';
import {
  ADMIN_SESSION_COOKIE,
  assertCsrf,
  clearSessionCookie,
  CLIENT_SESSION_COOKIE,
  getAdminAuthContext,
  impersonateClient,
  logAdminAudit,
  setSessionCookie,
  type AdminAuthContext,
} from '../services/auth.service.js';
import { manualBalanceOperation } from '../services/billing.service.js';
import {
  deleteClientCompletely,
  getClientDeleteSummary,
} from '../services/clients.service.js';
import {
  listAdminNumbers,
  setClientNumbers,
  setClientNumbersInTx,
  syncNumbersFromProvider,
} from '../services/numbers.service.js';
import {
  buildWebhookUrls,
  getAdminSettings,
  getRawSettings,
  getRemoteProviderWebhooks,
  regenerateWebhookSecret,
  updateAdminSettings,
} from '../services/settings.service.js';
import {
  expireStaleHolds,
  getAdminSmsTaskDetail,
  queryAdminSmsTasks,
  syncStatisticsFromProvider,
} from '../services/sms.service.js';
import type { WorkerRuntime } from '../workers/boss.js';

declare module 'fastify' {
  interface FastifyRequest {
    adminAuth?: AdminAuthContext;
  }
}

const MAX_INT4 = 2_147_483_647;
const MAX_PAGE = 10_000;
const MAX_SAFE_BIGINT_KOPEKS = 9_000_000_000_000_000;

const createTariffSchema = z.object({
  name: z.string().trim().min(1, 'Введите название тарифа').max(255),
  priceRuKopeks: z.number().int().min(0, 'Цена должна быть >= 0').max(MAX_INT4),
  priceIntlKopeks: z.number().int().min(0).max(MAX_INT4).nullable().optional(),
  allowIntl: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
});

const updateTariffSchema = z.object({
  name: z.string().trim().min(1).max(255).optional(),
  priceRuKopeks: z.number().int().min(0).max(MAX_INT4).optional(),
  priceIntlKopeks: z.number().int().min(0).max(MAX_INT4).nullable().optional(),
  allowIntl: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

const createClientSchema = z.object({
  companyName: z.string().trim().min(1, 'Введите название компании').max(255),
  contactName: z.string().trim().min(1, 'Введите контактное лицо').max(255),
  tariffId: z.coerce.number().int().positive('Выберите тариф').max(MAX_INT4),
  email: z.string().trim().email('Введите корректный email').max(255),
  password: z
    .string()
    .min(8, 'Пароль должен содержать минимум 8 символов')
    .max(128, 'Пароль слишком длинный (максимум 128 символов)'),
  fullName: z.string().trim().max(255).optional(),
  numbers: z.array(z.string()).optional(),
  initialBalanceKopeks: z.number().int().min(0).max(MAX_SAFE_BIGINT_KOPEKS).optional().default(0),
  initialBalanceComment: z.string().trim().max(500).optional(),
});

const updateClientSchema = z.object({
  companyName: z.string().trim().min(1).max(255).optional(),
  contactName: z.string().trim().min(1).max(255).optional(),
  tariffId: z.coerce.number().int().positive().max(MAX_INT4).optional(),
  isActive: z.boolean().optional(),
});

const resetPasswordSchema = z.object({
  userId: z.coerce.number().int().positive().max(MAX_INT4).optional(),
  password: z
    .string()
    .min(8, 'Пароль должен содержать минимум 8 символов')
    .max(128, 'Пароль слишком длинный (максимум 128 символов)')
    .optional(),
  newPassword: z
    .string()
    .min(8, 'Пароль должен содержать минимум 8 символов')
    .max(128, 'Пароль слишком длинный (максимум 128 символов)')
    .optional(),
});

const assignNumbersSchema = z
  .object({
    numbers: z.array(z.string()).optional(),
    phoneNumbers: z.array(z.string()).optional(),
  })
  .refine((d) => d.numbers !== undefined || d.phoneNumbers !== undefined, {
    message: 'Передайте поле numbers со списком номеров',
  });

const billingAdjustSchema = z.object({
  clientId: z.coerce.number().int().positive('Выберите клиента').max(MAX_INT4),
  txType: z.enum(['topup', 'adjustment']),
  amountKopeks: z.number().int().min(-MAX_SAFE_BIGINT_KOPEKS).max(MAX_SAFE_BIGINT_KOPEKS),
  comment: z.string().trim().min(1, 'Комментарий обязателен').max(500),
});

const updateSettingsSchema = z.object({
  runexisBaseUrl: z.string().optional(),
  runexisEmail: z.string().optional(),
  runexisPassword: z.string().optional(),
  clearRunexisPassword: z.boolean().optional(),
  dlrTtlHours: z.coerce.number().int().min(1).max(168).optional(),
  sendRatePerSec: z.coerce.number().int().min(1).max(100).optional(),
  maxXlsxRows: z.coerce.number().int().min(10).max(100000).optional(),
  maxSmsPdu: z.coerce.number().int().min(1).max(20).optional(),
  pollIntervalSec: z.coerce.number().int().min(5).max(300).optional(),
  numbersSyncIntervalMin: z.coerce.number().int().min(5).max(1440).optional(),
  publicBaseUrl: z.string().optional(),
});

function parseIdParam(raw: string, label = 'ID'): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > MAX_INT4) {
    throw badRequest(`Некорректный ${label}`);
  }
  return n;
}

function parsePositiveInt(val: unknown, fallback: number, maxVal = MAX_INT4): number {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? Math.min(n, maxVal) : fallback;
}

async function buildAdminClientList(db: Database, singleClientId?: number): Promise<AdminClientDto[]> {
  const baseQuery = db
    .select({
      client: clients,
      tariff: tariffs,
    })
    .from(clients)
    .innerJoin(tariffs, eq(clients.tariffId, tariffs.id));

  const clientRows =
    singleClientId !== undefined
      ? await baseQuery.where(eq(clients.id, singleClientId))
      : await baseQuery.orderBy(desc(clients.createdAt));

  if (clientRows.length === 0) return [];

  const [allUsers, activeNums] = await Promise.all([
    singleClientId !== undefined
      ? db.select().from(clientUsers).where(eq(clientUsers.clientId, singleClientId))
      : db.select().from(clientUsers),
    singleClientId !== undefined
      ? db
          .select()
          .from(clientNumbers)
          .where(
            and(eq(clientNumbers.clientId, singleClientId), isNull(clientNumbers.unassignedAt)),
          )
      : db.select().from(clientNumbers).where(isNull(clientNumbers.unassignedAt)),
  ]);

  const usersByClient = new Map<number, typeof allUsers>();
  for (const u of allUsers) {
    const list = usersByClient.get(u.clientId) ?? [];
    list.push(u);
    usersByClient.set(u.clientId, list);
  }

  const numsByClient = new Map<number, string[]>();
  for (const n of activeNums) {
    const list = numsByClient.get(n.clientId) ?? [];
    list.push(n.phoneNumber);
    numsByClient.set(n.clientId, list);
  }

  return clientRows.map(({ client, tariff }) => {
    const balanceKopeks = Number(client.balanceKopeks);
    const heldKopeks = Number(client.heldKopeks);
    const users = (usersByClient.get(client.id) ?? []).map((u) => ({
      id: u.id,
      email: u.email,
      fullName: u.fullName,
      isActive: u.isActive,
      lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
    }));

    return {
      id: client.id,
      companyName: client.companyName,
      contactName: client.contactName,
      tariffId: tariff.id,
      tariffName: tariff.name,
      priceRuKopeks: tariff.priceRuKopeks,
      priceIntlKopeks: tariff.priceIntlKopeks,
      allowIntl: tariff.allowIntl,
      balanceKopeks,
      heldKopeks,
      availableKopeks: balanceKopeks - heldKopeks,
      isActive: client.isActive,
      numbers: numsByClient.get(client.id) ?? [],
      users,
      createdAt: client.createdAt.toISOString(),
      updatedAt: client.updatedAt.toISOString(),
    };
  });
}

export function registerAdminRoutes(
  app: FastifyInstance,
  db: Database,
  registry: ProviderRegistry,
  workers: WorkerRuntime,
  pstnProvider?: PstnLookupProvider,
): void {
  app.register(async (adminScope) => {
    adminScope.addHook('preHandler', async (request: FastifyRequest) => {
      const rawToken = request.cookies[ADMIN_SESSION_COOKIE];
      const ctx = await getAdminAuthContext(db, rawToken);
      if (!ctx) {
        throw unauthorized('Требуется авторизация администратора');
      }
      assertCsrf(request, ctx.csrfToken);
      request.adminAuth = ctx;
    });

    // ---- Clients ----
    adminScope.get('/api/admin/clients', async (): Promise<AdminClientDto[]> => {
      return buildAdminClientList(db);
    });

    adminScope.post('/api/admin/clients', async (request, reply) => {
      const parsed = createClientSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректные данные клиента');
      }

      const data = parsed.data;
      const adminId = request.adminAuth!.admin.id;
      const emailNorm = data.email.toLowerCase();

      const [[existingEmail], [tariff]] = await Promise.all([
        db
          .select({ id: clientUsers.id })
          .from(clientUsers)
          .where(eq(clientUsers.email, emailNorm))
          .limit(1),
        db.select().from(tariffs).where(eq(tariffs.id, data.tariffId)).limit(1),
      ]);
      if (existingEmail) {
        throw conflict('Пользователь с таким email уже существует');
      }
      if (!tariff) {
        throw badRequest('Выбранный тариф не найден');
      }

      const passwordHash = await hashPassword(data.password);

      const clientId = await db.transaction(async (tx) => {
        const [createdClient] = await tx
          .insert(clients)
          .values({
            companyName: data.companyName,
            contactName: data.contactName,
            tariffId: data.tariffId,
            balanceKopeks: data.initialBalanceKopeks,
            heldKopeks: 0,
            isActive: true,
          })
          .returning();

        await tx.insert(clientUsers).values({
          clientId: createdClient.id,
          email: emailNorm,
          passwordHash,
          fullName: data.fullName?.trim() || data.contactName,
          isActive: true,
        });

        if (data.initialBalanceKopeks > 0) {
          await tx.insert(balanceTransactions).values({
            clientId: createdClient.id,
            txType: 'topup',
            amountKopeks: data.initialBalanceKopeks,
            balanceAfterKopeks: data.initialBalanceKopeks,
            heldAfterKopeks: 0,
            comment: data.initialBalanceComment || 'Стартовое пополнение баланса',
            createdByAdminId: adminId,
          });
        }

        if (data.numbers && data.numbers.length > 0) {
          await setClientNumbersInTx(tx, createdClient.id, data.numbers);
        }

        return createdClient.id;
      });

      const [dto] = await buildAdminClientList(db, clientId);
      reply.code(201).send(dto);
    });

    adminScope.patch('/api/admin/clients/:id', async (request) => {
      const id = parseIdParam((request.params as { id: string }).id, 'ID клиента');
      const parsed = updateClientSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректные данные клиента');
      }

      const [existing] = await db.select().from(clients).where(eq(clients.id, id)).limit(1);
      if (!existing) throw notFound('Клиент не найден');

      if (parsed.data.tariffId !== undefined) {
        const [t] = await db
          .select({ id: tariffs.id })
          .from(tariffs)
          .where(eq(tariffs.id, parsed.data.tariffId))
          .limit(1);
        if (!t) throw badRequest('Тариф не найден');
      }

      await db
        .update(clients)
        .set({
          ...parsed.data,
          updatedAt: new Date(),
        })
        .where(eq(clients.id, id));

      const [dto] = await buildAdminClientList(db, id);
      return dto;
    });

    adminScope.post('/api/admin/clients/:id/reset-password', async (request) => {
      const clientId = parseIdParam((request.params as { id: string }).id, 'ID клиента');
      const parsed = resetPasswordSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректный пароль');
      }

      const rawPassword = parsed.data.password ?? parsed.data.newPassword;
      if (!rawPassword || rawPassword.length < 8) {
        throw badRequest('Пароль должен содержать минимум 8 символов');
      }

      const users = await db
        .select()
        .from(clientUsers)
        .where(eq(clientUsers.clientId, clientId))
        .orderBy(asc(clientUsers.id));

      if (users.length === 0) {
        throw notFound('У клиента нет пользователей');
      }

      const targetUser = parsed.data.userId
        ? users.find((u) => u.id === parsed.data.userId)
        : users[0];

      if (!targetUser) {
        throw notFound('Пользователь не найден');
      }

      const passwordHash = await hashPassword(rawPassword);
      const adminAuth = request.adminAuth!;

      const revokedSessions = await db.transaction(async (tx) => {
        await tx
          .update(clientUsers)
          .set({ passwordHash })
          .where(eq(clientUsers.id, targetUser.id));

        const deletedSessions = await tx
          .delete(sessions)
          .where(and(eq(sessions.actorType, 'client'), eq(sessions.actorId, targetUser.id)))
          .returning({ id: sessions.id });

        await logAdminAudit(tx, {
          adminId: adminAuth.admin.id,
          action: 'client_password_reset',
          targetClientId: clientId,
          targetClientUserId: targetUser.id,
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'] ?? null,
          details: {
            targetUserEmail: targetUser.email,
            revokedSessions: deletedSessions.length,
          },
        });

        return deletedSessions.length;
      });

      return { ok: true, userId: targetUser.id, revokedSessions };
    });

    adminScope.put('/api/admin/clients/:id/numbers', async (request) => {
      const clientId = parseIdParam((request.params as { id: string }).id, 'ID клиента');
      const [existing] = await db
        .select({ id: clients.id })
        .from(clients)
        .where(eq(clients.id, clientId))
        .limit(1);
      if (!existing) throw notFound('Клиент не найден');

      const parsed = assignNumbersSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректный список номеров');
      }
      const list = parsed.data.numbers ?? parsed.data.phoneNumbers!;
      const assigned = await setClientNumbers(db, clientId, list);
      return { ok: true, numbers: assigned };
    });

    adminScope.post(
      '/api/admin/clients/:id/impersonate',
      async (request, reply): Promise<AdminImpersonateResponse> => {
        reply.header('Cache-Control', 'no-store');
        const clientId = parseIdParam((request.params as { id: string }).id, 'ID клиента');
        const adminAuth = request.adminAuth!;

        const res = await impersonateClient(db, {
          adminAuth,
          clientId,
          currentClientRawToken: request.cookies[CLIENT_SESSION_COOKIE],
          ipAddress: request.ip,
          userAgent: request.headers['user-agent'] ?? null,
        });

        setSessionCookie(reply, CLIENT_SESSION_COOKIE, res.rawToken, res.maxAgeSec);

        request.log.info(
          {
            audit: 'impersonate_start',
            adminId: adminAuth.admin.id,
            adminEmail: adminAuth.admin.email,
            clientId: res.clientId,
            targetUserId: res.targetUserId,
          },
          'Admin impersonated client cabinet',
        );

        return {
          ok: true,
          redirectUrl: '/',
          clientId: res.clientId,
          companyName: res.companyName,
          expiresAt: res.expiresAt,
        };
      },
    );

    adminScope.get(
      '/api/admin/clients/:id/delete-summary',
      async (request): Promise<AdminClientDeleteSummaryDto> => {
        const clientId = parseIdParam((request.params as { id: string }).id, 'ID клиента');
        return getClientDeleteSummary(db, clientId);
      },
    );

    adminScope.delete(
      '/api/admin/clients/:id',
      async (request, reply): Promise<AdminDeleteClientResponse> => {
        const clientId = parseIdParam((request.params as { id: string }).id, 'ID клиента');
        const adminAuth = request.adminAuth!;

        const result = await deleteClientCompletely(db, clientId);

        const rawClientCookie = request.cookies[CLIENT_SESSION_COOKIE];
        if (rawClientCookie && result.deletedSessionIds.includes(hashToken(rawClientCookie))) {
          clearSessionCookie(reply, CLIENT_SESSION_COOKIE);
        }

        request.log.info(
          {
            audit: 'client_deleted',
            adminId: adminAuth.admin.id,
            adminEmail: adminAuth.admin.email,
            deletedClientId: result.deletedClientId,
            deleted: result.deleted,
          },
          'Admin permanently deleted client and all associated data',
        );

        return {
          ok: true,
          deletedClientId: result.deletedClientId,
          companyName: result.companyName,
          deleted: result.deleted,
        };
      },
    );

    // ---- Tariffs ----
    adminScope.get('/api/admin/tariffs', async (): Promise<AdminTariffDto[]> => {
      const [allTariffs, counts] = await Promise.all([
        db.select().from(tariffs).orderBy(tariffs.id),
        db
          .select({
            tariffId: clients.tariffId,
            count: sql<number>`count(*)::int`,
          })
          .from(clients)
          .groupBy(clients.tariffId),
      ]);

      const countMap = new Map(counts.map((c) => [c.tariffId, Number(c.count)]));

      return allTariffs.map((t) => ({
        id: t.id,
        name: t.name,
        priceRuKopeks: t.priceRuKopeks,
        priceIntlKopeks: t.priceIntlKopeks,
        allowIntl: t.allowIntl,
        isActive: t.isActive,
        clientsCount: countMap.get(t.id) ?? 0,
        createdAt: t.createdAt.toISOString(),
        updatedAt: t.updatedAt.toISOString(),
      }));
    });

    adminScope.post('/api/admin/tariffs', async (request, reply) => {
      const parsed = createTariffSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректные данные тарифа');
      }

      if (
        parsed.data.allowIntl &&
        (parsed.data.priceIntlKopeks === null ||
          parsed.data.priceIntlKopeks === undefined ||
          parsed.data.priceIntlKopeks < 0)
      ) {
        throw badRequest(
          'Для тарифа с международными SMS необходимо указать неотрицательную цену за 1 PDU',
        );
      }

      const [created] = await db
        .insert(tariffs)
        .values({
          name: parsed.data.name,
          priceRuKopeks: parsed.data.priceRuKopeks,
          priceIntlKopeks: parsed.data.allowIntl ? parsed.data.priceIntlKopeks! : null,
          allowIntl: parsed.data.allowIntl,
          isActive: parsed.data.isActive,
        })
        .returning();

      reply.code(201).send({
        id: created.id,
        name: created.name,
        priceRuKopeks: created.priceRuKopeks,
        priceIntlKopeks: created.priceIntlKopeks,
        allowIntl: created.allowIntl,
        isActive: created.isActive,
        clientsCount: 0,
        createdAt: created.createdAt.toISOString(),
        updatedAt: created.updatedAt.toISOString(),
      } satisfies AdminTariffDto);
    });

    adminScope.patch('/api/admin/tariffs/:id', async (request) => {
      const id = parseIdParam((request.params as { id: string }).id, 'ID тарифа');
      const parsed = updateTariffSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректные данные тарифа');
      }

      const [existing] = await db.select().from(tariffs).where(eq(tariffs.id, id)).limit(1);
      if (!existing) throw notFound('Тариф не найден');

      const nextAllowIntl = parsed.data.allowIntl ?? existing.allowIntl;
      const nextPriceIntl =
        parsed.data.priceIntlKopeks !== undefined
          ? parsed.data.priceIntlKopeks
          : existing.priceIntlKopeks;

      if (nextAllowIntl && (nextPriceIntl === null || nextPriceIntl === undefined || nextPriceIntl < 0)) {
        throw badRequest(
          'Для тарифа с международными SMS необходимо указать неотрицательную цену за 1 PDU',
        );
      }

      const [[updated], [clientsCountRow]] = await Promise.all([
        db
          .update(tariffs)
          .set({
            ...parsed.data,
            allowIntl: nextAllowIntl,
            priceIntlKopeks: nextAllowIntl ? nextPriceIntl : null,
            updatedAt: new Date(),
          })
          .where(eq(tariffs.id, id))
          .returning(),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(clients)
          .where(eq(clients.tariffId, id)),
      ]);

      return {
        id: updated.id,
        name: updated.name,
        priceRuKopeks: updated.priceRuKopeks,
        priceIntlKopeks: updated.priceIntlKopeks,
        allowIntl: updated.allowIntl,
        isActive: updated.isActive,
        clientsCount: Number(clientsCountRow?.count ?? 0),
        createdAt: updated.createdAt.toISOString(),
        updatedAt: updated.updatedAt.toISOString(),
      } satisfies AdminTariffDto;
    });

    // ---- Numbers (STRICTLY READ-ONLY sync & listing, outgoing SMS-capable only) ----
    adminScope.get('/api/admin/numbers', async (request) => {
      const q = request.query as { status?: string; search?: string };
      const status =
        q.status && ['all', 'free', 'assigned'].includes(q.status)
          ? (q.status as 'all' | 'free' | 'assigned')
          : 'all';
      return listAdminNumbers(db, { status, search: q.search, pstnProvider });
    });

    adminScope.post('/api/admin/numbers/sync', async () => {
      const res = await syncNumbersFromProvider(db, registry, { pstnProvider });
      return {
        ok: true,
        synced: res.syncedCount,
        syncedCount: res.syncedCount,
        count: res.syncedCount,
        totalScanned: res.totalScanned,
        smsEnabledCount: res.smsEnabledCount,
      };
    });

    // ---- Billing ----
    adminScope.get('/api/admin/billing/summary', async (): Promise<AdminBillingSummaryDto> => {
      const now = new Date();
      const startOfToday = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
      );
      const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

      const [[balRow], [txStatsRow]] = await Promise.all([
        db
          .select({
            totalBalance: sql<string>`COALESCE(SUM(${clients.balanceKopeks}), 0)::text`,
            totalHeld: sql<string>`COALESCE(SUM(${clients.heldKopeks}), 0)::text`,
          })
          .from(clients),
        db
          .select({
            capturedToday: sql<string>`COALESCE(SUM(ABS(${balanceTransactions.amountKopeks})) FILTER (WHERE ${balanceTransactions.txType} = 'capture' AND ${balanceTransactions.createdAt} >= ${startOfToday}), 0)::text`,
            capturedMonth: sql<string>`COALESCE(SUM(ABS(${balanceTransactions.amountKopeks})) FILTER (WHERE ${balanceTransactions.txType} = 'capture'), 0)::text`,
            topupsMonth: sql<string>`COALESCE(SUM(${balanceTransactions.amountKopeks}) FILTER (WHERE ${balanceTransactions.txType} = 'topup'), 0)::text`,
          })
          .from(balanceTransactions)
          .where(gte(balanceTransactions.createdAt, startOfMonth)),
      ]);

      const totalBalanceKopeks = Number(balRow?.totalBalance ?? 0);
      const totalHeldKopeks = Number(balRow?.totalHeld ?? 0);

      return {
        totalBalanceKopeks,
        totalHeldKopeks,
        totalAvailableKopeks: totalBalanceKopeks - totalHeldKopeks,
        capturedTodayKopeks: Number(txStatsRow?.capturedToday ?? 0),
        capturedMonthKopeks: Number(txStatsRow?.capturedMonth ?? 0),
        topupsMonthKopeks: Number(txStatsRow?.topupsMonth ?? 0),
      };
    });

    adminScope.get(
      '/api/admin/billing/transactions',
      async (request): Promise<PaginatedResponse<AdminLedgerTransactionDto>> => {
        const q = request.query as Record<string, string | undefined>;
        const page = parsePositiveInt(q.page, 1, MAX_PAGE);
        const limit = parsePositiveInt(q.limit, 30, 200);
        const cursor = decodeTimeIntIdCursor(q.cursor);
        const offset = cursor ? 0 : (page - 1) * limit;

        const conditions = [];
        if (q.clientId) {
          const cid = Number(q.clientId);
          if (Number.isInteger(cid) && cid > 0 && cid <= MAX_INT4) {
            conditions.push(eq(balanceTransactions.clientId, cid));
          }
        }
        if (
          q.txType &&
          ['topup', 'adjustment', 'hold', 'hold_adjust', 'capture', 'release'].includes(q.txType)
        ) {
          conditions.push(
            eq(
              balanceTransactions.txType,
              q.txType as 'topup' | 'adjustment' | 'hold' | 'hold_adjust' | 'capture' | 'release',
            ),
          );
        }

        const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
        const dataConditions = cursor
          ? [
              ...conditions,
              sql`(${balanceTransactions.createdAt}, ${balanceTransactions.id}) < (${cursor.ts}::timestamptz, ${cursor.id}::int)`,
            ]
          : conditions;
        const dataWhereClause = dataConditions.length > 0 ? and(...dataConditions) : undefined;

        const [total, rawRows] = await Promise.all([
          cursor
            ? Promise.resolve<number | null>(null)
            : db
                .select({ count: sql<number>`count(*)::int` })
                .from(balanceTransactions)
                .where(whereClause)
                .then((r) => r[0]?.count ?? 0),
          db
            .select({
              tx: balanceTransactions,
              clientCompanyName: clients.companyName,
              adminName: admins.fullName,
              cursorTs: sql<string>`to_char(${balanceTransactions.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
            })
            .from(balanceTransactions)
            .innerJoin(clients, eq(balanceTransactions.clientId, clients.id))
            .leftJoin(admins, eq(balanceTransactions.createdByAdminId, admins.id))
            .where(dataWhereClause)
            .orderBy(desc(balanceTransactions.createdAt), desc(balanceTransactions.id))
            .limit(limit + 1)
            .offset(offset),
        ]);

        const hasMore = rawRows.length > limit;
        const rows = hasMore ? rawRows.slice(0, limit) : rawRows;
        const lastRow = rows[rows.length - 1];
        const nextCursor =
          hasMore && lastRow ? encodeTimeIdCursor(lastRow.cursorTs, lastRow.tx.id) : null;

        return {
          items: rows.map((r) => ({
            id: r.tx.id,
            clientId: r.tx.clientId,
            clientCompanyName: r.clientCompanyName,
            outgoingMessageId: r.tx.outgoingMessageId,
            txType: r.tx.txType,
            amountKopeks: Number(r.tx.amountKopeks),
            balanceAfterKopeks: Number(r.tx.balanceAfterKopeks),
            heldAfterKopeks: Number(r.tx.heldAfterKopeks),
            comment: r.tx.comment || null,
            createdByAdminId: r.tx.createdByAdminId,
            createdByAdminName: r.adminName ?? null,
            createdAt: r.tx.createdAt.toISOString(),
          })),
          total,
          page: cursor ? 1 : page,
          limit,
          nextCursor,
          hasMore,
        };
      },
    );

    adminScope.post('/api/admin/billing/adjust', async (request) => {
      const parsed = billingAdjustSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректные параметры операции');
      }

      return manualBalanceOperation(db, {
        clientId: parsed.data.clientId,
        adminId: request.adminAuth!.admin.id,
        txType: parsed.data.txType,
        amountKopeks: parsed.data.amountKopeks,
        comment: parsed.data.comment,
      });
    });

    // ---- SMS Details (Outgoing & Incoming Tasks + Full Diagnostic Payloads) ----
    adminScope.get('/api/admin/details', async (request) => {
      const q = request.query as Record<string, string | undefined>;
      const direction =
        q.direction === 'outgoing' || q.direction === 'incoming' ? q.direction : 'all';
      const clientIdRaw = q.clientId ? Number(q.clientId) : undefined;
      const clientId =
        clientIdRaw && Number.isInteger(clientIdRaw) && clientIdRaw > 0 && clientIdRaw <= MAX_INT4
          ? clientIdRaw
          : undefined;

      return queryAdminSmsTasks(db, {
        direction,
        clientId,
        status: q.status,
        from: q.from,
        to: q.to,
        search: q.search,
        page: parsePositiveInt(q.page, 1, MAX_PAGE),
        limit: parsePositiveInt(q.limit, 30, 200),
        cursor: q.cursor,
        pstnProvider,
      });
    });

    adminScope.get('/api/admin/details/:kind/:id', async (request) => {
      const params = request.params as { kind: string; id: string };
      if (params.kind !== 'outgoing' && params.kind !== 'incoming') {
        throw badRequest('Некорректный тип задачи (ожидается outgoing или incoming)');
      }
      return getAdminSmsTaskDetail(db, params.kind, params.id, { pstnProvider });
    });

    // ---- Dynamic Settings & Diagnostics ----
    adminScope.get('/api/admin/settings', async (request) => {
      const q = request.query as { includeRemote?: string };
      const includeRemote =
        q.includeRemote === undefined
          ? true
          : !['false', '0', 'no'].includes(q.includeRemote.trim().toLowerCase());
      return getAdminSettings(db, registry, includeRemote);
    });

    adminScope.get('/api/admin/settings/remote-webhooks', async () => {
      return getRemoteProviderWebhooks(db, registry);
    });

    adminScope.put('/api/admin/settings', async (request) => {
      const parsed = updateSettingsSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректные параметры настроек');
      }
      return updateAdminSettings(db, parsed.data, registry);
    });

    adminScope.post(
      '/api/admin/settings/test-connection',
      async (): Promise<TestConnectionResponse> => {
        try {
          const settings = await getRawSettings(db);
          const provider = registry.getClient(settings);
          const info = await provider.testConnection();
          return {
            ok: true,
            accountEmail: info.email,
            accountName: info.name,
            tokenExpiresAt: info.tokenExpire ?? null,
            message: `Успешное подключение к Runexis (${info.email})`,
          };
        } catch (err) {
          return {
            ok: false,
            message: err instanceof Error ? err.message : 'Ошибка подключения к Runexis DIDAPI',
          };
        }
      },
    );

    adminScope.post('/api/admin/settings/apply-webhooks', async () => {
      const settings = await getRawSettings(db);
      const { dlrWebhookUrl, inboundWebhookUrl } = buildWebhookUrls(
        settings.publicBaseUrl,
        settings.webhookSecret,
      );
      if (!dlrWebhookUrl || !inboundWebhookUrl) {
        throw badRequest('Укажите публичный URL сервиса (Public Base URL) перед применением вебхуков');
      }

      const provider = registry.getClient(settings);
      await provider.setGlobalDlrUrl(dlrWebhookUrl);
      await provider.setGlobalHookUrl(inboundWebhookUrl);

      return {
        ok: true,
        dlrWebhookUrl,
        inboundWebhookUrl,
      };
    });

    adminScope.post('/api/admin/settings/regenerate-webhook-secret', async () => {
      return regenerateWebhookSecret(db);
    });

    adminScope.post('/api/admin/settings/sync-statistics', async () => {
      const res = await syncStatisticsFromProvider(db, registry);
      return { ok: true, ...res };
    });

    adminScope.post('/api/admin/settings/expire-holds', async () => {
      const res = await expireStaleHolds(db);
      return {
        ok: true,
        expired: res.expiredCount,
        released: res.expiredCount,
      };
    });

    adminScope.get(
      '/api/admin/settings/webhook-logs',
      async (request): Promise<PaginatedResponse<ProviderWebhookLogDto>> => {
        const q = request.query as Record<string, string | undefined>;
        const page = parsePositiveInt(q.page, 1, MAX_PAGE);
        const limit = parsePositiveInt(q.limit, 30, 200);
        const cursor = decodeTimeIntIdCursor(q.cursor);
        const offset = cursor ? 0 : (page - 1) * limit;

        const dataWhere = cursor
          ? sql`(${providerWebhookLogs.receivedAt}, ${providerWebhookLogs.id}) < (${cursor.ts}::timestamptz, ${cursor.id}::int)`
          : undefined;

        const [total, rawRows] = await Promise.all([
          cursor
            ? Promise.resolve<number | null>(null)
            : db
                .select({ count: sql<number>`count(*)::int` })
                .from(providerWebhookLogs)
                .then((r) => r[0]?.count ?? 0),
          db
            .select({
              log: providerWebhookLogs,
              cursorTs: sql<string>`to_char(${providerWebhookLogs.receivedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
            })
            .from(providerWebhookLogs)
            .where(dataWhere)
            .orderBy(desc(providerWebhookLogs.receivedAt), desc(providerWebhookLogs.id))
            .limit(limit + 1)
            .offset(offset),
        ]);

        const hasMore = rawRows.length > limit;
        const rows = hasMore ? rawRows.slice(0, limit) : rawRows;
        const lastRow = rows[rows.length - 1];
        const nextCursor =
          hasMore && lastRow ? encodeTimeIdCursor(lastRow.cursorTs, lastRow.log.id) : null;

        return {
          items: rows.map(({ log: r }) => ({
            id: r.id,
            hookType: r.hookType,
            method: r.method,
            headers: (r.headers ?? {}) as Record<string, unknown>,
            payload: r.parsedPayload ?? r.rawBody,
            parsedOk: r.processed,
            processingError: r.processNote,
            createdAt: r.receivedAt.toISOString(),
          })),
          total,
          page: cursor ? 1 : page,
          limit,
          nextCursor,
          hasMore,
        };
      },
    );

    adminScope.get('/api/admin/settings/queue-health', async () => {
      const [health, summaryRes] = await Promise.all([
        workers.getQueueHealth(),
        db.execute(sql`
          SELECT
            COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
            COUNT(*) FILTER (WHERE status = 'sending')::int AS sending,
            COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
            COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered,
            COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
            COUNT(*) FILTER (WHERE status = 'expired')::int AS expired
          FROM outgoing_messages
        `),
      ]);

      const row = summaryRes.rows[0] as
        | {
            queued: number | string;
            sending: number | string;
            sent: number | string;
            delivered: number | string;
            failed: number | string;
            expired: number | string;
          }
        | undefined;

      return {
        ...health,
        outgoingStatusSummary: {
          queued: Number(row?.queued ?? 0),
          sending: Number(row?.sending ?? 0),
          sent: Number(row?.sent ?? 0),
          delivered: Number(row?.delivered ?? 0),
          failed: Number(row?.failed ?? 0),
          expired: Number(row?.expired ?? 0),
        },
      };
    });
  });
}
