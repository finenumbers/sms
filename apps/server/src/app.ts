import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { getConfig } from './config.js';
import type { Database } from './db/client.js';
import type { PstnLookupProvider } from './integrations/pstn/pstn-client.js';
import { getProviderRegistry, type ProviderRegistry } from './integrations/runexis/factory.js';
import { RunexisApiError } from './integrations/runexis/live-client.js';
import { AppError } from './lib/errors.js';
import { isPrivateOrReservedIp } from './lib/ip.js';
import { redactWebhookPath } from './lib/redact.js';
import { registerAdminRoutes } from './routes/admin.routes.js';
import { registerAuthRoutes } from './routes/auth.routes.js';
import { registerClientRoutes } from './routes/client.routes.js';
import { registerHookRoutes } from './routes/hooks.routes.js';
import { startWorkerRuntime, type WorkerRuntime } from './workers/boss.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export interface BuildAppOptions {
  db: Database;
  pool: Pool;
  registry?: ProviderRegistry;
  pstnProvider?: PstnLookupProvider;
  enableWorkers?: boolean;
  autoStartWorkers?: boolean;
  databaseUrl?: string;
  logger?: boolean;
  webDistDir?: string;
}

export interface AppInstance {
  app: FastifyInstance;
  workers: WorkerRuntime;
  registry: ProviderRegistry;
  startWorkers: () => Promise<void>;
  close: () => Promise<void>;
}

export { redactWebhookPath };

