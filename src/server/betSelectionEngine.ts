import { randomUUID } from 'node:crypto';
import { db } from './db.ts';
import { predictHistoricalMatchup, type MatchPredictionOutput } from './analyticsEngine.ts';
import {
  buildBivariateScoreMatrix,
  computeExpectedCalibrationError,
  computeTrueClv,
  extractMarketsFromMatrix,
  getSportProfile,
} from './sportModels.ts';
import {
  computeRiskAnalytics,
  resolveAsianHandicapOutcome,
  settleSelectionProfit,
  type RiskAnalyticsOutput,
  type SettlementOutcome,
} from './quantRiskEngine.ts';
import {
  createPredictionDataSnapshot,
  evaluateModelReadiness,
  type ModelMarketReadiness,
} from './pipelineIntelligence.ts';

// ---------------- Types & Policies ----------------
export type SelectionDecision = 'VALUE' | 'WATCHLIST' | 'NO BET';

export interface RiskExposureConfig {
  kellyMultiplier: number; // (0, 1]
  maxSelectionCapPct: number; // (0, 15]
  perMatchCapPct: number; // (0, 20]
  perMarketCapPct: number; // (0, 30]
  maxCorrelatedExposurePct: number; // (0, 20]
  dailyExposureCapPct: number; // (0, 50]
  minEdgePct: number; // [0, 50]
  minSampleSize: number; // [10, 5000]
  minTeamMatches: number; // [1, 100]
  minDataQuality: number; // [0, 100]
  maxOddsAgeHours: number; // [0.25, 168]
  minModelAgreementPct: number; // [0, 100]
  updatedAt?: string;
}

export interface RankingWeights {
  ev: number;
  calibration: number;
  modelQuality: number;
  sampleSize: number;
  dataQuality: number;
  agreement: number;
  liquidity: number;
  clv: number;
  uncertaintyRisk: number;
}

export interface MarketProbabilityMap {
  '1X2'?: { home: number; draw: number; away: number };
  ML?: { home: number; away: number };
  DC?: { '1X': number; '12': number; X2: number };
  BTTS?: { yes: number; no: number };
  HT_1X2?: { home: number; draw: number; away: number; htRatioUsed: number; htRatioSource: 'historical_db' | 'conservative_prior' };
  OU?: (line: number) => { over: number; under: number; pushProb: number };
  AH?: (line: number) => { home: number; away: number; pushProb: number };
  CS?: Record<string, number>;
}

export interface SelectionGateResult {
  decision: SelectionDecision;
  reasons: string[];
  gatesPassed: string[];
  gatesFailed: string[];
}

export interface BetSelectionItem {
  id: string;
  runId: string;
  matchId: string;
  oddsRowId: string | null;
  sportId: string;
  leagueName: string | null;
  homeTeam: string;
  awayTeam: string;
  kickoffAt: string;
  marketType: string;
  selectionKey: string;
  line: number | null;
  bookmakerId: string | null;
  isCrystalbet: boolean;
  oddsDecimal: number | null;
  oddsPhase: string | null;
  oddsStatus: string;
  oddsCapturedAt: string | null;
  impliedProb: number | null;
  fairProb: number | null;
  marketMarginPct: number | null;
  rawModelProb: number | null;
  calibratedModelProb: number | null;
  calibrationStatus: string;
  modelAgreementPct: number | null;
  uncertaintyWidthPct: number | null;
  dataQualityScore: number | null;
  sportSampleSize: number;
  minTeamMatches: number;
  evPct: number | null;
  uncertaintyAdjustedEvPct: number | null;
  clvPct: number | null;
  marketMovementPct: number | null;
  decision: SelectionDecision;
  rankingScore: number;
  rankingWeightsSource: string;
  recommendedStakePct: number;
  correlationGroup: string;
  risk: {
    analytics: RiskAnalyticsOutput | null;
    rawKellyStakePct: number;
    appliedCaps: string[];
    correlationWarning: boolean;
  };
  explanation: Record<string, unknown>;
  reasons: string[];
  modelVersionTag: string | null;
  isHistoricalReplay: boolean;
  createdAt: string;
  actualOutcome: SettlementOutcome | null;
  actualScore: string | null;
  profitUnits: number | null;
  brierError: number | null;
  logLossError: number | null;
  closingClvPct: number | null;
  settledAt: string | null;
}

const CONSERVATIVE_DEFAULT_WEIGHTS: RankingWeights = {
  ev: 0.22,
  calibration: 0.14,
  modelQuality: 0.10,
  sampleSize: 0.10,
  dataQuality: 0.12,
  agreement: 0.10,
  liquidity: 0.05,
  clv: 0.07,
  uncertaintyRisk: 0.10,
};

