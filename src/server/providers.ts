import { randomUUID } from 'node:crypto';
import { db, normalizeName, safeText } from './db.ts';

export interface ProviderSyncOptions {
  league?: string;
  season?: string;
  sport?: string;
}

export interface ProviderSyncResult {
  providerId: string;
  status: 'completed' | 'partial' | 'failed';
  rowsTotal: number;
  rowsImported: number;
  rowsUpdated: number;
  rowsSkipped: number;
  errors: string[];
  message: string;
  durationMs: number;
}

export interface ProviderHealthResult {
  providerId: string;
  configured: boolean;
  healthStatus: 'healthy' | 'degraded' | 'error' | 'unconfigured' | 'unavailable';
  message: string;
  checkedAt: string;
}

export interface ProviderAdapter {
  id: string;
  checkHealth(): Promise<ProviderHealthResult>;
  sync(options?: ProviderSyncOptions): Promise<ProviderSyncResult>;
}

// Per-provider sliding-window rate limiter
const rateBuckets = new Map<string, number[]>();

export function checkRateLimit(providerId: string, maxPerMin: number): { allowed: boolean; remaining: number } {
  const now = Date.now();
  const windowStart = now - 60_000;
  const timestamps = (rateBuckets.get(providerId) ?? []).filter((ts) => ts > windowStart);
  if (timestamps.length >= maxPerMin) {
    rateBuckets.set(providerId, timestamps);
    return { allowed: false, remaining: 0 };
  }
  timestamps.push(now);
  rateBuckets.set(providerId, timestamps);
  return { allowed: true, remaining: Math.max(0, maxPerMin - timestamps.length) };
}

export type ProviderErrorKind =
  | 'timeout'
  | 'rate_limit'
  | 'auth_failure'
  | 'http_error'
  | 'network_error'
  | 'validation_error'
  | 'unconfigured'
  | 'locked'
  | 'unknown';