export async function buildApp(options: BuildAppOptions): Promise<AppInstance> {
  const cfg = getConfig();
  const registry = options.registry ?? getProviderRegistry();
  const enableLogger = options.logger ?? cfg.NODE_ENV !== 'test';
  const trustProxy =
    typeof cfg.TRUST_PROXY === 'number'
      ? (address: string, hop: number) =>
          hop < (cfg.TRUST_PROXY as number) && isPrivateOrReservedIp(address)
      : cfg.TRUST_PROXY;

  const app = Fastify({
    logger: enableLogger
      ? {
          serializers: {
            req(request) {
              return {
                method: request.method,
                url: redactWebhookPath(request.url),
                hostname: request.hostname,
                remoteAddress: request.ip,
                remotePort: request.socket?.remotePort,
              };
            },
          },
        }
      : false,
    trustProxy,
  });

  await app.register(fastifyCookie);

  // Support application/x-www-form-urlencoded payloads (e.g. form-encoded provider webhooks)
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_request, body, done) => {
      try {
        const params = new URLSearchParams(typeof body === 'string' ? body : '');
        const parsed: Record<string, string | string[]> = {};
        for (const [key, value] of params.entries()) {
          const existing = parsed[key];
          if (existing === undefined) {
            parsed[key] = value;
          } else if (Array.isArray(existing)) {
            existing.push(value);
          } else {
            parsed[key] = [existing, value];
          }
        }
        done(null, parsed);
      } catch (err) {
        done(err as Error);
      }
    },
  );

  await app.register(fastifyMultipart, {
    limits: {
      fileSize: 25 * 1024 * 1024, // 25 MB
      files: 1,
    },
  });

  let activeWorkers: WorkerRuntime | null = null;
  let startingWorkers: Promise<WorkerRuntime> | null = null;

  const startWorkers = async (): Promise<void> => {
    if (activeWorkers) return;
    if (!startingWorkers) {
      startingWorkers = startWorkerRuntime({
        db: options.db,
        pool: options.pool,
        registry,
        pstnProvider: options.pstnProvider,
        enableWorkers: options.enableWorkers ?? cfg.ENABLE_WORKERS,
        databaseUrl: options.databaseUrl ?? cfg.DATABASE_URL,
        logger: {
          info: (msg) => app.log.info(msg),
          error: (err, msg) => app.log.error(err, msg),
        },
      });
    }
    try {
      activeWorkers = await startingWorkers;
    } finally {
      startingWorkers = null;
    }
  };

  const workers: WorkerRuntime = {
    get boss() {
      return activeWorkers?.boss ?? null;
    },
    enqueueSend: async (messageId: string) => {
      if (!activeWorkers) {
        throw new Error('Worker runtime is not started yet');
      }
      return activeWorkers.enqueueSend(messageId);
    },
    enqueueSendBatch: async (messageIds: string[]) => {
      if (!activeWorkers) {
        throw new Error('Worker runtime is not started yet');
      }
      return activeWorkers.enqueueSendBatch(messageIds);
    },
    enqueueReconcileSent: async (payload) => {
      if (!activeWorkers) {
        throw new Error('Worker runtime is not started yet');
      }
      return activeWorkers.enqueueReconcileSent(payload);
    },
    getQueueHealth: async () => {
      if (!activeWorkers) {
        return { queues: [] };
      }
      return activeWorkers.getQueueHealth();
    },
    stop: async () => {
      if (startingWorkers) {
        try {
          activeWorkers = await startingWorkers;
        } catch {
          // Ignore startup error during shutdown
        }
      }
      if (activeWorkers) {
        const w = activeWorkers;
        activeWorkers = null;
        await w.stop();
      }
    },
  };

  if (options.autoStartWorkers !== false) {
    await startWorkers();
  }

  // Baseline HTTP security headers + no-store cache protection on authenticated API endpoints
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'same-origin');
    if (
      (request.url.startsWith('/api/client') ||
        request.url.startsWith('/api/admin') ||
        request.url.startsWith('/api/auth')) &&
      !reply.getHeader('cache-control')
    ) {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });

  // Unified error handler (preserves white-label safety on client routes)
  app.setErrorHandler((err, request, reply) => {
    if (err instanceof AppError) {
      if (
        err.statusCode === 429 &&
        err.details &&
        typeof err.details === 'object' &&
        'retryAfterSec' in err.details
      ) {
        reply.header('Retry-After', String((err.details as { retryAfterSec: number }).retryAfterSec));
      }
      reply.code(err.statusCode).send({
        error: err.message,
        code: err.code,
        details: err.details,
      });
      return;
    }

    if (err instanceof RunexisApiError) {
      request.log.error(err, 'Upstream SMS provider API error');
      const isClientApi =
        request.url.startsWith('/api/client') || request.url.startsWith('/api/auth');
      reply.code(502).send({
        error: isClientApi
          ? 'Временная ошибка оператора связи. Повторите попытку позже.'
          : err.message,
        code: 'UPSTREAM_PROVIDER_ERROR',
      });
      return;
    }

    const pgCode =
      (typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : null) ??
      (typeof (err as { cause?: { code?: unknown } })?.cause?.code === 'string'
        ? (err as { cause: { code: string } }).cause.code
        : null);

    if (pgCode === '23505') {
      reply.code(409).send({
        error: 'Конфликт данных: такая запись уже существует',
        code: 'CONFLICT',
      });
      return;
    }

    if (pgCode === '22003') {
      reply.code(400).send({
        error: 'Числовой параметр выходит за допустимые пределы',
        code: 'INVALID_PARAMETER',
      });
      return;
    }

    const statusCode =
      typeof (err as { statusCode?: number }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;

    if (statusCode >= 500) {
      request.log.error(err);
    }

    const isClientApi = request.url.startsWith('/api/client') || request.url.startsWith('/api/auth');
    const safeMessage =
      statusCode >= 500
        ? 'Внутренняя ошибка сервера'
        : isClientApi
          ? 'Некорректный запрос'
          : (err instanceof Error ? err.message : 'Ошибка запроса');

    reply.code(statusCode).send({
      error: safeMessage,
      code: statusCode >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR',
    });
  });

  // Healthcheck
  app.get('/health', async () => {
    await options.pool.query('SELECT 1');
    return {
      ok: true,
      version: cfg.APP_VERSION,
      timestamp: new Date().toISOString(),
    };
  });

  // API Routes
  registerAuthRoutes(app, options.db);
  registerClientRoutes(app, options.db, workers, options.pstnProvider);
  registerAdminRoutes(app, options.db, registry, workers, options.pstnProvider);
  registerHookRoutes(app, options.db);

  // Static & MPA HTML routing from apps/web/dist (when built)
  const webDistDir =
    options.webDistDir ?? path.resolve(__dirname, '../../web/dist');

  if (fs.existsSync(webDistDir)) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
      index: false,
      wildcard: true,
    });

    const serveHtml = (file: string) => async (_req: unknown, reply: { sendFile: (f: string) => unknown }) => {
      return reply.sendFile(file);
    };

    app.get('/', serveHtml('index.html'));
    app.get('/login', serveHtml('login.html'));
    app.get('/login/', serveHtml('login.html'));
    app.get('/admin', serveHtml('admin.html'));
    app.get('/admin/', serveHtml('admin.html'));
    app.get('/admin/login', serveHtml('admin-login.html'));
    app.get('/admin/login/', serveHtml('admin-login.html'));
  }

  return {
    app,
    workers,
    registry,
    startWorkers,
    close: async () => {
      // Stop accepting new HTTP requests first so no request can commit a hold
      // and then fail to enqueue into a stopping pg-boss runtime.
      // Bound app.close() so lingering keep-alive sockets cannot starve worker shutdown before SIGKILL.
      const CLOSE_HTTP_TIMEOUT_MS = 10_000;
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          app.close(),
          new Promise<void>((resolve) => {
            closeTimer = setTimeout(() => {
              app.log.warn(
                `HTTP server close exceeded ${CLOSE_HTTP_TIMEOUT_MS}ms; proceeding to stop workers`,
              );
              resolve();
            }, CLOSE_HTTP_TIMEOUT_MS);
            closeTimer.unref?.();
          }),
        ]);
      } finally {
        if (closeTimer) clearTimeout(closeTimer);
      }
      await workers.stop();
      registry.dispose();
    },
  };
}
