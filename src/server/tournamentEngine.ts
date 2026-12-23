import { randomUUID } from 'node:crypto';
import { db } from './db.ts';
import {
  applyCalibrator,
  evaluateBinaryCalibration,
  fitBetaCalibrator,
  fitIsotonicCalibrator,
  fitPlattScaler,
  type CalibrationPoint,
} from './calibrationEngine.ts';
import { isAvailableAtAsOf, parseTimestampMs } from './featureEngine.ts';
import {
  evaluateSportSpecificModels,
  runMonteCarloSimulation,
  sortMatchesChronologically,
} from './predictiveEngine.ts';
import { analyzeOddsIntelligence } from './oddsIntelligence.ts';

function round4(v: number): number {
  return Number(v.toFixed(4));
}

function clampProb(p: number): number {
  return Math.max(1e-5, Math.min(1 - 1e-5, p));
}

function multiLogLoss(probs: [number, number, number], actual: 0 | 1 | 2): number {
  return -Math.log(clampProb(probs[actual]));
}

function multiBrier(probs: [number, number, number], actual: 0 | 1 | 2): number {
  const y = [actual === 0 ? 1 : 0, actual === 1 ? 1 : 0, actual === 2 ? 1 : 0];
  return (probs[0] - y[0]) ** 2 + (probs[1] - y[1]) ** 2 + (probs[2] - y[2]) ** 2;
}

// Lanczos log-gamma approximation for exact Student-t CDF via regularized incomplete beta
function logGamma(z: number): number {
  const coeffs = [
    676.5203681218851, -1259.1392167224028, 771.32342877765313,
    -176.61502916214059, 12.507343278686905, -0.13857109526572012,
    9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const zm1 = z - 1;
  let x = 0.99999999999980993;
  for (let i = 0; i < coeffs.length; i++) {
    x += coeffs[i] / (zm1 + i + 1);
  }
  const t = zm1 + coeffs.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm1 + 0.5) * Math.log(t) - t + Math.log(x);
}

function betaContinuedFraction(a: number, b: number, x: number): number {
  const maxIter = 200;
  const eps = 3e-12;
  const fpMin = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpMin) d = fpMin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    h *= d * c;

    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

function regularizedIncompleteBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x)
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betaContinuedFraction(a, b, x)) / a;
  }
  return 1 - (bt * betaContinuedFraction(b, a, 1 - x)) / b;
}

/**
 * Exact two-sided p-value from the Student-t distribution with `df` degrees of freedom.
 * Uses I_x(df/2, 1/2) with x = df / (df + t^2). Never substitutes the Normal CDF.
 */
export function studentTTwoSidedPValue(tStat: number, df: number): number {
  if (!Number.isFinite(tStat) || !Number.isFinite(df) || df <= 0) return NaN;
  if (Math.abs(tStat) === 0) return 1;
  const x = df / (df + tStat * tStat);
  return Math.max(0, Math.min(1, regularizedIncompleteBeta(df / 2, 0.5, x)));
}

export interface ReliabilityBin {
  bin: string;
  count: number;
  avgPred: number;
  avgActual: number;
  gap: number;
}

function binaryEce(points: CalibrationPoint[], bins = 10): {
  ece: number;
  diagram: ReliabilityBin[];
} {
  if (points.length === 0) return { ece: 0, diagram: [] };
  const buckets: CalibrationPoint[][] = Array.from({ length: bins }, () => []);
  for (const pt of points) {
    const idx = Math.min(bins - 1, Math.max(0, Math.floor(pt.prob * bins)));
    buckets[idx].push(pt);
  }
  let ece = 0;
  const diagram: ReliabilityBin[] = [];
  for (let i = 0; i < bins; i++) {
    const b = buckets[i];
    if (b.length === 0) continue;
    const avgPred = b.reduce((s, p) => s + p.prob, 0) / b.length;
    const avgActual = b.reduce((s, p) => s + p.outcome, 0) / b.length;
    const gap = Math.abs(avgPred - avgActual);
    ece += (b.length / points.length) * gap;
    diagram.push({
      bin: `${(i * 100) / bins}%–${((i + 1) * 100) / bins}%`,
      count: b.length,
      avgPred: round4(avgPred),
      avgActual: round4(avgActual),
      gap: round4(gap),
    });
  }
  return { ece: round4(ece), diagram };
}

export interface MulticlassClassCalibration {
  ece: number;
  brier: number;
  logLoss: number;
  diagram: ReliabilityBin[];
}

export interface MulticlassCalibrationResult {
  eceMethod: 'classwise_ovr_mean';
  sampleSize: number;
  classwiseEce: number;
  topLabelEce: number;
  ovr: {
    home: MulticlassClassCalibration;
    draw: MulticlassClassCalibration;
    away: MulticlassClassCalibration;
  };
}

/**
 * Explicit 3-class (1X2) One-vs-Rest calibration & reliability metrics.
 * Evaluates Home, Draw, and Away independently so poor Draw calibration cannot hide behind Home win accuracy.
 */
export function evaluateMulticlassCalibration(
  records: Array<{ probs: [number, number, number]; actual: 0 | 1 | 2 }>,
  bins = 10
): MulticlassCalibrationResult {
  const n = Math.max(1, records.length);
  const evalClass = (cls: 0 | 1 | 2): MulticlassClassCalibration => {
    const pts: CalibrationPoint[] = records.map((r) => ({
      prob: clampProb(r.probs[cls]),
      outcome: r.actual === cls ? 1 : 0,
    }));
    const rel = binaryEce(pts, bins);
    const brier = pts.reduce((s, p) => s + (p.prob - p.outcome) ** 2, 0) / n;
    const ll =
      pts.reduce(
        (s, p) => s - (p.outcome === 1 ? Math.log(clampProb(p.prob)) : Math.log(clampProb(1 - p.prob))),
        0
      ) / n;
    return {
      ece: rel.ece,
      brier: round4(brier),
      logLoss: round4(ll),
      diagram: rel.diagram,
    };
  };

  const home = evalClass(0);
  const draw = evalClass(1);
  const away = evalClass(2);

  const topPts: CalibrationPoint[] = records.map((r) => {
    const predIdx: 0 | 1 | 2 =
      r.probs[0] >= r.probs[1] && r.probs[0] >= r.probs[2] ? 0 : r.probs[1] >= r.probs[2] ? 1 : 2;
    return {
      prob: clampProb(r.probs[predIdx]),
      outcome: predIdx === r.actual ? 1 : 0,
    };
  });
  const topLabelEce = binaryEce(topPts, bins).ece;
  const classwiseEce = round4((home.ece + draw.ece + away.ece) / 3);

  return {
    eceMethod: 'classwise_ovr_mean',
    sampleSize: records.length,
    classwiseEce,
    topLabelEce,
    ovr: { home, draw, away },
  };
}

/**
 * Hierarchical Calibration (Empirical Bayes shrinkage of subgroup Platt scaling
 * toward the global pooled Train-only Platt curve). Shrinks aggressively when subgroup sample is small.
 */
