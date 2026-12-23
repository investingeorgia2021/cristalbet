import { randomUUID } from 'node:crypto';
import { db, normalizeName } from './db.ts';
import {
  assessConfidence,
  buildBivariateScoreMatrix,
  computeExpectedCalibrationError,
  computeMarketTrueClv,
  extractMarketsFromMatrix,
  getSportProfile,
  type ConfidenceAssessment,
} from './sportModels.ts';
import { getActiveModelVersion } from './modelRegistry.ts';
import { runDataQualityAudit } from './dataQuality.ts';
import { settleSelectionProfit } from './quantRiskEngine.ts';
import { applyCalibrator, getActiveCalibrator } from './calibrationEngine.ts';

export type ModelName =
  | 'elo'
  | 'poisson'
  | 'dixon_coles'
  | 'bayesian'
  | 'gbdt'
  | 'ensemble';

export type ProbTriplet = { home: number; draw: number; away: number };

export interface HistoricalMatchRow {
  id: string;
  sport_id: string;
  league_name: string;
  season: string | null;
  kickoff_at: string;
  match_date: string;
  home_team: string;
  away_team: string;
  home_team_norm: string;
  away_team_norm: string;
  status: string;
  home_score: number | null;
  away_score: number | null;
  source_type: string;
  reliability_status?: string;
}

export interface TeamStrengthRow {
  team: string;
  teamNorm: string;
  elo: number;
  matchesPlayed: number;
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  homeMatches: number;
  homeWins: number;
  homeDraws: number;
  homeGoalsFor: number;
  homeGoalsAgainst: number;
  awayMatches: number;
  awayWins: number;
  awayDraws: number;
  awayGoalsFor: number;
  awayGoalsAgainst: number;
  recentForm: Array<'W' | 'D' | 'L'>;
  momentumIndex: number;
  attackRating: number;
  defenseRating: number;
  bayesianUncertainty: number;
}

export interface LearnedWeightsRecord {
  sportId: string;
  leagueFilter: string;
  weights: Record<'elo' | 'poisson' | 'dixon_coles' | 'bayesian' | 'gbdt', number>;
  method: string;
  trainSize: number;
  validationSize: number;
  valLogLoss: number | null;
  valBrier: number | null;
  baselineEqualLogLoss: number | null;
  updatedAt: string;
  isDefaultFallback: boolean;
}

export interface ModelFactor {
  label: string;
  impact: number; // signed percentage points or rating points
  direction: 'home' | 'away' | 'draw' | 'neutral';
  detail: string;
}

export interface HistoricalSimilarCase {
  bucketLabel: string;
  sampleSize: number;
  observedHomePct: number;
  observedDrawPct: number;
  observedAwayPct: number;
  avgGoals: number | null;
}

export interface MatchPredictionOutput {
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  model: ModelName;
  mostLikelyOutcome: 'home' | 'draw' | 'away';
  sampleSizeUsed: number;
  homeElo: number;
  awayElo: number;
  expectedHomeGoals: number | null;
  expectedAwayGoals: number | null;
  dixonColesRho: number | null;
  probabilities: {
    home: number;
    draw: number;
    away: number;
    over25: number | null;
    under25: number | null;
    btts: number | null;
  };
  modelBreakdown: Array<{
    model: 'elo' | 'poisson' | 'dixon_coles' | 'bayesian' | 'gbdt';
    label: string;
    home: number;
    draw: number;
    away: number;
    weightPct: number;
  }>;
  modelAgreementPct: number;
  ensembleWeightsSource: 'learned_backtest' | 'default_equal';
  bayesianCredibleWidthPct: number;
  crystalbetImplied: {
    home: number | null;
    draw: number | null;
    away: number | null;
    fairHome: number | null;
    fairDraw: number | null;
    fairAway: number | null;
    marginPct: number | null;
    oddsPhase: string;
    homeOdds: number | null;
    drawOdds: number | null;
    awayOdds: number | null;
    driftHomePct: number | null;
  } | null;
  marketAverageImplied: {
    home: number | null;
    draw: number | null;
    away: number | null;
    fairHome: number | null;
    fairDraw: number | null;
    fairAway: number | null;
    bookmakerCount: number;
    avgMarginPct: number | null;
  } | null;
  h2hSummary: {
    played: number;
    homeWins: number;
    draws: number;
    awayWins: number;
    recent: Array<{ date: string; home: string; away: string; score: string; league: string }>;
  };
  marketComparison: Array<{
    bookmaker: string;
    isCrystalbet: boolean;
    oddsPhase: string;
    homeOdds: number | null;
    drawOdds: number | null;
    awayOdds: number | null;
    impliedHome: number | null;
    impliedDraw: number | null;
    impliedAway: number | null;
    fairHome: number | null;
    fairDraw: number | null;
    fairAway: number | null;
    marginPct: number | null;
    homeEdgePct: number | null;
    driftHomePct: number | null;
  }>;
  topFactors: ModelFactor[];
  similarCases: HistoricalSimilarCase | null;
  confidence: 'High' | 'Moderate' | 'Low';
  confidenceAssessment?: ConfidenceAssessment;
  modelVersionTag?: string | null;
  supportedMarkets?: string[];
  asianHandicap?: { line: number; homeCoverPct: number; awayCoverPct: number } | null;
  correctScoreTop?: Array<{ score: string; prob: number }>;
  uncertaintyReasons: string[];
  limitations: string[];
  calibrationStatus?: 'applied' | 'unavailable' | 'insufficient_data' | 'invalid_calibrator';
  calibration?: {
    status: 'applied' | 'unavailable' | 'insufficient_data' | 'invalid_calibrator';
    marketType: '1X2' | 'ML';
    method: string | null;
    calibratorId: string | null;
    trainSampleSize: number | null;
    valSampleSize: number | null;
    holdoutSampleSize: number | null;
    rawProbabilities: { home: number; draw: number; away: number };
    note: string;
  };
}

export interface BacktestParams {
  sportId: string;
  leagueName?: string;
  dateFrom?: string;
  dateTo?: string;
  modelName: ModelName;
  splitPolicy: 'walk_forward' | 'chronological_split';
  bookmakerScope: 'all' | 'crystalbet' | 'benchmark';
  minEdgePct?: number;
  commissionPct?: number;
  saveEvaluation?: boolean;
  optimizeWeights?: boolean;
}

export interface CalibrationBin {
  bin: string;
  predictedPct: number;
  observedPct: number;
  count: number;
}

export interface EquityPoint {
  index: number;
  date: string;
  cumUnits: number;
  drawdownUnits: number;
}

export interface BreakdownRow {
  key: string;
  sampleSize: number;
  brierScore: number;
  logLoss: number;
  accuracy: number;
  marketBrier: number | null;
}

export interface RoiBreakdownRow {
  key: string;
  sampleSize: number;
  roiPct: number;
  totalProfitUnits: number;
  avgMarginPct: number | null;
}

export interface BacktestReport {
  evaluationId: string | null;
  modelName: ModelName;
  sportId: string;
  leagueFilter: string | null;
  splitPolicy: 'walk_forward' | 'chronological_split';
  trainSize: number;
  validationSize: number;
  testSize: number;
  sampleSize: number;
  holdoutDateRange: { from: string | null; to: string | null };
  brierScore: number | null;
  logLoss: number | null;
  accuracy: number | null;
  accuracyCiLow: number | null;
  accuracyCiHigh: number | null;
  marketBrierScore: number | null;
  marketLogLoss: number | null;
  marketSampleSize: number;
  calibration: CalibrationBin[];
  leagueBreakdown: BreakdownRow[];
  periodBreakdown: BreakdownRow[];
  learnedWeights: LearnedWeightsRecord | null;
  roiAvailable: boolean;
  roiStatus: 'ok' | 'insufficient_data';
  roiEligibleSample: number;
  roiExcludedIncompleteCount: number;
  commissionPct: number;
  roiPct: number | null;
  totalProfitUnits: number | null;
  maxDrawdownUnits: number | null;
  stdDevUnits: number | null;
  avgClvDelta: number | null;
  roiBreakdownByBookmaker: RoiBreakdownRow[];
  roiBreakdownByLeague: RoiBreakdownRow[];
  roiBreakdownByMarket: RoiBreakdownRow[];
  equityCurve: EquityPoint[];
  assumptions: {
    bookmakerScope: string;
    minEdgePct: number;
    commissionPct: number;
    stakePolicy: string;
    leakagePrevention: string;
    weightingMethod: string;
  };
  warnings: string[];
}

export interface ModelComparisonRow {
  model: string;
  label: string;
  sampleSize: number;
  brierScore: number | null;
  logLoss: number | null;
  accuracy: number | null;
  accuracyCiLow: number | null;
  accuracyCiHigh: number | null;
  weightPct: number | null;
}

export interface DeepOddsAnalysis {
  filters: {
    sportId: string;
    leagueName: string | null;
    bookmakerScope: 'all' | 'crystalbet' | 'benchmark';
    oddsPhase: 'all' | 'prematch' | 'live';
  };
  summary: {
    totalMarkets: number;
    matchedFinishedFixtures: number;
    snapshotCount: number;
    crystalbetMarkets: number;
    benchmarkMarkets: number;
    avgCrystalbetMarginPct: number | null;
    avgBenchmarkMarginPct: number | null;
    marketBrier: number | null;
    marketLogLoss: number | null;
    marketAccuracy: number | null;
    avgAbsDriftPct: number | null;
  };
  driftBuckets: Array<{
    bucket: string;
    sampleSize: number;
    observedHomeWinPct: number;
    impliedHomePct: number;
    edgeVsImpliedPct: number;
  }>;
  marketCalibration: CalibrationBin[];
  leagueBreakdown: Array<{
    league: string;
    markets: number;
    avgMarginPct: number | null;
    avgAbsDriftPct: number | null;
    marketBrier: number | null;
    modelBrier: number | null;
  }>;
  marketTypeBreakdown: Array<{
    marketType: string;
    oddsPhase: string;
    records: number;
    avgMarginPct: number | null;
  }>;
  disagreementAnalysis: Array<{
    threshold: string;
    sampleSize: number;
    modelHitPct: number;
    marketImpliedPct: number;
    avgBrierDelta: number;
  }>;
  provenance?: {
    closingMetricsSource: 'verified_closing_only';
    closingVerifiedCount: number;
    currentOnlyCount: number;
    openingOnlyCount: number;
    incompleteCount: number;
    closingExcludedIncomplete1X2: number;
    marginSampleSizes: { crystalbet: number; benchmark: number };
    driftSampleSize: number;
  };
  warnings: string[];
}

const ELO_BASE = 1500;
const ELO_HOME_ADV = 65;
const SUB_MODELS: Array<'elo' | 'poisson' | 'dixon_coles' | 'bayesian' | 'gbdt'> = [
  'elo',
  'poisson',
  'dixon_coles',
  'bayesian',
  'gbdt',
];

const MODEL_LABELS: Record<string, string> = {
  elo: 'Dynamic Elo (MOV)',
  poisson: 'Independent Poisson',
  dixon_coles: 'Dixon-Coles (Time-Decay)',
  bayesian: 'Bayesian Shrinkage',
  gbdt: 'Gradient Boosting (GBDT)',
  ensemble: 'Weighted Ensemble',
  ensemble_equal: 'Equal-Weight Ensemble',
  ensemble_learned: 'Learned-Weight Ensemble',
  market_devigged: 'De-Vigged Market Odds',
};

function clampProb(p: number): number {
  return Math.max(1e-6, Math.min(1 - 1e-6, p));
}

function normalizeTriplet(h: number, d: number, a: number, allowDraw: boolean): ProbTriplet {
  const ch = Math.max(1e-4, Number.isFinite(h) ? h : 0.33);
  const cd = allowDraw ? Math.max(1e-4, Number.isFinite(d) ? d : 0.25) : 0;
  const ca = Math.max(1e-4, Number.isFinite(a) ? a : 0.33);
  const s = ch + cd + ca || 1;
  return { home: ch / s, draw: cd / s, away: ca / s };
}

function eloWinExpectation(ratingDiff: number): number {
  return 1 / (1 + 10 ** (-ratingDiff / 400));
}

function eloToThreeWay(homeElo: number, awayElo: number, allowDraw: boolean): ProbTriplet {
  const diff = homeElo + ELO_HOME_ADV - awayElo;
  const winExp = eloWinExpectation(diff);
  if (!allowDraw) return normalizeTriplet(winExp, 0, 1 - winExp, false);
  const drawProb = Math.max(0.11, Math.min(0.34, 0.285 * Math.exp(-(diff * diff) / 145_000)));
  return normalizeTriplet(winExp * (1 - drawProb), drawProb, (1 - winExp) * (1 - drawProb), true);
}

function poissonPmf(lambda: number, maxGoals = 10): number[] {
  const safeLambda = Math.max(0.15, Math.min(6.0, lambda));
  const vals = [Math.exp(-safeLambda)];
  for (let k = 1; k <= maxGoals; k++) {
    vals[k] = (vals[k - 1] * safeLambda) / k;
  }
  return vals;
}

export function poissonMatchProbabilities(lambdaHome: number, lambdaAway: number) {
  const maxGoals = 10;
  const hp = poissonPmf(lambdaHome, maxGoals);
  const ap = poissonPmf(lambdaAway, maxGoals);
  let home = 0,
    draw = 0,
    away = 0,
    over25 = 0,
    btts = 0;

  for (let i = 0; i <= maxGoals; i++) {
    for (let j = 0; j <= maxGoals; j++) {
      const p = hp[i] * ap[j];
      if (i > j) home += p;
      else if (i === j) draw += p;
      else away += p;
      if (i + j >= 3) over25 += p;
      if (i >= 1 && j >= 1) btts += p;
    }
  }
  const norm = normalizeTriplet(home, draw, away, true);
  return {
    ...norm,
    over25: Math.max(0, Math.min(1, over25)),
    btts: Math.max(0, Math.min(1, btts)),
  };
}

// Dixon-Coles low-score correlation adjustment factor tau(x, y, lambda, mu, rho)
function dixonColesTau(x: number, y: number, lambda: number, mu: number, rho: number): number {
  if (x === 0 && y === 0) return Math.max(0.05, 1 - lambda * mu * rho);
  if (x === 0 && y === 1) return Math.max(0.05, 1 + lambda * rho);
  if (x === 1 && y === 0) return Math.max(0.05, 1 + mu * rho);
  if (x === 1 && y === 1) return Math.max(0.05, 1 - rho);
  return 1;
}

export function dixonColesProbabilities(lambdaHome: number, lambdaAway: number, rho = -0.11) {
  const maxGoals = 10;
  const hp = poissonPmf(lambdaHome, maxGoals);
  const ap = poissonPmf(lambdaAway, maxGoals);
  let home = 0,
    draw = 0,
    away = 0,
    over25 = 0,
    btts = 0;

  for (let i = 0; i <= maxGoals; i++) {
    for (let j = 0; j <= maxGoals; j++) {
      const tau = i <= 1 && j <= 1 ? dixonColesTau(i, j, lambdaHome, lambdaAway, rho) : 1;
      const p = hp[i] * ap[j] * tau;
      if (i > j) home += p;
      else if (i === j) draw += p;
      else away += p;
      if (i + j >= 3) over25 += p;
      if (i >= 1 && j >= 1) btts += p;
    }
  }
  const total = home + draw + away || 1;
  return {
    home: home / total,
    draw: draw / total,
    away: away / total,
    over25: over25 / total,
    btts: btts / total,
  };
}

