import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import {
  analyzeSmsText,
  calculateSmsCostKopeks,
  normalizePhone,
  renderTemplate,
  type ClientCampaignDto,
  type ClientIncomingMessageDto,
  type ClientOutgoingMessageDto,
  type PaginatedResponse,
  type ParsedXlsxResponse,
  type SendSingleSmsResponse,
} from '@finenumbers/shared';
import { and, desc, eq, gte, ilike, inArray, lte, or, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  campaigns,
  clients,
  incomingMessages,
  outgoingMessages,
  tariffs,
  type OutgoingMessageRow,
} from '../db/schema.js';
import { getProviderRegistry, type ProviderRegistry } from '../integrations/runexis/factory.js';
import { RunexisApiError } from '../integrations/runexis/live-client.js';
import { badRequest, forbidden, notFound, sanitizeClientError } from '../lib/errors.js';
import {
  adjustHold,
  captureHold,
  createHoldInTx,
  lockClientForUpdate,
  releaseHold,
} from './billing.service.js';
import { findActiveClientIdByPhoneNumber, getClientActiveNumber } from './numbers.service.js';
import { getRawSettings, touchSyncTimestamp } from './settings.service.js';

export interface ParsedXlsxSession extends ParsedXlsxResponse {
  clientId: number;
  createdAtMs: number;
}

const UPLOAD_TTL_MS = 30 * 60 * 1000;
const uploadStore = new Map<string, ParsedXlsxSession>();

function pruneExpiredUploads(): void {
  const now = Date.now();
  for (const [id, session] of uploadStore.entries()) {
    if (now - session.createdAtMs > UPLOAD_TTL_MS) {
      uploadStore.delete(id);
    }
  }
}

export function clearUploadStore(): void {
  uploadStore.clear();
}

function cellValueToString(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number') {
    return Number.isInteger(val) ? val.toFixed(0) : String(val);
  }
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') {
    if ('text' in val && typeof val.text === 'string') return val.text.trim();
    if ('result' in val && val.result !== undefined && val.result !== null) {
      return cellValueToString(val.result as ExcelJS.CellValue);
    }
    if ('richText' in val && Array.isArray(val.richText)) {
      return val.richText.map((r) => r.text ?? '').join('').trim();
    }
  }
  return String(val).trim();
}

function detectPhoneColumn(columns: string[]): string {
  const patterns = ['phone', 'телефон', 'номер', 'tel', 'mobile', 'msisdn', 'тел'];
  for (const col of columns) {
    const lower = col.toLowerCase();
    if (patterns.some((p) => lower === p || lower.includes(p))) {
      return col;
    }
  }
  return columns[0] ?? '';
}

