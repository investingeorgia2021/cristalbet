import { randomUUID } from 'node:crypto';
import { db } from './db.ts';
import {
  PROVIDER_ADAPTERS,
  logProviderError,
  type ProviderSyncOptions,
  type ProviderSyncResult,
} from './providers.ts';
import { runDataQualityAudit } from './dataQuality.ts';
import { autoQuarantineLowQuality } from './pipelineIntelligence.ts';
import { settleTrackedPredictions } from './modelRegistry.ts';
import { settleBetSelections } from './betSelectionEngine.ts';

const timers = new Map<string, ReturnType<typeof setInterval>>();

function ensureCheckpointRow(providerId: string, scopeKey: string) {
  db.prepare(`
    INSERT OR IGNORE INTO sync_checkpoints(provider_id, scope_key, last_status)
    VALUES (?, ?, 'idle')
  `).run(providerId, scopeKey);
}

export function buildScopeKey(options?: ProviderSyncOptions): string {
  const parts = [options?.sport || '', options?.league || '', options?.season || ''].filter(Boolean);
  return parts.length > 0 ? parts.join(':') : 'default';
}

export function acquireSyncLock(
  providerId: string,
  scopeKey = 'default',
  ownerId = `worker-${randomUUID().slice(0, 8)}`,
  ttlMs = 5 * 60_000
): { acquired: boolean; ownerId: string; reason?: string } {
  ensureCheckpointRow(providerId, scopeKey);
  const nowIso = new Date().toISOString();
  const expiresIso = new Date(Date.now() + Math.max(1000, ttlMs)).toISOString();

  const res = db
    .prepare(`
      UPDATE sync_checkpoints
      SET lock_owner = ?,
          lock_expires_at = ?,
          last_attempt_at = ?,
          last_status = 'running',
          updated_at = CURRENT_TIMESTAMP
      WHERE provider_id = ?
        AND scope_key = ?
        AND (lock_owner IS NULL OR lock_expires_at IS NULL OR lock_expires_at <= ?)
    `)
    .run(ownerId, expiresIso, nowIso, providerId, scopeKey, nowIso);

  if (res.changes === 0) {
    return {
      acquired: false,
      ownerId,
      reason: `Sync lock already held for ${providerId} (${scopeKey}).`,
    };
  }
  return { acquired: true, ownerId };
}

export function releaseSyncLock(
  providerId: string,
  scopeKey: string,
  ownerId: string,
  outcome: {
    status: 'completed' | 'partial' | 'failed';
    cursorValue?: string | null;
    lastEventTime?: string | null;
    backoffBaseSec?: number;
  }
) {
  ensureCheckpointRow(providerId, scopeKey);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (outcome.status === 'failed') {
    const existing = db
      .prepare('SELECT consecutive_failures FROM sync_checkpoints WHERE provider_id = ? AND scope_key = ?')
      .get(providerId, scopeKey) as { consecutive_failures: number } | undefined;
    const failures = (existing?.consecutive_failures ?? 0) + 1;
    const baseSec = Math.max(5, outcome.backoffBaseSec ?? 60);
    const backoffSec = Math.min(6 * 3600, baseSec * 2 ** Math.min(8, failures - 1));
    const nextRetryIso = new Date(nowMs + backoffSec * 1000).toISOString();

    db.prepare(`
      UPDATE sync_checkpoints
      SET lock_owner = CASE WHEN lock_owner = ? THEN NULL ELSE lock_owner END,
          lock_expires_at = CASE WHEN lock_owner = ? THEN NULL ELSE lock_expires_at END,
          consecutive_failures = ?,
          next_retry_at = ?,
          last_status = 'failed',
          updated_at = CURRENT_TIMESTAMP
      WHERE provider_id = ? AND scope_key = ?
    `).run(ownerId, ownerId, failures, nextRetryIso, providerId, scopeKey);
  } else {
    db.prepare(`
      UPDATE sync_checkpoints
      SET lock_owner = CASE WHEN lock_owner = ? THEN NULL ELSE lock_owner END,
          lock_expires_at = CASE WHEN lock_owner = ? THEN NULL ELSE lock_expires_at END,
          cursor_value = COALESCE(?, cursor_value),
          last_event_time = COALESCE(?, last_event_time),
          last_success_at = ?,
          consecutive_failures = 0,
          next_retry_at = NULL,
          last_status = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE provider_id = ? AND scope_key = ?
    `).run(
      ownerId,
      ownerId,
      outcome.cursorValue ?? null,
      outcome.lastEventTime ?? nowIso,
      nowIso,
      outcome.status,
      providerId,
      scopeKey
    );
  }
}

