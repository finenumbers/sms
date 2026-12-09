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

    await db.insert(providerWebhookLogs).values({
      hookType: 'delivery',
      method: request.method.toUpperCase(),
      path: request.url,
      headers,
      rawBody,
      parsedPayload,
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

    await db.insert(providerWebhookLogs).values({
      hookType: 'inbound',
      method: request.method.toUpperCase(),
      path: request.url,
      headers,
      rawBody,
      parsedPayload,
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
