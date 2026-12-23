// Sport-specific statistical model profiles, market-level evaluators, true CLV, ECE, and Confidence Engine

export type SupportedMarket = '1X2' | 'ML' | 'OU' | 'BTTS' | 'AH' | 'CS';

export type SportModelProfile = {
  sportId: string;
  label: string;
  allowDraw: boolean;
  eloHomeAdv: number;
  eloKFactor: number;
  drawBaseRate: number;
  drawSpreadDenom: number;
  scoringKind: 'goals' | 'points' | 'sets';
  defaultAvgHome: number;
  defaultAvgAway: number;
  defaultOuLine: number;
  defaultAhLine: number;
  maxGoals: number;
  rhoGrid: number[];
  eligibleModels: Array<'elo' | 'poisson' | 'dixon_coles' | 'gaussian' | 'bayesian' | 'gbdt'>;
  supportedMarkets: SupportedMarket[];
  minSamplesForReliability: number;
};

export const SPORT_PROFILES: Record<string, SportModelProfile> = {
  football: {
    sportId: 'football',
    label: 'Football',
    allowDraw: true,
    eloHomeAdv: 65,
    eloKFactor: 24,
    drawBaseRate: 0.275,
    drawSpreadDenom: 145_000,
    scoringKind: 'goals',
    defaultAvgHome: 1.48,
    defaultAvgAway: 1.18,
    defaultOuLine: 2.5,
    defaultAhLine: -0.5,
    maxGoals: 10,
    rhoGrid: [-0.22, -0.16, -0.11, -0.07, -0.03, 0, 0.04],
    eligibleModels: ['elo', 'poisson', 'dixon_coles', 'bayesian', 'gbdt'],
    supportedMarkets: ['1X2', 'OU', 'BTTS', 'AH', 'CS'],
    minSamplesForReliability: 30,
  },
  hockey: {
    sportId: 'hockey',
    label: 'Hockey',
    allowDraw: true,
    eloHomeAdv: 50,
    eloKFactor: 22,
    drawBaseRate: 0.22,
    drawSpreadDenom: 165_000,
    scoringKind: 'goals',
    defaultAvgHome: 2.95,
    defaultAvgAway: 2.55,
    defaultOuLine: 5.5,
    defaultAhLine: -0.5,
    maxGoals: 12,
    rhoGrid: [-0.14, -0.09, -0.05, 0, 0.04],
    eligibleModels: ['elo', 'poisson', 'dixon_coles', 'bayesian', 'gbdt'],
    supportedMarkets: ['1X2', 'OU', 'BTTS', 'AH', 'CS'],
    minSamplesForReliability: 30,
  },
  basketball: {
    sportId: 'basketball',
    label: 'Basketball',
    allowDraw: false,
    eloHomeAdv: 82,
    eloKFactor: 20,
    drawBaseRate: 0,
    drawSpreadDenom: 1,
    scoringKind: 'points',
    defaultAvgHome: 112.5,
    defaultAvgAway: 109.0,
    defaultOuLine: 220.5,
    defaultAhLine: -3.5,
    maxGoals: 0,
    rhoGrid: [0],
    eligibleModels: ['elo', 'gaussian', 'bayesian', 'gbdt'],
    supportedMarkets: ['ML', 'OU', 'AH'],
    minSamplesForReliability: 30,
  },
  tennis: {
    sportId: 'tennis',
    label: 'Tennis',
    allowDraw: false,
    eloHomeAdv: 0,
    eloKFactor: 32,
    drawBaseRate: 0,
    drawSpreadDenom: 1,
    scoringKind: 'sets',
    defaultAvgHome: 1.5,
    defaultAvgAway: 1.1,
    defaultOuLine: 2.5,
    defaultAhLine: -1.5,
    maxGoals: 0,
    rhoGrid: [0],
    eligibleModels: ['elo', 'bayesian', 'gbdt'],
    supportedMarkets: ['ML'],
    minSamplesForReliability: 25,
  },
  handball: {
    sportId: 'handball',
    label: 'Handball',
    allowDraw: true,
    eloHomeAdv: 60,
    eloKFactor: 22,
    drawBaseRate: 0.09,
    drawSpreadDenom: 140_000,
    scoringKind: 'goals',
    defaultAvgHome: 28.5,
    defaultAvgAway: 26.5,
    defaultOuLine: 55.5,
    defaultAhLine: -1.5,
    maxGoals: 0,
    rhoGrid: [0],
    eligibleModels: ['elo', 'gaussian', 'bayesian', 'gbdt'],
    supportedMarkets: ['1X2', 'OU', 'AH'],
    minSamplesForReliability: 25,
  },
  rugby: {
    sportId: 'rugby',
    label: 'Rugby',
    allowDraw: true,
    eloHomeAdv: 70,
    eloKFactor: 22,
    drawBaseRate: 0.04,
    drawSpreadDenom: 150_000,
    scoringKind: 'points',
    defaultAvgHome: 24.0,
    defaultAvgAway: 19.5,
    defaultOuLine: 44.5,
    defaultAhLine: -4.5,
    maxGoals: 0,
    rhoGrid: [0],
    eligibleModels: ['elo', 'gaussian', 'bayesian', 'gbdt'],
    supportedMarkets: ['1X2', 'OU', 'AH'],
    minSamplesForReliability: 25,
  },
};

