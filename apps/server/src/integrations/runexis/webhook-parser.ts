import crypto from 'node:crypto';
import { analyzeSmsText } from '@finenumbers/shared';

export interface ParsedDlrEvent {
  providerMessageId: string;
  /** Secondary/legacy Runexis ID (jmx_id) used as fallback if id and jmx_id ever diverge */
  fallbackProviderMessageId?: string;
  delivered: boolean | null;
  sent: boolean | null;
  messageStatus?: string;
  statusRaw?: string;
  errorRaw?: string;
  pdu?: number;
  deliveredAt?: Date;
  submittedAt?: Date;
  rawItem?: Record<string, unknown>;
}

export interface ParsedInboundEvent {
  providerMessageId: string;
  senderNumber: string;
  receiverNumber: string;
  text: string;
  pdu: number;
  receivedAt: Date;
  rawItem?: Record<string, unknown>;
}

export const DOCUMENTED_SEND_KEYS = new Set(['id', 'pdu']);
export const DOCUMENTED_STAT_KEYS = new Set([
  'sms_id',
  'date',
  'sender_number',
  'receiver_number',
  'message',
  'incoming',
  'pdu',
  'sent',
  'delivered',
]);
export const DOCUMENTED_DLR_KEYS = new Set([
  'id',
  'jmx_id',
  'sms_id',
  'smsId',
  'message_id',
  'messageId',
  'message_status',
  'delivered',
  'is_delivered',
  'sent',
  'is_sent',
  'donedate',
  'subdate',
  'sub',
  'dlvrd',
  'err',
  'id_smsc',
  'level',
  'status',
  'state',
  'dlr_status',
  'delivery_status',
  'error',
  'error_message',
  'reason',
  'description',
  'substatus',
  'pdu',
]);
export const DOCUMENTED_INBOUND_KEYS = new Set([
  'smsc_id',
  'sms_id',
  'smsId',
  'message_id',
  'messageId',
  'id',
  'src_number',
  'sender_number',
  'senderNumber',
  'from_number',
  'fromNumber',
  'from',
  'sender',
  'number_a',
  'dst_number',
  'receiver_number',
  'receiverNumber',
  'to_number',
  'toNumber',
  'to',
  'receiver',
  'number_b',
  'content',
  'message',
  'text',
  'body',
  'sms_text',
  'date',
  'received_at',
  'receivedAt',
  'timestamp',
  'created_at',
  'pdu',
]);

export function extractUndocumentedFields(
  obj: unknown,
  documentedKeys: Set<string>,
): Record<string, unknown> | null {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (!documentedKeys.has(k)) {
      extra[k] = v;
    }
  }
  return Object.keys(extra).length > 0 ? extra : null;
}

function asRecord(input: unknown): Record<string, unknown> | null {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return null;
}

function extractItems(body: unknown): Record<string, unknown>[] {
  if (Array.isArray(body)) {
    return body.map(asRecord).filter((x): x is Record<string, unknown> => x !== null);
  }
  const obj = asRecord(body);
  if (!obj) return [];
  if (Array.isArray(obj.data)) {
    return obj.data.map(asRecord).filter((x): x is Record<string, unknown> => x !== null);
  }
  if (obj.data && typeof obj.data === 'object') {
    return [obj.data as Record<string, unknown>];
  }
  if (Array.isArray(obj.payload)) {
    return obj.payload.map(asRecord).filter((x): x is Record<string, unknown> => x !== null);
  }
  if (obj.payload && typeof obj.payload === 'object') {
    return [obj.payload as Record<string, unknown>];
  }
  return [obj];
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return null;
}

function pickBool(obj: Record<string, unknown>, keys: string[]): boolean | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return val !== 0;
    if (typeof val === 'string') {
      const lower = val.trim().toLowerCase();
      if (['true', '1', 'yes', 'delivered', 'delivrd'].includes(lower)) return true;
      if (['false', '0', 'no', 'failed', 'undeliv', 'rejected', 'expired'].includes(lower)) {
        return false;
      }
    }
  }
  return null;
}