export async function parseXlsxUpload(
  db: Database,
  params: {
    clientId: number;
    filename: string;
    buffer: Buffer;
  },
): Promise<ParsedXlsxResponse> {
  pruneExpiredUploads();

  const settings = await getRawSettings(db);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(params.buffer as unknown as ArrayBuffer);
  } catch {
    throw badRequest('Не удалось прочитать файл .xlsx. Убедитесь, что файл не повреждён.');
  }

  const worksheet = workbook.worksheets[0];
  if (!worksheet) {
    throw badRequest('Файл .xlsx не содержит листов');
  }

  const headerRow = worksheet.getRow(1);
  const rawColumns: Array<{ colIndex: number; name: string }> = [];
  const usedNames = new Set<string>();

  headerRow.eachCell({ includeEmpty: false }, (cell, colNumber) => {
    let name = cellValueToString(cell.value);
    if (!name) return;
    if (usedNames.has(name)) {
      let suffix = 2;
      while (usedNames.has(`${name}_${suffix}`)) suffix += 1;
      name = `${name}_${suffix}`;
    }
    usedNames.add(name);
    rawColumns.push({ colIndex: colNumber, name });
  });

  if (rawColumns.length === 0) {
    throw badRequest('Первая строка файла .xlsx должна содержать названия колонок');
  }

  const rows: Record<string, string>[] = [];
  const maxRows = settings.maxXlsxRows;

  for (let rowNum = 2; rowNum <= worksheet.rowCount; rowNum += 1) {
    const row = worksheet.getRow(rowNum);
    const record: Record<string, string> = {};
    let hasAnyValue = false;

    for (const col of rawColumns) {
      const value = cellValueToString(row.getCell(col.colIndex).value);
      record[col.name] = value;
      if (value.length > 0) hasAnyValue = true;
    }

    if (!hasAnyValue) continue;
    rows.push(record);

    if (rows.length > maxRows) {
      throw badRequest(
        `Превышен максимально допустимый размер файла: максимум ${maxRows} строк`,
        'MAX_XLSX_ROWS_EXCEEDED',
      );
    }
  }

  if (rows.length === 0) {
    throw badRequest('Файл .xlsx не содержит строк с данными');
  }

  const columns = rawColumns.map((c) => c.name);
  const detectedPhoneColumn = detectPhoneColumn(columns);
  const uploadId = crypto.randomUUID();

  uploadStore.set(uploadId, {
    uploadId,
    clientId: params.clientId,
    filename: params.filename,
    columns,
    detectedPhoneColumn,
    totalRows: rows.length,
    rows,
    createdAtMs: Date.now(),
  });

  return {
    uploadId,
    filename: params.filename,
    columns,
    detectedPhoneColumn,
    totalRows: rows.length,
    rows,
  };
}

function getPriceForDirection(
  tariff: { priceRuKopeks: number; priceIntlKopeks: number | null; allowIntl: boolean },
  direction: 'ru' | 'intl',
): number | null {
  if (direction === 'ru') return tariff.priceRuKopeks;
  if (!tariff.allowIntl || tariff.priceIntlKopeks === null) return null;
  return tariff.priceIntlKopeks;
}

