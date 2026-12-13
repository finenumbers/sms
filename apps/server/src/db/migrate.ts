import type { Pool } from 'pg';
import { getPool } from './client.js';

const SCHEMA_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS admins (
  id SERIAL PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name VARCHAR(255) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tariffs (
  id SERIAL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  price_ru_kopeks INTEGER NOT NULL CHECK (price_ru_kopeks >= 0),
  price_intl_kopeks INTEGER CHECK (price_intl_kopeks IS NULL OR price_intl_kopeks >= 0),
  allow_intl BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS clients (
  id SERIAL PRIMARY KEY,
  company_name VARCHAR(255) NOT NULL,
  contact_name VARCHAR(255) NOT NULL,
  tariff_id INTEGER NOT NULL REFERENCES tariffs(id),
  balance_kopeks BIGINT NOT NULL DEFAULT 0,
  held_kopeks BIGINT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT clients_held_kopeks_non_negative CHECK (held_kopeks >= 0)
);
CREATE INDEX IF NOT EXISTS idx_clients_tariff_id ON clients(tariff_id);

CREATE TABLE IF NOT EXISTS client_users (
  id SERIAL PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  email VARCHAR(255) NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name VARCHAR(255) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_client_users_client_id ON client_users(client_id);

CREATE TABLE IF NOT EXISTS sessions (
  id VARCHAR(128) PRIMARY KEY,
  actor_type VARCHAR(16) NOT NULL CHECK (actor_type IN ('admin', 'client')),
  actor_id INTEGER NOT NULL,
  csrf_token VARCHAR(128) NOT NULL,
  impersonated_by_admin_id INTEGER REFERENCES admins(id) ON DELETE CASCADE,
  impersonator_session_id VARCHAR(128) REFERENCES sessions(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sessions_actor ON sessions(actor_type, actor_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS runexis_numbers (
  phone_number VARCHAR(20) PRIMARY KEY,
  region_code VARCHAR(10) NOT NULL DEFAULT '',
  region_name VARCHAR(255) NOT NULL DEFAULT '',
  city_name VARCHAR(255) NOT NULL DEFAULT '',
  block_status VARCHAR(32) NOT NULL DEFAULT 'active',
  data_status VARCHAR(64) NOT NULL DEFAULT 'ok',
  sms_in BOOLEAN NOT NULL DEFAULT FALSE,
  sms_dom_out BOOLEAN NOT NULL DEFAULT FALSE,
  sms_int_out BOOLEAN NOT NULL DEFAULT FALSE,
  sms_in_mass BOOLEAN NOT NULL DEFAULT FALSE,
  raw_meta JSONB,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS client_numbers (
  id SERIAL PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  phone_number VARCHAR(20) NOT NULL REFERENCES runexis_numbers(phone_number),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unassigned_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_client_numbers_active_phone
  ON client_numbers(phone_number)
  WHERE unassigned_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_client_numbers_client_id ON client_numbers(client_id);

CREATE TABLE IF NOT EXISTS campaigns (
  id SERIAL PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  sender_number VARCHAR(20) NOT NULL,
  name VARCHAR(255) NOT NULL,
  template_text TEXT NOT NULL,
  source_filename VARCHAR(255) NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'completed', 'partial', 'cancelled')),
  total_rows INTEGER NOT NULL DEFAULT 0,
  valid_rows INTEGER NOT NULL DEFAULT 0,
  skipped_rows INTEGER NOT NULL DEFAULT 0,
  total_pdu_estimated INTEGER NOT NULL DEFAULT 0,
  estimated_cost_kopeks BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_campaigns_client_created ON campaigns(client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_campaigns_client_created_id ON campaigns(client_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_campaigns_processing ON campaigns(id) WHERE status = 'processing';

CREATE TABLE IF NOT EXISTS outgoing_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL,
  sender_number VARCHAR(20) NOT NULL,
  recipient_number VARCHAR(20) NOT NULL,
  text TEXT NOT NULL,
  direction VARCHAR(16) NOT NULL CHECK (direction IN ('ru', 'intl')),
  estimated_pdu INTEGER NOT NULL CHECK (estimated_pdu >= 1),
  actual_pdu INTEGER CHECK (actual_pdu IS NULL OR actual_pdu >= 1),
  price_per_pdu_kopeks INTEGER NOT NULL CHECK (price_per_pdu_kopeks >= 0),
  held_kopeks BIGINT NOT NULL DEFAULT 0 CHECK (held_kopeks >= 0),
  charged_kopeks BIGINT NOT NULL DEFAULT 0 CHECK (charged_kopeks >= 0),
  provider_message_id VARCHAR(128) UNIQUE,
  provider_sent BOOLEAN,
  provider_delivered BOOLEAN,
  status VARCHAR(24) NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'delivered', 'failed', 'expired')),
  billing_status VARCHAR(24) NOT NULL DEFAULT 'held' CHECK (billing_status IN ('held', 'captured', 'released')),
  client_error_message TEXT,
  provider_error_raw TEXT,
  sent_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_outgoing_client_created ON outgoing_messages(client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_outgoing_client_created_id ON outgoing_messages(client_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_outgoing_created_id ON outgoing_messages(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_outgoing_campaign_status ON outgoing_messages(campaign_id, status);
CREATE INDEX IF NOT EXISTS idx_outgoing_status_expires ON outgoing_messages(status, billing_status, expires_at);
CREATE INDEX IF NOT EXISTS idx_outgoing_held_provider_id
  ON outgoing_messages(provider_message_id, created_at)
  WHERE billing_status = 'held' AND provider_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS incoming_messages (
  id SERIAL PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  provider_message_id VARCHAR(128) NOT NULL UNIQUE,
  sender_number VARCHAR(32) NOT NULL,
  receiver_number VARCHAR(20) NOT NULL,
  text TEXT NOT NULL,
  pdu INTEGER NOT NULL DEFAULT 1,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_incoming_client_received ON incoming_messages(client_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_incoming_client_received_id ON incoming_messages(client_id, received_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_incoming_received_id ON incoming_messages(received_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_incoming_receiver ON incoming_messages(receiver_number);

CREATE TABLE IF NOT EXISTS balance_transactions (
  id SERIAL PRIMARY KEY,
  client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  outgoing_message_id UUID REFERENCES outgoing_messages(id) ON DELETE SET NULL,
  tx_type VARCHAR(24) NOT NULL CHECK (tx_type IN ('topup', 'adjustment', 'hold', 'hold_adjust', 'capture', 'release')),
  amount_kopeks BIGINT NOT NULL,
  balance_after_kopeks BIGINT NOT NULL,
  held_after_kopeks BIGINT NOT NULL,
  comment TEXT NOT NULL DEFAULT '',
  created_by_admin_id INTEGER REFERENCES admins(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_balance_tx_msg_type
  ON balance_transactions(outgoing_message_id, tx_type)
  WHERE outgoing_message_id IS NOT NULL AND tx_type IN ('hold', 'capture', 'release');
CREATE INDEX IF NOT EXISTS idx_balance_tx_outgoing_msg_id ON balance_transactions(outgoing_message_id);
CREATE INDEX IF NOT EXISTS idx_balance_tx_client_created ON balance_transactions(client_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_balance_tx_client_created_id ON balance_transactions(client_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_balance_tx_created_id ON balance_transactions(created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS system_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  runexis_base_url TEXT NOT NULL DEFAULT 'https://didapi.runexis.ru',
  runexis_email VARCHAR(255) NOT NULL DEFAULT '',
  runexis_password_encrypted TEXT,
  dlr_ttl_hours INTEGER NOT NULL DEFAULT 48 CHECK (dlr_ttl_hours BETWEEN 1 AND 168),
  send_rate_per_sec INTEGER NOT NULL DEFAULT 10 CHECK (send_rate_per_sec BETWEEN 1 AND 100),
  max_xlsx_rows INTEGER NOT NULL DEFAULT 10000 CHECK (max_xlsx_rows BETWEEN 10 AND 100000),
  max_sms_pdu INTEGER NOT NULL DEFAULT 10 CHECK (max_sms_pdu BETWEEN 1 AND 20),
  poll_interval_sec INTEGER NOT NULL DEFAULT 20 CHECK (poll_interval_sec BETWEEN 5 AND 300),
  numbers_sync_interval_min INTEGER NOT NULL DEFAULT 60 CHECK (numbers_sync_interval_min BETWEEN 5 AND 1440),
  public_base_url TEXT NOT NULL DEFAULT '',
  webhook_secret VARCHAR(128) NOT NULL DEFAULT '',
  last_numbers_sync_at TIMESTAMPTZ,
  last_stats_sync_at TIMESTAMPTZ,
  last_ttl_check_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS provider_webhook_logs (
  id SERIAL PRIMARY KEY,
  hook_type VARCHAR(24) NOT NULL CHECK (hook_type IN ('delivery', 'inbound')),
  method VARCHAR(16) NOT NULL,
  path TEXT NOT NULL,
  headers JSONB,
  raw_body TEXT NOT NULL DEFAULT '',
  parsed_payload JSONB,
  provider_message_ids TEXT[] NOT NULL DEFAULT '{}',
  processed BOOLEAN NOT NULL DEFAULT FALSE,
  process_note TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_webhook_logs_received_at ON provider_webhook_logs(received_at DESC);
CREATE INDEX IF NOT EXISTS idx_webhook_logs_received_id ON provider_webhook_logs(received_at DESC, id DESC);

ALTER TABLE system_settings DROP COLUMN IF EXISTS runexis_mode;

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS impersonated_by_admin_id INTEGER REFERENCES admins(id) ON DELETE CASCADE;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS impersonator_session_id VARCHAR(128) REFERENCES sessions(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_sessions_impersonator ON sessions(impersonator_session_id) WHERE impersonator_session_id IS NOT NULL;

ALTER TABLE provider_webhook_logs ADD COLUMN IF NOT EXISTS provider_message_ids TEXT[] NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS idx_webhook_logs_provider_msg_ids ON provider_webhook_logs USING GIN (provider_message_ids);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id SERIAL PRIMARY KEY,
  admin_id INTEGER REFERENCES admins(id) ON DELETE SET NULL,
  action VARCHAR(64) NOT NULL,
  target_client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
  target_client_user_id INTEGER REFERENCES client_users(id) ON DELETE SET NULL,
  ip_address VARCHAR(128),
  user_agent TEXT,
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created ON admin_audit_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS sms_procedure_events (
  id SERIAL PRIMARY KEY,
  direction VARCHAR(16) NOT NULL CHECK (direction IN ('outgoing', 'incoming')),
  outgoing_message_id UUID REFERENCES outgoing_messages(id) ON DELETE CASCADE,
  incoming_message_id INTEGER REFERENCES incoming_messages(id) ON DELETE CASCADE,
  provider_message_id VARCHAR(128),
  event_type VARCHAR(48) NOT NULL,
  source VARCHAR(32) NOT NULL,
  status_summary TEXT NOT NULL DEFAULT '',
  raw_payload JSONB,
  raw_text TEXT,
  extra_fields JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sms_proc_events_outgoing ON sms_procedure_events(outgoing_message_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sms_proc_events_incoming ON sms_procedure_events(incoming_message_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sms_proc_events_provider_id ON sms_procedure_events(provider_message_id);

ALTER TABLE outgoing_messages ADD COLUMN IF NOT EXISTS recipient_operator TEXT;
ALTER TABLE outgoing_messages ADD COLUMN IF NOT EXISTS recipient_gar TEXT;

CREATE TABLE IF NOT EXISTS pstn_range_cache (
  abc VARCHAR(3) NOT NULL,
  range_start INTEGER NOT NULL,
  range_end INTEGER NOT NULL,
  operator TEXT NOT NULL,
  gar_territory TEXT NOT NULL DEFAULT '',
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (abc, range_start, range_end)
);
CREATE INDEX IF NOT EXISTS idx_pstn_range_cache_lookup
  ON pstn_range_cache (abc, range_start, range_end);

CREATE TABLE IF NOT EXISTS campaign_source_files (
  campaign_id INTEGER PRIMARY KEY REFERENCES campaigns(id) ON DELETE CASCADE,
  filename VARCHAR(255) NOT NULL DEFAULT '',
  file_data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  id VARCHAR(128) PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

const ONE_TIME_MIGRATIONS: Array<{ id: string; sql: string }> = [
  {
    id: '20261210_number_unnamed_campaigns',
    sql: `
      WITH numbered AS (
        SELECT
          id,
          ROW_NUMBER() OVER (PARTITION BY client_id ORDER BY created_at ASC, id ASC) AS seq_num
        FROM campaigns
      )
      UPDATE campaigns c
      SET name = numbered.seq_num::text
      FROM numbered
      WHERE c.id = numbered.id
        AND (
          trim(c.name) = ''
          OR (
            c.source_filename <> ''
            AND (
              c.name = c.source_filename
              OR c.name = 'Рассылка ' || c.source_filename
            )
          )
        );
    `,
  },
  {
    id: '20261213_drop_redundant_campaign_id_index',
    sql: `
      DROP INDEX IF EXISTS idx_outgoing_campaign_id;
    `,
  },
];

const MIGRATION_ADVISORY_LOCK_KEY = 728391045;

export async function runMigrations(pool: Pool = getPool()): Promise<void> {
  const client = await pool.connect();
  let lockAcquired = false;
  let destroyClient = false;
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
    lockAcquired = true;

    await client.query(SCHEMA_SQL);

    for (const migration of ONE_TIME_MIGRATIONS) {
      const existing = await client.query(
        'SELECT 1 FROM schema_migrations WHERE id = $1 LIMIT 1',
        [migration.id],
      );
      if ((existing.rowCount ?? 0) > 0) continue;

      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING',
          [migration.id],
        );
        await client.query('COMMIT');
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          destroyClient = true;
        }
        throw err;
      }
    }
  } finally {
    if (lockAcquired && !destroyClient) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
      } catch {
        // Teardown releases session-level advisory lock; never return a locked connection to the pool
        destroyClient = true;
      }
    }
    client.release(destroyClient);
  }
}

const isMain = process.argv[1]?.endsWith('migrate.ts') || process.argv[1]?.endsWith('migrate.js');
if (isMain) {
  runMigrations()
    .then(() => {
      console.log('Database schema bootstrapped successfully.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
