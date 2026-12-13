import type {
  AdminClientDeleteSummaryDto,
  AdminDeleteClientResponse,
} from '@finenumbers/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import {
  balanceTransactions,
  campaigns,
  clientNumbers,
  clients,
  clientUsers,
  incomingMessages,
  outgoingMessages,
} from '../db/schema.js';
import { conflict, notFound } from '../lib/errors.js';
import { clearClientUploads } from './sms.service.js';

export interface DeleteClientResult extends AdminDeleteClientResponse {
  deletedSessionIds: string[];
}

export async function getClientDeleteSummary(
  db: Database,
  clientId: number,
): Promise<AdminClientDeleteSummaryDto> {
  const [client] = await db
    .select()
    .from(clients)
    .where(eq(clients.id, clientId))
    .limit(1);

  if (!client) {
    throw notFound('Клиент не найден');
  }

  const [
    usersCountRes,
    assignedNumbersRows,
    campaignsCountRes,
    outgoingCountRes,
    incomingCountRes,
    txCountRes,
    eventsCountRes,
    sessionsCountRes,
  ] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(clientUsers)
      .where(eq(clientUsers.clientId, clientId)),
    db
      .select({ phoneNumber: clientNumbers.phoneNumber })
      .from(clientNumbers)
      .where(and(eq(clientNumbers.clientId, clientId), isNull(clientNumbers.unassignedAt))),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(campaigns)
      .where(eq(campaigns.clientId, clientId)),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(outgoingMessages)
      .where(eq(outgoingMessages.clientId, clientId)),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(incomingMessages)
      .where(eq(incomingMessages.clientId, clientId)),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(balanceTransactions)
      .where(eq(balanceTransactions.clientId, clientId)),
    db.execute(sql`
      SELECT COUNT(*)::int AS count
      FROM sms_procedure_events
      WHERE outgoing_message_id IN (SELECT id FROM outgoing_messages WHERE client_id = ${clientId})
         OR incoming_message_id IN (SELECT id FROM incoming_messages WHERE client_id = ${clientId})
    `),
    db.execute(sql`
      SELECT COUNT(*)::int AS count
      FROM sessions
      WHERE actor_type = 'client'
        AND actor_id IN (SELECT id FROM client_users WHERE client_id = ${clientId})
        AND expires_at > NOW()
    `),
  ]);

  return {
    clientId: client.id,
    companyName: client.companyName,
    contactName: client.contactName,
    balanceKopeks: Number(client.balanceKopeks),
    heldKopeks: Number(client.heldKopeks),
    usersCount: Number(usersCountRes[0]?.count ?? 0),
    assignedNumbers: assignedNumbersRows.map((r) => r.phoneNumber),
    campaignsCount: Number(campaignsCountRes[0]?.count ?? 0),
    outgoingMessagesCount: Number(outgoingCountRes[0]?.count ?? 0),
    incomingMessagesCount: Number(incomingCountRes[0]?.count ?? 0),
    balanceTransactionsCount: Number(txCountRes[0]?.count ?? 0),
    procedureEventsCount: Number(
      (eventsCountRes.rows[0] as { count?: number | string } | undefined)?.count ?? 0,
    ),
    activeSessionsCount: Number(
      (sessionsCountRes.rows[0] as { count?: number | string } | undefined)?.count ?? 0,
    ),
  };
}

/**
 * Permanently and atomically deletes a client and ALL associated records:
 * - active & expired client sessions (including admin impersonation sessions)
 * - admin audit logs targeting the client or its users
 * - SMS procedure events & related provider webhook logs
 * - pg-boss queue / archive jobs for the client's outgoing messages
 * - balance transactions (full billing ledger)
 * - outgoing & incoming SMS messages and bulk campaigns
 * - client number assignments (numbers remain in shared runexis_numbers pool and become free)
 * - client users and the client account itself
 * - any in-memory parsed XLSX uploads for the client
 */