export function sanitizeErrorMessage(raw: string): string {
  return safeText(
    raw
      .replace(/apiKey=[^&\s]+/gi, 'apiKey=[REDACTED]')
      .replace(/token=[^&\s]+/gi, 'token=[REDACTED]')
      .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [REDACTED]')
      .replace(/(x-auth-token|x-apisports-key|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]'),
    400
  );
}

export function logProviderError(input: {
  providerId: string;
  operation: string;
  errorKind: ProviderErrorKind;
  httpStatus?: number | null;
  message: string;
  retryCount?: number;
}): void {
  try {
    db.prepare(`
      INSERT INTO provider_error_logs(
        id, provider_id, operation, error_kind, http_status, message, retry_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      input.providerId,
      safeText(input.operation, 80) || 'sync',
      input.errorKind,
      typeof input.httpStatus === 'number' && Number.isFinite(input.httpStatus) ? Math.trunc(input.httpStatus) : null,
      sanitizeErrorMessage(input.message || 'Provider error'),
      Math.max(0, Math.trunc(input.retryCount ?? 0))
    );
  } catch {
    // Non-fatal: never crash ingestion if provider_id is synthetic or log write fails
  }
}

export interface FetchRetryOptions {
  providerId?: string;
  operation?: string;
  maxRetries?: number;
  backoffBaseMs?: number;
  timeoutMs?: number;
}

// Exponential backoff retry wrapper for external HTTP APIs with structured error logging
export async function fetchWithRetry(
  url: string,
  init: RequestInit = {},
  optionsOrMaxRetries: number | FetchRetryOptions = 2
): Promise<Response> {
  const opts: FetchRetryOptions =
    typeof optionsOrMaxRetries === 'number' ? { maxRetries: optionsOrMaxRetries } : optionsOrMaxRetries;
  const maxRetries = Math.max(0, Math.min(5, opts.maxRetries ?? 2));
  const backoffBaseMs = Math.max(1, Math.min(10_000, opts.backoffBaseMs ?? 400));
  const timeoutMs = Math.max(200, Math.min(30_000, opts.timeoutMs ?? 12_000));

  let attempt = 0;
  let lastError: unknown;
  while (attempt <= maxRetries) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, { ...init, signal: controller.signal });
        if (res.status === 429 || res.status >= 500) {
          const kind: ProviderErrorKind = res.status === 429 ? 'rate_limit' : 'http_error';
          if (attempt < maxRetries) {
            if (opts.providerId) {
              logProviderError({
                providerId: opts.providerId,
                operation: opts.operation || 'fetch',
                errorKind: kind,
                httpStatus: res.status,
                message: `HTTP ${res.status}; retrying attempt ${attempt + 1}/${maxRetries}`,
                retryCount: attempt + 1,
              });
            }
            await new Promise((r) => setTimeout(r, backoffBaseMs * 2 ** attempt));
            attempt++;
            continue;
          }
          if (opts.providerId) {
            logProviderError({
              providerId: opts.providerId,
              operation: opts.operation || 'fetch',
              errorKind: kind,
              httpStatus: res.status,
              message: `HTTP ${res.status} after ${attempt} retries`,
              retryCount: attempt,
            });
          }
        } else if ((res.status === 401 || res.status === 403) && opts.providerId) {
          logProviderError({
            providerId: opts.providerId,
            operation: opts.operation || 'fetch',
            errorKind: 'auth_failure',
            httpStatus: res.status,
            message: `Authentication/authorization failed (HTTP ${res.status})`,
            retryCount: attempt,
          });
        } else if (!res.ok && opts.providerId) {
          logProviderError({
            providerId: opts.providerId,
            operation: opts.operation || 'fetch',
            errorKind: 'http_error',
            httpStatus: res.status,
            message: `Upstream returned HTTP ${res.status}`,
            retryCount: attempt,
          });
        }
        return res;
      } finally {
        clearTimeout(timeout);
      }
    } catch (err) {
      lastError = err;
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      const kind: ProviderErrorKind = isTimeout ? 'timeout' : 'network_error';
      if (attempt < maxRetries) {
        if (opts.providerId) {
          logProviderError({
            providerId: opts.providerId,
            operation: opts.operation || 'fetch',
            errorKind: kind,
            message: `${err instanceof Error ? err.message : 'Network error'}; retrying attempt ${attempt + 1}/${maxRetries}`,
            retryCount: attempt + 1,
          });
        }
        await new Promise((r) => setTimeout(r, backoffBaseMs * 2 ** attempt));
        attempt++;
        continue;
      }
      if (opts.providerId) {
        logProviderError({
          providerId: opts.providerId,
          operation: opts.operation || 'fetch',
          errorKind: kind,
          message: `${err instanceof Error ? err.message : 'Network error'} after ${attempt} retries`,
          retryCount: attempt,
        });
      }
      break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Upstream network request failed.');
}

// Validate authorized partner feed URL (HTTPS only, blocks loopback & private/metadata IPs)
export function isSafePartnerHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0' ||
      host === '169.254.169.254' ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function ensureBookmaker(bookmakerName: string): { id: string; isCrystalbet: number } {
  const clean = safeText(bookmakerName, 80);
  const norm = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'unknown';
  const isCrystal = norm === 'crystalbet' || clean.toLowerCase().includes('crystalbet') ? 1 : 0;
  const id = isCrystal ? 'crystalbet' : norm;

  const existing = db
    .prepare('SELECT id, is_crystalbet FROM bookmakers WHERE id = ?')
    .get(id) as { id: string; is_crystalbet: number } | undefined;
  if (existing) {
    return { id: existing.id, isCrystalbet: existing.is_crystalbet };
  }

  db.prepare(
    'INSERT OR IGNORE INTO bookmakers(id, name, is_crystalbet, region) VALUES(?, ?, ?, ?)'
  ).run(id, isCrystal ? 'Crystalbet' : clean, isCrystal, isCrystal ? 'GE' : 'INT');

  return { id, isCrystalbet: isCrystal };
}

function mapReliabilityStatus(sourceType: 'provider' | 'imported' | 'manual' | 'demo'): string {
  if (sourceType === 'provider') return 'verified_provider';
  if (sourceType === 'imported') return 'verified_import';
  if (sourceType === 'manual') return 'manual_unverified';
  return 'demo';
}

export function upsertHistoricalMatch(input: {
  sportId: string;
  leagueName: string;
  country?: string | null;
  season?: string | null;
  round?: string | null;
  kickoffAt: string;
  homeTeam: string;
  awayTeam: string;
  status: 'prematch' | 'live' | 'finished' | 'postponed' | 'cancelled';
  homeScore?: number | null;
  awayScore?: number | null;
  htHomeScore?: number | null;
  htAwayScore?: number | null;
  periodScoresJson?: string | null;
  venue?: string | null;
  homeRank?: number | null;
  awayRank?: number | null;
  injuriesJson?: string | null;
  sourceType: 'provider' | 'imported' | 'manual' | 'demo';
  providerId?: string | null;
  externalEventId?: string | null;
  observedAt?: string | null;
  verificationStatus?: string | null;
}): { id: string; action: 'inserted' | 'updated' | 'skipped' } {
  const sport = input.sportId.toLowerCase() === 'ice-hockey' ? 'hockey' : input.sportId.toLowerCase();
  const homeNorm = normalizeName(input.homeTeam);
  const awayNorm = normalizeName(input.awayTeam);
  const kickoffIso = new Date(input.kickoffAt).toISOString();
  const matchDate = kickoffIso.slice(0, 10);
  const nowIso = new Date().toISOString();
  const observedIso =
    input.observedAt && !Number.isNaN(Date.parse(input.observedAt))
      ? new Date(input.observedAt).toISOString()
      : nowIso;
  const relStatus = input.verificationStatus || mapReliabilityStatus(input.sourceType);

  const existing = db
    .prepare(
      'SELECT id, status, home_score, away_score, ht_home_score, ht_away_score FROM historical_matches WHERE sport_id = ? AND home_team_norm = ? AND away_team_norm = ? AND kickoff_at = ?'
    )
    .get(sport, homeNorm, awayNorm, kickoffIso) as
    | {
        id: string;
        status: string;
        home_score: number | null;
        away_score: number | null;
        ht_home_score: number | null;
        ht_away_score: number | null;
      }
    | undefined;

  if (existing) {
    const scoreChanged =
      (input.homeScore !== undefined && input.homeScore !== existing.home_score) ||
      (input.awayScore !== undefined && input.awayScore !== existing.away_score) ||
      input.status !== existing.status ||
      (input.htHomeScore !== undefined && input.htHomeScore !== existing.ht_home_score);

    if (!scoreChanged) {
      return { id: existing.id, action: 'skipped' };
    }

    db.prepare(`
      UPDATE historical_matches
      SET status = ?,
          home_score = COALESCE(?, home_score),
          away_score = COALESCE(?, away_score),
          ht_home_score = COALESCE(?, ht_home_score),
          ht_away_score = COALESCE(?, ht_away_score),
          period_scores_json = COALESCE(?, period_scores_json),
          venue = COALESCE(?, venue),
          home_rank = COALESCE(?, home_rank),
          away_rank = COALESCE(?, away_rank),
          observed_at = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      input.status,
      input.homeScore ?? null,
      input.awayScore ?? null,
      input.htHomeScore ?? null,
      input.htAwayScore ?? null,
      input.periodScoresJson ?? null,
      input.venue ?? null,
      input.homeRank ?? null,
      input.awayRank ?? null,
      observedIso,
      existing.id
    );
    return { id: existing.id, action: 'updated' };
  }

  const id = randomUUID();
  db.prepare(`
    INSERT INTO historical_matches(
      id, sport_id, league_name, country, season, round, kickoff_at, match_date,
      home_team, away_team, home_team_norm, away_team_norm, status,
      home_score, away_score, ht_home_score, ht_away_score, period_scores_json,
      venue, home_rank, away_rank, injuries_json, source_type, provider_id, external_event_id,
      data_type, reliability_status, observed_at, imported_at, event_time, provenance, verification_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    sport,
    safeText(input.leagueName, 120) || 'Unknown League',
    input.country ? safeText(input.country, 80) : null,
    input.season ? safeText(input.season, 40) : null,
    input.round ? safeText(input.round, 80) : null,
    kickoffIso,
    matchDate,
    safeText(input.homeTeam, 120),
    safeText(input.awayTeam, 120),
    homeNorm,
    awayNorm,
    input.status,
    input.homeScore ?? null,
    input.awayScore ?? null,
    input.htHomeScore ?? null,
    input.htAwayScore ?? null,
    input.periodScoresJson ?? null,
    input.venue ? safeText(input.venue, 160) : null,
    input.homeRank ?? null,
    input.awayRank ?? null,
    input.injuriesJson ?? null,
    input.sourceType,
    input.providerId ?? null,
    input.externalEventId ? safeText(input.externalEventId, 120) : null,
    input.status === 'finished' ? 'match_result' : 'fixture_schedule',
    relStatus,
    observedIso,
    nowIso,
    kickoffIso,
    input.sourceType,
    relStatus
  );
  return { id, action: 'inserted' };
}

export function upsertOddsWithSnapshot(input: {
  matchId: string;
  bookmakerName: string;
  oddsPhase: 'prematch' | 'live';
  snapshotType: 'opening' | 'update' | 'closing';
  marketType: string;
  line?: string;
  homeOdds?: number | null;
  drawOdds?: number | null;
  awayOdds?: number | null;
  capturedAt: string;
  sourceType: 'provider' | 'imported' | 'manual' | 'demo';
  providerId?: string | null;
  externalId?: string | null;
  eventTime?: string | null;
  verificationStatus?: string | null;
}): { historicalOddsId: string; snapshotsInserted: number; snapshotsSkipped: number } {
  const { id: bookmakerId, isCrystalbet } = ensureBookmaker(input.bookmakerName);
  const market = safeText(input.marketType, 40) || '1X2';
  const line = safeText(input.line ?? '', 30);
  const capturedIso = new Date(input.capturedAt).toISOString();
  const importedIso = new Date().toISOString();

  let existing = db
    .prepare(
      'SELECT * FROM historical_odds WHERE match_id = ? AND bookmaker_id = ? AND odds_phase = ? AND market_type = ? AND line = ?'
    )
    .get(input.matchId, bookmakerId, input.oddsPhase, market, line) as Record<string, unknown> | undefined;

  let historicalOddsId: string;
  const relStatus = input.verificationStatus || mapReliabilityStatus(input.sourceType);
  const dataType = isCrystalbet === 1
    ? `crystalbet_${input.oddsPhase}_${input.snapshotType}`
    : `benchmark_${input.oddsPhase}_${input.snapshotType}`;
  if (!existing) {
    historicalOddsId = randomUUID();
    const isOpening = input.snapshotType === 'opening';
    const isClosing = input.snapshotType === 'closing';
    db.prepare(`
      INSERT INTO historical_odds(
        id, match_id, bookmaker_id, is_crystalbet, odds_phase, market_type, line,
        opening_home, opening_draw, opening_away,
        current_home, current_draw, current_away,
        closing_home, closing_draw, closing_away,
        opening_at, closing_at, source_type, provider_id, data_type, reliability_status,
        external_id, observed_at, imported_at, event_time, provenance, verification_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      historicalOddsId,
      input.matchId,
      bookmakerId,
      isCrystalbet,
      input.oddsPhase,
      market,
      line,
      input.homeOdds ?? null,
      input.drawOdds ?? null,
      input.awayOdds ?? null,
      input.homeOdds ?? null,
      input.drawOdds ?? null,
      input.awayOdds ?? null,
      isClosing ? input.homeOdds ?? null : null,
      isClosing ? input.drawOdds ?? null : null,
      isClosing ? input.awayOdds ?? null : null,
      isOpening ? capturedIso : capturedIso,
      isClosing ? capturedIso : null,
      input.sourceType,
      input.providerId ?? null,
      isCrystalbet === 1 ? `crystalbet_${input.oddsPhase}` : `benchmark_${input.oddsPhase}`,
      relStatus,
      input.externalId ? safeText(input.externalId, 120) : null,
      capturedIso,
      importedIso,
      input.eventTime && !Number.isNaN(Date.parse(input.eventTime)) ? new Date(input.eventTime).toISOString() : null,
      input.sourceType,
      relStatus
    );
  } else {
    historicalOddsId = String(existing.id);
    const existingOpeningAt = existing.opening_at ? String(existing.opening_at) : null;
    const existingClosingAt = existing.closing_at ? String(existing.closing_at) : null;
    const updateOpening =
      (input.snapshotType === 'opening' && (!existingOpeningAt || capturedIso <= existingOpeningAt)) ||
      (existingOpeningAt !== null && capturedIso < existingOpeningAt);
    const updateClosing =
      (input.snapshotType === 'closing' && (!existingClosingAt || capturedIso >= existingClosingAt)) ||
      (existingClosingAt === null && capturedIso > (existingOpeningAt ?? '')) ||
      (existingClosingAt !== null && capturedIso > existingClosingAt);

    const recordAudit = db.prepare(`
      INSERT INTO odds_audit_log(id, historical_odds_id, match_id, bookmaker_id, field_changed, old_value, new_value, source_type)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const auditDiff = (field: string, oldVal: unknown, newVal: number | string | null | undefined) => {
      if (newVal === null || newVal === undefined) return;
      const oldStr = oldVal === null || oldVal === undefined ? null : String(oldVal);
      const newStr = String(newVal);
      if (oldStr !== newStr) {
        recordAudit.run(randomUUID(), historicalOddsId, input.matchId, bookmakerId, field, oldStr, newStr, input.sourceType);
      }
    };

    if (updateOpening) {
      auditDiff('opening_home', existing.opening_home, input.homeOdds);
      auditDiff('opening_draw', existing.opening_draw, input.drawOdds);
      auditDiff('opening_away', existing.opening_away, input.awayOdds);
      auditDiff('opening_at', existing.opening_at, capturedIso);
    }
    auditDiff('current_home', existing.current_home, input.homeOdds);
    auditDiff('current_draw', existing.current_draw, input.drawOdds);
    auditDiff('current_away', existing.current_away, input.awayOdds);
    if (updateClosing) {
      auditDiff('closing_home', existing.closing_home, input.homeOdds);
      auditDiff('closing_draw', existing.closing_draw, input.drawOdds);
      auditDiff('closing_away', existing.closing_away, input.awayOdds);
      auditDiff('closing_at', existing.closing_at, capturedIso);
    }

    db.prepare(`
      UPDATE historical_odds
      SET opening_home = CASE WHEN ? THEN COALESCE(?, opening_home) ELSE opening_home END,
          opening_draw = CASE WHEN ? THEN COALESCE(?, opening_draw) ELSE opening_draw END,
          opening_away = CASE WHEN ? THEN COALESCE(?, opening_away) ELSE opening_away END,
          opening_at = CASE WHEN ? THEN ? ELSE opening_at END,
          current_home = COALESCE(?, current_home),
          current_draw = COALESCE(?, current_draw),
          current_away = COALESCE(?, current_away),
          closing_home = CASE WHEN ? THEN COALESCE(?, closing_home) ELSE closing_home END,
          closing_draw = CASE WHEN ? THEN COALESCE(?, closing_draw) ELSE closing_draw END,
          closing_away = CASE WHEN ? THEN COALESCE(?, closing_away) ELSE closing_away END,
          closing_at = CASE WHEN ? THEN ? ELSE closing_at END,
          observed_at = CASE WHEN observed_at IS NULL OR ? >= observed_at THEN ? ELSE observed_at END,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(
      updateOpening ? 1 : 0,
      input.homeOdds ?? null,
      updateOpening ? 1 : 0,
      input.drawOdds ?? null,
      updateOpening ? 1 : 0,
      input.awayOdds ?? null,
      updateOpening ? 1 : 0,
      capturedIso,
      input.homeOdds ?? null,
      input.drawOdds ?? null,
      input.awayOdds ?? null,
      updateClosing ? 1 : 0,
      input.homeOdds ?? null,
      updateClosing ? 1 : 0,
      input.drawOdds ?? null,
      updateClosing ? 1 : 0,
      input.awayOdds ?? null,
      updateClosing ? 1 : 0,
      capturedIso,
      capturedIso,
      capturedIso,
      historicalOddsId
    );
  }

  let snapshotsInserted = 0;
  let snapshotsSkipped = 0;
  const selections: Array<[string, number | null | undefined]> = [
    ['home', input.homeOdds],
    ['draw', input.drawOdds],
    ['away', input.awayOdds],
  ];

  const insertSnap = db.prepare(`
    INSERT OR IGNORE INTO odds_snapshots(
      id, match_id, historical_odds_id, bookmaker_id, is_crystalbet, odds_phase,
      snapshot_type, market_type, line, selection, odds, captured_at, source_type, provider_id,
      data_type, reliability_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const [sel, val] of selections) {
    if (typeof val !== 'number' || !Number.isFinite(val) || val <= 1) continue;
    const info = insertSnap.run(
      randomUUID(),
      input.matchId,
      historicalOddsId,
      bookmakerId,
      isCrystalbet,
      input.oddsPhase,
      input.snapshotType,
      market,
      line,
      sel,
      val,
      capturedIso,
      input.sourceType,
      input.providerId ?? null,
      dataType,
      relStatus
    );
    if (info.changes > 0) snapshotsInserted++;
    else snapshotsSkipped++;
  }

  return { historicalOddsId, snapshotsInserted, snapshotsSkipped };
}

function recordProviderStatus(
  providerId: string,
  fields: {
    healthStatus?: 'healthy' | 'degraded' | 'error' | 'unconfigured' | 'unavailable';
    configured?: number;
    lastCheckAt?: string;
    lastSyncAt?: string;
    lastSuccessAt?: string;
    lastError?: string | null;
    recordsDelta?: number;
    rateLimitRemaining?: number | null;
    coverageSummary?: string;
  }
) {
  db.prepare(`
    UPDATE data_source_status
    SET health_status = COALESCE(?, health_status),
        configured = COALESCE(?, configured),
        last_check_at = COALESCE(?, last_check_at),
        last_sync_at = COALESCE(?, last_sync_at),
        last_success_at = COALESCE(?, last_success_at),
        last_error = ?,
        records_synced = records_synced + COALESCE(?, 0),
        rate_limit_remaining = COALESCE(?, rate_limit_remaining),
        coverage_summary = COALESCE(?, coverage_summary),
        updated_at = CURRENT_TIMESTAMP
    WHERE provider_id = ?
  `).run(
    fields.healthStatus ?? null,
    fields.configured ?? null,
    fields.lastCheckAt ?? null,
    fields.lastSyncAt ?? null,
    fields.lastSuccessAt ?? null,
    fields.lastError === undefined ? null : fields.lastError,
    fields.recordsDelta ?? 0,
    fields.rateLimitRemaining ?? null,
    fields.coverageSummary ?? null,
    providerId
  );
}

// 1. OpenLigaDB Adapter (Public, Legal, Free German Football Historical Data)
const openLigaAdapter: ProviderAdapter = {
  id: 'openliga-db',
  async checkHealth(): Promise<ProviderHealthResult> {
    const checkedAt = new Date().toISOString();
    try {
      const res = await fetchWithRetry('https://api.openligadb.de/getcurrentgroup/bl1', {}, 1);
      if (!res.ok) {
        recordProviderStatus(this.id, {
          healthStatus: 'degraded',
          configured: 1,
          lastCheckAt: checkedAt,
          lastError: `HTTP ${res.status}`,
        });
        return {
          providerId: this.id,
          configured: true,
          healthStatus: 'degraded',
          message: `OpenLigaDB returned HTTP ${res.status}`,
          checkedAt,
        };
      }
      recordProviderStatus(this.id, {
        healthStatus: 'healthy',
        configured: 1,
        lastCheckAt: checkedAt,
        lastError: null,
      });
      return {
        providerId: this.id,
        configured: true,
        healthStatus: 'healthy',
        message: 'OpenLigaDB reachable (Bundesliga historical & live seasons available without API key).',
        checkedAt,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network unreachable';
      recordProviderStatus(this.id, {
        healthStatus: 'error',
        configured: 1,
        lastCheckAt: checkedAt,
        lastError: msg,
      });
      return {
        providerId: this.id,
        configured: true,
        healthStatus: 'error',
        message: `OpenLigaDB unreachable: ${msg}`,
        checkedAt,
      };
    }
  },
  async sync(options = {}): Promise<ProviderSyncResult> {
    const started = Date.now();
    const leagueCode = ['bl1', 'bl2'].includes(options.league || '') ? options.league! : 'bl1';
    const seasonYear = /^\d{4}$/.test(options.season || '') ? options.season! : '2024';
    const leagueName = leagueCode === 'bl1' ? 'German Bundesliga' : 'German 2. Bundesliga';
    const errors: string[] = [];
    let rowsImported = 0;
    let rowsUpdated = 0;
    let rowsSkipped = 0;

    const rl = checkRateLimit(this.id, 20);
    if (!rl.allowed) {
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported: 0,
        rowsUpdated: 0,
        rowsSkipped: 0,
        errors: ['Rate limit exceeded (20 req/min). Wait before retrying.'],
        message: 'Rate limit exceeded.',
        durationMs: Date.now() - started,
      };
    }

    try {
      const url = `https://api.openligadb.de/getmatchdata/${encodeURIComponent(leagueCode)}/${encodeURIComponent(seasonYear)}`;
      const res = await fetchWithRetry(url);
      if (!res.ok) {
        throw new Error(`OpenLigaDB HTTP ${res.status}`);
      }
      const data = (await res.json()) as Array<{
        matchID?: number;
        matchDateTimeUTC?: string;
        matchDateTime?: string;
        matchIsFinished?: boolean;
        group?: { groupName?: string };
        team1?: { teamName?: string };
        team2?: { teamName?: string };
        location?: { locationCity?: string; locationStadium?: string };
        matchResults?: Array<{
          resultTypeID?: number;
          pointsTeam1?: number;
          pointsTeam2?: number;
        }>;
      }>;

      if (!Array.isArray(data)) {
        throw new Error('Unexpected OpenLigaDB payload shape.');
      }

      db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of data) {
          const home = item.team1?.teamName?.trim();
          const away = item.team2?.teamName?.trim();
          const kickoff = item.matchDateTimeUTC || item.matchDateTime;
          if (!home || !away || !kickoff || Number.isNaN(Date.parse(kickoff))) {
            rowsSkipped++;
            continue;
          }
          const finalRes = item.matchResults?.find((r) => r.resultTypeID === 2);
          const htRes = item.matchResults?.find((r) => r.resultTypeID === 1);
          const finished = Boolean(item.matchIsFinished && finalRes);

          const result = upsertHistoricalMatch({
            sportId: 'football',
            leagueName,
            country: 'Germany',
            season: `${seasonYear}/${Number(seasonYear) + 1}`,
            round: item.group?.groupName ?? null,
            kickoffAt: kickoff,
            homeTeam: home,
            awayTeam: away,
            status: finished ? 'finished' : 'prematch',
            homeScore: finished ? finalRes?.pointsTeam1 ?? null : null,
            awayScore: finished ? finalRes?.pointsTeam2 ?? null : null,
            htHomeScore: htRes?.pointsTeam1 ?? null,
            htAwayScore: htRes?.pointsTeam2 ?? null,
            venue: item.location?.locationStadium || item.location?.locationCity || null,
            sourceType: 'provider',
            providerId: this.id,
            externalEventId: item.matchID ? String(item.matchID) : null,
          });
          if (result.action === 'inserted') rowsImported++;
          else if (result.action === 'updated') rowsUpdated++;
          else rowsSkipped++;
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }

      const now = new Date().toISOString();
      recordProviderStatus(this.id, {
        healthStatus: 'healthy',
        configured: 1,
        lastSyncAt: now,
        lastSuccessAt: now,
        lastError: null,
        recordsDelta: rowsImported,
        rateLimitRemaining: rl.remaining,
        coverageSummary: `${leagueName} ${seasonYear}/${Number(seasonYear) + 1} synced`,
      });

      return {
        providerId: this.id,
        status: 'completed',
        rowsTotal: data.length,
        rowsImported,
        rowsUpdated,
        rowsSkipped,
        errors,
        message: `Synced ${rowsImported} new, ${rowsUpdated} updated, ${rowsSkipped} unchanged fixtures from OpenLigaDB (${leagueName} ${seasonYear}).`,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sync failed';
      recordProviderStatus(this.id, {
        healthStatus: 'error',
        configured: 1,
        lastSyncAt: new Date().toISOString(),
        lastError: msg,
        rateLimitRemaining: rl.remaining,
      });
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported,
        rowsUpdated,
        rowsSkipped,
        errors: [msg],
        message: `OpenLigaDB sync failed: ${msg}`,
        durationMs: Date.now() - started,
      };
    }
  },
};

