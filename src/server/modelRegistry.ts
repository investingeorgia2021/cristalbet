import { randomUUID } from 'node:crypto';
import { db } from './db.ts';
import { computeTrueClv } from './sportModels.ts';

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

// Register a candidate model version and promote ONLY when validation/holdout Log Loss improves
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
}): { record: ModelVersionRecord; promoted: boolean } {
  const currentActive = getActiveModelVersion(input.sportId, input.marketType, input.leagueFilter);
  const maxRow = db
    .prepare(
      'SELECT MAX(version_number) AS v FROM model_versions WHERE sport_id = ? AND market_type = ? AND league_filter = ?'
    )
    .get(input.sportId, input.marketType, input.leagueFilter) as { v: number | null };
  const nextVer = (maxRow.v ?? 0) + 1;
  const tag = `${input.sportId}-${input.marketType}-${input.leagueFilter}-v${nextVer}-${Date.now().toString(36).slice(-4)}`;

  let promoted = false;
  let promotionStatus: 'active' | 'rejected' = 'rejected';
  let reason = '';

  const candMetric = input.holdoutLogLoss ?? input.valLogLoss;
  const prevMetric = currentActive ? (currentActive.holdoutLogLoss ?? currentActive.valLogLoss) : null;

  if (!currentActive) {
    promoted = true;
    promotionStatus = 'active';
    reason = `Initial promoted version (holdout Log Loss ${candMetric !== null ? candMetric.toFixed(4) : 'N/A'}, n=${input.holdoutSize}).`;
  } else if (candMetric !== null && prevMetric !== null && candMetric < prevMetric - 0.0005) {
    promoted = true;
    promotionStatus = 'active';
    const delta = (prevMetric - candMetric).toFixed(4);
    reason = `Promoted: out-of-sample Log Loss improved by ${delta} (${prevMetric.toFixed(4)} → ${candMetric.toFixed(4)}) over ${currentActive.versionTag}.`;
  } else {
    promoted = false;
    promotionStatus = 'rejected';
    reason = `Kept ${currentActive.versionTag} active: candidate Log Loss (${candMetric !== null ? candMetric.toFixed(4) : 'N/A'}) did not beat active (${prevMetric !== null ? prevMetric.toFixed(4) : 'N/A'}) by >= 0.0005.`;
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

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      `UPDATE model_versions SET is_active = 0, promotion_status = CASE WHEN is_active = 1 THEN 'archived' ELSE promotion_status END
       WHERE sport_id = ? AND market_type = ? AND league_filter = ? AND id != ?`
    ).run(sportId, marketType, leagueFilter, versionId);

    db.prepare(
      "UPDATE model_versions SET is_active = 1, promotion_status = 'active', promotion_reason = COALESCE(promotion_reason, '') || ' [Manual rollback activated]' WHERE id = ?"
    ).run(versionId);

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
  db.prepare(`
    INSERT INTO prediction_tracking(
      id, match_id, sport_id, league_name, home_team, away_team, kickoff_at, market_type,
      probabilities_json, most_likely_outcome, models_used_json, model_version_tag,
      ensemble_weights_json, odds_snapshot_json, crystalbet_odds_json,
      confidence_level, confidence_score, confidence_factors_json, data_quality_score, source_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    input.matchId ?? null,
    input.sportId,
    input.leagueName ?? null,
    input.homeTeam,
    input.awayTeam,
    input.kickoffAt ?? null,
    input.marketType,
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

// Attach actual results ONLY to unsettled rows — never modifies original forecast fields (trigger enforced)
export function settleTrackedPredictions(): { settled: number; skipped: number } {
  const unsettled = db
    .prepare(`
      SELECT pt.id, pt.match_id, pt.probabilities_json, pt.crystalbet_odds_json, pt.odds_snapshot_json,
             hm.home_score, hm.away_score, hm.status
      FROM prediction_tracking pt
      JOIN historical_matches hm ON hm.id = pt.match_id
      WHERE pt.settled_at IS NULL AND hm.status = 'finished'
        AND hm.home_score IS NOT NULL AND hm.away_score IS NOT NULL
    `)
    .all() as Array<{
    id: string;
    match_id: string;
    probabilities_json: string;
    crystalbet_odds_json: string | null;
    odds_snapshot_json: string | null;
    home_score: number;
    away_score: number;
  }>;

  let settled = 0;
  let skipped = 0;
  const updateStmt = db.prepare(`
    UPDATE prediction_tracking
    SET actual_outcome = ?, actual_score = ?, settled_at = CURRENT_TIMESTAMP,
        brier_error = ?, log_loss_error = ?, clv_pct = ?
    WHERE id = ?
  `);

  for (const row of unsettled) {
    try {
      const probs = JSON.parse(row.probabilities_json) as { home: number; draw: number; away: number };
      const pH = probs.home / 100;
      const pD = probs.draw / 100;
      const pA = probs.away / 100;
      const actual: 'home' | 'draw' | 'away' =
        row.home_score > row.away_score ? 'home' : row.home_score < row.away_score ? 'away' : 'draw';
      const yH = actual === 'home' ? 1 : 0;
      const yD = actual === 'draw' ? 1 : 0;
      const yA = actual === 'away' ? 1 : 0;
      const brier = Number(((pH - yH) ** 2 + (pD - yD) ** 2 + (pA - yA) ** 2).toFixed(4));
      const pAct = Math.max(1e-6, Math.min(1 - 1e-6, actual === 'home' ? pH : actual === 'draw' ? pD : pA));
      const logLoss = Number((-Math.log(pAct)).toFixed(4));

      // Compute true CLV if Crystalbet or closing benchmark odds exist in historical_odds
      let clvPct: number | null = null;
      const cbSnap = row.crystalbet_odds_json
        ? (JSON.parse(row.crystalbet_odds_json) as { homeOdds?: number | null })
        : null;
      const closing = db
        .prepare(`
          SELECT closing_home, closing_draw, closing_away, current_home, current_draw, current_away
          FROM historical_odds
          WHERE match_id = ? AND market_type = '1X2'
          ORDER BY is_crystalbet DESC, updated_at DESC LIMIT 1
        `)
        .get(row.match_id) as
        | {
            closing_home: number | null;
            closing_draw: number | null;
            closing_away: number | null;
            current_home: number | null;
            current_draw: number | null;
            current_away: number | null;
          }
        | undefined;
      if (cbSnap?.homeOdds && closing) {
        const ch = closing.closing_home ?? closing.current_home;
        const cd = closing.closing_draw ?? closing.current_draw;
        const ca = closing.closing_away ?? closing.current_away;
        if (ch && ca && ch > 1 && ca > 1) {
          const sum = 1 / ch + (cd && cd > 1 ? 1 / cd : 0) + 1 / ca;
          const fairCloseH = (1 / ch) / sum;
          clvPct = computeTrueClv({ openingOdds: cbSnap.homeOdds, closingFairProb: fairCloseH }).clvPct;
        }
      }

      updateStmt.run(actual, `${row.home_score}-${row.away_score}`, brier, logLoss, clvPct, row.id);
      settled++;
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
