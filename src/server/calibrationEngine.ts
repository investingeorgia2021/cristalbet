import { randomUUID } from 'node:crypto';
import { db } from './db.ts';
import { computeExpectedCalibrationError } from './sportModels.ts';

export const MIN_CALIBRATION_TRAIN = 40;
export const MIN_CALIBRATION_VAL = 20;
export const MIN_CALIBRATION_HOLDOUT = 20;
export const CALIBRATION_IMPROVEMENT_THRESHOLD = 0.001;

export type CalibrationMethod = 'platt' | 'isotonic' | 'beta';

export interface CalibrationPoint {
  prob: number; // raw predicted probability in (0, 1)
  outcome: 0 | 1; // realized binary outcome
}

export interface PlattParams {
  method: 'platt';
  a: number;
  b: number;
}

export interface IsotonicParams {
  method: 'isotonic';
  knots: Array<{ x: number; y: number }>;
}

export interface BetaParams {
  method: 'beta';
  a: number;
  b: number;
  c: number;
}

export type CalibratorParams = PlattParams | IsotonicParams | BetaParams;

function clampP(p: number): number {
  return Math.max(1e-5, Math.min(1 - 1e-5, p));
}

function sigmoid(z: number): number {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
}

function logit(p: number): number {
  const c = clampP(p);
  return Math.log(c / (1 - c));
}

// Platt Scaling: sigmoid(a * logit(p) + b), fitted strictly on Calibration Train
export function fitPlattScaler(points: CalibrationPoint[]): PlattParams {
  let a = 1.0;
  let b = 0.0;
  const lr = 0.08;
  const lambda = 0.01;
  const n = Math.max(1, points.length);

  for (let iter = 0; iter < 300; iter++) {
    let gradA = lambda * (a - 1.0);
    let gradB = lambda * b;
    for (const pt of points) {
      const x = logit(pt.prob);
      const pred = sigmoid(a * x + b);
      const err = pred - pt.outcome;
      gradA += (err * x) / n;
      gradB += err / n;
    }
    a = Math.max(0.1, Math.min(5.0, a - lr * gradA));
    b = Math.max(-3.0, Math.min(3.0, b - lr * gradB));
  }
  return {
    method: 'platt',
    a: Number(a.toFixed(6)),
    b: Number(b.toFixed(6)),
  };
}

// Isotonic Regression via Pool Adjacent Violators Algorithm (PAVA) — strictly monotonic non-decreasing
export function fitIsotonicCalibrator(points: CalibrationPoint[]): IsotonicParams {
  const sorted = [...points].sort((x, y) => x.prob - y.prob);
  const blocks: Array<{ sumY: number; count: number; maxX: number; minX: number }> = [];

  for (const pt of sorted) {
    blocks.push({ sumY: pt.outcome, count: 1, minX: clampP(pt.prob), maxX: clampP(pt.prob) });
    while (blocks.length >= 2) {
      const prev = blocks[blocks.length - 2];
      const curr = blocks[blocks.length - 1];
      if (prev.sumY / prev.count > curr.sumY / curr.count) {
        prev.sumY += curr.sumY;
        prev.count += curr.count;
        prev.maxX = curr.maxX;
        blocks.pop();
      } else {
        break;
      }
    }
  }

  return {
    method: 'isotonic',
    knots: blocks.map((blk) => ({
      x: Number(((blk.minX + blk.maxX) / 2).toFixed(6)),
      y: Number(clampP(blk.sumY / blk.count).toFixed(6)),
    })),
  };
}

// Beta Calibration: sigmoid(a * ln(p) - b * ln(1-p) + c), fitted strictly on Calibration Train
export function fitBetaCalibrator(points: CalibrationPoint[]): BetaParams {
  let a = 1.0;
  let b = 1.0;
  let c = 0.0;
  const lr = 0.05;
  const lambda = 0.01;
  const n = Math.max(1, points.length);

  for (let iter = 0; iter < 300; iter++) {
    let gradA = lambda * (a - 1.0);
    let gradB = lambda * (b - 1.0);
    let gradC = lambda * c;
    for (const pt of points) {
      const p = clampP(pt.prob);
      const lnP = Math.log(p);
      const ln1P = -Math.log(1 - p);
      const pred = sigmoid(a * lnP + b * ln1P + c);
      const err = pred - pt.outcome;
      gradA += (err * lnP) / n;
      gradB += (err * ln1P) / n;
      gradC += err / n;
    }
    a = Math.max(0.0, Math.min(5.0, a - lr * gradA));
    b = Math.max(0.0, Math.min(5.0, b - lr * gradB));
    c = Math.max(-3.0, Math.min(3.0, c - lr * gradC));
  }
  return {
    method: 'beta',
    a: Number(a.toFixed(6)),
    b: Number(b.toFixed(6)),
    c: Number(c.toFixed(6)),
  };
}

