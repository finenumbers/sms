import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Database } from '../db/client.js';
import { providerWebhookLogs } from '../db/schema.js';
import {
  DOCUMENTED_DLR_KEYS,
  DOCUMENTED_INBOUND_KEYS,
  extractUndocumentedFields,
  parseDlrWebhook,
  parseInboundWebhook,
} from '../integrations/runexis/webhook-parser.js';
import { timingSafeStringEqual } from '../lib/crypto.js';
import { forbidden } from '../lib/errors.js';
import { getRawSettings } from '../services/settings.service.js';
import { processDlrEvent, recordIncomingSms } from '../services/sms.service.js';

function sanitizeHeaders(headers: FastifyRequest['headers']): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'cookie' || k.toLowerCase() === 'authorization') continue;
    out[k] = v;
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

    const headers = sanitizeHeaders(request.headers);
    const events = parseDlrWebhook(parsedPayload);
    let processedCount = 0;
    let processNote: string | null = null;

    try {
      for (const evt of events) {
        const res = await processDlrEvent(db, {
          ...evt,
          source: 'webhook',
          rawPayload: {
            method: request.method.toUpperCase(),
            path: request.url,
            headers,
            body: parsedPayload,
            item: evt.rawItem ?? null,
          },
          rawText: rawBody,
          extraFields: extractUndocumentedFields(evt.rawItem, DOCUMENTED_DLR_KEYS),
        });
        if (res.matched) processedCount += 1;
      }
      if (events.length === 0) {
        processNote = 'No DLR events extracted from payload';
      }
    } catch (err) {
      processNote = err instanceof Error ? err.message : 'DLR processing error';
    }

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

    await db.insert(providerWebhookLogs).values({
      hookType: 'delivery',
      method: request.method.toUpperCase(),
      path: request.url,
      headers,
      rawBody,
      parsedPayload,
      providerMessageIds: Array.from(providerMsgIds),
      processed: events.length > 0 && processNote === null,
      processNote,
    });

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

    const headers = sanitizeHeaders(request.headers);
    const events = parseInboundWebhook(parsedPayload);
    let storedCount = 0;
    let processNote: string | null = null;

    try {
      for (const evt of events) {
        const res = await recordIncomingSms(db, {
          ...evt,
          source: 'webhook',
          rawPayload: {
            method: request.method.toUpperCase(),
            path: request.url,
            headers,
            body: parsedPayload,
            item: evt.rawItem ?? null,
          },
          rawText: rawBody,
          extraFields: extractUndocumentedFields(evt.rawItem, DOCUMENTED_INBOUND_KEYS),
        });
        if (res.stored) storedCount += 1;
      }
      if (events.length === 0) {
        processNote = 'No inbound SMS events extracted from payload';
      }
    } catch (err) {
      processNote = err instanceof Error ? err.message : 'Inbound processing error';
    }

    const providerMsgIds = new Set<string>();
    for (const evt of events) {
      if (evt.providerMessageId) providerMsgIds.add(evt.providerMessageId);
    }
    if (providerMsgIds.size === 0) {
      for (const fid of collectFallbackIdsFromPayload(parsedPayload, rawBody)) {
        providerMsgIds.add(fid);
      }
    }

    await db.insert(providerWebhookLogs).values({
      hookType: 'inbound',
      method: request.method.toUpperCase(),
      path: request.url,
      headers,
      rawBody,
      parsedPayload,
      providerMessageIds: Array.from(providerMsgIds),
      processed: events.length > 0 && processNote === null,
      processNote,
    });

    return { ok: true, received: events.length, stored: storedCount };
  };

  app.post('/api/hooks/delivery/:secret', handleDelivery);
  app.get('/api/hooks/delivery/:secret', handleDelivery);
  app.post('/api/hooks/inbound/:secret', handleInbound);
  app.get('/api/hooks/inbound/:secret', handleInbound);
}
