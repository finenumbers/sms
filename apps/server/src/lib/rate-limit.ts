export interface SlidingWindowLimitOptions {
  windowMs: number;
  maxAttempts: number;
  maxBuckets?: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSec: number;
  remaining: number;
}

const DEFAULT_MAX_BUCKETS = 10_000;

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxAttempts: number;
  private readonly maxBuckets: number;

  constructor(options: SlidingWindowLimitOptions) {
    this.windowMs = options.windowMs;
    this.maxAttempts = options.maxAttempts;
    this.maxBuckets = Math.max(10, options.maxBuckets ?? DEFAULT_MAX_BUCKETS);
  }

  /**
   * Moves an entry to the tail of the Map so Map iteration order reflects
   * least-recently-used (front) to most-recently-used (back).
   */
  private touch(key: string, active: number[]): void {
    this.buckets.delete(key);
    this.buckets.set(key, active);
  }

  private pruneKey(key: string, now: number): number[] {
    const cutoff = now - this.windowMs;
    const existing = this.buckets.get(key);
    if (!existing) return [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.buckets.delete(key);
    } else if (active.length !== existing.length) {
      this.touch(key, active);
    }
    return active;
  }

  private pruneOverflow(now: number): void {
    if (this.buckets.size < this.maxBuckets) return;
    const cutoff = now - this.windowMs;
    for (const [k, list] of this.buckets.entries()) {
      const active = list.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(k);
      } else if (active.length !== list.length) {
        // Update in place without disturbing LRU order
        this.buckets.set(k, active);
      }
    }
    // If still over capacity, evict least-recently-used entries from the front of the Map
    if (this.buckets.size >= this.maxBuckets) {
      const targetSize = Math.max(1, Math.floor(this.maxBuckets * 0.8));
      const toRemove = this.buckets.size - targetSize;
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
      // Keep hot blocked keys at the MRU tail so attackers cannot flush their own block via flooding
      this.touch(key, active);
      const oldestTs = active[0] ?? now;
      const retryAfterMs = Math.max(1000, oldestTs + this.windowMs - now);
      return {
        allowed: false,
        retryAfterSec: Math.ceil(retryAfterMs / 1000),
        remaining: 0,
      };
    }

    if (!this.buckets.has(key)) {
      this.pruneOverflow(now);
    }
    active.push(now);
    this.touch(key, active);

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

  public get size(): number {
    return this.buckets.size;
  }
}

const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const KNOWN_LOGIN_IP_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_KNOWN_LOGIN_ACCOUNTS = 10_000;
const MAX_KNOWN_IPS_PER_ACCOUNT = 16;

const loginIpEmailLimiter = new SlidingWindowRateLimiter({
  windowMs: LOGIN_WINDOW_MS,
  maxAttempts: 10,
});
const loginEmailLimiter = new SlidingWindowRateLimiter({
  windowMs: LOGIN_WINDOW_MS,
  maxAttempts: 20,
});
const loginIpLimiter = new SlidingWindowRateLimiter({
  windowMs: LOGIN_WINDOW_MS,
  maxAttempts: 30,
});

const pstnClientLookupLimiter = new SlidingWindowRateLimiter({
  windowMs: 60 * 1000, // 1 minute
  maxAttempts: 60,
});

// Tracks IPs that have successfully authenticated for (scope, email) so external
// brute-force floods from other IPs cannot DoS-lock a legitimate user on their known IP.
const knownLoginIps = new Map<string, Map<string, number>>();

function isKnownLoginIp(
  scope: 'client' | 'admin',
  normIp: string,
  normEmail: string,
  now: number,
): boolean {
  if (!normEmail || !normIp || normIp === 'unknown') return false;
  const key = `${scope}:email:${normEmail}`;
  const ipMap = knownLoginIps.get(key);
  if (!ipMap) return false;
  const expiresAt = ipMap.get(normIp);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    ipMap.delete(normIp);
    if (ipMap.size === 0) knownLoginIps.delete(key);
    return false;
  }
  return true;
}

function recordKnownLoginIp(
  scope: 'client' | 'admin',
  normIp: string,
  normEmail: string,
  now: number,
): void {
  if (!normEmail || !normIp || normIp === 'unknown') return;
  const key = `${scope}:email:${normEmail}`;
  let ipMap = knownLoginIps.get(key);
  if (!ipMap) {
    if (knownLoginIps.size >= MAX_KNOWN_LOGIN_ACCOUNTS) {
      const oldestKey = knownLoginIps.keys().next().value;
      if (oldestKey !== undefined) knownLoginIps.delete(oldestKey);
    }
    ipMap = new Map<string, number>();
  } else {
    // Refresh LRU position
    knownLoginIps.delete(key);
  }
  if (ipMap.size >= MAX_KNOWN_IPS_PER_ACCOUNT && !ipMap.has(normIp)) {
    const oldestIp = ipMap.keys().next().value;
    if (oldestIp !== undefined) ipMap.delete(oldestIp);
  }
  ipMap.delete(normIp);
  ipMap.set(normIp, now + KNOWN_LOGIN_IP_TTL_MS);
  knownLoginIps.set(key, ipMap);
}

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

  // Known/trusted IPs for this account remain protected by per-IP and per-(IP, email)
  // limits, without being locked out by third-party attackers flooding from other IPs.
  const bypassGlobalEmail = isKnownLoginIp(scope, normIp, normEmail, now);
  const emailRes =
    normEmail && !bypassGlobalEmail
      ? loginEmailLimiter.consume(`${scope}:email:${normEmail}`, now)
      : { allowed: true, retryAfterSec: 0, remaining: 20 };
  if (!emailRes.allowed) {
    return emailRes;
  }

  return {
    allowed: true,
    retryAfterSec: 0,
    remaining: Math.min(ipRes.remaining, pairRes.remaining, emailRes.remaining),
  };
}

export function clearLoginPairLimit(
  scope: 'client' | 'admin',
  ip: string,
  email: string,
  now: number = Date.now(),
): void {
  const normIp = (ip || 'unknown').trim().toLowerCase();
  const normEmail = (email || '').trim().toLowerCase();
  loginIpEmailLimiter.resetKey(`${scope}:pair:${normIp}:${normEmail}`);
  if (normEmail) {
    loginEmailLimiter.resetKey(`${scope}:email:${normEmail}`);
    recordKnownLoginIp(scope, normIp, normEmail, now);
  }
}

export function consumePstnLookupAttempt(
  clientId: number,
  now: number = Date.now(),
): RateLimitCheckResult {
  return pstnClientLookupLimiter.consume(`client:${clientId}`, now);
}

export function resetAllLoginRateLimits(): void {
  loginIpLimiter.clear();
  loginIpEmailLimiter.clear();
  loginEmailLimiter.clear();
  knownLoginIps.clear();
  pstnClientLookupLimiter.clear();
}
