import { eq } from 'drizzle-orm';
import { getConfig } from '../config.js';
import { encryptSecret, generateRandomToken, hashPassword } from '../lib/crypto.js';
import { getDb, type Database } from './client.js';
import { admins, systemSettings } from './schema.js';

export async function seedDatabase(db: Database = getDb()): Promise<void> {
  const cfg = getConfig();

  // 1. Default admin (idempotent)
  const existingAdmin = await db
    .select()
    .from(admins)
    .where(eq(admins.email, cfg.ADMIN_EMAIL.toLowerCase()))
    .limit(1);

  if (existingAdmin.length === 0) {
    const passwordHash = await hashPassword(cfg.ADMIN_PASSWORD);
    await db
      .insert(admins)
      .values({
        email: cfg.ADMIN_EMAIL.toLowerCase(),
        passwordHash,
        fullName: cfg.ADMIN_FULL_NAME,
        isActive: true,
      })
      .onConflictDoNothing({ target: admins.email });
  }

  // 2. System settings singleton (idempotent — preserves existing credentials)
  const existingSettings = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.id, 1))
    .limit(1);

  if (existingSettings.length === 0) {
    const encryptedPass = cfg.RUNEXIS_PASSWORD ? encryptSecret(cfg.RUNEXIS_PASSWORD) : null;
    const webhookSecret = cfg.WEBHOOK_SECRET || generateRandomToken(24);
    await db
      .insert(systemSettings)
      .values({
        id: 1,
        runexisBaseUrl: cfg.RUNEXIS_BASE_URL,
        runexisEmail: cfg.RUNEXIS_EMAIL,
        runexisPasswordEncrypted: encryptedPass,
        dlrTtlHours: cfg.DLR_TTL_HOURS,
        sendRatePerSec: cfg.SEND_RATE_PER_SEC,
        maxXlsxRows: cfg.MAX_XLSX_ROWS,
        maxSmsPdu: cfg.MAX_SMS_PDU,
        pollIntervalSec: cfg.POLL_INTERVAL_SEC,
        numbersSyncIntervalMin: cfg.NUMBERS_SYNC_INTERVAL_MIN,
        publicBaseUrl: cfg.PUBLIC_BASE_URL,
        webhookSecret,
      })
      .onConflictDoNothing({ target: systemSettings.id });
  }
}

const isMain = process.argv[1]?.endsWith('seed.ts') || process.argv[1]?.endsWith('seed.js');
if (isMain) {
  import('./migrate.js')
    .then(({ runMigrations }) => runMigrations())
    .then(() => seedDatabase())
    .then(() => {
      console.log('Database seeded successfully.');
      process.exit(0);
    })
    .catch((err) => {
      console.error('Seed failed:', err);
      process.exit(1);
    });
}
