import { PassThrough } from 'node:stream';
import { formatPhoneDisplay } from '@finenumbers/shared';
import ExcelJS from 'exceljs';

export interface ExportOutgoingRow {
  createdAt: string;
  campaignName: string | null;
  senderNumber: string;
  recipientNumber: string;
  recipientOperator?: string | null;
  recipientGar?: string | null;
  text: string;
  pdu: number;
  status: string;
  billingStatus: string;
  heldKopeks: number;
  chargedKopeks: number;
  deliveredAt?: string | null;
  errorMessage: string | null;
}

export interface ExportCampaignReportSummary {
  campaignId: number;
  campaignName: string;
  sourceFilename: string;
  senderNumber: string;
  createdAt: string;
  completedAt: string | null;
  totalRecipients: number;
  deliveredCount: number;
  failedCount: number;
  expiredCount: number;
}

export interface ExportIncomingRow {
  receivedAt: string;
  senderNumber: string;
  senderOperator?: string | null;
  senderGar?: string | null;
  receiverNumber: string;
  text: string;
}

const STATUS_LABELS: Record<string, string> = {
  queued: 'В очереди',
  sending: 'Отправляется',
  sent: 'Отправлено',
  delivered: 'Доставлено',
  failed: 'Ошибка',
  expired: 'Истёк срок',
};

const BILLING_LABELS: Record<string, string> = {
  held: 'В резерве',
  captured: 'Списано',
  released: 'Возвращено',
};

function formatRubPlain(kopeks: number): string {
  return (kopeks / 100).toFixed(2).replace('.', ',');
}

const MOSCOW_DATE_FORMATTER = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function formatDateRu(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const parts = MOSCOW_DATE_FORMATTER.formatToParts(d);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('day')}.${get('month')}.${get('year')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

const FORMULA_INJECTION_REGEX = /^(?:[\t\r]|[ \t\r\n]*[=+\-@])/;

/**
 * Neutralizes spreadsheet formula injection (Excel / Calc / Sheets) for both CSV and XLSX text cells.
 */
export function sanitizeSpreadsheetCell(value: string): string {
  if (!value) return value;
  return FORMULA_INJECTION_REGEX.test(value) ? `'${value}` : value;
}

export async function writeStreamingWorkbook(
  build: (wb: ExcelJS.stream.xlsx.WorkbookWriter) => void | Promise<void>,
): Promise<Buffer> {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    stream.on('data', (chunk: Buffer | Uint8Array) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });

  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream,
    useStyles: true,
    useSharedStrings: false,
  });
  wb.creator = 'Finenumbers SMS';

  try {
    await build(wb);
    await wb.commit();
  } catch (err) {
    // Prevent ERR_UNHANDLED_REJECTION when stream.destroy(err) rejects `done`
    done.catch(() => {});
    stream.destroy(err instanceof Error ? err : new Error(String(err)));
    throw err;
  }

  return done;
}

export async function generateCampaignTemplateXlsx(): Promise<Buffer> {
  return writeStreamingWorkbook((wb) => {
    const ws = wb.addWorksheet('Рассылка');
    ws.columns = [
      { header: 'phone', key: 'phone', width: 18 },
      { header: 'name', key: 'name', width: 22 },
      { header: 'order_id', key: 'order_id', width: 16 },
      { header: 'code', key: 'code', width: 12 },
    ];
    ws.getRow(1).font = { bold: true };
    ws.getRow(1).commit();

    const sampleRows = [
      { phone: '79991112233', name: 'Алексей', order_id: 'FN-1042', code: '4821' },
      { phone: '+7 (999) 222-33-44', name: 'Мария', order_id: 'FN-1043', code: '7390' },
      { phone: '89993334455', name: 'Дмитрий', order_id: 'FN-1044', code: '1594' },
    ];
    for (const r of sampleRows) {
      ws.addRow(r).commit();
    }
    ws.commit();
  });
}

export interface ExportDetailsOptions {
  truncated?: boolean;
  totalRows?: number;
  exportLimit?: number;
}

