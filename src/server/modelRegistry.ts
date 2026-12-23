import { randomUUID } from 'node:crypto';
import { db, normalizeName } from './db.ts';
import { computeMarketTrueClv } from './sportModels.ts';

export interface ModelVersionRecord {
  id: string;
  sportId: string;
  marketType: string;
  leagueFilter: string;
  versionNumber: number;
  versionTag: string;
  modelName: string;
  weights: Record<string, number>;
  activeModels: string[];
  prunedModels: Array<{ model: string; reason: string }>;
  params: Record<string, unknown>;
  trainSize: number;
  validationSize: number;
  holdoutSize: number;
  valLogLoss: number | null;
  valBrier: number | null;
  holdoutLogLoss: number | null;
  holdoutBrier: number | null;
  holdoutEce: number | null;
  holdoutAccuracy: number | null;
  isActive: boolean;
  promotedFromVersion: string | null;
  promotionStatus: 'active' | 'rejected' | 'archived' | 'candidate';
  promotionReason: string | null;
  createdAt: string;
}

function mapVersionRow(r: Record<string, unknown>): ModelVersionRecord {
  return {
    id: String(r.id),
    sportId: String(r.sport_id),
    marketType: String(r.market_type),
    leagueFilter: String(r.league_filter),
    versionNumber: Number(r.version_number),
    versionTag: String(r.version_tag),
    modelName: String(r.model_name),
    weights: JSON.parse(String(r.weights_json || '{}')),
    activeModels: JSON.parse(String(r.active_models_json || '[]')),
    prunedModels: JSON.parse(String(r.pruned_models_json || '[]')),
    params: JSON.parse(String(r.params_json || '{}')),
    trainSize: Number(r.train_size),
    validationSize: Number(r.validation_size),
    holdoutSize: Number(r.holdout_size),
    valLogLoss: r.val_log_loss !== null ? Number(r.val_log_loss) : null,
    valBrier: r.val_brier !== null ? Number(r.val_brier) : null,
    holdoutLogLoss: r.holdout_log_loss !== null ? Number(r.holdout_log_loss) : null,
    holdoutBrier: r.holdout_brier !== null ? Number(r.holdout_brier) : null,
    holdoutEce: r.holdout_ece !== null ? Number(r.holdout_ece) : null,
    holdoutAccuracy: r.holdout_accuracy !== null ? Number(r.holdout_accuracy) : null,
    isActive: Number(r.is_active) === 1,
    promotedFromVersion: r.promoted_from_version ? String(r.promoted_from_version) : null,
    promotionStatus: String(r.promotion_status) as ModelVersionRecord['promotionStatus'],
    promotionReason: r.promotion_reason ? String(r.promotion_reason) : null,
    createdAt: String(r.created_at),
  };
}

export function getActiveModelVersion(
  sportId: string,
  marketType = '1X2',
  leagueFilter = 'all'
): ModelVersionRecord | null {
  const row = db
    .prepare(
      `SELECT * FROM model_versions
       WHERE sport_id = ? AND market_type = ? AND league_filter = ? AND is_active = 1
       ORDER BY version_number DESC LIMIT 1`
    )
    .get(sportId, marketType, leagueFilter) as Record<string, unknown> | undefined;
  return row ? mapVersionRow(row) : null;
}

