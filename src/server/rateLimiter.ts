import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { db } from './db.ts';

export type RateLimitMode = 'redis' | 'memory_degraded';
export type RedisErrorKind =
  | 'none'
  | 'not_configured'
  | 'timeout'
  | 'auth_failure'
  | 'unreachable'
  | 'http_error'
  | 'invalid_response';

export interface RateLimiterStatus {
  mode: RateLimitMode;
  configured: boolean;
  healthy: boolean;
  distributed: boolean;
  provider: string;
  lastErrorKind: RedisErrorKind;
  lastCheckAt: string | null;
  lastHealthyAt: string | null;
  degradedReason: string | null;
}

const EPHEMERAL_DEV_SALT = randomBytes(32).toString('hex');

interface RedisHealthState {
  healthy: boolean;
  lastErrorKind: RedisErrorKind;
  lastCheckAt: string | null;
  lastHealthyAt: string | null;
  lastReason: string | null;
}

const redisState: RedisHealthState = {
  healthy: false,
  lastErrorKind: 'not_configured',
  lastCheckAt: null,
  lastHealthyAt: null,
  lastReason: null,
};

function getRedisConfig(): { url: string; token: string } | null {
  const url = process.env.REDIS_REST_URL?.trim();
  const token = process.env.REDIS_REST_TOKEN?.trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/$/, ''), token };
}

function getEffectiveIpHashSalt(): string {
  const configured = process.env.IP_HASH_SALT?.trim();
  if (configured && configured.length >= 16) return configured;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('IP_HASH_SALT environment variable (minimum 16 characters) is required in production.');
  }
  // Non-production fallback uses a per-process CSPRNG ephemeral salt (never a hardcoded string)
  return EPHEMERAL_DEV_SALT;
}

export function getRateLimiterStatus(): RateLimiterStatus {
  const cfg = getRedisConfig();
  if (!cfg) {
    return {
      mode: 'memory_degraded',
      configured: false,
      healthy: false,
      distributed: false,
      provider: 'in-memory-sliding-window',
      lastErrorKind: 'not_configured',
      lastCheckAt: redisState.lastCheckAt,
      lastHealthyAt: redisState.lastHealthyAt,
      degradedReason: 'redis_not_configured',
    };
  }
  if (!redisState.healthy) {
    return {
      mode: 'memory_degraded',
      configured: true,
      healthy: false,
      distributed: false,
      provider: 'in-memory-sliding-window',
      lastErrorKind: redisState.lastErrorKind,
      lastCheckAt: redisState.lastCheckAt,
      lastHealthyAt: redisState.lastHealthyAt,
      degradedReason: redisState.lastReason ?? `redis_${redisState.lastErrorKind}`,
    };
  }
  return {
    mode: 'redis',
    configured: true,
    healthy: true,
    distributed: true,
    provider: 'redis-rest-atomic',
    lastErrorKind: 'none',
    lastCheckAt: redisState.lastCheckAt,
    lastHealthyAt: redisState.lastHealthyAt,
    degradedReason: null,
  };
}

export function hashClientIp(ip: string): string {
  const salt = getEffectiveIpHashSalt();
  return createHash('sha256').update(`${salt}:${ip || 'unknown'}`).digest('hex').slice(0, 16);
}

export type SecurityEventType =
  | 'rate_limit'
  | 'auth_failure'
  | 'api_error'
  | 'validation_error'
  | 'redis_timeout'
  | 'redis_auth_failure';