export function applyCalibrator(params: CalibratorParams, rawProb: number): number {
  const p = clampP(rawProb);
  if (params.method === 'platt') {
    return clampP(sigmoid(params.a * logit(p) + params.b));
  }
  if (params.method === 'beta') {
    return clampP(sigmoid(params.a * Math.log(p) - params.b * Math.log(1 - p) + params.c));
  }
  const knots = params.knots;
  if (knots.length === 0) return p;
  if (p <= knots[0].x) return knots[0].y;
  if (p >= knots[knots.length - 1].x) return knots[knots.length - 1].y;
  for (let i = 1; i < knots.length; i++) {
    if (p <= knots[i].x) {
      const left = knots[i - 1];
      const right = knots[i];
      const span = right.x - left.x;
      if (span <= 1e-9) return right.y;
      const t = (p - left.x) / span;
      return clampP(left.y + t * (right.y - left.y));
    }
  }
  return knots[knots.length - 1].y;
}

export function evaluateBinaryCalibration(points: CalibrationPoint[]) {
  if (points.length === 0) {
    return {
      sampleSize: 0,
      logLoss: null,
      brier: null,
      ece: null,
      curve: [] as Array<{ bin: string; predictedPct: number; observedPct: number; count: number }>,
    };
  }
  let ll = 0;
  let brier = 0;
  const bins = Array.from({ length: 10 }, () => ({ predSum: 0, obsSum: 0, count: 0 }));

  for (const pt of points) {
    const p = clampP(pt.prob);
    const y = pt.outcome;
    ll += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
    brier += (p - y) ** 2;
    const idx = Math.min(9, Math.max(0, Math.floor(p * 10)));
    bins[idx].predSum += p;
    bins[idx].obsSum += y;
    bins[idx].count++;
  }

  const curve = bins
    .map((b, i) => ({ b, i }))
    .filter(({ b }) => b.count > 0)
    .map(({ b, i }) => ({
      bin: `${i * 10}-${i * 10 + 10}%`,
      predictedPct: Number(((b.predSum / b.count) * 100).toFixed(1)),
      observedPct: Number(((b.obsSum / b.count) * 100).toFixed(1)),
      count: b.count,
    }));

  return {
    sampleSize: points.length,
    logLoss: Number((ll / points.length).toFixed(4)),
    brier: Number((brier / points.length).toFixed(4)),
    ece: computeExpectedCalibrationError(curve),
    curve,
  };
}