function buildTruncationWarning(options?: ExportDetailsOptions): string | null {
  if (!options?.truncated) return null;
  const limit = options.exportLimit ?? 10000;
  const total = options.totalRows ?? limit;
  return `Внимание: выгрузка ограничена первыми ${limit.toLocaleString('ru-RU')} записями из ${total.toLocaleString('ru-RU')}. Сузьте период дат или фильтры для полного отчёта.`;
}

function addTruncationWarningSheet(
  wb: ExcelJS.stream.xlsx.WorkbookWriter,
  options?: ExportDetailsOptions,
): void {
  const warning = buildTruncationWarning(options);
  if (!warning) return;
  const noteSheet = wb.addWorksheet('Примечание');
  noteSheet.columns = [{ header: 'Предупреждение об ограничении выгрузки', key: 'note', width: 96 }];
  noteSheet.getRow(1).font = { bold: true };
  noteSheet.getRow(1).commit();
  noteSheet.addRow({ note: warning }).commit();
  noteSheet.commit();
}

export async function exportOutgoingDetailsXlsx(
  rows: ExportOutgoingRow[],
  options?: ExportDetailsOptions,
): Promise<Buffer> {
  return writeStreamingWorkbook((wb) => {
    const ws = wb.addWorksheet('Детализация SMS');
    ws.columns = [
      { header: 'Дата и время', key: 'createdAt', width: 20 },
      { header: 'Тип / Рассылка', key: 'campaign', width: 26 },
      { header: 'Отправитель', key: 'sender', width: 20 },
      { header: 'Получатель', key: 'recipient', width: 20 },
      { header: 'Оператор связи', key: 'recipientOperator', width: 28 },
      { header: 'Территория ГАР', key: 'recipientGar', width: 28 },
      { header: 'Текст', key: 'text', width: 48 },
      { header: 'PDU', key: 'pdu', width: 8 },
      { header: 'Статус доставки', key: 'status', width: 18 },
      { header: 'Финансовый статус', key: 'billingStatus', width: 18 },
      { header: 'Сумма (₽)', key: 'amountRub', width: 14 },
      { header: 'Примечание', key: 'error', width: 32 },
    ];

    ws.getRow(1).font = { bold: true };
    ws.getRow(1).commit();

    for (const r of rows) {
      const amountKopeks =
        r.billingStatus === 'captured'
          ? r.chargedKopeks
          : r.billingStatus === 'held'
            ? r.heldKopeks
            : 0;
      ws.addRow({
        createdAt: formatDateRu(r.createdAt),
        campaign: sanitizeSpreadsheetCell(r.campaignName ?? 'Одиночное SMS'),
        sender: sanitizeSpreadsheetCell(formatPhoneDisplay(r.senderNumber)),
        recipient: sanitizeSpreadsheetCell(formatPhoneDisplay(r.recipientNumber)),
        recipientOperator: sanitizeSpreadsheetCell(r.recipientOperator ?? ''),
        recipientGar: sanitizeSpreadsheetCell(r.recipientGar ?? ''),
        text: sanitizeSpreadsheetCell(r.text),
        pdu: r.pdu,
        status: STATUS_LABELS[r.status] ?? r.status,
        billingStatus: BILLING_LABELS[r.billingStatus] ?? r.billingStatus,
        amountRub: Number((amountKopeks / 100).toFixed(2)),
        error: sanitizeSpreadsheetCell(r.errorMessage ?? ''),
      }).commit();
    }

    ws.commit();
    addTruncationWarningSheet(wb, options);
  });
}

