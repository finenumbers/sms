import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import {
  analyzeBulkPhoneColumn,
  analyzeSmsText,
  calculateSmsCostKopeks,
  normalizePhone,
  renderTemplate,
  validateRussianDefRecipient,
  type AdminQueueJobDto,
  type AdminSmsTaskDetailDto,
  type AdminSmsTaskDto,
  type AdminSmsTaskKind,
  type ClientCampaignDto,
  type ClientIncomingMessageDto,
  type ClientOutgoingMessageDto,
  type PaginatedResponse,
  type ParsedXlsxResponse,
  type SendSingleSmsResponse,
} from '@finenumbers/shared';
import { and, asc, desc, eq, gt, gte, ilike, inArray, lt, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  balanceTransactions,
  campaigns,
  campaignSourceFiles,
  clients,
  incomingMessages,
  outgoingMessages,
  providerWebhookLogs,
  sessions,
  smsProcedureEvents,
  tariffs,
  type CampaignRow,
  type OutgoingMessageRow,
} from '../db/schema.js';
import type { PstnLookupProvider } from '../integrations/pstn/pstn-client.js';
import { getProviderRegistry, type ProviderRegistry } from '../integrations/runexis/factory.js';
import { RunexisApiError } from '../integrations/runexis/live-client.js';
import {
  DOCUMENTED_SEND_KEYS,
  DOCUMENTED_STAT_KEYS,
  extractUndocumentedFields,
  parseProviderDate,
} from '../integrations/runexis/webhook-parser.js';
import {
  decodeTimeIntIdCursor,
  decodeTimeTextIdCursor,
  decodeTimeUuidCursor,
  encodeTimeIdCursor,
} from '../lib/cursor.js';
import { AppError, badRequest, conflict, forbidden, notFound, sanitizeClientError } from '../lib/errors.js';
import {
  captureHold,
  createHoldInTx,
  lockClientForUpdate,
  markOutgoingSentAndAdjustHold,
  refreshCampaignStatus,
  releaseHold,
} from './billing.service.js';
import { findActiveClientIdByPhoneNumber, getClientActiveNumber } from './numbers.service.js';
import { lookupPhoneCarrier, lookupPhoneCarriersBatch } from './pstn.service.js';
import { getRawSettings, touchSyncTimestamp } from './settings.service.js';

export interface ParsedXlsxSession extends ParsedXlsxResponse {
  clientId: number;
  createdAtMs: number;
  sourceFileBuffer: Buffer;
  estimatedBytes: number;
  inFlight?: boolean;
}

// Bounded live PSTN enrichment for list endpoints (cache hits are unlimited)
const LIST_MAX_LIVE_PSTN_LOOKUPS = 10;
const LIST_PSTN_TIME_BUDGET_MS = 2_000;
const MAX_INT4 = 2_147_483_647;

const UPLOAD_TTL_MS = 30 * 60 * 1000;
const UPLOAD_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const MAX_UPLOADS_PER_CLIENT = 5;
const MAX_TOTAL_UPLOADS = 50;
const MAX_TOTAL_UPLOAD_BYTES = 128 * 1024 * 1024; // 128 MB cap
const MAX_XLSX_COLUMNS = 200;
const MAX_XLSX_ZIP_ENTRIES = 2_000;
const MAX_XLSX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MB total unzipped XML cap
const MAX_XLSX_COMPRESSION_RATIO = 100;
const MAX_XLSX_RATIO_MIN_UNCOMPRESSED_BYTES = 4 * 1024 * 1024; // apply ratio check above 4 MB
const MAX_XLSX_CELL_LENGTH = 4_000;

const uploadStore = new Map<string, ParsedXlsxSession>();

function pruneExpiredUploads(): void {
  const now = Date.now();
  for (const [id, session] of uploadStore.entries()) {
    const ttl = session.inFlight ? UPLOAD_TTL_MS * 2 : UPLOAD_TTL_MS;
    if (now - session.createdAtMs > ttl) {
      uploadStore.delete(id);
    }
  }
}

const uploadCleanupTimer = setInterval(pruneExpiredUploads, UPLOAD_CLEANUP_INTERVAL_MS);
uploadCleanupTimer.unref?.();

function estimateUploadBytes(session: ParsedXlsxSession): number {
  return session.estimatedBytes;
}

/**
 * Inspects a ZIP (.xlsx) buffer's Central Directory headers BEFORE ExcelJS inflates it,
 * blocking ZIP bombs (huge uncompressed size, extreme compression ratios, excessive entries)
 * without relying on ExcelJS.WorkbookReader.
 */
export function inspectXlsxZipSafety(buffer: Buffer): {
  entryCount: number;
  totalCompressedBytes: number;
  totalUncompressedBytes: number;
} {
  if (buffer.length < 22) {
    throw badRequest('Не удалось прочитать файл .xlsx. Убедитесь, что файл не повреждён.');
  }
  const sig0 = buffer.readUInt32LE(0);
  if (sig0 !== 0x04034b50 && sig0 !== 0x06054b50) {
    throw badRequest('Не удалось прочитать файл .xlsx. Убедитесь, что файл не повреждён.');
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50 within last 65,557 bytes
  const minEocdOffset = Math.max(0, buffer.length - 65_557);
  let eocdOffset = -1;
  for (let pos = buffer.length - 22; pos >= minEocdOffset; pos -= 1) {
    if (buffer.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buffer.length) {
        eocdOffset = pos;
        break;
      }
    }
  }

  if (eocdOffset < 0) {
    throw badRequest('Не удалось прочитать файл .xlsx. Убедитесь, что файл не повреждён.');
  }

  const totalEntries16 = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize32 = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset32 = buffer.readUInt32LE(eocdOffset + 16);

  // Reject ZIP64 archives with huge/sentinel directory counts or sizes
  if (
    totalEntries16 === 0xffff ||
    cdSize32 === 0xffffffff ||
    cdOffset32 === 0xffffffff
  ) {
    throw badRequest(
      'Файл .xlsx превышает допустимые ограничения архива',
      'XLSX_UNSAFE_ARCHIVE',
    );
  }

  if (totalEntries16 > MAX_XLSX_ZIP_ENTRIES) {
    throw badRequest(
      'Файл .xlsx содержит слишком много внутренних элементов архива',
      'XLSX_UNSAFE_ARCHIVE',
    );
  }

  if (cdOffset32 + cdSize32 > eocdOffset) {
    throw badRequest('Не удалось прочитать файл .xlsx. Убедитесь, что файл не повреждён.');
  }

  let cursor = cdOffset32;
  const cdEnd = cdOffset32 + cdSize32;
  let entryCount = 0;
  let totalCompressedBytes = 0;
  let totalUncompressedBytes = 0;

  while (cursor < cdEnd) {
    if (cursor + 46 > cdEnd || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw badRequest('Не удалось прочитать файл .xlsx. Убедитесь, что файл не повреждён.');
    }

    let compSize = buffer.readUInt32LE(cursor + 20);
    let uncompSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > cdEnd) {
      throw badRequest('Не удалось прочитать файл .xlsx. Убедитесь, что файл не повреждён.');
    }

    // Handle ZIP64 extra field (header ID 0x0001) if 32-bit size fields are 0xffffffff
    if (uncompSize === 0xffffffff || compSize === 0xffffffff) {
      let extraPos = cursor + 46 + nameLen;
      const extraEnd = extraPos + extraLen;
      let resolvedZip64 = false;
      while (extraPos + 4 <= extraEnd) {
        const headerId = buffer.readUInt16LE(extraPos);
        const dataSize = buffer.readUInt16LE(extraPos + 2);
        extraPos += 4;
        if (extraPos + dataSize > extraEnd) break;
        if (headerId === 0x0001) {
          let fieldOffset = extraPos;
          if (uncompSize === 0xffffffff && fieldOffset + 8 <= extraPos + dataSize) {
            const v = Number(buffer.readBigUInt64LE(fieldOffset));
            uncompSize = v;
            fieldOffset += 8;
          }
          if (compSize === 0xffffffff && fieldOffset + 8 <= extraPos + dataSize) {
            const v = Number(buffer.readBigUInt64LE(fieldOffset));
            compSize = v;
          }
          resolvedZip64 = true;
          break;
        }
        extraPos += dataSize;
      }
      if (!resolvedZip64 || !Number.isFinite(uncompSize) || uncompSize > MAX_XLSX_UNCOMPRESSED_BYTES) {
        throw badRequest(
          'Распакованный размер файла .xlsx превышает допустимый лимит',
          'XLSX_UNSAFE_ARCHIVE',
        );
      }
    }

    entryCount += 1;
    if (entryCount > MAX_XLSX_ZIP_ENTRIES) {
      throw badRequest(
        'Файл .xlsx содержит слишком много внутренних элементов архива',
        'XLSX_UNSAFE_ARCHIVE',
      );
    }

    totalCompressedBytes += compSize;
    totalUncompressedBytes += uncompSize;

    if (totalUncompressedBytes > MAX_XLSX_UNCOMPRESSED_BYTES) {
      throw badRequest(
        'Распакованный размер файла .xlsx превышает допустимый лимит (64 МБ)',
        'XLSX_UNSAFE_ARCHIVE',
      );
    }

    cursor = nextCursor;
  }

  if (
    totalUncompressedBytes > MAX_XLSX_RATIO_MIN_UNCOMPRESSED_BYTES &&
    totalCompressedBytes > 0 &&
    totalUncompressedBytes / totalCompressedBytes > MAX_XLSX_COMPRESSION_RATIO
  ) {
    throw badRequest(
      'Файл .xlsx отклонён из-за аномально высокой степени сжатия',
      'XLSX_UNSAFE_ARCHIVE',
    );
  }

  return { entryCount, totalCompressedBytes, totalUncompressedBytes };
}

function enforceUploadStoreQuotas(clientId: number, incomingBytes: number): void {
  pruneExpiredUploads();

  // 1. Per-client quota: evict oldest non-inFlight uploads for this client if at limit
  const clientEntries = Array.from(uploadStore.entries())
    .filter(([, s]) => s.clientId === clientId)
    .sort((a, b) => a[1].createdAtMs - b[1].createdAtMs);

  let clientCount = clientEntries.length;
  for (const [id, session] of clientEntries) {
    if (clientCount < MAX_UPLOADS_PER_CLIENT) break;
    if (session.inFlight) continue;
    uploadStore.delete(id);
    clientCount -= 1;
  }
  if (clientCount >= MAX_UPLOADS_PER_CLIENT) {
    throw conflict('Слишком много активных загрузок. Дождитесь завершения запущенных рассылок.');
  }

  // 2. Global count & memory cap: evict oldest non-inFlight entries
  let totalBytes = 0;
  for (const s of uploadStore.values()) {
    totalBytes += estimateUploadBytes(s);
  }

  if (uploadStore.size >= MAX_TOTAL_UPLOADS || totalBytes + incomingBytes > MAX_TOTAL_UPLOAD_BYTES) {
    const allOldest = Array.from(uploadStore.entries()).sort(
      (a, b) => a[1].createdAtMs - b[1].createdAtMs,
    );
    for (const [id, session] of allOldest) {
      if (
        uploadStore.size < MAX_TOTAL_UPLOADS &&
        totalBytes + incomingBytes <= MAX_TOTAL_UPLOAD_BYTES
      ) {
        break;
      }
      if (session.inFlight) continue;
      totalBytes -= estimateUploadBytes(session);
      uploadStore.delete(id);
    }
  }

  if (uploadStore.size >= MAX_TOTAL_UPLOADS || totalBytes + incomingBytes > MAX_TOTAL_UPLOAD_BYTES) {
    throw new AppError(
      429,
      'UPLOAD_STORE_FULL',
      'Сервер временно занят обработкой других рассылок. Повторите загрузку через минуту.',
    );
  }
}

export function clearUploadStore(): void {
  uploadStore.clear();
}