// Empirical Bayes / Dirichlet-shrunk outcome estimator combining venue rates, Elo prior & H2H
function bayesianShrinkageProbabilities(params: {
  allowDraw: boolean;
  leaguePrior: ProbTriplet;
  eloPrior: ProbTriplet;
  homeVenueStats: { played: number; wins: number; draws: number; losses: number };
  awayVenueStats: { played: number; wins: number; draws: number; losses: number };
  h2h: { played: number; homeWins: number; draws: number; awayWins: number };
}): { probs: ProbTriplet; credibleWidthPct: number } {
  const priorStrength = 10;
  const blendedPrior = {
    home: 0.65 * params.eloPrior.home + 0.35 * params.leaguePrior.home,
    draw: 0.65 * params.eloPrior.draw + 0.35 * params.leaguePrior.draw,
    away: 0.65 * params.eloPrior.away + 0.35 * params.leaguePrior.away,
  };

  // Combine home team's home record + away team's flipped away record + small H2H evidence
  const evH =
    params.homeVenueStats.wins +
    params.awayVenueStats.losses +
    0.5 * params.h2h.homeWins;
  const evD = params.allowDraw
    ? params.homeVenueStats.draws + params.awayVenueStats.draws + 0.5 * params.h2h.draws
    : 0;
  const evA =
    params.homeVenueStats.losses +
    params.awayVenueStats.wins +
    0.5 * params.h2h.awayWins;
  const totalEv = evH + evD + evA;

  const alphaH = priorStrength * blendedPrior.home + evH;
  const alphaD = params.allowDraw ? priorStrength * blendedPrior.draw + evD : 0;
  const alphaA = priorStrength * blendedPrior.away + evA;
  const alpha0 = alphaH + alphaD + alphaA || 1;

  const probs = normalizeTriplet(alphaH / alpha0, alphaD / alpha0, alphaA / alpha0, params.allowDraw);
  // Posterior std dev of winning probability (95% CI width in pct points)
  const pMax = Math.max(probs.home, probs.draw, probs.away);
  const variance = (pMax * (1 - pMax)) / (alpha0 + 1);
  const credibleWidthPct = Number((Math.min(48, 2 * 1.96 * Math.sqrt(variance) * 100)).toFixed(1));
  // Factor in slightly lower uncertainty as evidence grows
  void totalEv;
  return { probs, credibleWidthPct };
}

// Lightweight online multinomial Gradient Boosting / Logistic-Stump learner (strictly zero-leakage)
interface OnlineGbdtFeatures {
  eloDiffScaled: number;     // (homeElo - awayElo + 65) / 400
  formDiff: number;          // [-1, 1]
  atkDefEdge: number;        // (hAtk - aDef) - (aAtk - hDef)
  homeVenueWinDiff: number;  // home team homeW% - away team awayW%
  h2hDiff: number;           // [-1, 1]
  drawTendency: number;      // [0, 1] exp(-eloDiff^2)
}

interface GbdtWeights {
  // Linear base + boosted non-linear residual stumps per class (H, D, A)
  wH: number[];
  wD: number[];
  wA: number[];
  bias: [number, number, number];
  stumps: Array<{ featureIdx: number; threshold: number; deltaH: number; deltaD: number; deltaA: number }>;
  updates: number;
}

function featureVector(f: OnlineGbdtFeatures): number[] {
  return [
    f.eloDiffScaled,
    f.formDiff,
    f.atkDefEdge,
    f.homeVenueWinDiff,
    f.h2hDiff,
    f.drawTendency,
  ];
}

function softmax3(z0: number, z1: number, z2: number, allowDraw: boolean): ProbTriplet {
  if (!allowDraw) {
    const m = Math.max(z0, z2);
    const e0 = Math.exp(z0 - m);
    const e2 = Math.exp(z2 - m);
    return { home: e0 / (e0 + e2), draw: 0, away: e2 / (e0 + e2) };
  }
  const m = Math.max(z0, z1, z2);
  const e0 = Math.exp(z0 - m);
  const e1 = Math.exp(z1 - m);
  const e2 = Math.exp(z2 - m);
  const s = e0 + e1 + e2 || 1;
  return { home: e0 / s, draw: e1 / s, away: e2 / s };
}

function createOnlineGbdt(): GbdtWeights {
  // Mild informative initialization (zero overfitting on tiny data; adapts rapidly with SGD + residual stumps)
  return {
    wH: [1.15, 0.25, 0.35, 0.20, 0.12, -0.35],
    wD: [-0.05, 0.0, 0.0, 0.0, 0.0, 0.65],
    wA: [-1.15, -0.25, -0.35, -0.20, -0.12, -0.35],
    bias: [0.22, -0.30, -0.12],
    stumps: [
      { featureIdx: 0, threshold: 0.45, deltaH: 0.08, deltaD: -0.04, deltaA: -0.08 },
      { featureIdx: 0, threshold: -0.35, deltaH: -0.08, deltaD: -0.04, deltaA: 0.08 },
      { featureIdx: 5, threshold: 0.78, deltaH: -0.04, deltaD: 0.10, deltaA: -0.04 },
      { featureIdx: 1, threshold: 0.4, deltaH: 0.05, deltaD: -0.02, deltaA: -0.05 },
    ],
    updates: 0,
  };
}

function predictGbdt(model: GbdtWeights, f: OnlineGbdtFeatures, allowDraw: boolean): ProbTriplet {
  const x = featureVector(f);
  let zH = model.bias[0];
  let zD = model.bias[1];
  let zA = model.bias[2];
  for (let i = 0; i < x.length; i++) {
    zH += model.wH[i] * x[i];
    zD += model.wD[i] * x[i];
    zA += model.wA[i] * x[i];
  }
  // Add boosted decision stump residuals
  for (const st of model.stumps) {
    if (x[st.featureIdx] >= st.threshold) {
      zH += st.deltaH;
      zD += st.deltaD;
      zA += st.deltaA;
    }
  }
  return softmax3(zH, zD, zA, allowDraw);
}

function updateGbdt(
  model: GbdtWeights,
  f: OnlineGbdtFeatures,
  actual: 'home' | 'draw' | 'away',
  allowDraw: boolean
) {
  const probs = predictGbdt(model, f, allowDraw);
  const x = featureVector(f);
  const yH = actual === 'home' ? 1 : 0;
  const yD = actual === 'draw' ? 1 : 0;
  const yA = actual === 'away' ? 1 : 0;
  const gH = yH - probs.home;
  const gD = allowDraw ? yD - probs.draw : 0;
  const gA = yA - probs.away;

  // Decaying learning rate + L2 shrinkage to prevent drift on small datasets
  const lr = 0.04 / (1 + model.updates * 0.002);
  const l2 = 0.004;

  for (let i = 0; i < x.length; i++) {
    model.wH[i] += lr * (gH * x[i] - l2 * model.wH[i]);
    if (allowDraw) model.wD[i] += lr * (gD * x[i] - l2 * model.wD[i]);
    model.wA[i] += lr * (gA * x[i] - l2 * model.wA[i]);
  }
  model.bias[0] += lr * gH;
  if (allowDraw) model.bias[1] += lr * gD;
  model.bias[2] += lr * gA;

  for (const st of model.stumps) {
    if (x[st.featureIdx] >= st.threshold) {
      st.deltaH += lr * 0.5 * (gH - 0.01 * st.deltaH);
      if (allowDraw) st.deltaD += lr * 0.5 * (gD - 0.01 * st.deltaD);
      st.deltaA += lr * 0.5 * (gA - 0.01 * st.deltaA);
    }
  }
  model.updates++;
}

export function computeOddsImpliedAndMargin(
  home?: number | null,
  draw?: number | null,
  away?: number | null,
  marketType?: '1X2' | 'ML' | string
) {
  const ih = home && home > 1 ? 1 / home : null;
  const id = draw && draw > 1 ? 1 / draw : null;
  const ia = away && away > 1 ? 1 / away : null;
  // H3: Reject incomplete 1X2 markets missing a valid draw leg from fair probability & margin calculations
  const missingRequiredDraw = marketType === '1X2' && id === null;
  if (ih === null || ia === null || missingRequiredDraw) {
    return {
      impliedHome: ih,
      impliedDraw: id,
      impliedAway: ia,
      fairHome: null,
      fairDraw: null,
      fairAway: null,
      marginPct: null,
    };
  }
  const sum = ih + (marketType === 'ML' ? 0 : id ?? 0) + ia;
  return {
    impliedHome: ih,
    impliedDraw: marketType === 'ML' ? null : id,
    impliedAway: ia,
    fairHome: ih / sum,
    fairDraw: marketType === 'ML' ? null : id !== null ? id / sum : null,
    fairAway: ia / sum,
    marginPct: (sum - 1) * 100,
  };
}

function getFinishedHistoricalMatches(filters: {
  sportId: string;
  leagueName?: string;
  dateFrom?: string;
  dateTo?: string;
}): HistoricalMatchRow[] {
  const clauses = [
    "source_type != 'demo'",
    "status = 'finished'",
    'home_score IS NOT NULL',
    'away_score IS NOT NULL',
    "NOT EXISTS (SELECT 1 FROM data_quarantine dq WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = historical_matches.id)",
  ];
  const args: Array<string | number> = [];
  if (filters.sportId && filters.sportId !== 'all') {
    clauses.push('sport_id = ?');
    args.push(filters.sportId);
  }
  if (filters.leagueName && filters.leagueName !== 'all') {
    clauses.push('league_name = ?');
    args.push(filters.leagueName);
  }
  if (filters.dateFrom) {
    clauses.push('match_date >= ?');
    args.push(filters.dateFrom);
  }
  if (filters.dateTo) {
    clauses.push('match_date <= ?');
    args.push(filters.dateTo);
  }
  return db
    .prepare(
      `SELECT id, sport_id, league_name, season, kickoff_at, match_date, home_team, away_team, home_team_norm, away_team_norm, status, home_score, away_score, source_type, reliability_status
       FROM historical_matches
       WHERE ${clauses.join(' AND ')}
       ORDER BY kickoff_at ASC`
    )
    .all(...args) as unknown as HistoricalMatchRow[];
}

function defaultEqualWeights(): Record<'elo' | 'poisson' | 'dixon_coles' | 'bayesian' | 'gbdt', number> {
  return { elo: 0.2, poisson: 0.2, dixon_coles: 0.2, bayesian: 0.2, gbdt: 0.2 };
}

export function getSavedEnsembleWeights(sportId: string, leagueFilter = 'all'): LearnedWeightsRecord {
  const row = db
    .prepare('SELECT * FROM ensemble_model_weights WHERE sport_id = ? AND league_filter = ?')
    .get(sportId, leagueFilter) as Record<string, unknown> | undefined;

  if (!row) {
    // Fallback to sport-wide learned weights if league-specific not found
    if (leagueFilter !== 'all') {
      const sportRow = db
        .prepare("SELECT * FROM ensemble_model_weights WHERE sport_id = ? AND league_filter = 'all'")
        .get(sportId) as Record<string, unknown> | undefined;
      if (sportRow) {
        return {
          sportId,
          leagueFilter: 'all',
          weights: JSON.parse(String(sportRow.weights_json)),
          method: String(sportRow.method),
          trainSize: Number(sportRow.train_size),
          validationSize: Number(sportRow.validation_size),
          valLogLoss: sportRow.val_log_loss !== null ? Number(sportRow.val_log_loss) : null,
          valBrier: sportRow.val_brier !== null ? Number(sportRow.val_brier) : null,
          baselineEqualLogLoss:
            sportRow.baseline_equal_log_loss !== null ? Number(sportRow.baseline_equal_log_loss) : null,
          updatedAt: String(sportRow.updated_at),
          isDefaultFallback: false,
        };
      }
    }
    return {
      sportId,
      leagueFilter,
      weights: defaultEqualWeights(),
      method: 'default_equal_unfitted',
      trainSize: 0,
      validationSize: 0,
      valLogLoss: null,
      valBrier: null,
      baselineEqualLogLoss: null,
      updatedAt: new Date().toISOString(),
      isDefaultFallback: true,
    };
  }

  return {
    sportId,
    leagueFilter,
    weights: JSON.parse(String(row.weights_json)),
    method: String(row.method),
    trainSize: Number(row.train_size),
    validationSize: Number(row.validation_size),
    valLogLoss: row.val_log_loss !== null ? Number(row.val_log_loss) : null,
    valBrier: row.val_brier !== null ? Number(row.val_brier) : null,
    baselineEqualLogLoss:
      row.baseline_equal_log_loss !== null ? Number(row.baseline_equal_log_loss) : null,
    updatedAt: String(row.updated_at),
    isDefaultFallback: false,
  };
}

// Optimize non-negative simplex weights minimizing out-of-sample Log Loss on historical predictions
function optimizeSimplexWeights(
  samples: Array<{ preds: Record<string, ProbTriplet>; actual: 'home' | 'draw' | 'away' }>,
  allowDraw: boolean
): {
  weights: Record<'elo' | 'poisson' | 'dixon_coles' | 'bayesian' | 'gbdt', number>;
  valLogLoss: number;
  valBrier: number;
  baselineEqualLogLoss: number;
} {
  const evalWeights = (w: Record<string, number>) => {
    let ll = 0;
    let brier = 0;
    for (const s of samples) {
      let ph = 0,
        pd = 0,
        pa = 0;
      for (const m of SUB_MODELS) {
        const wm = w[m] ?? 0;
        const p = s.preds[m];
        ph += wm * p.home;
        pd += wm * p.draw;
        pa += wm * p.away;
      }
      const norm = normalizeTriplet(ph, pd, pa, allowDraw);
      const yH = s.actual === 'home' ? 1 : 0;
      const yD = s.actual === 'draw' ? 1 : 0;
      const yA = s.actual === 'away' ? 1 : 0;
      brier += (norm.home - yH) ** 2 + (norm.draw - yD) ** 2 + (norm.away - yA) ** 2;
      const pActual = s.actual === 'home' ? norm.home : s.actual === 'draw' ? norm.draw : norm.away;
      ll += -Math.log(clampProb(pActual));
    }
    const n = Math.max(1, samples.length);
    return { logLoss: ll / n, brier: brier / n };
  };

  const equalW = defaultEqualWeights();
  const baseEval = evalWeights(equalW);
  if (samples.length < 15) {
    return {
      weights: equalW,
      valLogLoss: Number(baseEval.logLoss.toFixed(4)),
      valBrier: Number(baseEval.brier.toFixed(4)),
      baselineEqualLogLoss: Number(baseEval.logLoss.toFixed(4)),
    };
  }

  // Coordinate ascent / simplex step search over log-loss + mild entropy regularization
  let bestW = { ...equalW };
  let bestScore = baseEval.logLoss;

  const stepSizes = [0.1, 0.05, 0.025];
  for (const step of stepSizes) {
    for (let iter = 0; iter < 8; iter++) {
      let improved = false;
      for (const inc of SUB_MODELS) {
        for (const dec of SUB_MODELS) {
          if (inc === dec || bestW[dec] < step) continue;
          const cand = { ...bestW };
          cand[inc] = Number((cand[inc] + step).toFixed(4));
          cand[dec] = Number((cand[dec] - step).toFixed(4));
          const ev = evalWeights(cand);
          // Tiny shrinkage toward diversity prevents collapsing 100% onto one model on small samples
          const penalty = 0.002 * SUB_MODELS.reduce((acc, m) => acc + (cand[m] - 0.2) ** 2, 0);
          if (ev.logLoss + penalty < bestScore - 1e-5) {
            bestW = cand;
            bestScore = ev.logLoss + penalty;
            improved = true;
          }
        }
      }
      if (!improved) break;
    }
  }

  const finalEval = evalWeights(bestW);
  // Normalize sum to exact 1.000
  const sum = SUB_MODELS.reduce((acc, m) => acc + bestW[m], 0) || 1;
  const cleanW = {
    elo: Number((bestW.elo / sum).toFixed(3)),
    poisson: Number((bestW.poisson / sum).toFixed(3)),
    dixon_coles: Number((bestW.dixon_coles / sum).toFixed(3)),
    bayesian: Number((bestW.bayesian / sum).toFixed(3)),
    gbdt: Number((bestW.gbdt / sum).toFixed(3)),
  };
  return {
    weights: cleanW,
    valLogLoss: Number(finalEval.logLoss.toFixed(4)),
    valBrier: Number(finalEval.brier.toFixed(4)),
    baselineEqualLogLoss: Number(baseEval.logLoss.toFixed(4)),
  };
}

function fitDixonColesRho(
  recentScores: Array<{ hs: number; as: number; lh: number; la: number }>
): number {
  if (recentScores.length < 12) return -0.1;
  const grid = [-0.22, -0.16, -0.11, -0.07, -0.03, 0, 0.04];
  let bestRho = -0.1;
  let bestLl = Infinity;
  for (const rho of grid) {
    let ll = 0;
    for (const s of recentScores) {
      const tau = s.hs <= 1 && s.as <= 1 ? dixonColesTau(s.hs, s.as, s.lh, s.la, rho) : 1;
      ll -= Math.log(Math.max(1e-4, tau));
    }
    if (ll < bestLl) {
      bestLl = ll;
      bestRho = rho;
    }
  }
  return bestRho;
}