// 2. football-data.org v4 Adapter
const footballDataAdapter: ProviderAdapter = {
  id: 'football-data-org',
  async checkHealth(): Promise<ProviderHealthResult> {
    const checkedAt = new Date().toISOString();
    const apiKey = process.env.FOOTBALL_DATA_API_KEY?.trim();
    if (!apiKey) {
      recordProviderStatus(this.id, {
        healthStatus: 'unconfigured',
        configured: 0,
        lastCheckAt: checkedAt,
        lastError: null,
      });
      return {
        providerId: this.id,
        configured: false,
        healthStatus: 'unconfigured',
        message: 'Set FOOTBALL_DATA_API_KEY in server secrets to activate football-data.org.',
        checkedAt,
      };
    }
    try {
      const res = await fetchWithRetry('https://api.football-data.org/v4/competitions/PL', {
        headers: { 'X-Auth-Token': apiKey },
      });
      const ok = res.ok;
      recordProviderStatus(this.id, {
        healthStatus: ok ? 'healthy' : 'error',
        configured: 1,
        lastCheckAt: checkedAt,
        lastError: ok ? null : `HTTP ${res.status}`,
      });
      return {
        providerId: this.id,
        configured: true,
        healthStatus: ok ? 'healthy' : 'error',
        message: ok ? 'football-data.org authenticated and healthy.' : `football-data.org returned HTTP ${res.status}.`,
        checkedAt,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Request error';
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 1, lastCheckAt: checkedAt, lastError: msg });
      return { providerId: this.id, configured: true, healthStatus: 'error', message: msg, checkedAt };
    }
  },
  async sync(options = {}): Promise<ProviderSyncResult> {
    const started = Date.now();
    const apiKey = process.env.FOOTBALL_DATA_API_KEY?.trim();
    if (!apiKey) {
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported: 0,
        rowsUpdated: 0,
        rowsSkipped: 0,
        errors: ['FOOTBALL_DATA_API_KEY is not configured on the server.'],
        message: 'Provider not configured.',
        durationMs: Date.now() - started,
      };
    }
    const rl = checkRateLimit(this.id, 10);
    if (!rl.allowed) {
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported: 0,
        rowsUpdated: 0,
        rowsSkipped: 0,
        errors: ['Rate limit reached (10 req/min).'],
        message: 'Rate limited.',
        durationMs: Date.now() - started,
      };
    }
    const comp = /^[A-Z0-9]{2,4}$/.test(options.league || '') ? options.league! : 'PL';
    const seasonParam = /^\d{4}$/.test(options.season || '') ? `?season=${options.season}` : '';
    let rowsImported = 0,
      rowsUpdated = 0,
      rowsSkipped = 0;

    try {
      const res = await fetchWithRetry(
        `https://api.football-data.org/v4/competitions/${encodeURIComponent(comp)}/matches${seasonParam}`,
        { headers: { 'X-Auth-Token': apiKey } }
      );
      if (!res.ok) throw new Error(`football-data.org HTTP ${res.status}`);
      const payload = (await res.json()) as {
        competition?: { name?: string };
        matches?: Array<{
          id?: number;
          utcDate?: string;
          status?: string;
          matchday?: number;
          homeTeam?: { name?: string };
          awayTeam?: { name?: string };
          score?: {
            fullTime?: { home?: number | null; away?: number | null };
            halfTime?: { home?: number | null; away?: number | null };
          };
          season?: { startDate?: string };
        }>;
      };
      const matches = payload.matches ?? [];
      const leagueName = payload.competition?.name || comp;

      db.exec('BEGIN IMMEDIATE');
      try {
        for (const m of matches) {
          if (!m.homeTeam?.name || !m.awayTeam?.name || !m.utcDate) {
            rowsSkipped++;
            continue;
          }
          const mappedStatus =
            m.status === 'FINISHED'
              ? 'finished'
              : m.status === 'IN_PLAY' || m.status === 'PAUSED'
              ? 'live'
              : m.status === 'POSTPONED'
              ? 'postponed'
              : m.status === 'CANCELLED'
              ? 'cancelled'
              : 'prematch';
          const r = upsertHistoricalMatch({
            sportId: 'football',
            leagueName,
            season: m.season?.startDate?.slice(0, 4) ?? null,
            round: m.matchday ? `Matchday ${m.matchday}` : null,
            kickoffAt: m.utcDate,
            homeTeam: m.homeTeam.name,
            awayTeam: m.awayTeam.name,
            status: mappedStatus,
            homeScore: m.score?.fullTime?.home ?? null,
            awayScore: m.score?.fullTime?.away ?? null,
            htHomeScore: m.score?.halfTime?.home ?? null,
            htAwayScore: m.score?.halfTime?.away ?? null,
            sourceType: 'provider',
            providerId: this.id,
            externalEventId: m.id ? String(m.id) : null,
          });
          if (r.action === 'inserted') rowsImported++;
          else if (r.action === 'updated') rowsUpdated++;
          else rowsSkipped++;
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }

      const now = new Date().toISOString();
      recordProviderStatus(this.id, {
        healthStatus: 'healthy',
        configured: 1,
        lastSyncAt: now,
        lastSuccessAt: now,
        lastError: null,
        recordsDelta: rowsImported,
        rateLimitRemaining: rl.remaining,
        coverageSummary: `${leagueName} synced`,
      });
      return {
        providerId: this.id,
        status: 'completed',
        rowsTotal: matches.length,
        rowsImported,
        rowsUpdated,
        rowsSkipped,
        errors: [],
        message: `Synced ${rowsImported} new and ${rowsUpdated} updated fixtures from football-data.org (${leagueName}).`,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sync failed';
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 1, lastSyncAt: new Date().toISOString(), lastError: msg });
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported,
        rowsUpdated,
        rowsSkipped,
        errors: [msg],
        message: msg,
        durationMs: Date.now() - started,
      };
    }
  },
};

