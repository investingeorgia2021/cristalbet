import { randomUUID } from 'node:crypto';
import { db } from './db.ts';

// ---------------- Exact Settlement Math (Win / Loss / Push / Void / Half-Win / Half-Loss + Commission) ----------------
export type SettlementOutcome = 'win' | 'loss' | 'push' | 'void' | 'half_win' | 'half_loss';

export function settleSelectionProfit(params: {
  stake: number;
  odds: number;
  outcome: SettlementOutcome;
  commissionPct?: number; // e.g., 2 for 2% exchange commission on net winning profit only
}): number {
  if (!Number.isFinite(params.stake) || params.stake < 0) {
    throw new RangeError('stake must be a finite non-negative number.');
  }
  if (!Number.isFinite(params.odds) || params.odds <= 1) {
    throw new RangeError('odds must be a finite decimal value greater than 1.0.');
  }
  const commPct = params.commissionPct ?? 0;
  if (!Number.isFinite(commPct) || commPct < 0 || commPct >= 50) {
    throw new RangeError('commissionPct must be a finite number in [0, 50).');
  }
  const stake = params.stake;
  const odds = params.odds;
  const comm = commPct / 100;

  if (params.outcome === 'push' || params.outcome === 'void') return 0;
  if (params.outcome === 'loss') return Number((-stake).toFixed(4));
  if (params.outcome === 'half_loss') return Number((-0.5 * stake).toFixed(4));
  const grossWin = stake * (odds - 1);
  if (params.outcome === 'half_win') {
    return Number((0.5 * grossWin * (1 - comm)).toFixed(4));
  }
  return Number((grossWin * (1 - comm)).toFixed(4));
}

// Evaluate Asian Handicap settlement outcome including exact integer push and quarter-line half-win/half-loss
export function resolveAsianHandicapOutcome(
  homeScore: number,
  awayScore: number,
  ahLine: number,
  side: 'home' | 'away'
): SettlementOutcome {
  const EPS = 1e-9;
  const evalSingle = (line: number): -1 | 0 | 1 => {
    const diff = homeScore - awayScore + line;
    const signed = side === 'home' ? diff : -diff;
    if (signed > EPS) return 1;
    if (signed < -EPS) return -1;
    return 0;
  };
  const q = Math.round(ahLine * 4);
  if (Math.abs(ahLine * 4 - q) < 1e-6 && Math.abs(q % 2) === 1) {
    const s = evalSingle(ahLine - 0.25) + evalSingle(ahLine + 0.25);
    if (s === 2) return 'win';
    if (s === 1) return 'half_win';
    if (s === 0) return 'push';
    if (s === -1) return 'half_loss';
    return 'loss';
  }
  const s = evalSingle(ahLine);
  return s === 1 ? 'win' : s === 0 ? 'push' : 'loss';
}

// ---------------- Uncertainty & No-Bet Engine ----------------
export type RecommendationDecision =
  | 'HIGH CONFIDENCE'
  | 'MEDIUM CONFIDENCE'
  | 'LOW CONFIDENCE'
  | 'INSUFFICIENT DATA'
  | 'NO BET';

export interface UncertaintyDecisionResult {
  decision: RecommendationDecision;
  score: number;
  reasons: string[];
  disclaimer: string;
}