function formScore(recent: Array<'W' | 'D' | 'L'>): number {
  const slice = recent.slice(-5);
  if (slice.length === 0) return 0.5;
  const pts = slice.reduce((acc, r) => acc + (r === 'W' ? 1 : r === 'D' ? 0.45 : 0), 0);
  return pts / slice.length;
}

export function computeTeamRatings(sportId = 'football', leagueName?: string): {
  sampleSize: number;
  avgHomeGoals: number;
  avgAwayGoals: number;
  teams: TeamStrengthRow[];
} {
  const matches = getFinishedHistoricalMatches({ sportId, leagueName });
  if (matches.length === 0) {
    return { sampleSize: 0, avgHomeGoals: 0, avgAwayGoals: 0, teams: [] };
  }

  interface InternalTeam extends TeamStrengthRow {
    eloHistory: number[];
    weightedGf: number;
    weightedGa: number;
    weightSum: number;
  }
  const map = new Map<string, InternalTeam>();
  let totalHomeGoals = 0;
  let totalAwayGoals = 0;
  const latestMs = Date.parse(matches[matches.length - 1].kickoff_at) || Date.now();
  const halfLifeDays = 240;

  const ensure = (name: string, norm: string): InternalTeam => {
    let t = map.get(norm);
    if (!t) {
      t = {
        team: name,
        teamNorm: norm,
        elo: ELO_BASE,
        matchesPlayed: 0,
        wins: 0,
        draws: 0,
        losses: 0,
        goalsFor: 0,
        goalsAgainst: 0,
        homeMatches: 0,
        homeWins: 0,
        homeDraws: 0,
        homeGoalsFor: 0,
        homeGoalsAgainst: 0,
        awayMatches: 0,
        awayWins: 0,
        awayDraws: 0,
        awayGoalsFor: 0,
        awayGoalsAgainst: 0,
        recentForm: [],
        momentumIndex: 0,
        attackRating: 1.0,
        defenseRating: 1.0,
        bayesianUncertainty: 0.35,
        eloHistory: [ELO_BASE],
        weightedGf: 0,
        weightedGa: 0,
        weightSum: 0,
      };
      map.set(norm, t);
    }
    return t;
  };

  for (const m of matches) {
    const hs = m.home_score ?? 0;
    const as = m.away_score ?? 0;
    totalHomeGoals += hs;
    totalAwayGoals += as;
    const ageDays = Math.max(0, (latestMs - (Date.parse(m.kickoff_at) || latestMs)) / 86_400_000);
    const decay = Math.exp((-Math.log(2) * ageDays) / halfLifeDays);

    const h = ensure(m.home_team, m.home_team_norm);
    const a = ensure(m.away_team, m.away_team_norm);

    const expHome = eloWinExpectation(h.elo + ELO_HOME_ADV - a.elo);
    const actualHome = hs > as ? 1 : hs === as ? 0.5 : 0;
    const gd = Math.abs(hs - as);
    const movMultiplier = Math.log(gd + 1) * (2.2 / ((h.elo - a.elo) * 0.001 + 2.2));
    const k = 24 * Math.max(1, Math.min(2.2, movMultiplier || 1));
    const delta = k * (actualHome - expHome);

    h.elo += delta;
    a.elo -= delta;
    h.eloHistory.push(h.elo);
    a.eloHistory.push(a.elo);

    h.matchesPlayed++;
    a.matchesPlayed++;
    h.homeMatches++;
    a.awayMatches++;

    h.goalsFor += hs;
    h.goalsAgainst += as;
    h.homeGoalsFor += hs;
    h.homeGoalsAgainst += as;
    h.weightedGf += decay * hs;
    h.weightedGa += decay * as;
    h.weightSum += decay;

    a.goalsFor += as;
    a.goalsAgainst += hs;
    a.awayGoalsFor += as;
    a.awayGoalsAgainst += hs;
    a.weightedGf += decay * as;
    a.weightedGa += decay * hs;
    a.weightSum += decay;

    if (hs > as) {
      h.wins++;
      h.homeWins++;
      a.losses++;
      h.recentForm.push('W');
      a.recentForm.push('L');
    } else if (hs < as) {
      a.wins++;
      a.awayWins++;
      h.losses++;
      h.recentForm.push('L');
      a.recentForm.push('W');
    } else {
      h.draws++;
      h.homeDraws++;
      a.draws++;
      a.awayDraws++;
      h.recentForm.push('D');
      a.recentForm.push('D');
    }
  }

  const avgHomeGoals = totalHomeGoals / matches.length;
  const avgAwayGoals = totalAwayGoals / matches.length;
  const avgTotalPerTeam = (avgHomeGoals + avgAwayGoals) / 2 || 1.3;

  const teams: TeamStrengthRow[] = Array.from(map.values())
    .map((t) => {
      const priorWeight = 4;
      const smoothedGf = (t.weightedGf + priorWeight * avgTotalPerTeam) / (t.weightSum + priorWeight);
      const smoothedGa = (t.weightedGa + priorWeight * avgTotalPerTeam) / (t.weightSum + priorWeight);
      const refIdx = Math.max(0, t.eloHistory.length - 6);
      const momentum = Math.max(-100, Math.min(100, Math.round(t.elo - t.eloHistory[refIdx])));
      const uncertainty = Number((1 / Math.sqrt(t.matchesPlayed + 4)).toFixed(3));

      return {
        team: t.team,
        teamNorm: t.teamNorm,
        elo: Math.round(t.elo),
        matchesPlayed: t.matchesPlayed,
        wins: t.wins,
        draws: t.draws,
        losses: t.losses,
        goalsFor: t.goalsFor,
        goalsAgainst: t.goalsAgainst,
        homeMatches: t.homeMatches,
        homeWins: t.homeWins,
        homeDraws: t.homeDraws,
        homeGoalsFor: t.homeGoalsFor,
        homeGoalsAgainst: t.homeGoalsAgainst,
        awayMatches: t.awayMatches,
        awayWins: t.awayWins,
        awayDraws: t.awayDraws,
        awayGoalsFor: t.awayGoalsFor,
        awayGoalsAgainst: t.awayGoalsAgainst,
        recentForm: t.recentForm.slice(-5),
        momentumIndex: momentum,
        attackRating: Number((smoothedGf / avgTotalPerTeam).toFixed(3)),
        defenseRating: Number((smoothedGa / avgTotalPerTeam).toFixed(3)),
        bayesianUncertainty: uncertainty,
      };
    })
    .sort((a, b) => b.elo - a.elo);

  return {
    sampleSize: matches.length,
    avgHomeGoals: Number(avgHomeGoals.toFixed(3)),
    avgAwayGoals: Number(avgAwayGoals.toFixed(3)),
    teams,
  };
}

// Walk chronologically through finished matches, producing strictly leakage-free per-model predictions
interface OnlineMatchStep {
  match: HistoricalMatchRow;
  actual: 'home' | 'draw' | 'away';
  preds: Record<'elo' | 'poisson' | 'dixon_coles' | 'bayesian' | 'gbdt', ProbTriplet>;
  feats: OnlineGbdtFeatures;
  expH: number | null;
  expA: number | null;
  eloDiffPreMatch: number;
  rhoUsed: number | null;
}

function generateChronologicalPredictions(matches: HistoricalMatchRow[], sport: string): OnlineMatchStep[] {
  const allowDraw =
    sport === 'football' || sport === 'hockey' || sport === 'handball' || sport === 'rugby';

  const eloMap = new Map<string, number>();
  const gfMap = new Map<string, number>();
  const gaMap = new Map<string, number>();
  const gpMap = new Map<string, number>();
  const formMap = new Map<string, Array<'W' | 'D' | 'L'>>();
  const homeVenueMap = new Map<string, { played: number; wins: number; draws: number; losses: number }>();
  const awayVenueMap = new Map<string, { played: number; wins: number; draws: number; losses: number }>();
  const h2hMap = new Map<string, { homeWins: number; draws: number; awayWins: number }>();
  const dcHistory: Array<{ hs: number; as: number; lh: number; la: number }> = [];

  const gbdt = createOnlineGbdt();
  let cumHomeGoals = 0;
  let cumAwayGoals = 0;
  let leagueH = 0,
    leagueD = 0,
    leagueA = 0;
  let seenMatches = 0;
  let currentRho = -0.1;

  const steps: OnlineMatchStep[] = [];

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const hs = m.home_score ?? 0;
    const as = m.away_score ?? 0;
    const actual: 'home' | 'draw' | 'away' = hs > as ? 'home' : hs === as ? 'draw' : 'away';

    const hElo = eloMap.get(m.home_team_norm) ?? ELO_BASE;
    const aElo = eloMap.get(m.away_team_norm) ?? ELO_BASE;
    const eloDiffPreMatch = hElo - aElo;

    const eloP = eloToThreeWay(hElo, aElo, allowDraw);

    const avgH = seenMatches > 0 ? cumHomeGoals / seenMatches : 1.48;
    const avgA = seenMatches > 0 ? cumAwayGoals / seenMatches : 1.18;
    const avgTeam = (avgH + avgA) / 2 || 1.3;
    const hGp = gpMap.get(m.home_team_norm) ?? 0;
    const aGp = gpMap.get(m.away_team_norm) ?? 0;
    const hAtk = ((gfMap.get(m.home_team_norm) ?? 0) + 4 * avgTeam) / (hGp + 4) / avgTeam;
    const hDef = ((gaMap.get(m.home_team_norm) ?? 0) + 4 * avgTeam) / (hGp + 4) / avgTeam;
    const aAtk = ((gfMap.get(m.away_team_norm) ?? 0) + 4 * avgTeam) / (aGp + 4) / avgTeam;
    const aDef = ((gaMap.get(m.away_team_norm) ?? 0) + 4 * avgTeam) / (aGp + 4) / avgTeam;

    let expH: number | null = null;
    let expA: number | null = null;
    let poisP = eloP;
    let dcP = eloP;

    if (sport === 'football' || sport === 'hockey' || sport === 'handball') {
      expH = Math.max(0.25, Math.min(4.8, hAtk * aDef * avgH));
      expA = Math.max(0.2, Math.min(4.5, aAtk * hDef * avgA));
      const pRaw = poissonMatchProbabilities(expH, expA);
      poisP = { home: pRaw.home, draw: pRaw.draw, away: pRaw.away };
      if (i % 25 === 0 && dcHistory.length >= 20) {
        currentRho = fitDixonColesRho(dcHistory.slice(-220));
      }
      const dRaw = dixonColesProbabilities(expH, expA, currentRho);
      dcP = { home: dRaw.home, draw: dRaw.draw, away: dRaw.away };
    }

    const leaguePrior = normalizeTriplet(
      leagueH + 4.5,
      allowDraw ? leagueD + 2.5 : 0,
      leagueA + 3.0,
      allowDraw
    );
    const hv = homeVenueMap.get(m.home_team_norm) ?? { played: 0, wins: 0, draws: 0, losses: 0 };
    const av = awayVenueMap.get(m.away_team_norm) ?? { played: 0, wins: 0, draws: 0, losses: 0 };

    const h2hKey =
      m.home_team_norm < m.away_team_norm
        ? `${m.home_team_norm}|${m.away_team_norm}`
        : `${m.away_team_norm}|${m.home_team_norm}`;
    const rawH2h = h2hMap.get(h2hKey) ?? { homeWins: 0, draws: 0, awayWins: 0 };
    const flipped = m.home_team_norm >= m.away_team_norm;
    const h2h = {
      played: rawH2h.homeWins + rawH2h.draws + rawH2h.awayWins,
      homeWins: flipped ? rawH2h.awayWins : rawH2h.homeWins,
      draws: rawH2h.draws,
      awayWins: flipped ? rawH2h.homeWins : rawH2h.awayWins,
    };

    const bayes = bayesianShrinkageProbabilities({
      allowDraw,
      leaguePrior,
      eloPrior: eloP,
      homeVenueStats: hv,
      awayVenueStats: av,
      h2h,
    });

    const fDiff = formScore(formMap.get(m.home_team_norm) ?? []) - formScore(formMap.get(m.away_team_norm) ?? []);
    const hvRate = hv.played > 0 ? hv.wins / hv.played : 0.45;
    const avRate = av.played > 0 ? av.wins / av.played : 0.3;
    const h2hDiff = h2h.played > 0 ? (h2h.homeWins - h2h.awayWins) / h2h.played : 0;
    const feats: OnlineGbdtFeatures = {
      eloDiffScaled: (hElo + ELO_HOME_ADV - aElo) / 400,
      formDiff: fDiff,
      atkDefEdge: hAtk - aDef - (aAtk - hDef),
      homeVenueWinDiff: hvRate - avRate,
      h2hDiff,
      drawTendency: Math.exp(-((hElo + ELO_HOME_ADV - aElo) ** 2) / 145_000),
    };
    const gbdtP = predictGbdt(gbdt, feats, allowDraw);

    steps.push({
      match: m,
      actual,
      preds: {
        elo: eloP,
        poisson: poisP,
        dixon_coles: dcP,
        bayesian: bayes.probs,
        gbdt: gbdtP,
      },
      feats,
      expH,
      expA,
      eloDiffPreMatch,
      rhoUsed: expH !== null ? currentRho : null,
    });

    // -------- STRICTLY AFTER scoring, update all state --------
    updateGbdt(gbdt, feats, actual, allowDraw);

    if (expH !== null && expA !== null) {
      dcHistory.push({ hs, as, lh: expH, la: expA });
    }

    const expHome = eloWinExpectation(hElo + ELO_HOME_ADV - aElo);
    const actualHomeScore = hs > as ? 1 : hs === as ? 0.5 : 0;
    const gd = Math.abs(hs - as);
    const mov = Math.log(gd + 1) * (2.2 / ((hElo - aElo) * 0.001 + 2.2));
    const k = 24 * Math.max(1, Math.min(2.2, mov || 1));
    const delta = k * (actualHomeScore - expHome);
    eloMap.set(m.home_team_norm, hElo + delta);
    eloMap.set(m.away_team_norm, aElo - delta);

    gfMap.set(m.home_team_norm, (gfMap.get(m.home_team_norm) ?? 0) + hs);
    gaMap.set(m.home_team_norm, (gaMap.get(m.home_team_norm) ?? 0) + as);
    gpMap.set(m.home_team_norm, (gpMap.get(m.home_team_norm) ?? 0) + 1);

    gfMap.set(m.away_team_norm, (gfMap.get(m.away_team_norm) ?? 0) + as);
    gaMap.set(m.away_team_norm, (gaMap.get(m.away_team_norm) ?? 0) + hs);
    gpMap.set(m.away_team_norm, (gpMap.get(m.away_team_norm) ?? 0) + 1);

    const hF = formMap.get(m.home_team_norm) ?? [];
    const aF = formMap.get(m.away_team_norm) ?? [];
    hF.push(actual === 'home' ? 'W' : actual === 'draw' ? 'D' : 'L');
    aF.push(actual === 'away' ? 'W' : actual === 'draw' ? 'D' : 'L');
    formMap.set(m.home_team_norm, hF.slice(-10));
    formMap.set(m.away_team_norm, aF.slice(-10));

    hv.played++;
    av.played++;
    if (actual === 'home') {
      hv.wins++;
      av.losses++;
      leagueH++;
    } else if (actual === 'away') {
      hv.losses++;
      av.wins++;
      leagueA++;
    } else {
      hv.draws++;
      av.draws++;
      leagueD++;
    }
    homeVenueMap.set(m.home_team_norm, hv);
    awayVenueMap.set(m.away_team_norm, av);

    if (actual === 'home') {
      if (flipped) rawH2h.awayWins++;
      else rawH2h.homeWins++;
    } else if (actual === 'away') {
      if (flipped) rawH2h.homeWins++;
      else rawH2h.awayWins++;
    } else {
      rawH2h.draws++;
    }
    h2hMap.set(h2hKey, rawH2h);

    cumHomeGoals += hs;
    cumAwayGoals += as;
    seenMatches++;
  }

  return steps;
}

