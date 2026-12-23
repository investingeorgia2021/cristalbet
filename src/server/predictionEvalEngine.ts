import { randomUUID } from 'node:crypto';
import { db } from './db.ts';
import { computeExpectedCalibrationError } from './sportModels.ts';
import { getRateLimiterStatus } from './rateLimiter.ts';

function clampP(p: number): number {
  return Math.max(1e-6, Math.min(1 - 1e-6, p));
}

// ---------------- Independent Prediction Evaluation Engine ----------------
export function evaluateTrackedPredictions(filters?: {
  sportId?: string;
  leagueName?: string;
  marketType?: string;
}) {
  const clauses: string[] = ['1 = 1'];
  const args: string[] = [];
  if (filters?.sportId && filters.sportId !== 'all') {
    clauses.push('pt.sport_id = ?');
    args.push(filters.sportId === 'ice-hockey' ? 'hockey' : filters.sportId);
  }
  if (filters?.leagueName && filters.leagueName !== 'all') {
    clauses.push('pt.league_name = ?');
    args.push(filters.leagueName);
  }
  if (filters?.marketType && filters.marketType !== 'all') {
    clauses.push('pt.market_type = ?');
    args.push(filters.marketType);
  }

  const rows = db
    .prepare(`
      SELECT pt.*
      FROM prediction_tracking pt
      WHERE ${clauses.join(' AND ')}
      ORDER BY pt.predicted_at DESC
      LIMIT 500
    `)
    .all(...args) as Array<Record<string, unknown>>;

  const settled = rows.filter((r) => r.settled_at !== null && r.actual_outcome !== null);
  const unsettled = rows.filter((r) => r.settled_at === null);

  let brierSum = 0;
  let llSum = 0;
  let hits = 0;
  const clvVals: number[] = [];
  const leadTimesMin: number[] = [];
  const bins = Array.from({ length: 10 }, () => ({ predSum: 0, obsSum: 0, count: 0 }));

  const byMarket = new Map<string, { n: number; brier: number; ll: number; hits: number; clvs: number[] }>();
  const byLeague = new Map<string, { n: number; brier: number; ll: number; hits: number; clvs: number[] }>();

  const enriched = rows.map((r) => {
    const predMs = Date.parse(String(r.predicted_at));
    const koMs = r.kickoff_at ? Date.parse(String(r.kickoff_at)) : NaN;
    const leadTimeMinutes =
      Number.isFinite(predMs) && Number.isFinite(koMs) ? Math.round((koMs - predMs) / 60_000) : null;
    if (leadTimeMinutes !== null && leadTimeMinutes >= 0) leadTimesMin.push(leadTimeMinutes);

    const isSettled = r.settled_at !== null && r.actual_outcome !== null;
    if (isSettled) {
      const probs = JSON.parse(String(r.probabilities_json || '{}')) as {
        home: number;
        draw: number;
        away: number;
      };
      const rawSum = (probs.home ?? 0) + (probs.draw ?? 0) + (probs.away ?? 0);
      const scale = rawSum <= 1.5 ? 1 : 100;
      const pH = (probs.home ?? 0) / scale;
      const pD = (probs.draw ?? 0) / scale;
      const pA = (probs.away ?? 0) / scale;
      const actual = String(r.actual_outcome) as 'home' | 'draw' | 'away';
      const yH = actual === 'home' ? 1 : 0;
      const yD = actual === 'draw' ? 1 : 0;
      const yA = actual === 'away' ? 1 : 0;

      const brier = Number(r.brier_error ?? ((pH - yH) ** 2 + (pD - yD) ** 2 + (pA - yA) ** 2));
      const pAct = clampP(actual === 'home' ? pH : actual === 'draw' ? pD : pA);
      const ll = Number(r.log_loss_error ?? -Math.log(pAct));
      const hit = String(r.most_likely_outcome) === actual ? 1 : 0;

      brierSum += brier;
      llSum += ll;
      hits += hit;

      const clv = r.clv_pct !== null ? Number(r.clv_pct) : null;
      if (clv !== null && Number.isFinite(clv)) clvVals.push(clv);

      const pairs: Array<[number, number]> =
        String(r.market_type) === '1X2'
          ? [[pH, yH], [pD, yD], [pA, yA]]
          : [[pH, yH], [pA, yA]];
      for (const [p, y] of pairs) {
        const idx = Math.min(9, Math.max(0, Math.floor(Math.max(0, Math.min(0.9999, p)) * 10)));
        bins[idx].predSum += p;
        bins[idx].obsSum += y;
        bins[idx].count++;
      }

      const mKey = String(r.market_type);
      const mb = byMarket.get(mKey) ?? { n: 0, brier: 0, ll: 0, hits: 0, clvs: [] };
      mb.n++;
      mb.brier += brier;
      mb.ll += ll;
      mb.hits += hit;
      if (clv !== null && Number.isFinite(clv)) mb.clvs.push(clv);
      byMarket.set(mKey, mb);

      const lKey = r.league_name ? String(r.league_name) : 'Unassigned';
      const lb = byLeague.get(lKey) ?? { n: 0, brier: 0, ll: 0, hits: 0, clvs: [] };
      lb.n++;
      lb.brier += brier;
      lb.ll += ll;
      lb.hits += hit;
      if (clv !== null && Number.isFinite(clv)) lb.clvs.push(clv);
      byLeague.set(lKey, lb);
    }

    return {
      id: String(r.id),
      matchId: r.match_id ? String(r.match_id) : null,
      sportId: String(r.sport_id),
      leagueName: r.league_name ? String(r.league_name) : null,
      homeTeam: String(r.home_team),
      awayTeam: String(r.away_team),
      marketType: String(r.market_type),
      predictedAt: String(r.predicted_at),
      kickoffAt: r.kickoff_at ? String(r.kickoff_at) : null,
      leadTimeMinutes,
      modelVersionTag: String(r.model_version_tag),
      probabilities: JSON.parse(String(r.probabilities_json || '{}')),
      mostLikelyOutcome: String(r.most_likely_outcome),
      oddsSnapshot: r.odds_snapshot_json ? JSON.parse(String(r.odds_snapshot_json)) : null,
      crystalbetOdds: r.crystalbet_odds_json ? JSON.parse(String(r.crystalbet_odds_json)) : null,
      dataQualityScore: r.data_quality_score !== null ? Number(r.data_quality_score) : null,
      actualOutcome: r.actual_outcome ? String(r.actual_outcome) : null,
      actualScore: r.actual_score ? String(r.actual_score) : null,
      settlementStatus: isSettled ? 'settled' : r.match_id ? 'pending_result' : 'unmatched',
      settledAt: r.settled_at ? String(r.settled_at) : null,
      clvPct: r.clv_pct !== null ? Number(r.clv_pct) : null,
    };
  });

  const calibrationCurve = bins
    .map((b, i) => ({ b, i }))
    .filter(({ b }) => b.count > 0)
    .map(({ b, i }) => ({
      bin: `${i * 10}-${i * 10 + 10}%`,
      predictedPct: Number(((b.predSum / b.count) * 100).toFixed(1)),
      observedPct: Number(((b.obsSum / b.count) * 100).toFixed(1)),
      count: b.count,
    }));

  const mapBreakdown = (m: Map<string, { n: number; brier: number; ll: number; hits: number; clvs: number[] }>) =>
    Array.from(m.entries()).map(([key, v]) => ({
      key,
      sampleSize: v.n,
      brierScore: Number((v.brier / v.n).toFixed(4)),
      logLoss: Number((v.ll / v.n).toFixed(4)),
      accuracyPct: Number(((v.hits / v.n) * 100).toFixed(1)),
      avgClvPct: v.clvs.length ? Number((v.clvs.reduce((a, b) => a + b, 0) / v.clvs.length).toFixed(2)) : null,
    }));

  const nSettled = settled.length;
  return {
    status: nSettled > 0 ? ('ok' as const) : ('insufficient_data' as const),
    summary: {
      totalTracked: rows.length,
      settledCount: nSettled,
      unsettledCount: unsettled.length,
      avgLeadTimeMinutes: leadTimesMin.length
        ? Math.round(leadTimesMin.reduce((a, b) => a + b, 0) / leadTimesMin.length)
        : null,
      brierScore: nSettled > 0 ? Number((brierSum / nSettled).toFixed(4)) : null,
      logLoss: nSettled > 0 ? Number((llSum / nSettled).toFixed(4)) : null,
      ece: nSettled > 0 ? computeExpectedCalibrationError(calibrationCurve) : null,
      accuracyPct: nSettled > 0 ? Number(((hits / nSettled) * 100).toFixed(1)) : null,
      avgClvPct: clvVals.length ? Number((clvVals.reduce((a, b) => a + b, 0) / clvVals.length).toFixed(2)) : null,
      clvSampleSize: clvVals.length,
      // Realized tracked ROI omitted unless verified closing odds & stakes exist on >=10 settled fixtures
      roiPct: null as number | null,
      roiStatus: 'insufficient_data' as const,
    },
    calibrationCurve,
    byMarket: mapBreakdown(byMarket),
    byLeague: mapBreakdown(byLeague),
    predictions: enriched.slice(0, 100),
  };
}