export async function exportCampaignReportXlsx(
  summary: ExportCampaignReportSummary,
  rows: Iterable<ExportOutgoingRow> | AsyncIterable<ExportOutgoingRow>,
): Promise<Buffer> {
  return writeStreamingWorkbook(async (wb) => {
    const ws = wb.addWorksheet('Результаты рассылки');
    ws.columns = [
      { header: 'Время отправки', key: 'createdAt', width: 20 },
      { header: 'Отправитель', key: 'sender', width: 20 },
      { header: 'Получатель', key: 'recipient', width: 20 },
      { header: 'Оператор связи', key: 'recipientOperator', width: 28 },
      { header: 'Территория ГАР', key: 'recipientGar', width: 28 },
      { header: 'Текст', key: 'text', width: 48 },
      { header: 'PDU', key: 'pdu', width: 8 },
      { header: 'Статус доставки', key: 'status', width: 18 },
      { header: 'Финансовый статус', key: 'billingStatus', width: 18 },
      { header: 'Сумма (₽)', key: 'amountRub', width: 14 },
      { header: 'Время доставки', key: 'deliveredAt', width: 20 },
      { header: 'Примечание', key: 'error', width: 32 },
    ];

    ws.getRow(1).font = { bold: true };
    ws.getRow(1).commit();

    let totalPdu = 0;
    let totalChargedKopeks = 0;

    for await (const r of rows) {
      totalPdu += r.pdu;
      const chargedKopeks = r.billingStatus === 'captured' ? r.chargedKopeks : 0;
      totalChargedKopeks += chargedKopeks;
      ws.addRow({
        createdAt: formatDateRu(r.createdAt),
        sender: sanitizeSpreadsheetCell(formatPhoneDisplay(r.senderNumber)),
        recipient: sanitizeSpreadsheetCell(formatPhoneDisplay(r.recipientNumber)),
        recipientOperator: sanitizeSpreadsheetCell(r.recipientOperator ?? ''),
        recipientGar: sanitizeSpreadsheetCell(r.recipientGar ?? ''),
        text: sanitizeSpreadsheetCell(r.text),
        pdu: r.pdu,
        status: STATUS_LABELS[r.status] ?? r.status,
        billingStatus: BILLING_LABELS[r.billingStatus] ?? r.billingStatus,
        amountRub: Number((chargedKopeks / 100).toFixed(2)),
        deliveredAt: r.deliveredAt ? formatDateRu(r.deliveredAt) : '',
        error: sanitizeSpreadsheetCell(r.errorMessage ?? ''),
      }).commit();
    }
    ws.commit();

    const summarySheet = wb.addWorksheet('Сводка');
    summarySheet.columns = [
      { header: 'Показатель', key: 'label', width: 26 },
      { header: 'Значение', key: 'value', width: 40 },
    ];
    summarySheet.getRow(1).font = { bold: true };
    summarySheet.getRow(1).commit();

    const summaryRows: Array<{ label: string; value: string | number }> = [
      { label: 'ID рассылки', value: summary.campaignId },
      { label: 'Название рассылки', value: sanitizeSpreadsheetCell(summary.campaignName) },
      { label: 'Исходный файл', value: sanitizeSpreadsheetCell(summary.sourceFilename) },
      { label: 'Отправитель', value: sanitizeSpreadsheetCell(formatPhoneDisplay(summary.senderNumber)) },
      { label: 'Дата запуска', value: formatDateRu(summary.createdAt) },
      {
        label: 'Дата завершения',
        value: summary.completedAt ? formatDateRu(summary.completedAt) : '',
      },
      { label: 'Получатели', value: summary.totalRecipients },
      { label: 'Доставлено', value: summary.deliveredCount },
      { label: 'Ошибка', value: summary.failedCount },
      { label: 'Истёк срок', value: summary.expiredCount },
      { label: 'Всего PDU', value: totalPdu },
      { label: 'Списано (₽)', value: Number((totalChargedKopeks / 100).toFixed(2)) },
    ];
    for (const sr of summaryRows) {
      summarySheet.addRow(sr).commit();
    }
    summarySheet.commit();
  });
}