export function clearClientUploads(clientId: number): number {
  let removed = 0;
  for (const [id, session] of uploadStore.entries()) {
    if (session.clientId === clientId) {
      uploadStore.delete(id);
      removed += 1;
    }
  }
  return removed;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export async function recordProcedureEvent(
  db: Database,
  params: {
    direction: 'outgoing' | 'incoming';
    outgoingMessageId?: string | null;
    incomingMessageId?: number | null;
    providerMessageId?: string | null;
    eventType: string;
    source: string;
    statusSummary: string;
    rawPayload?: unknown;
    rawText?: string | null;
    extraFields?: Record<string, unknown> | null;
    dedupeBySummary?: boolean;
  },
): Promise<void> {
  if (params.dedupeBySummary && params.outgoingMessageId) {
    const [latest] = await db
      .select({
        statusSummary: smsProcedureEvents.statusSummary,
        rawPayload: smsProcedureEvents.rawPayload,
      })
      .from(smsProcedureEvents)
      .where(
        and(
          eq(smsProcedureEvents.outgoingMessageId, params.outgoingMessageId),
          eq(smsProcedureEvents.eventType, params.eventType),
        ),
      )
      .orderBy(desc(smsProcedureEvents.createdAt), desc(smsProcedureEvents.id))
      .limit(1);

    if (
      latest &&
      latest.statusSummary === params.statusSummary &&
      stableStringify(latest.rawPayload ?? null) === stableStringify(params.rawPayload ?? null)
    ) {
      return;
    }
  }

  await db.insert(smsProcedureEvents).values({
    direction: params.direction,
    outgoingMessageId: params.outgoingMessageId ?? null,
    incomingMessageId: params.incomingMessageId ?? null,
    providerMessageId: params.providerMessageId ?? null,
    eventType: params.eventType,
    source: params.source,
    statusSummary: params.statusSummary,
    rawPayload: params.rawPayload ?? null,
    rawText: params.rawText ?? null,
    extraFields: params.extraFields ?? null,
  });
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
  const maxRows = settings.maxXlsxRows;

  const rawColumns: Array<{ colIndex: number; name: string }> = [];
  const usedNames = new Set<string>();
  const rows: Record<string, string>[] = [];
  const rowNumbers: number[] = [];
  let emptyRowsRemoved = 0;
  let foundWorksheet = false;

  inspectXlsxZipSafety(params.buffer);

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
  foundWorksheet = true;

  worksheet.getRow(1).eachCell({ includeEmpty: false }, (cell, colNumber) => {
    if (rawColumns.length >= MAX_XLSX_COLUMNS) return;
    let name = cellValueToString(cell.value);
    if (!name) return;
    if (name.length > 255) {
      name = name.slice(0, 255);
    }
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

  const maxVisitedRows = Math.max(maxRows * 3, maxRows + 5_000);
  let visitedRows = 0;
  let rowsByteSize = 0;
  const colNameBytes = rawColumns.reduce((acc, c) => acc + Buffer.byteLength(c.name, 'utf8') + 16, 0);

  worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber <= 1) return;
    visitedRows += 1;
    if (visitedRows > maxVisitedRows) {
      throw badRequest(
        `Превышен максимально допустимый размер файла: максимум ${maxRows} строк`,
        'MAX_XLSX_ROWS_EXCEEDED',
      );
    }

    const record: Record<string, string> = {};
    let hasAnyValue = false;
    let rowBytes = colNameBytes + 64;

    for (const col of rawColumns) {
      const value = cellValueToString(row.getCell(col.colIndex).value);
      if (value.length > MAX_XLSX_CELL_LENGTH) {
        throw badRequest(
          `Ячейка в строке ${rowNumber} (колонка «${col.name}») превышает допустимую длину (${MAX_XLSX_CELL_LENGTH} символов)`,
        );
      }
      record[col.name] = value;
      if (value.length > 0) {
        hasAnyValue = true;
        rowBytes += Buffer.byteLength(value, 'utf8');
      }
    }

    if (!hasAnyValue) {
      emptyRowsRemoved += 1;
      return;
    }

    rows.push(record);
    rowNumbers.push(rowNumber);
    rowsByteSize += rowBytes;

    if (rows.length > maxRows) {
      throw badRequest(
        `Превышен максимально допустимый размер файла: максимум ${maxRows} строк`,
        'MAX_XLSX_ROWS_EXCEEDED',
      );
    }
  });

  if (!foundWorksheet) {
    throw badRequest('Файл .xlsx не содержит листов');
  }

  if (rawColumns.length === 0) {
    throw badRequest('Первая строка файла .xlsx должна содержать названия колонок');
  }

  if (rows.length === 0) {
    throw badRequest('Файл .xlsx не содержит строк с данными');
  }

  const columns = rawColumns.map((c) => c.name);
  const detectedPhoneColumn = detectPhoneColumn(columns);
  const uploadId = crypto.randomUUID();
  const estimatedBytes = params.buffer.length + rowsByteSize;

  enforceUploadStoreQuotas(params.clientId, estimatedBytes);

  uploadStore.set(uploadId, {
    uploadId,
    clientId: params.clientId,
    filename: params.filename,
    columns,
    detectedPhoneColumn,
    totalRows: rows.length,
    emptyRowsRemoved,
    rows,
    rowNumbers,
    createdAtMs: Date.now(),
    sourceFileBuffer: params.buffer,
    estimatedBytes,
  });

  return {
    uploadId,
    filename: params.filename,
    columns,
    detectedPhoneColumn,
    totalRows: rows.length,
    emptyRowsRemoved,
    rows,
    rowNumbers,
    maxSmsPdu: settings.maxSmsPdu,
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

async function backfillOutgoingCarriers(
  db: Database,
  updates: Array<{ id: string; operator: string; gar: string | null }>,
): Promise<void> {
  if (updates.length === 0) return;
  try {
    const CHUNK_SIZE = 200;
    for (let i = 0; i < updates.length; i += CHUNK_SIZE) {
      const slice = updates.slice(i, i + CHUNK_SIZE);
      const valuesSql = sql.join(
        slice.map((u) => sql`(${u.id}::uuid, ${u.operator}::text, ${u.gar}::text)`),
        sql`, `,
      );
      await db.execute(sql`
        UPDATE outgoing_messages AS om
        SET
          recipient_operator = v.operator,
          recipient_gar = v.gar
        FROM (VALUES ${valuesSql}) AS v(id, operator, gar)
        WHERE om.id = v.id
          AND om.recipient_operator IS NULL
      `);
    }
  } catch {
    // Non-fatal background cache backfill
  }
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
    recipientOperator: row.recipientOperator ?? null,
    recipientGar: row.recipientGar ?? null,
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
    pstnProvider?: PstnLookupProvider;
  },
): Promise<SendSingleSmsResponse> {
  const settings = await getRawSettings(db);
  const sender = await getClientActiveNumber(db, params.clientId, params.senderNumber);
  if (!sender) {
    throw forbidden('Выбранный номер отправителя не закреплён за вашим аккаунтом');
  }

  const phone = validateRussianDefRecipient(params.recipientNumber);
  if (!phone.valid || !phone.normalized || !phone.direction) {
    const errCode =
      phone.rejectReason === 'invalid_format' ? 'INVALID_RECIPIENT_PHONE' : 'NON_DEF_RECIPIENT';
    throw badRequest(
      phone.error ?? 'Отправка разрешена только на российские DEF-номера (+7 9XX XXX-XX-XX)',
      errCode,
    );
  }

  if (!sender.smsDomOut) {
    throw badRequest('На выбранном номере не подключена отправка SMS по РФ');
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

  let recipientOperator: string | null = null;
  let recipientGar: string | null = null;
  if (phone.direction === 'ru') {
    const carrier = await lookupPhoneCarrier(db, phone.normalized, {
      provider: params.pstnProvider,
    });
    if (carrier.found) {
      recipientOperator = carrier.operator;
      recipientGar = carrier.garTerritory;
    }
  }

  const created = await db.transaction(async (tx) => {
    const lockedClient = await lockClientForUpdate(tx, params.clientId);
    if (!lockedClient.isActive) {
      throw forbidden('Аккаунт заблокирован');
    }

    // Re-verify sender assignment and capability inside the transaction (prevents TOCTOU)
    const txSender = await getClientActiveNumber(tx, params.clientId, params.senderNumber);
    if (!txSender) {
      throw forbidden('Выбранный номер отправителя не закреплён за вашим аккаунтом');
    }
    if (!txSender.smsDomOut) {
      throw badRequest('На выбранном номере не подключена отправка SMS по РФ');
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
        senderNumber: txSender.phoneNumber,
        recipientNumber: phone.normalized!,
        recipientOperator,
        recipientGar,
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

  try {
    await recordProcedureEvent(db, {
      direction: 'outgoing',
      outgoingMessageId: created.message.id,
      eventType: 'queued',
      source: 'system',
      statusSummary: `Поставлено в очередь (${created.message.estimatedPdu} PDU, резерв ${created.message.heldKopeks} коп.)`,
      rawPayload: {
        senderNumber: created.message.senderNumber,
        recipientNumber: created.message.recipientNumber,
        direction: created.message.direction,
        estimatedPdu: created.message.estimatedPdu,
        pricePerPduKopeks: created.message.pricePerPduKopeks,
        heldKopeks: Number(created.message.heldKopeks),
        expiresAt: created.message.expiresAt.toISOString(),
      },
    });
  } catch (eventErr) {
    console.error('Failed to record queued procedure event:', eventErr);
  }

  if (params.enqueueSend) {
    try {
      await params.enqueueSend(created.message.id);
    } catch (enqueueErr) {
      console.error(
        `Failed to enqueue single SMS ${created.message.id} after DB commit (will be recovered by orphan sweeper):`,
        enqueueErr,
      );
    }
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
  if (upload.inFlight) {
    throw conflict('Запуск этой рассылки уже выполняется. Подождите завершения.');
  }

  if (!upload.columns.includes(params.phoneColumn)) {
    throw badRequest('Выбранная колонка с номером телефона не найдена в файле');
  }

  if (!params.templateText || params.templateText.trim().length === 0) {
    throw badRequest('Текст рассылки не может быть пустым');
  }

  // Synchronously claim uploadId before the first await to prevent concurrent double-launches
  upload.inFlight = true;
  let committed = false;

  try {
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

  const phoneAnalysis = analyzeBulkPhoneColumn(
    upload.rows,
    params.phoneColumn,
    upload.rowNumbers,
  );
  if (phoneAnalysis.hasBlockingIssues) {
    throw badRequest(
      phoneAnalysis.blockingSummary ??
        'Запуск рассылки заблокирован: в файле есть номера, не соответствующие формату российских DEF-номеров (+7 9XX XXX-XX-XX)',
      'INVALID_RECIPIENT_PHONES',
      {
        issuesCount: phoneAnalysis.issues.length,
        invalidFormatCount: phoneAnalysis.invalidFormatCount,
        notRussianCount: phoneAnalysis.notRussianCount,
        notDefCount: phoneAnalysis.notDefCount,
        sampleIssues: phoneAnalysis.issues.slice(0, 20),
      },
    );
  }

  if (!sender.smsDomOut) {
    throw badRequest(
      'На выбранном номере отправителя не подключена отправка SMS по РФ',
      'DIRECTION_NOT_ALLOWED',
    );
  }

  const pricePerPdu = getPriceForDirection(clientRow.tariff, 'ru');
  if (pricePerPdu === null) {
    throw badRequest('Тариф клиента не поддерживает отправку SMS по РФ', 'DIRECTION_NOT_ALLOWED');
  }

  const prepared: PreparedRow[] = [];
  const skipReasons = {
    invalidPhone: 0,
    duplicatePhone: phoneAnalysis.duplicates.length,
    missingVariables: 0,
    directionNotAllowed: 0,
    pduLimitExceeded: 0,
    emptyText: 0,
  };

  for (const cleaned of phoneAnalysis.uniqueValidRows) {
    const rendered = renderTemplate(params.templateText, cleaned.row);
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

    prepared.push({
      recipientNumber: cleaned.normalizedPhone,
      direction: 'ru',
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
  const explicitCampaignName = params.name?.trim() || '';
  const expiresAt = new Date(Date.now() + settings.dlrTtlHours * 3600 * 1000);
  // Pre-generate UUIDs before acquiring the client row lock to minimize lock hold duration
  const preparedWithIds = prepared.map((item) => ({
    ...item,
    id: crypto.randomUUID(),
  }));
  const messageIds = preparedWithIds.map((item) => item.id);

  const created = await db.transaction(async (tx) => {
    const lockedClient = await lockClientForUpdate(tx, params.clientId);
    if (!lockedClient.isActive) {
      throw forbidden('Аккаунт заблокирован');
    }

    // Re-verify sender assignment, capability, and current tariff inside the transaction (prevents TOCTOU)
    const txSender = await getClientActiveNumber(tx, params.clientId, params.senderNumber);
    if (!txSender) {
      throw forbidden('Выбранный номер отправителя не закреплён за вашим аккаунтом');
    }
    if (!txSender.smsDomOut) {
      throw badRequest(
        'На выбранном номере отправителя не подключена отправка SMS по РФ',
        'DIRECTION_NOT_ALLOWED',
      );
    }

    const [txTariff] = await tx
      .select()
      .from(tariffs)
      .where(eq(tariffs.id, lockedClient.tariffId))
      .limit(1);
    if (!txTariff) {
      throw badRequest('Тариф клиента не настроен');
    }
    const txPricePerPdu = getPriceForDirection(txTariff, 'ru');
    if (txPricePerPdu === null) {
      throw badRequest('Тариф клиента не поддерживает отправку SMS по РФ', 'DIRECTION_NOT_ALLOWED');
    }

    let effectiveTotalEstimatedCost = totalEstimatedCost;
    if (txPricePerPdu !== pricePerPdu) {
      effectiveTotalEstimatedCost = 0;
      for (const item of preparedWithIds) {
        item.pricePerPduKopeks = txPricePerPdu;
        item.costKopeks = calculateSmsCostKopeks(item.estimatedPdu, txPricePerPdu);
        effectiveTotalEstimatedCost += item.costKopeks;
      }
    }

    if (lockedClient.availableKopeks < effectiveTotalEstimatedCost) {
      throw new AppError(
        402,
        'INSUFFICIENT_BALANCE',
        'Недостаточно доступных средств на балансе для запуска рассылки',
        {
          requiredKopeks: effectiveTotalEstimatedCost,
          availableKopeks: lockedClient.availableKopeks,
        },
      );
    }

    let campaignName = explicitCampaignName;
    if (!campaignName) {
      const [countRes] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(campaigns)
        .where(eq(campaigns.clientId, params.clientId));
      campaignName = String((countRes?.count ?? 0) + 1);
    }

    const [campaign] = await tx
      .insert(campaigns)
      .values({
        clientId: params.clientId,
        senderNumber: txSender.phoneNumber,
        name: campaignName,
        templateText: params.templateText,
        sourceFilename: upload.filename,
        status: 'processing',
        totalRows,
        validRows: preparedWithIds.length,
        skippedRows,
        totalPduEstimated,
        estimatedCostKopeks: effectiveTotalEstimatedCost,
      })
      .returning();

    const nextHeld = lockedClient.heldKopeks + effectiveTotalEstimatedCost;
    await tx
      .update(clients)
      .set({
        heldKopeks: nextHeld,
        updatedAt: new Date(),
      })
      .where(eq(clients.id, params.clientId));

    const batchChunkSize = 1000;
    let runningHeld = lockedClient.heldKopeks;

    for (let i = 0; i < preparedWithIds.length; i += batchChunkSize) {
      const slice = preparedWithIds.slice(i, i + batchChunkSize);

      await tx.insert(outgoingMessages).values(
        slice.map((item) => ({
          id: item.id,
          clientId: params.clientId,
          campaignId: campaign.id,
          senderNumber: txSender.phoneNumber,
          recipientNumber: item.recipientNumber,
          text: item.text,
          direction: item.direction,
          estimatedPdu: item.estimatedPdu,
          pricePerPduKopeks: item.pricePerPduKopeks,
          heldKopeks: item.costKopeks,
          chargedKopeks: 0,
          status: 'queued' as const,
          billingStatus: 'held' as const,
          expiresAt,
        })),
      );

      await tx.insert(balanceTransactions).values(
        slice.map((item) => {
          runningHeld += item.costKopeks;
          return {
            clientId: params.clientId,
            outgoingMessageId: item.id,
            txType: 'hold' as const,
            amountKopeks: -item.costKopeks,
            balanceAfterKopeks: lockedClient.balanceKopeks,
            heldAfterKopeks: runningHeld,
            comment: `Резерв: рассылка «${campaignName}», ${item.recipientNumber}`,
          };
        }),
      );
    }

    lockedClient.heldKopeks = nextHeld;
    lockedClient.availableKopeks = lockedClient.balanceKopeks - nextHeld;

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

  committed = true;

  // Store the original XLSX source file AFTER releasing the client FOR UPDATE lock
  if (upload.sourceFileBuffer && upload.sourceFileBuffer.length > 0) {
    try {
      await db.insert(campaignSourceFiles).values({
        campaignId: created.campaign.id,
        filename: upload.filename || `campaign-${created.campaign.id}-source.xlsx`,
        fileData: upload.sourceFileBuffer,
      });
    } catch (sourceErr) {
      console.error(
        `Failed to persist source XLSX file for campaign #${created.campaign.id}:`,
        sourceErr,
      );
    }
  }

  uploadStore.delete(params.uploadId);

  if (created.messageIds.length > 0) {
    try {
      const chunkSize = 200;
      for (let i = 0; i < created.messageIds.length; i += chunkSize) {
        const slice = created.messageIds.slice(i, i + chunkSize);
        await db.insert(smsProcedureEvents).values(
          slice.map((msgId) => ({
            direction: 'outgoing' as const,
            outgoingMessageId: msgId,
            eventType: 'queued',
            source: 'system',
            statusSummary: `Поставлено в очередь рассылки #${created.campaign.id} («${created.campaign.name}»)`,
            rawPayload: {
              campaignId: created.campaign.id,
              campaignName: created.campaign.name,
              senderNumber: created.campaign.senderNumber,
            },
          })),
        );
      }
    } catch (eventErr) {
      console.error('Failed to record campaign queued procedure events:', eventErr);
    }
  }

  if (params.enqueueSendBatch) {
    try {
      await params.enqueueSendBatch(created.messageIds);
    } catch (enqueueErr) {
      console.error(
        `Failed to enqueue campaign #${created.campaign.id} (${created.messageIds.length} SMS) after DB commit (will be recovered by orphan sweeper):`,
        enqueueErr,
      );
    }
  }

  const campaignDto: ClientCampaignDto = {
    id: created.campaign.id,
    name: created.campaign.name,
    senderNumber: created.campaign.senderNumber,
    templateText: created.campaign.templateText,
    sourceFilename: created.campaign.sourceFilename,
    hasSourceFile: Boolean(upload.sourceFileBuffer && upload.sourceFileBuffer.length > 0),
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
  } finally {
    if (!committed) {
      upload.inFlight = false;
    }
  }
}

export function isTransientSendError(err: unknown): boolean {
  if (err instanceof RunexisApiError) {
    return err.statusCode >= 500 || err.statusCode === 408 || err.statusCode === 429;
  }
  return true;
}

export interface ReconcileSentSmsPayload {
  clientId: number;
  outgoingMessageId: string;
  providerMessageId: string;
  actualPdu: number;
  newHoldKopeks: number;
}

export async function dispatchOutgoingMessage(
  db: Database,
  messageId: string,
  registry: ProviderRegistry = getProviderRegistry(),
  options: {
    allowRetry?: boolean;
    pstnProvider?: PstnLookupProvider;
    enqueueReconcileSent?: (payload: ReconcileSentSmsPayload) => Promise<void>;
    persistSentFn?: typeof markOutgoingSentAndAdjustHold;
  } = {},
): Promise<{ status: string; providerMessageId?: string }> {
  // Resolve settings & provider BEFORE claiming status='sending' so transient config/DB
  // or secret-decryption failures leave the row safely 'queued' for clean retry.
  const settings = await getRawSettings(db);
  const provider = registry.getClient(settings);

  const claimed = await db
    .update(outgoingMessages)
    .set({
      status: 'sending',
      updatedAt: sql`NOW()`,
    })
    .where(
      and(
        eq(outgoingMessages.id, messageId),
        eq(outgoingMessages.status, 'queued'),
        eq(outgoingMessages.billingStatus, 'held'),
        gt(outgoingMessages.expiresAt, sql`NOW()`),
      ),
    )
    .returning();

  const msg = claimed[0];
  if (!msg) {
    return { status: 'skipped' };
  }

  // Isolate ONLY provider.sendSms() inside the failure/retry catch block so post-send
  // DB glitches can NEVER refund an already-sent SMS or re-send a duplicate.
  let result: Awaited<ReturnType<typeof provider.sendSms>>;
  try {
    result = await provider.sendSms({
      fromNumber: msg.senderNumber,
      toNumber: msg.recipientNumber,
      text: msg.text,
    });
  } catch (err) {
    const rawError =
      err instanceof RunexisApiError
        ? `HTTP ${err.statusCode}: ${err.message}`
        : err instanceof Error
          ? err.message
          : 'Unknown send error';

    let parsedErrorBody: unknown = null;
    if (err instanceof RunexisApiError && err.rawBody) {
      try {
        parsedErrorBody = JSON.parse(err.rawBody);
      } catch {
        parsedErrorBody = null;
      }
    }

    const shouldRetry = Boolean(options.allowRetry) && isTransientSendError(err);

    try {
      await recordProcedureEvent(db, {
        direction: 'outgoing',
        outgoingMessageId: msg.id,
        eventType: 'send_error',
        source: 'api_send',
        statusSummary: shouldRetry ? `${rawError} (запланирован повтор)` : rawError,
        rawPayload:
          err instanceof RunexisApiError
            ? {
                statusCode: err.statusCode,
                message: err.message,
                requestId: err.requestId ?? null,
                parsedBody: parsedErrorBody,
                willRetry: shouldRetry,
              }
            : { message: rawError, willRetry: shouldRetry },
        rawText: err instanceof RunexisApiError ? (err.rawBody ?? null) : null,
        extraFields:
          parsedErrorBody && typeof parsedErrorBody === 'object' && !Array.isArray(parsedErrorBody)
            ? (parsedErrorBody as Record<string, unknown>)
            : null,
      });
    } catch (eventErr) {
      console.error('Failed to record send_error procedure event:', eventErr);
    }

    if (shouldRetry) {
      await db
        .update(outgoingMessages)
        .set({
          status: 'queued',
          providerErrorRaw: rawError,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(outgoingMessages.id, msg.id),
            eq(outgoingMessages.status, 'sending'),
            eq(outgoingMessages.billingStatus, 'held'),
          ),
        );
      throw err;
    }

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

  // Provider accepted & sent the SMS — persist providerMessageId + status='sent' + hold adjustment
  // in ONE atomic transaction with bounded retry on transient DB hiccups.
  const actualPdu = Math.max(1, result.pdu);
  const newHold = calculateSmsCostKopeks(actualPdu, msg.pricePerPduKopeks);

  const persistSent = options.persistSentFn ?? markOutgoingSentAndAdjustHold;
  const reconcilePayload: ReconcileSentSmsPayload = {
    clientId: msg.clientId,
    outgoingMessageId: msg.id,
    providerMessageId: result.id,
    actualPdu,
    newHoldKopeks: newHold,
  };

  let persisted: Awaited<ReturnType<typeof markOutgoingSentAndAdjustHold>> | null = null;
  let lastPersistErr: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      persisted = await persistSent(db, reconcilePayload);
      lastPersistErr = null;
      break;
    } catch (dbErr) {
      lastPersistErr = dbErr;
      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 150));
      }
    }
  }

  if (lastPersistErr) {
    console.error(
      `CRITICAL: SMS ${msg.id} was sent to provider (sms_id=${result.id}) but DB persistence failed after 3 attempts:`,
      lastPersistErr,
    );

    // Fallback 1: minimal lock-free write of provider_message_id so incoming DLR webhooks can still match
    try {
      await db.execute(sql`
        UPDATE outgoing_messages
        SET
          provider_message_id = COALESCE(provider_message_id, ${result.id}),
          actual_pdu = COALESCE(actual_pdu, ${actualPdu}),
          provider_sent = true,
          updated_at = NOW()
        WHERE id = ${msg.id}
      `);
    } catch (fallbackErr) {
      console.error(
        `CRITICAL: Minimal fallback provider_message_id write also failed for SMS ${msg.id} (sms_id=${result.id}):`,
        fallbackErr,
      );
    }

    // Fallback 2: enqueue async reconciliation job to finish markOutgoingSentAndAdjustHold without re-sending SMS
    if (options.enqueueReconcileSent) {
      try {
        await options.enqueueReconcileSent(reconcilePayload);
      } catch (reconcileErr) {
        console.error(
          `CRITICAL: Failed to enqueue sms.reconcile-sent for SMS ${msg.id} (sms_id=${result.id}):`,
          reconcileErr,
        );
      }
    }
  }

  const rawEnvelope = result.rawResponse as Record<string, unknown> | undefined;
  const rawDataObj =
    rawEnvelope && typeof rawEnvelope === 'object' && 'data' in rawEnvelope
      ? rawEnvelope.data
      : rawEnvelope;
  const extraFields = extractUndocumentedFields(rawDataObj, DOCUMENTED_SEND_KEYS);

  const oldHold = persisted?.oldHoldKopeks ?? Number(msg.heldKopeks);
  const effectiveHold = persisted?.newHoldKopeks ?? newHold;

  try {
    await recordProcedureEvent(db, {
      direction: 'outgoing',
      outgoingMessageId: msg.id,
      providerMessageId: result.id,
      eventType: 'send_response',
      source: 'api_send',
      statusSummary: lastPersistErr
        ? `Отправлено в Runexis (sms_id=${result.id}, pdu=${actualPdu}); отложенная фиксация в БД`
        : `Отправлено в Runexis (sms_id=${result.id}, pdu=${actualPdu})${effectiveHold !== oldHold ? `, скорректирован резерв ${oldHold}→${effectiveHold} коп.` : ''}`,
      rawPayload: result.rawResponse ?? { id: result.id, pdu: actualPdu },
      extraFields,
    });
  } catch (eventErr) {
    console.error('Failed to record send_response procedure event:', eventErr);
  }

  return { status: 'sent', providerMessageId: result.id };
}

export async function processDlrEvent(
  db: Database,
  event: {
    providerMessageId: string;
    fallbackProviderMessageId?: string;
    delivered: boolean | null;
    sent: boolean | null;
    messageStatus?: string;
    pdu?: number;
    statusRaw?: string;
    errorRaw?: string;
    deliveredAt?: Date;
    submittedAt?: Date;
    source?: 'webhook' | 'poll_statistic';
    rawPayload?: unknown;
    rawText?: string | null;
    extraFields?: Record<string, unknown> | null;
  },
): Promise<{ matched: boolean; action: 'captured' | 'released' | 'ignored' }> {
  let rows = await db
    .select()
    .from(outgoingMessages)
    .where(eq(outgoingMessages.providerMessageId, event.providerMessageId))
    .limit(1);

  if (rows.length === 0 && event.fallbackProviderMessageId) {
    rows = await db
      .select()
      .from(outgoingMessages)
      .where(eq(outgoingMessages.providerMessageId, event.fallbackProviderMessageId))
      .limit(1);
  }

  const msg = rows[0];
  if (!msg) {
    return { matched: false, action: 'ignored' };
  }

  const eventSource = event.source ?? 'webhook';
  const eventType = eventSource === 'poll_statistic' ? 'stat_poll' : 'dlr_webhook';
  const summaryParts = [
    `sent=${String(event.sent)}`,
    `delivered=${String(event.delivered)}`,
  ];
  if (event.statusRaw) {
    summaryParts.push(
      event.statusRaw.includes('=') ? event.statusRaw : `status=${event.statusRaw}`,
    );
  }
  if (event.pdu) summaryParts.push(`pdu=${event.pdu}`);
  if (event.deliveredAt) summaryParts.push(`donedate=${event.deliveredAt.toISOString()}`);
  if (event.errorRaw) summaryParts.push(`error=${event.errorRaw}`);

  // Perform authoritative billing transition BEFORE non-critical diagnostic event logging.
  let action: 'captured' | 'released' | 'ignored' = 'ignored';
  if (event.delivered === true) {
    // Do not let a lower/legacy DLR/statistic pdu undercharge an SMS whose actual_pdu was already confirmed by sendSms.
    const effectiveActualPdu =
      event.pdu !== undefined &&
      Number.isInteger(event.pdu) &&
      event.pdu >= 1 &&
      (msg.actualPdu === null || event.pdu > msg.actualPdu)
        ? event.pdu
        : undefined;
    const res = await captureHold(db, {
      clientId: msg.clientId,
      outgoingMessageId: msg.id,
      actualPdu: effectiveActualPdu,
      deliveredAt: event.deliveredAt,
    });
    action = res.applied ? 'captured' : 'ignored';
  } else if (event.delivered === false || event.sent === false) {
    const res = await releaseHold(db, {
      clientId: msg.clientId,
      outgoingMessageId: msg.id,
      nextStatus: 'failed',
      clientError: sanitizeClientError(event.errorRaw),
      rawError: event.errorRaw ?? 'Provider reported non-delivery',
      providerSent: event.sent ?? false,
      providerDelivered: false,
    });
    action = res.applied ? 'released' : 'ignored';
  }

  try {
    await recordProcedureEvent(db, {
      direction: 'outgoing',
      outgoingMessageId: msg.id,
      providerMessageId: msg.providerMessageId ?? event.providerMessageId,
      eventType,
      source: eventSource,
      statusSummary: summaryParts.join(', '),
      rawPayload: event.rawPayload ?? {
        providerMessageId: event.providerMessageId,
        fallbackProviderMessageId: event.fallbackProviderMessageId ?? null,
        sent: event.sent,
        delivered: event.delivered,
        messageStatus: event.messageStatus ?? null,
        statusRaw: event.statusRaw ?? null,
        pdu: event.pdu ?? null,
        deliveredAt: event.deliveredAt?.toISOString() ?? null,
        submittedAt: event.submittedAt?.toISOString() ?? null,
        errorRaw: event.errorRaw ?? null,
      },
      rawText: event.rawText ?? null,
      extraFields: event.extraFields ?? null,
      dedupeBySummary: eventSource === 'poll_statistic',
    });
  } catch (eventErr) {
    console.error('Failed to record DLR procedure event:', eventErr);
  }

  return { matched: true, action };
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
    source?: 'webhook' | 'poll_statistic';
    rawPayload?: unknown;
    rawText?: string | null;
    extraFields?: Record<string, unknown> | null;
  },
): Promise<{ stored: boolean; clientId: number | null; incomingMessageId: number | null }> {
  const receiverClean = event.receiverNumber.replace(/\D/g, '');
  const clientId = await findActiveClientIdByPhoneNumber(db, receiverClean);
  if (!clientId) {
    return { stored: false, clientId: null, incomingMessageId: null };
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

  const eventSource = event.source ?? 'webhook';
  let incomingMessageId = inserted[0]?.id ?? null;

  if (!incomingMessageId && eventSource === 'webhook') {
    const [existing] = await db
      .select({ id: incomingMessages.id })
      .from(incomingMessages)
      .where(eq(incomingMessages.providerMessageId, event.providerMessageId))
      .limit(1);
    incomingMessageId = existing?.id ?? null;
  }

  if (incomingMessageId && (inserted.length > 0 || eventSource === 'webhook')) {
    try {
      await recordProcedureEvent(db, {
        direction: 'incoming',
        incomingMessageId,
        providerMessageId: event.providerMessageId,
        eventType: eventSource === 'poll_statistic' ? 'stat_poll' : 'inbound_webhook',
        source: eventSource,
        statusSummary:
          inserted.length > 0
            ? `Входящее SMS получено (${eventSource === 'poll_statistic' ? 'поллинг статистики' : 'вебхук'})`
            : 'Повторное уведомление входящего SMS (вебхук)',
        rawPayload: event.rawPayload ?? {
          providerMessageId: event.providerMessageId,
          senderNumber: event.senderNumber,
          receiverNumber: receiverClean,
          pdu: event.pdu,
          receivedAt: event.receivedAt.toISOString(),
        },
        rawText: event.rawText ?? null,
        extraFields: event.extraFields ?? null,
      });
    } catch (eventErr) {
      console.error('Failed to record incoming SMS procedure event:', eventErr);
    }
  }

  return { stored: inserted.length > 0, clientId, incomingMessageId };
}

function formatStatDateUtc(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(
    date.getUTCHours(),
  )}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

function normalizeBossSchemaIdent(bossSchema?: string): string {
  return bossSchema && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(bossSchema) ? bossSchema : 'pgboss';
}

export async function requeueOrphanedQueuedMessages(
  db: Database,
  enqueueSendBatch: (messageIds: string[]) => Promise<void>,
  options: { minAgeSec?: number; limit?: number; bossSchema?: string } = {},
): Promise<{ requeuedCount: number }> {
  const minAgeSec = Math.max(5, Math.floor(options.minAgeSec ?? 30));
  const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 200)));
  const schemaIdent = normalizeBossSchemaIdent(options.bossSchema);

  const bossCheck = await db.execute(
    sql`SELECT to_regclass(${`${schemaIdent}.job`})::text AS job_tbl`,
  );
  const jobTbl = (bossCheck.rows[0] as { job_tbl?: string | null } | undefined)?.job_tbl;
  if (!jobTbl) {
    return { requeuedCount: 0 };
  }

  const jobTableRef = sql.raw(`"${schemaIdent}".job`);

  // Uses pg-boss stately unique index (name, state, COALESCE(singleton_key, '')) WHERE state <= 'active' AND policy = 'stately'
  const orphansRes = await db.execute(sql`
    SELECT om.id::text AS id
    FROM outgoing_messages om
    WHERE om.status = 'queued'
      AND om.billing_status = 'held'
      AND om.expires_at > NOW()
      AND om.created_at < NOW() - (${minAgeSec}::integer * interval '1 second')
      AND NOT EXISTS (
        SELECT 1
        FROM ${jobTableRef} j
        WHERE j.name = 'sms.send'
          AND j.state IN ('created', 'retry', 'active')
          AND j.policy = 'stately'
          AND COALESCE(j.singleton_key, '') = om.id::text
      )
    ORDER BY om.created_at ASC
    LIMIT ${limit}
  `);

  const ids = (orphansRes.rows as Array<{ id: string }>).map((r) => r.id);
  if (ids.length === 0) {
    return { requeuedCount: 0 };
  }

  await enqueueSendBatch(ids);
  return { requeuedCount: ids.length };
}

export async function syncStatisticsFromProvider(
  db: Database,
  registry: ProviderRegistry = getProviderRegistry(),
  options: {
    maxPagesPerWindow?: number;
    pageLimit?: number;
    timeBudgetMs?: number;
    maxTotalRequests?: number;
  } = {},
): Promise<{
  checked: number;
  captured: number;
  released: number;
  inboundStored: number;
  truncated: boolean;
}> {
  const settings = await getRawSettings(db);
  const provider = registry.getClient(settings);

  const now = new Date();
  const lookbackHours = Math.min(72, settings.dlrTtlHours + 2);
  const minLookbackDate = new Date(now.getTime() - lookbackHours * 3600 * 1000);
  const upperBoundMs = now.getTime() + 5 * 60 * 1000;

  // Preload all open held outgoing messages so finalized messages are skipped with zero DB transactions
  const openHeldRows = await db
    .select({
      providerMessageId: outgoingMessages.providerMessageId,
      createdAt: outgoingMessages.createdAt,
    })
    .from(outgoingMessages)
    .where(
      and(
        eq(outgoingMessages.billingStatus, 'held'),
        sql`${outgoingMessages.providerMessageId} IS NOT NULL`,
      ),
    );

  const openHeldMap = new Map<string, Date>();
  for (const row of openHeldRows) {
    if (row.providerMessageId) {
      openHeldMap.set(row.providerMessageId, row.createdAt);
    }
  }

  let checked = 0;
  let captured = 0;
  let released = 0;
  let inboundStored = 0;

  const MAX_PAGES_PER_WINDOW = Math.max(1, Math.min(50, Math.floor(options.maxPagesPerWindow ?? 20)));
  const PAGE_LIMIT = Math.max(1, Math.min(50, Math.floor(options.pageLimit ?? 50)));
  const MAX_ITEMS_PER_WINDOW = MAX_PAGES_PER_WINDOW * PAGE_LIMIT;
  const MIN_SPLIT_SPAN_MS = 1_000;
  const TIME_BUDGET_MS = Math.max(5_000, Math.floor(options.timeBudgetMs ?? 90_000));
  const MAX_TOTAL_REQUESTS = Math.max(10, Math.floor(options.maxTotalRequests ?? 250));
  const deadlineMs = Date.now() + TIME_BUDGET_MS;
  let totalRequests = 0;

  const processStatItems = async (items: Awaited<ReturnType<typeof provider.getSmsStatistic>>['data']) => {
    for (const item of items) {
      checked += 1;
      try {
        const rawStat = item.rawItem ?? item;
        const extraFields = extractUndocumentedFields(item.rawItem, DOCUMENTED_STAT_KEYS);

        if (item.incoming) {
          const parsedDate = parseProviderDate(item.date);
          const inboundRes = await recordIncomingSms(db, {
            providerMessageId: item.smsId,
            senderNumber: item.senderNumber,
            receiverNumber: item.receiverNumber,
            text: item.message,
            pdu: item.pdu ?? 1,
            receivedAt: parsedDate ?? new Date(),
            source: 'poll_statistic',
            rawPayload: rawStat,
            extraFields,
          });
          if (inboundRes.stored) inboundStored += 1;
        } else {
          if (!openHeldMap.has(item.smsId)) {
            continue;
          }

          if (item.delivered) {
            const dlrRes = await processDlrEvent(db, {
              providerMessageId: item.smsId,
              delivered: true,
              sent: item.sent,
              pdu: item.pdu,
              source: 'poll_statistic',
              rawPayload: rawStat,
              extraFields,
            });
            if (dlrRes.action === 'captured') {
              captured += 1;
              openHeldMap.delete(item.smsId);
            }
          } else if (item.sent === false) {
            const dlrRes = await processDlrEvent(db, {
              providerMessageId: item.smsId,
              delivered: false,
              sent: false,
              pdu: item.pdu,
              errorRaw: 'Statistic reported sent=false',
              source: 'poll_statistic',
              rawPayload: rawStat,
              extraFields,
            });
            if (dlrRes.action === 'released') {
              released += 1;
              openHeldMap.delete(item.smsId);
            }
          } else {
            // Still pending delivery (sent=true, delivered=false): log deduped poll snapshot
            await processDlrEvent(db, {
              providerMessageId: item.smsId,
              delivered: null,
              sent: true,
              pdu: item.pdu,
              source: 'poll_statistic',
              rawPayload: rawStat,
              extraFields,
            });
          }
        }
      } catch (itemErr) {
        console.error(
          `Failed to process statistic item smsId=${item.smsId} (continuing poll):`,
          itemErr,
        );
      }
    }
  };

  /**
   * Adaptively polls [rangeFromMs, rangeToMs] in chronological sub-windows.
   * Whenever a sub-window reports meta.total > MAX_ITEMS_PER_WINDOW and spans > 1s,
   * it binary-splits the sub-window so large campaigns (>1,000 SMS) never wedge pagination.
   */
  const pollRangeAdaptive = async (
    rangeFromMs: number,
    rangeToMs: number,
  ): Promise<{ truncated: boolean; highestCompletedToMs: number | null }> => {
    const stack: Array<[number, number]> = [[rangeFromMs, rangeToMs]];
    let truncated = false;
    let highestCompletedToMs: number | null = null;

    while (stack.length > 0) {
      if (Date.now() >= deadlineMs || totalRequests >= MAX_TOTAL_REQUESTS) {
        truncated = true;
        break;
      }

      const [wFrom, wTo] = stack.pop()!;
      const fromStr = formatStatDateUtc(new Date(wFrom));
      const windowToStr = formatStatDateUtc(new Date(wTo));

      totalRequests += 1;
      const firstRes = await provider.getSmsStatistic({
        from: fromStr,
        to: windowToStr,
        page: 1,
        limit: PAGE_LIMIT,
      });

      const spanMs = wTo - wFrom;
      if (firstRes.meta.total > MAX_ITEMS_PER_WINDOW && spanMs > MIN_SPLIT_SPAN_MS) {
        const mid = Math.floor((wFrom + wTo) / 2);
        if (mid > wFrom && mid < wTo) {
          // Push later half first so earlier half is popped & completed in chronological order
          stack.push([mid, wTo], [wFrom, mid]);
          continue;
        }
      }

      await processStatItems(firstRes.data);

      let subWindowTruncated = false;
      const firstExhausted =
        firstRes.data.length < PAGE_LIMIT || PAGE_LIMIT >= firstRes.meta.total;

      if (!firstExhausted) {
        for (let page = 2; page <= MAX_PAGES_PER_WINDOW; page += 1) {
          if (Date.now() >= deadlineMs || totalRequests >= MAX_TOTAL_REQUESTS) {
            subWindowTruncated = true;
            break;
          }
          totalRequests += 1;
          const res = await provider.getSmsStatistic({
            from: fromStr,
            to: windowToStr,
            page,
            limit: PAGE_LIMIT,
          });
          await processStatItems(res.data);

          const exhaustedPage =
            res.data.length < PAGE_LIMIT || page * PAGE_LIMIT >= res.meta.total;
          if (exhaustedPage) {
            break;
          }
          if (page === MAX_PAGES_PER_WINDOW) {
            subWindowTruncated = true;
          }
        }
      }

      if (subWindowTruncated) {
        truncated = true;
        break;
      }

      highestCompletedToMs =
        highestCompletedToMs === null ? wTo : Math.max(highestCompletedToMs, wTo);
    }

    return { truncated, highestCompletedToMs };
  };

  // Pass 1: Recent window for inbound SMS & recent DLRs (lastStatsSyncAt - 10 min)
  const inboundFromMs = settings.lastStatsSyncAt
    ? Math.max(minLookbackDate.getTime(), settings.lastStatsSyncAt.getTime() - 10 * 60 * 1000)
    : minLookbackDate.getTime();
  const pass1 = await pollRangeAdaptive(inboundFromMs, upperBoundMs);
  const recentTruncated = pass1.truncated;

  // Pass 2: Separate adaptive backfill window strictly for older open-held outgoing SMS (before inboundFromMs)
  if (Date.now() < deadlineMs && totalRequests < MAX_TOTAL_REQUESTS) {
    let earliestOlderHeldMs = Infinity;
    for (const createdAt of openHeldMap.values()) {
      const ts = createdAt.getTime();
      if (ts < inboundFromMs && ts < earliestOlderHeldMs) {
        earliestOlderHeldMs = ts;
      }
    }
    if (Number.isFinite(earliestOlderHeldMs)) {
      const olderFromMs = Math.max(minLookbackDate.getTime(), earliestOlderHeldMs - 5 * 60 * 1000);
      const olderToMs = Math.min(upperBoundMs, inboundFromMs + 60 * 1000);
      if (olderFromMs < olderToMs) {
        await pollRangeAdaptive(olderFromMs, olderToMs);
      }
    }
  }

  // Advance lastStatsSyncAt to `now` when Pass 1 finished cleanly, or to the highest
  // completely processed sub-window watermark when Pass 1 stopped early on budget.
  if (!recentTruncated) {
    await touchSyncTimestamp(db, 'lastStatsSyncAt', now);
  } else if (pass1.highestCompletedToMs !== null) {
    const safeWatermarkMs = Math.min(now.getTime(), pass1.highestCompletedToMs);
    const prevSyncMs = settings.lastStatsSyncAt?.getTime() ?? 0;
    if (safeWatermarkMs > prevSyncMs) {
      await touchSyncTimestamp(db, 'lastStatsSyncAt', new Date(safeWatermarkMs));
    }
  }

  return { checked, captured, released, inboundStored, truncated: recentTruncated };
}

export async function cleanupExpiredSessionsAndOldWebhooks(
  db: Database,
  webhookRetentionDays = 30,
  options: { batchSize?: number; maxBatches?: number } = {},
): Promise<{ deletedSessions: number; deletedWebhookLogs: number }> {
  const now = new Date();
  const webhookCutoff = new Date(now.getTime() - webhookRetentionDays * 24 * 60 * 60 * 1000);
  const batchSize = Math.max(1, Math.min(5_000, Math.floor(options.batchSize ?? 1_000)));
  const maxBatches = Math.max(1, Math.min(200, Math.floor(options.maxBatches ?? 20)));

  let deletedSessions = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const res = await db.execute(sql`
      WITH batch AS (
        SELECT id
        FROM sessions
        WHERE expires_at < ${now}
        ORDER BY expires_at ASC
        LIMIT ${batchSize}
      )
      DELETE FROM sessions s
      USING batch
      WHERE s.id = batch.id
    `);
    const count = Number(res.rowCount ?? 0);
    deletedSessions += count;
    if (count < batchSize) break;
  }

  let deletedWebhookLogs = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const res = await db.execute(sql`
      WITH batch AS (
        SELECT id
        FROM provider_webhook_logs
        WHERE received_at < ${webhookCutoff}
        ORDER BY received_at ASC, id ASC
        LIMIT ${batchSize}
      )
      DELETE FROM provider_webhook_logs p
      USING batch
      WHERE p.id = batch.id
    `);
    const count = Number(res.rowCount ?? 0);
    deletedWebhookLogs += count;
    if (count < batchSize) break;
  }

  return {
    deletedSessions,
    deletedWebhookLogs,
  };
}

export async function expireStaleHolds(db: Database): Promise<{ expiredCount: number }> {
  const BATCH_SIZE = 200;
  const MAX_BATCHES = 20;
  const TIME_BUDGET_MS = 60_000;
  const deadlineMs = Date.now() + TIME_BUDGET_MS;

  let expiredCount = 0;
  const affectedCampaignIds = new Set<number>();

  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    if (Date.now() >= deadlineMs) break;

    // Use PostgreSQL NOW() consistently with dispatchOutgoingMessage & releaseHold FOR UPDATE guards.
    // Never expire an in-flight 'sending' row that was claimed within the last 3 minutes.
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
          lte(outgoingMessages.expiresAt, sql`NOW()`),
          or(
            ne(outgoingMessages.status, 'sending'),
            lte(outgoingMessages.updatedAt, sql`NOW() - interval '3 minutes'`),
          ),
        ),
      )
      .orderBy(asc(outgoingMessages.expiresAt))
      .limit(BATCH_SIZE);

    if (stale.length === 0) break;

    let appliedInBatch = 0;
    const eventsToInsert: Array<{
      direction: 'outgoing';
      outgoingMessageId: string;
      eventType: string;
      source: string;
      statusSummary: string;
      rawPayload: Record<string, unknown>;
    }> = [];

    for (const row of stale) {
      try {
        const res = await releaseHold(db, {
          clientId: row.clientId,
          outgoingMessageId: row.id,
          nextStatus: 'expired',
          clientError: 'Истёк срок ожидания подтверждения доставки',
          rawError: 'DLR TTL expired',
          skipCampaignRefresh: true,
          requireExpired: true,
          sendingGraceSec: 180,
          allowedStatuses: ['queued', 'sending', 'sent'],
        });
        if (res.applied) {
          expiredCount += 1;
          appliedInBatch += 1;
          if (res.campaignId !== null) {
            affectedCampaignIds.add(res.campaignId);
          }
          eventsToInsert.push({
            direction: 'outgoing',
            outgoingMessageId: row.id,
            eventType: 'ttl_expired',
            source: 'ttl_worker',
            statusSummary: 'Истёк срок ожидания подтверждения доставки (DLR TTL), резерв возвращён',
            rawPayload: { reason: 'DLR TTL expired', releasedKopeks: res.releasedKopeks },
          });
        }
      } catch (rowErr) {
        console.error(`Failed to expire stale hold for outgoing message ${row.id}:`, rowErr);
      }
    }

    if (eventsToInsert.length > 0) {
      try {
        await db.insert(smsProcedureEvents).values(eventsToInsert);
      } catch (eventErr) {
        console.error('Failed to batch-insert ttl_expired procedure events:', eventErr);
      }
    }

    if (stale.length < BATCH_SIZE || appliedInBatch === 0) {
      break;
    }
  }

  for (const cid of affectedCampaignIds) {
    try {
      await refreshCampaignStatus(db, cid);
    } catch (refreshErr) {
      console.error(`Failed to refresh campaign #${cid} status after TTL expiration:`, refreshErr);
    }
  }

  await touchSyncTimestamp(db, 'lastTtlCheckAt');
  return { expiredCount };
}

