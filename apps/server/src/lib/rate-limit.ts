export interface SlidingWindowLimitOptions {
  windowMs: number;
  maxAttempts: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSec: number;
  remaining: number;
}

const MAX_BUCKETS = 10_000;

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxAttempts: number;

  constructor(options: SlidingWindowLimitOptions) {
    this.windowMs = options.windowMs;
    this.maxAttempts = options.maxAttempts;
  }

  private pruneKey(key: string, now: number): number[] {
    const cutoff = now - this.windowMs;
    const existing = this.buckets.get(key);
    if (!existing) return [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.buckets.delete(key);
    } else if (active.length !== existing.length) {
      this.buckets.set(key, active);
    }
    return active;
  }

  private pruneOverflow(now: number): void {
    if (this.buckets.size < MAX_BUCKETS) return;
    const cutoff = now - this.windowMs;
    for (const [k, list] of this.buckets.entries()) {
      const active = list.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(k);
      } else {
        this.buckets.set(k, active);
      }
    }
    // If still over capacity, evict oldest entries
    if (this.buckets.size >= MAX_BUCKETS) {
      const toRemove = this.buckets.size - Math.floor(MAX_BUCKETS * 0.8);
      let removed = 0;
      for (const k of this.buckets.keys()) {
        this.buckets.delete(k);
        removed += 1;
        if (removed >= toRemove) break;
      }
    }
  }

  public consume(key: string, now: number = Date.now()): RateLimitCheckResult {
    const active = this.pruneKey(key, now);
    if (active.length >= this.maxAttempts) {
      const oldestTs = active[0] ?? now;
      const retryAfterMs = Math.max(1000, oldestTs + this.windowMs - now);
      return {
        allowed: false,
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
        remaining: 0,
      };
    }

    this.pruneOverflow(now);
    active.push(now);
    this.buckets.set(key, active);

    return {
      allowed: true,
      retryAfterSec: 0,
      remaining: Math.max(0, this.maxAttempts - active.length),
    };
  }

  public resetKey(key: string): void {
    this.buckets.delete(key);
  }

  public clear(): void {
    this.buckets.clear();
  }
}

const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const loginIpEmailLimiter = new SlidingWindowRateLimiter({
  windowMs: LOGIN_WINDOW_MS,
  maxAttempts: 10,
});
const loginIpLimiter = new SlidingWindowRateLimiter({
  windowMs: LOGIN_WINDOW_MS,
  maxAttempts: 30,
});

export function consumeLoginAttempt(
  scope: 'client' | 'admin',
  ip: string,
  email: string,
  now: number = Date.now(),
): RateLimitCheckResult {
  const normIp = (ip || 'unknown').trim().toLowerCase();
  const normEmail = (email || '').trim().toLowerCase();

  const ipRes = loginIpLimiter.consume(`${scope}:ip:${normIp}`, now);
  if (!ipRes.allowed) {
    return ipRes;
  }

  const pairRes = loginIpEmailLimiter.consume(`${scope}:pair:${normIp}:${normEmail}`, now);
  if (!pairRes.allowed) {
    return pairRes;
  }

  return {
    allowed: true,
    retryAfterSec: 0,
    remaining: Math.min(ipRes.remaining, pairRes.remaining),
  };
}

export function clearLoginPairLimit(scope: 'client' | 'admin', ip: string, email: string): void {
  const normIp = (ip || 'unknown').trim().toLowerCase();
  const normEmail = (email || '').trim().toLowerCase();
  loginIpEmailLimiter.resetKey(`${scope}:pair:${normIp}:${normEmail}`);
}

export function resetAllLoginRateLimits(): void {
  loginIpLimiter.clear();
  loginIpEmailLimiter.clear();
}