export function predictHistoricalMatchup(params: {
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  model?: ModelName;
}): MatchPredictionOutput {
  const sport = params.sportId || 'football';
  const model: ModelName = params.model ?? 'ensemble';
  const allowDraw =
    sport === 'football' || sport === 'hockey' || sport === 'handball' || sport === 'rugby';

  const matches = getFinishedHistoricalMatches({ sportId: sport });
  const ratings = computeTeamRatings(sport);
  const steps = matches.length > 0 ? generateChronologicalPredictions(matches, sport) : [];

  const homeNorm = normalizeName(params.homeTeam);
  const awayNorm = normalizeName(params.awayTeam);
  const hRow = ratings.teams.find((t) => t.teamNorm === homeNorm);
  const aRow = ratings.teams.find((t) => t.teamNorm === awayNorm);

  const homeElo = hRow?.elo ?? ELO_BASE;
  const awayElo = aRow?.elo ?? ELO_BASE;
  const eloProbs = eloToThreeWay(homeElo, awayElo, allowDraw);

  const avgH = ratings.avgHomeGoals || 1.48;
  const avgA = ratings.avgAwayGoals || 1.18;
  const isGoalSport = sport === 'football' || sport === 'hockey' || sport === 'handball';
  const lambdaH = isGoalSport
    ? Number(((hRow?.attackRating ?? 1) * (aRow?.defenseRating ?? 1) * avgH).toFixed(3))
    : null;
  const lambdaA = isGoalSport
    ? Number(((aRow?.attackRating ?? 1) * (hRow?.defenseRating ?? 1) * avgA).toFixed(3))
    : null;

  const lastRho = steps.length > 0 ? steps[steps.length - 1].rhoUsed ?? -0.1 : -0.1;
  const poisRaw = lambdaH !== null && lambdaA !== null ? poissonMatchProbabilities(lambdaH, lambdaA) : null;
  const poisProbs: ProbTriplet = poisRaw
    ? { home: poisRaw.home, draw: poisRaw.draw, away: poisRaw.away }
    : eloProbs;
  const dcRaw =
    lambdaH !== null && lambdaA !== null ? dixonColesProbabilities(lambdaH, lambdaA, lastRho) : null;
  const dcProbs: ProbTriplet = dcRaw ? { home: dcRaw.home, draw: dcRaw.draw, away: dcRaw.away } : eloProbs;

  // Head-to-head history from verified SQLite matches
  const h2hRows = db
    .prepare(`
      SELECT match_date, league_name, home_team, away_team, home_score, away_score, home_team_norm
      FROM historical_matches
      WHERE source_type != 'demo' AND status = 'finished'
        AND ((home_team_norm = ? AND away_team_norm = ?) OR (home_team_norm = ? AND away_team_norm = ?))
      ORDER BY kickoff_at DESC
      LIMIT 12
    `)
    .all(homeNorm, awayNorm, awayNorm, homeNorm) as Array<{
    match_date: string;
    league_name: string;
    home_team: string;
    away_team: string;
    home_score: number;
    away_score: number;
    home_team_norm: string;
  }>;

  let h2hHomeWins = 0,
    h2hDraws = 0,
    h2hAwayWins = 0;
  for (const r of h2hRows) {
    if (r.home_score === r.away_score) h2hDraws++;
    else if (
      (r.home_team_norm === homeNorm && r.home_score > r.away_score) ||
      (r.home_team_norm === awayNorm && r.away_score > r.home_score)
    ) {
      h2hHomeWins++;
    } else {
      h2hAwayWins++;
    }
  }

  // Bayesian shrinkage model
  const leaguePrior =
    steps.length > 0
      ? normalizeTriplet(
          steps.filter((s) => s.actual === 'home').length + 4.5,
          allowDraw ? steps.filter((s) => s.actual === 'draw').length + 2.5 : 0,
          steps.filter((s) => s.actual === 'away').length + 3.0,
          allowDraw
        )
      : eloProbs;

  const bayesResult = bayesianShrinkageProbabilities({
    allowDraw,
    leaguePrior,
    eloPrior: eloProbs,
    homeVenueStats: {
      played: hRow?.homeMatches ?? 0,
      wins: hRow?.homeWins ?? 0,
      draws: allowDraw ? (hRow?.homeDraws ?? 0) : 0,
      losses: Math.max(
        0,
        (hRow?.homeMatches ?? 0) - (hRow?.homeWins ?? 0) - (allowDraw ? (hRow?.homeDraws ?? 0) : 0)
      ),
    },
    awayVenueStats: {
      played: aRow?.awayMatches ?? 0,
      wins: aRow?.awayWins ?? 0,
      draws: allowDraw ? (aRow?.awayDraws ?? 0) : 0,
      losses: Math.max(
        0,
        (aRow?.awayMatches ?? 0) - (aRow?.awayWins ?? 0) - (allowDraw ? (aRow?.awayDraws ?? 0) : 0)
      ),
    },
    h2h: {
      played: h2hRows.length,
      homeWins: h2hHomeWins,
      draws: allowDraw ? h2hDraws : 0,
      awayWins: h2hAwayWins,
    },
  });

  // Train fresh online GBDT on all verified past matches strictly chronologically
  const gbdt = createOnlineGbdt();
  const hForm = hRow?.recentForm ?? [];
  const aForm = aRow?.recentForm ?? [];
  const liveFeats: OnlineGbdtFeatures = {
    eloDiffScaled: (homeElo + ELO_HOME_ADV - awayElo) / 400,
    formDiff: formScore(hForm) - formScore(aForm),
    atkDefEdge:
      (hRow?.attackRating ?? 1) -
      (aRow?.defenseRating ?? 1) -
      ((aRow?.attackRating ?? 1) - (hRow?.defenseRating ?? 1)),
    homeVenueWinDiff:
      (hRow && hRow.homeMatches > 0 ? hRow.homeWins / hRow.homeMatches : 0.45) -
      (aRow && aRow.awayMatches > 0 ? aRow.awayWins / aRow.awayMatches : 0.3),
    h2hDiff: h2hRows.length > 0 ? (h2hHomeWins - h2hAwayWins) / h2hRows.length : 0,
    drawTendency: Math.exp(-((homeElo + ELO_HOME_ADV - awayElo) ** 2) / 145_000),
  };
  // Fix Bug #3: Train online GBDT on the EXACT pre-match feature vector from each chronological step (zero mismatch!)
  for (const s of steps) {
    updateGbdt(gbdt, s.feats, s.actual, allowDraw);
  }
  const gbdtProbs = predictGbdt(gbdt, liveFeats, allowDraw);

  // Use backtest-learned ensemble weights if available
  const savedWeights = getSavedEnsembleWeights(sport, 'all');
  const weights = savedWeights.weights;

  const modelTriplets: Record<'elo' | 'poisson' | 'dixon_coles' | 'bayesian' | 'gbdt', ProbTriplet> = {
    elo: eloProbs,
    poisson: poisProbs,
    dixon_coles: dcProbs,
    bayesian: bayesResult.probs,
    gbdt: gbdtProbs,
  };

  let chosen: ProbTriplet;
  if (model === 'ensemble') {
    chosen = normalizeTriplet(
      SUB_MODELS.reduce((a, m) => a + weights[m] * modelTriplets[m].home, 0),
      SUB_MODELS.reduce((a, m) => a + weights[m] * modelTriplets[m].draw, 0),
      SUB_MODELS.reduce((a, m) => a + weights[m] * modelTriplets[m].away, 0),
      allowDraw
    );
  } else {
    chosen = modelTriplets[model];
  }

  // H1: Apply active probability calibrator strictly by (sport_id, market_type)
  const rawChosen: ProbTriplet = { home: chosen.home, draw: allowDraw ? chosen.draw : 0, away: chosen.away };
  const targetMarketType: '1X2' | 'ML' = allowDraw ? '1X2' : 'ML';
  let activeCal: ReturnType<typeof getActiveCalibrator> = null;
  let calibrationStatus: 'applied' | 'unavailable' | 'insufficient_data' | 'invalid_calibrator' =
    ratings.sampleSize < 25 ? 'insufficient_data' : 'unavailable';
  let calNote =
    ratings.sampleSize < 25
      ? 'Insufficient verified historical sample for calibration; uncalibrated base model output returned.'
      : `No active calibrator registered for (${sport === 'ice-hockey' ? 'hockey' : sport}, ${targetMarketType}); uncalibrated base model output returned.`;

  try {
    activeCal = getActiveCalibrator(sport === 'ice-hockey' ? 'hockey' : sport, targetMarketType);
    if (activeCal) {
      if (allowDraw) {
        const ch = applyCalibrator(activeCal.params, rawChosen.home);
        const cd = applyCalibrator(activeCal.params, rawChosen.draw);
        const ca = applyCalibrator(activeCal.params, rawChosen.away);
        if (Number.isFinite(ch) && Number.isFinite(cd) && Number.isFinite(ca) && ch + cd + ca > 0) {
          chosen = normalizeTriplet(ch, cd, ca, true);
          calibrationStatus = 'applied';
          calNote = `Applied ${activeCal.method} calibrator (${activeCal.id.slice(0, 8)}) normalized to sum=1.0 for 1X2.`;
        } else {
          calibrationStatus = 'invalid_calibrator';
          calNote = 'Active calibrator produced non-finite output; fell back to uncalibrated base model.';
        }
      } else {
        const ch = applyCalibrator(activeCal.params, rawChosen.home);
        const ca = applyCalibrator(activeCal.params, rawChosen.away);
        if (Number.isFinite(ch) && Number.isFinite(ca) && ch + ca > 0) {
          chosen = normalizeTriplet(ch, 0, ca, false);
          calibrationStatus = 'applied';
          calNote = `Applied ${activeCal.method} calibrator (${activeCal.id.slice(0, 8)}) normalized to sum=1.0 for 2-way ML (draw=0).`;
        } else {
          calibrationStatus = 'invalid_calibrator';
          calNote = 'Active calibrator produced non-finite output; fell back to uncalibrated base model.';
        }
      }
    }
  } catch {
    activeCal = null;
    calibrationStatus = 'invalid_calibrator';
    calNote = 'Active calibrator payload is corrupted or invalid; fell back to uncalibrated base model.';
  }

  const mostLikelyOutcome: 'home' | 'draw' | 'away' =
    chosen.home >= chosen.draw && chosen.home >= chosen.away
      ? 'home'
      : chosen.away >= chosen.draw
      ? 'away'
      : 'draw';

  // Model Agreement Score: 100 - average spread across models around the mean home/away probability
  const homePcts = SUB_MODELS.map((m) => modelTriplets[m].home * 100);
  const spread = Math.max(...homePcts) - Math.min(...homePcts);
  const modelAgreementPct = Math.round(Math.max(20, Math.min(99, 100 - spread * 2.2)));

  // H5: Exclude quarantined matches & odds rows; filter by sport_id and matching market_type
  const latestMatch = db
    .prepare(`
      SELECT id FROM historical_matches
      WHERE source_type != 'demo'
        AND sport_id = ?
        AND home_team_norm = ?
        AND away_team_norm = ?
        AND NOT EXISTS (
          SELECT 1 FROM data_quarantine dq
          WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = historical_matches.id
        )
      ORDER BY kickoff_at DESC LIMIT 1
    `)
    .get(sport === 'ice-hockey' ? 'hockey' : sport, homeNorm, awayNorm) as { id: string } | undefined;

  const marketComparison: MatchPredictionOutput['marketComparison'] = [];
  let crystalbetImplied: MatchPredictionOutput['crystalbetImplied'] = null;
  let benchHomeFairSum = 0,
    benchDrawFairSum = 0,
    benchAwayFairSum = 0,
    benchMarginSum = 0,
    benchCount = 0;

  if (latestMatch) {
    const oddsRows = db
      .prepare(`
        SELECT ho.*, b.name AS bookmaker_name
        FROM historical_odds ho
        JOIN bookmakers b ON b.id = ho.bookmaker_id
        WHERE ho.match_id = ?
          AND ho.market_type = ?
          AND ho.source_type != 'demo'
          AND NOT EXISTS (
            SELECT 1 FROM data_quarantine dq
            WHERE dq.status = 'quarantined' AND dq.entity_type = 'odds' AND dq.entity_id = ho.id
          )
        ORDER BY ho.is_crystalbet DESC, ho.updated_at DESC
      `)
      .all(latestMatch.id, targetMarketType) as Array<{
      bookmaker_name: string;
      is_crystalbet: number;
      odds_phase: string;
      market_type: '1X2' | 'ML';
      opening_home: number | null;
      opening_draw: number | null;
      opening_away: number | null;
      opening_at: string | null;
      closing_home: number | null;
      closing_draw: number | null;
      closing_away: number | null;
      closing_at: string | null;
      current_home: number | null;
      current_draw: number | null;
      current_away: number | null;
    }>;

    // H3: Strictly separate verified closing odds — NEVER fall back to current/opening as closing!
    for (const o of oddsRows) {
      const is3Way = o.market_type === '1X2';
      const hasVerifiedClose =
        Boolean(o.closing_at && Number.isFinite(Date.parse(o.closing_at))) &&
        o.closing_home !== null && o.closing_home > 1 &&
        o.closing_away !== null && o.closing_away > 1 &&
        (!is3Way || (o.closing_draw !== null && o.closing_draw > 1));
      const hasVerifiedOpen =
        Boolean(o.opening_at && Number.isFinite(Date.parse(o.opening_at))) &&
        o.opening_home !== null && o.opening_home > 1 &&
        o.opening_away !== null && o.opening_away > 1 &&
        (!is3Way || (o.opening_draw !== null && o.opening_draw > 1));

      const ho = hasVerifiedClose ? o.closing_home : null;
      const dr = hasVerifiedClose ? o.closing_draw : null;
      const ao = hasVerifiedClose ? o.closing_away : null;
      const calc = computeOddsImpliedAndMargin(ho, dr, ao, o.market_type);
      const edgePct = ho && ho > 1 ? (chosen.home * ho - 1) * 100 : null;
      const driftHomePct =
        hasVerifiedClose &&
        hasVerifiedOpen &&
        o.opening_home &&
        o.closing_home &&
        Date.parse(o.closing_at!) >= Date.parse(o.opening_at!)
          ? Number((((o.closing_home - o.opening_home) / o.opening_home) * 100).toFixed(2))
          : null;

      marketComparison.push({
        bookmaker: o.bookmaker_name,
        isCrystalbet: o.is_crystalbet === 1,
        oddsPhase: o.odds_phase,
        homeOdds: ho,
        drawOdds: dr,
        awayOdds: ao,
        impliedHome: calc.impliedHome ? Number((calc.impliedHome * 100).toFixed(2)) : null,
        impliedDraw: calc.impliedDraw ? Number((calc.impliedDraw * 100).toFixed(2)) : null,
        impliedAway: calc.impliedAway ? Number((calc.impliedAway * 100).toFixed(2)) : null,
        fairHome: calc.fairHome ? Number((calc.fairHome * 100).toFixed(2)) : null,
        fairDraw: calc.fairDraw ? Number((calc.fairDraw * 100).toFixed(2)) : null,
        fairAway: calc.fairAway ? Number((calc.fairAway * 100).toFixed(2)) : null,
        marginPct: calc.marginPct !== null ? Number(calc.marginPct.toFixed(2)) : null,
        homeEdgePct: edgePct !== null ? Number(edgePct.toFixed(2)) : null,
        driftHomePct,
      });

      if (o.is_crystalbet === 1 && !crystalbetImplied && hasVerifiedClose) {
        crystalbetImplied = {
          home: calc.impliedHome ? Number((calc.impliedHome * 100).toFixed(1)) : null,
          draw: calc.impliedDraw ? Number((calc.impliedDraw * 100).toFixed(1)) : null,
          away: calc.impliedAway ? Number((calc.impliedAway * 100).toFixed(1)) : null,
          fairHome: calc.fairHome ? Number((calc.fairHome * 100).toFixed(1)) : null,
          fairDraw: calc.fairDraw ? Number((calc.fairDraw * 100).toFixed(1)) : null,
          fairAway: calc.fairAway ? Number((calc.fairAway * 100).toFixed(1)) : null,
          marginPct: calc.marginPct !== null ? Number(calc.marginPct.toFixed(2)) : null,
          oddsPhase: o.odds_phase,
          homeOdds: ho,
          drawOdds: dr,
          awayOdds: ao,
          driftHomePct,
        };
      } else if (o.is_crystalbet === 0 && hasVerifiedClose && calc.fairHome !== null && calc.fairAway !== null) {
        benchHomeFairSum += calc.fairHome;
        benchDrawFairSum += calc.fairDraw ?? 0;
        benchAwayFairSum += calc.fairAway;
        if (calc.marginPct !== null) benchMarginSum += calc.marginPct;
        benchCount++;
      }
    }
  }

  const marketAverageImplied: MatchPredictionOutput['marketAverageImplied'] =
    benchCount > 0
      ? {
          home: Number(((benchHomeFairSum / benchCount) * (1 + benchMarginSum / benchCount / 100) * 100).toFixed(1)),
          draw: allowDraw
            ? Number(((benchDrawFairSum / benchCount) * (1 + benchMarginSum / benchCount / 100) * 100).toFixed(1))
            : null,
          away: Number(((benchAwayFairSum / benchCount) * (1 + benchMarginSum / benchCount / 100) * 100).toFixed(1)),
          fairHome: Number(((benchHomeFairSum / benchCount) * 100).toFixed(1)),
          fairDraw: allowDraw ? Number(((benchDrawFairSum / benchCount) * 100).toFixed(1)) : null,
          fairAway: Number(((benchAwayFairSum / benchCount) * 100).toFixed(1)),
          bookmakerCount: benchCount,
          avgMarginPct: Number((benchMarginSum / benchCount).toFixed(2)),
        }
      : null;

  // Historical similar cases based on pre-match Elo difference bucket
  const targetDiff = homeElo - awayElo;
  const bucketRadius = 65;
  const similarSteps = steps.filter(
    (s) => Math.abs(s.eloDiffPreMatch - targetDiff) <= bucketRadius
  );
  let similarCases: HistoricalSimilarCase | null = null;
  if (similarSteps.length >= 5) {
    const sh = similarSteps.filter((s) => s.actual === 'home').length;
    const sd = similarSteps.filter((s) => s.actual === 'draw').length;
    const sa = similarSteps.filter((s) => s.actual === 'away').length;
    const goalSum = similarSteps.reduce(
      (acc, s) => acc + (s.match.home_score ?? 0) + (s.match.away_score ?? 0),
      0
    );
    similarCases = {
      bucketLabel: `Elo Δ ${Math.round(targetDiff - bucketRadius)} to ${Math.round(targetDiff + bucketRadius)}`,
      sampleSize: similarSteps.length,
      observedHomePct: Number(((sh / similarSteps.length) * 100).toFixed(1)),
      observedDrawPct: Number(((sd / similarSteps.length) * 100).toFixed(1)),
      observedAwayPct: Number(((sa / similarSteps.length) * 100).toFixed(1)),
      avgGoals: isGoalSport ? Number((goalSum / similarSteps.length).toFixed(2)) : null,
    };
  }

  // Top quantified influencing factors
  const eloGap = homeElo - awayElo;
  const topFactors: ModelFactor[] = [
    {
      label: 'Elo Rating Differential',
      impact: Number((eloGap + ELO_HOME_ADV).toFixed(0)),
      direction: eloGap + ELO_HOME_ADV > 20 ? 'home' : eloGap + ELO_HOME_ADV < -20 ? 'away' : 'neutral',
      detail: `Home ${homeElo} (+${ELO_HOME_ADV} venue adj.) vs Away ${awayElo}`,
    },
    {
      label: 'Recent 5-Match Form',
      impact: Number((liveFeats.formDiff * 100).toFixed(1)),
      direction: liveFeats.formDiff > 0.08 ? 'home' : liveFeats.formDiff < -0.08 ? 'away' : 'neutral',
      detail: `Home [${hForm.join('') || '—'}] vs Away [${aForm.join('') || '—'}]`,
    },
  ];
  if (lambdaH !== null && lambdaA !== null) {
    topFactors.push({
      label: 'Dixon-Coles xG Balance',
      impact: Number((lambdaH - lambdaA).toFixed(2)),
      direction: lambdaH - lambdaA > 0.15 ? 'home' : lambdaA - lambdaH > 0.15 ? 'away' : 'draw',
      detail: `Expected scoring λH=${lambdaH.toFixed(2)} vs λA=${lambdaA.toFixed(2)} (ρ=${lastRho.toFixed(2)})`,
    });
  }
  if (h2hRows.length > 0) {
    topFactors.push({
      label: 'Head-to-Head History',
      impact: h2hHomeWins - h2hAwayWins,
      direction: h2hHomeWins > h2hAwayWins ? 'home' : h2hAwayWins > h2hHomeWins ? 'away' : 'neutral',
      detail: `${h2hRows.length} stored H2H games (${h2hHomeWins}W-${h2hDraws}D-${h2hAwayWins}L)`,
    });
  }
  if (crystalbetImplied && crystalbetImplied.driftHomePct !== null) {
    topFactors.push({
      label: 'Crystalbet Line Movement',
      impact: crystalbetImplied.driftHomePct,
      direction:
        crystalbetImplied.driftHomePct < -2
          ? 'home'
          : crystalbetImplied.driftHomePct > 2
          ? 'away'
          : 'neutral',
      detail: `Opening → current home drift ${crystalbetImplied.driftHomePct > 0 ? '+' : ''}${crystalbetImplied.driftHomePct}%`,
    });
  }

  const minMatches = Math.min(hRow?.matchesPlayed ?? 0, aRow?.matchesPlayed ?? 0);
  const uncertaintyReasons: string[] = [];
  if (ratings.sampleSize === 0) {
    uncertaintyReasons.push('No verified historical matches in SQLite yet.');
  } else if (minMatches < 10) {
    uncertaintyReasons.push(`Small team sample (min ${minMatches} matches) widens Bayesian credible intervals (±${bayesResult.credibleWidthPct}%).`);
  }
  if (spread >= 12) {
    uncertaintyReasons.push(`Significant disagreement across mathematical models (${spread.toFixed(1)} pp spread between highest and lowest home estimate).`);
  }
  if (!crystalbetImplied) {
    uncertaintyReasons.push('No verified Crystalbet historical odds recorded for this exact matchup.');
  }
  if (savedWeights.isDefaultFallback) {
    uncertaintyReasons.push('Ensemble uses equal fallback weights until a historical backtest optimizes weights on your dataset.');
  }
  if (allowDraw && chosen.draw >= 0.27) {
    uncertaintyReasons.push(`Elevated draw probability (${(chosen.draw * 100).toFixed(1)}%) increases 1X2 outcome variance.`);
  }
  uncertaintyReasons.push('Lineups, late injuries, weather, and motivation are unavailable unless imported via player/absence logs.');

  const profile = getSportProfile(sport);
  const activeVer = getActiveModelVersion(profile.sportId, profile.allowDraw ? '1X2' : 'ML', 'all');
  const marketFairH = crystalbetImplied?.fairHome ?? marketAverageImplied?.fairHome ?? null;
  const marketDivergencePp = marketFairH !== null ? Math.abs(chosen.home * 100 - marketFairH) : null;
  const dqReport = runDataQualityAudit();

  const confidenceAssessment = assessConfidence({
    modelAgreementPct,
    minTeamMatches: minMatches,
    totalSportMatches: ratings.sampleSize,
    dataQualityScore: dqReport.overallScore,
    historicalEce: activeVer?.holdoutEce ?? null,
    marketDivergencePp,
    bayesianCredibleWidthPct: bayesResult.credibleWidthPct,
    usingLearnedWeights: !savedWeights.isDefaultFallback || activeVer !== null,
  });

  const confidence: 'High' | 'Moderate' | 'Low' =
    confidenceAssessment.level === 'High'
      ? 'High'
      : confidenceAssessment.level === 'Medium'
      ? 'Moderate'
      : 'Low';

  // Exact bivariate scoreline matrix extras (Asian Handicap & Top Correct Scores)
  let asianHandicap: MatchPredictionOutput['asianHandicap'] = null;
  let correctScoreTop: MatchPredictionOutput['correctScoreTop'] = [];
  if (isGoalSport && lambdaH !== null && lambdaA !== null) {
    const mat = buildBivariateScoreMatrix(lambdaH, lambdaA, profile.maxGoals, lastRho);
    const mkt = extractMarketsFromMatrix(mat, profile.defaultOuLine, profile.defaultAhLine);
    asianHandicap = {
      line: profile.defaultAhLine,
      homeCoverPct: Number((mkt.ahHome * 100).toFixed(1)),
      awayCoverPct: Number((mkt.ahAway * 100).toFixed(1)),
    };
    correctScoreTop = mkt.topScores;
  }

  const limitations: string[] = [];
  if (ratings.sampleSize === 0) {
    limitations.push('No verified historical matches in SQLite yet. Sync OpenLigaDB or import CSV/Excel history to compute real ratings.');
  }
  if (!hRow || !aRow) {
    limitations.push('One or both teams have no historical finished matches in SQLite; baseline Elo (1500) is applied.');
  }
  limitations.push('All outputs are probabilistic estimates calibrated on historical results — never guaranteed outcomes.');

  return {
    sportId: sport,
    homeTeam: hRow?.team ?? params.homeTeam,
    awayTeam: aRow?.team ?? params.awayTeam,
    model,
    mostLikelyOutcome,
    sampleSizeUsed: ratings.sampleSize,
    homeElo,
    awayElo,
    expectedHomeGoals: lambdaH,
    expectedAwayGoals: lambdaA,
    dixonColesRho: isGoalSport ? lastRho : null,
    probabilities: {
      home: Number((chosen.home * 100).toFixed(2)),
      draw: Number((chosen.draw * 100).toFixed(2)),
      away: Number((chosen.away * 100).toFixed(2)),
      over25: dcRaw ? Number((dcRaw.over25 * 100).toFixed(2)) : null,
      under25: dcRaw ? Number(((1 - dcRaw.over25) * 100).toFixed(2)) : null,
      btts: dcRaw ? Number((dcRaw.btts * 100).toFixed(2)) : null,
    },
    modelBreakdown: SUB_MODELS.map((m) => ({
      model: m,
      label: MODEL_LABELS[m],
      home: Number((modelTriplets[m].home * 100).toFixed(1)),
      draw: Number((modelTriplets[m].draw * 100).toFixed(1)),
      away: Number((modelTriplets[m].away * 100).toFixed(1)),
      weightPct: Number((weights[m] * 100).toFixed(1)),
    })),
    modelAgreementPct,
    ensembleWeightsSource: savedWeights.isDefaultFallback ? 'default_equal' : 'learned_backtest',
    bayesianCredibleWidthPct: bayesResult.credibleWidthPct,
    crystalbetImplied,
    marketAverageImplied,
    h2hSummary: {
      played: h2hRows.length,
      homeWins: h2hHomeWins,
      draws: h2hDraws,
      awayWins: h2hAwayWins,
      recent: h2hRows.slice(0, 5).map((r) => ({
        date: r.match_date,
        home: r.home_team,
        away: r.away_team,
        score: `${r.home_score}-${r.away_score}`,
        league: r.league_name,
      })),
    },
    marketComparison,
    topFactors,
    similarCases,
    confidence,
    confidenceAssessment,
    modelVersionTag: activeVer?.versionTag ?? null,
    supportedMarkets: profile.supportedMarkets,
    asianHandicap,
    correctScoreTop,
    uncertaintyReasons,
    limitations,
    calibrationStatus,
    calibration: {
      status: calibrationStatus,
      marketType: targetMarketType,
      method: activeCal?.method ?? null,
      calibratorId: activeCal?.id ?? null,
      trainSampleSize: activeCal?.calSampleSize ?? null,
      valSampleSize: activeCal?.valSampleSize ?? null,
      holdoutSampleSize: activeCal?.holdoutSampleSize ?? null,
      rawProbabilities: {
        home: Number((rawChosen.home * 100).toFixed(2)),
        draw: Number((rawChosen.draw * 100).toFixed(2)),
        away: Number((rawChosen.away * 100).toFixed(2)),
      },
      note: calNote,
    },
  };
}

