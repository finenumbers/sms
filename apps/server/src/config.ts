import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  APP_VERSION: z.string().default('1.0.0'),

  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://finenumbers:finenumbers@localhost:5432/finenumbers_sms'),

  SESSION_SECRET: z
    .string()
    .min(8)
    .default('dev-session-secret-change-in-production-finenumbers'),
  APP_ENCRYPTION_KEY: z
    .string()
    .min(8)
    .default('dev-encryption-key-change-in-production-finenumbers'),

  COOKIE_SECURE: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),

  ADMIN_EMAIL: z.string().email().default('admin@finenumbers.com'),
  ADMIN_PASSWORD: z.string().min(6).default('Admin12345!'),
  ADMIN_FULL_NAME: z.string().default('Администратор'),

  RUNEXIS_BASE_URL: z.string().url().default('https://didapi.runexis.ru'),
  RUNEXIS_EMAIL: z.string().default(''),
  RUNEXIS_PASSWORD: z.string().default(''),

  PSTN_BASE_URL: z.string().url().default('https://pstn.finenumbers.com'),
  PSTN_API_KEY: z.string().default(''),
  PSTN_TIMEOUT_MS: z.coerce.number().int().min(500).max(15000).default(3500),
  PSTN_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== 'false' && v !== '0'),

  DLR_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(48),
  SEND_RATE_PER_SEC: z.coerce.number().int().min(1).max(100).default(10),
  MAX_XLSX_ROWS: z.coerce.number().int().min(10).max(100000).default(10000),
  MAX_SMS_PDU: z.coerce.number().int().min(1).max(20).default(10),
  POLL_INTERVAL_SEC: z.coerce.number().int().min(5).max(300).default(20),
  NUMBERS_SYNC_INTERVAL_MIN: z.coerce.number().int().min(5).max(1440).default(60),
  PUBLIC_BASE_URL: z.string().default(''),
  WEBHOOK_SECRET: z.string().default(''),

  ENABLE_WORKERS: z
    .string()
    .optional()
    .transform((v) => v !== 'false' && v !== '0'),
});

export type AppConfig = z.infer<typeof envSchema>;

const DEFAULT_SESSION_SECRET = 'dev-session-secret-change-in-production-finenumbers';
const DEFAULT_ENCRYPTION_KEY = 'dev-encryption-key-change-in-production-finenumbers';
const DEFAULT_ADMIN_PASSWORD = 'Admin12345!';

export function getInsecureProductionConfigWarnings(cfg: AppConfig): string[] {
  if (cfg.NODE_ENV !== 'production') return [];
  const warnings: string[] = [];

  if (
    cfg.SESSION_SECRET === DEFAULT_SESSION_SECRET ||
    /dev-|change-in-production/i.test(cfg.SESSION_SECRET)
  ) {
    warnings.push('SESSION_SECRET uses a default/development value');
  }
  if (
    cfg.APP_ENCRYPTION_KEY === DEFAULT_ENCRYPTION_KEY ||
    /dev-|change-in-production/i.test(cfg.APP_ENCRYPTION_KEY)
  ) {
    warnings.push('APP_ENCRYPTION_KEY uses a default/development value');
  }
  if (cfg.ADMIN_PASSWORD === DEFAULT_ADMIN_PASSWORD) {
    warnings.push('ADMIN_PASSWORD uses the default development password');
  }
  if (cfg.WEBHOOK_SECRET && /dev-/i.test(cfg.WEBHOOK_SECRET)) {
    warnings.push('WEBHOOK_SECRET uses a default/development value');
  }
  if (!cfg.COOKIE_SECURE) {
    warnings.push('COOKIE_SECURE is disabled (enable COOKIE_SECURE=true behind HTTPS)');
  }

  return warnings;
}

let cachedConfig: AppConfig | null = null;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(env);
  cachedConfig = parsed;

  const warnings = getInsecureProductionConfigWarnings(parsed);
  if (warnings.length > 0) {
    console.warn(
      `[SECURITY WARNING] Production server started with insecure/default configuration:\n - ${warnings.join('\n - ')}`,
    );
  }

  return parsed;
}

export function getConfig(): AppConfig {
  if (!cachedConfig) {
    return loadConfig(process.env);
  }
  return cachedConfig;
}