export function escapeCsvField(value: string): string {
  const sanitized = sanitizeSpreadsheetCell(value);
  const needsQuotes = /[;"\r\n]/.test(sanitized);
  const escaped = sanitized.replace(/"/g, '""');
  return needsQuotes ? `"${escaped}"` : escaped;
}

export function exportOutgoingDetailsCsv(
  rows: ExportOutgoingRow[],
  options?: ExportDetailsOptions,
): string {
  const header = [
    'Дата и время',
    'Тип / Рассылка',
    'Отправитель',
    'Получатель',
    'Оператор связи',
    'Территория ГАР',
    'Текст',
    'PDU',
    'Статус доставки',
    'Финансовый статус',
    'Сумма (₽)',
    'Примечание',
  ];

  const lines = [header.map(escapeCsvField).join(';')];

  for (const r of rows) {
    const amountKopeks =
      r.billingStatus === 'captured'
        ? r.chargedKopeks
        : r.billingStatus === 'held'
          ? r.heldKopeks
          : 0;

    lines.push(
      [
        formatDateRu(r.createdAt),
        r.campaignName ?? 'Одиночное SMS',
        formatPhoneDisplay(r.senderNumber),
        formatPhoneDisplay(r.recipientNumber),
        r.recipientOperator ?? '',
        r.recipientGar ?? '',
        r.text,
        String(r.pdu),
        STATUS_LABELS[r.status] ?? r.status,
        BILLING_LABELS[r.billingStatus] ?? r.billingStatus,
        formatRubPlain(amountKopeks),
        r.errorMessage ?? '',
      ]
        .map(escapeCsvField)
        .join(';'),
    );
  }

  const warning = buildTruncationWarning(options);
  if (warning) {
    lines.push(
      ['', '', '', '', '', '', '', '', '', '', '', warning].map(escapeCsvField).join(';'),
    );
  }

  return '\uFEFF' + lines.join('\r\n');
}

export async function exportIncomingDetailsXlsx(
  rows: ExportIncomingRow[],
  options?: ExportDetailsOptions,
): Promise<Buffer> {
  return writeStreamingWorkbook((wb) => {
    const ws = wb.addWorksheet('Входящие SMS');
    ws.columns = [
      { header: 'Дата и время', key: 'receivedAt', width: 20 },
      { header: 'Отправитель', key: 'sender', width: 20 },
      { header: 'Оператор связи', key: 'senderOperator', width: 28 },
      { header: 'Территория ГАР', key: 'senderGar', width: 28 },
      { header: 'Получатель', key: 'receiver', width: 20 },
      { header: 'Текст сообщения', key: 'text', width: 48 },
    ];

    ws.getRow(1).font = { bold: true };
    ws.getRow(1).commit();

    for (const r of rows) {
      ws.addRow({
        receivedAt: formatDateRu(r.receivedAt),
        sender: sanitizeSpreadsheetCell(formatPhoneDisplay(r.senderNumber)),
        senderOperator: sanitizeSpreadsheetCell(r.senderOperator ?? ''),
        senderGar: sanitizeSpreadsheetCell(r.senderGar ?? ''),
        receiver: sanitizeSpreadsheetCell(formatPhoneDisplay(r.receiverNumber)),
        text: sanitizeSpreadsheetCell(r.text),
      }).commit();
    }

    ws.commit();
    addTruncationWarningSheet(wb, options);
  });
}

export function exportIncomingDetailsCsv(
  rows: ExportIncomingRow[],
  options?: ExportDetailsOptions,
): string {
  const header = [
    'Дата и время',
    'Отправитель',
    'Оператор связи',
    'Территория ГАР',
    'Получатель',
    'Текст сообщения',
  ];

  const lines = [header.map(escapeCsvField).join(';')];

  for (const r of rows) {
    lines.push(
      [
        formatDateRu(r.receivedAt),
        formatPhoneDisplay(r.senderNumber),
        r.senderOperator ?? '',
        r.senderGar ?? '',
        formatPhoneDisplay(r.receiverNumber),
        r.text,
      ]
        .map(escapeCsvField)
        .join(';'),
    );
  }

  const warning = buildTruncationWarning(options);
  if (warning) {
    lines.push(['', '', '', '', '', warning].map(escapeCsvField).join(';'));
  }

  return '\uFEFF' + lines.join('\r\n');
}
