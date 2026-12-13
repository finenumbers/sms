import { eq } from 'drizzle-orm';
import { getConfig } from '../config.js';
import { encryptSecret, generateRandomToken, hashPassword } from '../lib/crypto.js';
import { validateRunexisBaseUrl } from '../services/settings.service.js';
import { getDb, type Database } from './client.js';
import { admins, systemSettings } from './schema.js';

export async function seedDatabase(db: Database = getDb()): Promise<void> {
  const cfg = getConfig();

  // 1. Default admin (bootstrap only when admins table is completely empty)
  const anyAdmin = await db
    .select({ id: admins.id, email: admins.email })
    .from(admins)
    .limit(1);

  const normalizedAdminEmail = cfg.ADMIN_EMAIL.toLowerCase();
  if (anyAdmin.length === 0) {
    const passwordHash = await hashPassword(cfg.ADMIN_PASSWORD);
    await db
      .insert(admins)
      .values({
        email: normalizedAdminEmail,
        passwordHash,
        fullName: cfg.ADMIN_FULL_NAME,
        isActive: true,
      })
      .onConflictDoNothing({ target: admins.email });
  } else {
    const matchingAdmin = await db
      .select({ id: admins.id })
      .from(admins)
      .where(eq(admins.email, normalizedAdminEmail))
      .limit(1);
    if (matchingAdmin.length === 0) {
      console.info(
        `[seed] Admins table is already initialized; skipping creation of ADMIN_EMAIL=${normalizedAdminEmail} to avoid shadow admin accounts.`,
      );
    }
  }

  // 2. System settings singleton (idempotent — preserves existing credentials)
  const existingSettings = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.id, 1))
    .limit(1);

  if (existingSettings.length === 0) {
    const validatedUrl = await validateRunexisBaseUrl(cfg.RUNEXIS_BASE_URL, {
      strict: cfg.NODE_ENV !== 'test',
      resolveDns: false,
    });
    const encryptedPass = cfg.RUNEXIS_PASSWORD ? encryptSecret(cfg.RUNEXIS_PASSWORD) : null;
    const webhookSecret = cfg.WEBHOOK_SECRET || generateRandomToken(24);
    await db
      .insert(systemSettings)
      .values({
        id: 1,
        runexisBaseUrl: validatedUrl.normalized,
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