export function fitHierarchicalCalibrator(
  subgroupTrainPoints: CalibrationPoint[],
  globalTrainPoints: CalibrationPoint[],
  priorStrength = 35
): { method: 'hierarchical'; a: number; b: number; shrinkageLambda: number; globalSampleSize: number } {
  const localFit = fitPlattScaler(subgroupTrainPoints);
  const globalFit =
    globalTrainPoints.length >= 20
      ? fitPlattScaler(globalTrainPoints)
      : { method: 'platt' as const, a: 1.0, b: 0.0 };
  const n = subgroupTrainPoints.length;
  // lambda = 1 -> trust local fully; lambda -> 0 -> shrink toward global Train curve
  const lambda = n / (n + Math.max(5, priorStrength));
  return {
    method: 'hierarchical',
    a: round4(lambda * localFit.a + (1 - lambda) * globalFit.a),
    b: round4(lambda * localFit.b + (1 - lambda) * globalFit.b),
    shrinkageLambda: round4(lambda),
    globalSampleSize: globalTrainPoints.length,
  };
}

export function evaluateStage3Calibration(params: {
  sportId: string;
  marketType?: string;
  subgroupPoints: CalibrationPoint[];
  /**
   * STRICT: Must contain TRAIN-split points ONLY. Never pass Holdout points here.
   */
  globalTrainPoints?: CalibrationPoint[];
  /**
   * Deprecated alias kept for backwards compatibility. If length matches subgroupPoints
   * (unsplit array), it is automatically truncated to the Train split ONLY to block Holdout leakage.
   */
  globalPoints?: CalibrationPoint[];
  /**
   * Optional 3-way records for explicit 1X2 OvR Home/Draw/Away reliability metrics on Holdout.
   */
  multiclassHoldoutRecords?: Array<{ probs: [number, number, number]; actual: 0 | 1 | 2 }>;
  persist?: boolean;
}) {
  const sport = params.sportId.toLowerCase();
  const marketType = params.marketType || (sport === 'basketball' || sport === 'tennis' ? 'ML' : '1X2');
  const pts = params.subgroupPoints.filter((p) => Number.isFinite(p.prob) && (p.outcome === 0 || p.outcome === 1));
  const minRequired = 40;

  if (pts.length < minRequired) {
    const emptyRes = {
      id: null as string | null,
      sportId: sport,
      marketType,
      status: 'insufficient_data' as const,
      sampleSize: pts.length,
      minRequired,
      selectedMethod: null as string | null,
      eceMethod: 'binary_home_win' as const,
      globalPriorSource: 'none' as const,
      globalPriorSampleSize: 0,
      holdoutExcludedFromFitting: true,
      methods: {},
      reliabilityDiagram: [] as ReliabilityBin[],
      multiclassOvr: null as MulticlassCalibrationResult | null,
      drift: { detected: false, valEce: null as number | null, recentEce: null as number | null, eceDelta: null as number | null },
    };
    if (params.persist !== false) {
      const id = randomUUID();
      emptyRes.id = id;
      db.prepare(`
        INSERT INTO calibration_evaluations(
          id, sport_id, market_type, status, sample_size, selected_method,
          methods_json, reliability_diagram_json, drift_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, sport, marketType, 'insufficient_data', pts.length, null, '{}', '[]', JSON.stringify(emptyRes.drift));
    }
    return emptyRes;
  }

  // Strict chronological 50 / 25 / 25 Train / Val / Holdout split
  const trainEnd = Math.floor(pts.length * 0.5);
  const valEnd = Math.floor(pts.length * 0.75);
  const trainPts = pts.slice(0, trainEnd);
  const valPts = pts.slice(trainEnd, valEnd);
  const holdoutPts = pts.slice(valEnd);

  // STRICT: Global hierarchical prior may ONLY use Train-split points — never Val or Holdout!
  let globalPool: CalibrationPoint[] = trainPts;
  let globalPriorSource: 'external_train_only' | 'same_train_split' | 'truncated_unsplit_guard' = 'same_train_split';
  if (params.globalTrainPoints && params.globalTrainPoints.length > 0) {
    globalPool = params.globalTrainPoints.filter((p) => Number.isFinite(p.prob) && (p.outcome === 0 || p.outcome === 1));
    globalPriorSource = 'external_train_only';
  } else if (params.globalPoints && params.globalPoints.length > 0) {
    const cleanGlobal = params.globalPoints.filter((p) => Number.isFinite(p.prob) && (p.outcome === 0 || p.outcome === 1));
    // Guard against accidentally passing the full unsplit array (which includes Val/Holdout)
    if (cleanGlobal.length === pts.length) {
      globalPool = cleanGlobal.slice(0, trainEnd);
      globalPriorSource = 'truncated_unsplit_guard';
    } else {
      globalPool = cleanGlobal.slice(0, Math.floor(cleanGlobal.length * 0.5));
      globalPriorSource = 'truncated_unsplit_guard';
    }
  }

  const platt = fitPlattScaler(trainPts);
  const iso = fitIsotonicCalibrator(trainPts);
  const beta = fitBetaCalibrator(trainPts);
  const hier = fitHierarchicalCalibrator(trainPts, globalPool);

  const applyMap: Record<string, (p: number) => number> = {
    uncalibrated: (p) => clampProb(p),
    platt: (p) => applyCalibrator(platt, p),
    isotonic: (p) => applyCalibrator(iso, p),
    beta: (p) => applyCalibrator(beta, p),
    hierarchical: (p) => applyCalibrator({ method: 'platt', a: hier.a, b: hier.b }, p),
  };

  const scoreSet = (subset: CalibrationPoint[], fn: (p: number) => number) => {
    const mapped = subset.map((pt) => ({ prob: clampProb(fn(pt.prob)), outcome: pt.outcome }));
    const m = evaluateBinaryCalibration(mapped);
    return { logLoss: round4(m.logLoss ?? 0), brier: round4(m.brier ?? 0), ece: round4(m.ece ?? 0) };
  };

  const methods: Record<string, {
    val: { logLoss: number; brier: number; ece: number };
    holdout: { logLoss: number; brier: number; ece: number };
    extra?: Record<string, unknown>;
  }> = {};

  for (const name of Object.keys(applyMap)) {
    methods[name] = {
      val: scoreSet(valPts, applyMap[name]),
      holdout: scoreSet(holdoutPts, applyMap[name]),
      ...(name === 'hierarchical'
        ? { extra: { shrinkageLambda: hier.shrinkageLambda, a: hier.a, b: hier.b, globalSampleSize: hier.globalSampleSize } }
        : {}),
    };
  }

  // STRICT: Choose winning calibrator using ONLY Validation set (NEVER Holdout!)
  const candidateNames = ['platt', 'isotonic', 'beta', 'hierarchical'];
  candidateNames.sort((a, b) => methods[a].val.logLoss - methods[b].val.logLoss || methods[a].val.brier - methods[b].val.brier);
  const bestCandidate = candidateNames[0];
  const selectedMethod =
    methods[bestCandidate].val.logLoss < methods.uncalibrated.val.logLoss
      ? bestCandidate
      : 'uncalibrated';

  const bestFn = applyMap[selectedMethod];
  const holdoutMapped = holdoutPts.map((pt) => ({ prob: clampProb(bestFn(pt.prob)), outcome: pt.outcome }));
  const reliability = binaryEce(holdoutMapped, 10);

  const multiclassOvr =
    params.multiclassHoldoutRecords && params.multiclassHoldoutRecords.length > 0
      ? evaluateMulticlassCalibration(params.multiclassHoldoutRecords, 8)
      : null;

  // Calibration drift: compare Validation ECE vs most-recent Holdout half ECE
  const recentSlice = holdoutMapped.slice(Math.floor(holdoutMapped.length / 2));
  const recentEce = binaryEce(recentSlice, 6).ece;
  const valEce = methods[selectedMethod].val.ece;
  const eceDelta = round4(recentEce - valEce);
  const drift = {
    detected: eceDelta > 0.05 && recentSlice.length >= 10,
    valEce,
    recentEce,
    eceDelta,
  };

  const id = params.persist !== false ? randomUUID() : null;
  if (id) {
    db.prepare(`
      INSERT INTO calibration_evaluations(
        id, sport_id, market_type, status, sample_size, selected_method,
        methods_json, reliability_diagram_json, drift_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      sport,
      marketType,
      'evaluated',
      pts.length,
      selectedMethod,
      JSON.stringify({ ...methods, _meta: { globalPriorSource, globalPriorSampleSize: globalPool.length, multiclassOvr } }),
      JSON.stringify(reliability.diagram),
      JSON.stringify(drift)
    );
  }

  return {
    id,
    sportId: sport,
    marketType,
    status: 'evaluated' as const,
    sampleSize: pts.length,
    minRequired,
    selectedMethod,
    eceMethod: (multiclassOvr ? 'classwise_ovr_mean' : 'binary_home_win') as 'classwise_ovr_mean' | 'binary_home_win',
    globalPriorSource,
    globalPriorSampleSize: globalPool.length,
    holdoutExcludedFromFitting: true,
    methods,
    reliabilityDiagram: reliability.diagram,
    multiclassOvr,
    drift,
  };
}

export interface TournamentCandidateResult {
  modelId: string;
  isBaseline: boolean;
  trainLogLoss: number;
  valLogLoss: number;
  valBrier: number;
  valEce: number;
  valEceMethod: 'classwise_ovr_mean' | 'binary_home_win';
  valAccuracy: number;
  holdoutLogLoss: number;
  holdoutBrier: number;
  holdoutEce: number;
  holdoutEceMethod: 'classwise_ovr_mean' | 'binary_home_win';
  holdoutAccuracy: number;
  overfittingGap: number; // valLogLoss - trainLogLoss (positive means worse on val)
  vsBaselineTStat: number | null;
  vsBaselinePValue: number | null; // FULL unrounded floating-point precision
  vsBaselineDf: number | null;
  vsBaselineTestMethod: 'approximate_asymptotic_hac_student_t' | 'student_t_iid' | 'insufficient_sample' | 'baseline';
  inferenceNote: string;
  statisticallySignificant: boolean; // computed strictly from unrounded pValue < 0.05
  bmaWeight: number; // Bayesian model averaging weight from Validation ONLY
  perfWeight: number; // Inverse-Brier performance weight from Validation ONLY
}

export interface WalkForwardFoldMetric {
  foldIndex: number;
  label: string;
  trainStart: string;
  trainEnd: string;
  trainSamples: number;
  validationStart: string;
  validationEnd: string;
  validationSamples: number;
  testStart: string;
  testEnd: string;
  testSamples: number;
  selectedModel: string;
  ensembleWeights: Record<string, number>;
  metrics: {
    bestSingleLogLoss: number;
    bestSingleBrier: number;
    bestSingleEce: number;
    ensembleLogLoss: number;
    ensembleBrier: number;
    ensembleEce: number;
  };
  evaluationTimestamp: string;
  // Backwards-compatible summary aliases reflecting the independent TEST window
  sampleSize: number;
  startTime: string;
  endTime: string;
  bestModelLogLoss: number;
  bestModelBrier: number;
  ensembleLogLoss: number;
  ensembleBrier: number;
}

export interface ModelTournamentReport {
  id: string | null;
  sportId: string;
  marketType: string;
  status: 'completed' | 'insufficient_data';
  evaluationScheme: 'independent_expanding_window_walk_forward_cv';
  inferenceNote: string;
  eceMethod: 'classwise_ovr_mean' | 'binary_home_win';
  sampleSize: number;
  trainSize: number;
  valSize: number;
  holdoutSize: number;
  thresholds: {
    minTrainSize: number;
    minValSize: number;
    minHoldoutSize: number;
    minTotalSample: number;
  };
  walkForwardFolds: number;
  foldMetrics: WalkForwardFoldMetric[];
  candidates: TournamentCandidateResult[];
  bestModel: string | null;
  multiclassCalibration: MulticlassCalibrationResult | null;
  validationSelection: {
    bestModel: string | null;
    ensembleWeights: Record<string, number>;
    valLogLoss: number;
    valBrier: number;
    valEce: number;
    beatsBestSingleOnVal: boolean;
  };
  holdoutEvaluation: {
    holdoutSize: number;
    ensembleHoldoutLogLoss: number;
    ensembleHoldoutBrier: number;
    ensembleHoldoutEce: number;
    bestSingleHoldoutLogLoss: number | null;
    bestSingleHoldoutBrier: number | null;
    baselineHoldoutLogLoss: number | null;
    passesHoldoutVerification: boolean;
    reason: string;
  };
  ensemble: {
    weightsSource: 'validation_only_bma_brier_blend';
    weights: Record<string, number>;
    valLogLoss: number;
    valBrier: number;
    valEce: number;
    holdoutLogLoss: number;
    holdoutBrier: number;
    holdoutEce: number;
    beatsBestSingleOnVal: boolean;
    holdoutVerified: boolean;
    promotionEligible: boolean;
    promoted: boolean;
    activeModelDeployed: boolean;
    deploymentStatus: 'not_deployed' | 'shadow_candidate';
    reason: string;
  };
  warnings: string[];
  createdAt: string;
}

export const HAC_INFERENCE_NOTE =
  'Approximate asymptotic Newey-West HAC inference evaluated against a Student-t reference distribution; not exact finite-sample inference.';

export interface PairedDiffResult {
  tStat: number | null; // FULL unrounded floating-point precision
  pValue: number | null; // FULL unrounded floating-point precision
  df: number | null;
  standardError: number | null; // FULL unrounded floating-point precision
  hacLag: number | null;
  method: 'approximate_asymptotic_hac_student_t' | 'student_t_iid' | 'insufficient_sample';
  inferenceNote: string;
}

/**
 * Determine significance strictly from unrounded p-value (never a display-rounded value).
 */
export function isSignificantAtAlpha(
  pValue: number | null,
  tStat: number | null,
  df: number | null,
  alpha = 0.05
): boolean {
  return (
    tStat !== null &&
    Number.isFinite(tStat) &&
    tStat > 0 &&
    pValue !== null &&
    Number.isFinite(pValue) &&
    pValue < alpha &&
    df !== null &&
    df >= 19
  );
}

/**
 * Paired loss-difference hypothesis test using approximate/asymptotic Newey-West HAC
 * standard errors evaluated against a two-sided Student-t reference distribution.
 * Preserves FULL IEEE-754 precision on tStat, standardError, and pValue — round only in UI.
 * Returns null stats when sample size < minPairs (default 20).
 */
export function pairedDiffStats(
  lossesA: number[],
  lossesB: number[],
  options?: { useHac?: boolean; minPairs?: number }
): PairedDiffResult {
  const n = Math.min(lossesA.length, lossesB.length);
  const minPairs = Math.max(10, options?.minPairs ?? 20);
  if (n < minPairs) {
    return {
      tStat: null,
      pValue: null,
      df: null,
      standardError: null,
      hacLag: null,
      method: 'insufficient_sample',
      inferenceNote: 'Insufficient paired sample size for hypothesis testing.',
    };
  }
  const diffs: number[] = [];
  for (let i = 0; i < n; i++) diffs.push(lossesB[i] - lossesA[i]); // positive => A has lower loss (better)
  const mean = diffs.reduce((a, b) => a + b, 0) / n;
  const centered = diffs.map((d) => d - mean);

  const gamma0 = centered.reduce((s, c) => s + c * c, 0) / n;
  const useHac = options?.useHac !== false;
  let hacVar = gamma0;
  let hacLag = 0;

  if (useHac && n >= 20) {
    hacLag = Math.max(1, Math.min(Math.floor(n / 4), Math.floor(4 * Math.pow(n / 100, 2 / 9))));
    for (let lag = 1; lag <= hacLag; lag++) {
      let cov = 0;
      for (let t = lag; t < n; t++) cov += centered[t] * centered[t - lag];
      cov /= n;
      const weight = 1 - lag / (hacLag + 1); // Bartlett kernel
      hacVar += 2 * weight * cov;
    }
    // Guard against negative finite-sample HAC estimate by falling back to IID sample variance
    if (hacVar <= 0) {
      hacVar = centered.reduce((s, c) => s + c * c, 0) / Math.max(1, n - 1);
      hacLag = 0;
    }
  }

  const se = Math.sqrt(Math.max(0, hacVar) / n);
  if (!Number.isFinite(se) || se < 1e-12) {
    return {
      tStat: null,
      pValue: null,
      df: n - 1,
      standardError: 0,
      hacLag,
      method: useHac && hacLag > 0 ? 'approximate_asymptotic_hac_student_t' : 'student_t_iid',
      inferenceNote: HAC_INFERENCE_NOTE,
    };
  }

  const df = n - 1;
  const tStat = mean / se;
  const pValue = studentTTwoSidedPValue(tStat, df);
  return {
    tStat,
    pValue,
    df,
    standardError: se,
    hacLag,
    method: useHac && hacLag > 0 ? 'approximate_asymptotic_hac_student_t' : 'student_t_iid',
    inferenceNote:
      useHac && hacLag > 0
        ? HAC_INFERENCE_NOTE
        : 'Two-sided Student-t test assuming approximately independent paired loss differences.',
  };
}

/**
 * Strictly chronological Independent Expanding-Window Walk-Forward Model Tournament.
 * - Zero future/same-timestamp leakage: each match is predicted ONLY from finished matches
 *   with kickoff_at < target.kickoff_at AND available <= target.kickoff_at.
 * - Independent walk-forward folds strictly inside the non-holdout dev region:
 *   each fold fits model selection & BMA/inverse-Brier weights ONLY on that fold's Validation window
 *   and evaluates strictly on that fold's subsequent untouched Test window.
 * - Final Holdout NEVER influences model ranking, fold metrics, ensemble weights, or tuning.
 * - Shadow-only mode: NEVER auto-deploys production model.
 */
export function runModelTournament(params: {
  sportId: string;
  marketType?: string;
  minSample?: number;
  minTrainSize?: number;
  minValSize?: number;
  minHoldoutSize?: number;
  persist?: boolean;
}): ModelTournamentReport {
  const sport = params.sportId.toLowerCase() === 'ice-hockey' ? 'hockey' : params.sportId.toLowerCase();
  const marketType = params.marketType || (sport === 'basketball' || sport === 'tennis' ? 'ML' : '1X2');
  const isThreeWay = sport === 'football' || sport === 'hockey' || sport === 'handball';
  const eceMethod: 'classwise_ovr_mean' | 'binary_home_win' = isThreeWay ? 'classwise_ovr_mean' : 'binary_home_win';

  // Enforce hard lower floors on independent split sizes so tiny Val/Holdout sets NEVER qualify
  const minTrainSize = Math.max(20, Math.floor(params.minTrainSize ?? 40));
  const minValSize = Math.max(20, Math.floor(params.minValSize ?? 30));
  const minHoldoutSize = Math.max(20, Math.floor(params.minHoldoutSize ?? 30));
  const minTotalSample = Math.max(params.minSample ?? 0, minTrainSize + minValSize + minHoldoutSize);

  const thresholds = { minTrainSize, minValSize, minHoldoutSize, minTotalSample };

  const rawMatches = db
    .prepare(`
      SELECT hm.id, hm.kickoff_at, hm.observed_at, hm.imported_at, hm.created_at,
             hm.home_team, hm.away_team,
             hm.home_team_norm, hm.away_team_norm,
             hm.home_score, hm.away_score, hm.ht_home_score, hm.ht_away_score,
             hm.league_name, hm.round
      FROM historical_matches hm
      WHERE hm.sport_id = ?
        AND hm.status = 'finished'
        AND hm.source_type != 'demo'
        AND hm.home_score IS NOT NULL
        AND hm.away_score IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM data_quarantine dq
          WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id
        )
      ORDER BY hm.kickoff_at ASC, hm.id ASC
    `)
    .all(sport) as unknown as Array<{
    id: string;
    kickoff_at: string;
    observed_at: string | null;
    imported_at: string | null;
    created_at: string | null;
    home_team: string;
    away_team: string;
    home_team_norm: string;
    away_team_norm: string;
    home_score: number;
    away_score: number;
    ht_home_score: number | null;
    ht_away_score: number | null;
    league_name: string | null;
    round: string | null;
  }>;

  const allMatches = sortMatchesChronologically(rawMatches);
  const warmup = Math.min(20, Math.floor(allMatches.length * 0.2));
  const evalRows = allMatches.slice(warmup);

  const makeInsufficient = (
    reason: string,
    sampleSize: number,
    trainSize: number,
    valSize: number,
    holdoutSize: number,
    warnings: string[]
  ): ModelTournamentReport => {
    const empty: ModelTournamentReport = {
      id: null,
      sportId: sport,
      marketType,
      status: 'insufficient_data',
      evaluationScheme: 'independent_expanding_window_walk_forward_cv',
      inferenceNote: HAC_INFERENCE_NOTE,
      eceMethod,
      sampleSize,
      trainSize,
      valSize,
      holdoutSize,
      thresholds,
      walkForwardFolds: 0,
      foldMetrics: [],
      candidates: [],
      bestModel: null,
      multiclassCalibration: null,
      validationSelection: {
        bestModel: null,
        ensembleWeights: {},
        valLogLoss: 0,
        valBrier: 0,
        valEce: 0,
        beatsBestSingleOnVal: false,
      },
      holdoutEvaluation: {
        holdoutSize,
        ensembleHoldoutLogLoss: 0,
        ensembleHoldoutBrier: 0,
        ensembleHoldoutEce: 0,
        bestSingleHoldoutLogLoss: null,
        bestSingleHoldoutBrier: null,
        baselineHoldoutLogLoss: null,
        passesHoldoutVerification: false,
        reason,
      },
      ensemble: {
        weightsSource: 'validation_only_bma_brier_blend',
        weights: {},
        valLogLoss: 0,
        valBrier: 0,
        valEce: 0,
        holdoutLogLoss: 0,
        holdoutBrier: 0,
        holdoutEce: 0,
        beatsBestSingleOnVal: false,
        holdoutVerified: false,
        promotionEligible: false,
        promoted: false,
        activeModelDeployed: false,
        deploymentStatus: 'not_deployed',
        reason,
      },
      warnings,
      createdAt: new Date().toISOString(),
    };
    if (params.persist !== false) {
      const id = randomUUID();
      empty.id = id;
      db.prepare(`
        INSERT INTO model_tournament_runs(
          id, sport_id, market_type, status, sample_size, train_size, val_size, holdout_size,
          candidates_json, best_model, ensemble_json, ensemble_promoted, ensemble_reason,
          holdout_summary_json, warnings_json, promotion_eligible, deployment_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        sport,
        marketType,
        'insufficient_data',
        sampleSize,
        trainSize,
        valSize,
        holdoutSize,
        '[]',
        null,
        JSON.stringify(empty.ensemble),
        0,
        reason,
        '{}',
        JSON.stringify(warnings),
        0,
        'not_deployed'
      );
    }
    return empty;
  };

  if (evalRows.length < minTotalSample) {
    return makeInsufficient(
      `Insufficient walk-forward sample (${evalRows.length}/${minTotalSample} minimum required across train>=${minTrainSize}, val>=${minValSize}, holdout>=${minHoldoutSize}).`,
      evalRows.length,
      0,
      0,
      0,
      [`Only ${evalRows.length} post-warmup finished matches available for ${sport} (need >= ${minTotalSample}).`]
    );
  }

  // Strictly expanding per-match predictions (kickoff_at < target.kickoff_at AND available <= target.kickoff_at)
  type ObsRec = { kickoffAt: string; actual: 0 | 1 | 2; probsByModel: Record<string, [number, number, number]> };
  const obs: ObsRec[] = [];
  const modelIdsSet = new Set<string>(['uniform_prior', 'home_bias_baseline']);

  const step = Math.max(1, Math.floor(evalRows.length / 220));
  for (let i = warmup; i < allMatches.length; i += step) {
    const target = allMatches[i];
    const targetKoMs = parseTimestampMs(target.kickoff_at);
    if (targetKoMs === null) continue;

    const prior = allMatches.filter((pm) => {
      const pmKo = parseTimestampMs(pm.kickoff_at);
      if (pmKo === null || pmKo >= targetKoMs) return false;
      return isAvailableAtAsOf(pm, targetKoMs).available;
    });
    if (prior.length === 0) continue;

    const actual: 0 | 1 | 2 =
      target.home_score > target.away_score ? 0 : target.home_score < target.away_score ? 2 : isThreeWay ? 1 : 2;

    const out = evaluateSportSpecificModels({
      sportId: sport,
      homeTeam: target.home_team,
      awayTeam: target.away_team,
      asOfTime: target.kickoff_at,
      priorMatchesOverride: prior,
    });

    const probsByModel: Record<string, [number, number, number]> = {};
    probsByModel.uniform_prior = isThreeWay ? [1 / 3, 1 / 3, 1 / 3] : [0.5, 0, 0.5];

    let hc = 0;
    let dc = 0;
    let ac = 0;
    for (const pm of prior) {
      if (pm.home_score > pm.away_score) hc++;
      else if (pm.home_score < pm.away_score) ac++;
      else if (isThreeWay) dc++;
    }
    const totPrior = Math.max(1, hc + dc + ac);
    probsByModel.home_bias_baseline = isThreeWay
      ? [clampProb(hc / totPrior), clampProb(dc / totPrior), clampProb(ac / totPrior)]
      : [clampProb(hc / totPrior), 0, clampProb(ac / totPrior)];

    for (const m of out.models) {
      if (!m.available || m.modelId === 'first_half_model') continue;
      modelIdsSet.add(m.modelId);
      probsByModel[m.modelId] = [m.probabilities.home, m.probabilities.draw, m.probabilities.away];
    }

    obs.push({ kickoffAt: target.kickoff_at, actual, probsByModel });
  }

  // Chronological 50 / 25 / 25 Train / Val / Holdout split
  const trainEnd = Math.floor(obs.length * 0.5);
  const valEnd = Math.floor(obs.length * 0.75);
  const trainObs = obs.slice(0, trainEnd);
  const valObs = obs.slice(trainEnd, valEnd);
  const holdoutObs = obs.slice(valEnd);

  if (trainObs.length < minTrainSize || valObs.length < minValSize || holdoutObs.length < minHoldoutSize) {
    return makeInsufficient(
      `Insufficient split sizes for promotion eligibility (train=${trainObs.length}/${minTrainSize}, val=${valObs.length}/${minValSize}, holdout=${holdoutObs.length}/${minHoldoutSize}).`,
      obs.length,
      trainObs.length,
      valObs.length,
      holdoutObs.length,
      [`Split sample check rejected tournament: train=${trainObs.length}, val=${valObs.length}, holdout=${holdoutObs.length}.`]
    );
  }

  const evalSplit = (split: ObsRec[], id: string) => {
    const losses: number[] = [];
    let brierSum = 0;
    let correct = 0;
    const calPts: CalibrationPoint[] = [];
    const mcRecs: Array<{ probs: [number, number, number]; actual: 0 | 1 | 2 }> = [];
    for (const r of split) {
      const p = r.probsByModel[id] ?? (isThreeWay ? [1 / 3, 1 / 3, 1 / 3] : [0.5, 0, 0.5]);
      losses.push(multiLogLoss(p, r.actual));
      brierSum += multiBrier(p, r.actual);
      const predIdx = p[0] >= p[1] && p[0] >= p[2] ? 0 : p[1] >= p[2] ? 1 : 2;
      if (predIdx === r.actual) correct++;
      calPts.push({ prob: clampProb(p[0]), outcome: r.actual === 0 ? 1 : 0 });
      mcRecs.push({ probs: p, actual: r.actual });
    }
    const n = Math.max(1, split.length);
    const ece = isThreeWay
      ? evaluateMulticlassCalibration(mcRecs, 8).classwiseEce
      : binaryEce(calPts, 8).ece;
    return {
      logLoss: round4(losses.reduce((a, b) => a + b, 0) / n),
      brier: round4(brierSum / n),
      ece,
      accuracy: round4(correct / n),
      losses,
      mcRecs,
    };
  };

  const evalWeightedEnsemble = (split: ObsRec[], weights: Record<string, number>) => {
    let ll = 0;
    let br = 0;
    const calPts: CalibrationPoint[] = [];
    const mcRecs: Array<{ probs: [number, number, number]; actual: 0 | 1 | 2 }> = [];
    for (const r of split) {
      let ph = 0;
      let pd = 0;
      let pa = 0;
      for (const [id, w] of Object.entries(weights)) {
        const p = r.probsByModel[id];
        if (!p) continue;
        ph += p[0] * w;
        pd += p[1] * w;
        pa += p[2] * w;
      }
      const s = Math.max(1e-9, ph + pd + pa);
      const norm: [number, number, number] = [ph / s, pd / s, pa / s];
      ll += multiLogLoss(norm, r.actual);
      br += multiBrier(norm, r.actual);
      calPts.push({ prob: clampProb(norm[0]), outcome: r.actual === 0 ? 1 : 0 });
      mcRecs.push({ probs: norm, actual: r.actual });
    }
    const n = Math.max(1, split.length);
    const ece = isThreeWay
      ? evaluateMulticlassCalibration(mcRecs, 8).classwiseEce
      : binaryEce(calPts, 8).ece;
    return { logLoss: round4(ll / n), brier: round4(br / n), ece, mcRecs };
  };

  const computeFoldSelection = (validationSlice: ObsRec[], candidateIds: string[]) => {
    const nonBase = candidateIds.filter((id) => id !== 'uniform_prior' && id !== 'home_bias_baseline');
    const scores = nonBase.map((id) => {
      const v = evalSplit(validationSlice, id);
      return { id, ll: v.logLoss, brier: v.brier };
    });
    const minLl = Math.min(...scores.map((s) => s.ll));
    const bmaRaw = scores.map((s) => Math.exp(-(s.ll - minLl) * 4));
    const bmaSum = Math.max(1e-9, bmaRaw.reduce((a, b) => a + b, 0));
    const invBrierRaw = scores.map((s) => 1 / Math.max(0.05, s.brier));
    const invBrierSum = Math.max(1e-9, invBrierRaw.reduce((a, b) => a + b, 0));

    const bmaMap: Record<string, number> = {};
    const perfMap: Record<string, number> = {};
    const weights: Record<string, number> = {};
    nonBase.forEach((id, idx) => {
      const bw = bmaRaw[idx] / bmaSum;
      const pw = invBrierRaw[idx] / invBrierSum;
      bmaMap[id] = round4(bw);
      perfMap[id] = round4(pw);
      weights[id] = round4(0.5 * bw + 0.5 * pw);
    });
    const sorted = [...scores].sort((a, b) => a.ll - b.ll || a.brier - b.brier);
    return { selectedModel: sorted[0]?.id ?? nonBase[0] ?? 'home_bias_baseline', bmaMap, perfMap, weights };
  };

  const modelIds = Array.from(modelIdsSet).filter((id) =>
    obs.every((r) => Boolean(r.probsByModel[id]))
  );

  // ---------------- REAL INDEPENDENT EXPANDING-WINDOW WALK-FORWARD CV ----------------
  // Strictly isolated within the non-Holdout dev region (obs[0 .. valEnd)).
  // Each fold fits selectedModel & ensembleWeights ONLY on that fold's Validation window,
  // and evaluates strictly on that fold's subsequent untouched Test window.
  const devObs = obs.slice(0, valEnd);
  const foldMetrics: WalkForwardFoldMetric[] = [];
  const evalTs = new Date().toISOString();
  const minFoldWin = Math.max(12, Math.floor(devObs.length / 6));
  const numFolds = Math.max(2, Math.min(4, Math.floor((devObs.length - minFoldWin * 2) / minFoldWin)));
  const testWinLen = Math.max(12, Math.floor((devObs.length - minFoldWin * 2) / numFolds));

  for (let f = 0; f < numFolds; f++) {
    const fTrainEnd = minFoldWin + f * testWinLen;
    const fValEnd = fTrainEnd + minFoldWin;
    const fTestEnd = f === numFolds - 1 ? devObs.length : Math.min(devObs.length, fValEnd + testWinLen);
    if (fTestEnd <= fValEnd || fValEnd <= fTrainEnd || fTrainEnd <= 0) continue;

    const fTrain = devObs.slice(0, fTrainEnd);
    const fVal = devObs.slice(fTrainEnd, fValEnd);
    const fTest = devObs.slice(fValEnd, fTestEnd);
    if (fTrain.length < 10 || fVal.length < 10 || fTest.length < 10) continue;

    // Fit model choice & ensemble weights strictly on THIS fold's Validation window ONLY
    const foldFit = computeFoldSelection(fVal, modelIds);
    const bestTest = evalSplit(fTest, foldFit.selectedModel);
    const ensTest = evalWeightedEnsemble(fTest, foldFit.weights);

    foldMetrics.push({
      foldIndex: foldMetrics.length + 1,
      label: `Fold ${foldMetrics.length + 1} (Test ${fTest[0].kickoffAt.slice(0, 10)} → ${fTest[fTest.length - 1].kickoffAt.slice(0, 10)})`,
      trainStart: fTrain[0].kickoffAt,
      trainEnd: fTrain[fTrain.length - 1].kickoffAt,
      trainSamples: fTrain.length,
      validationStart: fVal[0].kickoffAt,
      validationEnd: fVal[fVal.length - 1].kickoffAt,
      validationSamples: fVal.length,
      testStart: fTest[0].kickoffAt,
      testEnd: fTest[fTest.length - 1].kickoffAt,
      testSamples: fTest.length,
      selectedModel: foldFit.selectedModel,
      ensembleWeights: foldFit.weights,
      metrics: {
        bestSingleLogLoss: bestTest.logLoss,
        bestSingleBrier: bestTest.brier,
        bestSingleEce: bestTest.ece,
        ensembleLogLoss: ensTest.logLoss,
        ensembleBrier: ensTest.brier,
        ensembleEce: ensTest.ece,
      },
      evaluationTimestamp: evalTs,
      sampleSize: fTest.length,
      startTime: fTest[0].kickoffAt,
      endTime: fTest[fTest.length - 1].kickoffAt,
      bestModelLogLoss: bestTest.logLoss,
      bestModelBrier: bestTest.brier,
      ensembleLogLoss: ensTest.logLoss,
      ensembleBrier: ensTest.brier,
    });
  }

  // ---------------- FINAL VALIDATION SELECTION (NEVER TOUCHES HOLDOUT) ----------------
  const baselineVal = evalSplit(valObs, 'home_bias_baseline');
  const baselineHold = evalSplit(holdoutObs, 'home_bias_baseline');
  const finalValFit = computeFoldSelection(valObs, modelIds);
  const ensembleWeights = finalValFit.weights;

  const candidates: TournamentCandidateResult[] = modelIds.map((id) => {
    const tr = evalSplit(trainObs, id);
    const va = evalSplit(valObs, id);
    const ho = evalSplit(holdoutObs, id);
    const sig =
      id === 'home_bias_baseline'
        ? {
            tStat: null,
            pValue: null,
            df: null,
            method: 'baseline' as const,
            inferenceNote: 'Reference baseline model.',
          }
        : pairedDiffStats(va.losses, baselineVal.losses, { useHac: true, minPairs: 20 });
    return {
      modelId: id,
      isBaseline: id === 'uniform_prior' || id === 'home_bias_baseline',
      trainLogLoss: tr.logLoss,
      valLogLoss: va.logLoss,
      valBrier: va.brier,
      valEce: va.ece,
      valEceMethod: eceMethod,
      valAccuracy: va.accuracy,
      holdoutLogLoss: ho.logLoss,
      holdoutBrier: ho.brier,
      holdoutEce: ho.ece,
      holdoutEceMethod: eceMethod,
      holdoutAccuracy: ho.accuracy,
      overfittingGap: round4(va.logLoss - tr.logLoss),
      vsBaselineTStat: sig.tStat,
      vsBaselinePValue: sig.pValue, // FULL unrounded precision
      vsBaselineDf: sig.df,
      vsBaselineTestMethod: sig.method,
      inferenceNote: sig.inferenceNote,
      statisticallySignificant: isSignificantAtAlpha(sig.pValue, sig.tStat, sig.df, 0.05),
      bmaWeight: finalValFit.bmaMap[id] ?? 0,
      perfWeight: finalValFit.perfMap[id] ?? 0,
    };
  });

  // Sort strictly by Validation Log Loss + Brier (NEVER Accuracy alone, NEVER Holdout!)
  candidates.sort((a, b) => a.valLogLoss - b.valLogLoss || a.valBrier - b.valBrier);
  const bestSingle = candidates.find((c) => !c.isBaseline) ?? candidates[0] ?? null;

  const ensVal = evalWeightedEnsemble(valObs, ensembleWeights);
  const ensHold = evalWeightedEnsemble(holdoutObs, ensembleWeights);
  const multiclassCalibration = isThreeWay ? evaluateMulticlassCalibration(ensHold.mcRecs, 8) : null;

  const beatsBestSingle =
    Boolean(bestSingle) &&
    ensVal.logLoss < bestSingle!.valLogLoss &&
    ensVal.brier < bestSingle!.valBrier;

  // One-shot final Holdout verification gate (Holdout never alters selection or weights!)
  const holdoutDegradationLimit = 0.15;
  const passesHoldoutVerification =
    ensHold.logLoss <= baselineHold.logLoss &&
    ensHold.logLoss <= ensVal.logLoss + holdoutDegradationLimit;

  const holdoutReason = passesHoldoutVerification
    ? `Holdout verified: ensemble Log Loss (${ensHold.logLoss}) <= baseline (${baselineHold.logLoss}) and degradation vs Val (${round4(ensHold.logLoss - ensVal.logLoss)}) <= ${holdoutDegradationLimit}.`
    : `Holdout verification FAILED: ensemble Log Loss (${ensHold.logLoss}) vs baseline (${baselineHold.logLoss}) / Val (${ensVal.logLoss}, max allowed degradation +${holdoutDegradationLimit}). Candidate not marked verified.`;

  const promotionEligible =
    beatsBestSingle &&
    passesHoldoutVerification &&
    trainObs.length >= minTrainSize &&
    valObs.length >= minValSize &&
    holdoutObs.length >= minHoldoutSize;

  // Shadow-only mode: NEVER auto-deploys to production
  const promoted = false;
  const activeModelDeployed = false;
  const deploymentStatus: 'not_deployed' | 'shadow_candidate' = promotionEligible
    ? 'shadow_candidate'
    : 'not_deployed';

  const warnings: string[] = [];
  if (bestSingle && bestSingle.overfittingGap > 0.15) {
    warnings.push(`Possible overfitting detected on ${bestSingle.modelId} (val-train log-loss gap = +${bestSingle.overfittingGap}).`);
  }
  if (!passesHoldoutVerification) {
    warnings.push(holdoutReason);
  }

  const ensembleReason = promotionEligible
    ? `Promotion-eligible shadow candidate: beat ${bestSingle!.modelId} on Validation (LL ${ensVal.logLoss} < ${bestSingle!.valLogLoss}, Brier ${ensVal.brier} < ${bestSingle!.valBrier}) and passed independent Holdout verification. Shadow-only: not auto-deployed.`
    : !beatsBestSingle
    ? `Not promotion-eligible: did not strictly beat best single model (${bestSingle?.modelId ?? 'none'}) on both Validation Log Loss and Brier.`
    : `Not promotion-eligible: beat best single model on Validation, but ${holdoutReason}`;

  const report: ModelTournamentReport = {
    id: null,
    sportId: sport,
    marketType,
    status: 'completed',
    evaluationScheme: 'independent_expanding_window_walk_forward_cv',
    inferenceNote: HAC_INFERENCE_NOTE,
    eceMethod,
    sampleSize: obs.length,
    trainSize: trainObs.length,
    valSize: valObs.length,
    holdoutSize: holdoutObs.length,
    thresholds,
    walkForwardFolds: foldMetrics.length,
    foldMetrics,
    candidates,
    bestModel: bestSingle?.modelId ?? null,
    multiclassCalibration,
    validationSelection: {
      bestModel: bestSingle?.modelId ?? null,
      ensembleWeights,
      valLogLoss: ensVal.logLoss,
      valBrier: ensVal.brier,
      valEce: ensVal.ece,
      beatsBestSingleOnVal: beatsBestSingle,
    },
    holdoutEvaluation: {
      holdoutSize: holdoutObs.length,
      ensembleHoldoutLogLoss: ensHold.logLoss,
      ensembleHoldoutBrier: ensHold.brier,
      ensembleHoldoutEce: ensHold.ece,
      bestSingleHoldoutLogLoss: bestSingle?.holdoutLogLoss ?? null,
      bestSingleHoldoutBrier: bestSingle?.holdoutBrier ?? null,
      baselineHoldoutLogLoss: baselineHold.logLoss,
      passesHoldoutVerification,
      reason: holdoutReason,
    },
    ensemble: {
      weightsSource: 'validation_only_bma_brier_blend',
      weights: ensembleWeights,
      valLogLoss: ensVal.logLoss,
      valBrier: ensVal.brier,
      valEce: ensVal.ece,
      holdoutLogLoss: ensHold.logLoss,
      holdoutBrier: ensHold.brier,
      holdoutEce: ensHold.ece,
      beatsBestSingleOnVal: beatsBestSingle,
      holdoutVerified: passesHoldoutVerification,
      promotionEligible,
      promoted,
      activeModelDeployed,
      deploymentStatus,
      reason: ensembleReason,
    },
    warnings,
    createdAt: new Date().toISOString(),
  };

  if (params.persist !== false) {
    const id = randomUUID();
    report.id = id;
    db.prepare(`
      INSERT INTO model_tournament_runs(
        id, sport_id, market_type, status, sample_size, train_size, val_size, holdout_size,
        candidates_json, best_model, ensemble_json, ensemble_promoted, ensemble_reason,
        holdout_summary_json, warnings_json, promotion_eligible, deployment_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      sport,
      marketType,
      'completed',
      report.sampleSize,
      report.trainSize,
      report.valSize,
      report.holdoutSize,
      JSON.stringify(report.candidates),
      report.bestModel,
      JSON.stringify(report.ensemble),
      0,
      ensembleReason,
      JSON.stringify({
        evaluationScheme: report.evaluationScheme,
        inferenceNote: report.inferenceNote,
        eceMethod: report.eceMethod,
        walkForwardFolds: report.walkForwardFolds,
        foldMetrics: report.foldMetrics,
        validationSelection: report.validationSelection,
        holdoutEvaluation: report.holdoutEvaluation,
        holdoutSize: holdoutObs.length,
        ensembleHoldout: { logLoss: ensHold.logLoss, brier: ensHold.brier, ece: ensHold.ece },
        multiclassCalibration,
        bestSingleHoldout: bestSingle
          ? { logLoss: bestSingle.holdoutLogLoss, brier: bestSingle.holdoutBrier, ece: bestSingle.holdoutEce }
          : null,
      }),
      JSON.stringify(warnings),
      promotionEligible ? 1 : 0,
      deploymentStatus
    );
  }

  return report;
}

export function listModelTournaments(options?: { sportId?: string; limit?: number }) {
  const limit = Math.max(1, Math.min(50, options?.limit ?? 15));
  const rows = options?.sportId
    ? (db
        .prepare('SELECT * FROM model_tournament_runs WHERE sport_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(options.sportId.toLowerCase(), limit) as Array<Record<string, unknown>>)
    : (db
        .prepare('SELECT * FROM model_tournament_runs ORDER BY created_at DESC LIMIT ?')
        .all(limit) as Array<Record<string, unknown>>);

  return rows.map((r) => {
    const holdoutSummary = JSON.parse(String(r.holdout_summary_json || '{}')) as {
      evaluationScheme?: string;
      inferenceNote?: string;
      eceMethod?: string;
      walkForwardFolds?: number;
      foldMetrics?: WalkForwardFoldMetric[];
      validationSelection?: ModelTournamentReport['validationSelection'] | null;
      holdoutEvaluation?: ModelTournamentReport['holdoutEvaluation'] | null;
      multiclassCalibration?: MulticlassCalibrationResult | null;
    };
    return {
      id: String(r.id),
      sportId: String(r.sport_id),
      marketType: String(r.market_type),
      status: String(r.status),
      evaluationScheme: holdoutSummary.evaluationScheme ?? 'independent_expanding_window_walk_forward_cv',
      inferenceNote: holdoutSummary.inferenceNote ?? HAC_INFERENCE_NOTE,
      eceMethod: holdoutSummary.eceMethod ?? 'binary_home_win',
      walkForwardFolds: holdoutSummary.walkForwardFolds ?? (holdoutSummary.foldMetrics?.length ?? 0),
      foldMetrics: holdoutSummary.foldMetrics ?? [],
      validationSelection: holdoutSummary.validationSelection ?? null,
      holdoutEvaluation: holdoutSummary.holdoutEvaluation ?? null,
      multiclassCalibration: holdoutSummary.multiclassCalibration ?? null,
      sampleSize: Number(r.sample_size),
      trainSize: Number(r.train_size),
      valSize: Number(r.val_size),
      holdoutSize: Number(r.holdout_size),
      candidates: JSON.parse(String(r.candidates_json || '[]')),
      bestModel: r.best_model ? String(r.best_model) : null,
      ensemble: JSON.parse(String(r.ensemble_json || '{}')),
      promotionEligible: Number(r.promotion_eligible ?? 0) === 1,
      deploymentStatus: String(r.deployment_status ?? 'not_deployed'),
      ensemblePromoted: Number(r.ensemble_promoted) === 1,
      ensembleReason: String(r.ensemble_reason),
      holdoutSummary,
      warnings: JSON.parse(String(r.warnings_json || '[]')),
      createdAt: String(r.created_at),
    };
  });
}

/**
 * Advanced Market Intelligence: checks mathematical coherence across
 * 1X2, DC, O/U, BTTS, Asian Handicap (including quarter lines & push), and Correct Score,
 * and compares simulation fair odds against verified bookmaker quotes & consensus.
 */
export function evaluateFixtureMarketIntelligence(params: {
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  matchId?: string | null;
  simulationCount?: number;
  randomSeed?: number;
}) {
  const sim = runMonteCarloSimulation({
    sportId: params.sportId,
    homeTeam: params.homeTeam,
    awayTeam: params.awayTeam,
    matchId: params.matchId,
    simulationCount: params.simulationCount ?? 8000,
    randomSeed: params.randomSeed ?? 20260301,
    persist: false,
  });

  const checks: Array<{ market: string; sum: number; coherent: boolean; note: string }> = [];
  const o = sim.distribution.outcome;
  checks.push({
    market: sim.sportId === 'football' ? '1X2' : 'ML',
    sum: round4(o.home + o.draw + o.away),
    coherent: Math.abs(o.home + o.draw + o.away - 1) <= 0.005,
    note: 'Outcome partition sums to 1.0.',
  });

  if (sim.distribution.btts) {
    const s = sim.distribution.btts.yes + sim.distribution.btts.no;
    checks.push({ market: 'BTTS', sum: round4(s), coherent: Math.abs(s - 1) <= 0.005, note: 'Yes + No = 1.0.' });
  }
  if (sim.distribution.overUnder) {
    for (const [line, v] of Object.entries(sim.distribution.overUnder)) {
      const s = v.over + v.under + v.push;
      checks.push({ market: `OU ${line}`, sum: round4(s), coherent: Math.abs(s - 1) <= 0.005, note: 'Over + Under + Push = 1.0.' });
    }
  }
  if (sim.distribution.asianHandicap) {
    for (const [line, v] of Object.entries(sim.distribution.asianHandicap)) {
      const s = v.home + v.away + v.push;
      checks.push({ market: `AH ${line}`, sum: round4(s), coherent: Math.abs(s - 1) <= 0.005, note: 'Home + Away + Push (incl. quarter-line split) = 1.0.' });
    }
  }

  const fairOdds = {
    home: o.home > 0 ? round4(1 / o.home) : null,
    draw: o.draw > 0 ? round4(1 / o.draw) : null,
    away: o.away > 0 ? round4(1 / o.away) : null,
  };

  const marketOddsIntel = params.matchId
    ? analyzeOddsIntelligence({ matchId: params.matchId, limitMarkets: 10 })
    : null;

  const uncertaintyAdjustedEv = (() => {
    if (!marketOddsIntel?.markets.length) return null;
    const mkt = marketOddsIntel.markets[0];
    const cb = mkt.quotes.find((q) => q.isCrystalbet && q.isComplete);
    const ref = cb ?? mkt.quotes.find((q) => q.isComplete);
    if (!ref || !ref.odds.home || !ref.odds.away) return null;
    const lowHomeProb = sim.uncertainty.homeCi95[0];
    const lowAwayProb = sim.uncertainty.awayCi95[0];
    return {
      bookmaker: ref.bookmakerName,
      isCrystalbet: ref.isCrystalbet,
      homeOdds: ref.odds.home,
      awayOdds: ref.odds.away,
      evHomePct: round4((o.home * ref.odds.home - 1) * 100),
      uncertaintyAdjEvHomePct: round4((lowHomeProb * ref.odds.home - 1) * 100),
      evAwayPct: round4((o.away * ref.odds.away - 1) * 100),
      uncertaintyAdjEvAwayPct: round4((lowAwayProb * ref.odds.away - 1) * 100),
      consensusOdds: mkt.consensusOdds,
      movementSource: ref.movement.closingSource,
    };
  })();

  return {
    sportId: sim.sportId,
    homeTeam: sim.homeTeam,
    awayTeam: sim.awayTeam,
    fairOdds,
    distribution: sim.distribution,
    uncertainty: sim.uncertainty,
    coherenceChecks: checks,
    allMarketsCoherent: checks.every((c) => c.coherent),
    marketComparison: uncertaintyAdjustedEv,
    disclaimer: sim.disclaimer,
  };
}
