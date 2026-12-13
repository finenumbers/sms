import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Database } from '../db/client.js';
import { redactWebhookPath } from '../lib/redact.js';
import { providerWebhookLogs } from '../db/schema.js';
import {
  DOCUMENTED_DLR_KEYS,
  DOCUMENTED_INBOUND_KEYS,
  extractUndocumentedFields,
  parseDlrWebhook,
  parseInboundWebhook,
} from '../integrations/runexis/webhook-parser.js';
import { timingSafeStringEqual } from '../lib/crypto.js';
import { AppError, forbidden } from '../lib/errors.js';
import { getRawSettings } from '../services/settings.service.js';
import { processDlrEvent, recordIncomingSms } from '../services/sms.service.js';

function sanitizeHeaders(headers: FastifyRequest['headers']): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === 'cookie' || lower === 'authorization' || lower === 'x-api-key') continue;
    if (typeof v === 'string') {
      out[k] = redactWebhookPath(v);
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) => (typeof item === 'string' ? redactWebhookPath(item) : item));
    } else {
      out[k] = v;
    }
  }
  return out;
}

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

function collectFallbackIdsFromPayload(payload: unknown, rawBody: string): string[] {
  const ids = new Set<string>();
  const visit = (node: unknown, depth: number) => {
    if (depth > 3 || node === null || node === undefined) return;
    if (Array.isArray(node)) {
      for (const item of node.slice(0, 100)) {
        visit(item, depth + 1);
      }
      return;
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      for (const key of ['id', 'sms_id', 'smsc_id', 'jmx_id', 'message_id', 'smsId', 'messageId']) {
        const val = obj[key];
        if ((typeof val === 'string' || typeof val === 'number') && String(val).trim().length > 0) {
          ids.add(String(val).trim());
        }
      }
      if ('data' in obj) visit(obj.data, depth + 1);
      if ('items' in obj) visit(obj.items, depth + 1);
      if ('messages' in obj) visit(obj.messages, depth + 1);
    }
  };
  visit(payload, 0);

  if (rawBody) {
    const matches = rawBody.match(UUID_REGEX);
    if (matches) {
      for (const m of matches.slice(0, 100)) {
        ids.add(m);
      }
    }
  }
  return Array.from(ids);
}

