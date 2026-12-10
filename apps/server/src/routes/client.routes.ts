import type {
  ClientBalanceResponse,
  ClientCampaignDto,
  ClientLedgerTransactionDto,
  PaginatedResponse,
  PhoneCarrierInfoDto,
} from '@finenumbers/shared';
import { desc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { balanceTransactions, campaigns } from '../db/schema.js';
import type { PstnLookupProvider } from '../integrations/pstn/pstn-client.js';
import { badRequest, unauthorized } from '../lib/errors.js';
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
  getClientCampaignReportData,
  getClientCampaignSourceFile,
  getClientCampaignWithProgress,
  launchCampaign,
  mapCampaignsWithProgress,
  parseXlsxUpload,
  queryClientIncoming,
  queryClientOutgoing,
  sendSingleSms,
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

function parsePositiveInt(val: unknown, fallback: number): number {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : fallback;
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
      const ctx = await getClientAuthContext(db, rawToken, adminRawToken);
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

    clientScope.get('/api/client/phone-info', async (request): Promise<PhoneCarrierInfoDto> => {
      const q = request.query as Record<string, string | undefined>;
      const phone = (q.phone ?? '').trim();
      if (!phone || phone.length > 32) {
        throw badRequest('Укажите корректный номер телефона');
      }
      return lookupPhoneCarrier(db, phone, { provider: pstnProvider });
    });

    clientScope.post(
      '/api/client/phone-info/batch',
      async (request): Promise<{ items: Record<string, PhoneCarrierInfoDto> }> => {
        const parsed = batchPhoneInfoSchema.safeParse(request.body);
        if (!parsed.success) {
          throw badRequest('Передайте от 1 до 100 номеров для определения оператора');
        }
        const map = await lookupPhoneCarriersBatch(db, parsed.data.phones, {
          provider: pstnProvider,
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
        page: parsePositiveInt(q.page, 1),
        limit: parsePositiveInt(q.limit, 30),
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
        const page = parsePositiveInt(q.page, 1);
        const limit = Math.min(100, parsePositiveInt(q.limit, 20));
        const offset = (page - 1) * limit;

        const [countRes] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(campaigns)
          .where(eq(campaigns.clientId, ctx.client.id));

        const rows = await db
          .select()
          .from(campaigns)
          .where(eq(campaigns.clientId, ctx.client.id))
          .orderBy(desc(campaigns.createdAt))
          .limit(limit)
          .offset(offset);

        const items = await mapCampaignsWithProgress(db, rows);

        return {
          items,
          total: countRes?.count ?? 0,
          page,
          limit,
        };
      },
    );

    clientScope.get('/api/client/campaigns/:id', async (request) => {
      const ctx = request.clientAuth!;
      const params = request.params as { id: string };
      const id = Number(params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw badRequest('Некорректный идентификатор рассылки');
      }
      return getClientCampaignWithProgress(db, ctx.client.id, id);
    });

    clientScope.get('/api/client/campaigns/:id/source.xlsx', async (request, reply) => {
      const ctx = request.clientAuth!;
      const params = request.params as { id: string };
      const id = Number(params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw badRequest('Некорректный идентификатор рассылки');
      }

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
      const id = Number(params.id);
      if (!Number.isInteger(id) || id <= 0) {
        throw badRequest('Некорректный идентификатор рассылки');
      }

      const { campaign, items } = await getClientCampaignReportData(db, ctx.client.id, id, {
        pstnProvider,
        maxLivePstnLookups: 30,
      });

      const exportRows = items.map((item) => ({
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
      }));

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
        exportRows,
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
        page: parsePositiveInt(q.page, 1),
        limit: parsePositiveInt(q.limit, 30),
        pstnProvider,
      });
    });

    clientScope.get(
      '/api/client/ledger',
      async (request): Promise<PaginatedResponse<ClientLedgerTransactionDto>> => {
        const ctx = request.clientAuth!;
        const q = request.query as Record<string, string | undefined>;
        const page = parsePositiveInt(q.page, 1);
        const limit = Math.min(200, parsePositiveInt(q.limit, 30));
        const offset = (page - 1) * limit;

        const [countRes] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(balanceTransactions)
          .where(eq(balanceTransactions.clientId, ctx.client.id));

        const rows = await db
          .select()
          .from(balanceTransactions)
          .where(eq(balanceTransactions.clientId, ctx.client.id))
          .orderBy(desc(balanceTransactions.createdAt), desc(balanceTransactions.id))
          .limit(limit)
          .offset(offset);

        return {
          items: rows.map((r) => ({
            id: r.id,
            outgoingMessageId: r.outgoingMessageId,
            txType: r.txType,
            amountKopeks: Number(r.amountKopeks),
            balanceAfterKopeks: Number(r.balanceAfterKopeks),
            heldAfterKopeks: Number(r.heldAfterKopeks),
            comment: r.comment || null,
            createdAt: r.createdAt.toISOString(),
          })),
          total: countRes?.count ?? 0,
          page,
          limit,
        };
      },
    );

    clientScope.get('/api/client/details/export', async (request, reply) => {
      const ctx = request.clientAuth!;
      const q = request.query as Record<string, string | undefined>;
      const format = (q.format ?? 'xlsx').toLowerCase();

      const data = await queryClientOutgoing(db, ctx.client.id, {
        from: q.from,
        to: q.to,
        sender: q.sender,
        recipient: q.recipient,
        status: q.status,
        campaignId: q.campaignId,
        page: 1,
        limit: 10000,
        maxLimit: 10000,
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

      const dateTag = new Date().toISOString().slice(0, 10);

      if (format === 'csv') {
        const csv = exportOutgoingDetailsCsv(exportRows);
        reply
          .header('Content-Type', 'text/csv; charset=utf-8')
          .header('Content-Disposition', `attachment; filename="sms-details-${dateTag}.csv"`)
          .send(csv);
        return;
      }

      const xlsx = await exportOutgoingDetailsXlsx(exportRows);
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

      const data = await queryClientIncoming(db, ctx.client.id, {
        from: q.from,
        to: q.to,
        receiver: q.receiver,
        search: q.search,
        page: 1,
        limit: 10000,
        maxLimit: 10000,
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

      const dateTag = new Date().toISOString().slice(0, 10);

      if (format === 'csv') {
        const csv = exportIncomingDetailsCsv(exportRows);
        reply
          .header('Content-Type', 'text/csv; charset=utf-8')
          .header(
            'Content-Disposition',
            `attachment; filename="sms-incoming-details-${dateTag}.csv"`,
          )
          .send(csv);
        return;
      }

      const xlsx = await exportIncomingDetailsXlsx(exportRows);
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