export function evaluateRecommendationDecision(params: {
  sampleSize: number;
  minTeamMatches: number;
  modelAgreementPct: number;
  dataQualityScore: number;
  calibrationEce: number | null;
  marketMarginPct: number | null;
  oddsVerified: boolean;
  bayesianCredibleWidthPct: number;
  expectedValuePct: number | null;
  liquidityScore?: number | null; // optional 0..100 when available
}): UncertaintyDecisionResult {
  const reasons: string[] = [];

  if (params.sampleSize < 25 || params.minTeamMatches < 5) {
    reasons.push(
      `Insufficient historical depth (sport n=${params.sampleSize}, min team games=${params.minTeamMatches}).`
    );
    return {
      decision: 'INSUFFICIENT DATA',
      score: 0,
      reasons,
      disclaimer:
        'Analytical classification only — never a guaranteed outcome or betting instruction.',
    };
  }

  let hardNoBet = false;
  if (params.dataQualityScore < 45) {
    reasons.push(`Data quality too low (${params.dataQualityScore}/100).`);
    hardNoBet = true;
  }
  if (params.modelAgreementPct < 52) {
    reasons.push(`Severe model disagreement (${params.modelAgreementPct}% consensus).`);
    hardNoBet = true;
  }
  if (params.calibrationEce !== null && params.calibrationEce > 0.14) {
    reasons.push(`Poor historical calibration (ECE ${(params.calibrationEce * 100).toFixed(1)}%).`);
    hardNoBet = true;
  }
  if (params.marketMarginPct !== null && params.marketMarginPct > 12) {
    reasons.push(`Excessive bookmaker margin (${params.marketMarginPct.toFixed(1)}%).`);
    hardNoBet = true;
  }
  if (params.bayesianCredibleWidthPct > 35) {
    reasons.push(`Very wide posterior uncertainty (±${params.bayesianCredibleWidthPct.toFixed(1)} pp).`);
    hardNoBet = true;
  }
  if (params.expectedValuePct !== null && params.expectedValuePct <= 0) {
    reasons.push(`Non-positive analytical expected value (${params.expectedValuePct.toFixed(2)}%).`);
    hardNoBet = true;
  }
  if (params.liquidityScore !== undefined && params.liquidityScore !== null && params.liquidityScore < 25) {
    reasons.push(`Low market liquidity score (${params.liquidityScore}/100).`);
    hardNoBet = true;
  }
  if (!params.oddsVerified) {
    reasons.push('Closing/opening market odds provenance is unverified.');
  }

  const calScore =
    params.calibrationEce === null ? 45 : Math.max(10, Math.min(100, 100 - params.calibrationEce * 550));
  const uncScore = Math.max(10, Math.min(100, 100 - Math.max(0, params.bayesianCredibleWidthPct - 10) * 2.8));
  const marginScore =
    params.marketMarginPct === null ? 55 : Math.max(10, Math.min(100, 100 - Math.max(0, params.marketMarginPct - 2) * 8));
  const oddsScore = params.oddsVerified ? 85 : 35;

  const score = Number(
    (
      0.25 * Math.max(0, Math.min(100, params.modelAgreementPct)) +
      0.2 * Math.max(0, Math.min(100, params.dataQualityScore)) +
      0.2 * calScore +
      0.15 * uncScore +
      0.1 * marginScore +
      0.1 * oddsScore
    ).toFixed(1)
  );

  if (hardNoBet) {
    return {
      decision: 'NO BET',
      score,
      reasons,
      disclaimer:
        'Analytical classification only — NO BET indicates high uncertainty, weak quality, or non-positive analytical edge.',
    };
  }

  const decision: RecommendationDecision =
    score >= 76 && params.minTeamMatches >= 12 && params.oddsVerified
      ? 'HIGH CONFIDENCE'
      : score >= 56
      ? 'MEDIUM CONFIDENCE'
      : 'LOW CONFIDENCE';

  return {
    decision,
    score,
    reasons,
    disclaimer:
      'Confidence reflects historical data depth, calibration, and model consensus — never a guarantee of profit.',
  };
}

// ---------------- Analytical Risk Engine (Strict Input Validation — Zero Silent Clamping) ----------------
export interface RiskAnalyticsOutput {
  probability: number;
  odds: number;
  expectedValuePct: number;
  fullKellyFraction: number;
  fractionalKellyFraction: number;
  recommendedExposurePct: number;
  maxExposureCapPct: number;
  returnVariance: number;
  returnStdDev: number;
  estimatedDrawdownPct: number;
  riskOfRuinPct: number;
  ev: {
    perUnit: number;
    pct: number;
  };
  kelly: {
    fullFraction: number;
    fractionalFraction: number;
    multiplier: number;
    recommendedExposurePct: number;
    maxExposureCapPct: number;
  };
  variance: {
    returnVariance: number;
    returnStdDev: number;
  };
  drawdown: {
    estimated95PctOver30Positions: number;
    horizonPositions: 30;
    assumption: string;
  };
  riskOfRuin: {
    pct: number;
    isApproximate: true;
    model: 'approximate_simplified_gamblers_ruin';
    assumptions: string[];
    limitations: string[];
  };
  disclaimer: string;
}

