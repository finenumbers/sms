import { calculateSmsCostKopeks } from '@finenumbers/shared';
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

export async function lockClientForUpdateOrNull(
  tx: DbTx,
  clientId: number,
): Promise<LockedClientBalance | null> {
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
    return null;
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

export async function lockClientForUpdate(
  tx: DbTx,
  clientId: number,
): Promise<LockedClientBalance> {
  const locked = await lockClientForUpdateOrNull(tx, clientId);
  if (!locked) {
    throw notFound('Клиент не найден');
  }
  return locked;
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
    // Non-locking pre-check to determine client_id, then lock clients BEFORE outgoing_messages
    // to maintain a single canonical lock order across all transactions (prevents AB-BA deadlocks).
    const preRes = await tx.execute(sql`
      SELECT client_id, billing_status
      FROM outgoing_messages
      WHERE id = ${params.outgoingMessageId}
    `);

    const pre = preRes.rows[0] as
      | { client_id: number | string; billing_status: string }
      | undefined;

    if (!pre || pre.billing_status !== 'held') {
      return { applied: false, deltaKopeks: 0 };
    }

    const preClientId = Number(pre.client_id);
    if (preClientId !== params.clientId) {
      throw badRequest('Несовпадение владельца сообщения');
    }

    const client = await lockClientForUpdateOrNull(tx, preClientId);
    if (!client) {
      return { applied: false, deltaKopeks: 0 };
    }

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
    if (msgClientId !== params.clientId) {
      throw badRequest('Несовпадение владельца сообщения');
    }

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

    const nextClientHeld = client.heldKopeks + delta;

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

/**
 * Atomically marks an outgoing SMS as 'sent' with its providerMessageId/actualPdu
 * AND adjusts the held balance if actualPdu changed the cost — in a single transaction
 * using canonical lock order (clients -> outgoing_messages), eliminating any race with
 * fast DLR webhooks arriving between send response and hold adjustment.
 */
export async function markOutgoingSentAndAdjustHold(
  db: Database,
  params: {
    clientId: number;
    outgoingMessageId: string;
    providerMessageId: string;
    actualPdu: number;
    newHoldKopeks: number;
  },
): Promise<{
  applied: boolean;
  oldHoldKopeks: number;
  newHoldKopeks: number;
  deltaKopeks: number;
}> {
  const newHold = Math.max(0, Math.round(params.newHoldKopeks));
  const now = new Date();

  return db.transaction(async (tx) => {
    const client = await lockClientForUpdateOrNull(tx, params.clientId);
    if (!client) {
      return { applied: false, oldHoldKopeks: 0, newHoldKopeks: 0, deltaKopeks: 0 };
    }

    const msgRes = await tx.execute(sql`
      SELECT id, client_id, status, billing_status, held_kopeks, provider_message_id
      FROM outgoing_messages
      WHERE id = ${params.outgoingMessageId}
      FOR UPDATE
    `);

    const msg = msgRes.rows[0] as
      | {
          id: string;
          client_id: number | string;
          status: string;
          billing_status: string;
          held_kopeks: string | number;
          provider_message_id: string | null;
        }
      | undefined;

    if (!msg || Number(msg.client_id) !== params.clientId) {
      return { applied: false, oldHoldKopeks: 0, newHoldKopeks: 0, deltaKopeks: 0 };
    }

    const currentHeld = Number(msg.held_kopeks);

    if (msg.status !== 'sending') {
      // Idempotent guard: do not clobber already-finalized rows, only backfill providerMessageId if missing
      if (!msg.provider_message_id) {
        await tx
          .update(outgoingMessages)
          .set({
            providerMessageId: params.providerMessageId,
            providerSent: true,
            updatedAt: now,
          })
          .where(eq(outgoingMessages.id, msg.id));
      }
      return {
        applied: false,
        oldHoldKopeks: currentHeld,
        newHoldKopeks: currentHeld,
        deltaKopeks: 0,
      };
    }

    let delta = 0;
    let effectiveHold = currentHeld;

    if (msg.billing_status === 'held' && newHold !== currentHeld) {
      delta = newHold - currentHeld;
      effectiveHold = newHold;
      const nextClientHeld = client.heldKopeks + delta;

      await tx
        .update(clients)
        .set({
          heldKopeks: nextClientHeld,
          updatedAt: now,
        })
        .where(eq(clients.id, params.clientId));

      await tx.insert(balanceTransactions).values({
        clientId: params.clientId,
        outgoingMessageId: msg.id,
        txType: 'hold_adjust',
        amountKopeks: -delta,
        balanceAfterKopeks: client.balanceKopeks,
        heldAfterKopeks: nextClientHeld,
        comment:
          delta > 0
            ? 'Корректировка резерва по фактическому числу сегментов (увеличение)'
            : 'Корректировка резерва по фактическому числу сегментов (уменьшение)',
      });
    }

    await tx
      .update(outgoingMessages)
      .set({
        providerMessageId: params.providerMessageId,
        actualPdu: params.actualPdu,
        heldKopeks: effectiveHold,
        providerSent: true,
        status: 'sent',
        sentAt: now,
        updatedAt: now,
      })
      .where(eq(outgoingMessages.id, msg.id));

    return {
      applied: true,
      oldHoldKopeks: currentHeld,
      newHoldKopeks: effectiveHold,
      deltaKopeks: delta,
    };
  });
}

export async function refreshCampaignStatus(db: Database, campaignId: number): Promise<void> {
  await db.execute(sql`
    UPDATE campaigns c
    SET
      status = CASE
        WHEN EXISTS (
          SELECT 1
          FROM outgoing_messages om
          WHERE om.campaign_id = c.id
            AND om.status IN ('failed', 'expired')
        ) THEN 'partial'
        WHEN EXISTS (
          SELECT 1
          FROM outgoing_messages om
          WHERE om.campaign_id = c.id
            AND om.status = 'delivered'
        ) THEN 'completed'
        ELSE 'partial'
      END,
      completed_at = COALESCE(c.completed_at, NOW())
    WHERE c.id = ${campaignId}
      AND c.status = 'processing'
      AND NOT EXISTS (
        SELECT 1
        FROM outgoing_messages om
        WHERE om.campaign_id = c.id
          AND om.status IN ('queued', 'sending', 'sent')
      )
  `);
}

/**
 * Sweeper that finalizes any campaigns stuck in 'processing' when all of their
 * outgoing messages have already reached terminal states (e.g. after a crash
 * between hold capture/release and refreshCampaignStatus).
 */
export async function finalizeStuckProcessingCampaigns(db: Database): Promise<number> {
  const res = await db.execute(sql`
    UPDATE campaigns c
    SET
      status = CASE
        WHEN EXISTS (
          SELECT 1
          FROM outgoing_messages om
          WHERE om.campaign_id = c.id
            AND om.status IN ('failed', 'expired')
        ) THEN 'partial'
        WHEN EXISTS (
          SELECT 1
          FROM outgoing_messages om
          WHERE om.campaign_id = c.id
            AND om.status = 'delivered'
        ) THEN 'completed'
        ELSE 'partial'
      END,
      completed_at = COALESCE(c.completed_at, NOW())
    WHERE c.status = 'processing'
      AND NOT EXISTS (
        SELECT 1
        FROM outgoing_messages om
        WHERE om.campaign_id = c.id
          AND om.status IN ('queued', 'sending', 'sent')
      )
  `);
  return Number(res.rowCount ?? 0);
}

export async function captureHold(
  db: Database,
  params: {
    clientId?: number;
    outgoingMessageId: string;
    actualPdu?: number;
    deliveredAt?: Date;
    skipCampaignRefresh?: boolean;
  },
): Promise<{ applied: boolean; chargedKopeks: number; campaignId: number | null }> {
  const result = await db.transaction(async (tx) => {
    // Non-locking pre-check to resolve client_id, then lock clients BEFORE outgoing_messages
    const preRes = await tx.execute(sql`
      SELECT client_id, campaign_id, billing_status
      FROM outgoing_messages
      WHERE id = ${params.outgoingMessageId}
    `);

    const pre = preRes.rows[0] as
      | {
          client_id: number | string;
          campaign_id: number | string | null;
          billing_status: string;
        }
      | undefined;

    if (!pre) {
      return { applied: false, chargedKopeks: 0, campaignId: null };
    }

    const preClientId = Number(pre.client_id);
    const preCampaignId = pre.campaign_id !== null ? Number(pre.campaign_id) : null;

    if (params.clientId !== undefined && preClientId !== params.clientId) {
      throw badRequest('Несовпадение владельца сообщения');
    }

    if (pre.billing_status !== 'held') {
      return { applied: false, chargedKopeks: 0, campaignId: preCampaignId };
    }

    const client = await lockClientForUpdateOrNull(tx, preClientId);
    if (!client) {
      return { applied: false, chargedKopeks: 0, campaignId: null };
    }

    const msgRes = await tx.execute(sql`
      SELECT id, client_id, campaign_id, held_kopeks, billing_status, actual_pdu, price_per_pdu_kopeks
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
          price_per_pdu_kopeks: number | string;
        }
      | undefined;

    if (!msg) {
      return { applied: false, chargedKopeks: 0, campaignId: null };
    }

    const msgClientId = Number(msg.client_id);
    const campaignId = msg.campaign_id !== null ? Number(msg.campaign_id) : null;

    if (msgClientId !== preClientId || (params.clientId !== undefined && msgClientId !== params.clientId)) {
      throw badRequest('Несовпадение владельца сообщения');
    }

    if (msg.billing_status !== 'held') {
      return { applied: false, chargedKopeks: 0, campaignId };
    }

    const heldAmount = Number(msg.held_kopeks);
    const validParamPdu =
      params.actualPdu !== undefined &&
      Number.isInteger(params.actualPdu) &&
      params.actualPdu >= 1
        ? params.actualPdu
        : undefined;
    const pricePerPdu = Number(msg.price_per_pdu_kopeks);
    const charge =
      validParamPdu !== undefined
        ? calculateSmsCostKopeks(validParamPdu, pricePerPdu)
        : heldAmount;

    const nextBalance = client.balanceKopeks - charge;
    const nextHeld = client.heldKopeks - heldAmount;
    const holdDelta = charge - heldAmount;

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
        heldKopeks: charge,
        chargedKopeks: charge,
        actualPdu: validParamPdu ?? msg.actual_pdu ?? undefined,
        providerSent: true,
        providerDelivered: true,
        deliveredAt: effectiveDeliveredAt,
        updatedAt: new Date(),
      })
      .where(eq(outgoingMessages.id, msg.id));

    if (holdDelta !== 0) {
      const adjustedHeld = client.heldKopeks + holdDelta;
      await tx.insert(balanceTransactions).values({
        clientId: msgClientId,
        outgoingMessageId: msg.id,
        txType: 'hold_adjust',
        amountKopeks: -holdDelta,
        balanceAfterKopeks: client.balanceKopeks,
        heldAfterKopeks: adjustedHeld,
        comment:
          holdDelta > 0
            ? 'Корректировка резерва при подтверждении доставки (увеличение)'
            : 'Корректировка резерва при подтверждении доставки (уменьшение)',
      });
    }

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

  if (result.applied && result.campaignId !== null && !params.skipCampaignRefresh) {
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
    skipCampaignRefresh?: boolean;
    requireExpired?: boolean;
    sendingGraceSec?: number;
    allowedStatuses?: ReadonlyArray<'queued' | 'sending' | 'sent'>;
  },
): Promise<{ applied: boolean; releasedKopeks: number; campaignId: number | null }> {
  const sendingGraceSec =
    params.sendingGraceSec !== undefined ? Math.max(0, Math.floor(params.sendingGraceSec)) : 0;

  const result = await db.transaction(async (tx) => {
    // Non-locking pre-check to resolve client_id, then lock clients BEFORE outgoing_messages
    const preRes = await tx.execute(sql`
      SELECT client_id, campaign_id, billing_status
      FROM outgoing_messages
      WHERE id = ${params.outgoingMessageId}
    `);

    const pre = preRes.rows[0] as
      | {
          client_id: number | string;
          campaign_id: number | string | null;
          billing_status: string;
        }
      | undefined;

    if (!pre) {
      return { applied: false, releasedKopeks: 0, campaignId: null };
    }

    const preClientId = Number(pre.client_id);
    const preCampaignId = pre.campaign_id !== null ? Number(pre.campaign_id) : null;

    if (params.clientId !== undefined && preClientId !== params.clientId) {
      throw badRequest('Несовпадение владельца сообщения');
    }

    if (pre.billing_status !== 'held') {
      return { applied: false, releasedKopeks: 0, campaignId: preCampaignId };
    }

    const client = await lockClientForUpdateOrNull(tx, preClientId);
    if (!client) {
      return { applied: false, releasedKopeks: 0, campaignId: null };
    }

    const msgRes = await tx.execute(sql`
      SELECT
        id,
        client_id,
        campaign_id,
        status,
        held_kopeks,
        billing_status,
        (expires_at <= NOW()) AS is_expired,
        (updated_at <= NOW() - (${sendingGraceSec}::integer * interval '1 second')) AS past_sending_grace
      FROM outgoing_messages
      WHERE id = ${params.outgoingMessageId}
      FOR UPDATE
    `);

    const msg = msgRes.rows[0] as
      | {
          id: string;
          client_id: number | string;
          campaign_id: number | string | null;
          status: string;
          held_kopeks: string | number;
          billing_status: string;
          is_expired: boolean;
          past_sending_grace: boolean;
        }
      | undefined;

    if (!msg) {
      return { applied: false, releasedKopeks: 0, campaignId: null };
    }

    const msgClientId = Number(msg.client_id);
    const campaignId = msg.campaign_id !== null ? Number(msg.campaign_id) : null;

    if (msgClientId !== preClientId || (params.clientId !== undefined && msgClientId !== params.clientId)) {
      throw badRequest('Несовпадение владельца сообщения');
    }

    if (msg.billing_status !== 'held') {
      return { applied: false, releasedKopeks: 0, campaignId };
    }

    if (
      params.allowedStatuses &&
      !params.allowedStatuses.includes(msg.status as 'queued' | 'sending' | 'sent')
    ) {
      return { applied: false, releasedKopeks: 0, campaignId };
    }

    if (params.requireExpired && !msg.is_expired) {
      return { applied: false, releasedKopeks: 0, campaignId };
    }

    if (
      params.sendingGraceSec !== undefined &&
      msg.status === 'sending' &&
      !msg.past_sending_grace
    ) {
      return { applied: false, releasedKopeks: 0, campaignId };
    }

    const releaseAmount = Number(msg.held_kopeks);
    const nextHeld = client.heldKopeks - releaseAmount;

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

  if (result.applied && result.campaignId !== null && !params.skipCampaignRefresh) {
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

    if (amount < 0 && nextBalance < client.heldKopeks) {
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