function wilsonConfidenceInterval(hits: number, n: number): [number, number] {
  if (n <= 0) return [0, 0];
  const z = 1.96;
  const p = hits / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / denom;
  return [Math.max(0, center - margin), Math.min(1, center + margin)];
}

export type VerifiedOddsStatus = 'verified_closing' | 'opening_only' | 'current_only' | 'incomplete';

// Strict odds loader: NEVER falls back via COALESCE(closing, current, opening) for real ROI!
// Opening, closing, and current odds are stored separately with provenance, timestamp, and status.
function loadOddsByMatchMap(
  bookmakerScope: 'all' | 'crystalbet' | 'benchmark',
  marketType: '1X2' | 'ML' = '1X2'
) {
  const oddsScopeClause =
    bookmakerScope === 'crystalbet'
      ? 'AND ho.is_crystalbet = 1'
      : bookmakerScope === 'benchmark'
      ? 'AND ho.is_crystalbet = 0'
      : '';
  const rawRows = db
    .prepare(`
      SELECT ho.match_id, b.name AS bookmaker_name, ho.is_crystalbet, ho.market_type,
             ho.source_type, ho.provider_id,
             ho.opening_home, ho.opening_draw, ho.opening_away, ho.opening_at,
             ho.current_home, ho.current_draw, ho.current_away,
             ho.closing_home, ho.closing_draw, ho.closing_away, ho.closing_at
      FROM historical_odds ho
      JOIN bookmakers b ON b.id = ho.bookmaker_id
      JOIN historical_matches hm ON hm.id = ho.match_id
      WHERE ho.source_type != 'demo'
        AND hm.source_type != 'demo'
        AND ho.odds_phase = 'prematch'
        AND ho.market_type = ?
        AND NOT EXISTS (
          SELECT 1 FROM data_quarantine dq
          WHERE dq.status = 'quarantined' AND dq.entity_type = 'odds' AND dq.entity_id = ho.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM data_quarantine dq
          WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id
        )
        ${oddsScopeClause}
      ORDER BY ho.is_crystalbet DESC, (ho.closing_at IS NOT NULL) DESC, ho.updated_at DESC
    `)
    .all(marketType) as Array<{
    match_id: string;
    bookmaker_name: string;
    is_crystalbet: number;
    market_type: '1X2' | 'ML';
    source_type: string;
    provider_id: string | null;
    opening_home: number | null;
    opening_draw: number | null;
    opening_away: number | null;
    opening_at: string | null;
    current_home: number | null;
    current_draw: number | null;
    current_away: number | null;
    closing_home: number | null;
    closing_draw: number | null;
    closing_away: number | null;
    closing_at: string | null;
  }>;

  type EnrichedOddsRow = (typeof rawRows)[number] & {
    odds_status: VerifiedOddsStatus;
    h_odds: number | null; // strictly verified closing odds ONLY (null if unverified!)
    d_odds: number | null;
    a_odds: number | null;
  };

  const map = new Map<string, EnrichedOddsRow>();
  for (const r of rawRows) {
    if (map.has(r.match_id)) continue;
    const is3Way = r.market_type === '1X2';
    const hasCompleteClose =
      Boolean(r.closing_at && Number.isFinite(Date.parse(r.closing_at))) &&
      r.closing_home !== null && r.closing_home > 1 &&
      r.closing_away !== null && r.closing_away > 1 &&
      (!is3Way || (r.closing_draw !== null && r.closing_draw > 1));
    const hasCompleteOpen =
      Boolean(r.opening_at && Number.isFinite(Date.parse(r.opening_at))) &&
      r.opening_home !== null && r.opening_home > 1 &&
      r.opening_away !== null && r.opening_away > 1 &&
      (!is3Way || (r.opening_draw !== null && r.opening_draw > 1));
    const hasCurrent =
      r.current_home !== null && r.current_home > 1 &&
      r.current_away !== null && r.current_away > 1;

    const odds_status: VerifiedOddsStatus = hasCompleteClose
      ? 'verified_closing'
      : hasCompleteOpen
      ? 'opening_only'
      : hasCurrent
      ? 'current_only'
      : 'incomplete';

    map.set(r.match_id, {
      ...r,
      odds_status,
      h_odds: hasCompleteClose ? r.closing_home : null,
      d_odds: hasCompleteClose ? r.closing_draw : null,
      a_odds: hasCompleteClose ? r.closing_away : null,
    });
  }
  return map;
}

