import type {
  ClientBalanceResponse,
  ClientCampaignDto,
  ClientLedgerTransactionDto,
  PaginatedResponse,
} from '@finenumbers/shared';
import { desc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import { balanceTransactions, campaigns } from '../db/schema.js';
import { badRequest, unauthorized } from '../lib/errors.js';
import {
  ADMIN_SESSION_COOKIE,
  assertCsrf,
  CLIENT_SESSION_COOKIE,
  getClientAuthContext,
  type ClientAuthContext,
} from '../services/auth.service.js';
import {
  exportOutgoingDetailsCsv,
  exportOutgoingDetailsXlsx,
  generateCampaignTemplateXlsx,
} from '../services/export.service.js';
import {
  getClientCampaignWithProgress,
  launchCampaign,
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

function parsePositiveInt(val: unknown, fallback: number): number {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function registerClientRoutes(
  app: FastifyInstance,
  db: Database,
  workers: WorkerRuntime,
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

        const items = await Promise.all(
          rows.map((r) => getClientCampaignWithProgress(db, ctx.client.id, r.id)),
        );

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
      });

      const exportRows = data.items.map((item) => ({
        createdAt: item.createdAt,
        campaignName: item.campaignName,
        senderNumber: item.senderNumber,
        recipientNumber: item.recipientNumber,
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
  });
}
