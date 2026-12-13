import type {
  AdminMeResponse,
  ClientAccountDto,
  ClientMeResponse,
  ClientNumberDto,
  ClientUserDto,
} from '@finenumbers/shared';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { getConfig } from '../config.js';
import type { Database } from '../db/client.js';
import {
  adminAuditLogs,
  admins,
  clientNumbers,
  clients,
  clientUsers,
  runexisNumbers,
  sessions,
  systemSettings,
  tariffs,
} from '../db/schema.js';
import {
  generateRandomToken,
  hashToken,
  timingSafeStringEqual,
  verifyPassword,
} from '../lib/crypto.js';
import { badRequest, forbidden, notFound, unauthorized } from '../lib/errors.js';

export const CLIENT_SESSION_COOKIE = 'fn_client_sid';
export const ADMIN_SESSION_COOKIE = 'fn_admin_sid';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const IMPERSONATION_TTL_MS = 2 * 60 * 60 * 1000;
// Constant-time dummy scrypt hash used when a login email does not exist to equalize timing
const DUMMY_PASSWORD_HASH = `scrypt:00000000000000000000000000000000:${'00'.repeat(64)}`;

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
  maxAgeSec: number = Math.floor(SESSION_TTL_MS / 1000),
): void {
  const cfg = getConfig();
  reply.setCookie(cookieName, rawToken, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: Boolean(cfg.COOKIE_SECURE),
    maxAge: maxAgeSec,
  });
}

export async function logAdminAudit(
  db: Pick<Database, 'insert'>,
  params: {
    adminId: number | null;
    action: string;
    targetClientId?: number | null;
    targetClientUserId?: number | null;
    ipAddress?: string | null;
    userAgent?: string | null;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  await db.insert(adminAuditLogs).values({
    adminId: params.adminId,
    action: params.action,
    targetClientId: params.targetClientId ?? null,
    targetClientUserId: params.targetClientUserId ?? null,
    ipAddress: params.ipAddress?.slice(0, 128) ?? null,
    userAgent: params.userAgent?.slice(0, 512) ?? null,
    details: params.details ?? null,
  });
}

export function clearSessionCookie(reply: FastifyReply, cookieName: string): void {
  const cfg = getConfig();
  reply.clearCookie(cookieName, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: Boolean(cfg.COOKIE_SECURE),
  });
}