export function toClientOutgoingDto(
  row: OutgoingMessageRow,
  campaignName?: string | null,
): ClientOutgoingMessageDto {
  return {
    id: row.id,
    campaignId: row.campaignId,
    campaignName: campaignName ?? null,
    senderNumber: row.senderNumber,
    recipientNumber: row.recipientNumber,
    text: row.text,
    direction: row.direction,
    estimatedPdu: row.estimatedPdu,
    actualPdu: row.actualPdu,
    pricePerPduKopeks: row.pricePerPduKopeks,
    heldKopeks: Number(row.heldKopeks),
    chargedKopeks: Number(row.chargedKopeks),
    status: row.status,
    billingStatus: row.billingStatus,
    errorMessage: row.clientErrorMessage,
    sentAt: row.sentAt?.toISOString() ?? null,
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

export async function sendSingleSms(
  db: Database,
  params: {
    clientId: number;
    senderNumber: string;
    recipientNumber: string;
    text: string;
    enqueueSend?: (messageId: string) => Promise<void>;
  },
): Promise<SendSingleSmsResponse> {
  const settings = await getRawSettings(db);
  const sender = await getClientActiveNumber(db, params.clientId, params.senderNumber);
  if (!sender) {
    throw forbidden('Выбранный номер отправителя не закреплён за вашим аккаунтом');
  }

  const phone = normalizePhone(params.recipientNumber);
  if (!phone.valid || !phone.normalized || !phone.direction) {
    throw badRequest(phone.error ?? 'Некорректный номер получателя');
  }

  if (phone.direction === 'ru' && !sender.smsDomOut) {
    throw badRequest('На выбранном номере не подключена отправка SMS по РФ');
  }
  if (phone.direction === 'intl' && !sender.smsIntOut) {
    throw badRequest('На выбранном номере не подключена международная отправка SMS');
  }

  // Strictly NO variable evaluation in single SMS
  const rawText = params.text;
  const pduInfo = analyzeSmsText(rawText);
  if (pduInfo.pduCount < 1) {
    throw badRequest('Текст сообщения не может быть пустым');
  }
  if (pduInfo.pduCount > settings.maxSmsPdu) {
    throw badRequest(
      `Сообщение слишком длинное: ${pduInfo.pduCount} сегментов (максимум ${settings.maxSmsPdu})`,
    );
  }

  const expiresAt = new Date(Date.now() + settings.dlrTtlHours * 3600 * 1000);

  const created = await db.transaction(async (tx) => {
    const lockedClient = await lockClientForUpdate(tx, params.clientId);
    if (!lockedClient.isActive) {
      throw forbidden('Аккаунт заблокирован');
    }

    const [tariff] = await tx
      .select()
      .from(tariffs)
      .where(eq(tariffs.id, lockedClient.tariffId))
      .limit(1);

    if (!tariff) {
      throw badRequest('Тариф клиента не настроен');
    }

    const pricePerPdu = getPriceForDirection(tariff, phone.direction!);
    if (pricePerPdu === null) {
      throw badRequest('Отправка на международные номера недоступна на вашем тарифе');
    }

    const estimatedCost = calculateSmsCostKopeks(pduInfo.pduCount, pricePerPdu);

    const [msg] = await tx
      .insert(outgoingMessages)
      .values({
        clientId: params.clientId,
        campaignId: null,
        senderNumber: sender.phoneNumber,
        recipientNumber: phone.normalized!,
        text: rawText,
        direction: phone.direction!,
        estimatedPdu: pduInfo.pduCount,
        pricePerPduKopeks: pricePerPdu,
        heldKopeks: estimatedCost,
        chargedKopeks: 0,
        status: 'queued',
        billingStatus: 'held',
        expiresAt,
      })
      .returning();

    const balanceAfter = await createHoldInTx(tx, {
      clientId: params.clientId,
      outgoingMessageId: msg.id,
      amountKopeks: estimatedCost,
      comment: `Резерв: SMS на ${phone.normalized} (${pduInfo.pduCount} PDU)`,
      lockedClient,
    });

    return {
      message: msg,
      balanceKopeks: balanceAfter.balanceAfterKopeks,
      heldKopeks: balanceAfter.heldAfterKopeks,
      availableKopeks: balanceAfter.balanceAfterKopeks - balanceAfter.heldAfterKopeks,
    };
  });

  if (params.enqueueSend) {
    await params.enqueueSend(created.message.id);
  }

  return {
    message: toClientOutgoingDto(created.message),
    balance: {
      balanceKopeks: created.balanceKopeks,
      heldKopeks: created.heldKopeks,
      availableKopeks: created.availableKopeks,
    },
  };
}

export async function launchCampaign(
  db: Database,
  params: {
    clientId: number;
    uploadId: string;
    name?: string;
    senderNumber: string;
    phoneColumn: string;
    templateText: string;
    enqueueSendBatch?: (messageIds: string[]) => Promise<void>;
  },
) {
  pruneExpiredUploads();

  const upload = uploadStore.get(params.uploadId);
  if (!upload || upload.clientId !== params.clientId) {
    throw notFound('Загруженный файл не найден или срок его хранения истёк. Загрузите файл заново.');
  }

  if (!upload.columns.includes(params.phoneColumn)) {
    throw badRequest('Выбранная колонка с номером телефона не найдена в файле');
  }

  if (!params.templateText || params.templateText.trim().length === 0) {
    throw badRequest('Текст рассылки не может быть пустым');
  }

  const settings = await getRawSettings(db);
  const sender = await getClientActiveNumber(db, params.clientId, params.senderNumber);
  if (!sender) {
    throw forbidden('Выбранный номер отправителя не закреплён за вашим аккаунтом');
  }

  const [clientRow] = await db
    .select({
      client: clients,
      tariff: tariffs,
    })
    .from(clients)
    .innerJoin(tariffs, eq(clients.tariffId, tariffs.id))
    .where(eq(clients.id, params.clientId))
    .limit(1);

  if (!clientRow || !clientRow.client.isActive) {
    throw forbidden('Аккаунт заблокирован');
  }

  interface PreparedRow {
    recipientNumber: string;
    direction: 'ru' | 'intl';
    text: string;
    estimatedPdu: number;
    pricePerPduKopeks: number;
    costKopeks: number;
  }

  const prepared: PreparedRow[] = [];
  const seenPhones = new Set<string>();
  const skipReasons = {
    invalidPhone: 0,
    duplicatePhone: 0,
    missingVariables: 0,
    directionNotAllowed: 0,
    pduLimitExceeded: 0,
    emptyText: 0,
  };

  for (const row of upload.rows) {
    const rawPhone = row[params.phoneColumn] ?? '';
    const phone = normalizePhone(rawPhone);
    if (!phone.valid || !phone.normalized || !phone.direction) {
      skipReasons.invalidPhone += 1;
      continue;
    }
    if (seenPhones.has(phone.normalized)) {
      skipReasons.duplicatePhone += 1;
      continue;
    }
    if (
      (phone.direction === 'ru' && !sender.smsDomOut) ||
      (phone.direction === 'intl' && !sender.smsIntOut)
    ) {
      skipReasons.directionNotAllowed += 1;
      continue;
    }

    const pricePerPdu = getPriceForDirection(clientRow.tariff, phone.direction);
    if (pricePerPdu === null) {
      skipReasons.directionNotAllowed += 1;
      continue;
    }

    const rendered = renderTemplate(params.templateText, row);
    if (rendered.missingVars.length > 0) {
      skipReasons.missingVariables += 1;
      continue;
    }

    const pduInfo = analyzeSmsText(rendered.text);
    if (pduInfo.pduCount < 1) {
      skipReasons.emptyText += 1;
      continue;
    }
    if (pduInfo.pduCount > settings.maxSmsPdu) {
      skipReasons.pduLimitExceeded += 1;
      continue;
    }

    seenPhones.add(phone.normalized);
    prepared.push({
      recipientNumber: phone.normalized,
      direction: phone.direction,
      text: rendered.text,
      estimatedPdu: pduInfo.pduCount,
      pricePerPduKopeks: pricePerPdu,
      costKopeks: calculateSmsCostKopeks(pduInfo.pduCount, pricePerPdu),
    });
  }

  if (prepared.length === 0) {
    throw badRequest(
      'Нет ни одной валидной строки для отправки после проверки номеров и переменных',
      'NO_VALID_ROWS',
      { skipReasons },
    );
  }

  const totalRows = upload.rows.length;
  const skippedRows = totalRows - prepared.length;
  const totalPduEstimated = prepared.reduce((acc, item) => acc + item.estimatedPdu, 0);
  const totalEstimatedCost = prepared.reduce((acc, item) => acc + item.costKopeks, 0);
  const campaignName =
    params.name?.trim() || `Рассылка ${upload.filename || new Date().toISOString().slice(0, 10)}`;
  const expiresAt = new Date(Date.now() + settings.dlrTtlHours * 3600 * 1000);

  const created = await db.transaction(async (tx) => {
    const lockedClient = await lockClientForUpdate(tx, params.clientId);
    if (!lockedClient.isActive) {
      throw forbidden('Аккаунт заблокирован');
    }

    if (lockedClient.availableKopeks < totalEstimatedCost) {
      throw badRequest(
        'Недостаточно доступных средств на балансе для запуска рассылки',
        'INSUFFICIENT_BALANCE',
        {
          requiredKopeks: totalEstimatedCost,
          availableKopeks: lockedClient.availableKopeks,
        },
      );
    }

    const [campaign] = await tx
      .insert(campaigns)
      .values({
        clientId: params.clientId,
        senderNumber: sender.phoneNumber,
        name: campaignName,
        templateText: params.templateText,
        sourceFilename: upload.filename,
        status: 'processing',
        totalRows,
        validRows: prepared.length,
        skippedRows,
        totalPduEstimated,
        estimatedCostKopeks: totalEstimatedCost,
      })
      .returning();

    const messageIds: string[] = [];
    for (const item of prepared) {
      const [msg] = await tx
        .insert(outgoingMessages)
        .values({
          clientId: params.clientId,
          campaignId: campaign.id,
          senderNumber: sender.phoneNumber,
          recipientNumber: item.recipientNumber,
          text: item.text,
          direction: item.direction,
          estimatedPdu: item.estimatedPdu,
          pricePerPduKopeks: item.pricePerPduKopeks,
          heldKopeks: item.costKopeks,
          chargedKopeks: 0,
          status: 'queued',
          billingStatus: 'held',
          expiresAt,
        })
        .returning({ id: outgoingMessages.id });

      await createHoldInTx(tx, {
        clientId: params.clientId,
        outgoingMessageId: msg.id,
        amountKopeks: item.costKopeks,
        comment: `Резерв: рассылка «${campaignName}», ${item.recipientNumber}`,
        lockedClient,
      });

      messageIds.push(msg.id);
    }

    return {
      campaign,
      messageIds,
      balance: {
        balanceKopeks: lockedClient.balanceKopeks,
        heldKopeks: lockedClient.heldKopeks,
        availableKopeks: lockedClient.availableKopeks,
      },
    };
  });

  uploadStore.delete(params.uploadId);

  if (params.enqueueSendBatch) {
    await params.enqueueSendBatch(created.messageIds);
  }

  const campaignDto: ClientCampaignDto = {
    id: created.campaign.id,
    name: created.campaign.name,
    senderNumber: created.campaign.senderNumber,
    templateText: created.campaign.templateText,
    sourceFilename: created.campaign.sourceFilename,
    status: created.campaign.status,
    totalRows: created.campaign.totalRows,
    validRows: created.campaign.validRows,
    skippedRows: created.campaign.skippedRows,
    totalPduEstimated: created.campaign.totalPduEstimated,
    estimatedCostKopeks: Number(created.campaign.estimatedCostKopeks),
    queuedCount: created.messageIds.length,
    sentCount: 0,
    deliveredCount: 0,
    failedCount: 0,
    expiredCount: 0,
    createdAt: created.campaign.createdAt.toISOString(),
    completedAt: created.campaign.completedAt?.toISOString() ?? null,
  };

  return {
    campaign: campaignDto,
    skipReasons,
    queuedCount: created.messageIds.length,
    balance: created.balance,
  };
}

export async function dispatchOutgoingMessage(
  db: Database,
  messageId: string,
  registry: ProviderRegistry = getProviderRegistry(),
): Promise<{ status: string; providerMessageId?: string }> {
  const claimed = await db
    .update(outgoingMessages)
    .set({
      status: 'sending',
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(outgoingMessages.id, messageId),
        eq(outgoingMessages.status, 'queued'),
        eq(outgoingMessages.billingStatus, 'held'),
      ),
    )
    .returning();

  const msg = claimed[0];
  if (!msg) {
    return { status: 'skipped' };
  }

  const settings = await getRawSettings(db);
  const provider = registry.getClient(settings);

  try {
    const result = await provider.sendSms({
      fromNumber: msg.senderNumber,
      toNumber: msg.recipientNumber,
      text: msg.text,
    });

    const actualPdu = Math.max(1, result.pdu);
    const oldHold = Number(msg.heldKopeks);
    const newHold = calculateSmsCostKopeks(actualPdu, msg.pricePerPduKopeks);

    await db
      .update(outgoingMessages)
      .set({
        providerMessageId: result.id,
        actualPdu,
        providerSent: true,
        status: 'sent',
        sentAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(outgoingMessages.id, msg.id), eq(outgoingMessages.status, 'sending')));

    if (newHold !== oldHold) {
      await adjustHold(db, {
        clientId: msg.clientId,
        outgoingMessageId: msg.id,
        oldHoldKopeks: oldHold,
        newHoldKopeks: newHold,
        actualPdu,
      });
    }

    return { status: 'sent', providerMessageId: result.id };
  } catch (err) {
    const rawError =
      err instanceof RunexisApiError
        ? `HTTP ${err.statusCode}: ${err.message}`
        : err instanceof Error
          ? err.message
          : 'Unknown send error';

    await releaseHold(db, {
      clientId: msg.clientId,
      outgoingMessageId: msg.id,
      nextStatus: 'failed',
      clientError: sanitizeClientError(rawError),
      rawError,
      providerSent: false,
      providerDelivered: false,
    });

    return { status: 'failed' };
  }
}

export async function processDlrEvent(
  db: Database,
  event: {
    providerMessageId: string;
    delivered: boolean | null;
    sent: boolean | null;
    pdu?: number;
    errorRaw?: string;
  },
): Promise<{ matched: boolean; action: 'captured' | 'released' | 'ignored' }> {
  const rows = await db
    .select()
    .from(outgoingMessages)
    .where(eq(outgoingMessages.providerMessageId, event.providerMessageId))
    .limit(1);

  const msg = rows[0];
  if (!msg) {
    return { matched: false, action: 'ignored' };
  }

  if (event.delivered === true) {
    const res = await captureHold(db, {
      clientId: msg.clientId,
      outgoingMessageId: msg.id,
      actualPdu: event.pdu,
    });
    return { matched: true, action: res.applied ? 'captured' : 'ignored' };
  }

  if (event.delivered === false || event.sent === false) {
    const res = await releaseHold(db, {
      clientId: msg.clientId,
      outgoingMessageId: msg.id,
      nextStatus: 'failed',
      clientError: sanitizeClientError(event.errorRaw),
      rawError: event.errorRaw ?? 'Provider reported non-delivery',
      providerSent: event.sent ?? false,
      providerDelivered: false,
    });
    return { matched: true, action: res.applied ? 'released' : 'ignored' };
  }

  return { matched: true, action: 'ignored' };
}

export async function recordIncomingSms(
  db: Database,
  event: {
    providerMessageId: string;
    senderNumber: string;
    receiverNumber: string;
    text: string;
    pdu: number;
    receivedAt: Date;
  },
): Promise<{ stored: boolean; clientId: number | null }> {
  const receiverClean = event.receiverNumber.replace(/\D/g, '');
  const clientId = await findActiveClientIdByPhoneNumber(db, receiverClean);
  if (!clientId) {
    return { stored: false, clientId: null };
  }

  const inserted = await db
    .insert(incomingMessages)
    .values({
      clientId,
      providerMessageId: event.providerMessageId,
      senderNumber: event.senderNumber,
      receiverNumber: receiverClean,
      text: event.text,
      pdu: Math.max(1, event.pdu),
      receivedAt: event.receivedAt,
    })
    .onConflictDoNothing({ target: incomingMessages.providerMessageId })
    .returning({ id: incomingMessages.id });

  return { stored: inserted.length > 0, clientId };
}

function formatStatDateUtc(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(
    date.getUTCHours(),
  )}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

export async function syncStatisticsFromProvider(
  db: Database,
  registry: ProviderRegistry = getProviderRegistry(),
): Promise<{ checked: number; captured: number; released: number; inboundStored: number }> {
  const settings = await getRawSettings(db);
  const provider = registry.getClient(settings);

  const now = new Date();
  const lookbackHours = Math.min(72, settings.dlrTtlHours + 2);
  const fromDate = new Date(now.getTime() - lookbackHours * 3600 * 1000);
  const fromStr = formatStatDateUtc(fromDate);
  const toStr = formatStatDateUtc(new Date(now.getTime() + 5 * 60 * 1000));

  let checked = 0;
  let captured = 0;
  let released = 0;
  let inboundStored = 0;

  for (let page = 1; page <= 20; page += 1) {
    const res = await provider.getSmsStatistic({
      from: fromStr,
      to: toStr,
      page,
      limit: 50,
    });

    for (const item of res.data) {
      checked += 1;
      if (item.incoming) {
        const parsedDate = new Date(item.date.replace(' ', 'T') + 'Z');
        const inboundRes = await recordIncomingSms(db, {
          providerMessageId: item.smsId,
          senderNumber: item.senderNumber,
          receiverNumber: item.receiverNumber,
          text: item.message,
          pdu: item.pdu,
          receivedAt: Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate,
        });
        if (inboundRes.stored) inboundStored += 1;
      } else {
        if (item.delivered) {
          const dlrRes = await processDlrEvent(db, {
            providerMessageId: item.smsId,
            delivered: true,
            sent: item.sent,
            pdu: item.pdu,
          });
          if (dlrRes.action === 'captured') captured += 1;
        } else if (item.sent === false) {
          const dlrRes = await processDlrEvent(db, {
            providerMessageId: item.smsId,
            delivered: false,
            sent: false,
            pdu: item.pdu,
            errorRaw: 'Statistic reported sent=false',
          });
          if (dlrRes.action === 'released') released += 1;
        }
      }
    }

    if (res.data.length < 50 || page * 50 >= res.meta.total) {
      break;
    }
  }

  await touchSyncTimestamp(db, 'lastStatsSyncAt');
  return { checked, captured, released, inboundStored };
}

export async function expireStaleHolds(db: Database): Promise<{ expiredCount: number }> {
  const stale = await db
    .select({
      id: outgoingMessages.id,
      clientId: outgoingMessages.clientId,
    })
    .from(outgoingMessages)
    .where(
      and(
        eq(outgoingMessages.billingStatus, 'held'),
        inArray(outgoingMessages.status, ['queued', 'sending', 'sent']),
        lte(outgoingMessages.expiresAt, new Date()),
      ),
    )
    .limit(500);

  let expiredCount = 0;
  for (const row of stale) {
    const res = await releaseHold(db, {
      clientId: row.clientId,
      outgoingMessageId: row.id,
      nextStatus: 'expired',
      clientError: 'Истёк срок ожидания подтверждения доставки',
      rawError: 'DLR TTL expired',
    });
    if (res.applied) expiredCount += 1;
  }

  await touchSyncTimestamp(db, 'lastTtlCheckAt');
  return { expiredCount };
}

export async function queryClientOutgoing(
  db: Database,
  clientId: number,
  filters: {
    from?: string;
    to?: string;
    sender?: string;
    recipient?: string;
    status?: string;
    campaignId?: string;
    page?: number;
    limit?: number;
  },
): Promise<PaginatedResponse<ClientOutgoingMessageDto>> {
  const page = Math.max(1, filters.page ?? 1);
  const limit = Math.min(200, Math.max(1, filters.limit ?? 30));
  const offset = (page - 1) * limit;

  const conditions = [eq(outgoingMessages.clientId, clientId)];
  if (filters.from) {
    const d = new Date(filters.from);
    if (!Number.isNaN(d.getTime())) conditions.push(gte(outgoingMessages.createdAt, d));
  }
  if (filters.to) {
    const d = new Date(filters.to);
    if (!Number.isNaN(d.getTime())) conditions.push(lte(outgoingMessages.createdAt, d));
  }
  if (filters.sender) {
    conditions.push(ilike(outgoingMessages.senderNumber, `%${filters.sender.trim()}%`));
  }
  if (filters.recipient) {
    conditions.push(ilike(outgoingMessages.recipientNumber, `%${filters.recipient.trim()}%`));
  }
  if (
    filters.status &&
    ['queued', 'sending', 'sent', 'delivered', 'failed', 'expired'].includes(filters.status)
  ) {
    conditions.push(
      eq(
        outgoingMessages.status,
        filters.status as 'queued' | 'sending' | 'sent' | 'delivered' | 'failed' | 'expired',
      ),
    );
  }
  if (filters.campaignId) {
    if (filters.campaignId === 'single') {
      conditions.push(sql`${outgoingMessages.campaignId} IS NULL`);
    } else {
      const parsedId = Number(filters.campaignId);
      if (Number.isInteger(parsedId) && parsedId > 0) {
        conditions.push(eq(outgoingMessages.campaignId, parsedId));
      }
    }
  }

  const whereClause = and(...conditions);

  const [countRes] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(outgoingMessages)
    .where(whereClause);

  const rows = await db
    .select({
      msg: outgoingMessages,
      campaignName: campaigns.name,
    })
    .from(outgoingMessages)
    .leftJoin(campaigns, eq(outgoingMessages.campaignId, campaigns.id))
    .where(whereClause)
    .orderBy(desc(outgoingMessages.createdAt))
    .limit(limit)
    .offset(offset);

  return {
    items: rows.map((r) => toClientOutgoingDto(r.msg, r.campaignName)),
    total: countRes?.count ?? 0,
    page,
    limit,
  };
}

export async function queryClientIncoming(
  db: Database,
  clientId: number,
  filters: {
    from?: string;
    to?: string;
    receiver?: string;
    search?: string;
    page?: number;
    limit?: number;
  },
): Promise<PaginatedResponse<ClientIncomingMessageDto>> {
  const page = Math.max(1, filters.page ?? 1);
  const limit = Math.min(200, Math.max(1, filters.limit ?? 30));
  const offset = (page - 1) * limit;

  const conditions = [eq(incomingMessages.clientId, clientId)];
  if (filters.from) {
    const d = new Date(filters.from);
    if (!Number.isNaN(d.getTime())) conditions.push(gte(incomingMessages.receivedAt, d));
  }
  if (filters.to) {
    const d = new Date(filters.to);
    if (!Number.isNaN(d.getTime())) conditions.push(lte(incomingMessages.receivedAt, d));
  }
  if (filters.receiver) {
    conditions.push(eq(incomingMessages.receiverNumber, filters.receiver.replace(/\D/g, '')));
  }
  if (filters.search && filters.search.trim().length > 0) {
    const q = `%${filters.search.trim()}%`;
    conditions.push(
      or(ilike(incomingMessages.senderNumber, q), ilike(incomingMessages.text, q))!,
    );
  }

  const whereClause = and(...conditions);

  const [countRes] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(incomingMessages)
    .where(whereClause);

  const rows = await db
    .select()
    .from(incomingMessages)
    .where(whereClause)
    .orderBy(desc(incomingMessages.receivedAt))
    .limit(limit)
    .offset(offset);

  return {
    items: rows.map((r) => ({
      id: r.id,
      senderNumber: r.senderNumber,
      receiverNumber: r.receiverNumber,
      text: r.text,
      pdu: r.pdu,
      receivedAt: r.receivedAt.toISOString(),
    })),
    total: countRes?.count ?? 0,
    page,
    limit,
  };
}

export async function getClientCampaignWithProgress(
  db: Database,
  clientId: number,
  campaignId: number,
): Promise<ClientCampaignDto> {
  const [c] = await db
    .select()
    .from(campaigns)
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.clientId, clientId)))
    .limit(1);

  if (!c) {
    throw notFound('Рассылка не найдена');
  }

  const countsRes = await db.execute(sql`
    SELECT
      COUNT(*) FILTER (WHERE status IN ('queued', 'sending'))::int AS queued_count,
      COUNT(*) FILTER (WHERE status = 'sent')::int AS sent_count,
      COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered_count,
      COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_count,
      COUNT(*) FILTER (WHERE status = 'expired')::int AS expired_count
    FROM outgoing_messages
    WHERE campaign_id = ${campaignId}
  `);

  const counts = (countsRes.rows[0] ?? {}) as Record<string, number>;

  return {
    id: c.id,
    name: c.name,
    senderNumber: c.senderNumber,
    templateText: c.templateText,
    sourceFilename: c.sourceFilename,
    status: c.status,
    totalRows: c.totalRows,
    validRows: c.validRows,
    skippedRows: c.skippedRows,
    totalPduEstimated: c.totalPduEstimated,
    estimatedCostKopeks: Number(c.estimatedCostKopeks),
    queuedCount: Number(counts.queued_count ?? 0),
    sentCount: Number(counts.sent_count ?? 0),
    deliveredCount: Number(counts.delivered_count ?? 0),
    failedCount: Number(counts.failed_count ?? 0),
    expiredCount: Number(counts.expired_count ?? 0),
    createdAt: c.createdAt.toISOString(),
    completedAt: c.completedAt?.toISOString() ?? null,
  };
}