export function listSyncCheckpoints() {
  const nowIso = new Date().toISOString();
  const rows = db
    .prepare('SELECT * FROM sync_checkpoints ORDER BY updated_at DESC')
    .all() as Array<Record<string, unknown>>;

  return rows.map((c) => ({
    providerId: String(c.provider_id),
    scopeKey: String(c.scope_key),
    cursorValue: c.cursor_value ? String(c.cursor_value) : null,
    lastEventTime: c.last_event_time ? String(c.last_event_time) : null,
    lastAttemptAt: c.last_attempt_at ? String(c.last_attempt_at) : null,
    lastSuccessAt: c.last_success_at ? String(c.last_success_at) : null,
    consecutiveFailures: Number(c.consecutive_failures ?? 0),
    nextRetryAt: c.next_retry_at ? String(c.next_retry_at) : null,
    isLocked: Boolean(c.lock_owner && c.lock_expires_at && String(c.lock_expires_at) > nowIso),
    lockExpiresAt: c.lock_expires_at ? String(c.lock_expires_at) : null,
    lastStatus: String(c.last_status || 'idle'),
    updatedAt: String(c.updated_at),
  }));
}

export async function runProviderSync(
  providerId: string,
  options?: ProviderSyncOptions & { bypassBackoff?: boolean; lockTtlMs?: number }
): Promise<ProviderSyncResult> {
  const adapter = PROVIDER_ADAPTERS[providerId];
  if (!adapter) {
    return {
      providerId,
      status: 'failed',
      rowsTotal: 0,
      rowsImported: 0,
      rowsUpdated: 0,
      rowsSkipped: 0,
      errors: [`Unknown provider adapter: ${providerId}`],
      message: 'Unknown provider.',
      durationMs: 0,
    };
  }

  const scopeKey = buildScopeKey(options);
  ensureCheckpointRow(providerId, scopeKey);

  // Respect exponential retry backoff unless explicitly bypassed (e.g., manual trigger)
  if (!options?.bypassBackoff) {
    const cp = db
      .prepare('SELECT next_retry_at, consecutive_failures FROM sync_checkpoints WHERE provider_id = ? AND scope_key = ?')
      .get(providerId, scopeKey) as { next_retry_at: string | null; consecutive_failures: number } | undefined;
    if (cp?.next_retry_at && cp.next_retry_at > new Date().toISOString()) {
      return {
        providerId,
        status: 'failed',
        rowsTotal: 0,
        rowsImported: 0,
        rowsUpdated: 0,
        rowsSkipped: 0,
        errors: [`Sync backing off until ${cp.next_retry_at} (${cp.consecutive_failures} consecutive failure(s)).`],
        message: 'Retry backoff active.',
        durationMs: 0,
      };
    }
  }

  const lock = acquireSyncLock(providerId, scopeKey, undefined, options?.lockTtlMs ?? 5 * 60_000);
  if (!lock.acquired) {
    logProviderError({
      providerId,
      operation: 'sync_lock',
      errorKind: 'locked',
      message: lock.reason || 'Concurrent sync rejected.',
    });
    return {
      providerId,
      status: 'failed',
      rowsTotal: 0,
      rowsImported: 0,
      rowsUpdated: 0,
      rowsSkipped: 0,
      errors: [lock.reason || 'Concurrent sync already running.'],
      message: 'Sync locked by another worker.',
      durationMs: 0,
    };
  }

  const jobId = randomUUID();
  let result: ProviderSyncResult;
  try {
    result = await adapter.sync(options);
    releaseSyncLock(providerId, scopeKey, lock.ownerId, {
      status: result.status,
      lastEventTime: new Date().toISOString(),
    });
    if (result.status === 'failed' && result.errors.length > 0) {
      logProviderError({
        providerId,
        operation: 'sync',
        errorKind: result.errors[0].toLowerCase().includes('not configured')
          ? 'unconfigured'
          : result.errors[0].toLowerCase().includes('rate limit')
          ? 'rate_limit'
          : 'unknown',
        message: result.errors[0],
      });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unexpected sync failure';
    releaseSyncLock(providerId, scopeKey, lock.ownerId, { status: 'failed' });
    logProviderError({
      providerId,
      operation: 'sync',
      errorKind: 'unknown',
      message: msg,
    });
    result = {
      providerId,
      status: 'failed',
      rowsTotal: 0,
      rowsImported: 0,
      rowsUpdated: 0,
      rowsSkipped: 0,
      errors: [msg],
      message: msg,
      durationMs: 0,
    };
  }

  db.prepare(`
    INSERT INTO data_import_jobs(
      id, job_type, target_table, source_label, provider_id, status,
      rows_total, rows_imported, rows_updated, rows_skipped, errors_json, duration_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    jobId,
    'provider_sync',
    providerId === 'the-odds-api' || providerId === 'crystalbet-connector'
      ? 'historical_odds'
      : 'historical_matches',
    `${providerId}${options?.league ? ` (${options.league}${options.season ? ` ${options.season}` : ''})` : ''}`,
    providerId,
    result.status,
    result.rowsTotal,
    result.rowsImported,
    result.rowsUpdated,
    result.rowsSkipped,
    JSON.stringify(result.errors.slice(0, 50)),
    result.durationMs
  );

  return result;
}

export async function runAllHealthChecks() {
  const results = [];
  for (const adapter of Object.values(PROVIDER_ADAPTERS)) {
    results.push(await adapter.checkHealth());
  }
  return results;
}

export async function runAutomatedPipelineCycle(options?: {
  forceSync?: boolean;
  skipRemoteSync?: boolean;
  maxOddsAgeHours?: number;
}) {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const syncResults: ProviderSyncResult[] = [];

  if (!options?.skipRemoteSync) {
    const eligibleRows = db
      .prepare(`
        SELECT p.id
        FROM data_providers p
        LEFT JOIN data_source_status s ON s.provider_id = p.id
        WHERE p.id != 'manual-csv-excel'
          AND (p.requires_api_key = 0 OR COALESCE(s.configured, 0) = 1)
        ORDER BY p.id ASC
      `)
      .all() as Array<{ id: string }>;

    for (const row of eligibleRows) {
      if (!PROVIDER_ADAPTERS[row.id]) continue;
      const res = await runProviderSync(row.id, {
        bypassBackoff: Boolean(options?.forceSync),
      });
      syncResults.push(res);
    }
  }

  const quarantine = autoQuarantineLowQuality({
    maxOddsAgeHours: options?.maxOddsAgeHours ?? 72,
  });
  const betSelectionSettlement = settleBetSelections();
  const predictionSettlement = settleTrackedPredictions();
  const qualityReport = runDataQualityAudit({ saveReport: true });

  return {
    startedAt,
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    providersAttempted: syncResults.length,
    syncResults,
    quarantine,
    betSelectionSettlement,
    predictionSettlement,
    qualityScore: qualityReport.overallScore,
    qualityTier: qualityReport.qualityTier,
    qualityReportId: qualityReport.id,
  };
}

export function setProviderSchedule(providerId: string, enabled: boolean, intervalMin = 60) {
  const safeInterval = Math.max(15, Math.min(1440, Math.floor(intervalMin)));
  db.prepare(`
    UPDATE data_source_status
    SET scheduled_enabled = ?, schedule_interval_min = ?, updated_at = CURRENT_TIMESTAMP
    WHERE provider_id = ?
  `).run(enabled ? 1 : 0, safeInterval, providerId);

  const existing = timers.get(providerId);
  if (existing) {
    clearInterval(existing);
    timers.delete(providerId);
  }

  if (enabled && PROVIDER_ADAPTERS[providerId]) {
    const handle = setInterval(() => {
      void runProviderSync(providerId).catch((err) => {
        console.error(`[scheduler] Scheduled sync failed for ${providerId}:`, err);
      });
    }, safeInterval * 60_000);
    handle.unref?.();
    timers.set(providerId, handle);
  }
}

export function initSchedulerFromDb() {
  const envMinutes = Number(process.env.SYNC_INTERVAL_MINUTES || 0);
  const rows = db
    .prepare(
      'SELECT provider_id, scheduled_enabled, schedule_interval_min FROM data_source_status WHERE scheduled_enabled = 1'
    )
    .all() as Array<{ provider_id: string; scheduled_enabled: number; schedule_interval_min: number }>;

  for (const row of rows) {
    setProviderSchedule(row.provider_id, true, row.schedule_interval_min || 60);
  }

  if (Number.isFinite(envMinutes) && envMinutes >= 15 && !timers.has('openliga-db')) {
    setProviderSchedule('openliga-db', true, envMinutes);
  }
}
