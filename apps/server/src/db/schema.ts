import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

export const admins = pgTable('admins', {
  id: serial('id').primaryKey(),
  email: varchar('email', { length: 255 }).notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  fullName: varchar('full_name', { length: 255 }).notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const tariffs = pgTable(
  'tariffs',
  {
    id: serial('id').primaryKey(),
    name: varchar('name', { length: 255 }).notNull(),
    priceRuKopeks: integer('price_ru_kopeks').notNull(),
    priceIntlKopeks: integer('price_intl_kopeks'),
    allowIntl: boolean('allow_intl').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('tariffs_price_ru_kopeks_check', sql`${table.priceRuKopeks} >= 0`),
    check(
      'tariffs_price_intl_kopeks_check',
      sql`${table.priceIntlKopeks} IS NULL OR ${table.priceIntlKopeks} >= 0`,
    ),
  ],
);

export const clients = pgTable(
  'clients',
  {
    id: serial('id').primaryKey(),
    companyName: varchar('company_name', { length: 255 }).notNull(),
    contactName: varchar('contact_name', { length: 255 }).notNull(),
    tariffId: integer('tariff_id')
      .notNull()
      .references(() => tariffs.id),
    balanceKopeks: bigint('balance_kopeks', { mode: 'number' }).notNull().default(0),
    heldKopeks: bigint('held_kopeks', { mode: 'number' }).notNull().default(0),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('clients_held_kopeks_non_negative', sql`${table.heldKopeks} >= 0`),
    index('idx_clients_tariff_id').on(table.tariffId),
  ],
);

export const clientUsers = pgTable(
  'client_users',
  {
    id: serial('id').primaryKey(),
    clientId: integer('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'cascade' }),
    email: varchar('email', { length: 255 }).notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    fullName: varchar('full_name', { length: 255 }).notNull(),
    isActive: boolean('is_active').notNull().default(true),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_client_users_client_id').on(table.clientId)],
);

export const sessions = pgTable(
  'sessions',
  {
    id: varchar('id', { length: 128 }).primaryKey(),
    actorType: varchar('actor_type', { length: 16 }).notNull().$type<'admin' | 'client'>(),
    actorId: integer('actor_id').notNull(),
    csrfToken: varchar('csrf_token', { length: 128 }).notNull(),
    impersonatedByAdminId: integer('impersonated_by_admin_id').references(() => admins.id, {
      onDelete: 'cascade',
    }),
    impersonatorSessionId: varchar('impersonator_session_id', { length: 128 }).references(
      (): AnyPgColumn => sessions.id,
      { onDelete: 'cascade' },
    ),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('sessions_actor_type_check', sql`${table.actorType} IN ('admin', 'client')`),
    index('idx_sessions_actor').on(table.actorType, table.actorId),
    index('idx_sessions_expires_at').on(table.expiresAt),
    index('idx_sessions_impersonator')
      .on(table.impersonatorSessionId)
      .where(sql`${table.impersonatorSessionId} IS NOT NULL`),
  ],
);

export const adminAuditLogs = pgTable(
  'admin_audit_logs',
  {
    id: serial('id').primaryKey(),
    adminId: integer('admin_id').references(() => admins.id, { onDelete: 'set null' }),
    action: varchar('action', { length: 64 }).notNull(),
    targetClientId: integer('target_client_id').references(() => clients.id, {
      onDelete: 'set null',
    }),
    targetClientUserId: integer('target_client_user_id').references(() => clientUsers.id, {
      onDelete: 'set null',
    }),
    ipAddress: varchar('ip_address', { length: 128 }),
    userAgent: text('user_agent'),
    details: jsonb('details').$type<Record<string, unknown>>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_admin_audit_logs_created').on(table.createdAt.desc())],
);

export const runexisNumbers = pgTable('runexis_numbers', {
  phoneNumber: varchar('phone_number', { length: 20 }).primaryKey(),
  regionCode: varchar('region_code', { length: 10 }).notNull().default(''),
  regionName: varchar('region_name', { length: 255 }).notNull().default(''),
  cityName: varchar('city_name', { length: 255 }).notNull().default(''),
  blockStatus: varchar('block_status', { length: 32 }).notNull().default('active'),
  dataStatus: varchar('data_status', { length: 64 }).notNull().default('ok'),
  smsIn: boolean('sms_in').notNull().default(false),
  smsDomOut: boolean('sms_dom_out').notNull().default(false),
  smsIntOut: boolean('sms_int_out').notNull().default(false),
  smsInMass: boolean('sms_in_mass').notNull().default(false),
  rawMeta: jsonb('raw_meta').$type<Record<string, unknown>>(),
  lastSyncedAt: timestamp('last_synced_at', { withTimezone: true }).notNull().defaultNow(),
});

export const clientNumbers = pgTable(
  'client_numbers',
  {
    id: serial('id').primaryKey(),
    clientId: integer('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'cascade' }),
    phoneNumber: varchar('phone_number', { length: 20 })
      .notNull()
      .references(() => runexisNumbers.phoneNumber),
    assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow(),
    unassignedAt: timestamp('unassigned_at', { withTimezone: true }),
  },
  (table) => [
    uniqueIndex('uq_client_numbers_active_phone')
      .on(table.phoneNumber)
      .where(sql`${table.unassignedAt} IS NULL`),
    index('idx_client_numbers_client_id').on(table.clientId),
  ],
);

export const campaigns = pgTable(
  'campaigns',
  {
    id: serial('id').primaryKey(),
    clientId: integer('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'cascade' }),
    senderNumber: varchar('sender_number', { length: 20 }).notNull(),
    name: varchar('name', { length: 255 }).notNull(),
    templateText: text('template_text').notNull(),
    sourceFilename: varchar('source_filename', { length: 255 }).notNull().default(''),
    status: varchar('status', { length: 32 })
      .notNull()
      .default('processing')
      .$type<'processing' | 'completed' | 'partial' | 'cancelled'>(),
    totalRows: integer('total_rows').notNull().default(0),
    validRows: integer('valid_rows').notNull().default(0),
    skippedRows: integer('skipped_rows').notNull().default(0),
    totalPduEstimated: integer('total_pdu_estimated').notNull().default(0),
    estimatedCostKopeks: bigint('estimated_cost_kopeks', { mode: 'number' }).notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    check(
      'campaigns_status_check',
      sql`${table.status} IN ('processing', 'completed', 'partial', 'cancelled')`,
    ),
    index('idx_campaigns_client_created_id').on(
      table.clientId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('idx_campaigns_processing')
      .on(table.id)
      .where(sql`${table.status} = 'processing'`),
  ],
);

export const campaignSourceFiles = pgTable('campaign_source_files', {
  campaignId: integer('campaign_id')
    .primaryKey()
    .references(() => campaigns.id, { onDelete: 'cascade' }),
  filename: varchar('filename', { length: 255 }).notNull().default(''),
  fileData: bytea('file_data').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const outgoingMessages = pgTable(
  'outgoing_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    clientId: integer('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'cascade' }),
    campaignId: integer('campaign_id').references(() => campaigns.id, { onDelete: 'set null' }),
    senderNumber: varchar('sender_number', { length: 20 }).notNull(),
    recipientNumber: varchar('recipient_number', { length: 20 }).notNull(),
    recipientOperator: text('recipient_operator'),
    recipientGar: text('recipient_gar'),
    text: text('text').notNull(),
    direction: varchar('direction', { length: 16 }).notNull().$type<'ru' | 'intl'>(),
    estimatedPdu: integer('estimated_pdu').notNull(),
    actualPdu: integer('actual_pdu'),
    pricePerPduKopeks: integer('price_per_pdu_kopeks').notNull(),
    heldKopeks: bigint('held_kopeks', { mode: 'number' }).notNull().default(0),
    chargedKopeks: bigint('charged_kopeks', { mode: 'number' }).notNull().default(0),
    providerMessageId: varchar('provider_message_id', { length: 128 }).unique(),
    providerSent: boolean('provider_sent'),
    providerDelivered: boolean('provider_delivered'),
    status: varchar('status', { length: 24 })
      .notNull()
      .default('queued')
      .$type<'queued' | 'sending' | 'sent' | 'delivered' | 'failed' | 'expired'>(),
    billingStatus: varchar('billing_status', { length: 24 })
      .notNull()
      .default('held')
      .$type<'held' | 'captured' | 'released'>(),
    clientErrorMessage: text('client_error_message'),
    providerErrorRaw: text('provider_error_raw'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('outgoing_messages_direction_check', sql`${table.direction} IN ('ru', 'intl')`),
    check('outgoing_messages_estimated_pdu_check', sql`${table.estimatedPdu} >= 1`),
    check(
      'outgoing_messages_actual_pdu_check',
      sql`${table.actualPdu} IS NULL OR ${table.actualPdu} >= 1`,
    ),
    check('outgoing_messages_price_per_pdu_check', sql`${table.pricePerPduKopeks} >= 0`),
    check('outgoing_messages_held_kopeks_check', sql`${table.heldKopeks} >= 0`),
    check('outgoing_messages_charged_kopeks_check', sql`${table.chargedKopeks} >= 0`),
    check(
      'outgoing_messages_status_check',
      sql`${table.status} IN ('queued', 'sending', 'sent', 'delivered', 'failed', 'expired')`,
    ),
    check(
      'outgoing_messages_billing_status_check',
      sql`${table.billingStatus} IN ('held', 'captured', 'released')`,
    ),
    index('idx_outgoing_client_created_id').on(
      table.clientId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('idx_outgoing_created_id').on(table.createdAt.desc(), table.id.desc()),
    index('idx_outgoing_campaign_status').on(table.campaignId, table.status),
    index('idx_outgoing_status_expires').on(table.status, table.billingStatus, table.expiresAt),
    index('idx_outgoing_held_provider_id')
      .on(table.providerMessageId, table.createdAt)
      .where(sql`${table.billingStatus} = 'held' AND ${table.providerMessageId} IS NOT NULL`),
  ],
);

export const incomingMessages = pgTable(
  'incoming_messages',
  {
    id: serial('id').primaryKey(),
    clientId: integer('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'cascade' }),
    providerMessageId: varchar('provider_message_id', { length: 128 }).notNull().unique(),
    senderNumber: varchar('sender_number', { length: 32 }).notNull(),
    receiverNumber: varchar('receiver_number', { length: 20 }).notNull(),
    text: text('text').notNull(),
    pdu: integer('pdu').notNull().default(1),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_incoming_client_received_id').on(
      table.clientId,
      table.receivedAt.desc(),
      table.id.desc(),
    ),
    index('idx_incoming_received_id').on(table.receivedAt.desc(), table.id.desc()),
    index('idx_incoming_receiver').on(table.receiverNumber),
  ],
);

export const balanceTransactions = pgTable(
  'balance_transactions',
  {
    id: serial('id').primaryKey(),
    clientId: integer('client_id')
      .notNull()
      .references(() => clients.id, { onDelete: 'cascade' }),
    outgoingMessageId: uuid('outgoing_message_id').references(() => outgoingMessages.id, {
      onDelete: 'set null',
    }),
    txType: varchar('tx_type', { length: 24 })
      .notNull()
      .$type<'topup' | 'adjustment' | 'hold' | 'hold_adjust' | 'capture' | 'release'>(),
    amountKopeks: bigint('amount_kopeks', { mode: 'number' }).notNull(),
    balanceAfterKopeks: bigint('balance_after_kopeks', { mode: 'number' }).notNull(),
    heldAfterKopeks: bigint('held_after_kopeks', { mode: 'number' }).notNull(),
    comment: text('comment').notNull().default(''),
    createdByAdminId: integer('created_by_admin_id').references(() => admins.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'balance_transactions_tx_type_check',
      sql`${table.txType} IN ('topup', 'adjustment', 'hold', 'hold_adjust', 'capture', 'release')`,
    ),
    uniqueIndex('uq_balance_tx_msg_type')
      .on(table.outgoingMessageId, table.txType)
      .where(
        sql`${table.outgoingMessageId} IS NOT NULL AND ${table.txType} IN ('hold', 'capture', 'release')`,
      ),
    index('idx_balance_tx_outgoing_msg_id').on(table.outgoingMessageId),
    index('idx_balance_tx_client_created_id').on(
      table.clientId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index('idx_balance_tx_created_id').on(table.createdAt.desc(), table.id.desc()),
  ],
);

export const systemSettings = pgTable(
  'system_settings',
  {
    id: integer('id').primaryKey().default(1),
    runexisBaseUrl: text('runexis_base_url').notNull().default('https://didapi.runexis.ru'),
    runexisEmail: varchar('runexis_email', { length: 255 }).notNull().default(''),
    runexisPasswordEncrypted: text('runexis_password_encrypted'),
    dlrTtlHours: integer('dlr_ttl_hours').notNull().default(48),
    sendRatePerSec: integer('send_rate_per_sec').notNull().default(10),
    maxXlsxRows: integer('max_xlsx_rows').notNull().default(10000),
    maxSmsPdu: integer('max_sms_pdu').notNull().default(10),
    pollIntervalSec: integer('poll_interval_sec').notNull().default(20),
    numbersSyncIntervalMin: integer('numbers_sync_interval_min').notNull().default(60),
    publicBaseUrl: text('public_base_url').notNull().default(''),
    webhookSecret: varchar('webhook_secret', { length: 128 }).notNull().default(''),
    lastNumbersSyncAt: timestamp('last_numbers_sync_at', { withTimezone: true }),
    lastStatsSyncAt: timestamp('last_stats_sync_at', { withTimezone: true }),
    lastTtlCheckAt: timestamp('last_ttl_check_at', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('system_settings_id_check', sql`${table.id} = 1`),
    check('system_settings_dlr_ttl_hours_check', sql`${table.dlrTtlHours} BETWEEN 1 AND 168`),
    check('system_settings_send_rate_per_sec_check', sql`${table.sendRatePerSec} BETWEEN 1 AND 100`),
    check('system_settings_max_xlsx_rows_check', sql`${table.maxXlsxRows} BETWEEN 10 AND 100000`),
    check('system_settings_max_sms_pdu_check', sql`${table.maxSmsPdu} BETWEEN 1 AND 20`),
    check('system_settings_poll_interval_sec_check', sql`${table.pollIntervalSec} BETWEEN 5 AND 300`),
    check(
      'system_settings_numbers_sync_interval_min_check',
      sql`${table.numbersSyncIntervalMin} BETWEEN 5 AND 1440`,
    ),
  ],
);

export const providerWebhookLogs = pgTable(
  'provider_webhook_logs',
  {
    id: serial('id').primaryKey(),
    hookType: varchar('hook_type', { length: 24 }).notNull().$type<'delivery' | 'inbound'>(),
    method: varchar('method', { length: 16 }).notNull(),
    path: text('path').notNull(),
    headers: jsonb('headers').$type<Record<string, unknown>>(),
    rawBody: text('raw_body').notNull().default(''),
    parsedPayload: jsonb('parsed_payload').$type<unknown>(),
    providerMessageIds: text('provider_message_ids')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    processed: boolean('processed').notNull().default(false),
    processNote: text('process_note'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'provider_webhook_logs_hook_type_check',
      sql`${table.hookType} IN ('delivery', 'inbound')`,
    ),
    index('idx_webhook_logs_received_id').on(table.receivedAt.desc(), table.id.desc()),
    index('idx_webhook_logs_provider_msg_ids').using('gin', table.providerMessageIds),
  ],
);

export const smsProcedureEvents = pgTable(
  'sms_procedure_events',
  {
    id: serial('id').primaryKey(),
    direction: varchar('direction', { length: 16 }).notNull().$type<'outgoing' | 'incoming'>(),
    outgoingMessageId: uuid('outgoing_message_id').references(() => outgoingMessages.id, {
      onDelete: 'cascade',
    }),
    incomingMessageId: integer('incoming_message_id').references(() => incomingMessages.id, {
      onDelete: 'cascade',
    }),
    providerMessageId: varchar('provider_message_id', { length: 128 }),
    eventType: varchar('event_type', { length: 48 }).notNull(),
    source: varchar('source', { length: 32 }).notNull(),
    statusSummary: text('status_summary').notNull().default(''),
    rawPayload: jsonb('raw_payload').$type<unknown>(),
    rawText: text('raw_text'),
    extraFields: jsonb('extra_fields').$type<Record<string, unknown> | null>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'sms_procedure_events_direction_check',
      sql`${table.direction} IN ('outgoing', 'incoming')`,
    ),
    index('idx_sms_proc_events_outgoing').on(table.outgoingMessageId, table.createdAt.desc()),
    index('idx_sms_proc_events_incoming').on(table.incomingMessageId, table.createdAt.desc()),
    index('idx_sms_proc_events_provider_id').on(table.providerMessageId),
  ],
);

export const pstnRangeCache = pgTable(
  'pstn_range_cache',
  {
    abc: varchar('abc', { length: 3 }).notNull(),
    rangeStart: integer('range_start').notNull(),
    rangeEnd: integer('range_end').notNull(),
    operator: text('operator').notNull(),
    garTerritory: text('gar_territory').notNull().default(''),
    fetchedAt: timestamp('fetched_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.abc, table.rangeStart, table.rangeEnd] })],
);

export const schemaMigrations = pgTable('schema_migrations', {
  id: varchar('id', { length: 128 }).primaryKey(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
});

export type AdminRow = typeof admins.$inferSelect;
export type TariffRow = typeof tariffs.$inferSelect;
export type ClientRow = typeof clients.$inferSelect;
export type ClientUserRow = typeof clientUsers.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;
export type RunexisNumberRow = typeof runexisNumbers.$inferSelect;
export type ClientNumberRow = typeof clientNumbers.$inferSelect;
export type CampaignRow = typeof campaigns.$inferSelect;
export type OutgoingMessageRow = typeof outgoingMessages.$inferSelect;
export type IncomingMessageRow = typeof incomingMessages.$inferSelect;
export type BalanceTransactionRow = typeof balanceTransactions.$inferSelect;
export type SystemSettingsRow = typeof systemSettings.$inferSelect;
export type ProviderWebhookLogRow = typeof providerWebhookLogs.$inferSelect;
export type SmsProcedureEventRow = typeof smsProcedureEvents.$inferSelect;
export type AdminAuditLogRow = typeof adminAuditLogs.$inferSelect;
