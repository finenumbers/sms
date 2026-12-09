import type {
  AdminMeResponse,
  ClientAccountDto,
  ClientMeResponse,
  ClientNumberDto,
  ClientUserDto,
} from '@finenumbers/shared';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { getConfig } from '../config.js';
import type { Database } from '../db/client.js';
import {
  admins,
  clientNumbers,
  clients,
  clientUsers,
  runexisNumbers,
  sessions,
  tariffs,
} from '../db/schema.js';
import {
  generateRandomToken,
  hashToken,
  timingSafeStringEqual,
  verifyPassword,
} from '../lib/crypto.js';
import { forbidden, unauthorized } from '../lib/errors.js';

export const CLIENT_SESSION_COOKIE = 'fn_client_sid';
export const ADMIN_SESSION_COOKIE = 'fn_admin_sid';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface ClientAuthContext extends ClientMeResponse {
  sessionId: string;
}

export interface AdminAuthContext extends AdminMeResponse {
  sessionId: string;
}

export function setSessionCookie(
  reply: FastifyReply,
  cookieName: string,
  rawToken: string,
): void {
  const cfg = getConfig();
  reply.setCookie(cookieName, rawToken, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: Boolean(cfg.COOKIE_SECURE),
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export function clearSessionCookie(reply: FastifyReply, cookieName: string): void {
  reply.clearCookie(cookieName, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
  });
}

async function fetchClientNumbers(db: Database, clientId: number): Promise<ClientNumberDto[]> {
  const rows = await db
    .select({
      phoneNumber: runexisNumbers.phoneNumber,
      assignedAt: clientNumbers.assignedAt,
      smsIn: runexisNumbers.smsIn,
      smsDomOut: runexisNumbers.smsDomOut,
      smsIntOut: runexisNumbers.smsIntOut,
    })
    .from(clientNumbers)
    .innerJoin(runexisNumbers, eq(clientNumbers.phoneNumber, runexisNumbers.phoneNumber))
    .where(and(eq(clientNumbers.clientId, clientId), isNull(clientNumbers.unassignedAt)));

  return rows.map((r) => ({
    phoneNumber: r.phoneNumber,
    assignedAt: r.assignedAt.toISOString(),
    smsIn: r.smsIn,
    smsDomOut: r.smsDomOut,
    smsIntOut: r.smsIntOut,
  }));
}

export async function loginClient(
  db: Database,
  email: string,
  password: string,
): Promise<{ rawToken: string; context: ClientAuthContext }> {
  const normalizedEmail = email.trim().toLowerCase();
  const rows = await db
    .select({
      user: clientUsers,
      client: clients,
      tariff: tariffs,
    })
    .from(clientUsers)
    .innerJoin(clients, eq(clientUsers.clientId, clients.id))
    .innerJoin(tariffs, eq(clients.tariffId, tariffs.id))
    .where(eq(clientUsers.email, normalizedEmail))
    .limit(1);

  if (rows.length === 0) {
    throw unauthorized('Неверный email или пароль', 'INVALID_CREDENTIALS');
  }

  const { user, client, tariff } = rows[0];
  const valid = await verifyPassword(password, user.passwordHash);
  if (!valid) {
    throw unauthorized('Неверный email или пароль', 'INVALID_CREDENTIALS');
  }

  if (!user.isActive || !client.isActive) {
    throw forbidden('Учётная запись заблокирована. Обратитесь в поддержку.');
  }

  const rawToken = generateRandomToken(32);
  const sessionHash = hashToken(rawToken);
  const csrfToken = generateRandomToken(24);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  const now = new Date();

  await db.insert(sessions).values({
    id: sessionHash,
    actorType: 'client',
    actorId: user.id,
    csrfToken,
    expiresAt,
  });

  await db
    .update(clientUsers)
    .set({ lastLoginAt: now })
    .where(eq(clientUsers.id, user.id));

  const assignedNumbers = await fetchClientNumbers(db, client.id);
  const balanceKopeks = Number(client.balanceKopeks);
  const heldKopeks = Number(client.heldKopeks);

  const userDto: ClientUserDto = {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    lastLoginAt: now.toISOString(),
  };

  const clientDto: ClientAccountDto = {
    id: client.id,
    companyName: client.companyName,
    contactName: client.contactName,
    balanceKopeks,
    heldKopeks,
    availableKopeks: balanceKopeks - heldKopeks,
    tariff: {
      id: tariff.id,
      name: tariff.name,
      priceRuKopeks: tariff.priceRuKopeks,
      priceIntlKopeks: tariff.priceIntlKopeks,
      allowIntl: tariff.allowIntl,
    },
  };

  return {
    rawToken,
    context: {
      sessionId: sessionHash,
      csrfToken,
      appVersion: getConfig().APP_VERSION,
      user: userDto,
      client: clientDto,
      numbers: assignedNumbers,
    },
  };
}

export async function loginAdmin(
  db: Database,
  email: string,
  password: string,
): Promise<{ rawToken: string; context: AdminAuthContext }> {
  const normalizedEmail = email.trim().toLowerCase();
  const rows = await db
    .select()
    .from(admins)
    .where(eq(admins.email, normalizedEmail))
    .limit(1);

  if (rows.length === 0) {
    throw unauthorized('Неверный email или пароль', 'INVALID_CREDENTIALS');
  }

  const admin = rows[0];
  const valid = await verifyPassword(password, admin.passwordHash);
  if (!valid) {
    throw unauthorized('Неверный email или пароль', 'INVALID_CREDENTIALS');
  }

  if (!admin.isActive) {
    throw forbidden('Учётная запись администратора отключена');
  }

  const rawToken = generateRandomToken(32);
  const sessionHash = hashToken(rawToken);
  const csrfToken = generateRandomToken(24);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  await db.insert(sessions).values({
    id: sessionHash,
    actorType: 'admin',
    actorId: admin.id,
    csrfToken,
    expiresAt,
  });

  return {
    rawToken,
    context: {
      sessionId: sessionHash,
      csrfToken,
      appVersion: getConfig().APP_VERSION,
      admin: {
        id: admin.id,
        email: admin.email,
        fullName: admin.fullName,
      },
    },
  };
}

export async function logoutByRawToken(db: Database, rawToken?: string): Promise<void> {
  if (!rawToken) return;
  const sessionHash = hashToken(rawToken);
  await db.delete(sessions).where(eq(sessions.id, sessionHash));
}

export async function getClientAuthContext(
  db: Database,
  rawToken?: string,
): Promise<ClientAuthContext | null> {
  if (!rawToken) return null;
  const sessionHash = hashToken(rawToken);

  const rows = await db
    .select({
      session: sessions,
      user: clientUsers,
      client: clients,
      tariff: tariffs,
    })
    .from(sessions)
    .innerJoin(clientUsers, eq(sessions.actorId, clientUsers.id))
    .innerJoin(clients, eq(clientUsers.clientId, clients.id))
    .innerJoin(tariffs, eq(clients.tariffId, tariffs.id))
    .where(
      and(
        eq(sessions.id, sessionHash),
        eq(sessions.actorType, 'client'),
        gt(sessions.expiresAt, new Date()),
      ),
    )
    .limit(1);

  if (rows.length === 0) return null;

  const { session, user, client, tariff } = rows[0];
  if (!user.isActive || !client.isActive) return null;

  const assignedNumbers = await fetchClientNumbers(db, client.id);
  const balanceKopeks = Number(client.balanceKopeks);
  const heldKopeks = Number(client.heldKopeks);

  return {
    sessionId: session.id,
    csrfToken: session.csrfToken,
    appVersion: getConfig().APP_VERSION,
    user: {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
    },
    client: {
      id: client.id,
      companyName: client.companyName,
      contactName: client.contactName,
      balanceKopeks,
      heldKopeks,
      availableKopeks: balanceKopeks - heldKopeks,
      tariff: {
        id: tariff.id,
        name: tariff.name,
        priceRuKopeks: tariff.priceRuKopeks,
        priceIntlKopeks: tariff.priceIntlKopeks,
        allowIntl: tariff.allowIntl,
      },
    },
    numbers: assignedNumbers,
  };
}

export async function getAdminAuthContext(
  db: Database,
  rawToken?: string,
): Promise<AdminAuthContext | null> {
  if (!rawToken) return null;
  const sessionHash = hashToken(rawToken);

  const rows = await db
    .select({
      session: sessions,
      admin: admins,
    })
    .from(sessions)
    .innerJoin(admins, eq(sessions.actorId, admins.id))
    .where(
      and(
        eq(sessions.id, sessionHash),
        eq(sessions.actorType, 'admin'),
        gt(sessions.expiresAt, new Date()),
      ),
    )
    .limit(1);

  if (rows.length === 0) return null;

  const { session, admin } = rows[0];
  if (!admin.isActive) return null;

  return {
    sessionId: session.id,
    csrfToken: session.csrfToken,
    appVersion: getConfig().APP_VERSION,
    admin: {
      id: admin.id,
      email: admin.email,
      fullName: admin.fullName,
    },
  };
}

export function assertCsrf(request: FastifyRequest, expectedCsrfToken: string): void {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return;
  }
  const headerVal = request.headers['x-csrf-token'];
  const provided = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (!provided || !timingSafeStringEqual(provided, expectedCsrfToken)) {
    throw forbidden('Недействительный CSRF-токен', 'INVALID_CSRF');
  }
}
