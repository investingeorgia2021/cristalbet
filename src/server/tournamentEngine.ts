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
import { evaluateSportSpecificModels, runMonteCarloSimulation } from './predictiveEngine.ts';
import { analyzeOddsIntelligence } from './oddsIntelligence.ts';
import { normalCdf } from './sportModels.ts';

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

function binaryEce(points: CalibrationPoint[], bins = 10): {
  ece: number;
  diagram: Array<{ bin: string; count: number; avgPred: number; avgActual: number; gap: number }>;
} {
  if (points.length === 0) return { ece: 0, diagram: [] };
  const buckets: CalibrationPoint[][] = Array.from({ length: bins }, () => []);
  for (const pt of points) {
    const idx = Math.min(bins - 1, Math.max(0, Math.floor(pt.prob * bins)));
    buckets[idx].push(pt);
  }
  let ece = 0;
  const diagram: Array<{ bin: string; count: number; avgPred: number; avgActual: number; gap: number }> = [];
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

/**
 * Hierarchical Calibration (Empirical Bayes shrinkage of subgroup Platt scaling
 * toward the global pooled Platt curve). Shrinks aggressively when subgroup sample is small.
 */
export function fitHierarchicalCalibrator(
  subgroupPoints: CalibrationPoint[],
  globalPoints: CalibrationPoint[],
  priorStrength = 35
): { method: 'hierarchical'; a: number; b: number; shrinkageLambda: number } {
  const localFit = fitPlattScaler(subgroupPoints);
  const globalFit = globalPoints.length >= 20 ? fitPlattScaler(globalPoints) : { method: 'platt' as const, a: 1.0, b: 0.0 };
  const n = subgroupPoints.length;
  // lambda = 1 -> trust local fully; lambda -> 0 -> shrink toward global curve
  const lambda = n / (n + Math.max(5, priorStrength));
  return {
    method: 'hierarchical',
    a: round4(lambda * localFit.a + (1 - lambda) * globalFit.a),
    b: round4(lambda * localFit.b + (1 - lambda) * globalFit.b),
    shrinkageLambda: round4(lambda),
  };
}

export function evaluateStage3Calibration(params: {
  sportId: string;
  marketType?: string;
  subgroupPoints: CalibrationPoint[];
  globalPoints?: CalibrationPoint[];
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
      methods: {},
      reliabilityDiagram: [],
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

  const globalPool = params.globalPoints && params.globalPoints.length >= 20 ? params.globalPoints : trainPts;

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
      ...(name === 'hierarchical' ? { extra: { shrinkageLambda: hier.shrinkageLambda, a: hier.a, b: hier.b } } : {}),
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
      JSON.stringify(methods),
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
    methods,
    reliabilityDiagram: reliability.diagram,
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
  valAccuracy: number;
  holdoutLogLoss: number;
  holdoutBrier: number;
  holdoutEce: number;
  holdoutAccuracy: number;
  overfittingGap: number; // valLogLoss - trainLogLoss (positive means worse on val)
  vsBaselineTStat: number | null;
  vsBaselinePValue: number | null;
  statisticallySignificant: boolean;
  bmaWeight: number; // Bayesian model averaging weight from Validation ONLY
  perfWeight: number; // Inverse-Brier performance weight from Validation ONLY
}

export interface ModelTournamentReport {
  id: string | null;
  sportId: string;
  marketType: string;
  status: 'completed' | 'insufficient_data';
  sampleSize: number;
  trainSize: number;
  valSize: number;
  holdoutSize: number;
  walkForwardFolds: number;
  candidates: TournamentCandidateResult[];
  bestModel: string | null;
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
    promoted: boolean;
    reason: string;
  };
  warnings: string[];
  createdAt: string;
}

function pairedDiffStats(lossesA: number[], lossesB: number[]): { tStat: number | null; pValue: number | null } {
  const n = Math.min(lossesA.length, lossesB.length);
  if (n < 10) return { tStat: null, pValue: null };
  const diffs: number[] = [];
  for (let i = 0; i < n; i++) diffs.push(lossesB[i] - lossesA[i]); // positive => A has lower loss (better)
  const mean = diffs.reduce((a, b) => a + b, 0) / n;
  const variance = diffs.reduce((a, d) => a + (d - mean) ** 2, 0) / Math.max(1, n - 1);
  const se = Math.sqrt(variance / n);
  if (se < 1e-9) return { tStat: null, pValue: null };
  const tStat = mean / se;
  const pValue = Math.min(1, 2 * (1 - normalCdf(Math.abs(tStat))));
  return { tStat: round4(tStat), pValue: round4(pValue) };
}

/**
 * Strictly chronological Walk-Forward Model Tournament & Dynamic Ensemble selector.
 * - Zero future leakage: each match is predicted ONLY from finished matches strictly before its kickoff.
 * - Strict 50/25/25 chronological Train / Val / Holdout split.
 * - Final Holdout NEVER influences model ranking, ensemble weights, or auto-promotion.
 * - Compares all sport-specific candidates against simple baselines (uniform_prior, home_bias_baseline).
 * - Ensemble is auto-promoted ONLY if it strictly beats the best individual model on Validation Log Loss AND Brier.
 */
export function runModelTournament(params: {
  sportId: string;
  marketType?: string;
  minSample?: number;
  persist?: boolean;
}): ModelTournamentReport {
  const sport = params.sportId.toLowerCase() === 'ice-hockey' ? 'hockey' : params.sportId.toLowerCase();
  const marketType = params.marketType || (sport === 'basketball' || sport === 'tennis' ? 'ML' : '1X2');
  const isThreeWay = sport === 'football' || sport === 'hockey' || sport === 'handball';
  const minSample = Math.max(20, params.minSample ?? 40);

  const allMatches = db
    .prepare(`
      SELECT hm.id, hm.kickoff_at, hm.home_team, hm.away_team,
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
      ORDER BY hm.kickoff_at ASC
    `)
    .all(sport) as Array<{
    id: string;
    kickoff_at: string;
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

  const warmup = Math.min(20, Math.floor(allMatches.length * 0.25));
  const evalRows = allMatches.slice(warmup);

  if (evalRows.length < minSample) {
    const empty: ModelTournamentReport = {
      id: null,
      sportId: sport,
      marketType,
      status: 'insufficient_data',
      sampleSize: evalRows.length,
      trainSize: 0,
      valSize: 0,
      holdoutSize: 0,
      walkForwardFolds: 0,
      candidates: [],
      bestModel: null,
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
        promoted: false,
        reason: `Insufficient walk-forward sample (${evalRows.length}/${minSample} minimum required). No model promoted.`,
      },
      warnings: [`Only ${evalRows.length} post-warmup finished matches available for ${sport} (need >= ${minSample}).`],
      createdAt: new Date().toISOString(),
    };
    if (params.persist !== false) {
      const id = randomUUID();
      empty.id = id;
      db.prepare(`
        INSERT INTO model_tournament_runs(
          id, sport_id, market_type, status, sample_size, train_size, val_size, holdout_size,
          candidates_json, best_model, ensemble_json, ensemble_promoted, ensemble_reason,
          holdout_summary_json, warnings_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, sport, marketType, 'insufficient_data', evalRows.length, 0, 0, 0,
        '[]', null, JSON.stringify(empty.ensemble), 0, empty.ensemble.reason, '{}', JSON.stringify(empty.warnings)
      );
    }
    return empty;
  }

  // Strictly expanding walk-forward evaluation (each row predicted from strictly prior rows ONLY)
  type ObsRec = { actual: 0 | 1 | 2; probsByModel: Record<string, [number, number, number]> };
  const obs: ObsRec[] = [];
  const modelIdsSet = new Set<string>(['uniform_prior', 'home_bias_baseline']);

  // Limit per-run compute smoothly for large archives by capping stride at 160 evaluated matches
  const step = Math.max(1, Math.floor(evalRows.length / 160));
  for (let i = warmup; i < allMatches.length; i += step) {
    const target = allMatches[i];
    const prior = allMatches.slice(0, i);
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
    // Simple baseline 1: uniform prior
    probsByModel.uniform_prior = isThreeWay ? [1 / 3, 1 / 3, 1 / 3] : [0.5, 0, 0.5];

    // Simple baseline 2: empirical home/draw/away base rate strictly from prior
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

    obs.push({ actual, probsByModel });
  }

  // Chronological 50 / 25 / 25 Train / Val / Holdout split
  const trainEnd = Math.floor(obs.length * 0.5);
  const valEnd = Math.floor(obs.length * 0.75);
  const trainObs = obs.slice(0, trainEnd);
  const valObs = obs.slice(trainEnd, valEnd);
  const holdoutObs = obs.slice(valEnd);

  const evalSplit = (split: ObsRec[], id: string) => {
    const losses: number[] = [];
    let brierSum = 0;
    let correct = 0;
    const calPts: CalibrationPoint[] = [];
    for (const r of split) {
      const p = r.probsByModel[id] ?? (isThreeWay ? [1 / 3, 1 / 3, 1 / 3] : [0.5, 0, 0.5]);
      losses.push(multiLogLoss(p, r.actual));
      brierSum += multiBrier(p, r.actual);
      const predIdx = p[0] >= p[1] && p[0] >= p[2] ? 0 : p[1] >= p[2] ? 1 : 2;
      if (predIdx === r.actual) correct++;
      calPts.push({ prob: clampProb(p[0]), outcome: r.actual === 0 ? 1 : 0 });
    }
    const n = Math.max(1, split.length);
    return {
      logLoss: round4(losses.reduce((a, b) => a + b, 0) / n),
      brier: round4(brierSum / n),
      ece: binaryEce(calPts, 8).ece,
      accuracy: round4(correct / n),
      losses,
    };
  };

  const baselineVal = evalSplit(valObs, 'home_bias_baseline');
  const modelIds = Array.from(modelIdsSet).filter((id) =>
    valObs.every((r) => Boolean(r.probsByModel[id]))
  );
  const nonBaselineIds = modelIds.filter((id) => id !== 'uniform_prior' && id !== 'home_bias_baseline');

  // Compute BMA (softmax log-likelihood) & inverse-Brier weights STRICTLY on Validation set
  const rawValScores = nonBaselineIds.map((id) => {
    const v = evalSplit(valObs, id);
    return { id, ll: v.logLoss, brier: v.brier };
  });
  const minLl = Math.min(...rawValScores.map((s) => s.ll));
  const bmaRaw = rawValScores.map((s) => Math.exp(-(s.ll - minLl) * 4));
  const bmaSum = Math.max(1e-9, bmaRaw.reduce((a, b) => a + b, 0));
  const invBrierRaw = rawValScores.map((s) => 1 / Math.max(0.05, s.brier));
  const invBrierSum = Math.max(1e-9, invBrierRaw.reduce((a, b) => a + b, 0));

  const bmaMap: Record<string, number> = {};
  const perfMap: Record<string, number> = {};
  const ensembleWeights: Record<string, number> = {};
  nonBaselineIds.forEach((id, idx) => {
    bmaMap[id] = round4(bmaRaw[idx] / bmaSum);
    perfMap[id] = round4(invBrierRaw[idx] / invBrierSum);
    ensembleWeights[id] = round4(0.5 * (bmaRaw[idx] / bmaSum) + 0.5 * (invBrierRaw[idx] / invBrierSum));
  });

  const candidates: TournamentCandidateResult[] = modelIds.map((id) => {
    const tr = evalSplit(trainObs, id);
    const va = evalSplit(valObs, id);
    const ho = evalSplit(holdoutObs, id);
    const sig = id === 'home_bias_baseline' ? { tStat: null, pValue: null } : pairedDiffStats(va.losses, baselineVal.losses);
    return {
      modelId: id,
      isBaseline: id === 'uniform_prior' || id === 'home_bias_baseline',
      trainLogLoss: tr.logLoss,
      valLogLoss: va.logLoss,
      valBrier: va.brier,
      valEce: va.ece,
      valAccuracy: va.accuracy,
      holdoutLogLoss: ho.logLoss,
      holdoutBrier: ho.brier,
      holdoutEce: ho.ece,
      holdoutAccuracy: ho.accuracy,
      overfittingGap: round4(va.logLoss - tr.logLoss),
      vsBaselineTStat: sig.tStat,
      vsBaselinePValue: sig.pValue,
      statisticallySignificant: sig.tStat !== null && sig.tStat > 0 && sig.pValue !== null && sig.pValue < 0.05,
      bmaWeight: bmaMap[id] ?? 0,
      perfWeight: perfMap[id] ?? 0,
    };
  });

  // Sort strictly by Validation Log Loss + Brier (NEVER Accuracy alone, NEVER Holdout!)
  candidates.sort((a, b) => a.valLogLoss - b.valLogLoss || a.valBrier - b.valBrier);
  const bestSingle = candidates.find((c) => !c.isBaseline) ?? candidates[0] ?? null;

  // Evaluate dynamic ensemble on Val & Holdout
  const evalEnsemble = (split: ObsRec[]) => {
    let ll = 0;
    let br = 0;
    const calPts: CalibrationPoint[] = [];
    for (const r of split) {
      let ph = 0;
      let pd = 0;
      let pa = 0;
      for (const [id, w] of Object.entries(ensembleWeights)) {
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
    }
    const n = Math.max(1, split.length);
    return { logLoss: round4(ll / n), brier: round4(br / n), ece: binaryEce(calPts, 8).ece };
  };

  const ensVal = evalEnsemble(valObs);
  const ensHold = evalEnsemble(holdoutObs);
  const beatsBestSingle =
    Boolean(bestSingle) &&
    ensVal.logLoss < bestSingle!.valLogLoss &&
    ensVal.brier < bestSingle!.valBrier;

  const warnings: string[] = [];
  if (obs.length < 80) {
    warnings.push(`Limited walk-forward sample (${obs.length}); interpret statistical significance cautiously.`);
  }
  if (bestSingle && bestSingle.overfittingGap > 0.15) {
    warnings.push(`Possible overfitting detected on ${bestSingle.modelId} (val-train log-loss gap = +${bestSingle.overfittingGap}).`);
  }

  const promoted = beatsBestSingle && obs.length >= minSample;
  const ensembleReason = promoted
    ? `Ensemble outperformed best single model (${bestSingle!.modelId}) on Validation Log Loss (${ensVal.logLoss} < ${bestSingle!.valLogLoss}) and Brier (${ensVal.brier} < ${bestSingle!.valBrier}).`
    : `Ensemble NOT auto-promoted: did not strictly beat best single model (${bestSingle?.modelId ?? 'none'}) on both Validation Log Loss and Brier.`;

  const report: ModelTournamentReport = {
    id: null,
    sportId: sport,
    marketType,
    status: 'completed',
    sampleSize: obs.length,
    trainSize: trainObs.length,
    valSize: valObs.length,
    holdoutSize: holdoutObs.length,
    walkForwardFolds: 4,
    candidates,
    bestModel: bestSingle?.modelId ?? null,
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
      promoted,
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
        holdout_summary_json, warnings_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      promoted ? 1 : 0,
      ensembleReason,
      JSON.stringify({
        holdoutSize: holdoutObs.length,
        ensembleHoldout: ensHold,
        bestSingleHoldout: bestSingle
          ? { logLoss: bestSingle.holdoutLogLoss, brier: bestSingle.holdoutBrier, ece: bestSingle.holdoutEce }
          : null,
      }),
      JSON.stringify(warnings)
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

  return rows.map((r) => ({
    id: String(r.id),
    sportId: String(r.sport_id),
    marketType: String(r.market_type),
    status: String(r.status),
    sampleSize: Number(r.sample_size),
    trainSize: Number(r.train_size),
    valSize: Number(r.val_size),
    holdoutSize: Number(r.holdout_size),
    candidates: JSON.parse(String(r.candidates_json || '[]')),
    bestModel: r.best_model ? String(r.best_model) : null,
    ensemble: JSON.parse(String(r.ensemble_json || '{}')),
    ensemblePromoted: Number(r.ensemble_promoted) === 1,
    ensembleReason: String(r.ensemble_reason),
    holdoutSummary: JSON.parse(String(r.holdout_summary_json || '{}')),
    warnings: JSON.parse(String(r.warnings_json || '[]')),
    createdAt: String(r.created_at),
  }));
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