// 3. The Odds API v4 Adapter (Multi-Bookmaker Odds)
const theOddsApiAdapter: ProviderAdapter = {
  id: 'the-odds-api',
  async checkHealth(): Promise<ProviderHealthResult> {
    const checkedAt = new Date().toISOString();
    const apiKey = process.env.THE_ODDS_API_KEY?.trim();
    if (!apiKey) {
      recordProviderStatus(this.id, { healthStatus: 'unconfigured', configured: 0, lastCheckAt: checkedAt, lastError: null });
      return {
        providerId: this.id,
        configured: false,
        healthStatus: 'unconfigured',
        message: 'Set THE_ODDS_API_KEY on the server to pull licensed multi-bookmaker odds.',
        checkedAt,
      };
    }
    try {
      const res = await fetchWithRetry(`https://api.the-odds-api.com/v4/sports/?apiKey=${encodeURIComponent(apiKey)}`);
      const ok = res.ok;
      recordProviderStatus(this.id, { healthStatus: ok ? 'healthy' : 'error', configured: 1, lastCheckAt: checkedAt, lastError: ok ? null : `HTTP ${res.status}` });
      return {
        providerId: this.id,
        configured: true,
        healthStatus: ok ? 'healthy' : 'error',
        message: ok ? 'The Odds API connected and healthy.' : `The Odds API returned HTTP ${res.status}.`,
        checkedAt,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error';
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 1, lastCheckAt: checkedAt, lastError: msg });
      return { providerId: this.id, configured: true, healthStatus: 'error', message: msg, checkedAt };
    }
  },
  async sync(options = {}): Promise<ProviderSyncResult> {
    const started = Date.now();
    const apiKey = process.env.THE_ODDS_API_KEY?.trim();
    if (!apiKey) {
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported: 0,
        rowsUpdated: 0,
        rowsSkipped: 0,
        errors: ['THE_ODDS_API_KEY is not configured.'],
        message: 'Provider not configured.',
        durationMs: Date.now() - started,
      };
    }
    const sportKey = /^[a-z0-9_]+$/.test(options.league || '') ? options.league! : 'soccer_epl';
    const mappedSport = sportKey.startsWith('basketball')
      ? 'basketball'
      : sportKey.startsWith('tennis')
      ? 'tennis'
      : sportKey.startsWith('icehockey')
      ? 'hockey'
      : 'football';
    let rowsImported = 0,
      rowsUpdated = 0,
      rowsSkipped = 0;

    try {
      const url = `https://api.the-odds-api.com/v4/sports/${encodeURIComponent(sportKey)}/odds/?apiKey=${encodeURIComponent(apiKey)}&regions=eu&markets=h2h&oddsFormat=decimal`;
      const res = await fetchWithRetry(url);
      if (!res.ok) throw new Error(`The Odds API HTTP ${res.status}`);
      const events = (await res.json()) as Array<{
        id?: string;
        sport_title?: string;
        commence_time?: string;
        home_team?: string;
        away_team?: string;
        bookmakers?: Array<{
          title?: string;
          last_update?: string;
          markets?: Array<{ key?: string; outcomes?: Array<{ name?: string; price?: number }> }>;
        }>;
      }>;

      db.exec('BEGIN IMMEDIATE');
      try {
        for (const ev of events) {
          if (!ev.home_team || !ev.away_team || !ev.commence_time) continue;
          const mRes = upsertHistoricalMatch({
            sportId: mappedSport,
            leagueName: ev.sport_title || sportKey,
            kickoffAt: ev.commence_time,
            homeTeam: ev.home_team,
            awayTeam: ev.away_team,
            status: new Date(ev.commence_time).getTime() <= Date.now() ? 'live' : 'prematch',
            sourceType: 'provider',
            providerId: this.id,
            externalEventId: ev.id ?? null,
          });
          for (const bk of ev.bookmakers ?? []) {
            const h2h = bk.markets?.find((m) => m.key === 'h2h');
            if (!h2h?.outcomes?.length) continue;
            const homeO = h2h.outcomes.find((o) => o.name === ev.home_team)?.price ?? null;
            const awayO = h2h.outcomes.find((o) => o.name === ev.away_team)?.price ?? null;
            const drawO = h2h.outcomes.find((o) => o.name?.toLowerCase() === 'draw')?.price ?? null;
            const snap = upsertOddsWithSnapshot({
              matchId: mRes.id,
              bookmakerName: bk.title || 'External Bookmaker',
              oddsPhase: new Date(ev.commence_time).getTime() <= Date.now() ? 'live' : 'prematch',
              snapshotType: 'update',
              marketType: '1X2',
              homeOdds: homeO,
              drawOdds: drawO,
              awayOdds: awayO,
              capturedAt: bk.last_update || new Date().toISOString(),
              sourceType: 'provider',
              providerId: this.id,
            });
            rowsImported += snap.snapshotsInserted;
            rowsSkipped += snap.snapshotsSkipped;
          }
          if (mRes.action === 'updated') rowsUpdated++;
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }

      const now = new Date().toISOString();
      recordProviderStatus(this.id, {
        healthStatus: 'healthy',
        configured: 1,
        lastSyncAt: now,
        lastSuccessAt: now,
        lastError: null,
        recordsDelta: rowsImported,
      });
      return {
        providerId: this.id,
        status: 'completed',
        rowsTotal: events.length,
        rowsImported,
        rowsUpdated,
        rowsSkipped,
        errors: [],
        message: `Synced ${rowsImported} bookmaker odds snapshots from The Odds API.`,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sync failed';
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 1, lastSyncAt: new Date().toISOString(), lastError: msg });
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported,
        rowsUpdated,
        rowsSkipped,
        errors: [msg],
        message: msg,
        durationMs: Date.now() - started,
      };
    }
  },
};