export function parseProviderDate(raw: string | null): Date | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  // Handle numeric Unix timestamps (10-digit seconds or 13-digit milliseconds)
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      const ms = trimmed.length <= 10 ? num * 1000 : num;
      const unixDate = new Date(ms);
      if (!Number.isNaN(unixDate.getTime())) {
        return unixDate;
      }
    }
  }

  // ISO with timezone (e.g. 2026-08-14T18:01:41+03:00 or ...Z) parses directly;
  // bare "YYYY-MM-DD HH:mm:ss" from Runexis statistic is UTC.
  const hasExplicitTz = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed);
  const normalized = hasExplicitTz
    ? trimmed
    : trimmed.includes('T')
      ? `${trimmed}Z`
      : `${trimmed.replace(' ', 'T')}Z`;
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export function parseDlrWebhook(body: unknown): ParsedDlrEvent[] {
  const items = extractItems(body);
  const events: ParsedDlrEvent[] = [];

  for (const item of items) {
    // Per Runexis support: match primarily on `id` (or sms_id/message_id); keep `jmx_id` as fallback
    const providerMessageId = pickString(item, [
      'id',
      'sms_id',
      'smsId',
      'message_id',
      'messageId',
      'jmx_id',
    ]);
    if (!providerMessageId) continue;

    const jmxId = pickString(item, ['jmx_id']);
    const fallbackProviderMessageId =
      jmxId && jmxId !== providerMessageId ? jmxId : undefined;

    // Priority 1: explicit `delivered` boolean (recommended by Runexis for forward-compatibility)
    let delivered = pickBool(item, ['delivered', 'is_delivered']);
    let sent = pickBool(item, ['sent', 'is_sent']);
    if (delivered === true && sent === null) {
      sent = true;
    }

    // Priority 2: Runexis final DLR `message_status`
    // Per Runexis support: 0, 2 => delivered; any other value (1, 3, ...) => failed delivery.
    const messageStatus = pickString(item, ['message_status']) ?? undefined;
    if (delivered === null && messageStatus !== undefined) {
      if (messageStatus === '0' || messageStatus === '2') {
        delivered = true;
        if (sent === null) sent = true;
      } else {
        delivered = false;
        if (sent === null) sent = true;
      }
    }

    // Priority 3: generic textual status fallback
    const statusRaw =
      pickString(item, ['status', 'state', 'dlr_status', 'delivery_status']) ?? undefined;

    if (delivered === null && statusRaw) {
      const s = statusRaw.toLowerCase();
      if (['delivered', 'delivrd', 'ok', 'success'].includes(s)) {
        delivered = true;
        if (sent === null) sent = true;
      } else if (
        ['failed', 'undeliv', 'undelivered', 'rejected', 'error', 'expired', 'deleted'].includes(s)
      ) {
        delivered = false;
        if (sent === null) sent = false;
      } else if (['sent', 'accepted', 'enroute', 'buffered'].includes(s)) {
        sent = true;
      }
    }

    const rawErrField = pickString(item, ['err']);
    // SMPP DLR uses err="000" (or "0") to denote no error
    const normalizedErrField =
      rawErrField && !/^0+$/.test(rawErrField) ? rawErrField : undefined;
    const explicitError =
      normalizedErrField ??
      pickString(item, ['substatus', 'error', 'error_message', 'reason', 'description']) ??
      undefined;
    const errorRaw =
      explicitError ??
      (delivered === false && messageStatus !== undefined
        ? `DLR failed (message_status=${messageStatus})`
        : undefined);

    // IMPORTANT: Never read Runexis legacy `sub` or `dlvrd` into `pdu` (support confirmed they are
    // currently unfilled / carry legacy values like sub=23). Only accept explicit `pdu` if sent.
    const pduVal = Number(item.pdu);
    const doneDate = parseProviderDate(pickString(item, ['donedate', 'done_date', 'delivered_at']));
    const subDate = parseProviderDate(pickString(item, ['subdate', 'sub_date']));

    events.push({
      providerMessageId,
      fallbackProviderMessageId,
      delivered,
      sent,
      messageStatus,
      statusRaw: statusRaw ?? (messageStatus !== undefined ? `message_status=${messageStatus}` : undefined),
      errorRaw,
      pdu: Number.isFinite(pduVal) && pduVal >= 1 ? Math.floor(pduVal) : undefined,
      deliveredAt: delivered === true ? doneDate : undefined,
      submittedAt: subDate,
      rawItem: item,
    });
  }

  return events;
}

export function parseInboundWebhook(body: unknown): ParsedInboundEvent[] {
  const items = extractItems(body);
  const events: ParsedInboundEvent[] = [];

  for (const item of items) {
    const senderNumber = pickString(item, [
      'src_number',
      'sender_number',
      'senderNumber',
      'from_number',
      'fromNumber',
      'from',
      'sender',
      'number_a',
    ]);
    const receiverNumber = pickString(item, [
      'dst_number',
      'receiver_number',
      'receiverNumber',
      'to_number',
      'toNumber',
      'to',
      'receiver',
      'number_b',
    ]);
    const text = pickString(item, ['content', 'message', 'text', 'body', 'sms_text']) ?? '';

    if (!senderNumber || !receiverNumber) continue;

    const rawId = pickString(item, ['smsc_id', 'sms_id', 'smsId', 'message_id', 'messageId', 'id']);
    const dateRaw = pickString(item, ['date', 'received_at', 'receivedAt', 'timestamp', 'created_at']);
    const receivedAt = parseProviderDate(dateRaw) ?? new Date();

    const providerMessageId =
      rawId ??
      `inbound-${crypto
        .createHash('sha256')
        .update(`${senderNumber}:${receiverNumber}:${text}:${receivedAt.toISOString()}`)
        .digest('hex')
        .slice(0, 32)}`;

    const pduVal = Number(item.pdu);
    const pdu =
      Number.isFinite(pduVal) && pduVal >= 1
        ? Math.floor(pduVal)
        : Math.max(1, analyzeSmsText(text).pduCount);

    const cleanSender =
      senderNumber.replace(/[^\d+a-zA-Zа-яА-ЯёЁ._ -]/g, '').trim().slice(0, 32) ||
      senderNumber.trim().slice(0, 32);

    events.push({
      providerMessageId,
      senderNumber: cleanSender,
      receiverNumber: receiverNumber.replace(/\D/g, ''),
      text,
      pdu,
      receivedAt,
      rawItem: item,
    });
  }

  return events;
}
