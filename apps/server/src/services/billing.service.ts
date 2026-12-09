import { eq, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  balanceTransactions,
  campaigns,
  clients,
  outgoingMessages,
} from '../db/schema.js';
import { AppError, badRequest, notFound } from '../lib/errors.js';

export type DbTx = Parameters<Parameters<Database['transaction']>[0]>[0];

export interface LockedClientBalance {
  id: number;
  balanceKopeks: number;
  heldKopeks: number;
  availableKopeks: number;
  isActive: boolean;
  tariffId: number;
}

export async function lockClientForUpdate(
  tx: DbTx,
  clientId: number,
): Promise<LockedClientBalance> {
  const res = await tx.execute(sql`
    SELECT id, balance_kopeks, held_kopeks, is_active, tariff_id
    FROM clients
    WHERE id = ${clientId}
    FOR UPDATE
  `);

  const row = res.rows[0] as
    | {
        id: number | string;
        balance_kopeks: string | number;
        held_kopeks: string | number;
        is_active: boolean;
        tariff_id: number | string;
      }
    | undefined;

  if (!row) {
    throw notFound('Клиент не найден');
  }

  const balanceKopeks = Number(row.balance_kopeks);
  const heldKopeks = Number(row.held_kopeks);

  return {
    id: Number(row.id),
    balanceKopeks,
    heldKopeks,
    availableKopeks: balanceKopeks - heldKopeks,
    isActive: Boolean(row.is_active),
    tariffId: Number(row.tariff_id),
  };
}

export async function createHoldInTx(
  tx: DbTx,
  params: {
    clientId: number;
    outgoingMessageId: string;
    amountKopeks: number;
    comment?: string;
    lockedClient?: LockedClientBalance;
  },
): Promise<{ balanceAfterKopeks: number; heldAfterKopeks: number }> {
  const amount = Math.round(params.amountKopeks);
  if (!Number.isInteger(amount) || amount < 0) {
    throw badRequest('Некорректная сумма резервирования');
  }

  const client = params.lockedClient ?? (await lockClientForUpdate(tx, params.clientId));

  if (client.availableKopeks < amount) {
    throw new AppError(
      402,
      'INSUFFICIENT_BALANCE',
      'Недостаточно доступных средств на балансе для отправки сообщения',
      {
        requiredKopeks: amount,
        availableKopeks: client.availableKopeks,
      },
    );
  }

  const nextHeld = client.heldKopeks + amount;
  await tx
    .update(clients)
    .set({
      heldKopeks: nextHeld,
      updatedAt: new Date(),
    })
    .where(eq(clients.id, params.clientId));

  await tx.insert(balanceTransactions).values({
    clientId: params.clientId,
    outgoingMessageId: params.outgoingMessageId,
    txType: 'hold',
    amountKopeks: -amount,
    balanceAfterKopeks: client.balanceKopeks,
    heldAfterKopeks: nextHeld,
    comment: params.comment ?? 'Резервирование средств за отправку SMS',
  });

  client.heldKopeks = nextHeld;
  client.availableKopeks = client.balanceKopeks - nextHeld;

  return {
    balanceAfterKopeks: client.balanceKopeks,
    heldAfterKopeks: nextHeld,
  };
}

export async function adjustHold(
  db: Database,
  params: {
    clientId: number;
    outgoingMessageId: string;
    oldHoldKopeks: number;
    newHoldKopeks: number;
    actualPdu?: number;
  },
): Promise<{ applied: boolean; deltaKopeks: number }> {
  const newHold = Math.max(0, Math.round(params.newHoldKopeks));

  return db.transaction(async (tx) => {
    const msgRes = await tx.execute(sql`
      SELECT id, client_id, held_kopeks, billing_status
      FROM outgoing_messages
      WHERE id = ${params.outgoingMessageId}
      FOR UPDATE
    `);

    const msg = msgRes.rows[0] as
      | { id: string; client_id: number | string; held_kopeks: string | number; billing_status: string }
      | undefined;

    if (!msg || msg.billing_status !== 'held') {
      return { applied: false, deltaKopeks: 0 };
    }

    const msgClientId = Number(msg.client_id);
    const currentHeld = Number(msg.held_kopeks);
    const delta = newHold - currentHeld;

    if (delta === 0) {
      if (params.actualPdu !== undefined) {
        await tx
          .update(outgoingMessages)
          .set({ actualPdu: params.actualPdu, updatedAt: new Date() })
          .where(eq(outgoingMessages.id, params.outgoingMessageId));
      }
      return { applied: false, deltaKopeks: 0 };
    }

    const client = await lockClientForUpdate(tx, msgClientId);
    const nextClientHeld = Math.max(0, client.heldKopeks + delta);

    await tx
      .update(clients)
      .set({
        heldKopeks: nextClientHeld,
        updatedAt: new Date(),
      })
      .where(eq(clients.id, msgClientId));

    await tx
      .update(outgoingMessages)
      .set({
        heldKopeks: newHold,
        actualPdu: params.actualPdu ?? undefined,
        updatedAt: new Date(),
      })
      .where(eq(outgoingMessages.id, params.outgoingMessageId));

    await tx.insert(balanceTransactions).values({
      clientId: msgClientId,
      outgoingMessageId: params.outgoingMessageId,
      txType: 'hold_adjust',
      amountKopeks: -delta,
      balanceAfterKopeks: client.balanceKopeks,
      heldAfterKopeks: nextClientHeld,
      comment:
        delta > 0
          ? 'Корректировка резерва по фактическому числу сегментов (увеличение)'
          : 'Корректировка резерва по фактическому числу сегментов (уменьшение)',
    });

    return { applied: true, deltaKopeks: delta };
  });
}

