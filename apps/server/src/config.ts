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

let cachedConfig: AppConfig | null = null;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(env);
  cachedConfig = parsed;
  return parsed;
}

export function getConfig(): AppConfig {
  if (!cachedConfig) {
    return loadConfig(process.env);
  }
  return cachedConfig;
}
