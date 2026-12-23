import { createHash, randomUUID } from 'node:crypto';
import { db } from './db.ts';
import { runDataQualityAudit } from './dataQuality.ts';
import { analyzeOddsIntelligence } from './oddsIntelligence.ts';
import { runQuarantineScan } from './predictionEvalEngine.ts';
import { getActiveCalibrator } from './calibrationEngine.ts';

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export interface PredictionDataSnapshotInput {
  matchId?: string | null;
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  marketType: string;
  modelVersionTag?: string | null;
  calibrationVersionId?: string | null;
  calibrationStatus: string;
  dataSnapshot: Record<string, unknown>;
  oddsSnapshot: Record<string, unknown>;
  featureValues: Record<string, unknown>;
  probabilityOutputs: Record<string, unknown>;
  predictedAt?: string;
}

export interface PredictionDataSnapshotRecord {
  id: string;
  matchId: string | null;
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  marketType: string;
  modelVersionTag: string | null;
  calibrationVersionId: string | null;
  calibrationStatus: string;
  dataSnapshot: Record<string, unknown>;
  oddsSnapshot: Record<string, unknown>;
  featureValues: Record<string, unknown>;
  probabilityOutputs: Record<string, unknown>;
  snapshotHash: string;
  predictedAt: string;
  createdAt: string;
}

export function computeSnapshotHash(payload: {
  matchId: string | null;
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  marketType: string;
  modelVersionTag: string | null;
  calibrationVersionId: string | null;
  calibrationStatus: string;
  dataSnapshot: Record<string, unknown>;
  oddsSnapshot: Record<string, unknown>;
  featureValues: Record<string, unknown>;
  probabilityOutputs: Record<string, unknown>;
  predictedAt: string;
}): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex');
}