export function listModelVersions(sportId?: string, marketType?: string): ModelVersionRecord[] {
  const clauses: string[] = [];
  const args: string[] = [];
  if (sportId && sportId !== 'all') {
    clauses.push('sport_id = ?');
    args.push(sportId);
  }
  if (marketType && marketType !== 'all') {
    clauses.push('market_type = ?');
    args.push(marketType);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT * FROM model_versions ${where} ORDER BY created_at DESC LIMIT 60`)
    .all(...args) as Array<Record<string, unknown>>;
  return rows.map(mapVersionRow);
}

// Register a candidate model version and promote ONLY using validation-set metrics & quality gates (never holdout!)
export function registerCandidateModelVersion(input: {
  sportId: string;
  marketType: string;
  leagueFilter: string;
  weights: Record<string, number>;
  activeModels: string[];
  prunedModels: Array<{ model: string; reason: string }>;
  params: Record<string, unknown>;
  trainSize: number;
  validationSize: number;
  holdoutSize: number;
  valLogLoss: number | null;
  valBrier: number | null;
  holdoutLogLoss: number | null;
  holdoutBrier: number | null;
  holdoutEce: number | null;
  holdoutAccuracy: number | null;
  activeValLogLossOnSameSet?: number | null;
  baselineValLogLoss?: number | null;
  valEce?: number | null;
  minTrainSize?: number;
  minValSize?: number;
  minHoldoutSize?: number;
}): { record: ModelVersionRecord; promoted: boolean } {
  const currentActive = getActiveModelVersion(input.sportId, input.marketType, input.leagueFilter);
  const maxRow = db
    .prepare(
      'SELECT MAX(version_number) AS v FROM model_versions WHERE sport_id = ? AND market_type = ? AND league_filter = ?'
    )
    .get(input.sportId, input.marketType, input.leagueFilter) as { v: number | null };
  const nextVer = (maxRow.v ?? 0) + 1;
  const tag = `${input.sportId}-${input.marketType}-${input.leagueFilter}-v${nextVer}-${Date.now().toString(36).slice(-4)}`;

  const minTrain = input.minTrainSize ?? 30;
  const minVal = input.minValSize ?? 12;
  const minHoldout = input.minHoldoutSize ?? 12;

  let promoted = false;
  let promotionStatus: 'active' | 'rejected' = 'rejected';
  let reason = '';

  const candValLl = input.valLogLoss;
  const samplesOk =
    input.trainSize >= minTrain &&
    input.validationSize >= minVal &&
    input.holdoutSize >= minHoldout;
  const valLlValid = candValLl !== null && Number.isFinite(candValLl) && candValLl > 0;
  const eceOk = input.valEce === undefined || input.valEce === null || (Number.isFinite(input.valEce) && input.valEce <= 0.35);
  const beatsBaseline =
    input.baselineValLogLoss === undefined ||
    input.baselineValLogLoss === null ||
    (valLlValid && candValLl < input.baselineValLogLoss - 0.0005);

  if (!samplesOk) {
    reason = `Rejected: insufficient split sizes (train=${input.trainSize}/${minTrain}, val=${input.validationSize}/${minVal}, holdout=${input.holdoutSize}/${minHoldout}).`;
  } else if (!valLlValid) {
    reason = 'Rejected: candidate validation Log Loss is missing or non-finite.';
  } else if (!eceOk) {
    reason = `Rejected: validation ECE (${input.valEce?.toFixed(4)}) exceeds maximum allowed threshold (0.3500).`;
  } else if (!currentActive) {
    if (!beatsBaseline) {
      reason = `Rejected initial candidate: validation Log Loss (${candValLl.toFixed(4)}) did not beat naive baseline (${input.baselineValLogLoss!.toFixed(4)}) by >= 0.0005.`;
    } else {
      promoted = true;
      promotionStatus = 'active';
      const baseNote =
        input.baselineValLogLoss !== undefined && input.baselineValLogLoss !== null
          ? ` vs baseline ${input.baselineValLogLoss.toFixed(4)}`
          : '';
      reason = `Promoted initial version after passing quality gates (validation Log Loss ${candValLl.toFixed(4)}${baseNote}, train=${input.trainSize}, val=${input.validationSize}, holdout=${input.holdoutSize} reserved strictly for reporting).`;
    }
  } else {
    const prevValMetric = input.activeValLogLossOnSameSet ?? currentActive.valLogLoss;
    if (prevValMetric !== null && Number.isFinite(prevValMetric) && candValLl < prevValMetric - 0.0005) {
      if (!beatsBaseline) {
        reason = `Rejected: candidate (${candValLl.toFixed(4)}) did not beat naive baseline (${input.baselineValLogLoss!.toFixed(4)}).`;
      } else {
        promoted = true;
        promotionStatus = 'active';
        const delta = (prevValMetric - candValLl).toFixed(4);
        reason = `Promoted: validation Log Loss improved by ${delta} (${prevValMetric.toFixed(4)} → ${candValLl.toFixed(4)}) over ${currentActive.versionTag} on the same validation window. Holdout kept strictly for independent reporting.`;
      }
    } else {
      promoted = false;
      promotionStatus = 'rejected';
      reason = `Kept ${currentActive.versionTag} active: candidate validation Log Loss (${candValLl.toFixed(4)}) did not beat active (${prevValMetric !== null ? prevValMetric.toFixed(4) : 'N/A'}) by >= 0.0005.`;
    }
  }

  const id = randomUUID();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (promoted && currentActive) {
      db.prepare("UPDATE model_versions SET is_active = 0, promotion_status = 'archived' WHERE id = ?").run(
        currentActive.id
      );
    }
    db.prepare(`
      INSERT INTO model_versions(
        id, sport_id, market_type, league_filter, version_number, version_tag, model_name,
        weights_json, active_models_json, pruned_models_json, params_json,
        train_size, validation_size, holdout_size,
        val_log_loss, val_brier, holdout_log_loss, holdout_brier, holdout_ece, holdout_accuracy,
        is_active, promoted_from_version, promotion_status, promotion_reason
      ) VALUES (?, ?, ?, ?, ?, ?, 'ensemble', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.sportId,
      input.marketType,
      input.leagueFilter,
      nextVer,
      tag,
      JSON.stringify(input.weights),
      JSON.stringify(input.activeModels),
      JSON.stringify(input.prunedModels),
      JSON.stringify(input.params),
      input.trainSize,
      input.validationSize,
      input.holdoutSize,
      input.valLogLoss,
      input.valBrier,
      input.holdoutLogLoss,
      input.holdoutBrier,
      input.holdoutEce,
      input.holdoutAccuracy,
      promoted ? 1 : 0,
      currentActive?.versionTag ?? null,
      promotionStatus,
      reason
    );

    if (promoted) {
      // Keep ensemble_model_weights table synchronized for backward compatibility
      db.prepare(`
        INSERT INTO ensemble_model_weights(
          id, sport_id, league_filter, weights_json, method, train_size,
          validation_size, val_log_loss, val_brier, baseline_equal_log_loss, updated_at
        ) VALUES (?, ?, ?, ?, 'val_logloss_pruned_cv', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(sport_id, league_filter) DO UPDATE SET
          weights_json = excluded.weights_json,
          method = excluded.method,
          train_size = excluded.train_size,
          validation_size = excluded.validation_size,
          val_log_loss = excluded.val_log_loss,
          val_brier = excluded.val_brier,
          updated_at = CURRENT_TIMESTAMP
      `).run(
        randomUUID(),
        input.sportId,
        input.leagueFilter,
        JSON.stringify(input.weights),
        input.trainSize,
        input.validationSize,
        input.valLogLoss,
        input.valBrier,
        null
      );
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  const saved = db.prepare('SELECT * FROM model_versions WHERE id = ?').get(id) as Record<string, unknown>;
  return { record: mapVersionRow(saved), promoted };
}

export function rollbackModelVersion(versionId: string): ModelVersionRecord {
  const target = db.prepare('SELECT * FROM model_versions WHERE id = ?').get(versionId) as
    | Record<string, unknown>
    | undefined;
  if (!target) {
    throw new Error('Target model version not found.');
  }
  const sportId = String(target.sport_id);
  const marketType = String(target.market_type);
  const leagueFilter = String(target.league_filter);

  if (String(target.promotion_status) === 'rejected') {
    throw new Error('Cannot roll back to a rejected model version that failed validation gates.');
  }
  if (target.val_log_loss === null || !Number.isFinite(Number(target.val_log_loss))) {
    throw new Error('Cannot roll back to an unvalidated model version without validation Log Loss.');
  }
  const rollbackAt = new Date().toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE model_versions SET is_active = 0, promotion_status = CASE WHEN is_active = 1 THEN 'archived' ELSE promotion_status END
       WHERE sport_id = ? AND market_type = ? AND league_filter = ? AND id != ?`
    ).run(sportId, marketType, leagueFilter, versionId);

    db.prepare(
      "UPDATE model_versions SET is_active = 1, promotion_status = 'active', promotion_reason = COALESCE(promotion_reason, '') || ? WHERE id = ?"
    ).run(` [Manual rollback activated at ${rollbackAt}]`, versionId);

    db.prepare(`
      INSERT INTO ensemble_model_weights(
        id, sport_id, league_filter, weights_json, method, train_size,
        validation_size, val_log_loss, val_brier, updated_at
      ) VALUES (?, ?, ?, ?, 'rollback_restored', ?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(sport_id, league_filter) DO UPDATE SET
        weights_json = excluded.weights_json,
        method = 'rollback_restored',
        updated_at = CURRENT_TIMESTAMP
    `).run(
      randomUUID(),
      sportId,
      leagueFilter,
      String(target.weights_json),
      Number(target.train_size),
      Number(target.validation_size),
      target.val_log_loss !== null ? Number(target.val_log_loss) : null,
      target.val_brier !== null ? Number(target.val_brier) : null
    );
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }

  const updated = db.prepare('SELECT * FROM model_versions WHERE id = ?').get(versionId) as Record<string, unknown>;
  return mapVersionRow(updated);
}

// ---------------- Immutable Prediction Tracking ----------------
export interface TrackedPredictionInput {
  matchId?: string | null;
  sportId: string;
  leagueName?: string | null;
  homeTeam: string;
  awayTeam: string;
  kickoffAt?: string | null;
  predictedAt?: string;
  marketType: string;
  probabilities: { home: number; draw: number; away: number };
  mostLikelyOutcome: 'home' | 'draw' | 'away';
  modelsUsed: string[];
  modelVersionTag: string;
  ensembleWeights: Record<string, number>;
  oddsSnapshot: Record<string, unknown> | null;
  crystalbetOdds: Record<string, unknown> | null;
  confidenceLevel: 'Low' | 'Medium' | 'High';
  confidenceScore: number;
  confidenceFactors: Array<{ factor: string; score: number; weight: number; note: string }>;
  dataQualityScore: number;
  sourceType?: string;
}

export function recordTrackedPrediction(input: TrackedPredictionInput) {
  const id = randomUUID();
  const predictedAt =
    input.predictedAt && Number.isFinite(Date.parse(input.predictedAt))
      ? new Date(Date.parse(input.predictedAt)).toISOString()
      : new Date().toISOString();

  db.prepare(`
    INSERT INTO prediction_tracking(
      id, match_id, sport_id, league_name, home_team, away_team, kickoff_at, market_type, predicted_at,
      probabilities_json, most_likely_outcome, models_used_json, model_version_tag,
      ensemble_weights_json, odds_snapshot_json, crystalbet_odds_json,
      confidence_level, confidence_score, confidence_factors_json, data_quality_score, source_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.matchId ?? null,
    input.sportId,
    input.leagueName ?? null,
    input.homeTeam,
    input.awayTeam,
    input.kickoffAt ?? null,
    input.marketType,
    predictedAt,
    JSON.stringify(input.probabilities),
    input.mostLikelyOutcome,
    JSON.stringify(input.modelsUsed),
    input.modelVersionTag,
    JSON.stringify(input.ensembleWeights),
    input.oddsSnapshot ? JSON.stringify(input.oddsSnapshot) : null,
    input.crystalbetOdds ? JSON.stringify(input.crystalbetOdds) : null,
    input.confidenceLevel,
    input.confidenceScore,
    JSON.stringify(input.confidenceFactors),
    input.dataQualityScore,
    input.sourceType ?? 'live_inference'
  );
  return db.prepare('SELECT * FROM prediction_tracking WHERE id = ?').get(id);
}

// Attach actual results ONLY to unsettled rows that match sport/teams and kicked off at/after prediction time
export function settleTrackedPredictions(): { settled: number; skipped: number } {
  const unsettled = db
    .prepare(`
      SELECT pt.id, pt.match_id, pt.sport_id AS pt_sport_id, pt.home_team AS pt_home, pt.away_team AS pt_away,
             pt.market_type, pt.most_likely_outcome, pt.predicted_at, pt.probabilities_json, pt.crystalbet_odds_json, pt.odds_snapshot_json,
             hm.sport_id AS hm_sport_id, hm.home_team_norm, hm.away_team_norm, hm.kickoff_at AS hm_kickoff_at,
             hm.home_score, hm.away_score, hm.status, hm.source_type AS hm_source_type
      FROM prediction_tracking pt
      JOIN historical_matches hm ON hm.id = pt.match_id
      WHERE pt.settled_at IS NULL
        AND hm.status = 'finished'
        AND hm.source_type != 'demo'
        AND hm.home_score IS NOT NULL
        AND hm.away_score IS NOT NULL
    `)
    .all() as Array<{
    id: string;
    match_id: string;
    pt_sport_id: string;
    pt_home: string;
    pt_away: string;
    market_type: string;
    most_likely_outcome: 'home' | 'draw' | 'away';
    predicted_at: string;
    probabilities_json: string;
    crystalbet_odds_json: string | null;
    odds_snapshot_json: string | null;
    hm_sport_id: string;
    home_team_norm: string;
    away_team_norm: string;
    hm_kickoff_at: string;
    home_score: number;
    away_score: number;
  }>;

  let settled = 0;
  let skipped = 0;
  const updateStmt = db.prepare(`
    UPDATE prediction_tracking
    SET actual_outcome = ?, actual_score = ?, settled_at = ?,
        brier_error = ?, log_loss_error = ?, clv_pct = ?
    WHERE id = ? AND settled_at IS NULL
  `);

  for (const row of unsettled) {
    try {
      const ptSport = row.pt_sport_id.toLowerCase() === 'ice-hockey' ? 'hockey' : row.pt_sport_id.toLowerCase();
      const hmSport = row.hm_sport_id.toLowerCase() === 'ice-hockey' ? 'hockey' : row.hm_sport_id.toLowerCase();
      if (
        ptSport !== hmSport ||
        normalizeName(row.pt_home) !== row.home_team_norm ||
        normalizeName(row.pt_away) !== row.away_team_norm
      ) {
        skipped++;
        continue;
      }

      // Prevent retroactively settling a forecast against a match that already kicked off before prediction creation
      const koMs = Date.parse(row.hm_kickoff_at);
      const predMs = Date.parse(row.predicted_at);
      if (!Number.isFinite(koMs) || !Number.isFinite(predMs) || koMs < predMs) {
        skipped++;
        continue;
      }

      const probs = JSON.parse(row.probabilities_json) as { home: number; draw: number; away: number };
      const sumRaw = (probs.home ?? 0) + (probs.draw ?? 0) + (probs.away ?? 0);
      const scale = sumRaw <= 1.5 ? 1 : 100;
      const pH = (probs.home ?? 0) / scale;
      const pD = (probs.draw ?? 0) / scale;
      const pA = (probs.away ?? 0) / scale;
      const actual: 'home' | 'draw' | 'away' =
        row.home_score > row.away_score ? 'home' : row.home_score < row.away_score ? 'away' : 'draw';
      const yH = actual === 'home' ? 1 : 0;
      const yD = actual === 'draw' ? 1 : 0;
      const yA = actual === 'away' ? 1 : 0;
      const brier = Number(((pH - yH) ** 2 + (pD - yD) ** 2 + (pA - yA) ** 2).toFixed(4));
      const pAct = Math.max(1e-6, Math.min(1 - 1e-6, actual === 'home' ? pH : actual === 'draw' ? pD : pA));
      const logLoss = Number((-Math.log(pAct)).toFixed(4));

      // Compute true CLV for Home/Draw/Away ONLY when real Crystalbet opening+closing odds (with timestamps & complete legs) exist — never fall back to current_*!
      let clvPct: number | null = null;
      const cbSnap = row.crystalbet_odds_json
        ? (JSON.parse(row.crystalbet_odds_json) as {
            homeOdds?: number | null;
            drawOdds?: number | null;
            awayOdds?: number | null;
          })
        : null;
      if (cbSnap && (row.market_type === '1X2' || row.market_type === 'ML')) {
        const closing = db
          .prepare(`
            SELECT market_type, opening_home, opening_draw, opening_away, opening_at,
                   closing_home, closing_draw, closing_away, closing_at
            FROM historical_odds
            WHERE match_id = ?
              AND market_type = ?
              AND odds_phase = 'prematch'
              AND source_type != 'demo'
              AND is_crystalbet = 1
              AND opening_at IS NOT NULL
              AND closing_at IS NOT NULL
              AND closing_home IS NOT NULL AND closing_home > 1
              AND closing_away IS NOT NULL AND closing_away > 1
              AND NOT EXISTS (
                SELECT 1 FROM data_quarantine dq
                WHERE dq.status = 'quarantined' AND dq.entity_type = 'odds' AND dq.entity_id = historical_odds.id
              )
            ORDER BY closing_at DESC LIMIT 1
          `)
          .get(row.match_id, row.market_type) as
          | {
              market_type: '1X2' | 'ML';
              opening_home: number | null;
              opening_draw: number | null;
              opening_away: number | null;
              opening_at: string;
              closing_home: number;
              closing_draw: number | null;
              closing_away: number;
              closing_at: string;
            }
          | undefined;

        if (closing) {
          // Use strictly matched same-row opening & closing odds from the same match/market/bookmaker (zero cross-snapshot mixing!)
          const outcome = row.most_likely_outcome;
          const resClv = computeMarketTrueClv({
            marketType: closing.market_type,
            outcome,
            opening: {
              home: closing.opening_home,
              draw: closing.opening_draw,
              away: closing.opening_away,
              at: closing.opening_at,
            },
            closing: {
              home: closing.closing_home,
              draw: closing.closing_draw,
              away: closing.closing_away,
              at: closing.closing_at,
            },
          });
          if (resClv.valid) clvPct = resClv.clvPct;
        }
      }

      const info = updateStmt.run(
        actual,
        `${row.home_score}-${row.away_score}`,
        new Date().toISOString(),
        brier,
        logLoss,
        clvPct,
        row.id
      );
      if (info.changes > 0) settled++;
      else skipped++;
    } catch {
      skipped++;
    }
  }

  return { settled, skipped };
}

export function listTrackedPredictions(limit = 60) {
  const rows = db
    .prepare('SELECT * FROM prediction_tracking ORDER BY predicted_at DESC LIMIT ?')
    .all(Math.max(1, Math.min(200, limit))) as Array<Record<string, unknown>>;

  const settledSummary = db
    .prepare(`
      SELECT COUNT(*) AS n,
             AVG(brier_error) AS avg_brier,
             AVG(log_loss_error) AS avg_ll,
             AVG(clv_pct) AS avg_clv,
             SUM(CASE WHEN most_likely_outcome = actual_outcome THEN 1 ELSE 0 END) AS hits
      FROM prediction_tracking
      WHERE settled_at IS NOT NULL
    `)
    .get() as { n: number; avg_brier: number | null; avg_ll: number | null; avg_clv: number | null; hits: number | null };

  return {
    summary: {
      totalTracked: rows.length,
      settledCount: settledSummary.n,
      avgBrier: settledSummary.avg_brier !== null ? Number(settledSummary.avg_brier.toFixed(4)) : null,
      avgLogLoss: settledSummary.avg_ll !== null ? Number(settledSummary.avg_ll.toFixed(4)) : null,
      avgClvPct: settledSummary.avg_clv !== null ? Number(settledSummary.avg_clv.toFixed(2)) : null,
      accuracyPct:
        settledSummary.n > 0 && settledSummary.hits !== null
          ? Number(((settledSummary.hits / settledSummary.n) * 100).toFixed(1))
          : null,
    },
    rows: rows.map((r) => ({
      id: String(r.id),
      matchId: r.match_id ? String(r.match_id) : null,
      sportId: String(r.sport_id),
      leagueName: r.league_name ? String(r.league_name) : null,
      homeTeam: String(r.home_team),
      awayTeam: String(r.away_team),
      kickoffAt: r.kickoff_at ? String(r.kickoff_at) : null,
      marketType: String(r.market_type),
      predictedAt: String(r.predicted_at),
      probabilities: JSON.parse(String(r.probabilities_json || '{}')),
      mostLikelyOutcome: String(r.most_likely_outcome),
      modelsUsed: JSON.parse(String(r.models_used_json || '[]')),
      modelVersionTag: String(r.model_version_tag),
      ensembleWeights: JSON.parse(String(r.ensemble_weights_json || '{}')),
      oddsSnapshot: r.odds_snapshot_json ? JSON.parse(String(r.odds_snapshot_json)) : null,
      crystalbetOdds: r.crystalbet_odds_json ? JSON.parse(String(r.crystalbet_odds_json)) : null,
      confidenceLevel: String(r.confidence_level),
      confidenceScore: Number(r.confidence_score),
      confidenceFactors: JSON.parse(String(r.confidence_factors_json || '[]')),
      dataQualityScore: r.data_quality_score !== null ? Number(r.data_quality_score) : null,
      sourceType: String(r.source_type),
      actualOutcome: r.actual_outcome ? String(r.actual_outcome) : null,
      actualScore: r.actual_score ? String(r.actual_score) : null,
      settledAt: r.settled_at ? String(r.settled_at) : null,
      brierError: r.brier_error !== null ? Number(r.brier_error) : null,
      logLossError: r.log_loss_error !== null ? Number(r.log_loss_error) : null,
      clvPct: r.clv_pct !== null ? Number(r.clv_pct) : null,
    })),
  };
}