function parseDateFilterBound(
  raw: string | undefined,
  endOfDay: boolean,
): { date: Date; exclusive: boolean } | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const startUtc = new Date(`${trimmed}T00:00:00.000Z`);
    if (Number.isNaN(startUtc.getTime())) return null;
    if (endOfDay) {
      // Use exclusive < nextDay 00:00:00.000Z to avoid a 999µs gap on TIMESTAMPTZ values
      return { date: new Date(startUtc.getTime() + 86_400_000), exclusive: true };
    }
    return { date: startUtc, exclusive: false };
  }
  const d = new Date(trimmed);
  return Number.isNaN(d.getTime()) ? null : { date: d, exclusive: false };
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
    maxLimit?: number;
    cursor?: string;
    pstnProvider?: PstnLookupProvider;
    maxLivePstnLookups?: number;
  },
): Promise<PaginatedResponse<ClientOutgoingMessageDto>> {
  const page = Math.max(1, filters.page ?? 1);
  const maxLimit = Math.max(1, filters.maxLimit ?? 200);
  const limit = Math.min(maxLimit, Math.max(1, filters.limit ?? 30));
  const cursor = decodeTimeUuidCursor(filters.cursor);
  const offset = cursor ? 0 : (page - 1) * limit;

  const conditions = [eq(outgoingMessages.clientId, clientId)];
  const fromBound = parseDateFilterBound(filters.from, false);
  if (fromBound) {
    conditions.push(gte(outgoingMessages.createdAt, fromBound.date));
  }
  const toBound = parseDateFilterBound(filters.to, true);
  if (toBound) {
    conditions.push(
      toBound.exclusive
        ? lt(outgoingMessages.createdAt, toBound.date)
        : lte(outgoingMessages.createdAt, toBound.date),
    );
  }
  if (filters.sender) {
    const raw = filters.sender.trim();
    const digits = raw.replace(/\D/g, '');
    const pattern = digits.length > 0 && !/[A-Za-zА-Яа-яЁё]/.test(raw) ? digits : raw;
    conditions.push(ilike(outgoingMessages.senderNumber, `%${pattern}%`));
  }
  if (filters.recipient) {
    const raw = filters.recipient.trim();
    const digits = raw.replace(/\D/g, '');
    const pattern = digits.length > 0 && !/[A-Za-zА-Яа-яЁё]/.test(raw) ? digits : raw;
    conditions.push(ilike(outgoingMessages.recipientNumber, `%${pattern}%`));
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
      if (Number.isInteger(parsedId) && parsedId > 0 && parsedId <= MAX_INT4) {
        conditions.push(eq(outgoingMessages.campaignId, parsedId));
      }
    }
  }

  const whereClause = and(...conditions);
  const dataConditions = cursor
    ? [
        ...conditions,
        sql`(${outgoingMessages.createdAt}, ${outgoingMessages.id}) < (${cursor.ts}::timestamptz, ${cursor.id}::uuid)`,
      ]
    : conditions;

  const [total, rawRows] = await Promise.all([
    cursor
      ? Promise.resolve<number | null>(null)
      : db
          .select({ count: sql<number>`count(*)::int` })
          .from(outgoingMessages)
          .where(whereClause)
          .then((r) => r[0]?.count ?? 0),
    db
      .select({
        msg: outgoingMessages,
        campaignName: campaigns.name,
        cursorTs: sql<string>`to_char(${outgoingMessages.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(outgoingMessages)
      .leftJoin(campaigns, eq(outgoingMessages.campaignId, campaigns.id))
      .where(and(...dataConditions))
      .orderBy(desc(outgoingMessages.createdAt), desc(outgoingMessages.id))
      .limit(limit + 1)
      .offset(offset),
  ]);

  const hasMore = rawRows.length > limit;
  const rows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const lastRow = rows[rows.length - 1];
  const nextCursor =
    hasMore && lastRow ? encodeTimeIdCursor(lastRow.cursorTs, lastRow.msg.id) : null;

  const items = rows.map((r) => toClientOutgoingDto(r.msg, r.campaignName));

  const unresolved = items.filter((item) => item.direction === 'ru' && !item.recipientOperator);
  if (unresolved.length > 0) {
    const carrierMap = await lookupPhoneCarriersBatch(
      db,
      unresolved.map((u) => u.recipientNumber),
      {
        provider: filters.pstnProvider,
        maxLiveLookups: filters.maxLivePstnLookups ?? LIST_MAX_LIVE_PSTN_LOOKUPS,
        timeBudgetMs: LIST_PSTN_TIME_BUDGET_MS,
      },
    );
    const updates: Array<{ id: string; operator: string; gar: string | null }> = [];
    for (const item of unresolved) {
      const info = carrierMap.get(item.recipientNumber);
      if (info?.found && info.operator) {
        item.recipientOperator = info.operator;
        item.recipientGar = info.garTerritory;
        updates.push({ id: item.id, operator: info.operator, gar: info.garTerritory });
      }
    }
    await backfillOutgoingCarriers(db, updates);
  }

  return {
    items,
    total,
    page: cursor ? 1 : page,
    limit,
    nextCursor,
    hasMore,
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
    maxLimit?: number;
    cursor?: string;
    pstnProvider?: PstnLookupProvider;
    maxLivePstnLookups?: number;
  },
): Promise<PaginatedResponse<ClientIncomingMessageDto>> {
  const page = Math.max(1, filters.page ?? 1);
  const maxLimit = Math.max(1, filters.maxLimit ?? 200);
  const limit = Math.min(maxLimit, Math.max(1, filters.limit ?? 30));
  const cursor = decodeTimeIntIdCursor(filters.cursor);
  const offset = cursor ? 0 : (page - 1) * limit;

  const conditions = [eq(incomingMessages.clientId, clientId)];
  const fromBound = parseDateFilterBound(filters.from, false);
  if (fromBound) {
    conditions.push(gte(incomingMessages.receivedAt, fromBound.date));
  }
  const toBound = parseDateFilterBound(filters.to, true);
  if (toBound) {
    conditions.push(
      toBound.exclusive
        ? lt(incomingMessages.receivedAt, toBound.date)
        : lte(incomingMessages.receivedAt, toBound.date),
    );
  }
  if (filters.receiver) {
    conditions.push(eq(incomingMessages.receiverNumber, filters.receiver.replace(/\D/g, '')));
  }
  if (filters.search && filters.search.trim().length > 0) {
    const raw = filters.search.trim();
    const q = `%${raw}%`;
    const digits = raw.replace(/\D/g, '');
    if (digits.length >= 3 && !/[A-Za-zА-Яа-яЁё]/.test(raw)) {
      conditions.push(
        or(
          ilike(incomingMessages.senderNumber, q),
          ilike(incomingMessages.senderNumber, `%${digits}%`),
          ilike(incomingMessages.text, q),
        )!,
      );
    } else {
      conditions.push(
        or(ilike(incomingMessages.senderNumber, q), ilike(incomingMessages.text, q))!,
      );
    }
  }

  const whereClause = and(...conditions);
  const dataConditions = cursor
    ? [
        ...conditions,
        sql`(${incomingMessages.receivedAt}, ${incomingMessages.id}) < (${cursor.ts}::timestamptz, ${cursor.id}::int)`,
      ]
    : conditions;

  const [total, rawRows] = await Promise.all([
    cursor
      ? Promise.resolve<number | null>(null)
      : db
          .select({ count: sql<number>`count(*)::int` })
          .from(incomingMessages)
          .where(whereClause)
          .then((r) => r[0]?.count ?? 0),
    db
      .select({
        msg: incomingMessages,
        cursorTs: sql<string>`to_char(${incomingMessages.receivedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(incomingMessages)
      .where(and(...dataConditions))
      .orderBy(desc(incomingMessages.receivedAt), desc(incomingMessages.id))
      .limit(limit + 1)
      .offset(offset),
  ]);

  const hasMore = rawRows.length > limit;
  const rows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const lastRow = rows[rows.length - 1];
  const nextCursor =
    hasMore && lastRow ? encodeTimeIdCursor(lastRow.cursorTs, lastRow.msg.id) : null;

  const senderCarriers = await lookupPhoneCarriersBatch(
    db,
    rows.map((r) => r.msg.senderNumber),
    {
      provider: filters.pstnProvider,
      maxLiveLookups: filters.maxLivePstnLookups ?? LIST_MAX_LIVE_PSTN_LOOKUPS,
      timeBudgetMs: LIST_PSTN_TIME_BUDGET_MS,
    },
  );

  return {
    items: rows.map(({ msg: r }) => {
      const norm = normalizePhone(r.senderNumber);
      const key = norm.valid && norm.normalized ? norm.normalized : r.senderNumber;
      const info = senderCarriers.get(key);
      return {
        id: r.id,
        senderNumber: r.senderNumber,
        senderOperator: info?.found ? info.operator : null,
        senderGar: info?.found ? info.garTerritory : null,
        receiverNumber: r.receiverNumber,
        text: r.text,
        pdu: r.pdu,
        receivedAt: r.receivedAt.toISOString(),
      };
    }),
    total,
    page: cursor ? 1 : page,
    limit,
    nextCursor,
    hasMore,
  };
}

export async function mapCampaignsWithProgress(
  db: Database,
  rows: CampaignRow[],
): Promise<ClientCampaignDto[]> {
  if (rows.length === 0) return [];

  const campaignIds = rows.map((r) => r.id);
  const [countsRes, sourceFileRows] = await Promise.all([
    db.execute(sql`
      SELECT
        campaign_id,
        COUNT(*) FILTER (WHERE status IN ('queued', 'sending'))::int AS queued_count,
        COUNT(*) FILTER (WHERE status = 'sent')::int AS sent_count,
        COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered_count,
        COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_count,
        COUNT(*) FILTER (WHERE status = 'expired')::int AS expired_count
      FROM outgoing_messages
      WHERE campaign_id IN (${sql.join(campaignIds.map((id) => sql`${id}`), sql`, `)})
      GROUP BY campaign_id
    `),
    db
      .select({ campaignId: campaignSourceFiles.campaignId })
      .from(campaignSourceFiles)
      .where(inArray(campaignSourceFiles.campaignId, campaignIds)),
  ]);

  const sourceFileSet = new Set(sourceFileRows.map((r) => r.campaignId));

  const countsMap = new Map<
    number,
    {
      queued_count: number;
      sent_count: number;
      delivered_count: number;
      failed_count: number;
      expired_count: number;
    }
  >();

  for (const row of countsRes.rows as Array<{
    campaign_id: number | string;
    queued_count: number | string;
    sent_count: number | string;
    delivered_count: number | string;
    failed_count: number | string;
    expired_count: number | string;
  }>) {
    countsMap.set(Number(row.campaign_id), {
      queued_count: Number(row.queued_count ?? 0),
      sent_count: Number(row.sent_count ?? 0),
      delivered_count: Number(row.delivered_count ?? 0),
      failed_count: Number(row.failed_count ?? 0),
      expired_count: Number(row.expired_count ?? 0),
    });
  }

  return rows.map((c) => {
    const counts = countsMap.get(c.id);
    return {
      id: c.id,
      name: c.name,
      senderNumber: c.senderNumber,
      templateText: c.templateText,
      sourceFilename: c.sourceFilename,
      hasSourceFile: sourceFileSet.has(c.id),
      status: c.status,
      totalRows: c.totalRows,
      validRows: c.validRows,
      skippedRows: c.skippedRows,
      totalPduEstimated: c.totalPduEstimated,
      estimatedCostKopeks: Number(c.estimatedCostKopeks),
      queuedCount: counts?.queued_count ?? 0,
      sentCount: counts?.sent_count ?? 0,
      deliveredCount: counts?.delivered_count ?? 0,
      failedCount: counts?.failed_count ?? 0,
      expiredCount: counts?.expired_count ?? 0,
      createdAt: c.createdAt.toISOString(),
      completedAt: c.completedAt?.toISOString() ?? null,
    };
  });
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

  const [dto] = await mapCampaignsWithProgress(db, [c]);
  return dto;
}

export async function getClientCampaignSourceFile(
  db: Database,
  clientId: number,
  campaignId: number,
): Promise<{ filename: string; data: Buffer }> {
  const [c] = await db
    .select({
      id: campaigns.id,
      sourceFilename: campaigns.sourceFilename,
    })
    .from(campaigns)
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.clientId, clientId)))
    .limit(1);

  if (!c) {
    throw notFound('Рассылка не найдена');
  }

  const [source] = await db
    .select({
      filename: campaignSourceFiles.filename,
      fileData: campaignSourceFiles.fileData,
    })
    .from(campaignSourceFiles)
    .where(eq(campaignSourceFiles.campaignId, campaignId))
    .limit(1);

  if (!source || !source.fileData || source.fileData.length === 0) {
    throw notFound('Исходный файл рассылки недоступен');
  }

  const data = Buffer.isBuffer(source.fileData) ? source.fileData : Buffer.from(source.fileData);
  const filename = source.filename || c.sourceFilename || `campaign-${c.id}-source.xlsx`;

  return { filename, data };
}

