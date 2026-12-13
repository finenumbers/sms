import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import {
  ADMIN_SESSION_COOKIE,
  assertCsrf,
  CLIENT_SESSION_COOKIE,
  clearSessionCookie,
  getAdminAuthContext,
  getClientAuthContext,
  logAdminAudit,
  loginAdmin,
  loginClient,
  logoutByRawToken,
  setSessionCookie,
} from '../services/auth.service.js';
import { badRequest, tooManyRequests, unauthorized } from '../lib/errors.js';
import { clearLoginPairLimit, consumeLoginAttempt } from '../lib/rate-limit.js';

const loginSchema = z.object({
  email: z.string().email('Введите корректный email').max(255),
  password: z
    .string()
    .min(1, 'Введите пароль')
    .max(128, 'Пароль слишком длинный (максимум 128 символов)'),
});

export function registerAuthRoutes(app: FastifyInstance, db: Database): void {
  // ---- Client Auth ----
  app.post('/api/auth/login', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректные данные входа');
    }

    const rateRes = consumeLoginAttempt('client', request.ip, parsed.data.email);
    if (!rateRes.allowed) {
      reply.header('Retry-After', String(rateRes.retryAfterSec));
      throw tooManyRequests(
        'Слишком много попыток входа. Попробуйте повторить позже.',
        rateRes.retryAfterSec,
      );
    }

    const { rawToken, context } = await loginClient(db, parsed.data.email, parsed.data.password);
    clearLoginPairLimit('client', request.ip, parsed.data.email);
    setSessionCookie(reply, CLIENT_SESSION_COOKIE, rawToken);

    return {
      user: context.user,
      client: context.client,
      numbers: context.numbers,
      csrfToken: context.csrfToken,
      appVersion: context.appVersion,
      maxSmsPdu: context.maxSmsPdu,
    };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const rawToken = request.cookies[CLIENT_SESSION_COOKIE];
    const adminRawToken = request.cookies[ADMIN_SESSION_COOKIE];
    if (rawToken) {
      const ctx = await getClientAuthContext(db, rawToken, adminRawToken, {
        includeNumbers: false,
      });
      if (ctx) {
        assertCsrf(request, ctx.csrfToken);
        if (ctx.impersonation) {
          await logAdminAudit(db, {
            adminId: ctx.impersonation.adminId,
            action: 'impersonate_stop',
            targetClientId: ctx.client.id,
            targetClientUserId: ctx.user.id,
            ipAddress: request.ip,
            userAgent: request.headers['user-agent'] ?? null,
            details: { companyName: ctx.client.companyName },
          });
        }
      }
      await logoutByRawToken(db, rawToken);
    }
    clearSessionCookie(reply, CLIENT_SESSION_COOKIE);
    return { ok: true };
  });

  app.get('/api/auth/me', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const rawToken = request.cookies[CLIENT_SESSION_COOKIE];
    const adminRawToken = request.cookies[ADMIN_SESSION_COOKIE];
    const ctx = await getClientAuthContext(db, rawToken, adminRawToken);
    if (!ctx) {
      throw unauthorized('Сессия недействительна или истекла');
    }
    return {
      user: ctx.user,
      client: ctx.client,
      numbers: ctx.numbers,
      csrfToken: ctx.csrfToken,
      appVersion: ctx.appVersion,
      maxSmsPdu: ctx.maxSmsPdu,
      ...(ctx.impersonation ? { impersonation: ctx.impersonation } : {}),
    };
  });

  // ---- Admin Auth ----
  app.post('/api/admin/auth/login', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректные данные входа');
    }

    const rateRes = consumeLoginAttempt('admin', request.ip, parsed.data.email);
    if (!rateRes.allowed) {
      reply.header('Retry-After', String(rateRes.retryAfterSec));
      throw tooManyRequests(
        'Слишком много попыток входа. Попробуйте повторить позже.',
        rateRes.retryAfterSec,
      );
    }

    const { rawToken, context } = await loginAdmin(db, parsed.data.email, parsed.data.password);
    clearLoginPairLimit('admin', request.ip, parsed.data.email);
    setSessionCookie(reply, ADMIN_SESSION_COOKIE, rawToken);

    return {
      admin: context.admin,
      csrfToken: context.csrfToken,
      appVersion: context.appVersion,
    };
  });

  app.post('/api/admin/auth/logout', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const rawToken = request.cookies[ADMIN_SESSION_COOKIE];
    const clientRawToken = request.cookies[CLIENT_SESSION_COOKIE];
    let shouldClearClientCookie = false;

    if (rawToken) {
      const ctx = await getAdminAuthContext(db, rawToken);
      if (ctx) {
        assertCsrf(request, ctx.csrfToken);
        if (clientRawToken) {
          const clientCtx = await getClientAuthContext(db, clientRawToken, rawToken, {
            includeNumbers: false,
          });
          if (clientCtx?.impersonation?.adminId === ctx.admin.id) {
            shouldClearClientCookie = true;
            await logAdminAudit(db, {
              adminId: ctx.admin.id,
              action: 'impersonate_stop',
              targetClientId: clientCtx.client.id,
              targetClientUserId: clientCtx.user.id,
              ipAddress: request.ip,
              userAgent: request.headers['user-agent'] ?? null,
              details: { reason: 'admin_logout', companyName: clientCtx.client.companyName },
            });
          }
        }
      }
      // Deleting the admin session also cascades to any linked impersonation sessions in DB
      await logoutByRawToken(db, rawToken);
    }

    clearSessionCookie(reply, ADMIN_SESSION_COOKIE);
    if (shouldClearClientCookie) {
      clearSessionCookie(reply, CLIENT_SESSION_COOKIE);
    }
    return { ok: true };
  });

  app.get('/api/admin/auth/me', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const rawToken = request.cookies[ADMIN_SESSION_COOKIE];
    const ctx = await getAdminAuthContext(db, rawToken);
    if (!ctx) {
      throw unauthorized('Требуется авторизация администратора');
    }
    return {
      admin: ctx.admin,
      csrfToken: ctx.csrfToken,
      appVersion: ctx.appVersion,
    };
  });
}