// 4. API-Sports Multi-Sport Adapter
const apiSportsAdapter: ProviderAdapter = {
  id: 'api-sports',
  async checkHealth(): Promise<ProviderHealthResult> {
    const checkedAt = new Date().toISOString();
    const apiKey = process.env.API_SPORTS_KEY?.trim();
    if (!apiKey) {
      recordProviderStatus(this.id, { healthStatus: 'unconfigured', configured: 0, lastCheckAt: checkedAt, lastError: null });
      return {
        providerId: this.id,
        configured: false,
        healthStatus: 'unconfigured',
        message: 'Set API_SPORTS_KEY on the server to enable multi-sport stats, standings, and injuries.',
        checkedAt,
      };
    }
    try {
      const res = await fetchWithRetry('https://v3.football.api-sports.io/status', {
        headers: { 'x-apisports-key': apiKey },
      });
      const ok = res.ok;
      recordProviderStatus(this.id, { healthStatus: ok ? 'healthy' : 'error', configured: 1, lastCheckAt: checkedAt, lastError: ok ? null : `HTTP ${res.status}` });
      return {
        providerId: this.id,
        configured: true,
        healthStatus: ok ? 'healthy' : 'error',
        message: ok ? 'API-Sports authenticated and healthy.' : `API-Sports returned HTTP ${res.status}.`,
        checkedAt,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Network error';
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 1, lastCheckAt: checkedAt, lastError: msg });
      return { providerId: this.id, configured: true, healthStatus: 'error', message: msg, checkedAt };
    }
  },
  async sync(options = {}): Promise<ProviderSyncResult> {
    const started = Date.now();
    const apiKey = process.env.API_SPORTS_KEY?.trim();
    if (!apiKey) {
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported: 0,
        rowsUpdated: 0,
        rowsSkipped: 0,
        errors: ['API_SPORTS_KEY is not configured.'],
        message: 'Provider not configured.',
        durationMs: Date.now() - started,
      };
    }
    const leagueId = /^\d+$/.test(options.league || '') ? options.league! : '39';
    const season = /^\d{4}$/.test(options.season || '') ? options.season! : '2024';
    let rowsImported = 0,
      rowsUpdated = 0,
      rowsSkipped = 0;
    try {
      const res = await fetchWithRetry(
        `https://v3.football.api-sports.io/fixtures?league=${encodeURIComponent(leagueId)}&season=${encodeURIComponent(season)}`,
        { headers: { 'x-apisports-key': apiKey } }
      );
      if (!res.ok) throw new Error(`API-Sports HTTP ${res.status}`);
      const payload = (await res.json()) as {
        response?: Array<{
          fixture?: { id?: number; date?: string; venue?: { name?: string }; status?: { short?: string } };
          league?: { name?: string; country?: string; round?: string };
          teams?: { home?: { name?: string }; away?: { name?: string } };
          goals?: { home?: number | null; away?: number | null };
          score?: { halftime?: { home?: number | null; away?: number | null } };
        }>;
      };
      const items = payload.response ?? [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const it of items) {
          if (!it.teams?.home?.name || !it.teams?.away?.name || !it.fixture?.date) {
            rowsSkipped++;
            continue;
          }
          const st = it.fixture.status?.short ?? '';
          const mappedStatus = ['FT', 'AET', 'PEN'].includes(st)
            ? 'finished'
            : ['1H', '2H', 'HT', 'ET', 'LIVE'].includes(st)
            ? 'live'
            : st === 'PST'
            ? 'postponed'
            : st === 'CANC'
            ? 'cancelled'
            : 'prematch';
          const r = upsertHistoricalMatch({
            sportId: 'football',
            leagueName: it.league?.name || `League ${leagueId}`,
            country: it.league?.country ?? null,
            season,
            round: it.league?.round ?? null,
            kickoffAt: it.fixture.date,
            homeTeam: it.teams.home.name,
            awayTeam: it.teams.away.name,
            status: mappedStatus,
            homeScore: it.goals?.home ?? null,
            awayScore: it.goals?.away ?? null,
            htHomeScore: it.score?.halftime?.home ?? null,
            htAwayScore: it.score?.halftime?.away ?? null,
            venue: it.fixture.venue?.name ?? null,
            sourceType: 'provider',
            providerId: this.id,
            externalEventId: it.fixture.id ? String(it.fixture.id) : null,
          });
          if (r.action === 'inserted') rowsImported++;
          else if (r.action === 'updated') rowsUpdated++;
          else rowsSkipped++;
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      const now = new Date().toISOString();
      recordProviderStatus(this.id, { healthStatus: 'healthy', configured: 1, lastSyncAt: now, lastSuccessAt: now, lastError: null, recordsDelta: rowsImported });
      return {
        providerId: this.id,
        status: 'completed',
        rowsTotal: items.length,
        rowsImported,
        rowsUpdated,
        rowsSkipped,
        errors: [],
        message: `Synced ${rowsImported} fixtures from API-Sports.`,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sync failed';
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 1, lastSyncAt: new Date().toISOString(), lastError: msg });
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported,
        rowsUpdated,
        rowsSkipped,
        errors: [msg],
        message: msg,
        durationMs: Date.now() - started,
      };
    }
  },
};