export function getSportProfile(sportId: string): SportModelProfile {
  const key = sportId.toLowerCase() === 'ice-hockey' ? 'hockey' : sportId.toLowerCase();
  if (SPORT_PROFILES[key]) return SPORT_PROFILES[key];
  return {
    sportId: key,
    label: sportId,
    allowDraw: false,
    eloHomeAdv: 40,
    eloKFactor: 24,
    drawBaseRate: 0,
    drawSpreadDenom: 1,
    scoringKind: 'sets',
    defaultAvgHome: 1.5,
    defaultAvgAway: 1.2,
    defaultOuLine: 2.5,
    defaultAhLine: -0.5,
    maxGoals: 0,
    rhoGrid: [0],
    eligibleModels: ['elo', 'bayesian', 'gbdt'],
    supportedMarkets: ['ML'],
    minSamplesForReliability: 30,
  };
}

// Standard Normal CDF approximation (Abramowitz & Stegun 26.2.17)
export function normalCdf(z: number): number {
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const erf = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

// Basketball / Handball / Rugby Gaussian point-differential & totals model
export function gaussianMarginProbabilities(params: {
  expectedHomePts: number;
  expectedAwayPts: number;
  marginStdDev: number;
  totalStdDev: number;
  ouLine: number;
  ahLine: number;
  allowDraw: boolean;
}) {
  const muDiff = params.expectedHomePts - params.expectedAwayPts;
  const sigma = Math.max(4, params.marginStdDev);
  const muTotal = params.expectedHomePts + params.expectedAwayPts;
  const sigmaTotal = Math.max(5, params.totalStdDev);

  const pDraw = params.allowDraw
    ? Math.max(0.01, normalCdf((0.5 - muDiff) / sigma) - normalCdf((-0.5 - muDiff) / sigma))
    : 0;
  const pHome = 1 - normalCdf(((params.allowDraw ? 0.5 : 0) - muDiff) / sigma);
  const pAway = normalCdf(((params.allowDraw ? -0.5 : 0) - muDiff) / sigma);
  const normSum = pHome + pDraw + pAway || 1;

  const pOver = 1 - normalCdf((params.ouLine - muTotal) / sigmaTotal);
  const pAhHomeCover = 1 - normalCdf((-params.ahLine - muDiff) / sigma);

  return {
    home: pHome / normSum,
    draw: pDraw / normSum,
    away: pAway / normSum,
    over: Math.max(0.001, Math.min(0.999, pOver)),
    under: Math.max(0.001, Math.min(0.999, 1 - pOver)),
    ahHomeCover: Math.max(0.001, Math.min(0.999, pAhHomeCover)),
  };
}

// Compute full bivariate scoreline matrix (for Correct Score, O/U, BTTS, Asian Handicap)
export function buildBivariateScoreMatrix(
  lambdaHome: number,
  lambdaAway: number,
  maxGoals: number,
  rho: number
): number[][] {
  const safeH = Math.max(0.15, Math.min(7.0, lambdaHome));
  const safeA = Math.max(0.15, Math.min(7.0, lambdaAway));
  const pmf = (lam: number) => {
    const arr = [Math.exp(-lam)];
    for (let k = 1; k <= maxGoals; k++) arr[k] = (arr[k - 1] * lam) / k;
    return arr;
  };
  const hp = pmf(safeH);
  const ap = pmf(safeA);

  const tau = (x: number, y: number) => {
    if (x === 0 && y === 0) return Math.max(0.05, 1 - safeH * safeA * rho);
    if (x === 0 && y === 1) return Math.max(0.05, 1 + safeH * rho);
    if (x === 1 && y === 0) return Math.max(0.05, 1 + safeA * rho);
    if (x === 1 && y === 1) return Math.max(0.05, 1 - rho);
    return 1;
  };

  let sum = 0;
  const mat: number[][] = [];
  for (let i = 0; i <= maxGoals; i++) {
    const row: number[] = [];
    for (let j = 0; j <= maxGoals; j++) {
      const p = hp[i] * ap[j] * (i <= 1 && j <= 1 ? tau(i, j) : 1);
      row.push(p);
      sum += p;
    }
    mat.push(row);
  }
  const inv = sum > 0 ? 1 / sum : 1;
  for (let i = 0; i <= maxGoals; i++) {
    for (let j = 0; j <= maxGoals; j++) {
      mat[i][j] *= inv;
    }
  }
  return mat;
}

function evalSingleAhLine(
  mat: number[][],
  line: number
): { win: number; push: number; loss: number } {
  const EPS = 1e-9;
  let win = 0,
    push = 0,
    loss = 0;
  for (let i = 0; i < mat.length; i++) {
    for (let j = 0; j < mat[i].length; j++) {
      const p = mat[i][j];
      const diff = i - j + line;
      if (diff > EPS) win += p;
      else if (diff < -EPS) loss += p;
      else push += p;
    }
  }
  return { win, push, loss };
}

function evalSingleOuLine(
  mat: number[][],
  line: number
): { over: number; push: number; under: number } {
  const EPS = 1e-9;
  let over = 0,
    push = 0,
    under = 0;
  for (let i = 0; i < mat.length; i++) {
    for (let j = 0; j < mat[i].length; j++) {
      const p = mat[i][j];
      const diff = i + j - line;
      if (diff > EPS) over += p;
      else if (diff < -EPS) under += p;
      else push += p;
    }
  }
  return { over, push, under };
}

function isQuarterLine(line: number): boolean {
  const q = Math.round(line * 4);
  return Math.abs(line * 4 - q) < 1e-6 && Math.abs(q % 2) === 1;
}

export function extractMarketsFromMatrix(
  mat: number[][],
  ouLine: number,
  ahLine: number
): {
  home: number;
  draw: number;
  away: number;
  over: number;
  under: number;
  ouPush: number;
  bttsYes: number;
  bttsNo: number;
  ahHome: number;
  ahAway: number;
  ahPush: number;
  topScores: Array<{ score: string; prob: number }>;
} {
  let home = 0,
    draw = 0,
    away = 0,
    bttsYes = 0;
  const scores: Array<{ score: string; prob: number }> = [];

  for (let i = 0; i < mat.length; i++) {
    for (let j = 0; j < mat[i].length; j++) {
      const p = mat[i][j];
      if (i > j) home += p;
      else if (i === j) draw += p;
      else away += p;
      if (i >= 1 && j >= 1) bttsYes += p;
      if (i <= 5 && j <= 5) scores.push({ score: `${i}-${j}`, prob: p });
    }
  }

  // Exact Asian Handicap handling for integer (push), half-line, and quarter-line (.25/.75) split-stake lines
  const ahSplit = isQuarterLine(ahLine)
    ? (() => {
        const l1 = evalSingleAhLine(mat, ahLine - 0.25);
        const l2 = evalSingleAhLine(mat, ahLine + 0.25);
        return {
          win: 0.5 * (l1.win + l2.win),
          push: 0.5 * (l1.push + l2.push),
          loss: 0.5 * (l1.loss + l2.loss),
        };
      })()
    : evalSingleAhLine(mat, ahLine);
  const ahDenom = Math.max(1e-9, ahSplit.win + ahSplit.loss);
  const ahHomeCond = Math.max(0, Math.min(1, ahSplit.win / ahDenom));

  // Exact Over/Under handling for integer (push), half-line, and quarter-line (.25/.75) split-stake totals
  const ouSplit = isQuarterLine(ouLine)
    ? (() => {
        const l1 = evalSingleOuLine(mat, ouLine - 0.25);
        const l2 = evalSingleOuLine(mat, ouLine + 0.25);
        return {
          over: 0.5 * (l1.over + l2.over),
          push: 0.5 * (l1.push + l2.push),
          under: 0.5 * (l1.under + l2.under),
        };
      })()
    : evalSingleOuLine(mat, ouLine);
  const ouDenom = Math.max(1e-9, ouSplit.over + ouSplit.under);
  const overCond = Math.max(0, Math.min(1, ouSplit.over / ouDenom));

  scores.sort((a, b) => b.prob - a.prob);

  return {
    home,
    draw,
    away,
    over: overCond,
    under: Math.max(0, Math.min(1, 1 - overCond)),
    ouPush: Number(ouSplit.push.toFixed(6)),
    bttsYes,
    bttsNo: Math.max(0, 1 - bttsYes),
    ahHome: ahHomeCond,
    ahAway: Math.max(0, Math.min(1, 1 - ahHomeCond)),
    ahPush: Number(ahSplit.push.toFixed(6)),
    topScores: scores.slice(0, 8).map((s) => ({
      score: s.score,
      prob: Number((s.prob * 100).toFixed(2)),
    })),
  };
}

// Expected Calibration Error (weighted mean |predicted - observed| across bins)
export function computeExpectedCalibrationError(
  bins: Array<{ predictedPct: number; observedPct: number; count: number }>
): number | null {
  const total = bins.reduce((acc, b) => acc + b.count, 0);
  if (total <= 0) return null;
  const ece =
    bins.reduce((acc, b) => acc + (b.count / total) * Math.abs(b.predictedPct - b.observedPct), 0) /
    100;
  return Number(ece.toFixed(4));
}

// True Closing Line Value (CLV): compares Opening/Taken odds vs de-vigged Closing Fair odds
// Positive CLV means opening price beat the efficient closing fair probability
export function computeTrueClv(params: {
  openingOdds: number | null | undefined;
  closingFairProb: number | null | undefined;
}): { clvPct: number | null; clvProbDiffPct: number | null } {
  const o = params.openingOdds;
  const pClose = params.closingFairProb;
  if (!o || !pClose || o <= 1 || pClose <= 0 || pClose >= 1) {
    return { clvPct: null, clvProbDiffPct: null };
  }
  const fairClosingOdds = 1 / pClose;
  const clvPct = ((o / fairClosingOdds) - 1) * 100;
  const clvProbDiffPct = (pClose - 1 / o) * 100;
  return {
    clvPct: Number(clvPct.toFixed(2)),
    clvProbDiffPct: Number(clvProbDiffPct.toFixed(2)),
  };
}

export interface MarketOddsLegSet {
  home: number | null | undefined;
  draw?: number | null | undefined;
  away: number | null | undefined;
  at: string | null | undefined;
}

export interface MarketTrueClvResult {
  valid: boolean;
  reason?: string;
  outcome: 'home' | 'draw' | 'away';
  openingOdds: number | null;
  closingOdds: number | null;
  openingFairProb: number | null;
  closingFairProb: number | null;
  openingMarginPct: number | null;
  closingMarginPct: number | null;
  clvPct: number | null;       // (openingOdds / fairClosingOdds - 1) * 100
  fairClvPct: number | null;   // (closingFairProb / openingFairProb - 1) * 100
  clvProbDiffPct: number | null; // (closingFairProb - openingFairProb) * 100
}

function isValidDecimalOdd(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 1.0 && v < 1000.0;
}

function devigLegSet(
  marketType: '1X2' | 'ML',
  odds: MarketOddsLegSet
): { home: number; draw: number; away: number; marginPct: number } | null {
  if (!isValidDecimalOdd(odds.home) || !isValidDecimalOdd(odds.away)) return null;
  if (marketType === '1X2') {
    if (!isValidDecimalOdd(odds.draw)) return null;
    const ih = 1 / odds.home;
    const id = 1 / odds.draw;
    const ia = 1 / odds.away;
    const sum = ih + id + ia;
    if (!Number.isFinite(sum) || sum <= 0) return null;
    return {
      home: ih / sum,
      draw: id / sum,
      away: ia / sum,
      marginPct: Number(((sum - 1) * 100).toFixed(2)),
    };
  }
  const ih = 1 / odds.home;
  const ia = 1 / odds.away;
  const sum = ih + ia;
  if (!Number.isFinite(sum) || sum <= 0) return null;
  return {
    home: ih / sum,
    draw: 0,
    away: ia / sum,
    marginPct: Number(((sum - 1) * 100).toFixed(2)),
  };
}

// Compute unbiased True CLV for Home, Draw, OR Away with strict completeness checks and margin removal on BOTH opening and closing odds
export function computeMarketTrueClv(params: {
  marketType: '1X2' | 'ML';
  outcome: 'home' | 'draw' | 'away';
  opening: MarketOddsLegSet;
  closing: MarketOddsLegSet;
}): MarketTrueClvResult {
  const empty = (reason: string): MarketTrueClvResult => ({
    valid: false,
    reason,
    outcome: params.outcome,
    openingOdds: null,
    closingOdds: null,
    openingFairProb: null,
    closingFairProb: null,
    openingMarginPct: null,
    closingMarginPct: null,
    clvPct: null,
    fairClvPct: null,
    clvProbDiffPct: null,
  });

  if (params.marketType === 'ML' && params.outcome === 'draw') {
    return empty('Draw outcome is invalid for 2-way ML market.');
  }
  if (!params.opening.at || !params.closing.at) {
    return empty('Both opening_at and closing_at timestamps are required.');
  }
  const openMs = Date.parse(params.opening.at);
  const closeMs = Date.parse(params.closing.at);
  if (!Number.isFinite(openMs) || !Number.isFinite(closeMs)) {
    return empty('Invalid opening_at or closing_at ISO timestamp.');
  }
  if (closeMs < openMs) {
    return empty('closing_at cannot precede opening_at.');
  }

  const openFair = devigLegSet(params.marketType, params.opening);
  if (!openFair) {
    return empty(`Incomplete or invalid opening odds for ${params.marketType}.`);
  }
  const closeFair = devigLegSet(params.marketType, params.closing);
  if (!closeFair) {
    return empty(`Incomplete or invalid closing odds for ${params.marketType}.`);
  }

  const openOdd =
    params.outcome === 'home'
      ? (params.opening.home as number)
      : params.outcome === 'draw'
      ? (params.opening.draw as number)
      : (params.opening.away as number);
  const closeOdd =
    params.outcome === 'home'
      ? (params.closing.home as number)
      : params.outcome === 'draw'
      ? (params.closing.draw as number)
      : (params.closing.away as number);
  const pOpen =
    params.outcome === 'home'
      ? openFair.home
      : params.outcome === 'draw'
      ? openFair.draw
      : openFair.away;
  const pClose =
    params.outcome === 'home'
      ? closeFair.home
      : params.outcome === 'draw'
      ? closeFair.draw
      : closeFair.away;

  if (pOpen <= 0 || pOpen >= 1 || pClose <= 0 || pClose >= 1) {
    return empty('De-vigged fair probability out of bounds.');
  }

  const priceClv = computeTrueClv({ openingOdds: openOdd, closingFairProb: pClose });
  const fairClvPct = ((pClose / pOpen) - 1) * 100;
  const clvProbDiffPct = (pClose - pOpen) * 100;

  return {
    valid: true,
    outcome: params.outcome,
    openingOdds: openOdd,
    closingOdds: closeOdd,
    openingFairProb: Number(pOpen.toFixed(6)),
    closingFairProb: Number(pClose.toFixed(6)),
    openingMarginPct: openFair.marginPct,
    closingMarginPct: closeFair.marginPct,
    clvPct: priceClv.clvPct,
    fairClvPct: Number(fairClvPct.toFixed(2)),
    clvProbDiffPct: Number(clvProbDiffPct.toFixed(2)),
  };
}

// Multi-factor Confidence Engine returning explicit Low / Medium / High category + numeric score
export interface ConfidenceAssessment {
  level: 'Low' | 'Medium' | 'High';
  score: number; // 0..100
  factors: Array<{ factor: string; score: number; weight: number; note: string }>;
  reasons: string[];
  disclaimer: string;
}

export function assessConfidence(params: {
  modelAgreementPct: number;
  minTeamMatches: number;
  totalSportMatches: number;
  dataQualityScore: number;
  historicalEce: number | null;
  marketDivergencePp: number | null; // |modelHome - marketFairHome| in pct pts
  bayesianCredibleWidthPct: number;
  usingLearnedWeights: boolean;
}): ConfidenceAssessment {
  // 1. Model agreement (25%)
  const agreementScore = Math.max(0, Math.min(100, params.modelAgreementPct));

  // 2. Historical sample size (20%)
  const teamSampleScore = Math.min(100, (params.minTeamMatches / 20) * 100);
  const sportSampleScore = Math.min(100, (params.totalSportMatches / 120) * 100);
  const sampleScore = Math.round(0.65 * teamSampleScore + 0.35 * sportSampleScore);

  // 3. Data quality (15%)
  const dqScore = Math.max(0, Math.min(100, params.dataQualityScore));

  // 4. Historical calibration / ECE (15%)
  // ECE <= 0.03 => 95+, ECE = 0.08 => 60, ECE >= 0.15 => 15
  const calScore =
    params.historicalEce === null
      ? 40
      : Math.round(Math.max(10, Math.min(100, 100 - params.historicalEce * 550)));

  // 5. Market divergence check (10%): extreme disagreement lowers confidence (potential missing info/lineup shock)
  const marketScore =
    params.marketDivergencePp === null
      ? 50
      : params.marketDivergencePp <= 4
      ? 90
      : params.marketDivergencePp <= 9
      ? 72
      : params.marketDivergencePp <= 15
      ? 48
      : 28;

  // 6. Posterior / Bayesian uncertainty (15%)
  // Credible width <= 15pp => 95, 25pp => 60, 40pp+ => 20
  const uncScore = Math.round(
    Math.max(15, Math.min(100, 100 - Math.max(0, params.bayesianCredibleWidthPct - 12) * 2.8))
  );

  const rawScore =
    0.25 * agreementScore +
    0.2 * sampleScore +
    0.15 * dqScore +
    0.15 * calScore +
    0.1 * marketScore +
    0.15 * uncScore;

  const adjusted = params.usingLearnedWeights ? rawScore : rawScore * 0.92;
  const score = Number(Math.max(0, Math.min(100, adjusted)).toFixed(1));

  const level: 'Low' | 'Medium' | 'High' =
    score >= 74 && params.minTeamMatches >= 12 && params.totalSportMatches >= 50
      ? 'High'
      : score >= 52 && params.minTeamMatches >= 5
      ? 'Medium'
      : 'Low';

  const reasons: string[] = [];
  if (params.minTeamMatches < 10) {
    reasons.push(`Limited team history (${params.minTeamMatches} finished matches min) increases rating uncertainty.`);
  }
  if (params.modelAgreementPct < 65) {
    reasons.push(`Models diverge noticeably (${params.modelAgreementPct}% agreement).`);
  }
  if (params.historicalEce === null) {
    reasons.push('No out-of-sample calibration history saved yet for this sport.');
  } else if (params.historicalEce > 0.08) {
    reasons.push(`Elevated historical calibration error (ECE ${(params.historicalEce * 100).toFixed(1)}%).`);
  }
  if (params.marketDivergencePp !== null && params.marketDivergencePp > 10) {
    reasons.push(`Large divergence vs de-vigged market (${params.marketDivergencePp.toFixed(1)} pp) may reflect unmodeled news/injuries.`);
  }
  if (!params.usingLearnedWeights) {
    reasons.push('Ensemble weights are not yet validated via chronological backtesting.');
  }
  if (params.dataQualityScore < 60) {
    reasons.push(`Underlying dataset quality score is ${params.dataQualityScore}/100.`);
  }

  return {
    level,
    score,
    factors: [
      {
        factor: 'Model Agreement',
        score: Math.round(agreementScore),
        weight: 25,
        note: `${params.modelAgreementPct}% consensus across active models`,
      },
      {
        factor: 'Historical Sample Size',
        score: sampleScore,
        weight: 20,
        note: `Min ${params.minTeamMatches} team games · ${params.totalSportMatches} sport games`,
      },
      {
        factor: 'Data Quality',
        score: Math.round(dqScore),
        weight: 15,
        note: `SQLite audit quality score ${dqScore}/100`,
      },
      {
        factor: 'Calibration (ECE)',
        score: calScore,
        weight: 15,
        note: params.historicalEce !== null ? `ECE ${(params.historicalEce * 100).toFixed(2)}%` : 'Unvalidated yet',
      },
      {
        factor: 'Market Alignment',
        score: marketScore,
        weight: 10,
        note:
          params.marketDivergencePp !== null
            ? `${params.marketDivergencePp.toFixed(1)} pp diff vs de-vigged market`
            : 'No verified closing/current odds',
      },
      {
        factor: 'Bayesian Certainty',
        score: uncScore,
        weight: 15,
        note: `95% credible width ±${params.bayesianCredibleWidthPct} pp`,
      },
    ],
    reasons,
    disclaimer:
      'Confidence reflects historical data depth, calibration, and model consensus — never a guaranteed probability or promise of profit.',
  };
}