export function createPredictionDataSnapshot(input: PredictionDataSnapshotInput): PredictionDataSnapshotRecord {
  const id = randomUUID();
  const predictedAt =
    input.predictedAt && !Number.isNaN(Date.parse(input.predictedAt))
      ? new Date(input.predictedAt).toISOString()
      : new Date().toISOString();

  const normalized = {
    matchId: input.matchId ?? null,
    sportId: input.sportId.toLowerCase(),
    homeTeam: input.homeTeam,
    awayTeam: input.awayTeam,
    marketType: input.marketType,
    modelVersionTag: input.modelVersionTag ?? null,
    calibrationVersionId: input.calibrationVersionId ?? null,
    calibrationStatus: input.calibrationStatus || 'none',
    dataSnapshot: input.dataSnapshot ?? {},
    oddsSnapshot: input.oddsSnapshot ?? {},
    featureValues: input.featureValues ?? {},
    probabilityOutputs: input.probabilityOutputs ?? {},
    predictedAt,
  };

  const snapshotHash = computeSnapshotHash(normalized);

  db.prepare(`
    INSERT INTO prediction_data_snapshots(
      id, match_id, sport_id, home_team, away_team, market_type,
      model_version_tag, calibration_version_id, calibration_status,
      data_snapshot_json, odds_snapshot_json, feature_values_json,
      probability_outputs_json, snapshot_hash, predicted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    normalized.matchId,
    normalized.sportId,
    normalized.homeTeam,
    normalized.awayTeam,
    normalized.marketType,
    normalized.modelVersionTag,
    normalized.calibrationVersionId,
    normalized.calibrationStatus,
    JSON.stringify(normalized.dataSnapshot),
    JSON.stringify(normalized.oddsSnapshot),
    JSON.stringify(normalized.featureValues),
    JSON.stringify(normalized.probabilityOutputs),
    snapshotHash,
    predictedAt
  );

  return getPredictionDataSnapshot(id)!;
}

function hydrateSnapshot(row: Record<string, unknown>): PredictionDataSnapshotRecord {
  const parseObj = (val: unknown): Record<string, unknown> => {
    try {
      const parsed = JSON.parse(String(val ?? '{}'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  };
  return {
    id: String(row.id),
    matchId: row.match_id ? String(row.match_id) : null,
    sportId: String(row.sport_id),
    homeTeam: String(row.home_team),
    awayTeam: String(row.away_team),
    marketType: String(row.market_type),
    modelVersionTag: row.model_version_tag ? String(row.model_version_tag) : null,
    calibrationVersionId: row.calibration_version_id ? String(row.calibration_version_id) : null,
    calibrationStatus: String(row.calibration_status),
    dataSnapshot: parseObj(row.data_snapshot_json),
    oddsSnapshot: parseObj(row.odds_snapshot_json),
    featureValues: parseObj(row.feature_values_json),
    probabilityOutputs: parseObj(row.probability_outputs_json),
    snapshotHash: String(row.snapshot_hash),
    predictedAt: String(row.predicted_at),
    createdAt: String(row.created_at),
  };
}

export function getPredictionDataSnapshot(id: string): PredictionDataSnapshotRecord | null {
  const row = db
    .prepare('SELECT * FROM prediction_data_snapshots WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  return row ? hydrateSnapshot(row) : null;
}

export function listPredictionDataSnapshots(options?: {
  matchId?: string;
  sportId?: string;
  limit?: number;
}): PredictionDataSnapshotRecord[] {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (options?.matchId) {
    where.push('match_id = ?');
    params.push(options.matchId);
  }
  if (options?.sportId) {
    where.push('sport_id = ?');
    params.push(options.sportId);
  }
  const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
  const sql = `
    SELECT * FROM prediction_data_snapshots
    ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY predicted_at DESC, created_at DESC
    LIMIT ?
  `;
  const rows = db.prepare(sql).all(...params, limit) as Array<Record<string, unknown>>;
  return rows.map(hydrateSnapshot);
}

/**
 * Extended automatic quarantine scan:
 * Runs base anomaly checks (`runQuarantineScan`) PLUS:
 * - Invalid / non-positive decimal odds (<= 1.0 or > 1000)
 * - Cross-provider score conflict (same teams & date, different provider scores)
 * - Extreme market-consensus outlier odds (>= 12pp deviation with >= 3 bookmakers)
 */
export function autoQuarantineLowQuality(options?: { maxOddsAgeHours?: number }): {
  newlyQuarantined: number;
  baseQuarantined: number;
  invalidOddsQuarantined: number;
  outlierOddsQuarantined: number;
  scoreConflictQuarantined: number;
  totalQuarantined: number;
} {
  const base = runQuarantineScan();
  const insertQ = db.prepare(`
    INSERT OR IGNORE INTO data_quarantine(id, entity_type, entity_id, source_id, severity, reason, details_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  let invalidOddsQuarantined = 0;
  let outlierOddsQuarantined = 0;
  let scoreConflictQuarantined = 0;

  // 1. Invalid odds (<= 1.0 or > 1000) across opening/current/closing
  const invalidOddsRows = db
    .prepare(`
      SELECT id, provider_id, market_type, opening_home, opening_draw, opening_away,
             current_home, current_draw, current_away, closing_home, closing_draw, closing_away
      FROM historical_odds
      WHERE source_type != 'demo'
        AND (
          (opening_home IS NOT NULL AND (opening_home <= 1 OR opening_home > 1000)) OR
          (opening_draw IS NOT NULL AND (opening_draw <= 1 OR opening_draw > 1000)) OR
          (opening_away IS NOT NULL AND (opening_away <= 1 OR opening_away > 1000)) OR
          (current_home IS NOT NULL AND (current_home <= 1 OR current_home > 1000)) OR
          (current_draw IS NOT NULL AND (current_draw <= 1 OR current_draw > 1000)) OR
          (current_away IS NOT NULL AND (current_away <= 1 OR current_away > 1000)) OR
          (closing_home IS NOT NULL AND (closing_home <= 1 OR closing_home > 1000)) OR
          (closing_draw IS NOT NULL AND (closing_draw <= 1 OR closing_draw > 1000)) OR
          (closing_away IS NOT NULL AND (closing_away <= 1 OR closing_away > 1000))
        )
    `)
    .all() as Array<Record<string, unknown>>;

  for (const r of invalidOddsRows) {
    const info = insertQ.run(
      `q-odds-invalid-${String(r.id)}`,
      'odds',
      String(r.id),
      r.provider_id ? String(r.provider_id) : 'unknown',
      'critical',
      'Invalid decimal odds value (<= 1.00 or > 1000.00).',
      JSON.stringify({ marketType: r.market_type, check: 'invalid_odds_range' })
    );
    if (info.changes > 0) invalidOddsQuarantined++;
  }

  // 2. Cross-provider score conflict on same sport, teams, and date
  const conflictGroups = db
    .prepare(`
      SELECT sport_id, home_team_norm, away_team_norm, match_date,
             GROUP_CONCAT(id) AS ids,
             COUNT(DISTINCT (CAST(home_score AS TEXT) || '-' || CAST(away_score AS TEXT))) AS score_variants
      FROM historical_matches
      WHERE source_type != 'demo'
        AND status = 'finished'
        AND home_score IS NOT NULL
        AND away_score IS NOT NULL
      GROUP BY sport_id, home_team_norm, away_team_norm, match_date
      HAVING COUNT(*) > 1 AND score_variants > 1
    `)
    .all() as Array<{ ids: string; score_variants: number }>;

  for (const cg of conflictGroups) {
    for (const mid of cg.ids.split(',').filter(Boolean)) {
      const mRow = db
        .prepare('SELECT provider_id FROM historical_matches WHERE id = ?')
        .get(mid) as { provider_id: string | null } | undefined;
      const info = insertQ.run(
        `q-match-conflict-${mid}`,
        'match',
        mid,
        mRow?.provider_id || 'unknown',
        'critical',
        `Cross-provider score conflict detected (${cg.score_variants} conflicting scores on same match date).`,
        JSON.stringify({ check: 'cross_provider_score_conflict', scoreVariants: cg.score_variants })
      );
      if (info.changes > 0) scoreConflictQuarantined++;
    }
  }

  // 3. Extreme consensus outlier odds (>= 12pp deviation when >= 3 bookmakers quote same market)
  const oddsIntel = analyzeOddsIntelligence({
    maxOddsAgeHours: options?.maxOddsAgeHours ?? 72,
    limitMarkets: 200,
  });
  for (const m of oddsIntel.markets) {
    if (m.bookmakerCount < 3) continue;
    for (const q of m.quotes) {
      if (q.isOutlier && q.maxDeviationPp >= 12.0) {
        const oRow = db
          .prepare('SELECT provider_id FROM historical_odds WHERE id = ?')
          .get(q.oddsRowId) as { provider_id: string | null } | undefined;
        const info = insertQ.run(
          `q-odds-outlier-${q.oddsRowId}`,
          'odds',
          q.oddsRowId,
          oRow?.provider_id || q.bookmakerId,
          'high',
          `Extreme market consensus outlier (${q.maxDeviationPp}pp deviation vs ${m.bookmakerCount} bookmakers).`,
          JSON.stringify({ check: 'extreme_consensus_outlier', maxDeviationPp: q.maxDeviationPp, marketType: m.marketType })
        );
        if (info.changes > 0) outlierOddsQuarantined++;
      }
    }
  }

  const totalQuarantined = (
    db.prepare("SELECT COUNT(*) AS n FROM data_quarantine WHERE status = 'quarantined'").get() as { n: number }
  ).n;

  return {
    newlyQuarantined:
      base.newlyQuarantined + invalidOddsQuarantined + outlierOddsQuarantined + scoreConflictQuarantined,
    baseQuarantined: base.newlyQuarantined,
    invalidOddsQuarantined,
    outlierOddsQuarantined,
    scoreConflictQuarantined,
    totalQuarantined,
  };
}

export type ReadinessStatus = 'READY' | 'LIMITED' | 'NOT_READY';

export interface ModelMarketReadiness {
  sportId: string;
  marketType: string;
  status: ReadinessStatus;
  readinessScore: number; // 0..100
  metrics: {
    totalMatches: number;
    finishedMatches: number;
    matchesWithOdds: number;
    oddsCoveragePct: number;
    verifiedClosingPct: number;
    qualityScore: number;
    freshnessDays: number | null;
    validationSampleSize: number;
    settledPredictions: number;
    activeCalibrator: boolean;
    calibratorEceAfter: number | null;
    avgBrierScore: number | null;
  };
  blockers: string[];
  warnings: string[];
}

const DEFAULT_READINESS_MARKETS: Record<string, string[]> = {
  football: ['1X2', 'OU', 'BTTS'],
  basketball: ['ML', 'OU'],
  tennis: ['ML'],
  hockey: ['1X2', 'ML'],
};

export function evaluateModelReadiness(options?: {
  sportId?: string;
  marketType?: string;
}): ModelMarketReadiness[] {
  const sportsSet = new Set<string>(
    options?.sportId ? [options.sportId.toLowerCase()] : Object.keys(DEFAULT_READINESS_MARKETS)
  );
  if (!options?.sportId) {
    const dbSports = db
      .prepare("SELECT DISTINCT sport_id FROM historical_matches WHERE source_type != 'demo'")
      .all() as Array<{ sport_id: string }>;
    for (const s of dbSports) sportsSet.add(s.sport_id);
  }

  const dqReport = runDataQualityAudit({ saveReport: false });
  const nowMs = Date.now();
  const results: ModelMarketReadiness[] = [];

  for (const sportId of sportsSet) {
    const markets = options?.marketType
      ? [options.marketType]
      : DEFAULT_READINESS_MARKETS[sportId] ?? ['1X2'];

    const matchStats = db
      .prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'finished' AND home_score IS NOT NULL AND away_score IS NOT NULL THEN 1 ELSE 0 END) AS finished,
          MAX(match_date) AS latest_date
        FROM historical_matches hm
        WHERE hm.sport_id = ?
          AND hm.source_type != 'demo'
          AND NOT EXISTS (
            SELECT 1 FROM data_quarantine dq
            WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id
          )
      `)
      .get(sportId) as { total: number; finished: number; latest_date: string | null };

    const totalMatches = Number(matchStats.total ?? 0);
    const finishedMatches = Number(matchStats.finished ?? 0);
    const freshnessDays = matchStats.latest_date
      ? Number(Math.max(0, (nowMs - Date.parse(matchStats.latest_date)) / 86_400_000).toFixed(1))
      : null;

    for (const marketType of markets) {
      const oddsStats = db
        .prepare(`
          SELECT
            COUNT(DISTINCT ho.match_id) AS with_odds,
            COUNT(DISTINCT CASE WHEN ho.closing_home IS NOT NULL AND ho.closing_away IS NOT NULL THEN ho.match_id END) AS with_closing
          FROM historical_odds ho
          JOIN historical_matches hm ON hm.id = ho.match_id
          WHERE hm.sport_id = ?
            AND ho.market_type = ?
            AND ho.source_type != 'demo'
            AND hm.source_type != 'demo'
            AND NOT EXISTS (
              SELECT 1 FROM data_quarantine dq
              WHERE dq.status = 'quarantined' AND dq.entity_type = 'odds' AND dq.entity_id = ho.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM data_quarantine dq
              WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id
            )
        `)
        .get(sportId, marketType) as { with_odds: number; with_closing: number };

      const matchesWithOdds = Number(oddsStats.with_odds ?? 0);
      const withClosing = Number(oddsStats.with_closing ?? 0);
      const oddsCoveragePct =
        totalMatches > 0 ? Number(((matchesWithOdds / totalMatches) * 100).toFixed(1)) : 0;
      const verifiedClosingPct =
        matchesWithOdds > 0 ? Number(((withClosing / matchesWithOdds) * 100).toFixed(1)) : 0;

      const btRow = db
        .prepare(`
          SELECT sample_size, brier_score
          FROM model_evaluations
          WHERE sport_id = ?
          ORDER BY created_at DESC
          LIMIT 1
        `)
        .get(sportId) as { sample_size: number; brier_score: number | null } | undefined;

      const settledRow = db
        .prepare(`
          SELECT COUNT(*) AS n, AVG(brier_error) AS avg_brier
          FROM prediction_tracking
          WHERE sport_id = ? AND market_type = ? AND settled_at IS NOT NULL
        `)
        .get(sportId, marketType) as { n: number; avg_brier: number | null };

      const validationSampleSize = Number(btRow?.sample_size ?? 0);
      const settledPredictions = Number(settledRow.n ?? 0);
      const avgBrierScore =
        typeof settledRow.avg_brier === 'number'
          ? Number(settledRow.avg_brier.toFixed(4))
          : typeof btRow?.brier_score === 'number'
          ? Number(btRow.brier_score.toFixed(4))
          : null;

      let activeCalibrator = false;
      let calibratorEceAfter: number | null = null;
      try {
        const cal = getActiveCalibrator(sportId, marketType);
        if (cal) {
          activeCalibrator = true;
          calibratorEceAfter = cal.calHoldoutEce;
        }
      } catch {
        activeCalibrator = false;
      }

      const blockers: string[] = [];
      const warnings: string[] = [];

      if (finishedMatches < 30) {
        blockers.push(`Insufficient verified finished matches (${finishedMatches}/30 minimum).`);
      }
      if (dqReport.overallScore < 40 && totalMatches > 0) {
        blockers.push(`Global data quality score too low (${dqReport.overallScore}/100).`);
      }
      if (matchesWithOdds === 0) {
        blockers.push(`No non-quarantined odds coverage available for ${marketType}.`);
      } else if (matchesWithOdds < 5) {
        warnings.push(`Limited non-quarantined odds coverage (${matchesWithOdds}/5 recommended for ${marketType}).`);
      }
      if (freshnessDays !== null && freshnessDays > 180) {
        warnings.push(`Latest historical match is ${freshnessDays} days old.`);
      }
      if (validationSampleSize < 25) {
        warnings.push(`Validation sample size is limited (${validationSampleSize}/25 recommended).`);
      }
      if (!activeCalibrator) {
        warnings.push('No active probability calibrator fitted for this sport/market.');
      } else if (calibratorEceAfter !== null && calibratorEceAfter > 0.08) {
        warnings.push(`Calibrator ECE (${calibratorEceAfter.toFixed(4)}) exceeds 0.08 target.`);
      }
      if (verifiedClosingPct < 30) {
        warnings.push(`Verified closing odds coverage is low (${verifiedClosingPct}%).`);
      }
      if (settledPredictions < 15) {
        warnings.push(`Few settled live predictions (${settledPredictions}/15 recommended).`);
      }

      let status: ReadinessStatus = 'READY';
      if (blockers.length > 0) {
        status = 'NOT_READY';
      } else if (warnings.length > 0 || finishedMatches < 100 || !activeCalibrator) {
        status = 'LIMITED';
      }

      let score = 0;
      score += Math.min(30, (finishedMatches / 100) * 30);
      score += Math.min(20, (oddsCoveragePct / 80) * 20);
      score += Math.min(15, (dqReport.overallScore / 100) * 15);
      score += Math.min(15, (validationSampleSize / 50) * 15);
      score += activeCalibrator ? (calibratorEceAfter !== null && calibratorEceAfter <= 0.08 ? 10 : 6) : 0;
      score += freshnessDays !== null ? (freshnessDays <= 14 ? 10 : freshnessDays <= 60 ? 6 : 2) : 0;

      results.push({
        sportId,
        marketType,
        status,
        readinessScore: Number(Math.max(0, Math.min(100, score)).toFixed(1)),
        metrics: {
          totalMatches,
          finishedMatches,
          matchesWithOdds,
          oddsCoveragePct,
          verifiedClosingPct,
          qualityScore: dqReport.overallScore,
          freshnessDays,
          validationSampleSize,
          settledPredictions,
          activeCalibrator,
          calibratorEceAfter,
          avgBrierScore,
        },
        blockers,
        warnings,
      });
    }
  }

  return results;
}

export function listProviderErrorLogs(options?: {
  providerId?: string;
  limit?: number;
}) {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (options?.providerId) {
    where.push('provider_id = ?');
    params.push(options.providerId);
  }
  const limit = Math.max(1, Math.min(200, options?.limit ?? 50));
  const rows = db
    .prepare(`
      SELECT id, provider_id, operation, error_kind, http_status, message, retry_count, created_at
      FROM provider_error_logs
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC
      LIMIT ?
    `)
    .all(...params, limit) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    providerId: String(r.provider_id),
    operation: String(r.operation),
    errorKind: String(r.error_kind),
    httpStatus: r.http_status === null || r.http_status === undefined ? null : Number(r.http_status),
    message: String(r.message),
    retryCount: Number(r.retry_count ?? 0),
    createdAt: String(r.created_at),
  }));
}

export function getDataIntelligenceDashboard(options?: { sportId?: string }) {
  const dq = runDataQualityAudit({ saveReport: false });
  const odds = analyzeOddsIntelligence({ sportId: options?.sportId, limitMarkets: 25 });
  const readiness = evaluateModelReadiness({ sportId: options?.sportId });
  const recentSnapshots = listPredictionDataSnapshots({ sportId: options?.sportId, limit: 15 });

  const providers = db
    .prepare(`
      SELECT p.id, p.name, p.category, p.supported_sports_json, p.requires_api_key, p.env_var_name, p.reliability_tier, p.notes,
             s.health_status, s.configured, s.last_check_at, s.last_sync_at, s.last_success_at,
             s.last_error, s.records_synced, s.scheduled_enabled, s.schedule_interval_min, s.coverage_summary
      FROM data_providers p
      LEFT JOIN data_source_status s ON s.provider_id = p.id
      ORDER BY p.id ASC
    `)
    .all() as Array<Record<string, unknown>>;

  const checkpoints = db
    .prepare('SELECT * FROM sync_checkpoints ORDER BY updated_at DESC')
    .all() as Array<Record<string, unknown>>;

  const quarantineCounts = db
    .prepare(`
      SELECT
        SUM(CASE WHEN status = 'quarantined' THEN 1 ELSE 0 END) AS active_count,
        SUM(CASE WHEN status = 'resolved' THEN 1 ELSE 0 END) AS resolved_count,
        SUM(CASE WHEN status = 'quarantined' AND severity = 'critical' THEN 1 ELSE 0 END) AS critical_count
      FROM data_quarantine
    `)
    .get() as { active_count: number | null; resolved_count: number | null; critical_count: number | null };

  const errorCount24h = (
    db
      .prepare("SELECT COUNT(*) AS n FROM provider_error_logs WHERE created_at >= datetime('now', '-24 hours')")
      .get() as { n: number }
  ).n;

  const totalSnapshots = (
    db.prepare('SELECT COUNT(*) AS n FROM prediction_data_snapshots').get() as { n: number }
  ).n;

  const freshnessMs = dq.completeness.dateRange.latest
    ? Date.parse(dq.completeness.dateRange.latest)
    : NaN;
  const freshnessDays = Number.isFinite(freshnessMs)
    ? Number(Math.max(0, (Date.now() - freshnessMs) / 86_400_000).toFixed(1))
    : null;

  const missingDataIndicators = {
    missingOddsMatches: Math.max(
      0,
      dq.completeness.totalMatches -
        Math.round((dq.completeness.withOddsPct / 100) * dq.completeness.totalMatches)
    ),
    missingCrystalbetMatches: Math.max(
      0,
      dq.completeness.totalMatches -
        Math.round((dq.completeness.withCrystalbetOddsPct / 100) * dq.completeness.totalMatches)
    ),
    missingScoresFinished: dq.anomalies.finishedMissingScores,
    missingTeamStatsPct: Number((100 - dq.completeness.withTeamStatsPct).toFixed(1)),
    missingPlayerStatsPct: Number((100 - dq.completeness.withPlayerStatsPct).toFixed(1)),
    incompleteOddsQuotes: odds.incompleteQuotes,
    staleOddsQuotes: odds.staleQuotes,
  };

  // 7-dimension Data Quality Intelligence breakdown
  const verifiedTotal = dq.provenanceBreakdown.provider + dq.provenanceBreakdown.imported;
  const allNonDemo = verifiedTotal + dq.provenanceBreakdown.manual;
  const sourceReliabilityScore =
    allNonDemo > 0 ? Number(((verifiedTotal / allNonDemo) * 100).toFixed(1)) : 0;
  const freshnessScore =
    freshnessDays === null
      ? 0
      : freshnessDays <= 3
      ? 100
      : freshnessDays <= 14
      ? 85
      : freshnessDays <= 60
      ? 60
      : freshnessDays <= 180
      ? 35
      : 15;
  const consistencyScore = Number(
    Math.max(
      0,
      100 -
        dq.anomalies.finishedMissingScores * 10 -
        dq.anomalies.negativeOrExtremeScores * 15 -
        dq.anomalies.invertedTimestamps * 5 -
        dq.anomalies.futureMarkedFinished * 8
    ).toFixed(1)
  );
  const duplicateScore = Number(
    Math.max(
      0,
      100 - dq.duplicates.exactMatchDuplicates * 20 - dq.duplicates.sameDayNearDuplicates * 5 - dq.duplicates.duplicateOddsKeys * 10
    ).toFixed(1)
  );
  const outlierScore =
    odds.totalQuotesAnalyzed > 0
      ? Number(
          Math.max(0, 100 - (odds.outlierQuotes / odds.totalQuotesAnalyzed) * 300).toFixed(1)
        )
      : dq.completeness.totalMatches > 0
      ? 50
      : 0;
  const crossProviderScore =
    odds.totalMarketsAnalyzed > 0
      ? Number(
          (
            (odds.markets.filter((m) => m.bookmakerCount >= 2).length /
              Math.max(1, odds.markets.length)) *
            100
          ).toFixed(1)
        )
      : 0;

  return {
    generatedAt: new Date().toISOString(),
    providers: providers.map((p) => ({
      id: String(p.id),
      name: String(p.name),
      category: String(p.category),
      sports: (() => {
        try {
          return JSON.parse(String(p.supported_sports_json || '[]')) as string[];
        } catch {
          return [];
        }
      })(),
      requiresKey: Number(p.requires_api_key) === 1,
      envVar: p.env_var_name ? String(p.env_var_name) : null,
      tier: String(p.reliability_tier || 'official_api'),
      healthStatus: String(p.health_status || 'unconfigured'),
      configured: Number(p.configured ?? 0) === 1,
      lastCheckAt: p.last_check_at ? String(p.last_check_at) : null,
      lastSyncAt: p.last_sync_at ? String(p.last_sync_at) : null,
      lastSuccessAt: p.last_success_at ? String(p.last_success_at) : null,
      hasError: Boolean(p.last_error),
      recordsSynced: Number(p.records_synced ?? 0),
      scheduledEnabled: Number(p.scheduled_enabled ?? 0) === 1,
      scheduleIntervalMin: Number(p.schedule_interval_min ?? 60),
      coverageSummary: p.coverage_summary ? String(p.coverage_summary) : '',
    })),
    checkpoints: checkpoints.map((c) => ({
      providerId: String(c.provider_id),
      scopeKey: String(c.scope_key),
      cursorValue: c.cursor_value ? String(c.cursor_value) : null,
      lastEventTime: c.last_event_time ? String(c.last_event_time) : null,
      lastAttemptAt: c.last_attempt_at ? String(c.last_attempt_at) : null,
      lastSuccessAt: c.last_success_at ? String(c.last_success_at) : null,
      consecutiveFailures: Number(c.consecutive_failures ?? 0),
      nextRetryAt: c.next_retry_at ? String(c.next_retry_at) : null,
      isLocked: Boolean(c.lock_owner && c.lock_expires_at && String(c.lock_expires_at) > new Date().toISOString()),
      lastStatus: String(c.last_status || 'idle'),
    })),
    coverage: {
      ...dq.completeness,
      freshnessDays,
      bySport: dq.bySport,
    },
    oddsSummary: {
      totalMarketsAnalyzed: odds.totalMarketsAnalyzed,
      totalQuotesAnalyzed: odds.totalQuotesAnalyzed,
      completeQuotes: odds.completeQuotes,
      incompleteQuotes: odds.incompleteQuotes,
      staleQuotes: odds.staleQuotes,
      outlierQuotes: odds.outlierQuotes,
      crystalbetQuotes: odds.crystalbetQuotes,
      benchmarkQuotes: odds.benchmarkQuotes,
      avgOverroundPct: odds.avgOverroundPct,
      withVerifiedOpenClosePct: odds.withVerifiedOpenClosePct,
      bookmakerReliability: odds.bookmakerReliability,
    },
    qualityIntelligence: {
      overallScore: dq.overallScore,
      qualityTier: dq.qualityTier,
      dimensions: {
        completeness: Number(
          (
            (dq.completeness.withScoresPct + dq.completeness.withOddsPct + dq.completeness.withLeaguePct) /
            3
          ).toFixed(1)
        ),
        freshness: freshnessScore,
        sourceReliability: sourceReliabilityScore,
        consistency: consistencyScore,
        duplicateDetection: duplicateScore,
        outlierDetection: outlierScore,
        crossProviderAgreement: crossProviderScore,
      },
      issues: dq.issues,
    },
    quarantine: {
      active: Number(quarantineCounts.active_count ?? 0),
      critical: Number(quarantineCounts.critical_count ?? 0),
      resolved: Number(quarantineCounts.resolved_count ?? 0),
    },
    missingData: missingDataIndicators,
    modelReadiness: readiness,
    snapshots: {
      totalImmutable: totalSnapshots,
      recent: recentSnapshots,
    },
    errorCount24h,
  };
}