// 5. Dedicated Crystalbet Authorized Connector (Compliant — Never Scrapes or Bypasses Restrictions)
const crystalbetConnector: ProviderAdapter = {
  id: 'crystalbet-connector',
  async checkHealth(): Promise<ProviderHealthResult> {
    const checkedAt = new Date().toISOString();
    const feedUrl = process.env.CRYSTALBET_FEED_URL?.trim();
    if (!feedUrl) {
      const note =
        'No official public Crystalbet historical odds API is available without partner authorization. Anti-bot and geo controls are respected (no scraping). Use Crystalbet CSV/Excel Import or set an authorized CRYSTALBET_FEED_URL.';
      recordProviderStatus(this.id, {
        healthStatus: 'unavailable',
        configured: 0,
        lastCheckAt: checkedAt,
        lastError: null,
        coverageSummary: note,
      });
      return {
        providerId: this.id,
        configured: false,
        healthStatus: 'unavailable',
        message: note,
        checkedAt,
      };
    }
    if (!isSafePartnerHttpsUrl(feedUrl)) {
      const errMsg = 'CRYSTALBET_FEED_URL must be a public HTTPS URL.';
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 0, lastCheckAt: checkedAt, lastError: errMsg });
      return { providerId: this.id, configured: false, healthStatus: 'error', message: errMsg, checkedAt };
    }
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (process.env.CRYSTALBET_API_KEY?.trim()) {
        headers.Authorization = `Bearer ${process.env.CRYSTALBET_API_KEY.trim()}`;
      }
      const res = await fetchWithRetry(feedUrl, { method: 'HEAD', headers }, 1);
      const ok = res.ok || res.status === 405;
      recordProviderStatus(this.id, {
        healthStatus: ok ? 'healthy' : 'error',
        configured: 1,
        lastCheckAt: checkedAt,
        lastError: ok ? null : `HTTP ${res.status}`,
      });
      return {
        providerId: this.id,
        configured: true,
        healthStatus: ok ? 'healthy' : 'error',
        message: ok ? 'Authorized Crystalbet feed endpoint reachable.' : `Feed returned HTTP ${res.status}.`,
        checkedAt,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Feed unreachable';
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 1, lastCheckAt: checkedAt, lastError: msg });
      return { providerId: this.id, configured: true, healthStatus: 'error', message: msg, checkedAt };
    }
  },
  async sync(): Promise<ProviderSyncResult> {
    const started = Date.now();
    const feedUrl = process.env.CRYSTALBET_FEED_URL?.trim();
    if (!feedUrl) {
      const limitation =
        'Official Crystalbet historical/live API is not publicly available without partner authorization. To preserve compliance, no scraping or anti-bot bypass is attempted. Import Crystalbet odds via CSV/Excel or configure CRYSTALBET_FEED_URL + CRYSTALBET_API_KEY.';
      recordProviderStatus(this.id, {
        healthStatus: 'unavailable',
        configured: 0,
        lastSyncAt: new Date().toISOString(),
        lastError: null,
        coverageSummary: limitation,
      });
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported: 0,
        rowsUpdated: 0,
        rowsSkipped: 0,
        errors: [limitation],
        message: limitation,
        durationMs: Date.now() - started,
      };
    }
    if (!isSafePartnerHttpsUrl(feedUrl)) {
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported: 0,
        rowsUpdated: 0,
        rowsSkipped: 0,
        errors: ['CRYSTALBET_FEED_URL rejected: must be a public HTTPS URL.'],
        message: 'Invalid feed URL.',
        durationMs: Date.now() - started,
      };
    }

    const headers: Record<string, string> = { Accept: 'application/json' };
    if (process.env.CRYSTALBET_API_KEY?.trim()) {
      headers.Authorization = `Bearer ${process.env.CRYSTALBET_API_KEY.trim()}`;
    }
    let rowsImported = 0,
      rowsSkipped = 0;

    try {
      const res = await fetchWithRetry(feedUrl, { headers });
      if (!res.ok) throw new Error(`Authorized Crystalbet feed HTTP ${res.status}`);
      const payload = (await res.json()) as {
        events?: Array<{
          sport?: string;
          league?: string;
          homeTeam?: string;
          awayTeam?: string;
          kickoffAt?: string;
          phase?: 'prematch' | 'live';
          snapshotType?: 'opening' | 'update' | 'closing';
          market?: string;
          line?: string;
          homeOdds?: number;
          drawOdds?: number;
          awayOdds?: number;
          capturedAt?: string;
        }>;
      };
      const events = Array.isArray(payload.events) ? payload.events : [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const ev of events) {
          if (!ev.homeTeam || !ev.awayTeam || !ev.kickoffAt) {
            rowsSkipped++;
            continue;
          }
          const m = upsertHistoricalMatch({
            sportId: ev.sport || 'football',
            leagueName: ev.league || 'Crystalbet Feed',
            kickoffAt: ev.kickoffAt,
            homeTeam: ev.homeTeam,
            awayTeam: ev.awayTeam,
            status: ev.phase === 'live' ? 'live' : 'prematch',
            sourceType: 'provider',
            providerId: this.id,
          });
          const snap = upsertOddsWithSnapshot({
            matchId: m.id,
            bookmakerName: 'Crystalbet',
            oddsPhase: ev.phase === 'live' ? 'live' : 'prematch',
            snapshotType: ev.snapshotType ?? 'update',
            marketType: ev.market || '1X2',
            line: ev.line ?? '',
            homeOdds: ev.homeOdds ?? null,
            drawOdds: ev.drawOdds ?? null,
            awayOdds: ev.awayOdds ?? null,
            capturedAt: ev.capturedAt || new Date().toISOString(),
            sourceType: 'provider',
            providerId: this.id,
          });
          rowsImported += snap.snapshotsInserted;
          rowsSkipped += snap.snapshotsSkipped;
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }

      const now = new Date().toISOString();
      recordProviderStatus(this.id, { healthStatus: 'healthy', configured: 1, lastSyncAt: now, lastSuccessAt: now, lastError: null, recordsDelta: rowsImported });
      return {
        providerId: this.id,
        status: 'completed',
        rowsTotal: events.length,
        rowsImported,
        rowsUpdated: 0,
        rowsSkipped,
        errors: [],
        message: `Synced ${rowsImported} Crystalbet odds snapshots.`,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Feed sync failed';
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 1, lastSyncAt: new Date().toISOString(), lastError: msg });
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported,
        rowsUpdated: 0,
        rowsSkipped,
        errors: [msg],
        message: msg,
        durationMs: Date.now() - started,
      };
    }
  },
};

