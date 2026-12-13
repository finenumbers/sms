import type {
  ClientBalanceResponse,
  ClientCampaignDto,
  ClientLedgerTransactionDto,
  PaginatedResponse,
  PhoneCarrierInfoDto,
} from '@finenumbers/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { balanceTransactions, campaigns } from '../db/schema.js';
import type { PstnLookupProvider } from '../integrations/pstn/pstn-client.js';
import { decodeTimeIntIdCursor, encodeTimeIdCursor } from '../lib/cursor.js';
import { badRequest, tooManyRequests, unauthorized } from '../lib/errors.js';
import { consumePstnLookupAttempt } from '../lib/rate-limit.js';
import {
  ADMIN_SESSION_COOKIE,
  assertCsrf,
  CLIENT_SESSION_COOKIE,
  getClientAuthContext,
  type ClientAuthContext,
} from '../services/auth.service.js';
import {
  exportCampaignReportXlsx,
  exportIncomingDetailsCsv,
  exportIncomingDetailsXlsx,
  exportOutgoingDetailsCsv,
  exportOutgoingDetailsXlsx,
  generateCampaignTemplateXlsx,
} from '../services/export.service.js';
import { lookupPhoneCarrier, lookupPhoneCarriersBatch } from '../services/pstn.service.js';
import {
  getClientCampaignSourceFile,
  getClientCampaignWithProgress,
  launchCampaign,
  mapCampaignsWithProgress,
  parseXlsxUpload,
  prepareClientCampaignReport,
  queryClientIncoming,
  queryClientOutgoing,
  sendSingleSms,
  streamClientCampaignReportMessages,
} from '../services/sms.service.js';
import type { WorkerRuntime } from '../workers/boss.js';

declare module 'fastify' {
  interface FastifyRequest {
    clientAuth?: ClientAuthContext;
  }
}

const sendSingleSchema = z.object({
  senderNumber: z.string().min(5, 'Выберите номер отправителя'),
  recipientNumber: z.string().min(5, 'Введите номер получателя'),
  text: z.string().min(1, 'Введите текст сообщения'),
});

const launchCampaignSchema = z.object({
  uploadId: z.string().min(1, 'Отсутствует идентификатор загруженного файла'),
  name: z.string().max(255).optional(),
  senderNumber: z.string().min(5, 'Выберите номер отправителя'),
  phoneColumn: z.string().min(1, 'Выберите колонку с номерами'),
  templateText: z.string().min(1, 'Введите текст сообщения'),
});

const batchPhoneInfoSchema = z.object({
  phones: z.array(z.string().trim().min(1).max(32)).min(1).max(100),
});

const MAX_INT4 = 2_147_483_647;
const MAX_PAGE = 10_000;

function parsePositiveInt(val: unknown, fallback: number, maxVal = MAX_INT4): number {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? Math.min(n, maxVal) : fallback;
}

function parseInt4IdParam(raw: string, label = 'идентификатор'): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0 || id > MAX_INT4) {
    throw badRequest(`Некорректный ${label}`);
  }
  return id;
}

