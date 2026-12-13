import { getConfig } from '../../config.js';
import { decryptSecret } from '../../lib/crypto.js';
import type { SystemSettingsRow } from '../../db/schema.js';
import { LiveRunexisClient } from './live-client.js';
import type { SmsProviderClient } from './types.js';

export class ProviderRegistry {
  private liveClient: LiveRunexisClient | null = null;
  private liveSignature = '';
  private readonly overrideClient: SmsProviderClient | null;

  constructor(options: { client?: SmsProviderClient } = {}) {
    this.overrideClient = options.client ?? null;
  }

  public getClient(settings: SystemSettingsRow): SmsProviderClient {
    if (this.overrideClient) {
      return this.overrideClient;
    }

    const sig = `${settings.runexisBaseUrl}|${settings.runexisEmail}|${settings.runexisPasswordEncrypted ?? ''}`;

    if (!this.liveClient || this.liveSignature !== sig) {
      const password = settings.runexisPasswordEncrypted
        ? decryptSecret(settings.runexisPasswordEncrypted)
        : '';
      this.liveClient?.clearAuthCache();
      this.liveClient = new LiveRunexisClient({
        baseUrl: settings.runexisBaseUrl,
        email: settings.runexisEmail,
        password,
        enforcePublicHost: getConfig().NODE_ENV !== 'test',
      });
      this.liveSignature = sig;
    }

    return this.liveClient;
  }

  public invalidateLiveCache(): void {
    this.liveClient?.clearAuthCache();
    this.liveClient = null;
    this.liveSignature = '';
  }

  public dispose(): void {
    this.liveClient?.clearAuthCache();
    this.overrideClient?.clearAuthCache();
  }
}

let defaultRegistry: ProviderRegistry | null = null;

export function getProviderRegistry(): ProviderRegistry {
  if (!defaultRegistry) {
    defaultRegistry = new ProviderRegistry();
  }
  return defaultRegistry;
}