// 6. BALLDONTLIE Official Basketball API v1 Adapter
const balldontlieBasketballAdapter: ProviderAdapter = {
  id: 'balldontlie-basketball',
  async checkHealth(): Promise<ProviderHealthResult> {
    const checkedAt = new Date().toISOString();
    const apiKey = process.env.BALLDONTLIE_API_KEY?.trim();
    if (!apiKey) {
      recordProviderStatus(this.id, {
        healthStatus: 'unconfigured',
        configured: 0,
        lastCheckAt: checkedAt,
        lastError: null,
      });
      return {
        providerId: this.id,
        configured: false,
        healthStatus: 'unconfigured',
        message: 'Set BALLDONTLIE_API_KEY on server to activate official BALLDONTLIE Basketball API v1.',
        checkedAt,
      };
    }
    try {
      const res = await fetchWithRetry(
        'https://api.balldontlie.io/v1/teams?per_page=1',
        { headers: { Authorization: apiKey } },
        { providerId: this.id, operation: 'health_check', maxRetries: 1 }
      );
      const ok = res.ok;
      recordProviderStatus(this.id, {
        healthStatus: ok ? 'healthy' : 'error',
        configured: 1,
        lastCheckAt: checkedAt,
        lastError: ok ? null : `HTTP ${res.status}`,
      });
      return {
        providerId: this.id,
        configured: true,
        healthStatus: ok ? 'healthy' : 'error',
        message: ok
          ? 'BALLDONTLIE Basketball API v1 authenticated and healthy.'
          : `BALLDONTLIE returned HTTP ${res.status}.`,
        checkedAt,
      };
    } catch (err) {
      const msg = sanitizeErrorMessage(err instanceof Error ? err.message : 'Network error');
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 1, lastCheckAt: checkedAt, lastError: msg });
      return { providerId: this.id, configured: true, healthStatus: 'error', message: msg, checkedAt };
    }
  },
  async sync(options = {}): Promise<ProviderSyncResult> {
    const started = Date.now();
    const apiKey = process.env.BALLDONTLIE_API_KEY?.trim();
    if (!apiKey) {
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported: 0,
        rowsUpdated: 0,
        rowsSkipped: 0,
        errors: ['BALLDONTLIE_API_KEY is not configured on the server.'],
        message: 'Provider not configured.',
        durationMs: Date.now() - started,
      };
    }
    const rl = checkRateLimit(this.id, 30);
    if (!rl.allowed) {
      logProviderError({
        providerId: this.id,
        operation: 'sync',
        errorKind: 'rate_limit',
        message: 'Local rate limit reached (30 req/min).',
      });
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported: 0,
        rowsUpdated: 0,
        rowsSkipped: 0,
        errors: ['Rate limit reached (30 req/min).'],
        message: 'Rate limited.',
        durationMs: Date.now() - started,
      };
    }

    const season = /^\d{4}$/.test(options.season || '') ? options.season! : '2024';
    let rowsImported = 0;
    let rowsUpdated = 0;
    let rowsSkipped = 0;
    try {
      const res = await fetchWithRetry(
        `https://api.balldontlie.io/v1/games?seasons[]=${encodeURIComponent(season)}&per_page=100`,
        { headers: { Authorization: apiKey } },
        { providerId: this.id, operation: 'sync', maxRetries: 2 }
      );
      if (!res.ok) throw new Error(`BALLDONTLIE HTTP ${res.status}`);
      const payload = (await res.json()) as {
        data?: Array<{
          id?: number;
          date?: string;
          datetime?: string;
          season?: number;
          status?: string;
          postseason?: boolean;
          home_team_score?: number | null;
          visitor_team_score?: number | null;
          home_team?: { full_name?: string; name?: string };
          visitor_team?: { full_name?: string; name?: string };
        }>;
      };
      const games = Array.isArray(payload.data) ? payload.data : [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const g of games) {
          const home = g.home_team?.full_name || g.home_team?.name;
          const away = g.visitor_team?.full_name || g.visitor_team?.name;
          const rawDate = g.datetime || g.date;
          if (!home || !away || !rawDate || Number.isNaN(Date.parse(rawDate))) {
            rowsSkipped++;
            continue;
          }
          const stLower = String(g.status || '').toLowerCase();
          const hasFinal =
            stLower.includes('final') &&
            typeof g.home_team_score === 'number' &&
            typeof g.visitor_team_score === 'number';
          const r = upsertHistoricalMatch({
            sportId: 'basketball',
            leagueName: 'NBA',
            country: 'USA',
            season: g.season ? String(g.season) : season,
            round: g.postseason ? 'Playoffs' : 'Regular Season',
            kickoffAt: rawDate,
            homeTeam: home,
            awayTeam: away,
            status: hasFinal ? 'finished' : stLower.includes('qtr') || stLower.includes('half') ? 'live' : 'prematch',
            homeScore: hasFinal ? g.home_team_score : null,
            awayScore: hasFinal ? g.visitor_team_score : null,
            sourceType: 'provider',
            providerId: this.id,
            externalEventId: g.id ? String(g.id) : null,
          });
          if (r.action === 'inserted') rowsImported++;
          else if (r.action === 'updated') rowsUpdated++;
          else rowsSkipped++;
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }

      const now = new Date().toISOString();
      recordProviderStatus(this.id, {
        healthStatus: 'healthy',
        configured: 1,
        lastSyncAt: now,
        lastSuccessAt: now,
        lastError: null,
        recordsDelta: rowsImported,
        rateLimitRemaining: rl.remaining,
        coverageSummary: `NBA ${season} synced (${rowsImported} new, ${rowsUpdated} updated)`,
      });
      return {
        providerId: this.id,
        status: 'completed',
        rowsTotal: games.length,
        rowsImported,
        rowsUpdated,
        rowsSkipped,
        errors: [],
        message: `Synced ${rowsImported} new and ${rowsUpdated} updated NBA games from BALLDONTLIE.`,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const msg = sanitizeErrorMessage(err instanceof Error ? err.message : 'Sync failed');
      recordProviderStatus(this.id, {
        healthStatus: 'error',
        configured: 1,
        lastSyncAt: new Date().toISOString(),
        lastError: msg,
        rateLimitRemaining: rl.remaining,
      });
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported,
        rowsUpdated,
        rowsSkipped,
        errors: [msg],
        message: msg,
        durationMs: Date.now() - started,
      };
    }
  },
};