export async function refreshCampaignStatus(db: Database, campaignId: number): Promise<void> {
  const countsRes = await db.execute(sql`
    SELECT
      COUNT(*) FILTER (WHERE status IN ('queued', 'sending', 'sent'))::int AS pending_count,
      COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered_count,
      COUNT(*) FILTER (WHERE status IN ('failed', 'expired'))::int AS failed_count
    FROM outgoing_messages
    WHERE campaign_id = ${campaignId}
  `);

  const row = countsRes.rows[0] as
    | { pending_count: number; delivered_count: number; failed_count: number }
    | undefined;

  if (!row || Number(row.pending_count) > 0) {
    return;
  }

  const deliveredCount = Number(row.delivered_count);
  const failedCount = Number(row.failed_count);
  const nextStatus = failedCount > 0 ? 'partial' : deliveredCount > 0 ? 'completed' : 'partial';

  await db
    .update(campaigns)
    .set({
      status: nextStatus,
      completedAt: new Date(),
    })
    .where(eq(campaigns.id, campaignId));
}

export async function captureHold(
  db: Database,
  params: {
    clientId?: number;
    outgoingMessageId: string;
    actualPdu?: number;
    deliveredAt?: Date;
  },
): Promise<{ applied: boolean; chargedKopeks: number; campaignId: number | null }> {
  const result = await db.transaction(async (tx) => {
    const msgRes = await tx.execute(sql`
      SELECT id, client_id, campaign_id, held_kopeks, billing_status, actual_pdu
      FROM outgoing_messages
      WHERE id = ${params.outgoingMessageId}
      FOR UPDATE
    `);

    const msg = msgRes.rows[0] as
      | {
          id: string;
          client_id: number | string;
          campaign_id: number | string | null;
          held_kopeks: string | number;
          billing_status: string;
          actual_pdu: number | null;
        }
      | undefined;

    if (!msg) {
      return { applied: false, chargedKopeks: 0, campaignId: null };
    }

    const msgClientId = Number(msg.client_id);
    const campaignId = msg.campaign_id !== null ? Number(msg.campaign_id) : null;

    if (params.clientId !== undefined && msgClientId !== params.clientId) {
      throw badRequest('Несовпадение владельца сообщения');
    }

    if (msg.billing_status !== 'held') {
      return { applied: false, chargedKopeks: 0, campaignId };
    }

    const client = await lockClientForUpdate(tx, msgClientId);
    const charge = Number(msg.held_kopeks);

    const nextBalance = client.balanceKopeks - charge;
    const nextHeld = Math.max(0, client.heldKopeks - charge);

    await tx
      .update(clients)
      .set({
        balanceKopeks: nextBalance,
        heldKopeks: nextHeld,
        updatedAt: new Date(),
      })
      .where(eq(clients.id, msgClientId));

    const effectiveDeliveredAt =
      params.deliveredAt && !Number.isNaN(params.deliveredAt.getTime())
        ? params.deliveredAt
        : new Date();

    await tx
      .update(outgoingMessages)
      .set({
        billingStatus: 'captured',
        status: 'delivered',
        chargedKopeks: charge,
        actualPdu: params.actualPdu ?? msg.actual_pdu ?? undefined,
        providerSent: true,
        providerDelivered: true,
        deliveredAt: effectiveDeliveredAt,
        updatedAt: new Date(),
      })
      .where(eq(outgoingMessages.id, msg.id));

    await tx.insert(balanceTransactions).values({
      clientId: msgClientId,
      outgoingMessageId: msg.id,
      txType: 'capture',
      amountKopeks: -charge,
      balanceAfterKopeks: nextBalance,
      heldAfterKopeks: nextHeld,
      comment: 'Списание за доставленное SMS',
    });

    return { applied: true, chargedKopeks: charge, campaignId };
  });

  if (result.applied && result.campaignId !== null) {
    await refreshCampaignStatus(db, result.campaignId);
  }

  return result;
}