function buildXlsxContentDisposition(filename: string, fallbackName: string): string {
  const clean = filename
    .replace(/[/\\]/g, '_')
    .replace(/[\r\n\0"]/g, '')
    .trim();
  const withExt =
    clean.length > 0
      ? clean.toLowerCase().endsWith('.xlsx')
        ? clean
        : `${clean}.xlsx`
      : fallbackName;
  const asciiOnly = withExt.replace(/[^\x20-\x7E]/g, '_').replace(/['";\\]/g, '_');
  const asciiFallback = /^[_.\s-]*\.xlsx$/i.test(asciiOnly) ? fallbackName : asciiOnly;
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(withExt)}`;
}

export function registerClientRoutes(
  app: FastifyInstance,
  db: Database,
  workers: WorkerRuntime,
  pstnProvider?: PstnLookupProvider,
): void {
  app.register(async (clientScope) => {
    clientScope.addHook('preHandler', async (request: FastifyRequest) => {
      const rawToken = request.cookies[CLIENT_SESSION_COOKIE];
      const adminRawToken = request.cookies[ADMIN_SESSION_COOKIE];
      const ctx = await getClientAuthContext(db, rawToken, adminRawToken, {
        includeNumbers: false,
      });
      if (!ctx) {
        throw unauthorized('Требуется авторизация в личном кабинете');
      }
      assertCsrf(request, ctx.csrfToken);
      request.clientAuth = ctx;
    });

    clientScope.get('/api/client/balance', async (request): Promise<ClientBalanceResponse> => {
      const ctx = request.clientAuth!;
      return {
        clientId: ctx.client.id,
        balanceKopeks: ctx.client.balanceKopeks,
        heldKopeks: ctx.client.heldKopeks,
        availableKopeks: ctx.client.availableKopeks,
      };
    });

    clientScope.get('/api/client/phone-info', async (request, reply): Promise<PhoneCarrierInfoDto> => {
      const ctx = request.clientAuth!;
      const limitRes = consumePstnLookupAttempt(ctx.client.id);
      if (!limitRes.allowed) {
        reply.header('Retry-After', String(limitRes.retryAfterSec));
        throw tooManyRequests(
          'Слишком много запросов определения оператора. Повторите попытку позже.',
          limitRes.retryAfterSec,
        );
      }
      const q = request.query as Record<string, string | undefined>;
      const phone = (q.phone ?? '').trim();
      if (!phone || phone.length > 32) {
        throw badRequest('Укажите корректный номер телефона');
      }
      return lookupPhoneCarrier(db, phone, { provider: pstnProvider });
    });

    clientScope.post(
      '/api/client/phone-info/batch',
      async (request, reply): Promise<{ items: Record<string, PhoneCarrierInfoDto> }> => {
        const ctx = request.clientAuth!;
        const limitRes = consumePstnLookupAttempt(ctx.client.id);
        if (!limitRes.allowed) {
          reply.header('Retry-After', String(limitRes.retryAfterSec));
          throw tooManyRequests(
            'Слишком много запросов определения оператора. Повторите попытку позже.',
            limitRes.retryAfterSec,
          );
        }
        const parsed = batchPhoneInfoSchema.safeParse(request.body);
        if (!parsed.success) {
          throw badRequest('Передайте от 1 до 100 номеров для определения оператора');
        }
        const map = await lookupPhoneCarriersBatch(db, parsed.data.phones, {
          provider: pstnProvider,
          maxLiveLookups: 15,
          timeBudgetMs: 3_000,
        });
        const items: Record<string, PhoneCarrierInfoDto> = {};
        for (const [key, val] of map.entries()) {
          items[key] = val;
        }
        return { items };
      },
    );

    clientScope.get('/api/client/outgoing', async (request) => {
      const ctx = request.clientAuth!;
      const q = request.query as Record<string, string | undefined>;
      return queryClientOutgoing(db, ctx.client.id, {
        from: q.from,
        to: q.to,
        sender: q.sender,
        recipient: q.recipient,
        status: q.status,
        campaignId: q.campaignId,
        page: parsePositiveInt(q.page, 1, MAX_PAGE),
        limit: parsePositiveInt(q.limit, 30, 200),
        cursor: q.cursor,
        pstnProvider,
      });
    });

    clientScope.post('/api/client/outgoing/single', async (request) => {
      const ctx = request.clientAuth!;
      const parsed = sendSingleSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректные параметры отправки');
      }

      return sendSingleSms(db, {
        clientId: ctx.client.id,
        senderNumber: parsed.data.senderNumber,
        recipientNumber: parsed.data.recipientNumber,
        text: parsed.data.text,
        enqueueSend: workers.enqueueSend,
        pstnProvider,
      });
    });

    clientScope.get('/api/client/campaigns/template.xlsx', async (_request, reply) => {
      const buffer = await generateCampaignTemplateXlsx();
      reply
        .header(
          'Content-Type',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        )
        .header('Content-Disposition', 'attachment; filename="finenumbers-sms-template.xlsx"')
        .send(buffer);
    });

    clientScope.post('/api/client/campaigns/parse-xlsx', async (request) => {
      const ctx = request.clientAuth!;
      const file = await request.file();
      if (!file) {
        throw badRequest('Загрузите файл формата .xlsx');
      }
      const filename = file.filename || 'upload.xlsx';
      if (!filename.toLowerCase().endsWith('.xlsx')) {
        throw badRequest('Поддерживаются только файлы Excel (.xlsx)');
      }
      const buffer = await file.toBuffer();
      if (buffer.length === 0) {
        throw badRequest('Загруженный файл пуст');
      }
      return parseXlsxUpload(db, {
        clientId: ctx.client.id,
        filename,
        buffer,
      });
    });

    clientScope.post('/api/client/campaigns/launch', async (request) => {
      const ctx = request.clientAuth!;
      const parsed = launchCampaignSchema.safeParse(request.body);
      if (!parsed.success) {
        throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректные параметры рассылки');
      }

      return launchCampaign(db, {
        clientId: ctx.client.id,
        uploadId: parsed.data.uploadId,
        name: parsed.data.name,
        senderNumber: parsed.data.senderNumber,
        phoneColumn: parsed.data.phoneColumn,
        templateText: parsed.data.templateText,
        enqueueSendBatch: workers.enqueueSendBatch,
      });
    });

    clientScope.get(
      '/api/client/campaigns',
      async (request): Promise<PaginatedResponse<ClientCampaignDto>> => {
        const ctx = request.clientAuth!;
        const q = request.query as Record<string, string | undefined>;
        const page = parsePositiveInt(q.page, 1, MAX_PAGE);
        const limit = parsePositiveInt(q.limit, 20, 100);
        const cursor = decodeTimeIntIdCursor(q.cursor);
        const offset = cursor ? 0 : (page - 1) * limit;

        const baseWhere = eq(campaigns.clientId, ctx.client.id);
        const dataWhere = cursor
          ? and(
              baseWhere,
              sql`(${campaigns.createdAt}, ${campaigns.id}) < (${cursor.ts}::timestamptz, ${cursor.id}::int)`,
            )
          : baseWhere;

        const [total, rawRows] = await Promise.all([
          cursor
            ? Promise.resolve<number | null>(null)
            : db
                .select({ count: sql<number>`count(*)::int` })
                .from(campaigns)
                .where(baseWhere)
                .then((r) => r[0]?.count ?? 0),
          db
            .select({
              campaign: campaigns,
              cursorTs: sql<string>`to_char(${campaigns.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
            })
            .from(campaigns)
            .where(dataWhere)
            .orderBy(desc(campaigns.createdAt), desc(campaigns.id))
            .limit(limit + 1)
            .offset(offset),
        ]);

        const hasMore = rawRows.length > limit;
        const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
        const lastRow = pageRows[pageRows.length - 1];
        const nextCursor =
          hasMore && lastRow ? encodeTimeIdCursor(lastRow.cursorTs, lastRow.campaign.id) : null;

        const items = await mapCampaignsWithProgress(
          db,
          pageRows.map((r) => r.campaign),
        );

        return {
          items,
          total,
          page: cursor ? 1 : page,
          limit,
          nextCursor,
          hasMore,
        };
      },
    );

    clientScope.get('/api/client/campaigns/:id', async (request) => {
      const ctx = request.clientAuth!;
      const params = request.params as { id: string };
      const id = parseInt4IdParam(params.id, 'идентификатор рассылки');
      return getClientCampaignWithProgress(db, ctx.client.id, id);
    });

    clientScope.get('/api/client/campaigns/:id/source.xlsx', async (request, reply) => {
      const ctx = request.clientAuth!;
      const params = request.params as { id: string };
      const id = parseInt4IdParam(params.id, 'идентификатор рассылки');

      const { filename, data } = await getClientCampaignSourceFile(db, ctx.client.id, id);
      reply
        .header(
          'Content-Type',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        )
        .header(
          'Content-Disposition',
          buildXlsxContentDisposition(filename, `campaign-${id}-source.xlsx`),
        )
        .send(data);
    });

    clientScope.get('/api/client/campaigns/:id/report.xlsx', async (request, reply) => {
      const ctx = request.clientAuth!;
      const params = request.params as { id: string };
      const id = parseInt4IdParam(params.id, 'идентификатор рассылки');

      const campaign = await prepareClientCampaignReport(db, ctx.client.id, id);

      async function* streamExportRows() {
        for await (const item of streamClientCampaignReportMessages(
          db,
          ctx.client.id,
          id,
          campaign.name,
          {
            pstnProvider,
            maxLivePstnLookups: 30,
          },
        )) {
          yield {
            createdAt: item.createdAt,
            campaignName: campaign.name,
            senderNumber: item.senderNumber,
            recipientNumber: item.recipientNumber,
            recipientOperator: item.recipientOperator,
            recipientGar: item.recipientGar,
            text: item.text,
            pdu: item.actualPdu ?? item.estimatedPdu,
            status: item.status,
            billingStatus: item.billingStatus,
            heldKopeks: item.heldKopeks,
            chargedKopeks: item.chargedKopeks,
            deliveredAt: item.deliveredAt,
            errorMessage: item.errorMessage,
          };
        }
      }

      const xlsx = await exportCampaignReportXlsx(
        {
          campaignId: campaign.id,
          campaignName: campaign.name,
          sourceFilename: campaign.sourceFilename,
          senderNumber: campaign.senderNumber,
          createdAt: campaign.createdAt,
          completedAt: campaign.completedAt,
          totalRecipients: campaign.validRows,
          deliveredCount: campaign.deliveredCount ?? 0,
          failedCount: campaign.failedCount ?? 0,
          expiredCount: campaign.expiredCount ?? 0,
        },
        streamExportRows(),
      );

      const dateTag = new Date().toISOString().slice(0, 10);
      reply
        .header(
          'Content-Type',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        )
        .header(
          'Content-Disposition',
          `attachment; filename="campaign-${campaign.id}-report-${dateTag}.xlsx"`,
        )
        .send(xlsx);
    });

    clientScope.get('/api/client/incoming', async (request) => {
      const ctx = request.clientAuth!;
      const q = request.query as Record<string, string | undefined>;
      return queryClientIncoming(db, ctx.client.id, {
        from: q.from,
        to: q.to,
        receiver: q.receiver,
        search: q.search,
        page: parsePositiveInt(q.page, 1, MAX_PAGE),
        limit: parsePositiveInt(q.limit, 30, 200),
        cursor: q.cursor,
        pstnProvider,
      });
    });

    clientScope.get(
      '/api/client/ledger',
      async (request): Promise<PaginatedResponse<ClientLedgerTransactionDto>> => {
        const ctx = request.clientAuth!;
        const q = request.query as Record<string, string | undefined>;
        const page = parsePositiveInt(q.page, 1, MAX_PAGE);
        const limit = parsePositiveInt(q.limit, 30, 200);
        const cursor = decodeTimeIntIdCursor(q.cursor);
        const offset = cursor ? 0 : (page - 1) * limit;

        const baseWhere = eq(balanceTransactions.clientId, ctx.client.id);
        const dataWhere = cursor
          ? and(
              baseWhere,
              sql`(${balanceTransactions.createdAt}, ${balanceTransactions.id}) < (${cursor.ts}::timestamptz, ${cursor.id}::int)`,
            )
          : baseWhere;

        const [total, rawRows] = await Promise.all([
          cursor
            ? Promise.resolve<number | null>(null)
            : db
                .select({ count: sql<number>`count(*)::int` })
                .from(balanceTransactions)
                .where(baseWhere)
                .then((r) => r[0]?.count ?? 0),
          db
            .select({
              tx: balanceTransactions,
              cursorTs: sql<string>`to_char(${balanceTransactions.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
            })
            .from(balanceTransactions)
            .where(dataWhere)
            .orderBy(desc(balanceTransactions.createdAt), desc(balanceTransactions.id))
            .limit(limit + 1)
            .offset(offset),
        ]);

        const hasMore = rawRows.length > limit;
        const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
        const lastRow = pageRows[pageRows.length - 1];
        const nextCursor =
          hasMore && lastRow ? encodeTimeIdCursor(lastRow.cursorTs, lastRow.tx.id) : null;

        return {
          items: pageRows.map(({ tx: r }) => ({
            id: r.id,
            outgoingMessageId: r.outgoingMessageId,
            txType: r.txType,
            amountKopeks: Number(r.amountKopeks),
            balanceAfterKopeks: Number(r.balanceAfterKopeks),
            heldAfterKopeks: Number(r.heldAfterKopeks),
            comment: r.comment || null,
            createdAt: r.createdAt.toISOString(),
          })),
          total,
          page: cursor ? 1 : page,
          limit,
          nextCursor,
          hasMore,
        };
      },
    );

    clientScope.get('/api/client/details/export', async (request, reply) => {
      const ctx = request.clientAuth!;
      const q = request.query as Record<string, string | undefined>;
      const format = (q.format ?? 'xlsx').toLowerCase();

      const exportLimit = 10000;
      const data = await queryClientOutgoing(db, ctx.client.id, {
        from: q.from,
        to: q.to,
        sender: q.sender,
        recipient: q.recipient,
        status: q.status,
        campaignId: q.campaignId,
        page: 1,
        limit: exportLimit,
        maxLimit: exportLimit,
        pstnProvider,
        maxLivePstnLookups: 30,
      });

      const exportRows = data.items.map((item) => ({
        createdAt: item.createdAt,
        campaignName: item.campaignName,
        senderNumber: item.senderNumber,
        recipientNumber: item.recipientNumber,
        recipientOperator: item.recipientOperator,
        recipientGar: item.recipientGar,
        text: item.text,
        pdu: item.actualPdu ?? item.estimatedPdu,
        status: item.status,
        billingStatus: item.billingStatus,
        heldKopeks: item.heldKopeks,
        chargedKopeks: item.chargedKopeks,
        errorMessage: item.errorMessage,
      }));

      const totalRows = data.total ?? exportRows.length;
      const truncated = totalRows > exportRows.length;
      const exportMeta = { truncated, totalRows, exportLimit };
      const dateTag = new Date().toISOString().slice(0, 10);

      reply
        .header('X-Export-Limit', String(exportLimit))
        .header('X-Export-Total', String(totalRows))
        .header('X-Export-Truncated', truncated ? 'true' : 'false');

      if (format === 'csv') {
        const csv = exportOutgoingDetailsCsv(exportRows, exportMeta);
        reply
          .header('Content-Type', 'text/csv; charset=utf-8')
          .header('Content-Disposition', `attachment; filename="sms-details-${dateTag}.csv"`)
          .send(csv);
        return;
      }

      const xlsx = await exportOutgoingDetailsXlsx(exportRows, exportMeta);
      reply
        .header(
          'Content-Type',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        )
        .header('Content-Disposition', `attachment; filename="sms-details-${dateTag}.xlsx"`)
        .send(xlsx);
    });

    clientScope.get('/api/client/details/incoming/export', async (request, reply) => {
      const ctx = request.clientAuth!;
      const q = request.query as Record<string, string | undefined>;
      const format = (q.format ?? 'xlsx').toLowerCase();

      const exportLimit = 10000;
      const data = await queryClientIncoming(db, ctx.client.id, {
        from: q.from,
        to: q.to,
        receiver: q.receiver,
        search: q.search,
        page: 1,
        limit: exportLimit,
        maxLimit: exportLimit,
        pstnProvider,
        maxLivePstnLookups: 30,
      });

      const exportRows = data.items.map((item) => ({
        receivedAt: item.receivedAt,
        senderNumber: item.senderNumber,
        senderOperator: item.senderOperator,
        senderGar: item.senderGar,
        receiverNumber: item.receiverNumber,
        text: item.text,
      }));

      const totalRows = data.total ?? exportRows.length;
      const truncated = totalRows > exportRows.length;
      const exportMeta = { truncated, totalRows, exportLimit };
      const dateTag = new Date().toISOString().slice(0, 10);

      reply
        .header('X-Export-Limit', String(exportLimit))
        .header('X-Export-Total', String(totalRows))
        .header('X-Export-Truncated', truncated ? 'true' : 'false');

      if (format === 'csv') {
        const csv = exportIncomingDetailsCsv(exportRows, exportMeta);
        reply
          .header('Content-Type', 'text/csv; charset=utf-8')
          .header(
            'Content-Disposition',
            `attachment; filename="sms-incoming-details-${dateTag}.csv"`,
          )
          .send(csv);
        return;
      }

      const xlsx = await exportIncomingDetailsXlsx(exportRows, exportMeta);
      reply
        .header(
          'Content-Type',
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        )
        .header(
          'Content-Disposition',
          `attachment; filename="sms-incoming-details-${dateTag}.xlsx"`,
        )
        .send(xlsx);
    });
  });
}