// 7. Tennis Authorized HTTPS Partner Feed Adapter (Zero scraping / zero unverified endpoints)
const tennisAuthorizedFeedAdapter: ProviderAdapter = {
  id: 'tennis-authorized-feed',
  async checkHealth(): Promise<ProviderHealthResult> {
    const checkedAt = new Date().toISOString();
    const feedUrl = process.env.TENNIS_FEED_URL?.trim();
    if (!feedUrl) {
      const note =
        'No public Tennis API configured. Configure an authorized HTTPS TENNIS_FEED_URL (+ TENNIS_API_KEY) or import verified Tennis CSV/Excel history.';
      recordProviderStatus(this.id, {
        healthStatus: 'unconfigured',
        configured: 0,
        lastCheckAt: checkedAt,
        lastError: null,
        coverageSummary: note,
      });
      return {
        providerId: this.id,
        configured: false,
        healthStatus: 'unconfigured',
        message: note,
        checkedAt,
      };
    }
    if (!isSafePartnerHttpsUrl(feedUrl)) {
      const errMsg = 'TENNIS_FEED_URL rejected: must be a public HTTPS URL.';
      logProviderError({
        providerId: this.id,
        operation: 'health_check',
        errorKind: 'validation_error',
        message: errMsg,
      });
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 0, lastCheckAt: checkedAt, lastError: errMsg });
      return { providerId: this.id, configured: false, healthStatus: 'error', message: errMsg, checkedAt };
    }
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (process.env.TENNIS_API_KEY?.trim()) {
        headers.Authorization = `Bearer ${process.env.TENNIS_API_KEY.trim()}`;
      }
      const res = await fetchWithRetry(
        feedUrl,
        { method: 'HEAD', headers },
        { providerId: this.id, operation: 'health_check', maxRetries: 1 }
      );
      const ok = res.ok || res.status === 405;
      recordProviderStatus(this.id, {
        healthStatus: ok ? 'healthy' : 'error',
        configured: 1,
        lastCheckAt: checkedAt,
        lastError: ok ? null : `HTTP ${res.status}`,
      });
      return {
        providerId: this.id,
        configured: true,
        healthStatus: ok ? 'healthy' : 'error',
        message: ok ? 'Authorized Tennis feed endpoint reachable.' : `Tennis feed returned HTTP ${res.status}.`,
        checkedAt,
      };
    } catch (err) {
      const msg = sanitizeErrorMessage(err instanceof Error ? err.message : 'Feed unreachable');
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 1, lastCheckAt: checkedAt, lastError: msg });
      return { providerId: this.id, configured: true, healthStatus: 'error', message: msg, checkedAt };
    }
  },
  async sync(): Promise<ProviderSyncResult> {
    const started = Date.now();
    const feedUrl = process.env.TENNIS_FEED_URL?.trim();
    if (!feedUrl) {
      const msg = 'TENNIS_FEED_URL is not configured. Use CSV/Excel import or configure an authorized HTTPS feed.';
      recordProviderStatus(this.id, {
        healthStatus: 'unconfigured',
        configured: 0,
        lastSyncAt: new Date().toISOString(),
        lastError: null,
        coverageSummary: msg,
      });
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported: 0,
        rowsUpdated: 0,
        rowsSkipped: 0,
        errors: [msg],
        message: msg,
        durationMs: Date.now() - started,
      };
    }
    if (!isSafePartnerHttpsUrl(feedUrl)) {
      const errMsg = 'TENNIS_FEED_URL rejected: must be a public HTTPS URL.';
      logProviderError({
        providerId: this.id,
        operation: 'sync',
        errorKind: 'validation_error',
        message: errMsg,
      });
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported: 0,
        rowsUpdated: 0,
        rowsSkipped: 0,
        errors: [errMsg],
        message: 'Invalid feed URL.',
        durationMs: Date.now() - started,
      };
    }

    const headers: Record<string, string> = { Accept: 'application/json' };
    if (process.env.TENNIS_API_KEY?.trim()) {
      headers.Authorization = `Bearer ${process.env.TENNIS_API_KEY.trim()}`;
    }
    let rowsImported = 0;
    let rowsUpdated = 0;
    let rowsSkipped = 0;
    try {
      const res = await fetchWithRetry(
        feedUrl,
        { headers },
        { providerId: this.id, operation: 'sync', maxRetries: 2 }
      );
      if (!res.ok) throw new Error(`Authorized Tennis feed HTTP ${res.status}`);
      const payload = (await res.json()) as {
        matches?: Array<{
          externalId?: string;
          tournament?: string;
          round?: string;
          kickoffAt?: string;
          homePlayer?: string;
          awayPlayer?: string;
          status?: 'prematch' | 'live' | 'finished' | 'postponed' | 'cancelled';
          homeSets?: number | null;
          awaySets?: number | null;
          periodScores?: string | null;
          homeOdds?: number | null;
          awayOdds?: number | null;
          bookmaker?: string;
          capturedAt?: string;
        }>;
      };
      const matches = Array.isArray(payload.matches) ? payload.matches : [];
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const m of matches) {
          if (!m.homePlayer || !m.awayPlayer || !m.kickoffAt || Number.isNaN(Date.parse(m.kickoffAt))) {
            rowsSkipped++;
            continue;
          }
          const r = upsertHistoricalMatch({
            sportId: 'tennis',
            leagueName: m.tournament || 'Authorized Tennis Feed',
            round: m.round ?? null,
            kickoffAt: m.kickoffAt,
            homeTeam: m.homePlayer,
            awayTeam: m.awayPlayer,
            status: m.status || 'prematch',
            homeScore: m.homeSets ?? null,
            awayScore: m.awaySets ?? null,
            periodScoresJson: m.periodScores ?? null,
            sourceType: 'provider',
            providerId: this.id,
            externalEventId: m.externalId ?? null,
          });
          if (r.action === 'inserted') rowsImported++;
          else if (r.action === 'updated') rowsUpdated++;
          else rowsSkipped++;

          if (typeof m.homeOdds === 'number' && m.homeOdds > 1 && typeof m.awayOdds === 'number' && m.awayOdds > 1) {
            upsertOddsWithSnapshot({
              matchId: r.id,
              bookmakerName: m.bookmaker || 'Partner Feed',
              oddsPhase: m.status === 'live' ? 'live' : 'prematch',
              snapshotType: m.status === 'finished' ? 'closing' : 'update',
              marketType: 'ML',
              homeOdds: m.homeOdds,
              awayOdds: m.awayOdds,
              capturedAt: m.capturedAt || new Date().toISOString(),
              sourceType: 'provider',
              providerId: this.id,
              eventTime: m.kickoffAt,
            });
          }
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }

      const now = new Date().toISOString();
      recordProviderStatus(this.id, {
        healthStatus: 'healthy',
        configured: 1,
        lastSyncAt: now,
        lastSuccessAt: now,
        lastError: null,
        recordsDelta: rowsImported,
        coverageSummary: `Tennis feed synced (${rowsImported} new, ${rowsUpdated} updated)`,
      });
      return {
        providerId: this.id,
        status: 'completed',
        rowsTotal: matches.length,
        rowsImported,
        rowsUpdated,
        rowsSkipped,
        errors: [],
        message: `Synced ${rowsImported} new and ${rowsUpdated} updated Tennis matches.`,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const msg = sanitizeErrorMessage(err instanceof Error ? err.message : 'Feed sync failed');
      recordProviderStatus(this.id, { healthStatus: 'error', configured: 1, lastSyncAt: new Date().toISOString(), lastError: msg });
      return {
        providerId: this.id,
        status: 'failed',
        rowsTotal: 0,
        rowsImported,
        rowsUpdated,
        rowsSkipped,
        errors: [msg],
        message: msg,
        durationMs: Date.now() - started,
      };
    }
  },
};

export const PROVIDER_ADAPTERS: Record<string, ProviderAdapter> = {
  'openliga-db': openLigaAdapter,
  'football-data-org': footballDataAdapter,
  'the-odds-api': theOddsApiAdapter,
  'api-sports': apiSportsAdapter,
  'crystalbet-connector': crystalbetConnector,
  'balldontlie-basketball': balldontlieBasketballAdapter,
  'tennis-authorized-feed': tennisAuthorizedFeedAdapter,
};
