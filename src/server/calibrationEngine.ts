import { randomUUID } from 'node:crypto';
import { db } from './db.ts';
import { computeExpectedCalibrationError } from './sportModels.ts';

export const MIN_CALIBRATION_SAMPLES = 40;
export const MIN_CALIBRATION_HOLDOUT = 20;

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

// Platt Scaling: sigmoid(a * logit(p) + b), fitted via L2-regularized gradient descent strictly on past calibration data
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

// Isotonic Regression via Pool Adjacent Violators Algorithm (PAVA) — strictly monotonic non-decreasing step function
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

// Beta Calibration: sigmoid(a * ln(p) - b * ln(1-p) + c), fitted via L2-regularized gradient descent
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
    return { sampleSize: 0, logLoss: null, brier: null, ece: null, curve: [] as Array<{ bin: string; predictedPct: number; observedPct: number; count: number }> };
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

// Strict past-only calibration fitting & independent holdout comparison (never fits on holdout/test!)
export function evaluateAndCompareCalibrators(params: {
  sportId: string;
  marketType?: string;
  calibrationSlice: CalibrationPoint[];
  holdoutSlice: CalibrationPoint[];
  persistBest?: boolean;
}) {
  const marketType = params.marketType || '1X2';
  const calN = params.calibrationSlice.length;
  const holdN = params.holdoutSlice.length;

  if (calN < MIN_CALIBRATION_SAMPLES || holdN < MIN_CALIBRATION_HOLDOUT) {
    return {
      status: 'insufficient_data' as const,
      sportId: params.sportId,
      marketType,
      calibrationSampleSize: calN,
      holdoutSampleSize: holdN,
      autoActivated: false,
      recommendedMethod: null as CalibrationMethod | null,
      comparison: null,
      reason: `Insufficient data for reliable calibration (need calibration>=${MIN_CALIBRATION_SAMPLES} and holdout>=${MIN_CALIBRATION_HOLDOUT}; got ${calN}/${holdN}). Calibration remains disabled.`,
    };
  }

  // Fit ONLY on past calibrationSlice (never touches holdoutSlice!)
  const platt = fitPlattScaler(params.calibrationSlice);
  const isotonic = fitIsotonicCalibrator(params.calibrationSlice);
  const beta = fitBetaCalibrator(params.calibrationSlice);

  const rawEval = evaluateBinaryCalibration(params.holdoutSlice);
  const plattEval = evaluateBinaryCalibration(
    params.holdoutSlice.map((pt) => ({ prob: applyCalibrator(platt, pt.prob), outcome: pt.outcome }))
  );
  const isoEval = evaluateBinaryCalibration(
    params.holdoutSlice.map((pt) => ({ prob: applyCalibrator(isotonic, pt.prob), outcome: pt.outcome }))
  );
  const betaEval = evaluateBinaryCalibration(
    params.holdoutSlice.map((pt) => ({ prob: applyCalibrator(beta, pt.prob), outcome: pt.outcome }))
  );

  const candidates: Array<{
    method: CalibrationMethod;
    params: CalibratorParams;
    metrics: typeof plattEval;
  }> = [
    { method: 'platt', params: platt, metrics: plattEval },
    { method: 'isotonic', params: isotonic, metrics: isoEval },
    { method: 'beta', params: beta, metrics: betaEval },
  ];

  // Choose candidate ONLY if it strictly improves holdout Log Loss over uncalibrated by >= 0.001
  candidates.sort((a, b) => (a.metrics.logLoss ?? Infinity) - (b.metrics.logLoss ?? Infinity));
  const best = candidates[0];
  const improves =
    rawEval.logLoss !== null &&
    best.metrics.logLoss !== null &&
    best.metrics.logLoss < rawEval.logLoss - 0.001;

  let persistedId: string | null = null;
  if (params.persistBest) {
    persistedId = randomUUID();
    const status = improves ? 'active' : 'rejected';
    const reason = improves
      ? `Activated ${best.method}: independent holdout Log Loss improved ${rawEval.logLoss} -> ${best.metrics.logLoss} (ECE ${rawEval.ece} -> ${best.metrics.ece}).`
      : `Rejected auto-activation: best calibrator (${best.method}, LL=${best.metrics.logLoss}) did not beat uncalibrated holdout (LL=${rawEval.logLoss}) by >= 0.001.`;

    db.exec('BEGIN IMMEDIATE');
    try {
      if (improves) {
        db.prepare(
          "UPDATE probability_calibrators SET is_active = 0, status = 'archived' WHERE sport_id = ? AND market_type = ? AND is_active = 1"
        ).run(params.sportId, marketType);
      }
      db.prepare(`
        INSERT INTO probability_calibrators(
          id, sport_id, market_type, method, params_json,
          cal_sample_size, holdout_sample_size,
          raw_holdout_log_loss, cal_holdout_log_loss,
          raw_holdout_brier, cal_holdout_brier,
          raw_holdout_ece, cal_holdout_ece,
          is_active, status, reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        persistedId,
        params.sportId,
        marketType,
        best.method,
        JSON.stringify(best.params),
        calN,
        holdN,
        rawEval.logLoss,
        best.metrics.logLoss,
        rawEval.brier,
        best.metrics.brier,
        rawEval.ece,
        best.metrics.ece,
        improves ? 1 : 0,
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
    calibrationSampleSize: calN,
    holdoutSampleSize: holdN,
    autoActivated: improves,
    recommendedMethod: improves ? best.method : null,
    persistedId,
    comparison: {
      uncalibrated: rawEval,
      platt: plattEval,
      isotonic: isoEval,
      beta: betaEval,
    },
    reason: improves
      ? `${best.method} improved independent holdout Log Loss (${rawEval.logLoss} -> ${best.metrics.logLoss}).`
      : `Uncalibrated probabilities retained (best ${best.method} LL=${best.metrics.logLoss} vs raw ${rawEval.logLoss}).`,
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
    holdoutSampleSize: Number(row.holdout_sample_size),
    rawHoldoutLogLoss: row.raw_holdout_log_loss !== null ? Number(row.raw_holdout_log_loss) : null,
    calHoldoutLogLoss: row.cal_holdout_log_loss !== null ? Number(row.cal_holdout_log_loss) : null,
    rawHoldoutEce: row.raw_holdout_ece !== null ? Number(row.raw_holdout_ece) : null,
    calHoldoutEce: row.cal_holdout_ece !== null ? Number(row.cal_holdout_ece) : null,
    reason: row.reason ? String(row.reason) : null,
    createdAt: String(row.created_at),
  };
}
