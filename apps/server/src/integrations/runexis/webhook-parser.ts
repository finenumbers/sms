import crypto from 'node:crypto';

export interface ParsedDlrEvent {
  providerMessageId: string;
  delivered: boolean | null;
  sent: boolean | null;
  statusRaw?: string;
  errorRaw?: string;
  pdu?: number;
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
  'sms_id',
  'smsId',
  'message_id',
  'messageId',
  'id',
  'delivered',
  'is_delivered',
  'sent',
  'is_sent',
  'status',
  'state',
  'dlr_status',
  'delivery_status',
  'error',
  'error_message',
  'reason',
  'description',
  'pdu',
]);
export const DOCUMENTED_INBOUND_KEYS = new Set([
  'sms_id',
  'smsId',
  'message_id',
  'messageId',
  'id',
  'sender_number',
  'senderNumber',
  'from_number',
  'fromNumber',
  'from',
  'sender',
  'number_a',
  'receiver_number',
  'receiverNumber',
  'to_number',
  'toNumber',
  'to',
  'receiver',
  'number_b',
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

export function parseDlrWebhook(body: unknown): ParsedDlrEvent[] {
  const items = extractItems(body);
  const events: ParsedDlrEvent[] = [];

  for (const item of items) {
    const providerMessageId = pickString(item, ['sms_id', 'smsId', 'message_id', 'messageId', 'id']);
    if (!providerMessageId) continue;

    let delivered = pickBool(item, ['delivered', 'is_delivered']);
    let sent = pickBool(item, ['sent', 'is_sent']);
    const statusRaw = pickString(item, ['status', 'state', 'dlr_status', 'delivery_status']) ?? undefined;

    if (delivered === null && statusRaw) {
      const s = statusRaw.toLowerCase();
      if (['delivered', 'delivrd', 'ok', 'success'].includes(s)) {
        delivered = true;
        if (sent === null) sent = true;
      } else if (['failed', 'undeliv', 'undelivered', 'rejected', 'error', 'expired', 'deleted'].includes(s)) {
        delivered = false;
        if (sent === null) sent = false;
      } else if (['sent', 'accepted', 'enroute', 'buffered'].includes(s)) {
        sent = true;
      }
    }

    const errorRaw = pickString(item, ['error', 'error_message', 'reason', 'description']) ?? undefined;
    const pduVal = Number(item.pdu);

    events.push({
      providerMessageId,
      delivered,
      sent,
      statusRaw,
      errorRaw,
      pdu: Number.isFinite(pduVal) && pduVal >= 1 ? Math.floor(pduVal) : undefined,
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
      'sender_number',
      'senderNumber',
      'from_number',
      'fromNumber',
      'from',
      'sender',
      'number_a',
    ]);
    const receiverNumber = pickString(item, [
      'receiver_number',
      'receiverNumber',
      'to_number',
      'toNumber',
      'to',
      'receiver',
      'number_b',
    ]);
    const text = pickString(item, ['message', 'text', 'body', 'sms_text']) ?? '';

    if (!senderNumber || !receiverNumber) continue;

    const rawId = pickString(item, ['sms_id', 'smsId', 'message_id', 'messageId', 'id']);
    const dateRaw = pickString(item, ['date', 'received_at', 'receivedAt', 'timestamp', 'created_at']);
    const parsedDate = dateRaw ? new Date(dateRaw.includes('T') ? dateRaw : dateRaw.replace(' ', 'T') + 'Z') : new Date();
    const receivedAt = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;

    const providerMessageId =
      rawId ??
      `inbound-${crypto
        .createHash('sha256')
        .update(`${senderNumber}:${receiverNumber}:${text}:${receivedAt.toISOString()}`)
        .digest('hex')
        .slice(0, 32)}`;

    const pduVal = Number(item.pdu);

    events.push({
      providerMessageId,
      senderNumber: senderNumber.replace(/[^\d+a-zA-Z]/g, ''),
      receiverNumber: receiverNumber.replace(/\D/g, ''),
      text,
      pdu: Number.isFinite(pduVal) && pduVal >= 1 ? Math.floor(pduVal) : 1,
      receivedAt,
      rawItem: item,
    });
  }

  return events;
}