export async function prepareClientCampaignReport(
  db: Database,
  clientId: number,
  campaignId: number,
): Promise<ClientCampaignDto> {
  const campaign = await getClientCampaignWithProgress(db, clientId, campaignId);
  const pendingCount = (campaign.queuedCount ?? 0) + (campaign.sentCount ?? 0);
  const terminalCount =
    (campaign.deliveredCount ?? 0) +
    (campaign.failedCount ?? 0) +
    (campaign.expiredCount ?? 0);

  if (
    pendingCount > 0 ||
    (campaign.validRows > 0 && terminalCount < campaign.validRows) ||
    campaign.status === 'processing'
  ) {
    throw conflict('Отчёт формируется после завершения всех отправок рассылки');
  }

  return campaign;
}

export async function* streamClientCampaignReportMessages(
  db: Database,
  clientId: number,
  campaignId: number,
  campaignName: string,
  options: {
    pstnProvider?: PstnLookupProvider;
    maxLivePstnLookups?: number;
    chunkSize?: number;
  } = {},
): AsyncGenerator<ClientOutgoingMessageDto, void, void> {
  const chunkSize = Math.max(50, Math.min(2_000, Math.floor(options.chunkSize ?? 1_000)));
  let remainingLiveLookups = Math.max(0, Math.floor(options.maxLivePstnLookups ?? 30));
  let lastCursor: { ts: string; id: string } | null = null;

  while (true) {
    const conditions: SQL[] = [
      eq(outgoingMessages.clientId, clientId),
      eq(outgoingMessages.campaignId, campaignId),
    ];
    if (lastCursor) {
      conditions.push(
        sql`(${outgoingMessages.createdAt}, ${outgoingMessages.id}) > (${lastCursor.ts}::timestamptz, ${lastCursor.id}::uuid)`,
      );
    }

    const rawRows = await db
      .select({
        msg: outgoingMessages,
        cursorTs: sql<string>`to_char(${outgoingMessages.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(outgoingMessages)
      .where(and(...conditions))
      .orderBy(asc(outgoingMessages.createdAt), asc(outgoingMessages.id))
      .limit(chunkSize);

    if (rawRows.length === 0) break;

    const items = rawRows.map((r) => toClientOutgoingDto(r.msg, campaignName));
    const unresolved = items.filter((item) => item.direction === 'ru' && !item.recipientOperator);
    if (unresolved.length > 0) {
      const uniqueUnresolved = new Set(unresolved.map((u) => u.recipientNumber));
      const chunkLiveCap = remainingLiveLookups;
      const carrierMap = await lookupPhoneCarriersBatch(
        db,
        Array.from(uniqueUnresolved),
        {
          provider: options.pstnProvider,
          maxLiveLookups: chunkLiveCap,
          cacheOnly: chunkLiveCap <= 0,
        },
      );
      const updates: Array<{ id: string; operator: string; gar: string | null }> = [];
      let resolvedCount = 0;
      for (const item of unresolved) {
        const info = carrierMap.get(item.recipientNumber);
        if (info?.found && info.operator) {
          item.recipientOperator = info.operator;
          item.recipientGar = info.garTerritory;
          updates.push({ id: item.id, operator: info.operator, gar: info.garTerritory });
          resolvedCount += 1;
        }
      }
      if (chunkLiveCap > 0 && resolvedCount > 0) {
        remainingLiveLookups = Math.max(0, remainingLiveLookups - Math.min(chunkLiveCap, uniqueUnresolved.size));
      }
      await backfillOutgoingCarriers(db, updates);
    }

    for (const item of items) {
      yield item;
    }

    if (rawRows.length < chunkSize) break;
    const tail = rawRows[rawRows.length - 1];
    lastCursor = { ts: tail.cursorTs, id: tail.msg.id };
  }
}

export async function getClientCampaignReportData(
  db: Database,
  clientId: number,
  campaignId: number,
  options: { pstnProvider?: PstnLookupProvider; maxLivePstnLookups?: number } = {},
): Promise<{ campaign: ClientCampaignDto; items: ClientOutgoingMessageDto[] }> {
  const campaign = await prepareClientCampaignReport(db, clientId, campaignId);
  const items: ClientOutgoingMessageDto[] = [];
  for await (const item of streamClientCampaignReportMessages(
    db,
    clientId,
    campaignId,
    campaign.name,
    options,
  )) {
    items.push(item);
  }
  return { campaign, items };
}

export async function queryAdminSmsTasks(
  db: Database,
  filters: {
    direction?: 'all' | 'outgoing' | 'incoming';
    clientId?: number;
    status?: string;
    from?: string;
    to?: string;
    search?: string;
    page?: number;
    limit?: number;
    cursor?: string;
    pstnProvider?: PstnLookupProvider;
  } = {},
): Promise<PaginatedResponse<AdminSmsTaskDto>> {
  const page = Math.max(1, filters.page ?? 1);
  const limit = Math.min(200, Math.max(1, filters.limit ?? 30));

  const validStatus =
    filters.status &&
    ['queued', 'sending', 'sent', 'delivered', 'failed', 'expired', 'received'].includes(
      filters.status,
    )
      ? filters.status
      : undefined;

  const includeOutgoing = filters.direction !== 'incoming' && validStatus !== 'received';
  const includeIncoming =
    filters.direction !== 'outgoing' && (!validStatus || validStatus === 'received');

  const isUnionMode = includeOutgoing && includeIncoming;
  const outgoingCursor =
    includeOutgoing && !includeIncoming ? decodeTimeUuidCursor(filters.cursor) : null;
  const incomingCursor =
    includeIncoming && !includeOutgoing ? decodeTimeIntIdCursor(filters.cursor) : null;
  const unionCursor = isUnionMode ? decodeTimeTextIdCursor(filters.cursor) : null;
  const hasCursor = Boolean(outgoingCursor || incomingCursor || unionCursor);
  const offset = hasCursor ? 0 : (page - 1) * limit;

  if (!includeOutgoing && !includeIncoming) {
    return {
      items: [],
      total: filters.cursor ? null : 0,
      page: filters.cursor ? 1 : page,
      limit,
      nextCursor: null,
      hasMore: false,
    };
  }

  const clientIdFilter =
    filters.clientId &&
    Number.isInteger(filters.clientId) &&
    filters.clientId > 0 &&
    filters.clientId <= MAX_INT4
      ? filters.clientId
      : undefined;
  const fromBound = parseDateFilterBound(filters.from, false);
  const toBound = parseDateFilterBound(filters.to, true);
  const rawSearch = filters.search?.trim() || '';
  const hasSearch = rawSearch.length > 0;
  const searchPattern = hasSearch ? `%${rawSearch}%` : '';
  const searchDigits = hasSearch ? rawSearch.replace(/\D/g, '') : '';
  const useDigitPhoneSearch =
    hasSearch && searchDigits.length >= 3 && !/[A-Za-zА-Яа-яЁё]/.test(rawSearch);
  const phonePattern = useDigitPhoneSearch ? `%${searchDigits}%` : searchPattern;

  const omBaseParts: SQL[] = [];
  if (clientIdFilter !== undefined) {
    omBaseParts.push(sql`om.client_id = ${clientIdFilter}`);
  }
  if (validStatus && validStatus !== 'received') {
    omBaseParts.push(sql`om.status = ${validStatus}`);
  }
  if (fromBound) {
    omBaseParts.push(sql`om.created_at >= ${fromBound.date}`);
  }
  if (toBound) {
    omBaseParts.push(
      toBound.exclusive
        ? sql`om.created_at < ${toBound.date}`
        : sql`om.created_at <= ${toBound.date}`,
    );
  }
  if (hasSearch) {
    omBaseParts.push(sql`(
      om.sender_number ILIKE ${phonePattern}
      OR om.recipient_number ILIKE ${phonePattern}
      OR om.text ILIKE ${searchPattern}
      OR COALESCE(om.provider_message_id, '') ILIKE ${searchPattern}
      OR om.id::text ILIKE ${searchPattern}
      OR cl.company_name ILIKE ${searchPattern}
    )`);
  }

  const imBaseParts: SQL[] = [];
  if (clientIdFilter !== undefined) {
    imBaseParts.push(sql`im.client_id = ${clientIdFilter}`);
  }
  if (fromBound) {
    imBaseParts.push(sql`im.received_at >= ${fromBound.date}`);
  }
  if (toBound) {
    imBaseParts.push(
      toBound.exclusive
        ? sql`im.received_at < ${toBound.date}`
        : sql`im.received_at <= ${toBound.date}`,
    );
  }
  if (hasSearch) {
    imBaseParts.push(sql`(
      im.sender_number ILIKE ${phonePattern}
      OR im.receiver_number ILIKE ${phonePattern}
      OR im.text ILIKE ${searchPattern}
      OR COALESCE(im.provider_message_id, '') ILIKE ${searchPattern}
      OR im.id::text ILIKE ${searchPattern}
      OR cl.company_name ILIKE ${searchPattern}
    )`);
  }

  const omWhereSql =
    omBaseParts.length > 0 ? sql`WHERE ${sql.join(omBaseParts, sql` AND `)}` : sql``;
  const imWhereSql =
    imBaseParts.length > 0 ? sql`WHERE ${sql.join(imBaseParts, sql` AND `)}` : sql``;

  // Skip COUNT(*) on cursor pagination pages to avoid repeated full scans during infinite scroll
  let total: number | null = hasCursor ? null : 0;
  if (!hasCursor) {
    const countPromises: Array<Promise<number>> = [];
    if (includeOutgoing) {
      countPromises.push(
        db
          .execute(
            hasSearch
              ? sql`
                  SELECT COUNT(*)::int AS total
                  FROM outgoing_messages om
                  INNER JOIN clients cl ON cl.id = om.client_id
                  ${omWhereSql}
                `
              : sql`
                  SELECT COUNT(*)::int AS total
                  FROM outgoing_messages om
                  ${omWhereSql}
                `,
          )
          .then((r) => Number((r.rows[0] as { total?: number } | undefined)?.total ?? 0)),
      );
    }
    if (includeIncoming) {
      countPromises.push(
        db
          .execute(
            hasSearch
              ? sql`
                  SELECT COUNT(*)::int AS total
                  FROM incoming_messages im
                  INNER JOIN clients cl ON cl.id = im.client_id
                  ${imWhereSql}
                `
              : sql`
                  SELECT COUNT(*)::int AS total
                  FROM incoming_messages im
                  ${imWhereSql}
                `,
          )
          .then((r) => Number((r.rows[0] as { total?: number } | undefined)?.total ?? 0)),
      );
    }
    const counts = await Promise.all(countPromises);
    total = counts.reduce((acc, n) => acc + n, 0);
  }

  const omDataParts = outgoingCursor
    ? [
        ...omBaseParts,
        sql`(om.created_at, om.id) < (${outgoingCursor.ts}::timestamptz, ${outgoingCursor.id}::uuid)`,
      ]
    : unionCursor
      ? [
          ...omBaseParts,
          sql`om.created_at <= ${unionCursor.ts}::timestamptz`,
          sql`(om.created_at, ('o:' || om.id::text)) < (${unionCursor.ts}::timestamptz, ${unionCursor.id}::text)`,
        ]
      : omBaseParts;
  const imDataParts = incomingCursor
    ? [
        ...imBaseParts,
        sql`(im.received_at, im.id) < (${incomingCursor.ts}::timestamptz, ${incomingCursor.id}::integer)`,
      ]
    : unionCursor
      ? [
          ...imBaseParts,
          sql`im.received_at <= ${unionCursor.ts}::timestamptz`,
          sql`(im.received_at, ('i:' || lpad(im.id::text, 10, '0'))) < (${unionCursor.ts}::timestamptz, ${unionCursor.id}::text)`,
        ]
      : imBaseParts;

  const omDataWhereSql =
    omDataParts.length > 0 ? sql`WHERE ${sql.join(omDataParts, sql` AND `)}` : sql``;
  const imDataWhereSql =
    imDataParts.length > 0 ? sql`WHERE ${sql.join(imDataParts, sql` AND `)}` : sql``;

  const branchLimit = limit + 1 + offset;

  const outgoingBranchSql = sql`
    SELECT
      'outgoing'::text AS kind,
      om.id::text AS id,
      ('o:' || om.id::text) AS sort_key,
      om.client_id,
      cl.company_name AS client_company_name,
      om.campaign_id,
      cp.name AS campaign_name,
      om.sender_number,
      om.recipient_number,
      om.recipient_operator,
      om.recipient_gar,
      om.text,
      COALESCE(om.actual_pdu, om.estimated_pdu) AS pdu,
      om.status::text AS status,
      om.billing_status::text AS billing_status,
      om.held_kopeks,
      om.charged_kopeks,
      om.provider_message_id,
      om.provider_error_raw,
      om.created_at,
      to_char(om.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
    FROM outgoing_messages om
    INNER JOIN clients cl ON cl.id = om.client_id
    LEFT JOIN campaigns cp ON cp.id = om.campaign_id
    ${omDataWhereSql}
    ORDER BY om.created_at DESC, om.id DESC
    LIMIT ${branchLimit}
  `;

  const incomingBranchSql = sql`
    SELECT
      'incoming'::text AS kind,
      im.id::text AS id,
      ('i:' || lpad(im.id::text, 10, '0')) AS sort_key,
      im.client_id,
      cl.company_name AS client_company_name,
      NULL::integer AS campaign_id,
      NULL::varchar AS campaign_name,
      im.sender_number,
      im.receiver_number AS recipient_number,
      NULL::text AS recipient_operator,
      NULL::text AS recipient_gar,
      im.text,
      im.pdu,
      'received'::text AS status,
      NULL::text AS billing_status,
      0::bigint AS held_kopeks,
      0::bigint AS charged_kopeks,
      im.provider_message_id,
      NULL::text AS provider_error_raw,
      im.received_at AS created_at,
      to_char(im.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_ts
    FROM incoming_messages im
    INNER JOIN clients cl ON cl.id = im.client_id
    ${imDataWhereSql}
    ORDER BY im.received_at DESC, im.id DESC
    LIMIT ${branchLimit}
  `;

  let dataQuery: SQL;
  if (isUnionMode) {
    dataQuery = sql`
      SELECT * FROM (
        (${outgoingBranchSql})
        UNION ALL
        (${incomingBranchSql})
      ) t
      ORDER BY t.created_at DESC, t.sort_key DESC
      LIMIT ${limit + 1}
      OFFSET ${offset}
    `;
  } else if (includeOutgoing) {
    dataQuery = sql`
      SELECT * FROM (${outgoingBranchSql}) t
      OFFSET ${offset}
      LIMIT ${limit + 1}
    `;
  } else {
    dataQuery = sql`
      SELECT * FROM (${incomingBranchSql}) t
      OFFSET ${offset}
      LIMIT ${limit + 1}
    `;
  }

  const dataRes = await db.execute(dataQuery);

  const rawRows = dataRes.rows as Array<{
    kind: AdminSmsTaskKind;
    id: string;
    sort_key: string;
    client_id: number | string;
    client_company_name: string;
    campaign_id: number | string | null;
    campaign_name: string | null;
    sender_number: string;
    recipient_number: string;
    recipient_operator: string | null;
    recipient_gar: string | null;
    text: string;
    pdu: number | string;
    status: AdminSmsTaskDto['status'];
    billing_status: AdminSmsTaskDto['billingStatus'];
    held_kopeks: number | string;
    charged_kopeks: number | string;
    provider_message_id: string | null;
    provider_error_raw: string | null;
    created_at: Date | string;
    cursor_ts: string;
  }>;

  const hasMore = rawRows.length > limit;
  const pageRows = hasMore ? rawRows.slice(0, limit) : rawRows;
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? encodeTimeIdCursor(lastRow.cursor_ts, isUnionMode ? lastRow.sort_key : lastRow.id)
      : null;

  // Compute events_count and has_undocumented_data ONLY for the limited page rows (<= 200 rows)
  const pageOutgoingIds = pageRows.filter((r) => r.kind === 'outgoing').map((r) => r.id);
  const pageIncomingIds = pageRows
    .filter((r) => r.kind === 'incoming')
    .map((r) => Number(r.id))
    .filter((n) => Number.isInteger(n) && n > 0);
  const pageProviderIds = Array.from(
    new Set(pageRows.map((r) => r.provider_message_id).filter((id): id is string => Boolean(id))),
  );
  const pageProviderIdSet = new Set(pageProviderIds);

  const outEventStats = new Map<string, { count: number; hasExtra: boolean }>();
  const inEventStats = new Map<string, { count: number; hasExtra: boolean }>();
  const failedWebhookPids = new Set<string>();

  await Promise.all([
    pageOutgoingIds.length > 0
      ? db
          .execute(sql`
            SELECT
              outgoing_message_id::text AS id,
              COUNT(*)::int AS cnt,
              BOOL_OR(extra_fields IS NOT NULL) AS has_extra
            FROM sms_procedure_events
            WHERE outgoing_message_id IN (${sql.join(pageOutgoingIds.map((id) => sql`${id}::uuid`), sql`, `)})
            GROUP BY outgoing_message_id
          `)
          .then((res) => {
            for (const row of res.rows as Array<{
              id: string;
              cnt: number | string;
              has_extra: boolean;
            }>) {
              outEventStats.set(row.id, {
                count: Number(row.cnt ?? 0),
                hasExtra: Boolean(row.has_extra),
              });
            }
          })
      : Promise.resolve(),
    pageIncomingIds.length > 0
      ? db
          .execute(sql`
            SELECT
              incoming_message_id::text AS id,
              COUNT(*)::int AS cnt,
              BOOL_OR(extra_fields IS NOT NULL) AS has_extra
            FROM sms_procedure_events
            WHERE incoming_message_id IN (${sql.join(pageIncomingIds.map((id) => sql`${id}::int`), sql`, `)})
            GROUP BY incoming_message_id
          `)
          .then((res) => {
            for (const row of res.rows as Array<{
              id: string;
              cnt: number | string;
              has_extra: boolean;
            }>) {
              inEventStats.set(row.id, {
                count: Number(row.cnt ?? 0),
                hasExtra: Boolean(row.has_extra),
              });
            }
          })
      : Promise.resolve(),
    pageProviderIds.length > 0
      ? db
          .execute(sql`
            SELECT DISTINCT pid
            FROM provider_webhook_logs pwl,
                 LATERAL unnest(pwl.provider_message_ids) AS pid
            WHERE pwl.processed = FALSE
              AND pwl.provider_message_ids && ARRAY[${sql.join(pageProviderIds.map((id) => sql`${id}`), sql`, `)}]::text[]
          `)
          .then((res) => {
            for (const row of res.rows as Array<{ pid: string }>) {
              if (pageProviderIdSet.has(row.pid)) {
                failedWebhookPids.add(row.pid);
              }
            }
          })
      : Promise.resolve(),
  ]);

  const items: AdminSmsTaskDto[] = pageRows.map((r) => {
    const stat = r.kind === 'outgoing' ? outEventStats.get(r.id) : inEventStats.get(r.id);
    const hasUndoc =
      Boolean(stat?.hasExtra) ||
      Boolean(r.provider_message_id && failedWebhookPids.has(r.provider_message_id));

    return {
      kind: r.kind,
      id: r.id,
      clientId: Number(r.client_id),
      clientCompanyName: r.client_company_name,
      campaignId: r.campaign_id !== null ? Number(r.campaign_id) : null,
      campaignName: r.campaign_name ?? null,
      senderNumber: r.sender_number,
      senderOperator: null,
      senderGar: null,
      recipientNumber: r.recipient_number,
      recipientOperator: r.recipient_operator ?? null,
      recipientGar: r.recipient_gar ?? null,
      text: r.text,
      pdu: Number(r.pdu),
      status: r.status,
      billingStatus: r.billing_status ?? null,
      heldKopeks: Number(r.held_kopeks),
      chargedKopeks: Number(r.charged_kopeks),
      providerMessageId: r.provider_message_id ?? null,
      providerErrorRaw: r.provider_error_raw ?? null,
      eventsCount: stat?.count ?? 0,
      hasUndocumentedData: hasUndoc,
      createdAt:
        r.created_at instanceof Date
          ? r.created_at.toISOString()
          : new Date(r.created_at).toISOString(),
    };
  });

  const unresolvedOutgoing = items.filter(
    (item) => item.kind === 'outgoing' && !item.recipientOperator,
  );
  const incomingItems = items.filter((item) => item.kind === 'incoming');
  const phonesToLookup = [
    ...unresolvedOutgoing.map((u) => u.recipientNumber),
    ...incomingItems.map((u) => u.senderNumber),
  ];

  if (phonesToLookup.length > 0) {
    const carrierMap = await lookupPhoneCarriersBatch(db, phonesToLookup, {
      provider: filters.pstnProvider,
      maxLiveLookups: LIST_MAX_LIVE_PSTN_LOOKUPS,
      timeBudgetMs: LIST_PSTN_TIME_BUDGET_MS,
    });
    const outgoingUpdates: Array<{ id: string; operator: string; gar: string | null }> = [];
    for (const item of unresolvedOutgoing) {
      const norm = normalizePhone(item.recipientNumber);
      const key = norm.valid && norm.normalized ? norm.normalized : item.recipientNumber;
      const info = carrierMap.get(key);
      if (info?.found && info.operator) {
        item.recipientOperator = info.operator;
        item.recipientGar = info.garTerritory;
        outgoingUpdates.push({ id: item.id, operator: info.operator, gar: info.garTerritory });
      }
    }
    for (const item of incomingItems) {
      const norm = normalizePhone(item.senderNumber);
      const key = norm.valid && norm.normalized ? norm.normalized : item.senderNumber;
      const info = carrierMap.get(key);
      if (info?.found) {
        item.senderOperator = info.operator;
        item.senderGar = info.garTerritory;
      }
    }
    await backfillOutgoingCarriers(db, outgoingUpdates);
  }

  return {
    items,
    total,
    page: hasCursor ? 1 : page,
    limit,
    nextCursor,
    hasMore,
  };
}

export async function getAdminSmsTaskDetail(
  db: Database,
  kind: AdminSmsTaskKind,
  id: string,
  options: { pstnProvider?: PstnLookupProvider; bossSchema?: string } = {},
): Promise<AdminSmsTaskDetailDto> {
  if (kind === 'outgoing') {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw badRequest('Некорректный UUID исходящего сообщения');
    }

    const rows = await db
      .select({
        msg: outgoingMessages,
        clientCompanyName: clients.companyName,
        clientContactName: clients.contactName,
        campaignName: campaigns.name,
      })
      .from(outgoingMessages)
      .innerJoin(clients, eq(outgoingMessages.clientId, clients.id))
      .leftJoin(campaigns, eq(outgoingMessages.campaignId, campaigns.id))
      .where(eq(outgoingMessages.id, id))
      .limit(1);

    const row = rows[0];
    if (!row) {
      throw notFound('Исходящее SMS не найдено');
    }
    const { msg } = row;

    // Match related webhooks (both parsed & unparsed) by providerMessageId or recipient phone in procedure window
    const windowStart = new Date(msg.createdAt.getTime() - 2 * 60 * 1000);
    const windowEnd = new Date(
      Math.max(msg.expiresAt.getTime(), msg.updatedAt.getTime()) + 60 * 60 * 1000,
    );
    const recipTail = msg.recipientNumber.slice(-10);

    const webhookMatchConditions: SQL[] = [];
    if (msg.providerMessageId) {
      webhookMatchConditions.push(
        sql`${providerWebhookLogs.providerMessageIds} @> ARRAY[${msg.providerMessageId}]::text[]`,
      );
    }
    if (recipTail.length >= 7) {
      webhookMatchConditions.push(
        and(
          eq(providerWebhookLogs.hookType, 'delivery'),
          sql`COALESCE(cardinality(${providerWebhookLogs.providerMessageIds}), 0) = 0`,
          gte(providerWebhookLogs.receivedAt, windowStart),
          lte(providerWebhookLogs.receivedAt, windowEnd),
          or(
            ilike(providerWebhookLogs.rawBody, `%${msg.recipientNumber}%`),
            ilike(providerWebhookLogs.rawBody, `%${recipTail}%`),
          )!,
        )!,
      );
    }

    const fetchQueueJobs = async (): Promise<AdminQueueJobDto[]> => {
      try {
        const schemaIdent = normalizeBossSchemaIdent(options.bossSchema);
        const bossTablesRes = await db.execute(sql`
          SELECT
            to_regclass(${`${schemaIdent}.job`})::text AS job_tbl,
            to_regclass(${`${schemaIdent}.archive`})::text AS archive_tbl
        `);
        const bossTables = bossTablesRes.rows[0] as
          | { job_tbl?: string | null; archive_tbl?: string | null }
          | undefined;

        const jobBranches: SQL[] = [];
        if (bossTables?.job_tbl) {
          const jobTableRef = sql.raw(`"${schemaIdent}".job`);
          jobBranches.push(sql`
            SELECT id::text, name, state::text, retry_count, retry_limit, created_on, started_on, completed_on, data, output
            FROM ${jobTableRef}
            WHERE (
              name = 'sms.send'
              AND COALESCE(singleton_key, data->>'messageId') = ${msg.id}
            ) OR (
              name = 'sms.reconcile-sent'
              AND COALESCE(singleton_key, data->>'outgoingMessageId') = ${msg.id}
            )
          `);
        }
        if (bossTables?.archive_tbl) {
          const archiveTableRef = sql.raw(`"${schemaIdent}".archive`);
          jobBranches.push(sql`
            SELECT id::text, name, state::text, retry_count, retry_limit, created_on, started_on, completed_on, data, output
            FROM ${archiveTableRef}
            WHERE (
              name = 'sms.send'
              AND COALESCE(singleton_key, data->>'messageId') = ${msg.id}
            ) OR (
              name = 'sms.reconcile-sent'
              AND COALESCE(singleton_key, data->>'outgoingMessageId') = ${msg.id}
            )
          `);
        }

        if (jobBranches.length === 0) return [];
        const jobRes = await db.execute(sql`
          SELECT * FROM (
            ${sql.join(jobBranches, sql` UNION ALL `)}
          ) qj
          ORDER BY created_on DESC
          LIMIT 10
        `);
        return (
          jobRes.rows as Array<{
            id: string;
            name: string;
            state: string;
            retry_count: number;
            retry_limit: number;
            created_on: Date | string | null;
            started_on: Date | string | null;
            completed_on: Date | string | null;
            data: unknown;
            output: unknown;
          }>
        ).map((j) => ({
          id: j.id,
          name: j.name,
          state: j.state,
          retryCount: Number(j.retry_count ?? 0),
          retryLimit: Number(j.retry_limit ?? 0),
          createdOn: j.created_on ? new Date(j.created_on).toISOString() : null,
          startedOn: j.started_on ? new Date(j.started_on).toISOString() : null,
          completedOn: j.completed_on ? new Date(j.completed_on).toISOString() : null,
          data: j.data,
          output: j.output,
        }));
      } catch {
        return [];
      }
    };

    const [events, txRows, relatedWebhookRows, queueJobs] = await Promise.all([
      db
        .select()
        .from(smsProcedureEvents)
        .where(
          and(
            eq(smsProcedureEvents.direction, 'outgoing'),
            msg.providerMessageId
              ? or(
                  eq(smsProcedureEvents.outgoingMessageId, msg.id),
                  eq(smsProcedureEvents.providerMessageId, msg.providerMessageId),
                )
              : eq(smsProcedureEvents.outgoingMessageId, msg.id),
          ),
        )
        .orderBy(asc(smsProcedureEvents.createdAt), asc(smsProcedureEvents.id)),
      db
        .select()
        .from(balanceTransactions)
        .where(eq(balanceTransactions.outgoingMessageId, msg.id))
        .orderBy(asc(balanceTransactions.createdAt), asc(balanceTransactions.id)),
      webhookMatchConditions.length > 0
        ? db
            .select()
            .from(providerWebhookLogs)
            .where(or(...webhookMatchConditions))
            .orderBy(desc(providerWebhookLogs.receivedAt))
            .limit(50)
        : Promise.resolve([]),
      fetchQueueJobs(),
    ]);

    let recipientOperator = msg.recipientOperator ?? null;
    let recipientGar = msg.recipientGar ?? null;
    if (msg.direction === 'ru' && !recipientOperator) {
      const carrier = await lookupPhoneCarrier(db, msg.recipientNumber, {
        provider: options.pstnProvider,
      });
      if (carrier.found && carrier.operator) {
        recipientOperator = carrier.operator;
        recipientGar = carrier.garTerritory;
        await backfillOutgoingCarriers(db, [
          { id: msg.id, operator: carrier.operator, gar: carrier.garTerritory },
        ]);
      }
    }

    return {
      kind: 'outgoing',
      id: msg.id,
      clientId: msg.clientId,
      clientCompanyName: row.clientCompanyName,
      clientContactName: row.clientContactName,
      campaignId: msg.campaignId,
      campaignName: row.campaignName ?? null,
      senderNumber: msg.senderNumber,
      senderOperator: null,
      senderGar: null,
      recipientNumber: msg.recipientNumber,
      recipientOperator,
      recipientGar,
      text: msg.text,
      direction: msg.direction,
      estimatedPdu: msg.estimatedPdu,
      actualPdu: msg.actualPdu,
      pdu: msg.actualPdu ?? msg.estimatedPdu,
      pricePerPduKopeks: msg.pricePerPduKopeks,
      heldKopeks: Number(msg.heldKopeks),
      chargedKopeks: Number(msg.chargedKopeks),
      status: msg.status,
      billingStatus: msg.billingStatus,
      providerMessageId: msg.providerMessageId,
      providerSent: msg.providerSent,
      providerDelivered: msg.providerDelivered,
      clientErrorMessage: msg.clientErrorMessage,
      providerErrorRaw: msg.providerErrorRaw,
      createdAt: msg.createdAt.toISOString(),
      sentAt: msg.sentAt?.toISOString() ?? null,
      deliveredAt: msg.deliveredAt?.toISOString() ?? null,
      expiresAt: msg.expiresAt.toISOString(),
      updatedAt: msg.updatedAt.toISOString(),
      receivedAt: null,
      procedureEvents: events.map((e) => ({
        id: e.id,
        eventType: e.eventType,
        source: e.source,
        statusSummary: e.statusSummary,
        rawPayload: e.rawPayload,
        rawText: e.rawText,
        extraFields: e.extraFields ?? null,
        createdAt: e.createdAt.toISOString(),
      })),
      relatedWebhooks: relatedWebhookRows.map((w) => ({
        id: w.id,
        hookType: w.hookType,
        method: w.method,
        headers: (w.headers ?? {}) as Record<string, unknown>,
        payload: w.parsedPayload ?? w.rawBody,
        parsedOk: w.processed,
        processingError: w.processNote,
        createdAt: w.receivedAt.toISOString(),
      })),
      ledgerTransactions: txRows.map((t) => ({
        id: t.id,
        outgoingMessageId: t.outgoingMessageId,
        txType: t.txType,
        amountKopeks: Number(t.amountKopeks),
        balanceAfterKopeks: Number(t.balanceAfterKopeks),
        heldAfterKopeks: Number(t.heldAfterKopeks),
        comment: t.comment || null,
        createdAt: t.createdAt.toISOString(),
      })),
      queueJobs,
    };
  }

  // Incoming SMS detail
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0 || numId > MAX_INT4) {
    throw badRequest('Некорректный ID входящего сообщения');
  }

  const rows = await db
    .select({
      msg: incomingMessages,
      clientCompanyName: clients.companyName,
      clientContactName: clients.contactName,
    })
    .from(incomingMessages)
    .innerJoin(clients, eq(incomingMessages.clientId, clients.id))
    .where(eq(incomingMessages.id, numId))
    .limit(1);

  const row = rows[0];
  if (!row) {
    throw notFound('Входящее SMS не найдено');
  }
  const { msg } = row;

  const windowStart = new Date(msg.receivedAt.getTime() - 15 * 60 * 1000);
  const windowEnd = new Date(msg.receivedAt.getTime() + 15 * 60 * 1000);
  const recvTail = msg.receiverNumber.slice(-10);

  const webhookConditions: SQL[] = [
    sql`${providerWebhookLogs.providerMessageIds} @> ARRAY[${msg.providerMessageId}]::text[]`,
  ];
  if (recvTail.length >= 7 && msg.senderNumber.trim().length > 0) {
    webhookConditions.push(
      and(
        eq(providerWebhookLogs.hookType, 'inbound'),
        sql`COALESCE(cardinality(${providerWebhookLogs.providerMessageIds}), 0) = 0`,
        gte(providerWebhookLogs.receivedAt, windowStart),
        lte(providerWebhookLogs.receivedAt, windowEnd),
        or(
          ilike(providerWebhookLogs.rawBody, `%${msg.receiverNumber}%`),
          ilike(providerWebhookLogs.rawBody, `%${recvTail}%`),
        )!,
        ilike(providerWebhookLogs.rawBody, `%${msg.senderNumber}%`),
      )!,
    );
  }

  const [events, relatedWebhookRows, senderCarrier] = await Promise.all([
    db
      .select()
      .from(smsProcedureEvents)
      .where(
        and(
          eq(smsProcedureEvents.direction, 'incoming'),
          or(
            eq(smsProcedureEvents.incomingMessageId, msg.id),
            eq(smsProcedureEvents.providerMessageId, msg.providerMessageId),
          ),
        ),
      )
      .orderBy(asc(smsProcedureEvents.createdAt), asc(smsProcedureEvents.id)),
    db
      .select()
      .from(providerWebhookLogs)
      .where(or(...webhookConditions))
      .orderBy(desc(providerWebhookLogs.receivedAt))
      .limit(50),
    lookupPhoneCarrier(db, msg.senderNumber, {
      provider: options.pstnProvider,
    }),
  ]);

  return {
    kind: 'incoming',
    id: String(msg.id),
    clientId: msg.clientId,
    clientCompanyName: row.clientCompanyName,
    clientContactName: row.clientContactName,
    campaignId: null,
    campaignName: null,
    senderNumber: msg.senderNumber,
    senderOperator: senderCarrier.found ? senderCarrier.operator : null,
    senderGar: senderCarrier.found ? senderCarrier.garTerritory : null,
    recipientNumber: msg.receiverNumber,
    recipientOperator: null,
    recipientGar: null,
    text: msg.text,
    direction: null,
    estimatedPdu: null,
    actualPdu: msg.pdu,
    pdu: msg.pdu,
    pricePerPduKopeks: 0,
    heldKopeks: 0,
    chargedKopeks: 0,
    status: 'received',
    billingStatus: null,
    providerMessageId: msg.providerMessageId,
    providerSent: null,
    providerDelivered: true,
    clientErrorMessage: null,
    providerErrorRaw: null,
    createdAt: msg.createdAt.toISOString(),
    sentAt: null,
    deliveredAt: null,
    expiresAt: null,
    updatedAt: null,
    receivedAt: msg.receivedAt.toISOString(),
    procedureEvents: events.map((e) => ({
      id: e.id,
      eventType: e.eventType,
      source: e.source,
      statusSummary: e.statusSummary,
      rawPayload: e.rawPayload,
      rawText: e.rawText,
      extraFields: e.extraFields ?? null,
      createdAt: e.createdAt.toISOString(),
    })),
    relatedWebhooks: relatedWebhookRows.map((w) => ({
      id: w.id,
      hookType: w.hookType,
      method: w.method,
      headers: (w.headers ?? {}) as Record<string, unknown>,
      payload: w.parsedPayload ?? w.rawBody,
      parsedOk: w.processed,
      processingError: w.processNote,
      createdAt: w.receivedAt.toISOString(),
    })),
    ledgerTransactions: [],
    queueJobs: [],
  };
}