export function registerHookRoutes(app: FastifyInstance, db: Database): void {
  const handleDelivery = async (request: FastifyRequest) => {
    const params = request.params as { secret: string };
    const settings = await getRawSettings(db);
    if (!settings.webhookSecret || !timingSafeStringEqual(params.secret, settings.webhookSecret)) {
      throw forbidden('Invalid webhook secret');
    }

    const payload =
      request.method.toUpperCase() === 'GET' ? request.query : (request.body ?? request.query);
    const rawBody = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});

    let parsedPayload: unknown = payload;
    if (typeof payload === 'string') {
      try {
        parsedPayload = JSON.parse(payload);
      } catch {
        parsedPayload = { raw: payload };
      }
    }

    const redactedPath = redactWebhookPath(request.url);
    const headers = sanitizeHeaders(request.headers);
    const events = parseDlrWebhook(parsedPayload);
    let processedCount = 0;
    const eventErrors: string[] = [];

    for (let idx = 0; idx < events.length; idx += 1) {
      const evt = events[idx];
      try {
        const res = await processDlrEvent(db, {
          ...evt,
          source: 'webhook',
          rawPayload: {
            method: request.method.toUpperCase(),
            path: redactedPath,
            headers,
            item: evt.rawItem ?? null,
          },
          rawText: evt.rawItem ? JSON.stringify(evt.rawItem) : rawBody,
          extraFields: extractUndocumentedFields(evt.rawItem, DOCUMENTED_DLR_KEYS),
        });
        if (res.matched) processedCount += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'DLR processing error';
        eventErrors.push(`event[${idx}]: ${msg}`);
        request.log.error(err, 'Failed to process DLR webhook event');
      }
    }

    const processNote =
      eventErrors.length > 0
        ? eventErrors.join('; ').slice(0, 1000)
        : events.length === 0
          ? 'No DLR events extracted from payload'
          : null;

    const providerMsgIds = new Set<string>();
    for (const evt of events) {
      if (evt.providerMessageId) providerMsgIds.add(evt.providerMessageId);
      if (evt.fallbackProviderMessageId) providerMsgIds.add(evt.fallbackProviderMessageId);
    }
    if (providerMsgIds.size === 0) {
      for (const fid of collectFallbackIdsFromPayload(parsedPayload, rawBody)) {
        providerMsgIds.add(fid);
      }
    }

    try {
      await db.insert(providerWebhookLogs).values({
        hookType: 'delivery',
        method: request.method.toUpperCase(),
        path: redactedPath,
        headers,
        rawBody,
        parsedPayload,
        providerMessageIds: Array.from(providerMsgIds),
        processed: events.length > 0 && eventErrors.length === 0,
        processNote,
      });
    } catch (logErr) {
      request.log.error(logErr, 'Failed to persist delivery webhook log');
      if (eventErrors.length === 0) {
        throw new AppError(500, 'WEBHOOK_DB_ERROR', 'Failed to persist webhook log');
      }
    }

    if (eventErrors.length > 0) {
      throw new AppError(500, 'WEBHOOK_PROCESSING_ERROR', 'Failed to process one or more DLR events');
    }

    return { ok: true, received: events.length, processed: processedCount };
  };

  const handleInbound = async (request: FastifyRequest) => {
    const params = request.params as { secret: string };
    const settings = await getRawSettings(db);
    if (!settings.webhookSecret || !timingSafeStringEqual(params.secret, settings.webhookSecret)) {
      throw forbidden('Invalid webhook secret');
    }

    const payload =
      request.method.toUpperCase() === 'GET' ? request.query : (request.body ?? request.query);
    const rawBody = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});

    let parsedPayload: unknown = payload;
    if (typeof payload === 'string') {
      try {
        parsedPayload = JSON.parse(payload);
      } catch {
        parsedPayload = { raw: payload };
      }
    }

    const redactedPath = redactWebhookPath(request.url);
    const headers = sanitizeHeaders(request.headers);
    const events = parseInboundWebhook(parsedPayload);
    let storedCount = 0;
    const eventErrors: string[] = [];

    for (let idx = 0; idx < events.length; idx += 1) {
      const evt = events[idx];
      try {
        const res = await recordIncomingSms(db, {
          ...evt,
          source: 'webhook',
          rawPayload: {
            method: request.method.toUpperCase(),
            path: redactedPath,
            headers,
            item: evt.rawItem ?? null,
          },
          rawText: evt.rawItem ? JSON.stringify(evt.rawItem) : rawBody,
          extraFields: extractUndocumentedFields(evt.rawItem, DOCUMENTED_INBOUND_KEYS),
        });
        if (res.stored) storedCount += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Inbound processing error';
        eventErrors.push(`event[${idx}]: ${msg}`);
        request.log.error(err, 'Failed to process inbound webhook event');
      }
    }

    const processNote =
      eventErrors.length > 0
        ? eventErrors.join('; ').slice(0, 1000)
        : events.length === 0
          ? 'No inbound SMS events extracted from payload'
          : null;

    const providerMsgIds = new Set<string>();
    for (const evt of events) {
      if (evt.providerMessageId) providerMsgIds.add(evt.providerMessageId);
    }
    if (providerMsgIds.size === 0) {
      for (const fid of collectFallbackIdsFromPayload(parsedPayload, rawBody)) {
        providerMsgIds.add(fid);
      }
    }

    try {
      await db.insert(providerWebhookLogs).values({
        hookType: 'inbound',
        method: request.method.toUpperCase(),
        path: redactedPath,
        headers,
        rawBody,
        parsedPayload,
        providerMessageIds: Array.from(providerMsgIds),
        processed: events.length > 0 && eventErrors.length === 0,
        processNote,
      });
    } catch (logErr) {
      request.log.error(logErr, 'Failed to persist inbound webhook log');
      if (eventErrors.length === 0) {
        throw new AppError(500, 'WEBHOOK_DB_ERROR', 'Failed to persist webhook log');
      }
    }

    if (eventErrors.length > 0) {
      throw new AppError(
        500,
        'WEBHOOK_PROCESSING_ERROR',
        'Failed to process one or more inbound SMS events',
      );
    }

    return { ok: true, received: events.length, stored: storedCount };
  };

  app.post('/api/hooks/delivery/:secret', handleDelivery);
  app.get('/api/hooks/delivery/:secret', handleDelivery);
  app.post('/api/hooks/inbound/:secret', handleInbound);
  app.get('/api/hooks/inbound/:secret', handleInbound);
}
