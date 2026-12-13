/**
 * Masks the webhook shared secret in `/api/hooks/{delivery|inbound}/:secret` URLs
 * before they reach logs, DB rows (`provider_webhook_logs.path`) or procedure events.
 */
export function redactWebhookPath(url: string): string {
  return url.replace(/(\/api\/hooks\/(?:delivery|inbound)\/)([^/?#\s"']+)/gi, '$1[REDACTED]');
}