export async function deleteClientCompletely(
  db: Database,
  clientId: number,
): Promise<DeleteClientResult> {
  const txResult = await db.transaction(async (tx) => {
    // Lock client row first to serialize against concurrent sends, billing captures/releases, etc.
    const lockRes = await tx.execute(sql`
      SELECT id, company_name
      FROM clients
      WHERE id = ${clientId}
      FOR UPDATE
    `);

    const clientRow = lockRes.rows[0] as
      | { id: number | string; company_name: string }
      | undefined;

    if (!clientRow) {
      throw notFound('Клиент не найден');
    }

    // Lock all queued/sending outgoing SMS rows FOR UPDATE (following canonical clients -> outgoing_messages lock order)
    // so concurrent send workers cannot claim & dispatch a queued message while the client is being deleted.
    const activeMsgsRes = await tx.execute(sql`
      SELECT status
      FROM outgoing_messages
      WHERE client_id = ${clientId}
        AND status IN ('queued', 'sending')
      FOR UPDATE
    `);
    const hasSending = (activeMsgsRes.rows as Array<{ status?: string }>).some(
      (row) => row.status === 'sending',
    );
    if (hasSending) {
      throw conflict(
        'Нельзя удалить клиента пока есть SMS в процессе отправки. Подождите несколько секунд и повторите.',
      );
    }

    // 1. Delete all client sessions (regular + admin impersonation)
    const deletedSessionsRes = await tx.execute(sql`
      DELETE FROM sessions
      WHERE actor_type = 'client'
        AND actor_id IN (SELECT id FROM client_users WHERE client_id = ${clientId})
      RETURNING id
    `);
    const deletedSessionIds = (deletedSessionsRes.rows as Array<{ id: string }>).map((r) => r.id);

    // 2. Delete admin audit logs linked to this client or its users
    const deletedAuditRes = await tx.execute(sql`
      DELETE FROM admin_audit_logs
      WHERE target_client_id = ${clientId}
         OR target_client_user_id IN (SELECT id FROM client_users WHERE client_id = ${clientId})
    `);
    const auditLogs = deletedAuditRes.rowCount ?? 0;

    // 3. Delete all SMS procedure events (linked via FK or provider_message_id)
    const deletedEventsRes = await tx.execute(sql`
      DELETE FROM sms_procedure_events
      WHERE outgoing_message_id IN (SELECT id FROM outgoing_messages WHERE client_id = ${clientId})
         OR incoming_message_id IN (SELECT id FROM incoming_messages WHERE client_id = ${clientId})
         OR provider_message_id IN (
              SELECT provider_message_id
              FROM outgoing_messages
              WHERE client_id = ${clientId} AND provider_message_id IS NOT NULL
              UNION
              SELECT provider_message_id
              FROM incoming_messages
              WHERE client_id = ${clientId} AND provider_message_id IS NOT NULL
            )
    `);
    const procedureEvents = deletedEventsRes.rowCount ?? 0;

    // 4. Safely delete raw provider webhook logs belonging EXCLUSIVELY to this client
    // (never delete shared batch webhook logs containing provider_message_ids of other clients)
    const deletedWebhooksRes = await tx.execute(sql`
      WITH client_pids AS (
        SELECT DISTINCT provider_message_id AS pid
        FROM (
          SELECT provider_message_id
          FROM outgoing_messages
          WHERE client_id = ${clientId}
            AND provider_message_id IS NOT NULL
            AND length(provider_message_id) >= 4
          UNION
          SELECT provider_message_id
          FROM incoming_messages
          WHERE client_id = ${clientId}
            AND provider_message_id IS NOT NULL
            AND length(provider_message_id) >= 4
        ) s
      ),
      client_pid_arr AS (
        SELECT COALESCE(ARRAY_AGG(pid::text), ARRAY[]::text[]) AS arr
        FROM client_pids
      )
      DELETE FROM provider_webhook_logs pwl
      USING client_pid_arr cpa
      WHERE cardinality(cpa.arr) > 0
        AND (
          (
            cardinality(pwl.provider_message_ids) > 0
            AND pwl.provider_message_ids <@ cpa.arr
          )
          OR (
            cardinality(pwl.provider_message_ids) = 0
            AND EXISTS (
              SELECT 1
              FROM client_pids cp
              WHERE length(cp.pid) >= 8
                AND strpos(pwl.raw_body, cp.pid) > 0
            )
            AND NOT EXISTS (
              SELECT 1
              FROM outgoing_messages other_om
              WHERE other_om.client_id <> ${clientId}
                AND other_om.provider_message_id IS NOT NULL
                AND length(other_om.provider_message_id) >= 8
                AND strpos(pwl.raw_body, other_om.provider_message_id) > 0
            )
          )
        )
    `);
    const webhookLogs = deletedWebhooksRes.rowCount ?? 0;

    // 5. Delete pg-boss queue and archive jobs for this client's outgoing messages (if pgboss schema exists)
    let queueJobs = 0;
    const bossCheckRes = await tx.execute(sql`
      SELECT
        to_regclass('pgboss.job')::text AS job_tbl,
        to_regclass('pgboss.archive')::text AS archive_tbl
    `);
    const bossCheck = bossCheckRes.rows[0] as
      | { job_tbl: string | null; archive_tbl: string | null }
      | undefined;

    if (bossCheck?.job_tbl) {
      const delJobs = await tx.execute(sql`
        DELETE FROM pgboss.job
        WHERE (
          name = 'sms.send'
          AND COALESCE(singleton_key, data->>'messageId') IN (
            SELECT id::text FROM outgoing_messages WHERE client_id = ${clientId}
          )
        ) OR (
          name = 'sms.reconcile-sent'
          AND COALESCE(singleton_key, data->>'outgoingMessageId') IN (
            SELECT id::text FROM outgoing_messages WHERE client_id = ${clientId}
          )
        )
      `);
      queueJobs += delJobs.rowCount ?? 0;
    }

    if (bossCheck?.archive_tbl) {
      const delArchive = await tx.execute(sql`
        DELETE FROM pgboss.archive
        WHERE (
          name = 'sms.send'
          AND COALESCE(singleton_key, data->>'messageId') IN (
            SELECT id::text FROM outgoing_messages WHERE client_id = ${clientId}
          )
        ) OR (
          name = 'sms.reconcile-sent'
          AND COALESCE(singleton_key, data->>'outgoingMessageId') IN (
            SELECT id::text FROM outgoing_messages WHERE client_id = ${clientId}
          )
        )
      `);
      queueJobs += delArchive.rowCount ?? 0;
    }

    // 6. Delete all billing transactions (ledger)
    const deletedTxRes = await tx.execute(sql`
      DELETE FROM balance_transactions WHERE client_id = ${clientId}
    `);
    const balanceTransactionsCount = deletedTxRes.rowCount ?? 0;

    // 7. Delete all outgoing & incoming messages and bulk campaigns
    const deletedOutgoingRes = await tx.execute(sql`
      DELETE FROM outgoing_messages WHERE client_id = ${clientId}
    `);
    const outgoingMessagesCount = deletedOutgoingRes.rowCount ?? 0;

    const deletedIncomingRes = await tx.execute(sql`
      DELETE FROM incoming_messages WHERE client_id = ${clientId}
    `);
    const incomingMessagesCount = deletedIncomingRes.rowCount ?? 0;

    const deletedCampaignsRes = await tx.execute(sql`
      DELETE FROM campaigns WHERE client_id = ${clientId}
    `);
    const campaignsCount = deletedCampaignsRes.rowCount ?? 0;

    // 8. Delete all number assignments (frees assigned numbers in runexis_numbers)
    const deletedNumbersRes = await tx.execute(sql`
      DELETE FROM client_numbers WHERE client_id = ${clientId}
    `);
    const clientNumbersCount = deletedNumbersRes.rowCount ?? 0;

    // 9. Delete client users and the client itself
    const deletedUsersRes = await tx.execute(sql`
      DELETE FROM client_users WHERE client_id = ${clientId}
    `);
    const usersCount = deletedUsersRes.rowCount ?? 0;

    await tx.delete(clients).where(eq(clients.id, clientId));

    return {
      companyName: clientRow.company_name,
      deletedSessionIds,
      deleted: {
        users: usersCount,
        sessions: deletedSessionIds.length,
        clientNumbers: clientNumbersCount,
        campaigns: campaignsCount,
        outgoingMessages: outgoingMessagesCount,
        incomingMessages: incomingMessagesCount,
        balanceTransactions: balanceTransactionsCount,
        procedureEvents,
        webhookLogs,
        auditLogs,
        queueJobs,
      },
    };
  });

  // 10. Purge any in-memory uploaded XLSX files for this client
  const uploads = clearClientUploads(clientId);

  return {
    ok: true,
    deletedClientId: clientId,
    companyName: txResult.companyName,
    deletedSessionIds: txResult.deletedSessionIds,
    deleted: {
      ...txResult.deleted,
      uploads,
    },
  };
}