async function fetchMaxSmsPdu(db: Database): Promise<number> {
  const rows = await db
    .select({ maxSmsPdu: systemSettings.maxSmsPdu })
    .from(systemSettings)
    .where(eq(systemSettings.id, 1))
    .limit(1);
  return rows[0]?.maxSmsPdu ?? getConfig().MAX_SMS_PDU;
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
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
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

  const [, , assignedNumbers, maxSmsPdu] = await Promise.all([
    db.insert(sessions).values({
      id: sessionHash,
      actorType: 'client',
      actorId: user.id,
      csrfToken,
      expiresAt,
    }),
    db.update(clientUsers).set({ lastLoginAt: now }).where(eq(clientUsers.id, user.id)),
    fetchClientNumbers(db, client.id),
    fetchMaxSmsPdu(db),
  ]);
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
      maxSmsPdu,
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
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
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

export async function impersonateClient(
  db: Database,
  params: {
    adminAuth: AdminAuthContext;
    clientId: number;
    currentClientRawToken?: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  },
): Promise<{
  rawToken: string;
  maxAgeSec: number;
  expiresAt: string;
  clientId: number;
  companyName: string;
  targetUserId: number;
}> {
  return db.transaction(async (tx) => {
    const now = new Date();

    // Re-verify parent admin session is still live in DB
    const [parentSession] = await tx
      .select({
        id: sessions.id,
        expiresAt: sessions.expiresAt,
        adminActive: admins.isActive,
      })
      .from(sessions)
      .innerJoin(admins, eq(sessions.actorId, admins.id))
      .where(
        and(
          eq(sessions.id, params.adminAuth.sessionId),
          eq(sessions.actorType, 'admin'),
          eq(sessions.actorId, params.adminAuth.admin.id),
          gt(sessions.expiresAt, now),
        ),
      )
      .limit(1);

    if (!parentSession || !parentSession.adminActive) {
      throw unauthorized('Сессия администратора недействительна');
    }

    const [client] = await tx
      .select()
      .from(clients)
      .where(eq(clients.id, params.clientId))
      .limit(1);

    if (!client) {
      throw notFound('Клиент не найден');
    }

    if (!client.isActive) {
      throw badRequest('Нельзя открыть кабинет заблокированного клиента — сначала активируйте его');
    }

    const users = await tx
      .select()
      .from(clientUsers)
      .where(and(eq(clientUsers.clientId, client.id), eq(clientUsers.isActive, true)))
      .orderBy(asc(clientUsers.id))
      .limit(1);

    if (users.length === 0) {
      throw badRequest('У клиента нет активных пользователей для входа в кабинет');
    }

    const targetUser = users[0];

    // Revoke any previous impersonation sessions issued by this admin session
    await tx
      .delete(sessions)
      .where(eq(sessions.impersonatorSessionId, params.adminAuth.sessionId));

    // If the browser already holds an impersonation client cookie, revoke it as well
    if (params.currentClientRawToken) {
      const existingHash = hashToken(params.currentClientRawToken);
      const [existingSession] = await tx
        .select({ id: sessions.id, impersonatedByAdminId: sessions.impersonatedByAdminId })
        .from(sessions)
        .where(eq(sessions.id, existingHash))
        .limit(1);
      if (existingSession && existingSession.impersonatedByAdminId !== null) {
        await tx.delete(sessions).where(eq(sessions.id, existingHash));
      }
    }

    const rawToken = generateRandomToken(32);
    const sessionHash = hashToken(rawToken);
    const csrfToken = generateRandomToken(24);
    const maxExpiresMs = Math.min(
      Date.now() + IMPERSONATION_TTL_MS,
      parentSession.expiresAt.getTime(),
    );
    const expiresAt = new Date(Math.max(Date.now() + 60_000, maxExpiresMs));
    const maxAgeSec = Math.max(60, Math.floor((expiresAt.getTime() - Date.now()) / 1000));

    // Intentionally does NOT update client_users.lastLoginAt
    await tx.insert(sessions).values({
      id: sessionHash,
      actorType: 'client',
      actorId: targetUser.id,
      csrfToken,
      impersonatedByAdminId: params.adminAuth.admin.id,
      impersonatorSessionId: params.adminAuth.sessionId,
      expiresAt,
    });

    await logAdminAudit(tx, {
      adminId: params.adminAuth.admin.id,
      action: 'impersonate_start',
      targetClientId: client.id,
      targetClientUserId: targetUser.id,
      ipAddress: params.ipAddress,
      userAgent: params.userAgent,
      details: {
        companyName: client.companyName,
        targetUserEmail: targetUser.email,
        expiresAt: expiresAt.toISOString(),
      },
    });

    return {
      rawToken,
      maxAgeSec,
      expiresAt: expiresAt.toISOString(),
      clientId: client.id,
      companyName: client.companyName,
      targetUserId: targetUser.id,
    };
  });
}

export async function logoutByRawToken(db: Database, rawToken?: string): Promise<void> {
  if (!rawToken) return;
  const sessionHash = hashToken(rawToken);
  await db.delete(sessions).where(eq(sessions.id, sessionHash));
}

export async function getClientAuthContext(
  db: Database,
  rawToken?: string,
  adminRawToken?: string,
  options?: { includeNumbers?: boolean },
): Promise<ClientAuthContext | null> {
  if (!rawToken) return null;
  const sessionHash = hashToken(rawToken);
  const now = new Date();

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
        gt(sessions.expiresAt, now),
      ),
    )
    .limit(1);

  if (rows.length === 0) return null;

  const { session, user, client, tariff } = rows[0];
  if (!user.isActive || !client.isActive) return null;

  let impersonation: ClientAuthContext['impersonation'];

  if (session.impersonatedByAdminId !== null) {
    // Impersonation sessions MUST be paired with the exact live admin session cookie
    if (!adminRawToken || !session.impersonatorSessionId) {
      return null;
    }
    const adminSessionHash = hashToken(adminRawToken);
    if (!timingSafeStringEqual(adminSessionHash, session.impersonatorSessionId)) {
      return null;
    }

    const adminRows = await db
      .select({
        admin: admins,
        adminSession: sessions,
      })
      .from(sessions)
      .innerJoin(admins, eq(sessions.actorId, admins.id))
      .where(
        and(
          eq(sessions.id, adminSessionHash),
          eq(sessions.actorType, 'admin'),
          eq(sessions.actorId, session.impersonatedByAdminId),
          gt(sessions.expiresAt, now),
        ),
      )
      .limit(1);

    if (adminRows.length === 0 || !adminRows[0].admin.isActive) {
      return null;
    }

    const impAdmin = adminRows[0].admin;
    impersonation = {
      adminId: impAdmin.id,
      adminEmail: impAdmin.email,
      adminFullName: impAdmin.fullName,
      expiresAt: session.expiresAt.toISOString(),
    };
  }

  const [assignedNumbers, maxSmsPdu] =
    options?.includeNumbers === false
      ? [[], undefined]
      : await Promise.all([fetchClientNumbers(db, client.id), fetchMaxSmsPdu(db)]);
  const balanceKopeks = Number(client.balanceKopeks);
  const heldKopeks = Number(client.heldKopeks);

  return {
    sessionId: session.id,
    csrfToken: session.csrfToken,
    appVersion: getConfig().APP_VERSION,
    ...(maxSmsPdu !== undefined ? { maxSmsPdu } : {}),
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
    ...(impersonation ? { impersonation } : {}),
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