export async function releaseHold(
  db: Database,
  params: {
    clientId?: number;
    outgoingMessageId: string;
    nextStatus: 'failed' | 'expired';
    clientError?: string | null;
    rawError?: string | null;
    providerSent?: boolean;
    providerDelivered?: boolean;
  },
): Promise<{ applied: boolean; releasedKopeks: number; campaignId: number | null }> {
  const result = await db.transaction(async (tx) => {
    const msgRes = await tx.execute(sql`
      SELECT id, client_id, campaign_id, held_kopeks, billing_status
      FROM outgoing_messages
      WHERE id = ${params.outgoingMessageId}
      FOR UPDATE
    `);

    const msg = msgRes.rows[0] as
      | {
          id: string;
          client_id: number | string;
          campaign_id: number | string | null;
          held_kopeks: string | number;
          billing_status: string;
        }
      | undefined;

    if (!msg) {
      return { applied: false, releasedKopeks: 0, campaignId: null };
    }

    const msgClientId = Number(msg.client_id);
    const campaignId = msg.campaign_id !== null ? Number(msg.campaign_id) : null;

    if (params.clientId !== undefined && msgClientId !== params.clientId) {
      throw badRequest('Несовпадение владельца сообщения');
    }

    if (msg.billing_status !== 'held') {
      return { applied: false, releasedKopeks: 0, campaignId };
    }

    const client = await lockClientForUpdate(tx, msgClientId);
    const releaseAmount = Number(msg.held_kopeks);
    const nextHeld = Math.max(0, client.heldKopeks - releaseAmount);

    await tx
      .update(clients)
      .set({
        heldKopeks: nextHeld,
        updatedAt: new Date(),
      })
      .where(eq(clients.id, msgClientId));

    await tx
      .update(outgoingMessages)
      .set({
        billingStatus: 'released',
        status: params.nextStatus,
        chargedKopeks: 0,
        clientErrorMessage: params.clientError ?? null,
        providerErrorRaw: params.rawError ?? null,
        providerSent: params.providerSent ?? undefined,
        providerDelivered: params.providerDelivered ?? false,
        updatedAt: new Date(),
      })
      .where(eq(outgoingMessages.id, msg.id));

    await tx.insert(balanceTransactions).values({
      clientId: msgClientId,
      outgoingMessageId: msg.id,
      txType: 'release',
      amountKopeks: releaseAmount,
      balanceAfterKopeks: client.balanceKopeks,
      heldAfterKopeks: nextHeld,
      comment:
        params.nextStatus === 'expired'
          ? 'Возврат резерва: истёк срок ожидания доставки'
          : 'Возврат резерва: сообщение не доставлено',
    });

    return { applied: true, releasedKopeks: releaseAmount, campaignId };
  });

  if (result.applied && result.campaignId !== null) {
    await refreshCampaignStatus(db, result.campaignId);
  }

  return result;
}

export async function manualBalanceOperation(
  db: Database,
  params: {
    clientId: number;
    adminId: number;
    txType: 'topup' | 'adjustment';
    amountKopeks: number;
    comment: string;
  },
): Promise<{
  transactionId: number;
  balanceKopeks: number;
  heldKopeks: number;
  availableKopeks: number;
}> {
  const amount = Math.round(params.amountKopeks);
  if (!Number.isInteger(amount) || amount === 0) {
    throw badRequest('Сумма операции не может быть равна нулю');
  }
  if (params.txType === 'topup' && amount <= 0) {
    throw badRequest('Сумма пополнения должна быть положительной');
  }
  const comment = params.comment.trim();
  if (!comment) {
    throw badRequest('Комментарий к финансовой операции обязателен');
  }

  return db.transaction(async (tx) => {
    const client = await lockClientForUpdate(tx, params.clientId);
    const nextBalance = client.balanceKopeks + amount;

    if (nextBalance < client.heldKopeks) {
      throw badRequest(
        'Баланс после операции не может быть меньше текущей суммы активного резерва',
      );
    }

    await tx
      .update(clients)
      .set({
        balanceKopeks: nextBalance,
        updatedAt: new Date(),
      })
      .where(eq(clients.id, params.clientId));

    const [txRow] = await tx
      .insert(balanceTransactions)
      .values({
        clientId: params.clientId,
        txType: params.txType,
        amountKopeks: amount,
        balanceAfterKopeks: nextBalance,
        heldAfterKopeks: client.heldKopeks,
        comment,
        createdByAdminId: params.adminId,
      })
      .returning();

    return {
      transactionId: txRow.id,
      balanceKopeks: nextBalance,
      heldKopeks: client.heldKopeks,
      availableKopeks: nextBalance - client.heldKopeks,
    };
  });
}