export function logSecurityEvent(params: {
  eventType: SecurityEventType;
  endpoint: string;
  method: string;
  statusCode: number;
  ip: string;
  detail?: string;
}): void {
  try {
    db.prepare(`
      INSERT INTO api_security_events(id, event_type, endpoint, method, status_code, ip_hash, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      params.eventType,
      params.endpoint.slice(0, 180),
      params.method.slice(0, 12),
      params.statusCode,
      hashClientIp(params.ip),
      params.detail ? params.detail.slice(0, 240) : null
    );
  } catch {
    // Non-fatal: logging must never crash API responses or fail before migrations run
  }
}

function recordRedisFailure(kind: RedisErrorKind, reason: string, endpoint: string, method: string, ip: string, statusCode = 503) {
  redisState.healthy = false;
  redisState.lastErrorKind = kind;
  redisState.lastCheckAt = new Date().toISOString();
  redisState.lastReason = reason;

  if (kind === 'timeout') {
    logSecurityEvent({ eventType: 'redis_timeout', endpoint, method, statusCode: 504, ip, detail: 'redis_request_timeout' });
  } else if (kind === 'auth_failure') {
    logSecurityEvent({ eventType: 'redis_auth_failure', endpoint, method, statusCode: 401, ip, detail: 'redis_authentication_failed' });
  } else {
    logSecurityEvent({ eventType: 'api_error', endpoint, method, statusCode, ip, detail: `redis_${kind}` });
  }
}

export async function probeRedisHealth(timeoutMs = 1200): Promise<RateLimiterStatus> {
  const cfg = getRedisConfig();
  if (!cfg) {
    redisState.healthy = false;
    redisState.lastErrorKind = 'not_configured';
    redisState.lastCheckAt = new Date().toISOString();
    redisState.lastReason = 'redis_not_configured';
    return getRateLimiterStatus();
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${cfg.url}/ping`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.token}` },
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      recordRedisFailure('auth_failure', 'redis_auth_failure', '/internal/redis/ping', 'POST', 'system', res.status);
      return getRateLimiterStatus();
    }
    if (!res.ok) {
      recordRedisFailure('http_error', `redis_http_${res.status}`, '/internal/redis/ping', 'POST', 'system', res.status);
      return getRateLimiterStatus();
    }
    const nowIso = new Date().toISOString();
    redisState.healthy = true;
    redisState.lastErrorKind = 'none';
    redisState.lastCheckAt = nowIso;
    redisState.lastHealthyAt = nowIso;
    redisState.lastReason = null;
    return getRateLimiterStatus();
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === 'AbortError';
    recordRedisFailure(
      isTimeout ? 'timeout' : 'unreachable',
      isTimeout ? 'redis_timeout' : 'redis_unreachable',
      '/internal/redis/ping',
      'POST',
      'system'
    );
    return getRateLimiterStatus();
  } finally {
    clearTimeout(timer);
  }
}

async function checkRedisAtomicLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
  reqMeta: { endpoint: string; method: string; ip: string }
): Promise<{ allowed: boolean; remaining: number; retryAfterSec: number } | null> {
  const cfg = getRedisConfig();
  if (!cfg) {
    redisState.healthy = false;
    redisState.lastErrorKind = 'not_configured';
    return null;
  }

  const windowSec = Math.max(1, Math.ceil(windowMs / 1000));
  const luaScript = `
    local current = redis.call('INCR', KEYS[1])
    if current == 1 then
      redis.call('EXPIRE', KEYS[1], ARGV[1])
    end
    local ttl = redis.call('TTL', KEYS[1])
    return {current, ttl}
  `;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch(`${cfg.url}/eval`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([luaScript, '1', key, String(windowSec)]),
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      recordRedisFailure('auth_failure', 'redis_auth_failure', reqMeta.endpoint, reqMeta.method, reqMeta.ip, res.status);
      return null;
    }
    if (!res.ok) {
      recordRedisFailure('http_error', `redis_http_${res.status}`, reqMeta.endpoint, reqMeta.method, reqMeta.ip, res.status);
      return null;
    }
    const data = (await res.json()) as { result?: [number, number] };
    if (!Array.isArray(data.result) || data.result.length < 2) {
      recordRedisFailure('invalid_response', 'redis_invalid_response', reqMeta.endpoint, reqMeta.method, reqMeta.ip);
      return null;
    }
    const count = Number(data.result[0]);
    const ttl = Math.max(1, Number(data.result[1]) || windowSec);
    if (!Number.isFinite(count)) {
      recordRedisFailure('invalid_response', 'redis_invalid_response', reqMeta.endpoint, reqMeta.method, reqMeta.ip);
      return null;
    }
    const nowIso = new Date().toISOString();
    redisState.healthy = true;
    redisState.lastErrorKind = 'none';
    redisState.lastCheckAt = nowIso;
    redisState.lastHealthyAt = nowIso;
    redisState.lastReason = null;
    return {
      allowed: count <= maxRequests,
      remaining: Math.max(0, maxRequests - count),
      retryAfterSec: ttl,
    };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === 'AbortError';
    recordRedisFailure(
      isTimeout ? 'timeout' : 'unreachable',
      isTimeout ? 'redis_timeout' : 'redis_unreachable',
      reqMeta.endpoint,
      reqMeta.method,
      reqMeta.ip
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function createHybridRateLimiter(bucketName: string, maxRequests: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  const MAX_KEYS = 5000;

  return async (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const ipHash = hashClientIp(ip);
    const key = `rl:${bucketName}:${ipHash}`;

    const redisRes = await checkRedisAtomicLimit(key, maxRequests, windowMs, {
      endpoint: req.path,
      method: req.method,
      ip,
    });

    if (redisRes !== null) {
      res.setHeader('X-RateLimit-Mode', 'redis');
      res.setHeader('X-RateLimit-Limit', String(maxRequests));
      res.setHeader('X-RateLimit-Remaining', String(redisRes.remaining));
      if (!redisRes.allowed) {
        res.setHeader('Retry-After', String(redisRes.retryAfterSec));
        logSecurityEvent({
          eventType: 'rate_limit',
          endpoint: req.path,
          method: req.method,
          statusCode: 429,
          ip,
          detail: `redis bucket=${bucketName}`,
        });
        res.status(429).json({ error: 'Too many requests. Please slow down and try again.' });
        return;
      }
      next();
      return;
    }

    // Safe single-process in-memory degraded fallback with matching headers & semantics
    res.setHeader('X-RateLimit-Mode', 'memory_degraded');
    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    const prev = hits.get(key) ?? [];
    const fresh = prev.filter((ts) => now - ts < windowMs);
    if (fresh.length >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - fresh[0])) / 1000));
      res.setHeader('X-RateLimit-Remaining', '0');
      res.setHeader('Retry-After', String(retryAfterSec));
      logSecurityEvent({
        eventType: 'rate_limit',
        endpoint: req.path,
        method: req.method,
        statusCode: 429,
        ip,
        detail: `memory_degraded bucket=${bucketName}`,
      });
      res.status(429).json({ error: 'Too many requests. Please slow down and try again.' });
      return;
    }
    fresh.push(now);
    hits.set(key, fresh);
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, maxRequests - fresh.length)));
    if (hits.size > MAX_KEYS) {
      for (const [k, list] of hits) {
        if (list.every((ts) => now - ts >= windowMs)) hits.delete(k);
      }
      if (hits.size > MAX_KEYS) {
        const oldestKey = hits.keys().next().value;
        if (oldestKey) hits.delete(oldestKey);
      }
    }
    next();
  };
}
