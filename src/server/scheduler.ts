import { randomUUID } from 'node:crypto';
import { db } from './db.ts';
import { PROVIDER_ADAPTERS, type ProviderSyncOptions, type ProviderSyncResult } from './providers.ts';

const timers = new Map<string, ReturnType<typeof setInterval>>();

export async function runProviderSync(
  providerId: string,
  options?: ProviderSyncOptions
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

  const jobId = randomUUID();
  const result = await adapter.sync(options);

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