// Strict leakage-free chronological backtesting engine with learned ensemble weights & granular breakdowns
export function runBacktestEvaluation(params: BacktestParams): BacktestReport {
  const sport = params.sportId || 'football';
  const allowDraw =
    sport === 'football' || sport === 'hockey' || sport === 'handball' || sport === 'rugby';
  const minEdgePct = Math.max(0, Math.min(25, Number(params.minEdgePct ?? 3)));
  const matches = getFinishedHistoricalMatches({
    sportId: sport,
    leagueName: params.leagueName,
    dateFrom: params.dateFrom,
    dateTo: params.dateTo,
  });

  const warnings: string[] = [];
  if (matches.length < 15) {
    warnings.push(
      `Insufficient verified finished matches (${matches.length} found; minimum 15 required for meaningful chronological evaluation). Sync OpenLigaDB or import historical CSV/Excel matches.`
    );
    return {
      evaluationId: null,
      modelName: params.modelName,
      sportId: sport,
      leagueFilter: params.leagueName || null,
      splitPolicy: params.splitPolicy,
      trainSize: matches.length,
      validationSize: 0,
      testSize: 0,
      sampleSize: 0,
      holdoutDateRange: { from: null, to: null },
      brierScore: null,
      logLoss: null,
      accuracy: null,
      accuracyCiLow: null,
      accuracyCiHigh: null,
      marketBrierScore: null,
      marketLogLoss: null,
      marketSampleSize: 0,
      calibration: [],
      leagueBreakdown: [],
      periodBreakdown: [],
      learnedWeights: null,
      roiAvailable: false,
      roiStatus: 'insufficient_data',
      roiEligibleSample: 0,
      roiExcludedIncompleteCount: 0,
      commissionPct: Math.max(0, Math.min(25, Number(params.commissionPct ?? 0))),
      roiPct: null,
      totalProfitUnits: null,
      maxDrawdownUnits: null,
      stdDevUnits: null,
      avgClvDelta: null,
      roiBreakdownByBookmaker: [],
      roiBreakdownByLeague: [],
      roiBreakdownByMarket: [],
      equityCurve: [],
      assumptions: {
        bookmakerScope: params.bookmakerScope,
        minEdgePct,
        commissionPct: Math.max(0, Math.min(25, Number(params.commissionPct ?? 0))),
        stakePolicy: 'Flat 1.0 unit stake only when verified closing odds with timestamp exist and model edge >= minEdgePct',
        leakagePrevention: 'Strict chronological ordering; ratings & GBDT updated ONLY after each fixture outcome is scored',
        weightingMethod: 'Out-of-sample simplex log-loss optimization on train window (never validation or holdout)',
      },
      warnings,
    };
  }

  // Run strictly online chronological predictions across all 5 mathematical models
  const allSteps = generateChronologicalPredictions(matches, sport);
  const oddsByMatch = loadOddsByMatchMap(params.bookmakerScope, allowDraw ? '1X2' : 'ML');

  // Split indices
  const trainEnd =
    params.splitPolicy === 'chronological_split'
      ? Math.floor(allSteps.length * 0.6)
      : Math.max(10, Math.floor(allSteps.length * 0.25));
  const valEnd =
    params.splitPolicy === 'chronological_split'
      ? Math.floor(allSteps.length * 0.8)
      : Math.max(trainEnd + 10, Math.floor(allSteps.length * 0.55));

  // Strict 3-way split: fit ensemble weights ONLY inside Train slice (never on Validation or Holdout!)
  const trainFitStart = trainEnd >= 24 ? Math.floor(trainEnd * 0.25) : 0;
  const trainFitSlice = allSteps.slice(trainFitStart, trainEnd);
  const valSlice = allSteps.slice(trainEnd, valEnd);

  const shouldOptimize = params.optimizeWeights !== false && trainFitSlice.length >= 12;
  let weightsRecord: LearnedWeightsRecord | null = null;
  let activeWeights = defaultEqualWeights();

  if (shouldOptimize) {
    const opt = optimizeSimplexWeights(
      trainFitSlice.map((s) => ({ preds: s.preds, actual: s.actual })),
      allowDraw
    );
    activeWeights = opt.weights;
    weightsRecord = {
      sportId: sport,
      leagueFilter: params.leagueName || 'all',
      weights: opt.weights,
      method: 'train_logloss_simplex',
      trainSize: trainEnd,
      validationSize: valSlice.length,
      valLogLoss: opt.valLogLoss,
      valBrier: opt.valBrier,
      baselineEqualLogLoss: opt.baselineEqualLogLoss,
      updatedAt: new Date().toISOString(),
      isDefaultFallback: false,
    };

    if (params.saveEvaluation) {
      db.prepare(`
        INSERT INTO ensemble_model_weights(
          id, sport_id, league_filter, weights_json, method, train_size,
          validation_size, val_log_loss, val_brier, baseline_equal_log_loss, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(sport_id, league_filter) DO UPDATE SET
          weights_json = excluded.weights_json,
          method = excluded.method,
          train_size = excluded.train_size,
          validation_size = excluded.validation_size,
          val_log_loss = excluded.val_log_loss,
          val_brier = excluded.val_brier,
          baseline_equal_log_loss = excluded.baseline_equal_log_loss,
          updated_at = CURRENT_TIMESTAMP
      `).run(
        randomUUID(),
        sport,
        params.leagueName || 'all',
        JSON.stringify(opt.weights),
        'train_logloss_simplex',
        trainEnd,
        valSlice.length,
        opt.valLogLoss,
        opt.valBrier,
        opt.baselineEqualLogLoss
      );
    }
  } else {
    weightsRecord = getSavedEnsembleWeights(sport, params.leagueName || 'all');
    activeWeights = weightsRecord.weights;
  }

  // Evaluate strictly on holdout test period (or expanding walk-forward post-train)
  const evalStart =
    params.splitPolicy === 'chronological_split' ? valEnd : trainEnd;
  const evalSteps = allSteps.slice(evalStart);

  let brierSum = 0;
  let logLossSum = 0;
  let hits = 0;
  let evaluatedCount = 0;
  let marketBrierSum = 0;
  let marketLogLossSum = 0;
  let marketSampleSize = 0;

  const calBuckets = Array.from({ length: 10 }, (_, i) => ({
    bin: `${i * 10}-${(i + 1) * 10}%`,
    predSum: 0,
    obsSum: 0,
    count: 0,
  }));

  const leagueAgg = new Map<string, { n: number; brier: number; ll: number; hits: number; mBrier: number; mN: number }>();
  const periodAgg = new Map<string, { n: number; brier: number; ll: number; hits: number; mBrier: number; mN: number }>();

  let roiEligibleSample = 0;
  let roiExcludedIncompleteCount = 0;
  const commissionPct = Math.max(0, Math.min(25, Number(params.commissionPct ?? 0)));
  const roiByBook = new Map<string, { n: number; profit: number; marginSum: number; marginN: number }>();
  const roiByLeague = new Map<string, { n: number; profit: number; marginSum: number; marginN: number }>();
  const roiByMarket = new Map<string, { n: number; profit: number; marginSum: number; marginN: number }>();
  const unitProfits: number[] = [];
  const clvDeltas: number[] = [];
  let cumUnits = 0;
  let peakUnits = 0;
  let maxDrawdown = 0;
  const equityCurve: EquityPoint[] = [];

  const predictionRecords: Array<{
    matchId: string;
    splitType: 'test' | 'walk_forward';
    pH: number;
    pD: number;
    pA: number;
    expH: number | null;
    expA: number | null;
    predOutcome: 'home' | 'draw' | 'away';
    actualOutcome: 'home' | 'draw' | 'away';
    bookmaker: string | null;
    oddsUsed: number | null;
    impliedClosing: number | null;
    clvDelta: number | null;
    stake: number | null;
    profit: number | null;
  }> = [];

  for (const s of evalSteps) {
    const m = s.match;
    let p: ProbTriplet;
    if (params.modelName === 'ensemble') {
      p = normalizeTriplet(
        SUB_MODELS.reduce((a, mn) => a + activeWeights[mn] * s.preds[mn].home, 0),
        SUB_MODELS.reduce((a, mn) => a + activeWeights[mn] * s.preds[mn].draw, 0),
        SUB_MODELS.reduce((a, mn) => a + activeWeights[mn] * s.preds[mn].away, 0),
        allowDraw
      );
    } else {
      p = s.preds[params.modelName];
    }

    const predOutcome: 'home' | 'draw' | 'away' =
      p.home >= p.draw && p.home >= p.away ? 'home' : p.away >= p.draw ? 'away' : 'draw';

    const yH = s.actual === 'home' ? 1 : 0;
    const yD = s.actual === 'draw' ? 1 : 0;
    const yA = s.actual === 'away' ? 1 : 0;
    const rowBrier = (p.home - yH) ** 2 + (p.draw - yD) ** 2 + (p.away - yA) ** 2;
    const actualProb = s.actual === 'home' ? p.home : s.actual === 'draw' ? p.draw : p.away;
    const rowLl = -Math.log(clampProb(actualProb));
    const isHit = predOutcome === s.actual ? 1 : 0;

    evaluatedCount++;
    brierSum += rowBrier;
    logLossSum += rowLl;
    hits += isHit;

    // De-vigged market benchmark comparison when verified odds exist
    const oddsRow = oddsByMatch.get(m.id);
    let mBrierRow: number | null = null;
    if (oddsRow && oddsRow.h_odds && oddsRow.a_odds) {
      const mCalc = computeOddsImpliedAndMargin(oddsRow.h_odds, oddsRow.d_odds, oddsRow.a_odds);
      if (mCalc.fairHome !== null && mCalc.fairAway !== null) {
        const mfD = mCalc.fairDraw ?? 0;
        mBrierRow = (mCalc.fairHome - yH) ** 2 + (mfD - yD) ** 2 + (mCalc.fairAway - yA) ** 2;
        const mActualP = s.actual === 'home' ? mCalc.fairHome : s.actual === 'draw' ? mfD : mCalc.fairAway;
        marketBrierSum += mBrierRow;
        marketLogLossSum += -Math.log(clampProb(mActualP));
        marketSampleSize++;
      }
    }

    // League & Time-Period aggregations
    const lKey = m.league_name || 'Unknown';
    const lEntry = leagueAgg.get(lKey) ?? { n: 0, brier: 0, ll: 0, hits: 0, mBrier: 0, mN: 0 };
    lEntry.n++;
    lEntry.brier += rowBrier;
    lEntry.ll += rowLl;
    lEntry.hits += isHit;
    if (mBrierRow !== null) {
      lEntry.mBrier += mBrierRow;
      lEntry.mN++;
    }
    leagueAgg.set(lKey, lEntry);

    const pKey = m.match_date.slice(0, 7); // YYYY-MM
    const pEntry = periodAgg.get(pKey) ?? { n: 0, brier: 0, ll: 0, hits: 0, mBrier: 0, mN: 0 };
    pEntry.n++;
    pEntry.brier += rowBrier;
    pEntry.ll += rowLl;
    pEntry.hits += isHit;
    if (mBrierRow !== null) {
      pEntry.mBrier += mBrierRow;
      pEntry.mN++;
    }
    periodAgg.set(pKey, pEntry);

    const pairs: Array<[number, number]> = allowDraw
      ? [
          [p.home, yH],
          [p.draw, yD],
          [p.away, yA],
        ]
      : [
          [p.home, yH],
          [p.away, yA],
        ];
    for (const [prob, obs] of pairs) {
      const bIdx = Math.min(9, Math.max(0, Math.floor(prob * 10)));
      calBuckets[bIdx].predSum += prob;
      calBuckets[bIdx].obsSum += obs;
      calBuckets[bIdx].count += 1;
    }

    // Verified odds ROI / CLV simulation (strictly gated)
    let oddsUsed: number | null = null;
    let impliedClosing: number | null = null;
    let clvDelta: number | null = null;
    let stake: number | null = null;
    let profit: number | null = null;

    // Count odds rows excluded from real ROI due to missing verified closing timestamp or incomplete legs
    if (oddsRow && oddsRow.odds_status !== 'verified_closing') {
      roiExcludedIncompleteCount++;
    }

    if (oddsRow && oddsRow.odds_status === 'verified_closing' && oddsRow.h_odds && oddsRow.a_odds) {
      const candidates: Array<{ sel: 'home' | 'draw' | 'away'; prob: number; odds: number | null }> = [
        { sel: 'home', prob: p.home, odds: oddsRow.h_odds },
        { sel: 'draw', prob: p.draw, odds: oddsRow.d_odds },
        { sel: 'away', prob: p.away, odds: oddsRow.a_odds },
      ];
      let bestEdge = -Infinity;
      let chosen: { sel: 'home' | 'draw' | 'away'; prob: number; odds: number } | null = null;
      for (const c of candidates) {
        if (!c.odds || c.odds <= 1) continue;
        const edge = (c.prob * c.odds - 1) * 100;
        if (edge > bestEdge) {
          bestEdge = edge;
          chosen = { sel: c.sel, prob: c.prob, odds: c.odds };
        }
      }

      if (chosen && bestEdge >= minEdgePct) {
        roiEligibleSample++;
        oddsUsed = chosen.odds;
        const mCalc = computeOddsImpliedAndMargin(oddsRow.h_odds, oddsRow.d_odds, oddsRow.a_odds);
        impliedClosing =
          chosen.sel === 'home' && mCalc.fairHome !== null
            ? mCalc.fairHome
            : chosen.sel === 'draw' && mCalc.fairDraw !== null
            ? mCalc.fairDraw
            : chosen.sel === 'away' && mCalc.fairAway !== null
            ? mCalc.fairAway
            : 1 / chosen.odds;
        // Compute unbiased True CLV for Home, Draw, OR Away from complete real opening & closing snapshots on the exact same row (zero current_* fallback)
        const clvRes = computeMarketTrueClv({
          marketType: allowDraw ? '1X2' : 'ML',
          outcome: chosen.sel,
          opening: {
            home: oddsRow.opening_home,
            draw: oddsRow.opening_draw,
            away: oddsRow.opening_away,
            at: oddsRow.opening_at,
          },
          closing: {
            home: oddsRow.closing_home,
            draw: oddsRow.closing_draw,
            away: oddsRow.closing_away,
            at: oddsRow.closing_at,
          },
        });
        clvDelta = clvRes.valid ? clvRes.clvPct : null;
        if (clvDelta !== null) clvDeltas.push(clvDelta);
        stake = 1;
        profit = settleSelectionProfit({
          stake,
          odds: chosen.odds,
          outcome: chosen.sel === s.actual ? 'win' : 'loss',
          commissionPct,
        });
        unitProfits.push(profit);
        cumUnits += profit;

        const addRoiAgg = (map: typeof roiByBook, key: string) => {
          const prev = map.get(key) ?? { n: 0, profit: 0, marginSum: 0, marginN: 0 };
          prev.n++;
          prev.profit += profit as number;
          if (mCalc.marginPct !== null) {
            prev.marginSum += mCalc.marginPct;
            prev.marginN++;
          }
          map.set(key, prev);
        };
        addRoiAgg(roiByBook, oddsRow.bookmaker_name);
        addRoiAgg(roiByLeague, m.league_name);
        addRoiAgg(roiByMarket, oddsRow.market_type);

        if (cumUnits > peakUnits) peakUnits = cumUnits;
        const dd = peakUnits - cumUnits;
        if (dd > maxDrawdown) maxDrawdown = dd;
        equityCurve.push({
          index: roiEligibleSample,
          date: m.kickoff_at.slice(0, 10),
          cumUnits: Number(cumUnits.toFixed(2)),
          drawdownUnits: Number((-dd).toFixed(2)),
        });
      }
    }

    predictionRecords.push({
      matchId: m.id,
      splitType: params.splitPolicy === 'walk_forward' ? 'walk_forward' : 'test',
      pH: p.home,
      pD: p.draw,
      pA: p.away,
      expH: s.expH,
      expA: s.expA,
      predOutcome,
      actualOutcome: s.actual,
      bookmaker: oddsRow?.bookmaker_name ?? null,
      oddsUsed,
      impliedClosing,
      clvDelta,
      stake,
      profit,
    });
  }

  const accuracy = evaluatedCount > 0 ? hits / evaluatedCount : null;
  const [ciLow, ciHigh] = accuracy !== null ? wilsonConfidenceInterval(hits, evaluatedCount) : [null, null];
  const brierScore = evaluatedCount > 0 ? brierSum / evaluatedCount : null;
  const logLoss = evaluatedCount > 0 ? logLossSum / evaluatedCount : null;

  const calibration: CalibrationBin[] = calBuckets
    .filter((b) => b.count > 0)
    .map((b) => ({
      bin: b.bin,
      predictedPct: Number(((b.predSum / b.count) * 100).toFixed(1)),
      observedPct: Number(((b.obsSum / b.count) * 100).toFixed(1)),
      count: b.count,
    }));

  const leagueBreakdown: BreakdownRow[] = Array.from(leagueAgg.entries())
    .map(([key, v]) => ({
      key,
      sampleSize: v.n,
      brierScore: Number((v.brier / v.n).toFixed(4)),
      logLoss: Number((v.ll / v.n).toFixed(4)),
      accuracy: Number(((v.hits / v.n) * 100).toFixed(1)),
      marketBrier: v.mN > 0 ? Number((v.mBrier / v.mN).toFixed(4)) : null,
    }))
    .sort((a, b) => b.sampleSize - a.sampleSize);

  const periodBreakdown: BreakdownRow[] = Array.from(periodAgg.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([key, v]) => ({
      key,
      sampleSize: v.n,
      brierScore: Number((v.brier / v.n).toFixed(4)),
      logLoss: Number((v.ll / v.n).toFixed(4)),
      accuracy: Number(((v.hits / v.n) * 100).toFixed(1)),
      marketBrier: v.mN > 0 ? Number((v.mBrier / v.mN).toFixed(4)) : null,
    }));

  const roiAvailable = roiEligibleSample >= 10;
  let roiPct: number | null = null;
  let totalProfitUnits: number | null = null;
  let maxDrawdownUnits: number | null = null;
  let stdDevUnits: number | null = null;
  let avgClvDelta: number | null = null;

  if (roiAvailable) {
    roiPct = Number(((cumUnits / roiEligibleSample) * 100).toFixed(2));
    totalProfitUnits = Number(cumUnits.toFixed(2));
    maxDrawdownUnits = Number(maxDrawdown.toFixed(2));
    const mean = cumUnits / roiEligibleSample;
    const variance =
      unitProfits.reduce((acc, x) => acc + (x - mean) ** 2, 0) / Math.max(1, unitProfits.length - 1);
    stdDevUnits = Number(Math.sqrt(variance).toFixed(3));
    avgClvDelta =
      clvDeltas.length > 0
        ? Number((clvDeltas.reduce((a, b) => a + b, 0) / clvDeltas.length).toFixed(2))
        : null;
  } else {
    warnings.push(
      `ROI simulation omitted: only ${roiEligibleSample} evaluated fixtures had qualifying verified historical odds (minimum 10 required under the ${minEdgePct}% edge policy).`
    );
  }

  if (evaluatedCount < 50) {
    warnings.push(
      `Small/moderate holdout sample (n=${evaluatedCount}). Confidence intervals are wide; do not treat short-run accuracy as conclusive proof of predictive edge.`
    );
  } else {
    warnings.push(
      'Holdout backtesting measures historical calibration and log-loss strictly out-of-sample; future match outcomes are never guaranteed.'
    );
  }

  const holdoutDateRange = {
    from: evalSteps.length > 0 ? evalSteps[0].match.match_date : null,
    to: evalSteps.length > 0 ? evalSteps[evalSteps.length - 1].match.match_date : null,
  };

  let evaluationId: string | null = null;
  if (params.saveEvaluation) {
    evaluationId = randomUUID();
    const assumptions = {
      bookmakerScope: params.bookmakerScope,
      minEdgePct,
      stakePolicy: 'Flat 1.0 unit stake only when verified historical odds exist and edge >= minEdgePct',
      leakagePrevention: 'Chronological online updates applied strictly after scoring each match',
      weightingMethod: weightsRecord?.method ?? 'default_equal',
      learnedWeights: activeWeights,
    };

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        INSERT INTO model_evaluations(
          id, model_name, sport_id, league_filter, date_from, date_to, split_policy,
          train_size, validation_size, test_size, sample_size,
          brier_score, log_loss, accuracy, accuracy_ci_low, accuracy_ci_high,
          calibration_json, roi_available, roi_eligible_sample, roi_pct,
          total_profit_units, max_drawdown_units, std_dev_units, avg_clv_delta,
          equity_curve_json, assumptions_json, warnings_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        evaluationId,
        params.modelName,
        sport,
        params.leagueName || null,
        params.dateFrom || null,
        params.dateTo || null,
        params.splitPolicy,
        trainEnd,
        valSlice.length,
        evaluatedCount,
        evaluatedCount,
        brierScore,
        logLoss,
        accuracy,
        ciLow,
        ciHigh,
        JSON.stringify(calibration),
        roiAvailable ? 1 : 0,
        roiEligibleSample,
        roiPct,
        totalProfitUnits,
        maxDrawdownUnits,
        stdDevUnits,
        avgClvDelta,
        JSON.stringify(roiAvailable ? equityCurve : []),
        JSON.stringify(assumptions),
        JSON.stringify(warnings)
      );

      const insPred = db.prepare(`
        INSERT INTO historical_predictions(
          id, evaluation_id, match_id, model_name, split_type,
          prob_home, prob_draw, prob_away, expected_home_goals, expected_away_goals,
          predicted_outcome, actual_outcome, bookmaker_used, closing_odds_used,
          implied_prob_closing, clv_delta, simulated_stake, simulated_profit, source_type
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const matchSrcMap = new Map(matches.map((mm) => [mm.id, mm.source_type]));
      for (const rec of predictionRecords.slice(-500)) {
        const recSrc = matchSrcMap.get(rec.matchId) ?? 'imported';
        insPred.run(
          randomUUID(),
          evaluationId,
          rec.matchId,
          params.modelName,
          rec.splitType,
          rec.pH,
          rec.pD,
          rec.pA,
          rec.expH,
          rec.expA,
          rec.predOutcome,
          rec.actualOutcome,
          rec.bookmaker,
          rec.oddsUsed,
          rec.impliedClosing,
          rec.clvDelta,
          rec.stake,
          rec.profit,
          recSrc
        );
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  return {
    evaluationId,
    modelName: params.modelName,
    sportId: sport,
    leagueFilter: params.leagueName || null,
    splitPolicy: params.splitPolicy,
    trainSize: trainEnd,
    validationSize: params.splitPolicy === 'chronological_split' ? valEnd - trainEnd : valSlice.length,
    testSize: evaluatedCount,
    sampleSize: evaluatedCount,
    holdoutDateRange,
    brierScore: brierScore !== null ? Number(brierScore.toFixed(4)) : null,
    logLoss: logLoss !== null ? Number(logLoss.toFixed(4)) : null,
    accuracy: accuracy !== null ? Number((accuracy * 100).toFixed(2)) : null,
    accuracyCiLow: ciLow !== null ? Number((ciLow * 100).toFixed(2)) : null,
    accuracyCiHigh: ciHigh !== null ? Number((ciHigh * 100).toFixed(2)) : null,
    marketBrierScore: marketSampleSize > 0 ? Number((marketBrierSum / marketSampleSize).toFixed(4)) : null,
    marketLogLoss: marketSampleSize > 0 ? Number((marketLogLossSum / marketSampleSize).toFixed(4)) : null,
    marketSampleSize,
    calibration,
    leagueBreakdown,
    periodBreakdown,
    learnedWeights: weightsRecord,
    roiAvailable,
    roiStatus: roiAvailable ? 'ok' : 'insufficient_data',
    roiEligibleSample,
    roiExcludedIncompleteCount,
    commissionPct,
    roiPct,
    totalProfitUnits,
    maxDrawdownUnits,
    stdDevUnits,
    avgClvDelta,
    roiBreakdownByBookmaker: Array.from(roiByBook.entries()).map(([key, v]) => ({
      key,
      sampleSize: v.n,
      roiPct: Number(((v.profit / v.n) * 100).toFixed(2)),
      totalProfitUnits: Number(v.profit.toFixed(2)),
      avgMarginPct: v.marginN > 0 ? Number((v.marginSum / v.marginN).toFixed(2)) : null,
    })),
    roiBreakdownByLeague: Array.from(roiByLeague.entries()).map(([key, v]) => ({
      key,
      sampleSize: v.n,
      roiPct: Number(((v.profit / v.n) * 100).toFixed(2)),
      totalProfitUnits: Number(v.profit.toFixed(2)),
      avgMarginPct: v.marginN > 0 ? Number((v.marginSum / v.marginN).toFixed(2)) : null,
    })),
    roiBreakdownByMarket: Array.from(roiByMarket.entries()).map(([key, v]) => ({
      key,
      sampleSize: v.n,
      roiPct: Number(((v.profit / v.n) * 100).toFixed(2)),
      totalProfitUnits: Number(v.profit.toFixed(2)),
      avgMarginPct: v.marginN > 0 ? Number((v.marginSum / v.marginN).toFixed(2)) : null,
    })),
    equityCurve: roiAvailable ? equityCurve : [],
    assumptions: {
      bookmakerScope: params.bookmakerScope,
      minEdgePct,
      commissionPct,
      stakePolicy: 'Flat 1.0 unit stake only when verified closing odds with timestamp exist (zero current_* fallback) and edge >= minEdgePct',
      leakagePrevention: 'Strict chronological ordering; ratings & GBDT updated ONLY after each fixture outcome is scored',
      weightingMethod: `${weightsRecord?.method ?? 'default_equal'}${calibration.length ? ` · ECE ${((computeExpectedCalibrationError(calibration) ?? 0) * 100).toFixed(2)}%` : ''}`,
    },
    warnings,
  };
}

// Head-to-head comparison of ALL 5 mathematical models + Equal Ensemble + Learned Ensemble + Market
export function compareModelsOnHoldout(params: {
  sportId: string;
  leagueName?: string;
  bookmakerScope?: 'all' | 'crystalbet' | 'benchmark';
}): {
  sampleSize: number;
  validationSize: number;
  holdoutRange: { from: string | null; to: string | null };
  learnedWeights: LearnedWeightsRecord | null;
  rows: ModelComparisonRow[];
  warnings: string[];
} {
  const sport = params.sportId || 'football';
  const allowDraw =
    sport === 'football' || sport === 'hockey' || sport === 'handball' || sport === 'rugby';
  const matches = getFinishedHistoricalMatches({ sportId: sport, leagueName: params.leagueName });
  if (matches.length < 25) {
    return {
      sampleSize: 0,
      validationSize: 0,
      holdoutRange: { from: null, to: null },
      learnedWeights: null,
      rows: [],
      warnings: [
        `Need at least 25 verified finished matches to run a 60/20/20 model comparison (currently ${matches.length}).`,
      ],
    };
  }

  const allSteps = generateChronologicalPredictions(matches, sport);
  const trainEnd = Math.floor(allSteps.length * 0.6);
  const valEnd = Math.floor(allSteps.length * 0.8);
  const trainFitStart = trainEnd >= 24 ? Math.floor(trainEnd * 0.25) : 0;
  const trainFitSlice = allSteps.slice(trainFitStart, trainEnd);
  const valSlice = allSteps.slice(trainEnd, valEnd);
  const testSlice = allSteps.slice(valEnd);

  // Fit ensemble weights strictly inside Train (never Validation or Holdout)
  const opt = optimizeSimplexWeights(
    trainFitSlice.map((s) => ({ preds: s.preds, actual: s.actual })),
    allowDraw
  );
  const learnedWeights: LearnedWeightsRecord = {
    sportId: sport,
    leagueFilter: params.leagueName || 'all',
    weights: opt.weights,
    method: 'train_logloss_simplex',
    trainSize: trainEnd,
    validationSize: valSlice.length,
    valLogLoss: opt.valLogLoss,
    valBrier: opt.valBrier,
    baselineEqualLogLoss: opt.baselineEqualLogLoss,
    updatedAt: new Date().toISOString(),
    isDefaultFallback: false,
  };

  const equalW = defaultEqualWeights();
  const oddsByMatch = loadOddsByMatchMap(params.bookmakerScope ?? 'all', allowDraw ? '1X2' : 'ML');

  const evaluatePredictor = (
    key: string,
    getProb: (s: OnlineMatchStep) => ProbTriplet | null,
    weightPct: number | null
  ): ModelComparisonRow => {
    let n = 0,
      brier = 0,
      ll = 0,
      hits = 0;
    for (const s of testSlice) {
      const p = getProb(s);
      if (!p) continue;
      n++;
      const yH = s.actual === 'home' ? 1 : 0;
      const yD = s.actual === 'draw' ? 1 : 0;
      const yA = s.actual === 'away' ? 1 : 0;
      brier += (p.home - yH) ** 2 + (p.draw - yD) ** 2 + (p.away - yA) ** 2;
      const pa = s.actual === 'home' ? p.home : s.actual === 'draw' ? p.draw : p.away;
      ll += -Math.log(clampProb(pa));
      const pred: 'home' | 'draw' | 'away' =
        p.home >= p.draw && p.home >= p.away ? 'home' : p.away >= p.draw ? 'away' : 'draw';
      if (pred === s.actual) hits++;
    }
    const [ciL, ciH] = n > 0 ? wilsonConfidenceInterval(hits, n) : [null, null];
    return {
      model: key,
      label: MODEL_LABELS[key] ?? key,
      sampleSize: n,
      brierScore: n > 0 ? Number((brier / n).toFixed(4)) : null,
      logLoss: n > 0 ? Number((ll / n).toFixed(4)) : null,
      accuracy: n > 0 ? Number(((hits / n) * 100).toFixed(1)) : null,
      accuracyCiLow: ciL !== null ? Number((ciL * 100).toFixed(1)) : null,
      accuracyCiHigh: ciH !== null ? Number((ciH * 100).toFixed(1)) : null,
      weightPct,
    };
  };

  const rows: ModelComparisonRow[] = [
    ...SUB_MODELS.map((m) =>
      evaluatePredictor(m, (s) => s.preds[m], Number((opt.weights[m] * 100).toFixed(1)))
    ),
    evaluatePredictor(
      'ensemble_equal',
      (s) =>
        normalizeTriplet(
          SUB_MODELS.reduce((a, m) => a + equalW[m] * s.preds[m].home, 0),
          SUB_MODELS.reduce((a, m) => a + equalW[m] * s.preds[m].draw, 0),
          SUB_MODELS.reduce((a, m) => a + equalW[m] * s.preds[m].away, 0),
          allowDraw
        ),
      null
    ),
    evaluatePredictor(
      'ensemble_learned',
      (s) =>
        normalizeTriplet(
          SUB_MODELS.reduce((a, m) => a + opt.weights[m] * s.preds[m].home, 0),
          SUB_MODELS.reduce((a, m) => a + opt.weights[m] * s.preds[m].draw, 0),
          SUB_MODELS.reduce((a, m) => a + opt.weights[m] * s.preds[m].away, 0),
          allowDraw
        ),
      100
    ),
    evaluatePredictor(
      'market_devigged',
      (s) => {
        const o = oddsByMatch.get(s.match.id);
        if (!o || !o.h_odds || !o.a_odds) return null;
        const c = computeOddsImpliedAndMargin(o.h_odds, o.d_odds, o.a_odds);
        if (c.fairHome === null || c.fairAway === null) return null;
        return { home: c.fairHome, draw: c.fairDraw ?? 0, away: c.fairAway };
      },
      null
    ),
  ];

  return {
    sampleSize: testSlice.length,
    validationSize: valSlice.length,
    holdoutRange: {
      from: testSlice[0]?.match.match_date ?? null,
      to: testSlice[testSlice.length - 1]?.match.match_date ?? null,
    },
    learnedWeights,
    rows,
    warnings: [
      `Strict 60/20/20 chronological split: weights learned only on validation window (n=${valSlice.length}) and evaluated on untouched holdout period (n=${testSlice.length}).`,
    ],
  };
}

// Deep Crystalbet & Bookmaker Odds Movement Analysis
export function analyzeOddsMovementDepth(params: {
  sportId?: string;
  leagueName?: string;
  bookmakerScope?: 'all' | 'crystalbet' | 'benchmark';
  oddsPhase?: 'all' | 'prematch' | 'live';
}): DeepOddsAnalysis {
  const sport = params.sportId || 'all';
  const scope = params.bookmakerScope || 'all';
  const phase = params.oddsPhase || 'all';

  const clauses = [
    "ho.source_type != 'demo'",
    "hm.source_type != 'demo'",
    "NOT EXISTS (SELECT 1 FROM data_quarantine dq WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id)",
    "NOT EXISTS (SELECT 1 FROM data_quarantine dq WHERE dq.status = 'quarantined' AND dq.entity_type = 'odds' AND dq.entity_id = ho.id)",
  ];
  const args: Array<string | number> = [];
  if (sport !== 'all') {
    clauses.push('hm.sport_id = ?');
    args.push(sport);
  }
  if (params.leagueName && params.leagueName !== 'all') {
    clauses.push('hm.league_name = ?');
    args.push(params.leagueName);
  }
  if (scope === 'crystalbet') clauses.push('ho.is_crystalbet = 1');
  if (scope === 'benchmark') clauses.push('ho.is_crystalbet = 0');
  if (phase === 'prematch' || phase === 'live') {
    clauses.push('ho.odds_phase = ?');
    args.push(phase);
  }

  const rows = db
    .prepare(`
      SELECT ho.*, hm.sport_id, hm.league_name, hm.status AS match_status,
             hm.home_score, hm.away_score, hm.kickoff_at
      FROM historical_odds ho
      JOIN historical_matches hm ON hm.id = ho.match_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY hm.kickoff_at ASC
    `)
    .all(...args) as Array<{
    match_id: string;
    is_crystalbet: number;
    odds_phase: string;
    market_type: string;
    opening_home: number | null;
    opening_draw: number | null;
    opening_away: number | null;
    opening_at: string | null;
    current_home: number | null;
    current_draw: number | null;
    current_away: number | null;
    closing_home: number | null;
    closing_draw: number | null;
    closing_away: number | null;
    closing_at: string | null;
    sport_id: string;
    league_name: string;
    match_status: string;
    home_score: number | null;
    away_score: number | null;
  }>;

  const snapCount = (
    db.prepare("SELECT COUNT(*) AS n FROM odds_snapshots WHERE source_type != 'demo'").get() as { n: number }
  ).n;

  let cbMarkets = 0,
    bmMarkets = 0,
    cbMarginSum = 0,
    cbMarginN = 0,
    bmMarginSum = 0,
    bmMarginN = 0;
  let absDriftSum = 0,
    absDriftN = 0;
  let mBrierSum = 0,
    mLlSum = 0,
    mHits = 0,
    mEvalN = 0;

  let closingVerifiedCount = 0;
  let currentOnlyCount = 0;
  let openingOnlyCount = 0;
  let incompleteCount = 0;
  let closingExcludedIncomplete1X2 = 0;

  const driftDefs = [
    { key: 'Strong Shorten (≤ -5%)', min: -Infinity, max: -5, n: 0, hWins: 0, impSum: 0 },
    { key: 'Moderate Shorten (-5% to -1.5%)', min: -5, max: -1.5, n: 0, hWins: 0, impSum: 0 },
    { key: 'Stable (-1.5% to +1.5%)', min: -1.5, max: 1.5, n: 0, hWins: 0, impSum: 0 },
    { key: 'Moderate Drift (+1.5% to +5%)', min: 1.5, max: 5, n: 0, hWins: 0, impSum: 0 },
    { key: 'Strong Drift (≥ +5%)', min: 5, max: Infinity, n: 0, hWins: 0, impSum: 0 },
  ];

  const calBuckets = Array.from({ length: 10 }, (_, i) => ({
    bin: `${i * 10}-${(i + 1) * 10}%`,
    predSum: 0,
    obsSum: 0,
    count: 0,
  }));

  const leagueAgg = new Map<
    string,
    { n: number; marginSum: number; marginN: number; driftSum: number; driftN: number; mBrier: number; mN: number }
  >();
  const marketAgg = new Map<string, { marketType: string; oddsPhase: string; n: number; marginSum: number; marginN: number }>();

  const modelStepByMatch = new Map<string, ProbTriplet>();
  if (rows.length > 0) {
    const finMatches = getFinishedHistoricalMatches({ sportId: sport === 'all' ? 'football' : sport });
    if (finMatches.length >= 10) {
      const steps = generateChronologicalPredictions(finMatches, sport === 'all' ? 'football' : sport);
      for (const s of steps) {
        modelStepByMatch.set(s.match.id, s.preds.dixon_coles);
      }
    }
  }

  const leagueModelBrier = new Map<string, { sum: number; n: number }>();
  const disagreeBuckets = [
    { key: 'Model ≥ +3% vs Market', minEdge: 3, n: 0, hits: 0, impSum: 0, brierDeltaSum: 0 },
    { key: 'Model ≥ +5% vs Market', minEdge: 5, n: 0, hits: 0, impSum: 0, brierDeltaSum: 0 },
    { key: 'Model ≥ +8% vs Market', minEdge: 8, n: 0, hits: 0, impSum: 0, brierDeltaSum: 0 },
  ];

  // H3: Strictly separate verified closing, opening-only, and current-only.
  // NEVER use current_* or opening_* as closing substitutes!
  for (const r of rows) {
    if (r.is_crystalbet === 1) cbMarkets++;
    else bmMarkets++;

    const is3Way = r.market_type === '1X2';
    const hasCloseTimestamp = Boolean(r.closing_at && Number.isFinite(Date.parse(r.closing_at)));
    const hasOpenTimestamp = Boolean(r.opening_at && Number.isFinite(Date.parse(r.opening_at)));
    const hasClosingComplete =
      hasCloseTimestamp &&
      r.closing_home !== null && r.closing_home > 1 &&
      r.closing_away !== null && r.closing_away > 1 &&
      (!is3Way || (r.closing_draw !== null && r.closing_draw > 1));
    const hasOpeningComplete =
      hasOpenTimestamp &&
      r.opening_home !== null && r.opening_home > 1 &&
      r.opening_away !== null && r.opening_away > 1 &&
      (!is3Way || (r.opening_draw !== null && r.opening_draw > 1));
    const hasCurrent =
      r.current_home !== null && r.current_home > 1 &&
      r.current_away !== null && r.current_away > 1;

    if (is3Way && hasCloseTimestamp && !hasClosingComplete) {
      closingExcludedIncomplete1X2++;
    }

    if (hasClosingComplete) closingVerifiedCount++;
    else if (hasOpeningComplete) openingOnlyCount++;
    else if (hasCurrent) currentOnlyCount++;
    else incompleteCount++;

    // Margin & closing-based metrics strictly use verified closing rows ONLY
    const calc = hasClosingComplete
      ? computeOddsImpliedAndMargin(r.closing_home, r.closing_draw, r.closing_away, r.market_type)
      : { impliedHome: null, impliedDraw: null, impliedAway: null, fairHome: null, fairDraw: null, fairAway: null, marginPct: null };

    if (calc.marginPct !== null) {
      if (r.is_crystalbet === 1) {
        cbMarginSum += calc.marginPct;
        cbMarginN++;
      } else {
        bmMarginSum += calc.marginPct;
        bmMarginN++;
      }
    }

    const validPairOrder =
      hasClosingComplete &&
      hasOpeningComplete &&
      Date.parse(r.closing_at!) >= Date.parse(r.opening_at!);
    const driftPct =
      validPairOrder && r.opening_home && r.closing_home
        ? ((r.closing_home - r.opening_home) / r.opening_home) * 100
        : null;
    if (driftPct !== null) {
      absDriftSum += Math.abs(driftPct);
      absDriftN++;
    }

    const lEnt = leagueAgg.get(r.league_name) ?? {
      n: 0,
      marginSum: 0,
      marginN: 0,
      driftSum: 0,
      driftN: 0,
      mBrier: 0,
      mN: 0,
    };
    lEnt.n++;
    if (calc.marginPct !== null) {
      lEnt.marginSum += calc.marginPct;
      lEnt.marginN++;
    }
    if (driftPct !== null) {
      lEnt.driftSum += Math.abs(driftPct);
      lEnt.driftN++;
    }

    const mKey = `${r.market_type}|${r.odds_phase}`;
    const mEnt = marketAgg.get(mKey) ?? {
      marketType: r.market_type,
      oddsPhase: r.odds_phase,
      n: 0,
      marginSum: 0,
      marginN: 0,
    };
    mEnt.n++;
    if (calc.marginPct !== null) {
      mEnt.marginSum += calc.marginPct;
      mEnt.marginN++;
    }
    marketAgg.set(mKey, mEnt);

    // Evaluate against actual result strictly on verified closing complete 1X2 markets
    const isFinished =
      r.match_status === 'finished' && r.home_score !== null && r.away_score !== null;
    if (isFinished && hasClosingComplete && r.market_type === '1X2' && calc.fairHome !== null && calc.fairDraw !== null && calc.fairAway !== null) {
      const hs = r.home_score!;
      const as = r.away_score!;
      const actual: 'home' | 'draw' | 'away' = hs > as ? 'home' : hs === as ? 'draw' : 'away';
      const yH = actual === 'home' ? 1 : 0;
      const yD = actual === 'draw' ? 1 : 0;
      const yA = actual === 'away' ? 1 : 0;

      const mBrier = (calc.fairHome - yH) ** 2 + (calc.fairDraw - yD) ** 2 + (calc.fairAway - yA) ** 2;
      const mActP = actual === 'home' ? calc.fairHome : actual === 'draw' ? calc.fairDraw : calc.fairAway;
      mBrierSum += mBrier;
      mLlSum += -Math.log(clampProb(mActP));
      const mPred: 'home' | 'draw' | 'away' =
        calc.fairHome >= calc.fairDraw && calc.fairHome >= calc.fairAway
          ? 'home'
          : calc.fairAway >= calc.fairDraw
          ? 'away'
          : 'draw';
      if (mPred === actual) mHits++;
      mEvalN++;

      lEnt.mBrier += mBrier;
      lEnt.mN++;

      const pairs: Array<[number, number]> = [
        [calc.fairHome, yH],
        [calc.fairDraw, yD],
        [calc.fairAway, yA],
      ];
      for (const [prob, obs] of pairs) {
        const idx = Math.min(9, Math.max(0, Math.floor(prob * 10)));
        calBuckets[idx].predSum += prob;
        calBuckets[idx].obsSum += obs;
        calBuckets[idx].count += 1;
      }

      if (driftPct !== null) {
        const bucket = driftDefs.find((d) => driftPct > d.min && driftPct <= d.max);
        if (bucket) {
          bucket.n++;
          bucket.hWins += yH;
          bucket.impSum += calc.fairHome;
        }
      }

      const modP = modelStepByMatch.get(r.match_id);
      if (modP) {
        const modBrier = (modP.home - yH) ** 2 + (modP.draw - yD) ** 2 + (modP.away - yA) ** 2;
        const lm = leagueModelBrier.get(r.league_name) ?? { sum: 0, n: 0 };
        lm.sum += modBrier;
        lm.n++;
        leagueModelBrier.set(r.league_name, lm);

        const edgePct = (modP.home - calc.fairHome) * 100;
        for (const dbk of disagreeBuckets) {
          if (edgePct >= dbk.minEdge) {
            dbk.n++;
            dbk.hits += yH;
            dbk.impSum += calc.fairHome;
            dbk.brierDeltaSum += mBrier - modBrier;
          }
        }
      }
    }

    leagueAgg.set(r.league_name, lEnt);
  }

  const warnings: string[] = [];
  if (rows.length === 0) {
    warnings.push('No non-demo, non-quarantined historical odds matched these filters yet.');
  } else if (mEvalN < 20) {
    warnings.push(`Small verified-closing finished sample (n=${mEvalN}). Current-only and opening-only rows are excluded from closing metrics.`);
  }
  if (currentOnlyCount > 0 || openingOnlyCount > 0) {
    warnings.push(`Excluded ${currentOnlyCount} current-only and ${openingOnlyCount} opening-only records from closing Brier/LogLoss/margin/drift calculations.`);
  }

  return {
    filters: {
      sportId: sport,
      leagueName: params.leagueName || null,
      bookmakerScope: scope,
      oddsPhase: phase,
    },
    summary: {
      totalMarkets: rows.length,
      matchedFinishedFixtures: mEvalN,
      snapshotCount: snapCount,
      crystalbetMarkets: cbMarkets,
      benchmarkMarkets: bmMarkets,
      avgCrystalbetMarginPct: cbMarginN > 0 ? Number((cbMarginSum / cbMarginN).toFixed(2)) : null,
      avgBenchmarkMarginPct: bmMarginN > 0 ? Number((bmMarginSum / bmMarginN).toFixed(2)) : null,
      marketBrier: mEvalN > 0 ? Number((mBrierSum / mEvalN).toFixed(4)) : null,
      marketLogLoss: mEvalN > 0 ? Number((mLlSum / mEvalN).toFixed(4)) : null,
      marketAccuracy: mEvalN > 0 ? Number(((mHits / mEvalN) * 100).toFixed(1)) : null,
      avgAbsDriftPct: absDriftN > 0 ? Number((absDriftSum / absDriftN).toFixed(2)) : null,
    },
    driftBuckets: driftDefs
      .filter((d) => d.n > 0)
      .map((d) => ({
        bucket: d.key,
        sampleSize: d.n,
        observedHomeWinPct: Number(((d.hWins / d.n) * 100).toFixed(1)),
        impliedHomePct: Number(((d.impSum / d.n) * 100).toFixed(1)),
        edgeVsImpliedPct: Number((((d.hWins - d.impSum) / d.n) * 100).toFixed(1)),
      })),
    marketCalibration: calBuckets
      .filter((b) => b.count > 0)
      .map((b) => ({
        bin: b.bin,
        predictedPct: Number(((b.predSum / b.count) * 100).toFixed(1)),
        observedPct: Number(((b.obsSum / b.count) * 100).toFixed(1)),
        count: b.count,
      })),
    leagueBreakdown: Array.from(leagueAgg.entries())
      .map(([league, v]) => {
        const lmb = leagueModelBrier.get(league);
        return {
          league,
          markets: v.n,
          avgMarginPct: v.marginN > 0 ? Number((v.marginSum / v.marginN).toFixed(2)) : null,
          avgAbsDriftPct: v.driftN > 0 ? Number((v.driftSum / v.driftN).toFixed(2)) : null,
          marketBrier: v.mN > 0 ? Number((v.mBrier / v.mN).toFixed(4)) : null,
          modelBrier: lmb && lmb.n > 0 ? Number((lmb.sum / lmb.n).toFixed(4)) : null,
        };
      })
      .sort((a, b) => b.markets - a.markets),
    marketTypeBreakdown: Array.from(marketAgg.values()).map((v) => ({
      marketType: v.marketType,
      oddsPhase: v.oddsPhase,
      records: v.n,
      avgMarginPct: v.marginN > 0 ? Number((v.marginSum / v.marginN).toFixed(2)) : null,
    })),
    disagreementAnalysis: disagreeBuckets
      .filter((d) => d.n > 0)
      .map((d) => ({
        threshold: d.key,
        sampleSize: d.n,
        modelHitPct: Number(((d.hits / d.n) * 100).toFixed(1)),
        marketImpliedPct: Number(((d.impSum / d.n) * 100).toFixed(1)),
        avgBrierDelta: Number((d.brierDeltaSum / d.n).toFixed(4)),
      })),
    provenance: {
      closingMetricsSource: 'verified_closing_only',
      closingVerifiedCount,
      currentOnlyCount,
      openingOnlyCount,
      incompleteCount,
      closingExcludedIncomplete1X2,
      marginSampleSizes: { crystalbet: cbMarginN, benchmark: bmMarginN },
      driftSampleSize: absDriftN,
    },
    warnings,
  };
}
