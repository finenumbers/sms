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
  loginAdmin,
  loginClient,
  logoutByRawToken,
  setSessionCookie,
} from '../services/auth.service.js';
import { badRequest, unauthorized } from '../lib/errors.js';

const loginSchema = z.object({
  email: z.string().email('Введите корректный email'),
  password: z.string().min(1, 'Введите пароль'),
});

export function registerAuthRoutes(app: FastifyInstance, db: Database): void {
  // ---- Client Auth ----
  app.post('/api/auth/login', async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректные данные входа');
    }

    const { rawToken, context } = await loginClient(db, parsed.data.email, parsed.data.password);
    setSessionCookie(reply, CLIENT_SESSION_COOKIE, rawToken);

    return {
      user: context.user,
      client: context.client,
      numbers: context.numbers,
      csrfToken: context.csrfToken,
      appVersion: context.appVersion,
    };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    const rawToken = request.cookies[CLIENT_SESSION_COOKIE];
    if (rawToken) {
      const ctx = await getClientAuthContext(db, rawToken);
      if (ctx) {
        assertCsrf(request, ctx.csrfToken);
      }
      await logoutByRawToken(db, rawToken);
    }
    clearSessionCookie(reply, CLIENT_SESSION_COOKIE);
    return { ok: true };
  });

  app.get('/api/auth/me', async (request) => {
    const rawToken = request.cookies[CLIENT_SESSION_COOKIE];
    const ctx = await getClientAuthContext(db, rawToken);
    if (!ctx) {
      throw unauthorized('Сессия недействительна или истекла');
    }
    return {
      user: ctx.user,
      client: ctx.client,
      numbers: ctx.numbers,
      csrfToken: ctx.csrfToken,
      appVersion: ctx.appVersion,
    };
  });

  // ---- Admin Auth ----
  app.post('/api/admin/auth/login', async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      throw badRequest(parsed.error.issues[0]?.message ?? 'Некорректные данные входа');
    }

    const { rawToken, context } = await loginAdmin(db, parsed.data.email, parsed.data.password);
    setSessionCookie(reply, ADMIN_SESSION_COOKIE, rawToken);

    return {
      admin: context.admin,
      csrfToken: context.csrfToken,
      appVersion: context.appVersion,
    };
  });

  app.post('/api/admin/auth/logout', async (request, reply) => {
    const rawToken = request.cookies[ADMIN_SESSION_COOKIE];
    if (rawToken) {
      const ctx = await getAdminAuthContext(db, rawToken);
      if (ctx) {
        assertCsrf(request, ctx.csrfToken);
      }
      await logoutByRawToken(db, rawToken);
    }
    clearSessionCookie(reply, ADMIN_SESSION_COOKIE);
    return { ok: true };
  });

  app.get('/api/admin/auth/me', async (request) => {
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