export function computeRiskAnalytics(params: {
  probability: number; // strictly in (0, 1)
  odds: number; // strictly in (1.01, 1000]
  kellyMultiplier?: number; // strictly in (0, 1], default 0.25
  maxExposureCapPct?: number; // strictly in (0, 25], default 5
  bankrollUnits?: number; // strictly in [1, 100000], default 100
  commissionPct?: number; // strictly in [0, 50), default 0
}): RiskAnalyticsOutput {
  if (!Number.isFinite(params.probability) || params.probability <= 0 || params.probability >= 1) {
    throw new RangeError('probability must be a finite number strictly between 0 and 1.');
  }
  if (!Number.isFinite(params.odds) || params.odds <= 1.01 || params.odds > 1000) {
    throw new RangeError('odds must be a finite decimal value strictly greater than 1.01 and at most 1000.');
  }

  const mult = params.kellyMultiplier ?? 0.25;
  if (!Number.isFinite(mult) || mult <= 0 || mult > 1) {
    throw new RangeError('kellyMultiplier must be a finite number in (0, 1].');
  }

  const maxCapPct = params.maxExposureCapPct ?? 5;
  if (!Number.isFinite(maxCapPct) || maxCapPct <= 0 || maxCapPct > 25) {
    throw new RangeError('maxExposureCapPct must be a finite number in (0, 25].');
  }

  const units = params.bankrollUnits ?? 100;
  if (!Number.isFinite(units) || units < 1 || units > 100000) {
    throw new RangeError('bankrollUnits must be a finite number in [1, 100000].');
  }

  const commPct = params.commissionPct ?? 0;
  if (!Number.isFinite(commPct) || commPct < 0 || commPct >= 50) {
    throw new RangeError('commissionPct must be a finite number in [0, 50).');
  }

  const p = params.probability;
  const rawOdds = params.odds;
  const comm = commPct / 100;
  const b = (rawOdds - 1) * (1 - comm); // net payout multiple per unit staked
  const q = 1 - p;

  const evPerUnit = p * b - q;
  const fullKelly = Math.max(0, (b * p - q) / b);
  const fractionalKelly = fullKelly * mult;
  const recommendedExposurePct = Math.min(maxCapPct, fractionalKelly * 100);

  // Per-unit return variance: E[R^2] - E[R]^2
  const variance = p * (b - evPerUnit) ** 2 + q * (-1 - evPerUnit) ** 2;
  const stdDev = Math.sqrt(Math.max(0, variance));

  // APPROXIMATE Risk of Ruin bound (simplified fixed-unit gambler's ruin formula — NOT exact for proportional/Kelly staking)
  let riskOfRuin = 1.0;
  if (evPerUnit > 0 && stdDev > 0) {
    const edgeNorm = Math.min(0.95, evPerUnit / stdDev);
    const ratio = (1 - edgeNorm) / (1 + edgeNorm);
    const effectiveUnits = Math.min(units, 40);
    riskOfRuin = Math.max(0, Math.min(1, ratio ** effectiveUnits));
  }

  // Approximate 95% short-run drawdown bound over 30 independent positions at recommendedExposurePct
  const f = recommendedExposurePct / 100;
  const estDdPct = Math.min(100, Math.max(0, (1.645 * stdDev * Math.sqrt(30) - 30 * evPerUnit) * f * 100));

  const evPct = Number((evPerUnit * 100).toFixed(2));
  const fullK = Number(fullKelly.toFixed(4));
  const fracK = Number(fractionalKelly.toFixed(4));
  const recExp = Number(recommendedExposurePct.toFixed(2));
  const varR = Number(variance.toFixed(4));
  const stdR = Number(stdDev.toFixed(4));
  const ddR = Number(estDdPct.toFixed(2));
  const rorPct = Number((riskOfRuin * 100).toFixed(2));

  return {
    probability: Number(p.toFixed(4)),
    odds: Number(rawOdds.toFixed(3)),
    expectedValuePct: evPct,
    fullKellyFraction: fullK,
    fractionalKellyFraction: fracK,
    recommendedExposurePct: recExp,
    maxExposureCapPct: Number(maxCapPct.toFixed(2)),
    returnVariance: varR,
    returnStdDev: stdR,
    estimatedDrawdownPct: ddR,
    riskOfRuinPct: rorPct,
    ev: {
      perUnit: Number(evPerUnit.toFixed(4)),
      pct: evPct,
    },
    kelly: {
      fullFraction: fullK,
      fractionalFraction: fracK,
      multiplier: Number(mult.toFixed(4)),
      recommendedExposurePct: recExp,
      maxExposureCapPct: Number(maxCapPct.toFixed(2)),
    },
    variance: {
      returnVariance: varR,
      returnStdDev: stdR,
    },
    drawdown: {
      estimated95PctOver30Positions: ddR,
      horizonPositions: 30,
      assumption: 'Normal approximation assuming 30 independent identical binary positions at fixed exposure fraction.',
    },
    riskOfRuin: {
      pct: rorPct,
      isApproximate: true,
      model: 'approximate_simplified_gamblers_ruin',
      assumptions: [
        'Independent and identically distributed (i.i.d.) outcomes.',
        'True probability equals the supplied model probability with zero estimation error.',
        'Constant edge-to-standard-deviation ratio capped at effective horizon <= 40 units.',
      ],
      limitations: [
        'Not an exact formula for correlated events, variable odds, or dynamic fractional Kelly bankroll resizing.',
        'Model calibration error and parameter uncertainty can materially increase actual ruin risk.',
      ],
    },
    disclaimer:
      'Purely analytical statistical risk simulation. Does not link to accounts, place wagers, or guarantee positive returns.',
  };
}