// ---------------- Data Source Reliability & Quarantine Scanner ----------------
export function getSourceReliabilityReport(options?: { includeSensitive?: boolean }) {
  const includeSensitive = options?.includeSensitive ?? false;
  const providers = db
    .prepare(`
      SELECT p.id, p.name, p.category, p.reliability_tier,
             s.health_status, s.configured, s.last_success_at, s.last_error, s.records_synced
      FROM data_providers p
      LEFT JOIN data_source_status s ON s.provider_id = p.id
      ORDER BY p.id ASC
    `)
    .all() as Array<Record<string, unknown>>;

  const sources = providers.map((p) => {
    const pid = String(p.id);
    // H5: Exclude quarantined matches from verified reliability metrics
    const matchStats = db
      .prepare(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN kickoff_at IS NOT NULL AND kickoff_at != '' THEN 1 ELSE 0 END) AS with_kickoff,
               SUM(CASE WHEN status = 'finished' AND (home_score IS NULL OR away_score IS NULL) THEN 1 ELSE 0 END) AS missing_scores
        FROM historical_matches
        WHERE provider_id = ?
          AND source_type != 'demo'
          AND NOT EXISTS (
            SELECT 1 FROM data_quarantine dq
            WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = historical_matches.id
          )
      `)
      .get(pid) as { total: number; with_kickoff: number | null; missing_scores: number | null };

    const dupRow = db
      .prepare(`
        SELECT COUNT(*) AS dup_groups FROM (
          SELECT sport_id, home_team_norm, away_team_norm, match_date, COUNT(*) AS c
          FROM historical_matches
          WHERE provider_id = ?
            AND source_type != 'demo'
            AND NOT EXISTS (
              SELECT 1 FROM data_quarantine dq
              WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = historical_matches.id
            )
          GROUP BY sport_id, home_team_norm, away_team_norm, match_date
          HAVING c > 1
        )
      `)
      .get(pid) as { dup_groups: number };

    const jobErrors = db
      .prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed_jobs,
          COALESCE(SUM(CASE WHEN status = 'partial' THEN 1 ELSE 0 END), 0) AS partial_jobs
        FROM data_import_jobs
        WHERE provider_id = ? OR source_label LIKE ?
      `)
      .get(pid, `%${pid}%`) as { failed_jobs: number; partial_jobs: number };

    const quarantined = db
      .prepare("SELECT COUNT(*) AS n FROM data_quarantine WHERE source_id = ? AND status = 'quarantined'")
      .get(pid) as { n: number };

    const total = matchStats.total || 0;
    const completenessPct =
      total > 0 ? Number((((total - (matchStats.missing_scores ?? 0)) / total) * 100).toFixed(1)) : null;
    const timestampReliabilityPct =
      total > 0 ? Number((((matchStats.with_kickoff ?? 0) / total) * 100).toFixed(1)) : null;
    const duplicateRatePct =
      total > 0 ? Number(((dupRow.dup_groups / total) * 100).toFixed(2)) : null;

    let qualityScore: number | null = null;
    if (total > 0) {
      qualityScore = Number(
        Math.max(
          0,
          Math.min(
            100,
            (completenessPct ?? 0) * 0.45 +
              (timestampReliabilityPct ?? 0) * 0.35 +
              Math.max(0, 100 - (duplicateRatePct ?? 0) * 10) * 0.2 -
              Math.min(20, quarantined.n * 2)
          )
        ).toFixed(1)
      );
    }

    return {
      sourceId: pid,
      name: String(p.name),
      category: String(p.category),
      reliabilityTier: String(p.reliability_tier),
      healthStatus: p.health_status ? String(p.health_status) : 'unknown',
      configured: Number(p.configured) === 1,
      lastSuccessAt: p.last_success_at ? String(p.last_success_at) : null,
      hasError: Boolean(p.last_error),
      lastError: includeSensitive && p.last_error ? String(p.last_error).slice(0, 200) : null,
      recordsSynced: Number(p.records_synced ?? 0),
      totalMatches: total, // strictly verified, non-quarantined matches
      completenessPct,
      timestampReliabilityPct,
      duplicateRatePct,
      errorCount: Number(jobErrors.failed_jobs ?? 0) + Number(jobErrors.partial_jobs ?? 0) + (p.last_error ? 1 : 0),
      quarantinedCount: quarantined.n,
      qualityScore,
    };
  });

  const totalQuarantined = (
    db.prepare("SELECT COUNT(*) AS n FROM data_quarantine WHERE status = 'quarantined'").get() as { n: number }
  ).n;

  return { sources, totalQuarantined };
}

