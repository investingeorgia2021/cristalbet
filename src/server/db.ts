import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';

const dataDir = path.resolve(process.env.DATA_DIR || './data');
fs.mkdirSync(dataDir, { recursive: true });
export const dbPath = path.resolve(
  process.env.SQLITE_PATH || path.join(dataDir, 'crystal-sports.sqlite')
);
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

export const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

// In-memory session tokens issued after server-side password verification (never persisted to browser storage)
const activeSessions = new Map<string, { expiresAt: number }>();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  const derived = scryptSync(password, salt, 64);
  const expected = Buffer.from(keyHex, 'hex');
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

export function issueSessionToken(): string {
  const token = randomBytes(32).toString('hex');
  activeSessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS });
  return token;
}

export function isSessionValid(token: string): boolean {
  const entry = activeSessions.get(token);
  if (!entry) return false;
  if (Date.now() > entry.expiresAt) {
    activeSessions.delete(token);
    return false;
  }
  return true;
}

export function getAdminAuthStatus(): {
  mode: 'env_token' | 'claimed_password' | 'unclaimed';
  configured: boolean;
} {
  if (process.env.SPORTS_ADMIN_TOKEN && process.env.SPORTS_ADMIN_TOKEN.trim().length > 0) {
    return { mode: 'env_token', configured: true };
  }
  const row = db
    .prepare('SELECT id FROM admin_auth WHERE id = 1')
    .get() as { id: number } | undefined;
  if (row) {
    return { mode: 'claimed_password', configured: true };
  }
  return { mode: 'unclaimed', configured: false };
}

export function isAuthorizedAdmin(req: Request): boolean {
  const rawAuth = req.header('authorization') ?? '';
  const bearerMatch = /^Bearer\s+(\S+)$/i.exec(rawAuth.trim());
  const supplied = bearerMatch ? bearerMatch[1].trim() : '';
  if (!supplied) return false;
  const envToken = process.env.SPORTS_ADMIN_TOKEN?.trim();
  if (envToken) {
    const a = Buffer.from(supplied);
    const b = Buffer.from(envToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  const row = db.prepare('SELECT id FROM admin_auth WHERE id = 1').get() as { id: number } | undefined;
  return Boolean(row && isSessionValid(supplied));
}

export function requireAdmin(req: Request, res: Response, next: () => void) {
  const rawAuth = req.header('authorization') ?? '';
  const bearerMatch = /^Bearer\s+(\S+)$/i.exec(rawAuth.trim());
  const supplied = bearerMatch ? bearerMatch[1].trim() : '';
  const envToken = process.env.SPORTS_ADMIN_TOKEN?.trim();

  // Configured SPORTS_ADMIN_TOKEN always takes precedence
  if (envToken) {
    const a = Buffer.from(supplied);
    const b = Buffer.from(envToken);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      res.status(401).json({ error: 'Valid admin token required for data changes.' });
      return;
    }
    next();
    return;
  }

  // Fallback: claimed server-side admin password session
  const row = db
    .prepare('SELECT password_hash FROM admin_auth WHERE id = 1')
    .get() as { password_hash: string } | undefined;

  if (!row) {
    res.status(503).json({
      error:
        'Write access is not initialized. Set SPORTS_ADMIN_TOKEN on the server or claim the first-run admin password in Data Management.',
    });
    return;
  }

  if (supplied && isSessionValid(supplied)) {
    next();
    return;
  }

  res.status(401).json({ error: 'Valid admin session token required for data changes.' });
}

export function normalizeName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u10A0-\u10FF]+/g, ' ')
    .trim();
}

export function safeText(v: unknown, max = 200): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

export function isValidIsoDate(v: string): boolean {
  if (!v || v.length < 8) return false;
  return !Number.isNaN(Date.parse(v));
}
