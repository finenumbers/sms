import { z } from 'zod';

function parseEnvBoolDefaultTrue(raw?: string): boolean {
  if (raw === undefined) return true;
  const normalized = raw.trim().toLowerCase();
  return normalized !== 'false' && normalized !== '0' && normalized !== 'no' && normalized !== 'off';
}

function parseTrustProxy(raw?: string): boolean | number | string | string[] {
  if (raw === undefined || raw.trim() === '') return 1;
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'false' || lower === '0') return false;
  if (lower === 'true') return true;
  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    return Number.isSafeInteger(hops) && hops > 0 ? hops : false;
  }
  if (trimmed.includes(',')) {
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return trimmed;
}

const rawEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default('0.0.0.0'),
  APP_VERSION: z.string().default('1.0.0'),
  TRUST_PROXY: z
    .string()
    .optional()
    .transform((v) => parseTrustProxy(v)),

  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://finenumbers:finenumbers@localhost:5432/finenumbers_sms'),

  APP_ENCRYPTION_KEY: z
    .string()
    .min(8)
    .default('dev-encryption-key-change-in-production-finenumbers'),

  COOKIE_SECURE: z.string().optional(),

  ADMIN_EMAIL: z.string().email().max(255).default('admin@finenumbers.com'),
  ADMIN_PASSWORD: z.string().min(6).max(128).default('Admin12345!'),
  ADMIN_FULL_NAME: z.string().max(255).default('Администратор'),

  RUNEXIS_BASE_URL: z.string().url().default('https://didapi.runexis.ru'),
  RUNEXIS_EMAIL: z.string().max(255).default(''),
  RUNEXIS_PASSWORD: z.string().default(''),

  PSTN_BASE_URL: z.string().url().default('https://pstn.finenumbers.com'),
  PSTN_API_KEY: z.string().default(''),
  PSTN_TIMEOUT_MS: z.coerce.number().int().min(500).max(15000).default(3500),
  PSTN_ENABLED: z
    .string()
    .optional()
    .transform((v) => parseEnvBoolDefaultTrue(v)),

  DLR_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(48),
  SEND_RATE_PER_SEC: z.coerce.number().int().min(1).max(100).default(10),
  MAX_XLSX_ROWS: z.coerce.number().int().min(10).max(100000).default(10000),
  MAX_SMS_PDU: z.coerce.number().int().min(1).max(20).default(10),
  POLL_INTERVAL_SEC: z.coerce.number().int().min(5).max(300).default(20),
  NUMBERS_SYNC_INTERVAL_MIN: z.coerce.number().int().min(5).max(1440).default(60),
  PUBLIC_BASE_URL: z.string().default(''),
  WEBHOOK_SECRET: z.string().max(128).default(''),

  ENABLE_WORKERS: z
    .string()
    .optional()
    .transform((v) => parseEnvBoolDefaultTrue(v)),
});

const envSchema = rawEnvSchema.transform((data) => {
  const cookieSecureRaw = data.COOKIE_SECURE?.trim().toLowerCase();
  const cookieSecure =
    cookieSecureRaw === undefined || cookieSecureRaw === ''
      ? data.NODE_ENV === 'production'
      : cookieSecureRaw === 'true' || cookieSecureRaw === '1';

  return {
    ...data,
    COOKIE_SECURE: cookieSecure,
  };
});

export type AppConfig = z.infer<typeof envSchema>;

const DEFAULT_ENCRYPTION_KEY = 'dev-encryption-key-change-in-production-finenumbers';
const DEFAULT_ADMIN_PASSWORD = 'Admin12345!';

export function getFatalProductionConfigErrors(cfg: AppConfig): string[] {
  if (cfg.NODE_ENV !== 'production') return [];
  const errors: string[] = [];

  if (
    cfg.APP_ENCRYPTION_KEY === DEFAULT_ENCRYPTION_KEY ||
    /dev-|change-in-production|change-me|replace_with/i.test(cfg.APP_ENCRYPTION_KEY)
  ) {
    errors.push('APP_ENCRYPTION_KEY uses a default/development value');
  } else if (cfg.APP_ENCRYPTION_KEY.length < 32) {
    errors.push('APP_ENCRYPTION_KEY must be at least 32 characters in production');
  }
  if (
    cfg.ADMIN_PASSWORD === DEFAULT_ADMIN_PASSWORD ||
    /change-me|replace_with/i.test(cfg.ADMIN_PASSWORD)
  ) {
    errors.push('ADMIN_PASSWORD uses the default development password');
  }
  if (cfg.WEBHOOK_SECRET) {
    if (/dev-|change-me|replace_with/i.test(cfg.WEBHOOK_SECRET)) {
      errors.push('WEBHOOK_SECRET uses a default/development value');
    } else if (cfg.WEBHOOK_SECRET.length < 16) {
      errors.push('WEBHOOK_SECRET must be at least 16 characters when explicitly configured in production');
    }
  }

  return errors;
}

export function getInsecureProductionConfigWarnings(cfg: AppConfig): string[] {
  if (cfg.NODE_ENV !== 'production') return [];
  const warnings: string[] = [...getFatalProductionConfigErrors(cfg)];

  if (!cfg.COOKIE_SECURE) {
    warnings.push('COOKIE_SECURE is disabled (enable COOKIE_SECURE=true behind HTTPS)');
  }

  return warnings;
}

let cachedConfig: AppConfig | null = null;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(env);

  const fatalErrors = getFatalProductionConfigErrors(parsed);
  if (fatalErrors.length > 0) {
    throw new Error(
      `[FATAL CONFIG ERROR] Refusing to start in production with default/insecure secrets:\n - ${fatalErrors.join('\n - ')}`,
    );
  }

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

export function resetConfigForTests(): void {
  cachedConfig = null;
}