// H2: Strict 3-way chronological split:
//   1. Fit parameters ONLY on calibrationTrainSlice
//   2. Select best method & auto-activation decision ONLY on validationSlice
//   3. Evaluate Final Holdout strictly for reporting (ZERO influence on method, parameters, or threshold!)
export function evaluateAndCompareCalibrators(params: {
  sportId: string;
  marketType?: string;
  calibrationTrainSlice: CalibrationPoint[];
  validationSlice: CalibrationPoint[];
  holdoutSlice: CalibrationPoint[];
  persistBest?: boolean;
}) {
  const marketType = params.marketType || '1X2';
  const trainN = params.calibrationTrainSlice.length;
  const valN = params.validationSlice.length;
  const holdN = params.holdoutSlice.length;

  if (trainN < MIN_CALIBRATION_TRAIN || valN < MIN_CALIBRATION_VAL || holdN < MIN_CALIBRATION_HOLDOUT) {
    return {
      status: 'insufficient_data' as const,
      sportId: params.sportId,
      marketType,
      trainSampleSize: trainN,
      validationSampleSize: valN,
      holdoutSampleSize: holdN,
      autoActivated: false,
      selectedMethodOnValidation: null as CalibrationMethod | null,
      recommendedMethod: null as CalibrationMethod | null,
      leakageGuarantee: {
        fitOn: 'calibration_train',
        selectedOn: 'validation',
        reportedOnlyOn: 'final_holdout',
        holdoutUsedForSelection: false,
      },
      validationComparison: null,
      holdoutReport: null,
      comparison: null,
      reason: `Insufficient data for leakage-free 3-way calibration (need train>=${MIN_CALIBRATION_TRAIN}, val>=${MIN_CALIBRATION_VAL}, holdout>=${MIN_CALIBRATION_HOLDOUT}; got ${trainN}/${valN}/${holdN}). Calibration remains disabled.`,
    };
  }

  // Step 1: Fit ONLY on calibrationTrainSlice
  const platt = fitPlattScaler(params.calibrationTrainSlice);
  const isotonic = fitIsotonicCalibrator(params.calibrationTrainSlice);
  const beta = fitBetaCalibrator(params.calibrationTrainSlice);

  // Step 2: Evaluate & SELECT strictly on validationSlice
  const rawVal = evaluateBinaryCalibration(params.validationSlice);
  const plattVal = evaluateBinaryCalibration(
    params.validationSlice.map((pt) => ({ prob: applyCalibrator(platt, pt.prob), outcome: pt.outcome }))
  );
  const isoVal = evaluateBinaryCalibration(
    params.validationSlice.map((pt) => ({ prob: applyCalibrator(isotonic, pt.prob), outcome: pt.outcome }))
  );
  const betaVal = evaluateBinaryCalibration(
    params.validationSlice.map((pt) => ({ prob: applyCalibrator(beta, pt.prob), outcome: pt.outcome }))
  );

  const candidates: Array<{
    method: CalibrationMethod;
    params: CalibratorParams;
    valMetrics: typeof plattVal;
  }> = [
    { method: 'platt', params: platt, valMetrics: plattVal },
    { method: 'isotonic', params: isotonic, valMetrics: isoVal },
    { method: 'beta', params: beta, valMetrics: betaVal },
  ];

  // Method selection & activation threshold evaluated STRICTLY on validationSlice!
  candidates.sort((a, b) => (a.valMetrics.logLoss ?? Infinity) - (b.valMetrics.logLoss ?? Infinity));
  const best = candidates[0];
  const improvesOnValidation =
    rawVal.logLoss !== null &&
    best.valMetrics.logLoss !== null &&
    best.valMetrics.logLoss < rawVal.logLoss - CALIBRATION_IMPROVEMENT_THRESHOLD;

  // Step 3: Final Holdout reporting ONLY — never alters `best` or `improvesOnValidation`!
  const rawHold = evaluateBinaryCalibration(params.holdoutSlice);
  const plattHold = evaluateBinaryCalibration(
    params.holdoutSlice.map((pt) => ({ prob: applyCalibrator(platt, pt.prob), outcome: pt.outcome }))
  );
  const isoHold = evaluateBinaryCalibration(
    params.holdoutSlice.map((pt) => ({ prob: applyCalibrator(isotonic, pt.prob), outcome: pt.outcome }))
  );
  const betaHold = evaluateBinaryCalibration(
    params.holdoutSlice.map((pt) => ({ prob: applyCalibrator(beta, pt.prob), outcome: pt.outcome }))
  );
  const bestHold =
    best.method === 'platt' ? plattHold : best.method === 'isotonic' ? isoHold : betaHold;

  let persistedId: string | null = null;
  if (params.persistBest) {
    persistedId = randomUUID();
    const status = improvesOnValidation ? 'active' : 'rejected';
    const reason = improvesOnValidation
      ? `Activated ${best.method} (selected strictly on Validation: LL ${rawVal.logLoss} -> ${best.valMetrics.logLoss}, ECE ${rawVal.ece} -> ${best.valMetrics.ece}). Final Holdout report-only: LL ${rawHold.logLoss} -> ${bestHold.logLoss}.`
      : `Rejected auto-activation: best calibrator on Validation (${best.method}, LL=${best.valMetrics.logLoss}) did not beat uncalibrated Validation (LL=${rawVal.logLoss}) by >= ${CALIBRATION_IMPROVEMENT_THRESHOLD}.`;

    db.exec('BEGIN IMMEDIATE');
    try {
      if (improvesOnValidation) {
        db.prepare(
          "UPDATE probability_calibrators SET is_active = 0, status = 'archived' WHERE sport_id = ? AND market_type = ? AND is_active = 1"
        ).run(params.sportId, marketType);
      }
      db.prepare(`
        INSERT INTO probability_calibrators(
          id, sport_id, market_type, method, params_json,
          cal_sample_size, val_sample_size, holdout_sample_size,
          raw_val_log_loss, cal_val_log_loss,
          raw_val_brier, cal_val_brier,
          raw_val_ece, cal_val_ece,
          raw_holdout_log_loss, cal_holdout_log_loss,
          raw_holdout_brier, cal_holdout_brier,
          raw_holdout_ece, cal_holdout_ece,
          is_active, status, reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        persistedId,
        params.sportId,
        marketType,
        best.method,
        JSON.stringify(best.params),
        trainN,
        valN,
        holdN,
        rawVal.logLoss,
        best.valMetrics.logLoss,
        rawVal.brier,
        best.valMetrics.brier,
        rawVal.ece,
        best.valMetrics.ece,
        rawHold.logLoss,
        bestHold.logLoss,
        rawHold.brier,
        bestHold.brier,
        rawHold.ece,
        bestHold.ece,
        improvesOnValidation ? 1 : 0,
        status,
        reason
      );
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  return {
    status: 'ok' as const,
    sportId: params.sportId,
    marketType,
    trainSampleSize: trainN,
    validationSampleSize: valN,
    holdoutSampleSize: holdN,
    autoActivated: improvesOnValidation,
    selectedMethodOnValidation: best.method,
    recommendedMethod: improvesOnValidation ? best.method : null,
    persistedId,
    leakageGuarantee: {
      fitOn: 'calibration_train',
      selectedOn: 'validation',
      reportedOnlyOn: 'final_holdout',
      holdoutUsedForSelection: false,
    },
    validationComparison: {
      uncalibrated: rawVal,
      platt: plattVal,
      isotonic: isoVal,
      beta: betaVal,
    },
    holdoutReport: {
      uncalibrated: rawHold,
      platt: plattHold,
      isotonic: isoHold,
      beta: betaHold,
      selectedMethodHoldout: bestHold,
    },
    // Alias kept clearly labeled as final holdout report
    comparison: {
      uncalibrated: rawHold,
      platt: plattHold,
      isotonic: isoHold,
      beta: betaHold,
    },
    reason: improvesOnValidation
      ? `${best.method} selected strictly on Validation (LL ${rawVal.logLoss} -> ${best.valMetrics.logLoss}). Final Holdout (report-only): LL ${rawHold.logLoss} -> ${bestHold.logLoss}.`
      : `Uncalibrated probabilities retained (best on Validation ${best.method} LL=${best.valMetrics.logLoss} vs raw ${rawVal.logLoss}).`,
  };
}

export function getActiveCalibrator(sportId: string, marketType = '1X2') {
  const row = db
    .prepare(
      `SELECT * FROM probability_calibrators
       WHERE sport_id = ? AND market_type = ? AND is_active = 1
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(sportId, marketType) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    sportId: String(row.sport_id),
    marketType: String(row.market_type),
    method: String(row.method) as CalibrationMethod,
    params: JSON.parse(String(row.params_json)) as CalibratorParams,
    calSampleSize: Number(row.cal_sample_size),
    valSampleSize: Number(row.val_sample_size ?? 0),
    holdoutSampleSize: Number(row.holdout_sample_size),
    rawValLogLoss: row.raw_val_log_loss !== null && row.raw_val_log_loss !== undefined ? Number(row.raw_val_log_loss) : null,
    calValLogLoss: row.cal_val_log_loss !== null && row.cal_val_log_loss !== undefined ? Number(row.cal_val_log_loss) : null,
    rawHoldoutLogLoss: row.raw_holdout_log_loss !== null ? Number(row.raw_holdout_log_loss) : null,
    calHoldoutLogLoss: row.cal_holdout_log_loss !== null ? Number(row.cal_holdout_log_loss) : null,
    rawHoldoutEce: row.raw_holdout_ece !== null ? Number(row.raw_holdout_ece) : null,
    calHoldoutEce: row.cal_holdout_ece !== null ? Number(row.cal_holdout_ece) : null,
    reason: row.reason ? String(row.reason) : null,
    createdAt: String(row.created_at),
  };
}