// Automatically scan SQLite tables for anomalous/inconsistent rows and quarantine them
export function runQuarantineScan(): { newlyQuarantined: number; totalQuarantined: number } {
  let newlyQuarantined = 0;
  const ins = db.prepare(`
    INSERT OR IGNORE INTO data_quarantine(id, entity_type, entity_id, source_id, severity, reason, details_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  // 1) Finished matches missing scores or with negative scores
  const badMatches = db
    .prepare(`
      SELECT id, provider_id, status, home_score, away_score, kickoff_at
      FROM historical_matches
      WHERE source_type != 'demo'
        AND (
          (status = 'finished' AND (home_score IS NULL OR away_score IS NULL))
          OR home_score < 0
          OR away_score < 0
        )
    `)
    .all() as Array<{ id: string; provider_id: string | null; status: string; home_score: number | null; away_score: number | null }>;

  for (const m of badMatches) {
    const info = ins.run(
      randomUUID(),
      'match',
      m.id,
      m.provider_id,
      'high',
      'finished_match_invalid_or_missing_score',
      JSON.stringify({ status: m.status, homeScore: m.home_score, awayScore: m.away_score })
    );
    if (info.changes > 0) newlyQuarantined++;
  }

  // 2) Odds rows with reversed opening/closing timestamps
  const reversedOdds = db
    .prepare(`
      SELECT id, provider_id, opening_at, closing_at, market_type
      FROM historical_odds
      WHERE source_type != 'demo'
        AND opening_at IS NOT NULL
        AND closing_at IS NOT NULL
        AND closing_at < opening_at
    `)
    .all() as Array<{ id: string; provider_id: string | null; opening_at: string; closing_at: string; market_type: string }>;

  for (const o of reversedOdds) {
    const info = ins.run(
      randomUUID(),
      'odds',
      o.id,
      o.provider_id,
      'medium',
      'odds_closing_before_opening',
      JSON.stringify({ openingAt: o.opening_at, closingAt: o.closing_at, marketType: o.market_type })
    );
    if (info.changes > 0) newlyQuarantined++;
  }

  // 3) 1X2 odds missing draw leg when opening/closing present
  const missingDraw = db
    .prepare(`
      SELECT id, provider_id, market_type
      FROM historical_odds
      WHERE source_type != 'demo'
        AND market_type = '1X2'
        AND (
          (closing_at IS NOT NULL AND closing_draw IS NULL)
          OR (opening_at IS NOT NULL AND opening_draw IS NULL)
        )
    `)
    .all() as Array<{ id: string; provider_id: string | null; market_type: string }>;

  for (const o of missingDraw) {
    const info = ins.run(
      randomUUID(),
      'odds',
      o.id,
      o.provider_id,
      'medium',
      'odds_incomplete_1x2_missing_draw',
      JSON.stringify({ marketType: o.market_type })
    );
    if (info.changes > 0) newlyQuarantined++;
  }

  const totalQuarantined = (
    db.prepare("SELECT COUNT(*) AS n FROM data_quarantine WHERE status = 'quarantined'").get() as { n: number }
  ).n;
  return { newlyQuarantined, totalQuarantined };
}

export function listQuarantineItems(limit = 50) {
  return db
    .prepare('SELECT * FROM data_quarantine ORDER BY detected_at DESC LIMIT ?')
    .all(Math.max(1, Math.min(200, limit)));
}

export function resolveQuarantineItem(id: string, resolutionNote?: string) {
  const row = db.prepare('SELECT * FROM data_quarantine WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  if (row.status === 'resolved') {
    return { id, status: 'resolved' as const, alreadyResolved: true };
  }
  let details: Record<string, unknown> = {};
  try {
    details = JSON.parse(String(row.details_json || '{}')) as Record<string, unknown>;
  } catch {
    details = {};
  }
  details.resolutionNote = resolutionNote ? resolutionNote.slice(0, 240) : 'Manually verified and resolved by admin.';
  const resolvedAt = new Date().toISOString();
  db.prepare(
    "UPDATE data_quarantine SET status = 'resolved', resolved_at = ?, details_json = ? WHERE id = ?"
  ).run(resolvedAt, JSON.stringify(details), id);
  return { id, status: 'resolved' as const, resolvedAt, alreadyResolved: false };
}

export function recheckQuarantineItem(id: string): {
  found: boolean;
  resolved: boolean;
  status: string | null;
  reason: string;
} {
  const row = db.prepare('SELECT * FROM data_quarantine WHERE id = ?').get(id) as
    | { id: string; entity_type: string; entity_id: string; reason: string; status: string }
    | undefined;
  if (!row) {
    return { found: false, resolved: false, status: null, reason: 'Quarantine entry not found.' };
  }
  if (row.status === 'resolved') {
    return { found: true, resolved: true, status: 'resolved', reason: 'Already resolved.' };
  }

  let defectFixed = false;
  let checkMessage = 'Defect is still present.';

  if (row.entity_type === 'match' && row.reason === 'finished_match_invalid_or_missing_score') {
    const m = db
      .prepare('SELECT status, home_score, away_score FROM historical_matches WHERE id = ?')
      .get(row.entity_id) as { status: string; home_score: number | null; away_score: number | null } | undefined;
    if (!m) {
      defectFixed = true;
      checkMessage = 'Referenced match record no longer exists.';
    } else if (
      m.status !== 'finished' ||
      (m.home_score !== null && m.away_score !== null && m.home_score >= 0 && m.away_score >= 0)
    ) {
      defectFixed = true;
      checkMessage = 'Match score defect cleared after recheck.';
    }
  } else if (row.entity_type === 'odds' && row.reason === 'odds_closing_before_opening') {
    const o = db
      .prepare('SELECT opening_at, closing_at FROM historical_odds WHERE id = ?')
      .get(row.entity_id) as { opening_at: string | null; closing_at: string | null } | undefined;
    if (!o || !o.opening_at || !o.closing_at || o.closing_at >= o.opening_at) {
      defectFixed = true;
      checkMessage = 'Odds timestamp ordering defect cleared after recheck.';
    }
  } else if (row.entity_type === 'odds' && row.reason === 'odds_incomplete_1x2_missing_draw') {
    const o = db
      .prepare('SELECT market_type, opening_at, opening_draw, closing_at, closing_draw FROM historical_odds WHERE id = ?')
      .get(row.entity_id) as
      | {
          market_type: string;
          opening_at: string | null;
          opening_draw: number | null;
          closing_at: string | null;
          closing_draw: number | null;
        }
      | undefined;
    if (
      !o ||
      o.market_type !== '1X2' ||
      ((!o.closing_at || (o.closing_draw !== null && o.closing_draw > 1)) &&
        (!o.opening_at || (o.opening_draw !== null && o.opening_draw > 1)))
    ) {
      defectFixed = true;
      checkMessage = '1X2 draw leg completeness defect cleared after recheck.';
    }
  }

  if (defectFixed) {
    resolveQuarantineItem(id, checkMessage);
    return { found: true, resolved: true, status: 'resolved', reason: checkMessage };
  }
  return { found: true, resolved: false, status: 'quarantined', reason: checkMessage };
}

// ---------------- Live Monitoring Snapshot (Real SQLite Only — Redacted for Public Callers) ----------------
export function getMonitoringSnapshot(options?: { includeSensitive?: boolean }) {
  const includeSensitive = options?.includeSensitive ?? false;
  const rawRl = getRateLimiterStatus();
  const rateLimiter = includeSensitive
    ? rawRl
    : {
        mode: rawRl.mode,
        configured: rawRl.configured,
        healthy: rawRl.healthy,
        distributed: rawRl.distributed,
        provider: rawRl.provider,
        lastErrorKind: rawRl.lastErrorKind === 'none' || rawRl.lastErrorKind === 'not_configured' ? rawRl.lastErrorKind : 'degraded',
        lastCheckAt: rawRl.lastCheckAt,
        lastHealthyAt: rawRl.lastHealthyAt,
        degradedReason: rawRl.mode === 'redis' ? null : rawRl.configured ? 'distributed_limiter_unavailable' : 'redis_not_configured',
      };

  const sources = getSourceReliabilityReport({ includeSensitive });

  const matchCounts = db
    .prepare(`
      SELECT COUNT(*) AS total,
             SUM(CASE WHEN status = 'finished' THEN 1 ELSE 0 END) AS finished
      FROM historical_matches
      WHERE source_type != 'demo'
        AND NOT EXISTS (
          SELECT 1 FROM data_quarantine dq
          WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = historical_matches.id
        )
    `)
    .get() as { total: number; finished: number | null };

  const predCounts = db
    .prepare(`
      SELECT COUNT(*) AS total,
             SUM(CASE WHEN settled_at IS NOT NULL THEN 1 ELSE 0 END) AS settled,
             SUM(CASE WHEN settled_at IS NULL THEN 1 ELSE 0 END) AS unsettled,
             AVG(brier_error) AS avg_brier,
             AVG(log_loss_error) AS avg_ll,
             AVG(clv_pct) AS avg_clv
      FROM prediction_tracking
    `)
    .get() as {
    total: number;
    settled: number | null;
    unsettled: number | null;
    avg_brier: number | null;
    avg_ll: number | null;
    avg_clv: number | null;
  };

  const latestEval = db
    .prepare(`
      SELECT model_name, sport_id, sample_size, brier_score, log_loss, accuracy,
             roi_available, roi_pct, avg_clv_delta, created_at
      FROM model_evaluations
      ORDER BY created_at DESC LIMIT 1
    `)
    .get() as Record<string, unknown> | undefined;

  const modelVersions = db
    .prepare(`
      SELECT id, sport_id, market_type, version_tag, is_active, promotion_status,
             val_log_loss, holdout_log_loss, train_size, validation_size, holdout_size, created_at
      FROM model_versions
      ORDER BY created_at DESC LIMIT 12
    `)
    .all();

  const recentDrift = db
    .prepare(
      'SELECT id, sport_id, model_version_tag, status, psi_score, delta_log_loss, sample_size, detected_at FROM model_drift_events ORDER BY detected_at DESC LIMIT 10'
    )
    .all();

  const securityCounts = db
    .prepare(`
      SELECT event_type, COUNT(*) AS count
      FROM api_security_events
      GROUP BY event_type
    `)
    .all() as Array<{ event_type: string; count: number }>;

  const lastUpdate = db
    .prepare('SELECT MAX(last_sync_at) AS last_sync_at FROM data_source_status')
    .get() as { last_sync_at: string | null };

  const secMap = {
    rateLimitEvents: 0,
    authFailures: 0,
    apiErrors: 0,
    validationErrors: 0,
    redisTimeouts: 0,
    redisAuthFailures: 0,
  };
  for (const s of securityCounts) {
    if (s.event_type === 'rate_limit') secMap.rateLimitEvents = s.count;
    if (s.event_type === 'auth_failure') secMap.authFailures = s.count;
    if (s.event_type === 'api_error') secMap.apiErrors = s.count;
    if (s.event_type === 'validation_error') secMap.validationErrors = s.count;
    if (s.event_type === 'redis_timeout') secMap.redisTimeouts = s.count;
    if (s.event_type === 'redis_auth_failure') secMap.redisAuthFailures = s.count;
  }

  return {
    generatedAt: new Date().toISOString(),
    redacted: !includeSensitive,
    rateLimiter,
    dataSources: sources.sources,
    quarantinedRecords: sources.totalQuarantined,
    lastDataRefreshAt: lastUpdate.last_sync_at ?? null,
    sampleSizes: {
      historicalMatches: matchCounts.total,
      finishedMatches: matchCounts.finished ?? 0,
    },
    predictions: {
      totalTracked: predCounts.total,
      settled: predCounts.settled ?? 0,
      unsettled: predCounts.unsettled ?? 0,
      avgBrier: predCounts.avg_brier !== null ? Number(predCounts.avg_brier.toFixed(4)) : null,
      avgLogLoss: predCounts.avg_ll !== null ? Number(predCounts.avg_ll.toFixed(4)) : null,
      avgClvPct: predCounts.avg_clv !== null ? Number(predCounts.avg_clv.toFixed(2)) : null,
    },
    latestEvaluation: latestEval
      ? {
          modelName: String(latestEval.model_name),
          sportId: String(latestEval.sport_id),
          sampleSize: Number(latestEval.sample_size),
          brierScore: latestEval.brier_score !== null ? Number(latestEval.brier_score) : null,
          logLoss: latestEval.log_loss !== null ? Number(latestEval.log_loss) : null,
          accuracy: latestEval.accuracy !== null ? Number(latestEval.accuracy) : null,
          roiAvailable: Number(latestEval.roi_available) === 1,
          roiPct: latestEval.roi_pct !== null ? Number(latestEval.roi_pct) : null,
          avgClvDelta: latestEval.avg_clv_delta !== null ? Number(latestEval.avg_clv_delta) : null,
          createdAt: String(latestEval.created_at),
        }
      : null,
    // Detailed security counters strictly reserved for authenticated admin sessions
    securityEvents: includeSensitive ? secMap : null,
    driftEvents: recentDrift,
    modelVersions,
  };
}