// ---------------- Model Drift Detection (PSI + ΔLogLoss + ΔBrier) ----------------
export function computePsi(baselineProbs: number[], recentProbs: number[]): number | null {
  if (baselineProbs.length < 15 || recentProbs.length < 15) return null;
  const EPS = 1e-4;
  const countBins = (arr: number[]) => {
    const bins = new Array(10).fill(0);
    for (const p of arr) {
      const idx = Math.min(9, Math.max(0, Math.floor(Math.max(0, Math.min(0.9999, p)) * 10)));
      bins[idx]++;
    }
    return bins.map((c) => Math.max(EPS, c / arr.length));
  };
  const bP = countBins(baselineProbs);
  const rP = countBins(recentProbs);
  let psi = 0;
  for (let i = 0; i < 10; i++) {
    psi += (rP[i] - bP[i]) * Math.log(rP[i] / bP[i]);
  }
  return Number(Math.max(0, psi).toFixed(4));
}

export function detectAndRecordModelDrift(params: {
  sportId: string;
  modelVersionTag: string | null;
  baselineLogLoss: number | null;
  recentLogLoss: number | null;
  baselineBrier: number | null;
  recentBrier: number | null;
  baselineProbs: number[];
  recentProbs: number[];
  persist?: boolean;
}) {
  const n = params.recentProbs.length;
  const psi = computePsi(params.baselineProbs, params.recentProbs);
  const deltaLl =
    params.baselineLogLoss !== null && params.recentLogLoss !== null
      ? Number((params.recentLogLoss - params.baselineLogLoss).toFixed(4))
      : null;

  let status: 'ok' | 'warning' | 'drift_detected' | 'insufficient_data' = 'insufficient_data';
  if (n >= 15 && params.baselineProbs.length >= 15 && (psi !== null || deltaLl !== null)) {
    if ((psi !== null && psi >= 0.25) || (deltaLl !== null && deltaLl >= 0.08)) {
      status = 'drift_detected';
    } else if ((psi !== null && psi >= 0.12) || (deltaLl !== null && deltaLl >= 0.035)) {
      status = 'warning';
    } else {
      status = 'ok';
    }
  }

  const recordId = params.persist ? randomUUID() : null;
  if (params.persist && recordId) {
    db.prepare(`
      INSERT INTO model_drift_events(
        id, sport_id, model_version_tag, status,
        baseline_log_loss, recent_log_loss, delta_log_loss,
        baseline_brier, recent_brier, psi_score, sample_size, details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      recordId,
      params.sportId,
      params.modelVersionTag,
      status,
      params.baselineLogLoss,
      params.recentLogLoss,
      deltaLl,
      params.baselineBrier,
      params.recentBrier,
      psi,
      n,
      JSON.stringify({ baselineCount: params.baselineProbs.length, recentCount: n })
    );
  }

  return {
    id: recordId,
    sportId: params.sportId,
    modelVersionTag: params.modelVersionTag,
    status,
    baselineLogLoss: params.baselineLogLoss,
    recentLogLoss: params.recentLogLoss,
    deltaLogLoss: deltaLl,
    baselineBrier: params.baselineBrier,
    recentBrier: params.recentBrier,
    psiScore: psi,
    sampleSize: n,
  };
}
