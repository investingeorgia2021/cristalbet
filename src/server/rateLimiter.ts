import { createHash, randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { db } from './db.ts';

export type RateLimitMode = 'redis' | 'memory_degraded';

export function getRateLimiterStatus(): {
  mode: RateLimitMode;
  distributed: boolean;
  provider: string;
  degradedReason: string | null;
} {
  const url = process.env.REDIS_REST_URL?.trim();
  const token = process.env.REDIS_REST_TOKEN?.trim();
  if (url && token) {
    return {
      mode: 'redis',
      distributed: true,
      provider: 'redis-rest-atomic',
      degradedReason: null,
    };
  }
  return {
    mode: 'memory_degraded',
    distributed: false,
    provider: 'in-memory-sliding-window',
    degradedReason:
      'REDIS_REST_URL / REDIS_REST_TOKEN not configured; operating safely in single-process in-memory degraded mode.',
  };
}

export function hashClientIp(ip: string): string {
  const salt = process.env.IP_HASH_SALT || 'crystal-sports-analytics-audit';
  return createHash('sha256').update(`${salt}:${ip || 'unknown'}`).digest('hex').slice(0, 16);
}

export function logSecurityEvent(params: {
  eventType: 'rate_limit' | 'auth_failure' | 'api_error' | 'validation_error';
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

async function checkRedisAtomicLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): Promise<{ allowed: boolean; retryAfterSec: number } | null> {
  const baseUrl = process.env.REDIS_REST_URL?.trim();
  const token = process.env.REDIS_REST_TOKEN?.trim();
  if (!baseUrl || !token) return null;

  const windowSec = Math.max(1, Math.ceil(windowMs / 1000));
  // Upstash-compatible atomic Lua EVAL via REST API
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
    const res = await fetch(`${baseUrl.replace(/\/$/, '')}/eval`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify([luaScript, '1', key, String(windowSec)]),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: [number, number] };
    if (!Array.isArray(data.result) || data.result.length < 2) return null;
    const count = Number(data.result[0]);
    const ttl = Math.max(1, Number(data.result[1]) || windowSec);
    return {
      allowed: count <= maxRequests,
      retryAfterSec: ttl,
    };
  } catch {
    // Safe fallback to local in-memory limiter when Redis is unreachable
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

    const redisRes = await checkRedisAtomicLimit(key, maxRequests, windowMs);
    if (redisRes !== null) {
      res.setHeader('X-RateLimit-Mode', 'redis');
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

    // Safe single-process in-memory degraded fallback
    res.setHeader('X-RateLimit-Mode', 'memory_degraded');
    const prev = hits.get(key) ?? [];
    const fresh = prev.filter((ts) => now - ts < windowMs);
    if (fresh.length >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - fresh[0])) / 1000));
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