const SPORT_RANKING_CANDIDATES: Array<{ name: string; weights: RankingWeights }> = [
  { name: 'balanced_conservative', weights: CONSERVATIVE_DEFAULT_WEIGHTS },
  {
    name: 'ev_clv_focused',
    weights: { ev: 0.28, calibration: 0.12, modelQuality: 0.08, sampleSize: 0.08, dataQuality: 0.10, agreement: 0.08, liquidity: 0.06, clv: 0.12, uncertaintyRisk: 0.08 },
  },
  {
    name: 'calibration_uncertainty_focused',
    weights: { ev: 0.16, calibration: 0.20, modelQuality: 0.12, sampleSize: 0.10, dataQuality: 0.12, agreement: 0.10, liquidity: 0.03, clv: 0.04, uncertaintyRisk: 0.13 },
  },
  {
    name: 'data_quality_agreement_focused',
    weights: { ev: 0.18, calibration: 0.12, modelQuality: 0.10, sampleSize: 0.14, dataQuality: 0.16, agreement: 0.13, liquidity: 0.04, clv: 0.05, uncertaintyRisk: 0.08 },
  },
];

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function round4(v: number): number {
  return Number(v.toFixed(4));
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function normalizeSport(s: string): string {
  return s === 'ice-hockey' ? 'hockey' : s.trim().toLowerCase();
}

function isQuarterLine(line: number): boolean {
  const q = Math.round(line * 4);
  return Math.abs(line * 4 - q) < 1e-6 && Math.abs(q % 2) === 1;
}

// ---------------- Risk Exposure Configuration (Strict Validation) ----------------
export function getRiskExposureConfig(): RiskExposureConfig {
  const row = db
    .prepare('SELECT * FROM risk_exposure_config WHERE id = 1')
    .get() as Record<string, unknown> | undefined;
  if (!row) {
    return {
      kellyMultiplier: 0.25,
      maxSelectionCapPct: 3.0,
      perMatchCapPct: 4.0,
      perMarketCapPct: 8.0,
      maxCorrelatedExposurePct: 4.5,
      dailyExposureCapPct: 12.0,
      minEdgePct: 2.5,
      minSampleSize: 40,
      minTeamMatches: 6,
      minDataQuality: 55.0,
      maxOddsAgeHours: 24.0,
      minModelAgreementPct: 62.0,
    };
  }
  return {
    kellyMultiplier: Number(row.kelly_multiplier),
    maxSelectionCapPct: Number(row.max_selection_cap_pct),
    perMatchCapPct: Number(row.per_match_cap_pct),
    perMarketCapPct: Number(row.per_market_cap_pct),
    maxCorrelatedExposurePct: Number(row.max_correlated_exposure_pct),
    dailyExposureCapPct: Number(row.daily_exposure_cap_pct),
    minEdgePct: Number(row.min_edge_pct),
    minSampleSize: Number(row.min_sample_size),
    minTeamMatches: Number(row.min_team_matches),
    minDataQuality: Number(row.min_data_quality),
    maxOddsAgeHours: Number(row.max_odds_age_hours),
    minModelAgreementPct: Number(row.min_model_agreement_pct),
    updatedAt: row.updated_at ? String(row.updated_at) : undefined,
  };
}

export function updateRiskExposureConfig(patch: Partial<RiskExposureConfig>): RiskExposureConfig {
  const current = getRiskExposureConfig();
  const next: RiskExposureConfig = {
    kellyMultiplier: patch.kellyMultiplier ?? current.kellyMultiplier,
    maxSelectionCapPct: patch.maxSelectionCapPct ?? current.maxSelectionCapPct,
    perMatchCapPct: patch.perMatchCapPct ?? current.perMatchCapPct,
    perMarketCapPct: patch.perMarketCapPct ?? current.perMarketCapPct,
    maxCorrelatedExposurePct: patch.maxCorrelatedExposurePct ?? current.maxCorrelatedExposurePct,
    dailyExposureCapPct: patch.dailyExposureCapPct ?? current.dailyExposureCapPct,
    minEdgePct: patch.minEdgePct ?? current.minEdgePct,
    minSampleSize: patch.minSampleSize ?? current.minSampleSize,
    minTeamMatches: patch.minTeamMatches ?? current.minTeamMatches,
    minDataQuality: patch.minDataQuality ?? current.minDataQuality,
    maxOddsAgeHours: patch.maxOddsAgeHours ?? current.maxOddsAgeHours,
    minModelAgreementPct: patch.minModelAgreementPct ?? current.minModelAgreementPct,
  };

  const assertRange = (name: string, val: number, min: number, max: number, inclusiveMin = true) => {
    if (!Number.isFinite(val) || (inclusiveMin ? val < min : val <= min) || val > max) {
      throw new RangeError(`${name} must be a finite number in ${inclusiveMin ? '[' : '('}${min}, ${max}].`);
    }
  };
  assertRange('kellyMultiplier', next.kellyMultiplier, 0, 1, false);
  assertRange('maxSelectionCapPct', next.maxSelectionCapPct, 0, 15, false);
  assertRange('perMatchCapPct', next.perMatchCapPct, 0, 20, false);
  assertRange('perMarketCapPct', next.perMarketCapPct, 0, 30, false);
  assertRange('maxCorrelatedExposurePct', next.maxCorrelatedExposurePct, 0, 20, false);
  assertRange('dailyExposureCapPct', next.dailyExposureCapPct, 0, 50, false);
  assertRange('minEdgePct', next.minEdgePct, 0, 50, true);
  assertRange('minSampleSize', next.minSampleSize, 10, 5000, true);
  assertRange('minTeamMatches', next.minTeamMatches, 1, 100, true);
  assertRange('minDataQuality', next.minDataQuality, 0, 100, true);
  assertRange('maxOddsAgeHours', next.maxOddsAgeHours, 0.25, 168, true);
  assertRange('minModelAgreementPct', next.minModelAgreementPct, 0, 100, true);

  db.prepare(`
    UPDATE risk_exposure_config SET
      kelly_multiplier = ?,
      max_selection_cap_pct = ?,
      per_match_cap_pct = ?,
      per_market_cap_pct = ?,
      max_correlated_exposure_pct = ?,
      daily_exposure_cap_pct = ?,
      min_edge_pct = ?,
      min_sample_size = ?,
      min_team_matches = ?,
      min_data_quality = ?,
      max_odds_age_hours = ?,
      min_model_agreement_pct = ?,
      updated_at = CURRENT_TIMESTAMP
    WHERE id = 1
  `).run(
    next.kellyMultiplier,
    next.maxSelectionCapPct,
    next.perMatchCapPct,
    next.perMarketCapPct,
    next.maxCorrelatedExposurePct,
    next.dailyExposureCapPct,
    next.minEdgePct,
    Math.round(next.minSampleSize),
    Math.round(next.minTeamMatches),
    next.minDataQuality,
    next.maxOddsAgeHours,
    next.minModelAgreementPct
  );

  return getRiskExposureConfig();
}

// ---------------- Historical First-Half Scoring Ratio (Real SQLite Only) ----------------
function getHistoricalHalfTimeRatio(sportId: string): { ratio: number; source: 'historical_db' | 'conservative_prior' } {
  const row = db
    .prepare(`
      SELECT COUNT(*) AS n,
             SUM(ht_home_score + ht_away_score) AS ht_sum,
             SUM(home_score + away_score) AS ft_sum
      FROM historical_matches
      WHERE sport_id = ?
        AND source_type != 'demo'
        AND status = 'finished'
        AND home_score IS NOT NULL AND away_score IS NOT NULL
        AND ht_home_score IS NOT NULL AND ht_away_score IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM data_quarantine dq
          WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = historical_matches.id
        )
    `)
    .get(sportId) as { n: number; ht_sum: number | null; ft_sum: number | null };

  if (row && row.n >= 25 && row.ft_sum && row.ft_sum > 0 && row.ht_sum !== null) {
    const r = Math.max(0.32, Math.min(0.58, row.ht_sum / row.ft_sum));
    return { ratio: Number(r.toFixed(4)), source: 'historical_db' };
  }
  return { ratio: 0.45, source: 'conservative_prior' };
}

// ---------------- Multi-Market Coherent Probability Derivation ----------------
export function computeAllMarketProbabilities(pred: MatchPredictionOutput): MarketProbabilityMap {
  const profile = getSportProfile(pred.sportId);
  const allowDraw = profile.allowDraw;
  const pH = clamp01(pred.probabilities.home / 100);
  const pD = allowDraw ? clamp01(pred.probabilities.draw / 100) : 0;
  const pA = clamp01(pred.probabilities.away / 100);
  const sum = pH + pD + pA || 1;
  const nH = pH / sum;
  const nD = allowDraw ? pD / sum : 0;
  const nA = pA / sum;

  const map: MarketProbabilityMap = {};
  if (allowDraw) {
    map['1X2'] = { home: round4(nH), draw: round4(nD), away: round4(nA) };
    map.DC = {
      '1X': round4(Math.min(1, nH + nD)),
      '12': round4(Math.min(1, nH + nA)),
      X2: round4(Math.min(1, nD + nA)),
    };
  } else {
    map.ML = { home: round4(nH), away: round4(nA) };
  }

  const lamH = pred.expectedHomeGoals;
  const lamA = pred.expectedAwayGoals;
  const rho = pred.dixonColesRho ?? -0.1;

  if (
    allowDraw &&
    lamH !== null &&
    lamA !== null &&
    Number.isFinite(lamH) &&
    Number.isFinite(lamA) &&
    lamH > 0 &&
    lamA > 0 &&
    lamH <= 10 &&
    lamA <= 10
  ) {
    const maxGoals = pred.sportId === 'hockey' ? 10 : 8;
    const mat = buildBivariateScoreMatrix(lamH, lamA, maxGoals, rho);
    const baseMkts = extractMarketsFromMatrix(mat, profile.defaultOuLine, profile.defaultAhLine);

    map.BTTS = {
      yes: round4(baseMkts.bttsYes),
      no: round4(baseMkts.bttsNo),
    };

    map.OU = (line: number) => {
      const m = extractMarketsFromMatrix(mat, line, 0);
      return { over: round4(m.over), under: round4(m.under), pushProb: round4(m.ouPush) };
    };

    map.AH = (line: number) => {
      const m = extractMarketsFromMatrix(mat, profile.defaultOuLine, line);
      return { home: round4(m.ahHome), away: round4(m.ahAway), pushProb: round4(m.ahPush) };
    };

    const csMap: Record<string, number> = {};
    for (let i = 0; i <= Math.min(5, maxGoals); i++) {
      for (let j = 0; j <= Math.min(5, maxGoals); j++) {
        csMap[`${i}-${j}`] = round4(mat[i][j]);
      }
    }
    map.CS = csMap;

    const htInfo = getHistoricalHalfTimeRatio(normalizeSport(pred.sportId));
    const htMat = buildBivariateScoreMatrix(
      Math.max(0.15, lamH * htInfo.ratio),
      Math.max(0.15, lamA * htInfo.ratio),
      6,
      rho * 0.5
    );
    const htMkts = extractMarketsFromMatrix(htMat, 1.5, 0);
    const htSum = htMkts.home + htMkts.draw + htMkts.away || 1;
    map.HT_1X2 = {
      home: round4(htMkts.home / htSum),
      draw: round4(htMkts.draw / htSum),
      away: round4(htMkts.away / htSum),
      htRatioUsed: htInfo.ratio,
      htRatioSource: htInfo.source,
    };
  }

  return map;
}

// ---------------- Margin Removal & Fair Odds ----------------
export function removeMarginMultiplicative(oddsArr: number[]): { implied: number[]; fair: number[]; marginPct: number } | null {
  if (oddsArr.length < 2) return null;
  if (oddsArr.some((o) => !Number.isFinite(o) || o <= 1.01 || o > 1000)) return null;
  const implied = oddsArr.map((o) => 1 / o);
  const sum = implied.reduce((a, b) => a + b, 0);
  if (!Number.isFinite(sum) || sum <= 0) return null;
  return {
    implied: implied.map(round4),
    fair: implied.map((p) => round4(p / sum)),
    marginPct: round2((sum - 1) * 100),
  };
}

// ---------------- Selection Classifier (VALUE / WATCHLIST / NO BET) ----------------
export function classifySelection(params: {
  oddsValid: boolean;
  oddsStatus: string;
  oddsAgeHours: number | null;
  marketSupported: boolean;
  sportSampleSize: number;
  minTeamMatches: number;
  dataQualityScore: number;
  calibrationStatus: string;
  historicalEce: number | null;
  modelAgreementPct: number;
  evPct: number | null;
  uncertaintyAdjustedEvPct: number | null;
  config: RiskExposureConfig;
  quarantined?: boolean;
}): SelectionGateResult {
  const gatesPassed: string[] = [];
  const gatesFailed: string[] = [];
  const reasons: string[] = [];
  const fatalReasons: string[] = [];

  if (params.quarantined) {
    fatalReasons.push('Record excluded: match or odds row is quarantined.');
  }
  if (!params.marketSupported) {
    fatalReasons.push('Unsupported market: no calibrated statistical model available for this market type.');
  }
  if (!params.oddsValid) {
    fatalReasons.push(`Invalid or incomplete odds (${params.oddsStatus}).`);
  }
  if (params.oddsStatus === 'stale' || (params.oddsAgeHours !== null && params.oddsAgeHours > params.config.maxOddsAgeHours)) {
    fatalReasons.push(`Stale odds: captured ${params.oddsAgeHours?.toFixed(1) ?? '?'}h ago (max ${params.config.maxOddsAgeHours}h).`);
  }
  if (params.oddsStatus === 'reversed_timestamps') {
    fatalReasons.push('Odds integrity error: closing timestamp precedes opening timestamp.');
  }
  if (params.evPct === null || !Number.isFinite(params.evPct)) {
    fatalReasons.push('Expected Value could not be computed.');
  } else if (params.evPct <= 0) {
    fatalReasons.push(`No positive statistical edge (EV=${params.evPct.toFixed(2)}%). High probability alone never implies VALUE.`);
  }

  if (fatalReasons.length > 0) {
    return {
      decision: 'NO BET',
      reasons: fatalReasons,
      gatesPassed,
      gatesFailed: fatalReasons,
    };
  }

  // Non-fatal confirmation gates — missing any of these prevents VALUE (falls to WATCHLIST or NO BET)
  if (params.sportSampleSize >= params.config.minSampleSize) {
    gatesPassed.push(`Historical sample sufficient (n=${params.sportSampleSize} >= ${params.config.minSampleSize}).`);
  } else {
    gatesFailed.push(`Insufficient sport sample size (n=${params.sportSampleSize} < ${params.config.minSampleSize}).`);
  }

  if (params.minTeamMatches >= params.config.minTeamMatches) {
    gatesPassed.push(`Team history depth sufficient (min=${params.minTeamMatches} >= ${params.config.minTeamMatches}).`);
  } else {
    gatesFailed.push(`Insufficient team match history (min=${params.minTeamMatches} < ${params.config.minTeamMatches}).`);
  }

  if (params.dataQualityScore >= params.config.minDataQuality) {
    gatesPassed.push(`Data quality verified (${params.dataQualityScore.toFixed(1)}/100 >= ${params.config.minDataQuality}).`);
  } else {
    gatesFailed.push(`Data quality below threshold (${params.dataQualityScore.toFixed(1)}/100 < ${params.config.minDataQuality}).`);
  }

  const calibrationReliable =
    params.calibrationStatus === 'applied' ||
    (params.historicalEce !== null && Number.isFinite(params.historicalEce) && params.historicalEce <= 0.08);
  if (calibrationReliable) {
    gatesPassed.push(
      params.calibrationStatus === 'applied'
        ? 'Active probability calibrator applied.'
        : `Historical calibration ECE verified (${(params.historicalEce! * 100).toFixed(2)}%).`
    );
  } else {
    gatesFailed.push(`Probability calibration not verified (status=${params.calibrationStatus}).`);
  }

  if (params.modelAgreementPct >= params.config.minModelAgreementPct) {
    gatesPassed.push(`Ensemble model consensus sufficient (${params.modelAgreementPct.toFixed(0)}% >= ${params.config.minModelAgreementPct}%).`);
  } else {
    gatesFailed.push(`Excessive model disagreement (${params.modelAgreementPct.toFixed(0)}% < ${params.config.minModelAgreementPct}%).`);
  }

  if ((params.evPct ?? 0) >= params.config.minEdgePct) {
    gatesPassed.push(`Raw Expected Value meets minimum edge (${params.evPct!.toFixed(2)}% >= ${params.config.minEdgePct}%).`);
  } else {
    gatesFailed.push(`Expected Value below minimum VALUE threshold (${params.evPct!.toFixed(2)}% < ${params.config.minEdgePct}%).`);
  }

  if ((params.uncertaintyAdjustedEvPct ?? -1) > 0) {
    gatesPassed.push(`Uncertainty-adjusted lower-bound EV positive (${params.uncertaintyAdjustedEvPct!.toFixed(2)}%).`);
  } else {
    gatesFailed.push(`Uncertainty-adjusted lower-bound EV is non-positive (${params.uncertaintyAdjustedEvPct?.toFixed(2) ?? 'N/A'}%).`);
  }

  // Severe quality/sample deficiency drops directly to NO BET even if raw EV looks positive
  if (params.sportSampleSize < Math.min(20, params.config.minSampleSize) || params.dataQualityScore < 40 || params.modelAgreementPct < 48) {
    reasons.push(...gatesFailed);
    return { decision: 'NO BET', reasons, gatesPassed, gatesFailed };
  }

  if (gatesFailed.length === 0) {
    return {
      decision: 'VALUE',
      reasons: ['All statistical, calibration, provenance, agreement, and uncertainty-adjusted EV gates passed.'],
      gatesPassed,
      gatesFailed,
    };
  }

  return {
    decision: 'WATCHLIST',
    reasons: gatesFailed,
    gatesPassed,
    gatesFailed,
  };
}

// ---------------- Per-Sport Ranking Weights (Leakage-Free 50/25/25 Split) ----------------
export function getActiveSportRankingWeights(sportId: string): {
  weights: RankingWeights;
  source: string;
  valObjectiveScore: number | null;
  holdoutObjectiveScore: number | null;
  trainSize: number;
  validationSize: number;
  holdoutSize: number;
} {
  const sport = normalizeSport(sportId);
  const row = db
    .prepare(`
      SELECT * FROM sport_ranking_weights
      WHERE sport_id = ? AND is_active = 1
      ORDER BY created_at DESC LIMIT 1
    `)
    .get(sport) as Record<string, unknown> | undefined;

  if (!row) {
    return {
      weights: CONSERVATIVE_DEFAULT_WEIGHTS,
      source: 'conservative_default_insufficient_history',
      valObjectiveScore: null,
      holdoutObjectiveScore: null,
      trainSize: 0,
      validationSize: 0,
      holdoutSize: 0,
    };
  }

  try {
    return {
      weights: JSON.parse(String(row.weights_json)) as RankingWeights,
      source: String(row.source_method),
      valObjectiveScore: row.val_objective_score !== null ? Number(row.val_objective_score) : null,
      holdoutObjectiveScore: row.holdout_objective_score !== null ? Number(row.holdout_objective_score) : null,
      trainSize: Number(row.train_size),
      validationSize: Number(row.validation_size),
      holdoutSize: Number(row.holdout_size),
    };
  } catch {
    return {
      weights: CONSERVATIVE_DEFAULT_WEIGHTS,
      source: 'conservative_default_insufficient_history',
      valObjectiveScore: null,
      holdoutObjectiveScore: null,
      trainSize: 0,
      validationSize: 0,
      holdoutSize: 0,
    };
  }
}

export function listSportRankingWeights() {
  return db
    .prepare('SELECT * FROM sport_ranking_weights ORDER BY created_at DESC LIMIT 40')
    .all()
    .map((r) => {
      const row = r as Record<string, unknown>;
      return {
        id: String(row.id),
        sportId: String(row.sport_id),
        weights: JSON.parse(String(row.weights_json)) as RankingWeights,
        sourceMethod: String(row.source_method),
        trainSize: Number(row.train_size),
        validationSize: Number(row.validation_size),
        holdoutSize: Number(row.holdout_size),
        valObjectiveScore: row.val_objective_score !== null ? Number(row.val_objective_score) : null,
        holdoutObjectiveScore: row.holdout_objective_score !== null ? Number(row.holdout_objective_score) : null,
        holdoutRoiPct: row.holdout_roi_pct !== null ? Number(row.holdout_roi_pct) : null,
        holdoutBrier: row.holdout_brier !== null ? Number(row.holdout_brier) : null,
        holdoutLogLoss: row.holdout_log_loss !== null ? Number(row.holdout_log_loss) : null,
        isActive: Number(row.is_active) === 1,
        notes: row.notes ? String(row.notes) : null,
        createdAt: String(row.created_at),
      };
    });
}

export interface RankingFactorInputs {
  evPct: number | null;
  calibrationStatus: string;
  historicalEce: number | null;
  historicalBrier: number | null;
  historicalLogLoss: number | null;
  sportSampleSize: number;
  dataQualityScore: number;
  modelAgreementPct: number;
  marketMarginPct: number | null;
  clvPct: number | null;
  uncertaintyWidthPct: number;
}

export function computeRankingScore(inputs: RankingFactorInputs, weights: RankingWeights): {
  score: number;
  factors: Record<string, number>;
} {
  const evNorm = inputs.evPct === null ? 0 : clamp01((inputs.evPct + 5) / 20);
  const calNorm =
    inputs.calibrationStatus === 'applied'
      ? 0.9
      : inputs.historicalEce !== null
      ? clamp01(1 - inputs.historicalEce / 0.2)
      : 0.35;
  const brierPart = inputs.historicalBrier !== null ? clamp01(1 - inputs.historicalBrier / 0.85) : 0.4;
  const llPart = inputs.historicalLogLoss !== null ? clamp01(1 - inputs.historicalLogLoss / 1.5) : 0.4;
  const modelQualityNorm = 0.5 * brierPart + 0.5 * llPart;
  const sampleNorm = clamp01(inputs.sportSampleSize / 200);
  const dqNorm = clamp01(inputs.dataQualityScore / 100);
  const agreeNorm = clamp01(inputs.modelAgreementPct / 100);
  const liqNorm = inputs.marketMarginPct === null ? 0.35 : clamp01(1 - Math.max(0, inputs.marketMarginPct - 1.5) / 12);
  const clvNorm = inputs.clvPct === null ? 0.45 : clamp01((inputs.clvPct + 5) / 12);
  const uncNorm = clamp01(1 - inputs.uncertaintyWidthPct / 45);

  const rawScore =
    weights.ev * evNorm +
    weights.calibration * calNorm +
    weights.modelQuality * modelQualityNorm +
    weights.sampleSize * sampleNorm +
    weights.dataQuality * dqNorm +
    weights.agreement * agreeNorm +
    weights.liquidity * liqNorm +
    weights.clv * clvNorm +
    weights.uncertaintyRisk * uncNorm;

  return {
    score: round2(clamp01(rawScore) * 100),
    factors: {
      ev: round2(evNorm * 100),
      calibration: round2(calNorm * 100),
      modelQuality: round2(modelQualityNorm * 100),
      sampleSize: round2(sampleNorm * 100),
      dataQuality: round2(dqNorm * 100),
      agreement: round2(agreeNorm * 100),
      liquidity: round2(liqNorm * 100),
      clv: round2(clvNorm * 100),
      uncertaintyRisk: round2(uncNorm * 100),
    },
  };
}

// Chronological 50/25/25 Train / Validation / Holdout ranking weight optimization
// Selection is strictly performed on Validation; Holdout is report-only (ZERO leakage!)
export function learnSportRankingWeights(params: {
  sportId: string;
  persist?: boolean;
  overrideRecords?: Array<{
    kickoffAt: string;
    evPct: number | null;
    calibrationStatus: string;
    historicalEce: number | null;
    historicalBrier: number | null;
    historicalLogLoss: number | null;
    sportSampleSize: number;
    dataQualityScore: number;
    modelAgreementPct: number;
    marketMarginPct: number | null;
    clvPct: number | null;
    uncertaintyWidthPct: number;
    profitUnits: number;
    brierError: number;
    logLossError: number;
  }>;
}) {
  const sport = normalizeSport(params.sportId);
  const rows = params.overrideRecords
    ? [...params.overrideRecords].sort((a, b) => a.kickoffAt.localeCompare(b.kickoffAt))
    : (
        db
          .prepare(`
            SELECT * FROM bet_selection_records
            WHERE sport_id = ? AND settled_at IS NOT NULL AND profit_units IS NOT NULL
            ORDER BY kickoff_at ASC
          `)
          .all(sport) as Array<Record<string, unknown>>
      ).map((r) => ({
        kickoffAt: String(r.kickoff_at),
        evPct: r.ev_pct !== null ? Number(r.ev_pct) : null,
        calibrationStatus: String(r.calibration_status),
        historicalEce: null as number | null,
        historicalBrier: r.brier_error !== null ? Number(r.brier_error) : null,
        historicalLogLoss: r.log_loss_error !== null ? Number(r.log_loss_error) : null,
        sportSampleSize: Number(r.sport_sample_size),
        dataQualityScore: Number(r.data_quality_score ?? 50),
        modelAgreementPct: Number(r.model_agreement_pct ?? 55),
        marketMarginPct: r.market_margin_pct !== null ? Number(r.market_margin_pct) : null,
        clvPct: r.closing_clv_pct !== null ? Number(r.closing_clv_pct) : r.clv_pct !== null ? Number(r.clv_pct) : null,
        uncertaintyWidthPct: Number(r.uncertainty_width_pct ?? 20),
        profitUnits: Number(r.profit_units),
        brierError: Number(r.brier_error ?? 0.25),
        logLossError: Number(r.log_loss_error ?? 0.7),
      }));

  const MIN_TOTAL = 60;
  if (rows.length < MIN_TOTAL) {
    return {
      status: 'insufficient_data' as const,
      sportId: sport,
      totalSettled: rows.length,
      minRequired: MIN_TOTAL,
      selectedProfile: null,
      leakageGuarantee: {
        splitPolicy: 'chronological_50_25_25',
        selectedOn: 'validation',
        reportedOnlyOn: 'holdout',
        holdoutUsedForSelection: false,
      },
      reason: `Need at least ${MIN_TOTAL} settled selections for ${sport} to optimize sport-specific ranking weights (have ${rows.length}). Conservative defaults remain active.`,
    };
  }

  const tEnd = Math.floor(rows.length * 0.5);
  const vEnd = Math.floor(rows.length * 0.75);
  const trainSlice = rows.slice(0, tEnd);
  const valSlice = rows.slice(tEnd, vEnd);
  const holdoutSlice = rows.slice(vEnd);

  // Evaluate candidate profile on top-quartile selections (realized ROI minus Brier penalty)
  const evalSlice = (slice: typeof rows, weights: RankingWeights) => {
    const scored = slice
      .map((r) => ({ r, score: computeRankingScore(r, weights).score }))
      .sort((a, b) => b.score - a.score);
    const topK = Math.max(5, Math.floor(scored.length * 0.35));
    const top = scored.slice(0, topK);
    const roiPct = (top.reduce((acc, x) => acc + x.r.profitUnits, 0) / top.length) * 100;
    const avgBrier = top.reduce((acc, x) => acc + x.r.brierError, 0) / top.length;
    const avgLl = top.reduce((acc, x) => acc + x.r.logLossError, 0) / top.length;
    const objective = roiPct - avgBrier * 20 - avgLl * 5;
    return {
      objective: round4(objective),
      roiPct: round2(roiPct),
      brier: round4(avgBrier),
      logLoss: round4(avgLl),
    };
  };

  // Selection strictly on validationSlice — holdoutSlice is NEVER inspected during selection
  let best = {
    name: SPORT_RANKING_CANDIDATES[0].name,
    weights: SPORT_RANKING_CANDIDATES[0].weights,
    valMetrics: evalSlice(valSlice, SPORT_RANKING_CANDIDATES[0].weights),
  };
  const valLeaderboard = [];
  for (const cand of SPORT_RANKING_CANDIDATES) {
    const valMetrics = evalSlice(valSlice, cand.weights);
    valLeaderboard.push({ name: cand.name, ...valMetrics });
    if (valMetrics.objective > best.valMetrics.objective) {
      best = { name: cand.name, weights: cand.weights, valMetrics };
    }
  }

  // Final Holdout report-only evaluation of the already-selected winner
  const holdMetrics = evalSlice(holdoutSlice, best.weights);

  let persistedId: string | null = null;
  if (params.persist) {
    persistedId = randomUUID();
    const notes = `Selected '${best.name}' strictly on Validation (obj=${best.valMetrics.objective}, ROI=${best.valMetrics.roiPct}%). Holdout report-only: obj=${holdMetrics.objective}, ROI=${holdMetrics.roiPct}%, Brier=${holdMetrics.brier}.`;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE sport_ranking_weights SET is_active = 0 WHERE sport_id = ? AND is_active = 1').run(sport);
      db.prepare(`
        INSERT INTO sport_ranking_weights(
          id, sport_id, weights_json, source_method,
          train_size, validation_size, holdout_size,
          val_objective_score, holdout_objective_score, holdout_roi_pct, holdout_brier, holdout_log_loss,
          is_active, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      `).run(
        persistedId,
        sport,
        JSON.stringify(best.weights),
        `val_optimized_${best.name}`,
        trainSlice.length,
        valSlice.length,
        holdoutSlice.length,
        best.valMetrics.objective,
        holdMetrics.objective,
        holdMetrics.roiPct,
        holdMetrics.brier,
        holdMetrics.logLoss,
        notes
      );
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  return {
    status: 'ok' as const,
    sportId: sport,
    persistedId,
    selectedProfile: best.name,
    weights: best.weights,
    trainSize: trainSlice.length,
    validationSize: valSlice.length,
    holdoutSize: holdoutSlice.length,
    validationMetrics: best.valMetrics,
    validationLeaderboard: valLeaderboard,
    holdoutReportOnly: holdMetrics,
    leakageGuarantee: {
      splitPolicy: 'chronological_50_25_25',
      selectedOn: 'validation',
      reportedOnlyOn: 'holdout',
      holdoutUsedForSelection: false,
    },
  };
}

// ---------------- Historical Metrics Helper for Ranking/Calibration Gates ----------------
function getSportHistoricalMetrics(sportId: string): {
  brier: number | null;
  logLoss: number | null;
  ece: number | null;
  dataQualityScore: number;
} {
  const sport = normalizeSport(sportId);
  const evalRow = db
    .prepare(`
      SELECT brier_score, log_loss
      FROM model_evaluations
      WHERE sport_id = ?
      ORDER BY created_at DESC LIMIT 1
    `)
    .get(sport) as { brier_score: number | null; log_loss: number | null } | undefined;

  const calRow = db
    .prepare(`
      SELECT cal_val_ece, raw_val_ece
      FROM probability_calibrators
      WHERE sport_id = ? AND is_active = 1
      ORDER BY created_at DESC LIMIT 1
    `)
    .get(sport) as { cal_val_ece: number | null; raw_val_ece: number | null } | undefined;

  const dqRow = db
    .prepare('SELECT overall_score FROM data_quality_reports ORDER BY created_at DESC LIMIT 1')
    .get() as { overall_score: number | null } | undefined;

  return {
    brier: evalRow?.brier_score !== null && evalRow?.brier_score !== undefined ? Number(evalRow.brier_score) : null,
    logLoss: evalRow?.log_loss !== null && evalRow?.log_loss !== undefined ? Number(evalRow.log_loss) : null,
    ece: calRow?.cal_val_ece !== null && calRow?.cal_val_ece !== undefined ? Number(calRow.cal_val_ece) : null,
    dataQualityScore: dqRow?.overall_score !== null && dqRow?.overall_score !== undefined ? Number(dqRow.overall_score) : 65,
  };
}

function getTeamMatchCount(sportId: string, teamNorm: string): number {
  const row = db
    .prepare(`
      SELECT COUNT(*) AS n
      FROM historical_matches
      WHERE sport_id = ?
        AND source_type != 'demo'
        AND status = 'finished'
        AND home_score IS NOT NULL AND away_score IS NOT NULL
        AND (home_team_norm = ? OR away_team_norm = ?)
        AND NOT EXISTS (
          SELECT 1 FROM data_quarantine dq
          WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = historical_matches.id
        )
    `)
    .get(normalizeSport(sportId), teamNorm, teamNorm) as { n: number };
  return row?.n ?? 0;
}

// ---------------- Main Scanner & Persistence Engine ----------------
interface CandidateEvaluation {
  matchId: string;
  oddsRowId: string | null;
  sportId: string;
  leagueName: string | null;
  homeTeam: string;
  awayTeam: string;
  kickoffAt: string;
  marketType: string;
  selectionKey: string;
  line: number | null;
  bookmakerId: string | null;
  isCrystalbet: boolean;
  oddsDecimal: number | null;
  oddsPhase: string | null;
  oddsStatus: string;
  oddsCapturedAt: string | null;
  impliedProb: number | null;
  fairProb: number | null;
  marketMarginPct: number | null;
  rawModelProb: number | null;
  calibratedModelProb: number | null;
  calibrationStatus: string;
  modelAgreementPct: number | null;
  uncertaintyWidthPct: number | null;
  dataQualityScore: number;
  sportSampleSize: number;
  minTeamMatches: number;
  evPct: number | null;
  uncertaintyAdjustedEvPct: number | null;
  clvPct: number | null;
  marketMovementPct: number | null;
  decision: SelectionDecision;
  rankingScore: number;
  rankingWeightsSource: string;
  correlationGroup: string;
  riskAnalytics: RiskAnalyticsOutput | null;
  rawKellyStakePct: number;
  recommendedStakePct: number;
  appliedCaps: string[];
  correlationWarning: boolean;
  explanation: Record<string, unknown>;
  reasons: string[];
  modelVersionTag: string | null;
}

export function scanAndSelectBets(params?: {
  sportId?: string;
  includeFinishedReplay?: boolean; // strictly for isolated testing/audit replay, NEVER labeled upcoming
  referenceNowIso?: string;
}) {
  const config = getRiskExposureConfig();
  const refMs = params?.referenceNowIso ? Date.parse(params.referenceNowIso) : Date.now();
  const sportFilter = params?.sportId && params.sportId !== 'all' ? normalizeSport(params.sportId) : null;
  const isReplay = Boolean(params?.includeFinishedReplay);

  const clauses = ["hm.source_type != 'demo'"];
  const args: string[] = [];
  if (isReplay) {
    clauses.push("hm.status IN ('prematch', 'finished')");
  } else {
    clauses.push("hm.status = 'prematch'");
  }
  if (sportFilter) {
    clauses.push('hm.sport_id = ?');
    args.push(sportFilter);
  }

  // Count quarantined matches excluded from scan
  const qMatchRow = db
    .prepare(`
      SELECT COUNT(*) AS n FROM historical_matches hm
      WHERE ${clauses.join(' AND ')}
        AND EXISTS (
          SELECT 1 FROM data_quarantine dq
          WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id
        )
    `)
    .get(...args) as { n: number };

  const matches = db
    .prepare(`
      SELECT hm.*
      FROM historical_matches hm
      WHERE ${clauses.join(' AND ')}
        AND NOT EXISTS (
          SELECT 1 FROM data_quarantine dq
          WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id
        )
      ORDER BY hm.kickoff_at ASC
      LIMIT 150
    `)
    .all(...args) as Array<Record<string, unknown>>;

  let excludedQuarantined = qMatchRow?.n ?? 0;
  let excludedStaleOrIncomplete = 0;
  let marketsEvaluated = 0;

  const candidates: CandidateEvaluation[] = [];
  const readinessCache = new Map<string, ModelMarketReadiness>();
  const getCachedReadiness = (sp: string, mkt: string): ModelMarketReadiness => {
    const key = `${sp}|${mkt}`;
    const existing = readinessCache.get(key);
    if (existing) return existing;
    const [r] = evaluateModelReadiness({ sportId: sp, marketType: mkt });
    readinessCache.set(key, r);
    return r;
  };

  for (const m of matches) {
    const matchId = String(m.id);
    const sportId = normalizeSport(String(m.sport_id));
    const leagueName = m.league_name ? String(m.league_name) : null;
    const homeTeam = String(m.home_team);
    const awayTeam = String(m.away_team);
    const homeNorm = String(m.home_team_norm);
    const awayNorm = String(m.away_team_norm);
    const kickoffAt = String(m.kickoff_at);

    const pred = predictHistoricalMatchup({
      sportId,
      homeTeam,
      awayTeam,
    });
    const mktProbs = computeAllMarketProbabilities(pred);
    const sportHist = getSportHistoricalMetrics(sportId);
    const rankCfg = getActiveSportRankingWeights(sportId);

    const homeCount = getTeamMatchCount(sportId, homeNorm);
    const awayCount = getTeamMatchCount(sportId, awayNorm);
    const minTeamMatches = Math.min(homeCount, awayCount);

    // Uncertainty estimate combining ensemble spread & Bayesian credible width
    const homePcts = pred.modelBreakdown.map((b) => b.home);
    const spreadStd = homePcts.length >= 2 ? (Math.max(...homePcts) - Math.min(...homePcts)) / 350 : 0.06;
    const bayesStd = (pred.bayesianCredibleWidthPct ?? 20) / 100 / 2;
    const uncertaintyStd = Math.max(0.015, Math.min(0.18, Math.sqrt(spreadStd ** 2 + bayesStd ** 2)));

    // Persist an immutable Prediction Data Snapshot for auditability & historical reproducibility
    try {
      const fixtureOddsSnap = db
        .prepare(`
          SELECT id, bookmaker_id, is_crystalbet, market_type, line, odds_phase,
                 opening_home, opening_draw, opening_away,
                 current_home, current_draw, current_away,
                 closing_home, closing_draw, closing_away, observed_at, updated_at
          FROM historical_odds
          WHERE match_id = ? AND source_type != 'demo'
        `)
        .all(matchId) as Array<Record<string, unknown>>;
      createPredictionDataSnapshot({
        matchId,
        sportId,
        homeTeam,
        awayTeam,
        marketType: sportId === 'basketball' || sportId === 'tennis' ? 'ML' : '1X2',
        modelVersionTag: pred.modelVersionTag ?? null,
        calibrationVersionId: pred.calibration?.calibratorId ?? null,
        calibrationStatus: pred.calibrationStatus ?? 'unavailable',
        dataSnapshot: {
          leagueName,
          kickoffAt,
          status: String(m.status),
          homeTeamMatches: homeCount,
          awayTeamMatches: awayCount,
          sportSampleSize: pred.sampleSizeUsed,
          dataQualityScore: sportHist.dataQualityScore,
          isReplay,
        },
        oddsSnapshot: {
          count: fixtureOddsSnap.length,
          quotes: fixtureOddsSnap.slice(0, 20),
        },
        featureValues: {
          expectedHomeGoals: pred.expectedHomeGoals,
          expectedAwayGoals: pred.expectedAwayGoals,
          modelAgreementPct: pred.modelAgreementPct,
          bayesianCredibleWidthPct: pred.bayesianCredibleWidthPct,
          uncertaintyStdPct: round2(uncertaintyStd * 100),
          minTeamMatches,
        },
        probabilityOutputs: {
          home: pred.probabilities.home,
          draw: pred.probabilities.draw,
          away: pred.probabilities.away,
          modelBreakdown: pred.modelBreakdown,
          calibration: pred.calibration,
        },
      });
    } catch {
      // Non-fatal: snapshot write must not abort live fixture scanning
    }

    // Load non-quarantined prematch odds rows for this match
    const qOddsCount = (
      db
        .prepare(`
          SELECT COUNT(*) AS n FROM historical_odds ho
          WHERE ho.match_id = ? AND ho.source_type != 'demo'
            AND EXISTS (
              SELECT 1 FROM data_quarantine dq
              WHERE dq.status = 'quarantined' AND dq.entity_type = 'odds' AND dq.entity_id = ho.id
            )
        `)
        .get(matchId) as { n: number }
    ).n;
    excludedQuarantined += qOddsCount;

    const oddsRows = db
      .prepare(`
        SELECT ho.*
        FROM historical_odds ho
        WHERE ho.match_id = ?
          AND ho.source_type != 'demo'
          AND ho.odds_phase = 'prematch'
          AND NOT EXISTS (
            SELECT 1 FROM data_quarantine dq
            WHERE dq.status = 'quarantined' AND dq.entity_type = 'odds' AND dq.entity_id = ho.id
          )
        ORDER BY ho.is_crystalbet DESC, ho.updated_at DESC
      `)
      .all(matchId) as Array<Record<string, unknown>>;

    // Sharp benchmark fair probs (non-crystalbet) for CLV estimation when available
    const bench1x2 = oddsRows.find(
      (r) =>
        Number(r.is_crystalbet) === 0 &&
        String(r.market_type) === '1X2' &&
        typeof r.closing_home === 'number' &&
        typeof r.closing_draw === 'number' &&
        typeof r.closing_away === 'number' &&
        r.closing_at !== null
    );
    const benchFair = bench1x2
      ? removeMarginMultiplicative([Number(bench1x2.closing_home), Number(bench1x2.closing_draw), Number(bench1x2.closing_away)])
      : null;

    // If a match has NO verified prematch odds at all, still record a single honest NO BET entry
    if (oddsRows.length === 0) {
      marketsEvaluated++;
      excludedStaleOrIncomplete++;
      candidates.push({
        matchId,
        oddsRowId: null,
        sportId,
        leagueName,
        homeTeam,
        awayTeam,
        kickoffAt,
        marketType: getSportProfile(sportId).allowDraw ? '1X2' : 'ML',
        selectionKey: 'NONE',
        line: null,
        bookmakerId: null,
        isCrystalbet: false,
        oddsDecimal: null,
        oddsPhase: null,
        oddsStatus: 'missing_odds',
        oddsCapturedAt: null,
        impliedProb: null,
        fairProb: null,
        marketMarginPct: null,
        rawModelProb: null,
        calibratedModelProb: null,
        calibrationStatus: pred.calibrationStatus ?? 'unavailable',
        modelAgreementPct: pred.modelAgreementPct,
        uncertaintyWidthPct: pred.bayesianCredibleWidthPct,
        dataQualityScore: sportHist.dataQualityScore,
        sportSampleSize: pred.sampleSizeUsed,
        minTeamMatches,
        evPct: null,
        uncertaintyAdjustedEvPct: null,
        clvPct: null,
        marketMovementPct: null,
        decision: 'NO BET',
        rankingScore: 0,
        rankingWeightsSource: rankCfg.source,
        correlationGroup: `${matchId}`,
        riskAnalytics: null,
        rawKellyStakePct: 0,
        recommendedStakePct: 0,
        appliedCaps: [],
        correlationWarning: false,
        explanation: {
          modelBreakdown: pred.modelBreakdown,
          calibration: pred.calibration,
          expectedHomeGoals: pred.expectedHomeGoals,
          expectedAwayGoals: pred.expectedAwayGoals,
          note: 'No verified prematch odds found in SQLite for this fixture. Zero synthetic odds generated.',
        },
        reasons: ['Missing verified prematch odds in database.'],
        modelVersionTag: pred.modelVersionTag ?? null,
      });
      continue;
    }

    for (const oRow of oddsRows) {
      const oddsRowId = String(oRow.id);
      const marketType = String(oRow.market_type).toUpperCase();
      const bookmakerId = String(oRow.bookmaker_id);
      const isCrystalbet = Number(oRow.is_crystalbet) === 1;
      const lineRaw = oRow.line !== null && oRow.line !== undefined ? String(oRow.line).trim() : '';
      const lineParsed = lineRaw !== '' ? Number(lineRaw) : null;
      const line = lineParsed !== null && Number.isFinite(lineParsed) ? lineParsed : null;

      // Determine latest verified timestamp and strict odds status
      const openAt = oRow.opening_at ? String(oRow.opening_at) : null;
      const closeAt = oRow.closing_at ? String(oRow.closing_at) : null;
      const capAt = closeAt || (oRow.updated_at ? String(oRow.updated_at) : openAt);
      const reversed = Boolean(openAt && closeAt && Date.parse(closeAt) < Date.parse(openAt));

      const useClose = closeAt !== null && typeof oRow.closing_home === 'number';
      const useCur = !useClose && typeof oRow.current_home === 'number';
      const useOpen = !useClose && !useCur && openAt !== null && typeof oRow.opening_home === 'number';

      const legH = useClose ? oRow.closing_home : useCur ? oRow.current_home : useOpen ? oRow.opening_home : null;
      const legD = useClose ? oRow.closing_draw : useCur ? oRow.current_draw : useOpen ? oRow.opening_draw : null;
      const legA = useClose ? oRow.closing_away : useCur ? oRow.current_away : useOpen ? oRow.opening_away : null;

      const capturedMs = capAt ? Date.parse(capAt) : NaN;
      const ageHours = Number.isFinite(capturedMs) ? Math.max(0, (refMs - capturedMs) / 3600_000) : null;
      const isStale = ageHours !== null && ageHours > config.maxOddsAgeHours && !isReplay;

      const is3Way = marketType === '1X2' || marketType === 'HT_1X2' || marketType === 'DC';
      const completeLegs = is3Way
        ? typeof legH === 'number' && typeof legD === 'number' && typeof legA === 'number' && legH > 1.01 && legD > 1.01 && legA > 1.01
        : typeof legH === 'number' && typeof legA === 'number' && legH > 1.01 && legA > 1.01;

      const oddsStatus = reversed
        ? 'reversed_timestamps'
        : !completeLegs
        ? 'incomplete'
        : isStale
        ? 'stale'
        : useClose
        ? 'verified_closing'
        : useCur
        ? 'current_prematch'
        : 'opening_only';

      if (!completeLegs || reversed || isStale) excludedStaleOrIncomplete++;

      const legOddsArr = is3Way
        ? completeLegs ? [Number(legH), Number(legD), Number(legA)] : []
        : completeLegs ? [Number(legH), Number(legA)] : [];
      const fairInfo = completeLegs ? removeMarginMultiplicative(legOddsArr) : null;

      // Movement from verified opening -> latest
      const calcMovement = (openVal: unknown, curVal: unknown): number | null => {
        if (typeof openVal !== 'number' || typeof curVal !== 'number' || openVal <= 1) return null;
        return round2(((curVal - openVal) / openVal) * 100);
      };

      // Map marketType + legs -> selection candidates with exact model probability
      type LegEval = {
        selectionKey: string;
        odds: number | null;
        impliedProb: number | null;
        fairProb: number | null;
        rawProb: number | null;
        calProb: number | null;
        movementPct: number | null;
        clvPct: number | null;
        marketSupported: boolean;
      };
      const legs: LegEval[] = [];

      const rawTriplet = pred.calibration?.rawProbabilities;
      if (marketType === '1X2' && mktProbs['1X2']) {
        const keys: Array<['home' | 'draw' | 'away', number, unknown, unknown]> = [
          ['home', 0, oRow.opening_home, legH],
          ['draw', 1, oRow.opening_draw, legD],
          ['away', 2, oRow.opening_away, legA],
        ];
        for (const [sel, idx, openV, curV] of keys) {
          const oddVal = typeof curV === 'number' && curV > 1.01 ? curV : null;
          const calP = mktProbs['1X2'][sel];
          const rawP = rawTriplet ? clamp01(rawTriplet[sel] / 100) : calP;
          const benchP = benchFair?.fair[idx] ?? null;
          const clv =
            typeof openV === 'number' && benchP !== null
              ? computeTrueClv({ openingOdds: openV, closingFairProb: benchP }).clvPct
              : typeof openV === 'number' && fairInfo
              ? computeTrueClv({ openingOdds: openV, closingFairProb: fairInfo.fair[idx] }).clvPct
              : null;
          legs.push({
            selectionKey: sel,
            odds: oddVal,
            impliedProb: fairInfo ? fairInfo.implied[idx] : null,
            fairProb: fairInfo ? fairInfo.fair[idx] : null,
            rawProb: round4(rawP),
            calProb: calP,
            movementPct: calcMovement(openV, curV),
            clvPct: clv,
            marketSupported: true,
          });
        }
      } else if (marketType === 'ML' && mktProbs.ML) {
        const keys: Array<['home' | 'away', number, unknown, unknown]> = [
          ['home', 0, oRow.opening_home, legH],
          ['away', 1, oRow.opening_away, legA],
        ];
        for (const [sel, idx, openV, curV] of keys) {
          const oddVal = typeof curV === 'number' && curV > 1.01 ? curV : null;
          const calP = mktProbs.ML[sel];
          const rawP = rawTriplet ? clamp01(rawTriplet[sel] / 100) : calP;
          const clv =
            typeof openV === 'number' && fairInfo
              ? computeTrueClv({ openingOdds: openV, closingFairProb: fairInfo.fair[idx] }).clvPct
              : null;
          legs.push({
            selectionKey: sel,
            odds: oddVal,
            impliedProb: fairInfo ? fairInfo.implied[idx] : null,
            fairProb: fairInfo ? fairInfo.fair[idx] : null,
            rawProb: round4(rawP),
            calProb: calP,
            movementPct: calcMovement(openV, curV),
            clvPct: clv,
            marketSupported: true,
          });
        }
      } else if (marketType === 'DC' && mktProbs.DC) {
        const keys: Array<['1X' | '12' | 'X2', number, unknown, unknown]> = [
          ['1X', 0, oRow.opening_home, legH],
          ['12', 1, oRow.opening_draw, legD],
          ['X2', 2, oRow.opening_away, legA],
        ];
        for (const [sel, idx, openV, curV] of keys) {
          const oddVal = typeof curV === 'number' && curV > 1.01 ? curV : null;
          legs.push({
            selectionKey: sel,
            odds: oddVal,
            impliedProb: fairInfo ? fairInfo.implied[idx] : null,
            fairProb: fairInfo ? fairInfo.fair[idx] : null,
            rawProb: mktProbs.DC[sel],
            calProb: mktProbs.DC[sel],
            movementPct: calcMovement(openV, curV),
            clvPct: null,
            marketSupported: true,
          });
        }
      } else if (marketType === 'OU' && mktProbs.OU) {
        const ouLine = line ?? getSportProfile(sportId).defaultOuLine;
        const ouProbs = mktProbs.OU(ouLine);
        const keys: Array<['over' | 'under', number, unknown, unknown]> = [
          ['over', 0, oRow.opening_home, legH],
          ['under', 1, oRow.opening_away, legA],
        ];
        for (const [sel, idx, openV, curV] of keys) {
          const oddVal = typeof curV === 'number' && curV > 1.01 ? curV : null;
          legs.push({
            selectionKey: sel,
            odds: oddVal,
            impliedProb: fairInfo ? fairInfo.implied[idx] : null,
            fairProb: fairInfo ? fairInfo.fair[idx] : null,
            rawProb: ouProbs[sel],
            calProb: ouProbs[sel],
            movementPct: calcMovement(openV, curV),
            clvPct: null,
            marketSupported: true,
          });
        }
      } else if (marketType === 'BTTS' && mktProbs.BTTS) {
        const keys: Array<['yes' | 'no', number, unknown, unknown]> = [
          ['yes', 0, oRow.opening_home, legH],
          ['no', 1, oRow.opening_away, legA],
        ];
        for (const [sel, idx, openV, curV] of keys) {
          const oddVal = typeof curV === 'number' && curV > 1.01 ? curV : null;
          legs.push({
            selectionKey: sel,
            odds: oddVal,
            impliedProb: fairInfo ? fairInfo.implied[idx] : null,
            fairProb: fairInfo ? fairInfo.fair[idx] : null,
            rawProb: mktProbs.BTTS[sel],
            calProb: mktProbs.BTTS[sel],
            movementPct: calcMovement(openV, curV),
            clvPct: null,
            marketSupported: true,
          });
        }
      } else if (marketType === 'AH' && mktProbs.AH) {
        const ahLine = line ?? getSportProfile(sportId).defaultAhLine;
        const ahProbs = mktProbs.AH(ahLine);
        const keys: Array<['home' | 'away', number, unknown, unknown]> = [
          ['home', 0, oRow.opening_home, legH],
          ['away', 1, oRow.opening_away, legA],
        ];
        for (const [sel, idx, openV, curV] of keys) {
          const oddVal = typeof curV === 'number' && curV > 1.01 ? curV : null;
          legs.push({
            selectionKey: sel,
            odds: oddVal,
            impliedProb: fairInfo ? fairInfo.implied[idx] : null,
            fairProb: fairInfo ? fairInfo.fair[idx] : null,
            rawProb: ahProbs[sel],
            calProb: ahProbs[sel],
            movementPct: calcMovement(openV, curV),
            clvPct: null,
            marketSupported: true,
          });
        }
      } else if (marketType === 'HT_1X2' && mktProbs.HT_1X2) {
        const keys: Array<['home' | 'draw' | 'away', number, unknown, unknown]> = [
          ['home', 0, oRow.opening_home, legH],
          ['draw', 1, oRow.opening_draw, legD],
          ['away', 2, oRow.opening_away, legA],
        ];
        for (const [sel, idx, openV, curV] of keys) {
          const oddVal = typeof curV === 'number' && curV > 1.01 ? curV : null;
          legs.push({
            selectionKey: sel,
            odds: oddVal,
            impliedProb: fairInfo ? fairInfo.implied[idx] : null,
            fairProb: fairInfo ? fairInfo.fair[idx] : null,
            rawProb: mktProbs.HT_1X2[sel],
            calProb: mktProbs.HT_1X2[sel],
            movementPct: calcMovement(openV, curV),
            clvPct: null,
            marketSupported: true,
          });
        }
      } else {
        // Unsupported or exotic market (e.g. CS without structured odds row) -> honest NO BET
        legs.push({
          selectionKey: 'UNSUPPORTED',
          odds: typeof legH === 'number' ? legH : null,
          impliedProb: null,
          fairProb: null,
          rawProb: null,
          calProb: null,
          movementPct: null,
          clvPct: null,
          marketSupported: false,
        });
      }

      for (const leg of legs) {
        marketsEvaluated++;
        const evPct =
          leg.calProb !== null && leg.odds !== null && leg.odds > 1.01
            ? round2((leg.calProb * leg.odds - 1) * 100)
            : null;
        const lowerProb =
          leg.calProb !== null ? Math.max(0.001, leg.calProb - 0.65 * uncertaintyStd) : null;
        const uncertaintyAdjustedEvPct =
          lowerProb !== null && leg.odds !== null && leg.odds > 1.01
            ? round2((lowerProb * leg.odds - 1) * 100)
            : null;

        const gate = classifySelection({
          oddsValid: completeLegs && leg.odds !== null && leg.odds > 1.01 && leg.odds <= 1000,
          oddsStatus,
          oddsAgeHours: ageHours,
          marketSupported: leg.marketSupported,
          sportSampleSize: pred.sampleSizeUsed,
          minTeamMatches,
          dataQualityScore: sportHist.dataQualityScore,
          calibrationStatus: pred.calibrationStatus ?? 'unavailable',
          historicalEce: sportHist.ece,
          modelAgreementPct: pred.modelAgreementPct,
          evPct,
          uncertaintyAdjustedEvPct,
          config,
          quarantined: false,
        });

        // Stage 2: Enforce Model Data Readiness gate — NOT_READY strictly blocks VALUE
        const readiness = getCachedReadiness(sportId, marketType);
        let finalDecision: SelectionDecision = gate.decision;
        const gateReasons = [...gate.reasons];
        const gatesFailed = [...gate.gatesFailed];
        if (readiness.status === 'NOT_READY' && finalDecision === 'VALUE') {
          finalDecision = 'WATCHLIST';
          const blockerSummary = readiness.blockers.join(' ') || 'Insufficient verified data readiness.';
          gateReasons.push(`Model readiness NOT_READY (${sportId}/${marketType}): ${blockerSummary}`);
          gatesFailed.push('model_readiness_not_ready');
        }

        const rankInfo = computeRankingScore(
          {
            evPct,
            calibrationStatus: pred.calibrationStatus ?? 'unavailable',
            historicalEce: sportHist.ece,
            historicalBrier: sportHist.brier,
            historicalLogLoss: sportHist.logLoss,
            sportSampleSize: pred.sampleSizeUsed,
            dataQualityScore: sportHist.dataQualityScore,
            modelAgreementPct: pred.modelAgreementPct,
            marketMarginPct: fairInfo?.marginPct ?? null,
            clvPct: leg.clvPct,
            uncertaintyWidthPct: pred.bayesianCredibleWidthPct,
          },
          rankCfg.weights
        );

        let riskAnalytics: RiskAnalyticsOutput | null = null;
        let rawKellyStakePct = 0;
        if (leg.calProb !== null && leg.odds !== null && leg.calProb > 0 && leg.calProb < 1 && leg.odds > 1.01 && leg.odds <= 1000) {
          try {
            riskAnalytics = computeRiskAnalytics({
              probability: leg.calProb,
              odds: leg.odds,
              kellyMultiplier: config.kellyMultiplier,
              maxExposureCapPct: config.maxSelectionCapPct,
            });
            rawKellyStakePct = riskAnalytics.recommendedExposurePct;
          } catch {
            riskAnalytics = null;
          }
        }

        // Strict Risk Policy: NEVER recommend a stake unless finalDecision === 'VALUE'
        const initialStakePct = finalDecision === 'VALUE' ? rawKellyStakePct : 0;

        candidates.push({
          matchId,
          oddsRowId,
          sportId,
          leagueName,
          homeTeam,
          awayTeam,
          kickoffAt,
          marketType,
          selectionKey: leg.selectionKey,
          line,
          bookmakerId,
          isCrystalbet,
          oddsDecimal: leg.odds,
          oddsPhase: String(oRow.odds_phase),
          oddsStatus,
          oddsCapturedAt: capAt,
          impliedProb: leg.impliedProb,
          fairProb: leg.fairProb,
          marketMarginPct: fairInfo?.marginPct ?? null,
          rawModelProb: leg.rawProb,
          calibratedModelProb: leg.calProb,
          calibrationStatus: pred.calibrationStatus ?? 'unavailable',
          modelAgreementPct: pred.modelAgreementPct,
          uncertaintyWidthPct: pred.bayesianCredibleWidthPct,
          dataQualityScore: sportHist.dataQualityScore,
          sportSampleSize: pred.sampleSizeUsed,
          minTeamMatches,
          evPct,
          uncertaintyAdjustedEvPct,
          clvPct: leg.clvPct,
          marketMovementPct: leg.movementPct,
          decision: finalDecision,
          rankingScore: rankInfo.score,
          rankingWeightsSource: rankCfg.source,
          correlationGroup: matchId, // selections on the same match are correlated
          riskAnalytics,
          rawKellyStakePct,
          recommendedStakePct: initialStakePct,
          appliedCaps: [],
          correlationWarning: false,
          explanation: {
            modelBreakdown: pred.modelBreakdown,
            calibration: pred.calibration,
            expectedHomeGoals: pred.expectedHomeGoals,
            expectedAwayGoals: pred.expectedAwayGoals,
            rankingFactors: rankInfo.factors,
            gatesPassed: gate.gatesPassed,
            gatesFailed,
            modelReadiness: {
              status: readiness.status,
              readinessScore: readiness.readinessScore,
              blockers: readiness.blockers,
            },
            uncertaintyStdPct: round2(uncertaintyStd * 100),
            topScores: pred.correctScoreTop?.slice(0, 5) ?? [],
            htRatio: mktProbs.HT_1X2 ? { ratio: mktProbs.HT_1X2.htRatioUsed, source: mktProbs.HT_1X2.htRatioSource } : null,
            oddsProvenance: {
              source: oddsStatus,
              capturedAt: capAt,
              ageHours: ageHours !== null ? round2(ageHours) : null,
              isCrystalbet,
              bookmakerId,
            },
          },
          reasons: gateReasons,
          modelVersionTag: pred.modelVersionTag ?? null,
        });
      }
    }
  }

  // ---------------- Portfolio Risk & Exposure Limits (Priority by Ranking Score) ----------------
  const sorted = [...candidates].sort((a, b) => {
    const rankOrder = (d: SelectionDecision) => (d === 'VALUE' ? 2 : d === 'WATCHLIST' ? 1 : 0);
    if (rankOrder(b.decision) !== rankOrder(a.decision)) return rankOrder(b.decision) - rankOrder(a.decision);
    return b.rankingScore - a.rankingScore;
  });

  const matchExposure = new Map<string, number>();
  const marketExposure = new Map<string, number>();
  const corrExposure = new Map<string, number>();
  const dayExposure = new Map<string, number>();
  const corrCount = new Map<string, number>();

  for (const item of sorted) {
    if (item.decision !== 'VALUE' || item.recommendedStakePct <= 0) {
      item.recommendedStakePct = 0;
      continue;
    }
    const dayKey = item.kickoffAt.slice(0, 10);
    const mUsed = matchExposure.get(item.matchId) ?? 0;
    const mkUsed = marketExposure.get(item.marketType) ?? 0;
    const cUsed = corrExposure.get(item.correlationGroup) ?? 0;
    const dUsed = dayExposure.get(dayKey) ?? 0;
    const cCnt = corrCount.get(item.correlationGroup) ?? 0;

    let stake = item.recommendedStakePct;
    const caps: string[] = [];

    if (cCnt >= 1) {
      item.correlationWarning = true;
      // Correlated same-match selection penalized by 50%
      stake = round2(stake * 0.5);
      caps.push('correlation_50pct_penalty');
    }

    const applyCap = (limit: number, used: number, label: string) => {
      const rem = Math.max(0, round2(limit - used));
      if (stake > rem) {
        stake = rem;
        caps.push(label);
      }
    };

    applyCap(config.perMatchCapPct, mUsed, 'per_match_cap');
    applyCap(config.perMarketCapPct, mkUsed, 'per_market_cap');
    applyCap(config.maxCorrelatedExposurePct, cUsed, 'correlation_cap');
    applyCap(config.dailyExposureCapPct, dUsed, 'daily_exposure_cap');

    item.recommendedStakePct = round2(Math.max(0, stake));
    item.appliedCaps = caps;

    if (item.recommendedStakePct > 0) {
      matchExposure.set(item.matchId, mUsed + item.recommendedStakePct);
      marketExposure.set(item.marketType, mkUsed + item.recommendedStakePct);
      corrExposure.set(item.correlationGroup, cUsed + item.recommendedStakePct);
      dayExposure.set(dayKey, dUsed + item.recommendedStakePct);
      corrCount.set(item.correlationGroup, cCnt + 1);
    }
  }

  // Persist immutable run & records atomically
  const runId = randomUUID();
  const valueCount = sorted.filter((c) => c.decision === 'VALUE').length;
  const watchlistCount = sorted.filter((c) => c.decision === 'WATCHLIST').length;
  const noBetCount = sorted.filter((c) => c.decision === 'NO BET').length;

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`
      INSERT INTO bet_selection_runs(
        id, scope_sport, matches_scanned, markets_evaluated,
        value_count, watchlist_count, no_bet_count,
        excluded_quarantined, excluded_stale_or_incomplete
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      runId,
      sportFilter ?? 'all',
      matches.length,
      marketsEvaluated,
      valueCount,
      watchlistCount,
      noBetCount,
      excludedQuarantined,
      excludedStaleOrIncomplete
    );

    const ins = db.prepare(`
      INSERT INTO bet_selection_records(
        id, run_id, match_id, odds_row_id, sport_id, league_name,
        home_team, away_team, kickoff_at, market_type, selection_key, line,
        bookmaker_id, is_crystalbet, odds_decimal, odds_phase, odds_status, odds_captured_at,
        implied_prob, fair_prob, market_margin_pct, raw_model_prob, calibrated_model_prob,
        calibration_status, model_agreement_pct, uncertainty_width_pct, data_quality_score,
        sport_sample_size, min_team_matches, ev_pct, uncertainty_adjusted_ev_pct,
        clv_pct, market_movement_pct, decision, ranking_score, ranking_weights_source,
        recommended_stake_pct, correlation_group, risk_json, explanation_json, reasons_json,
        model_version_tag, is_historical_replay
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      )
    `);

    for (const c of sorted) {
      ins.run(
        randomUUID(),
        runId,
        c.matchId,
        c.oddsRowId,
        c.sportId,
        c.leagueName,
        c.homeTeam,
        c.awayTeam,
        c.kickoffAt,
        c.marketType,
        c.selectionKey,
        c.line,
        c.bookmakerId,
        c.isCrystalbet ? 1 : 0,
        c.oddsDecimal,
        c.oddsPhase,
        c.oddsStatus,
        c.oddsCapturedAt,
        c.impliedProb,
        c.fairProb,
        c.marketMarginPct,
        c.rawModelProb,
        c.calibratedModelProb,
        c.calibrationStatus,
        c.modelAgreementPct,
        c.uncertaintyWidthPct,
        c.dataQualityScore,
        c.sportSampleSize,
        c.minTeamMatches,
        c.evPct,
        c.uncertaintyAdjustedEvPct,
        c.clvPct,
        c.marketMovementPct,
        c.decision,
        c.rankingScore,
        c.rankingWeightsSource,
        c.recommendedStakePct,
        c.correlationGroup,
        JSON.stringify({
          analytics: c.riskAnalytics,
          rawKellyStakePct: c.rawKellyStakePct,
          appliedCaps: c.appliedCaps,
          correlationWarning: c.correlationWarning,
        }),
        JSON.stringify(c.explanation),
        JSON.stringify(c.reasons),
        c.modelVersionTag,
        isReplay ? 1 : 0
      );
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  return {
    runId,
    scopeSport: sportFilter ?? 'all',
    isHistoricalReplay: isReplay,
    matchesScanned: matches.length,
    marketsEvaluated,
    valueCount,
    watchlistCount,
    noBetCount,
    excludedQuarantined,
    excludedStaleOrIncomplete,
    totalExposureRecommendedPct: round2(sorted.reduce((acc, x) => acc + x.recommendedStakePct, 0)),
  };
}

// ---------------- Exact Settlement & Feedback Loop ----------------
export function resolveBetSelectionOutcome(params: {
  marketType: string;
  selectionKey: string;
  line: number | null;
  homeScore: number;
  awayScore: number;
  htHomeScore: number | null;
  htAwayScore: number | null;
}): SettlementOutcome | null {
  const { marketType, selectionKey, line, homeScore, awayScore, htHomeScore, htAwayScore } = params;
  const m = marketType.toUpperCase();
  const s = selectionKey;

  if (m === '1X2') {
    const actual = homeScore > awayScore ? 'home' : homeScore === awayScore ? 'draw' : 'away';
    return s === actual ? 'win' : 'loss';
  }
  if (m === 'ML') {
    if (homeScore === awayScore) return 'push';
    const actual = homeScore > awayScore ? 'home' : 'away';
    return s === actual ? 'win' : 'loss';
  }
  if (m === 'DC') {
    if (s === '1X') return homeScore >= awayScore ? 'win' : 'loss';
    if (s === '12') return homeScore !== awayScore ? 'win' : 'loss';
    if (s === 'X2') return awayScore >= homeScore ? 'win' : 'loss';
    return null;
  }
  if (m === 'BTTS') {
    const both = homeScore >= 1 && awayScore >= 1;
    if (s === 'yes') return both ? 'win' : 'loss';
    if (s === 'no') return !both ? 'win' : 'loss';
    return null;
  }
  if (m === 'OU') {
    const target = line ?? 2.5;
    const total = homeScore + awayScore;
    const evalSingle = (l: number): -1 | 0 | 1 => {
      const d = total - l;
      const signed = s === 'over' ? d : -d;
      if (signed > 1e-9) return 1;
      if (signed < -1e-9) return -1;
      return 0;
    };
    if (isQuarterLine(target)) {
      const sum = evalSingle(target - 0.25) + evalSingle(target + 0.25);
      if (sum === 2) return 'win';
      if (sum === 1) return 'half_win';
      if (sum === 0) return 'push';
      if (sum === -1) return 'half_loss';
      return 'loss';
    }
    const r = evalSingle(target);
    return r === 1 ? 'win' : r === 0 ? 'push' : 'loss';
  }
  if (m === 'AH') {
    const ahLine = line ?? 0;
    const side = s === 'away' ? 'away' : 'home';
    return resolveAsianHandicapOutcome(homeScore, awayScore, ahLine, side);
  }
  if (m === 'CS') {
    return `${homeScore}-${awayScore}` === s ? 'win' : 'loss';
  }
  if (m === 'HT_1X2') {
    if (htHomeScore === null || htAwayScore === null) return null;
    const actual = htHomeScore > htAwayScore ? 'home' : htHomeScore === htAwayScore ? 'draw' : 'away';
    return s === actual ? 'win' : 'loss';
  }
  return null;
}

export function settleBetSelections(params?: { commissionPct?: number }): { settled: number; skipped: number } {
  const commissionPct = params?.commissionPct ?? 0;
  if (!Number.isFinite(commissionPct) || commissionPct < 0 || commissionPct >= 50) {
    throw new RangeError('commissionPct must be a finite number in [0, 50).');
  }

  const pending = db
    .prepare(`
      SELECT r.*, m.status AS match_status, m.home_score, m.away_score, m.ht_home_score, m.ht_away_score
      FROM bet_selection_records r
      JOIN historical_matches m ON m.id = r.match_id
      WHERE r.settled_at IS NULL
        AND m.status = 'finished'
        AND m.home_score IS NOT NULL AND m.away_score IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM data_quarantine dq
          WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = m.id
        )
    `)
    .all() as Array<Record<string, unknown>>;

  let settled = 0;
  let skipped = 0;

  const upd = db.prepare(`
    UPDATE bet_selection_records SET
      actual_outcome = ?,
      actual_score = ?,
      profit_units = ?,
      brier_error = ?,
      log_loss_error = ?,
      closing_clv_pct = ?,
      settled_at = ?
    WHERE id = ? AND settled_at IS NULL
  `);

  for (const r of pending) {
    if (String(r.selection_key) === 'NONE' || String(r.selection_key) === 'UNSUPPORTED') {
      skipped++;
      continue;
    }
    const odds = r.odds_decimal !== null ? Number(r.odds_decimal) : null;
    if (!odds || odds <= 1) {
      skipped++;
      continue;
    }
    const hs = Number(r.home_score);
    const as = Number(r.away_score);
    const hths = r.ht_home_score !== null ? Number(r.ht_home_score) : null;
    const htas = r.ht_away_score !== null ? Number(r.ht_away_score) : null;

    const outcome = resolveBetSelectionOutcome({
      marketType: String(r.market_type),
      selectionKey: String(r.selection_key),
      line: r.line !== null ? Number(r.line) : null,
      homeScore: hs,
      awayScore: as,
      htHomeScore: hths,
      htAwayScore: htas,
    });
    if (!outcome) {
      skipped++;
      continue;
    }

    const profitUnits = settleSelectionProfit({ stake: 1, odds, outcome, commissionPct });
    const calP = r.calibrated_model_prob !== null ? Number(r.calibrated_model_prob) : null;
    let brierErr: number | null = null;
    let llErr: number | null = null;
    if (calP !== null && Number.isFinite(calP) && outcome !== 'push' && outcome !== 'void') {
      const y = outcome === 'win' ? 1 : outcome === 'half_win' ? 0.75 : outcome === 'half_loss' ? 0.25 : 0;
      const pC = Math.max(1e-6, Math.min(1 - 1e-6, calP));
      brierErr = round4((pC - y) ** 2);
      llErr = round4(-(y * Math.log(pC) + (1 - y) * Math.log(1 - pC)));
    }

    // Verified closing CLV when non-quarantined closing odds exist for same match+market
    let closingClv: number | null = null;
    if (r.odds_row_id) {
      const oRow = db
        .prepare(`
          SELECT ho.* FROM historical_odds ho
          WHERE ho.id = ?
            AND ho.closing_at IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM data_quarantine dq
              WHERE dq.status = 'quarantined' AND dq.entity_type = 'odds' AND dq.entity_id = ho.id
            )
        `)
        .get(String(r.odds_row_id)) as Record<string, unknown> | undefined;
      if (oRow) {
        const mType = String(oRow.market_type);
        const is3 = mType === '1X2' || mType === 'HT_1X2' || mType === 'DC';
        const cArr = is3
          ? [Number(oRow.closing_home), Number(oRow.closing_draw), Number(oRow.closing_away)]
          : [Number(oRow.closing_home), Number(oRow.closing_away)];
        const cFair = removeMarginMultiplicative(cArr);
        if (cFair) {
          const selIdx =
            r.selection_key === 'home' || r.selection_key === 'over' || r.selection_key === 'yes' || r.selection_key === '1X'
              ? 0
              : r.selection_key === 'draw' || r.selection_key === '12'
              ? 1
              : is3
              ? 2
              : 1;
          closingClv = computeTrueClv({
            openingOdds: odds,
            closingFairProb: cFair.fair[selIdx],
          }).clvPct;
        }
      }
    }

    const scoreStr = String(r.market_type).startsWith('HT_') && hths !== null && htas !== null
      ? `${hths}-${htas} (HT)`
      : `${hs}-${as}`;

    upd.run(
      outcome,
      scoreStr,
      profitUnits,
      brierErr,
      llErr,
      closingClv,
      new Date().toISOString(),
      String(r.id)
    );
    settled++;
  }

  return { settled, skipped };
}

// ---------------- Query, Dashboard & Feedback Performance ----------------
function mapRecordRow(r: Record<string, unknown>): BetSelectionItem {
  return {
    id: String(r.id),
    runId: String(r.run_id),
    matchId: String(r.match_id),
    oddsRowId: r.odds_row_id ? String(r.odds_row_id) : null,
    sportId: String(r.sport_id),
    leagueName: r.league_name ? String(r.league_name) : null,
    homeTeam: String(r.home_team),
    awayTeam: String(r.away_team),
    kickoffAt: String(r.kickoff_at),
    marketType: String(r.market_type),
    selectionKey: String(r.selection_key),
    line: r.line !== null ? Number(r.line) : null,
    bookmakerId: r.bookmaker_id ? String(r.bookmaker_id) : null,
    isCrystalbet: Number(r.is_crystalbet) === 1,
    oddsDecimal: r.odds_decimal !== null ? Number(r.odds_decimal) : null,
    oddsPhase: r.odds_phase ? String(r.odds_phase) : null,
    oddsStatus: String(r.odds_status),
    oddsCapturedAt: r.odds_captured_at ? String(r.odds_captured_at) : null,
    impliedProb: r.implied_prob !== null ? Number(r.implied_prob) : null,
    fairProb: r.fair_prob !== null ? Number(r.fair_prob) : null,
    marketMarginPct: r.market_margin_pct !== null ? Number(r.market_margin_pct) : null,
    rawModelProb: r.raw_model_prob !== null ? Number(r.raw_model_prob) : null,
    calibratedModelProb: r.calibrated_model_prob !== null ? Number(r.calibrated_model_prob) : null,
    calibrationStatus: String(r.calibration_status),
    modelAgreementPct: r.model_agreement_pct !== null ? Number(r.model_agreement_pct) : null,
    uncertaintyWidthPct: r.uncertainty_width_pct !== null ? Number(r.uncertainty_width_pct) : null,
    dataQualityScore: r.data_quality_score !== null ? Number(r.data_quality_score) : null,
    sportSampleSize: Number(r.sport_sample_size),
    minTeamMatches: Number(r.min_team_matches),
    evPct: r.ev_pct !== null ? Number(r.ev_pct) : null,
    uncertaintyAdjustedEvPct: r.uncertainty_adjusted_ev_pct !== null ? Number(r.uncertainty_adjusted_ev_pct) : null,
    clvPct: r.clv_pct !== null ? Number(r.clv_pct) : null,
    marketMovementPct: r.market_movement_pct !== null ? Number(r.market_movement_pct) : null,
    decision: String(r.decision) as SelectionDecision,
    rankingScore: Number(r.ranking_score),
    rankingWeightsSource: String(r.ranking_weights_source),
    recommendedStakePct: Number(r.recommended_stake_pct),
    correlationGroup: String(r.correlation_group),
    risk: JSON.parse(String(r.risk_json || '{}')),
    explanation: JSON.parse(String(r.explanation_json || '{}')),
    reasons: JSON.parse(String(r.reasons_json || '[]')),
    modelVersionTag: r.model_version_tag ? String(r.model_version_tag) : null,
    isHistoricalReplay: Number(r.is_historical_replay) === 1,
    createdAt: String(r.created_at),
    actualOutcome: r.actual_outcome ? (String(r.actual_outcome) as SettlementOutcome) : null,
    actualScore: r.actual_score ? String(r.actual_score) : null,
    profitUnits: r.profit_units !== null ? Number(r.profit_units) : null,
    brierError: r.brier_error !== null ? Number(r.brier_error) : null,
    logLossError: r.log_loss_error !== null ? Number(r.log_loss_error) : null,
    closingClvPct: r.closing_clv_pct !== null ? Number(r.closing_clv_pct) : null,
    settledAt: r.settled_at ? String(r.settled_at) : null,
  };
}

export function listBetSelectionRecords(filters?: {
  runId?: string;
  decision?: string;
  sportId?: string;
  marketType?: string;
  dateIso?: string;
  settledOnly?: boolean;
  limit?: number;
}): BetSelectionItem[] {
  const clauses: string[] = ['1 = 1'];
  const args: Array<string | number> = [];

  if (filters?.runId) {
    clauses.push('run_id = ?');
    args.push(filters.runId);
  }
  if (filters?.decision && filters.decision !== 'ALL') {
    clauses.push('decision = ?');
    args.push(filters.decision);
  }
  if (filters?.sportId && filters.sportId !== 'all') {
    clauses.push('sport_id = ?');
    args.push(normalizeSport(filters.sportId));
  }
  if (filters?.marketType && filters.marketType !== 'all') {
    clauses.push('market_type = ?');
    args.push(filters.marketType.toUpperCase());
  }
  if (filters?.dateIso) {
    clauses.push('substr(kickoff_at, 1, 10) = ?');
    args.push(filters.dateIso.slice(0, 10));
  }
  if (filters?.settledOnly) {
    clauses.push('settled_at IS NOT NULL');
  }

  const limit = Math.max(1, Math.min(500, filters?.limit ?? 200));
  const rows = db
    .prepare(`
      SELECT * FROM bet_selection_records
      WHERE ${clauses.join(' AND ')}
      ORDER BY CASE decision WHEN 'VALUE' THEN 0 WHEN 'WATCHLIST' THEN 1 ELSE 2 END,
               ranking_score DESC, kickoff_at ASC
      LIMIT ?
    `)
    .all(...args, limit) as Array<Record<string, unknown>>;

  return rows.map(mapRecordRow);
}

export function getBetSelectionPerformance(filters?: { sportId?: string; marketType?: string }) {
  const clauses = ['settled_at IS NOT NULL', 'profit_units IS NOT NULL'];
  const args: string[] = [];
  if (filters?.sportId && filters.sportId !== 'all') {
    clauses.push('sport_id = ?');
    args.push(normalizeSport(filters.sportId));
  }
  if (filters?.marketType && filters.marketType !== 'all') {
    clauses.push('market_type = ?');
    args.push(filters.marketType.toUpperCase());
  }

  const rows = db
    .prepare(`SELECT * FROM bet_selection_records WHERE ${clauses.join(' AND ')} ORDER BY settled_at DESC`)
    .all(...args) as Array<Record<string, unknown>>;

  const summarize = (arr: Array<Record<string, unknown>>) => {
    const n = arr.length;
    if (n === 0) {
      return {
        settledCount: 0,
        wins: 0,
        losses: 0,
        pushes: 0,
        hitRatePct: null as number | null,
        roiPct: null as number | null,
        totalProfitUnits: 0,
        brierScore: null as number | null,
        logLoss: null as number | null,
        avgClvPct: null as number | null,
      };
    }
    let wins = 0, losses = 0, pushes = 0, profit = 0;
    const briers: number[] = [];
    const lls: number[] = [];
    const clvs: number[] = [];
    for (const r of arr) {
      const o = String(r.actual_outcome);
      if (o === 'win' || o === 'half_win') wins++;
      else if (o === 'loss' || o === 'half_loss') losses++;
      else pushes++;
      profit += Number(r.profit_units ?? 0);
      if (r.brier_error !== null) briers.push(Number(r.brier_error));
      if (r.log_loss_error !== null) lls.push(Number(r.log_loss_error));
      const c = r.closing_clv_pct !== null ? r.closing_clv_pct : r.clv_pct;
      if (c !== null) clvs.push(Number(c));
    }
    const decided = wins + losses;
    return {
      settledCount: n,
      wins,
      losses,
      pushes,
      hitRatePct: decided > 0 ? round2((wins / decided) * 100) : null,
      roiPct: round2((profit / n) * 100),
      totalProfitUnits: round4(profit),
      brierScore: briers.length ? round4(briers.reduce((a, b) => a + b, 0) / briers.length) : null,
      logLoss: lls.length ? round4(lls.reduce((a, b) => a + b, 0) / lls.length) : null,
      avgClvPct: clvs.length ? round2(clvs.reduce((a, b) => a + b, 0) / clvs.length) : null,
    };
  };

  // Calibration bins from settled records with probabilities
  const bins = Array.from({ length: 10 }, () => ({ predSum: 0, obsSum: 0, count: 0 }));
  for (const r of rows) {
    if (r.calibrated_model_prob === null || r.actual_outcome === 'push' || r.actual_outcome === 'void') continue;
    const p = clamp01(Number(r.calibrated_model_prob));
    const y = r.actual_outcome === 'win' ? 1 : r.actual_outcome === 'half_win' ? 0.75 : r.actual_outcome === 'half_loss' ? 0.25 : 0;
    const idx = Math.min(9, Math.max(0, Math.floor(p * 10)));
    bins[idx].predSum += p;
    bins[idx].obsSum += y;
    bins[idx].count++;
  }
  const calibrationCurve = bins
    .map((b, i) => ({ b, i }))
    .filter(({ b }) => b.count > 0)
    .map(({ b, i }) => ({
      bin: `${i * 10}-${i * 10 + 10}%`,
      predictedPct: round2((b.predSum / b.count) * 100),
      observedPct: round2((b.obsSum / b.count) * 100),
      count: b.count,
    }));

  const groupBy = (keyFn: (r: Record<string, unknown>) => string) => {
    const map = new Map<string, Array<Record<string, unknown>>>();
    for (const r of rows) {
      const k = keyFn(r);
      const list = map.get(k) ?? [];
      list.push(r);
      map.set(k, list);
    }
    return Array.from(map.entries()).map(([key, arr]) => ({ key, ...summarize(arr) }));
  };

  return {
    status: rows.length > 0 ? ('ok' as const) : ('insufficient_data' as const),
    overall: {
      ...summarize(rows),
      ece: rows.length > 0 ? computeExpectedCalibrationError(calibrationCurve) : null,
    },
    byDecision: groupBy((r) => String(r.decision)),
    bySport: groupBy((r) => String(r.sport_id)),
    byMarket: groupBy((r) => String(r.market_type)),
    calibrationCurve,
  };
}

export function getBetSelectionDashboard(filters?: { sportId?: string; marketType?: string }) {
  const lastRun = db
    .prepare('SELECT * FROM bet_selection_runs ORDER BY created_at DESC LIMIT 1')
    .get() as Record<string, unknown> | undefined;

  const todayIso = new Date().toISOString().slice(0, 10);
  const allScanned = lastRun
    ? listBetSelectionRecords({
        runId: String(lastRun.id),
        sportId: filters?.sportId,
        marketType: filters?.marketType,
        limit: 300,
      })
    : [];

  const todayOpportunities = allScanned.filter((r) => r.kickoffAt.slice(0, 10) === todayIso);
  const bestValue = allScanned
    .filter((r) => r.decision === 'VALUE')
    .sort((a, b) => b.rankingScore - a.rankingScore)
    .slice(0, 12);

  const sportFacets = (
    db.prepare('SELECT DISTINCT sport_id FROM bet_selection_records ORDER BY sport_id ASC').all() as Array<{ sport_id: string }>
  ).map((r) => r.sport_id);
  const marketFacets = (
    db.prepare('SELECT DISTINCT market_type FROM bet_selection_records ORDER BY market_type ASC').all() as Array<{ market_type: string }>
  ).map((r) => r.market_type);

  const upcomingCount = (
    db
      .prepare(`
        SELECT COUNT(*) AS n FROM historical_matches
        WHERE source_type != 'demo' AND status = 'prematch'
          AND NOT EXISTS (
            SELECT 1 FROM data_quarantine dq
            WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = historical_matches.id
          )
      `)
      .get() as { n: number }
  ).n;

  const totalExposurePct = round2(
    allScanned.filter((r) => r.decision === 'VALUE').reduce((a, b) => a + b.recommendedStakePct, 0)
  );

  return {
    lastRun: lastRun
      ? {
          id: String(lastRun.id),
          scopeSport: String(lastRun.scope_sport),
          matchesScanned: Number(lastRun.matches_scanned),
          marketsEvaluated: Number(lastRun.markets_evaluated),
          valueCount: Number(lastRun.value_count),
          watchlistCount: Number(lastRun.watchlist_count),
          noBetCount: Number(lastRun.no_bet_count),
          excludedQuarantined: Number(lastRun.excluded_quarantined),
          excludedStaleOrIncomplete: Number(lastRun.excluded_stale_or_incomplete),
          createdAt: String(lastRun.created_at),
        }
      : null,
    upcomingFixturesInDb: upcomingCount,
    counts: {
      totalScanned: allScanned.length,
      todayCount: todayOpportunities.length,
      valueCount: allScanned.filter((r) => r.decision === 'VALUE').length,
      watchlistCount: allScanned.filter((r) => r.decision === 'WATCHLIST').length,
      noBetCount: allScanned.filter((r) => r.decision === 'NO BET').length,
      totalExposureRecommendedPct: totalExposurePct,
    },
    todayOpportunities,
    bestValue,
    allScanned,
    facets: { sports: sportFacets, markets: marketFacets },
    performance: getBetSelectionPerformance(filters),
    riskConfig: getRiskExposureConfig(),
    rankingWeights: listSportRankingWeights(),
  };
}
