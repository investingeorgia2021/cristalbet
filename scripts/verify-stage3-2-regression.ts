import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Strict isolation: temporary SQLite DB, NEVER production DB
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystal-stage3-2-'));
const tmpDbPath = path.join(tmpDir, 'stage3_2.sqlite');
process.env.SQLITE_PATH = tmpDbPath;

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function runTsxSubprocess(code: string, extraEnv?: Record<string, string>): string {
  return execFileSync(
    process.execPath,
    ['--import', 'tsx', '-e', code],
    {
      cwd: process.cwd(),
      env: { ...process.env, ...extraEnv },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  ).trim();
}

async function main() {
  const { db, normalizeName } = await import('../src/server/db.ts');
  const { runMigrations } = await import('../src/server/migrations.ts');
  const { parseTimestampMs } = await import('../src/server/featureEngine.ts');
  const {
    HAC_INFERENCE_NOTE,
    isSignificantAtAlpha,
    pairedDiffStats,
    runModelTournament,
    listModelTournaments,
  } = await import('../src/server/tournamentEngine.ts');

  try {
    // -------------------------------------------------------------------------
    // 1) Authentic Migration v11 -> v12 upgrade test (isolated SQLite file)
    // -------------------------------------------------------------------------
    console.log('1) Testing authentic Migration v11 -> v12 upgrade (zero data loss, backfill, indexes, 8 triggers, idempotency)...');
    const v11DbPath = path.join(tmpDir, 'v11_upgrade.sqlite');
    const upgradeCode = `
      import assert from 'node:assert/strict';
      const { db } = await import('./src/server/db.ts');
      const { runMigrations, getAppliedMigrations } = await import('./src/server/migrations.ts');

      const step11 = runMigrations({ maxVersion: 11 });
      assert.equal(step11.currentVersion, 11, 'Expected schema version 11');
      assert.equal(getAppliedMigrations().length, 11);

      const colsBefore = (table) =>
        new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map((r) => String(r.name)));

      assert.equal(colsBefore('historical_matches').has('injuries_observed_at'), false);
      assert.equal(colsBefore('historical_team_statistics').has('observed_at'), false);
      assert.equal(colsBefore('historical_team_statistics').has('imported_at'), false);
      assert.equal(colsBefore('historical_player_statistics').has('observed_at'), false);
      assert.equal(colsBefore('historical_player_statistics').has('imported_at'), false);
      assert.equal(colsBefore('model_tournament_runs').has('promotion_eligible'), false);
      assert.equal(colsBefore('model_tournament_runs').has('deployment_status'), false);

      // Seed authentic v11 records across matches, team/player stats, odds, prediction_tracking, and Stage 3 tables
      db.prepare(\`
        INSERT INTO historical_matches(
          id, sport_id, league_name, country, season, round, kickoff_at, match_date,
          home_team, away_team, home_team_norm, away_team_norm, status,
          home_score, away_score, ht_home_score, ht_away_score,
          injuries_json, source_type, provider_id, observed_at, imported_at, event_time
        ) VALUES (
          'm-v11-1', 'football', 'TestLeague', 'GE', '2025/26', 'R1',
          '2025-10-01T15:00:00Z', '2025-10-01', 'Alpha FC', 'Beta FC', 'alpha fc', 'beta fc',
          'finished', 2, 1, 1, 0,
          '[{"team":"home","player":"Striker A","status":"injured"}]',
          'imported', 'manual-csv-excel', '2025-10-01T12:00:00Z', '2025-10-01T12:05:00Z', '2025-10-01T15:00:00Z'
        )
      \`).run();

      db.prepare(\`
        INSERT INTO historical_team_statistics(
          id, match_id, team_side, team_name, possession, shots, shots_on_target, expected_goals,
          source_type, provider_id
        ) VALUES ('ts-v11-1', 'm-v11-1', 'home', 'Alpha FC', 58.5, 14, 6, 1.92, 'imported', 'manual-csv-excel')
      \`).run();

      db.prepare(\`
        INSERT INTO historical_player_statistics(
          id, match_id, team_side, team_name, player_name, player_name_norm, position,
          minutes_played, goals_or_points, assists, rating, absence_status, source_type, provider_id
        ) VALUES ('ps-v11-1', 'm-v11-1', 'home', 'Alpha FC', 'Striker A', 'striker a', 'FWD',
          90, 1, 1, 7.8, 'available', 'imported', 'manual-csv-excel')
      \`).run();

      db.prepare(\`
        INSERT INTO historical_odds(
          id, match_id, bookmaker_id, is_crystalbet, odds_phase, market_type, line,
          opening_home, opening_draw, opening_away, closing_home, closing_draw, closing_away,
          opening_at, closing_at, source_type, provider_id
        ) VALUES ('odd-v11-1', 'm-v11-1', 'crystalbet', 1, 'prematch', '1X2', '',
          2.10, 3.30, 3.50, 2.05, 3.35, 3.60,
          '2025-09-30T10:00:00Z', '2025-10-01T14:55:00Z', 'imported', 'manual-csv-excel')
      \`).run();

      db.prepare(\`
        INSERT INTO prediction_tracking(
          id, match_id, sport_id, league_name, home_team, away_team, kickoff_at, market_type,
          probabilities_json, most_likely_outcome, models_used_json, model_version_tag,
          ensemble_weights_json, confidence_level, confidence_score, source_type
        ) VALUES (
          'pt-v11-1', 'm-v11-1', 'football', 'TestLeague', 'Alpha FC', 'Beta FC', '2025-10-01T15:00:00Z', '1X2',
          '{"home":0.48,"draw":0.27,"away":0.25}', 'home', '["poisson"]', 'v11-test',
          '{"poisson":1}', 'Medium', 0.62, 'imported'
        )
      \`).run();

      db.prepare(\`
        INSERT INTO monte_carlo_simulations(
          id, match_id, sport_id, home_team, away_team, simulation_count, random_seed,
          model_version, input_snapshot_json, distribution_json, uncertainty_json, convergence_json, disclaimer
        ) VALUES ('mc-v11-1', 'm-v11-1', 'football', 'Alpha FC', 'Beta FC', 1000, 42,
          'v11', '{}', '{}', '{}', '{}', 'Statistical simulation only')
      \`).run();

      db.prepare(\`
        INSERT INTO feature_snapshots(
          id, match_id, sport_id, home_team, away_team, as_of_time, features_json, provenance_json
        ) VALUES ('fs-v11-1', 'm-v11-1', 'football', 'Alpha FC', 'Beta FC', '2025-10-01T12:00:00Z', '{}', '{}')
      \`).run();

      db.prepare(\`
        INSERT INTO model_tournament_runs(
          id, sport_id, market_type, status, sample_size, train_size, val_size, holdout_size,
          candidates_json, best_model, ensemble_json, ensemble_promoted, ensemble_reason, holdout_summary_json, warnings_json
        ) VALUES ('tr-v11-1', 'football', '1X2', 'completed', 120, 60, 30, 30,
          '[]', 'poisson', '{}', 0, 'legacy v11 run', '{}', '[]')
      \`).run();

      db.prepare(\`
        INSERT INTO calibration_evaluations(
          id, sport_id, market_type, status, sample_size, selected_method,
          methods_json, reliability_diagram_json, drift_json
        ) VALUES ('ce-v11-1', 'football', '1X2', 'evaluated', 80, 'platt', '{}', '[]', '{}')
      \`).run();

      // Snapshot original counts & rows before upgrade
      const tables = [
        'historical_matches', 'historical_team_statistics', 'historical_player_statistics',
        'historical_odds', 'prediction_tracking', 'monte_carlo_simulations',
        'feature_snapshots', 'model_tournament_runs', 'calibration_evaluations'
      ];
      const countsBefore = Object.fromEntries(
        tables.map((t) => [t, Number(db.prepare('SELECT COUNT(*) AS c FROM ' + t).get().c)])
      );
      const matchBefore = db.prepare('SELECT * FROM historical_matches WHERE id = ?').get('m-v11-1');
      const oddsBefore = db.prepare('SELECT * FROM historical_odds WHERE id = ?').get('odd-v11-1');
      const teamStatsBefore = db.prepare('SELECT * FROM historical_team_statistics WHERE id = ?').get('ts-v11-1');
      const playerStatsBefore = db.prepare('SELECT * FROM historical_player_statistics WHERE id = ?').get('ps-v11-1');

      // Run upgrade v11 -> v12
      const upgraded = runMigrations();
      assert.deepEqual(upgraded.applied, [12], 'Only migration 12 should apply');
      assert.equal(upgraded.currentVersion, 12);

      // Verify zero data loss across all 9 tables
      for (const t of tables) {
        const after = Number(db.prepare('SELECT COUNT(*) AS c FROM ' + t).get().c);
        assert.equal(after, countsBefore[t], 'Row count changed on table ' + t);
      }

      // Verify original data unchanged and new provenance columns backfilled
      const matchAfter = db.prepare('SELECT * FROM historical_matches WHERE id = ?').get('m-v11-1');
      assert.equal(matchAfter.home_score, matchBefore.home_score);
      assert.equal(matchAfter.away_score, matchBefore.away_score);
      assert.equal(matchAfter.injuries_json, matchBefore.injuries_json);
      assert.equal(matchAfter.injuries_observed_at, '2025-10-01T12:00:00Z');

      const oddsAfter = db.prepare('SELECT * FROM historical_odds WHERE id = ?').get('odd-v11-1');
      assert.equal(oddsAfter.closing_home, oddsBefore.closing_home);
      assert.equal(oddsAfter.opening_away, oddsBefore.opening_away);

      const tsAfter = db.prepare('SELECT * FROM historical_team_statistics WHERE id = ?').get('ts-v11-1');
      assert.equal(tsAfter.expected_goals, teamStatsBefore.expected_goals);
      assert.equal(tsAfter.possession, teamStatsBefore.possession);
      assert.ok(tsAfter.observed_at && tsAfter.imported_at, 'team stats PIT columns must be backfilled');

      const psAfter = db.prepare('SELECT * FROM historical_player_statistics WHERE id = ?').get('ps-v11-1');
      assert.equal(psAfter.goals_or_points, playerStatsBefore.goals_or_points);
      assert.equal(psAfter.rating, playerStatsBefore.rating);
      assert.ok(psAfter.observed_at && psAfter.imported_at, 'player stats PIT columns must be backfilled');

      const trAfter = db.prepare('SELECT * FROM model_tournament_runs WHERE id = ?').get('tr-v11-1');
      assert.equal(trAfter.promotion_eligible, 0);
      assert.equal(trAfter.deployment_status, 'not_deployed');
      assert.equal(trAfter.ensemble_reason, 'legacy v11 run');

      // Verify 3 new PIT indexes exist
      const idxNames = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => String(r.name))
      );
      for (const expectedIdx of ['hist_matches_pit_idx', 'hist_team_stats_pit_idx', 'hist_player_stats_pit_idx']) {
        assert.equal(idxNames.has(expectedIdx), true, 'Missing index: ' + expectedIdx);
      }

      // Verify all 8 immutability ABORT triggers exist and actually block UPDATE/DELETE on v11 rows
      const trigNames = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all().map((r) => String(r.name))
      );
      const expectedTrigs = [
        'mc_sim_no_update', 'mc_sim_no_delete',
        'feat_snap_no_update', 'feat_snap_no_delete',
        'tourn_no_update', 'tourn_no_delete',
        'cal_eval_no_update', 'cal_eval_no_delete',
      ];
      for (const tr of expectedTrigs) {
        assert.equal(trigNames.has(tr), true, 'Missing trigger: ' + tr);
      }

      const mustThrow = (sql, label) => {
        let threw = false;
        try {
          db.prepare(sql).run();
        } catch {
          threw = true;
        }
        assert.equal(threw, true, 'Expected ABORT trigger to block: ' + label);
      };
      mustThrow("UPDATE monte_carlo_simulations SET random_seed = 999 WHERE id = 'mc-v11-1'", 'mc_sim update');
      mustThrow("DELETE FROM monte_carlo_simulations WHERE id = 'mc-v11-1'", 'mc_sim delete');
      mustThrow("UPDATE feature_snapshots SET as_of_time = '2026-01-01T00:00:00Z' WHERE id = 'fs-v11-1'", 'feat_snap update');
      mustThrow("DELETE FROM feature_snapshots WHERE id = 'fs-v11-1'", 'feat_snap delete');
      mustThrow("UPDATE model_tournament_runs SET best_model = 'hacked' WHERE id = 'tr-v11-1'", 'tourn update');
      mustThrow("DELETE FROM model_tournament_runs WHERE id = 'tr-v11-1'", 'tourn delete');
      mustThrow("UPDATE calibration_evaluations SET selected_method = 'hacked' WHERE id = 'ce-v11-1'", 'cal_eval update');
      mustThrow("DELETE FROM calibration_evaluations WHERE id = 'ce-v11-1'", 'cal_eval delete');

      // Re-run migration: must be strictly idempotent
      const rerun = runMigrations();
      assert.equal(rerun.applied.length, 0, 'Migration v12 re-run must apply 0 migrations');
      assert.equal(rerun.currentVersion, 12);
      console.log('V11_TO_V12_OK');
    `;
    const upgradeOut = runTsxSubprocess(upgradeCode, { SQLITE_PATH: v11DbPath });
    assert.ok(upgradeOut.includes('V11_TO_V12_OK'), `Unexpected upgrade output: ${upgradeOut}`);
    console.log('   PASS: Authentic v11 -> v12 upgrade verified cleanly.');

    // -------------------------------------------------------------------------
    // 2) Deterministic Timezone Parsing across UTC, Asia/Tbilisi, America/New_York
    // -------------------------------------------------------------------------
    console.log('2) Testing deterministic UTC timestamp parsing across UTC, Asia/Tbilisi, America/New_York...');
    const tzCases: Array<{ input: string; expected: number | null }> = [
      { input: '2025-11-01T12:00:00Z', expected: Date.UTC(2025, 10, 1, 12, 0, 0) },
      { input: '2025-11-01T16:00:00+04:00', expected: Date.UTC(2025, 10, 1, 12, 0, 0) },
      { input: '2025-11-01T07:00:00-05:00', expected: Date.UTC(2025, 10, 1, 12, 0, 0) },
      { input: '2025-11-01T12:00:00', expected: Date.UTC(2025, 10, 1, 12, 0, 0) },
      { input: '2025-11-01 12:00:00', expected: Date.UTC(2025, 10, 1, 12, 0, 0) },
      { input: '2025-11-01', expected: Date.UTC(2025, 10, 1, 0, 0, 0) },
      { input: '2025-02-30', expected: null },
      { input: '2025-02-29T12:00:00Z', expected: null },
      { input: '2025-13-01T00:00:00Z', expected: null },
      { input: '2025-04-31 10:00:00', expected: null },
      { input: '2025-11-01T25:00:00Z', expected: null },
      { input: 'not-a-date', expected: null },
      { input: '', expected: null },
    ];
    // Direct in-process check
    for (const c of tzCases) {
      assert.equal(parseTimestampMs(c.input), c.expected, `In-process mismatch for "${c.input}"`);
    }
    const tzProbeScript = `
      import { parseTimestampMs } from './src/server/featureEngine.ts';
      const inputs = ${JSON.stringify(tzCases.map((c) => c.input))};
      const out = inputs.map((s) => parseTimestampMs(s));
      console.log(JSON.stringify(out));
    `;
    const tzResults: Array<Array<number | null>> = [];
    for (const tz of ['UTC', 'Asia/Tbilisi', 'America/New_York']) {
      const stdout = runTsxSubprocess(tzProbeScript, { TZ: tz, SQLITE_PATH: tmpDbPath });
      const parsed = JSON.parse(stdout) as Array<number | null>;
      assert.deepEqual(parsed, tzCases.map((c) => c.expected), `TZ=${tz} produced unexpected timestamps`);
      tzResults.push(parsed);
    }
    assert.deepEqual(tzResults[0], tzResults[1], 'UTC vs Asia/Tbilisi mismatch');
    assert.deepEqual(tzResults[0], tzResults[2], 'UTC vs America/New_York mismatch');
    console.log('   PASS: All 3 timezones produce byte-identical UTC ms and reject invalid calendar dates.');

    // -------------------------------------------------------------------------
    // 3) HAC Approximate Inference Label, Full IEEE-754 Precision & Borderline p-values
    // -------------------------------------------------------------------------
    console.log('3) Testing approximate HAC labeling, full IEEE-754 precision, and borderline alpha checks...');
    assert.equal(isSignificantAtAlpha(0.04999, 2.0, 50), true, '0.04999 < 0.05 must be significant');
    assert.equal(isSignificantAtAlpha(0.05000, 2.0, 50), false, '0.05000 must NOT be significant');
    assert.equal(isSignificantAtAlpha(0.05001, 2.0, 50), false, '0.05001 must NOT be significant');
    assert.equal(isSignificantAtAlpha(0.01, -2.5, 50), false, 'Negative t-stat must NOT be significant');

    const rngHac = makeRng(20260320);
    const lossesA: number[] = [];
    const lossesB: number[] = [];
    for (let i = 0; i < 65; i++) {
      const noise = (rngHac() - 0.5) * 0.19;
      lossesA.push(0.55 + noise * 0.5);
      lossesB.push(0.67 + noise);
    }
    const hac = pairedDiffStats(lossesA, lossesB, { useHac: true });
    assert.equal(hac.method, 'approximate_asymptotic_hac_student_t');
    assert.equal(hac.inferenceNote, HAC_INFERENCE_NOTE);
    assert.ok(/approximate/i.test(hac.inferenceNote) && /asymptotic/i.test(hac.inferenceNote));
    assert.ok(/not exact finite-sample/i.test(hac.inferenceNote));
    assert.ok(hac.pValue !== null && hac.tStat !== null && hac.standardError !== null);
    assert.notEqual(hac.tStat, Number(hac.tStat.toFixed(4)), 'tStat must retain full unrounded IEEE-754 precision');
    assert.notEqual(hac.standardError, Number(hac.standardError.toFixed(4)), 'standardError must retain full precision');
    assert.notEqual(hac.pValue, Number(hac.pValue.toFixed(4)), 'pValue must retain full precision (no 4-decimal truncation)');
    console.log(`   PASS: HAC labeled approximate/asymptotic; pValue=${hac.pValue} (full precision).`);

    // -------------------------------------------------------------------------
    // 4) Real Independent Expanding-Window Walk-Forward CV & Future Leakage Test
    // -------------------------------------------------------------------------
    console.log('4) Testing independent expanding-window walk-forward CV & zero future-data leakage...');
    runMigrations();
    const teams = ['Atlas FC', 'Beacon SC', 'Cedar United', 'Delta City', 'Echo Athletic', 'Falcon FC'];
    const strength: Record<string, number> = {
      'Atlas FC': 2.2,
      'Beacon SC': 1.9,
      'Cedar United': 1.6,
      'Delta City': 1.35,
      'Echo Athletic': 1.1,
      'Falcon FC': 0.9,
    };
    const rng = makeRng(20260322);
    const insertMatch = db.prepare(`
      INSERT INTO historical_matches(
        id, sport_id, league_name, country, season, round, kickoff_at, match_date,
        home_team, away_team, home_team_norm, away_team_norm, status,
        home_score, away_score, ht_home_score, ht_away_score,
        source_type, provider_id, observed_at, imported_at, event_time
      ) VALUES (?, 'football', 'WalkForwardLeague', 'INT', '2025/26', ?, ?, ?, ?, ?, ?, ?, 'finished', ?, ?, ?, ?, 'imported', 'manual-csv-excel', ?, ?, ?)
    `);

    const seededIds: Array<{ id: string; kickoff: string; homeScore: number; awayScore: number }> = [];
    const startMs = Date.parse('2025-01-10T15:00:00.000Z');
    for (let i = 0; i < 190; i++) {
      const h = teams[i % teams.length];
      const a = teams[(i + 1 + Math.floor(i / teams.length)) % teams.length];
      const ko = new Date(startMs + i * 2 * 86_400_000).toISOString();
      const obs = new Date(startMs + i * 2 * 86_400_000 - 3_600_000).toISOString();
      const hExp = strength[h] + 0.35;
      const aExp = strength[a];
      const hScore = Math.max(0, Math.round(hExp + (rng() - 0.48) * 1.8));
      const aScore = Math.max(0, Math.round(aExp + (rng() - 0.5) * 1.6));
      const id = `wf-${i}`;
      insertMatch.run(
        id,
        `R${Math.floor(i / 3) + 1}`,
        ko,
        ko.slice(0, 10),
        h,
        a,
        normalizeName(h),
        normalizeName(a),
        hScore,
        aScore,
        Math.floor(hScore / 2),
        Math.floor(aScore / 2),
        obs,
        obs,
        ko
      );
      seededIds.push({ id, kickoff: ko, homeScore: hScore, awayScore: aScore });
    }

    const baseReport = runModelTournament({ sportId: 'football', persist: true });
    assert.equal(baseReport.status, 'completed');
    assert.equal(baseReport.evaluationScheme, 'independent_expanding_window_walk_forward_cv');
    assert.equal(baseReport.inferenceNote, HAC_INFERENCE_NOTE);
    assert.ok(baseReport.foldMetrics.length >= 2, `Expected >= 2 independent folds, got ${baseReport.foldMetrics.length}`);

    for (let i = 0; i < baseReport.foldMetrics.length; i++) {
      const f = baseReport.foldMetrics[i];
      const tEnd = parseTimestampMs(f.trainEnd)!;
      const vStart = parseTimestampMs(f.validationStart)!;
      const vEnd = parseTimestampMs(f.validationEnd)!;
      const teStart = parseTimestampMs(f.testStart)!;
      assert.ok(f.trainSamples > 0 && f.validationSamples > 0 && f.testSamples > 0, `Fold ${i} must have non-empty splits`);
      assert.ok(tEnd <= vStart, `Fold ${i} train must end before validation starts`);
      assert.ok(vEnd <= teStart, `Fold ${i} validation must end before test starts`);
      assert.ok(Boolean(f.selectedModel), `Fold ${i} must declare selectedModel`);
      const wSum = Object.values(f.ensembleWeights).reduce((s, v) => s + v, 0);
      assert.ok(Math.abs(wSum - 1) <= 0.01, `Fold ${i} ensembleWeights must sum to ~1 (got ${wSum})`);
      assert.ok(Number.isFinite(f.metrics.ensembleLogLoss) && Number.isFinite(f.metrics.bestSingleLogLoss));
      assert.ok(parseTimestampMs(f.evaluationTimestamp) !== null, `Fold ${i} must have valid evaluationTimestamp`);
      if (i > 0) {
        assert.ok(
          f.trainSamples > baseReport.foldMetrics[i - 1].trainSamples,
          `Train window must strictly expand from fold ${i - 1} to ${i}`
        );
      }
    }

    // Confirm persisted listModelTournaments exposes Stage 3.2 fields
    const persisted = listModelTournaments({ sportId: 'football', limit: 1 });
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].evaluationScheme, 'independent_expanding_window_walk_forward_cv');
    assert.equal(persisted[0].inferenceNote, HAC_INFERENCE_NOTE);
    assert.ok(persisted[0].validationSelection && persisted[0].holdoutEvaluation);
    assert.equal(persisted[0].foldMetrics.length, baseReport.foldMetrics.length);

    // Leakage test A: mutate ALL matches strictly AFTER Fold 1 testEnd -> Fold 1 must be 100% IDENTICAL
    const fold1EndMs = parseTimestampMs(baseReport.foldMetrics[0].testEnd)!;
    const futureMatches = seededIds.filter((m) => parseTimestampMs(m.kickoff)! > fold1EndMs);
    assert.ok(futureMatches.length >= 20, 'Need future matches after Fold 1 testEnd to prove isolation');

    const updateScore = db.prepare('UPDATE historical_matches SET home_score = ?, away_score = ? WHERE id = ?');
    for (const m of futureMatches) {
      updateScore.run(0, 8, m.id);
    }
    const mutatedFutureReport = runModelTournament({ sportId: 'football', persist: false });
    const f1Base = baseReport.foldMetrics[0];
    const f1After = mutatedFutureReport.foldMetrics[0];
    assert.equal(f1After.selectedModel, f1Base.selectedModel, 'Fold 1 selectedModel leaked future data!');
    assert.deepEqual(f1After.ensembleWeights, f1Base.ensembleWeights, 'Fold 1 ensembleWeights leaked future data!');
    assert.deepEqual(f1After.metrics, f1Base.metrics, 'Fold 1 metrics leaked future data!');
    assert.equal(f1After.trainSamples, f1Base.trainSamples);
    assert.equal(f1After.validationSamples, f1Base.validationSamples);
    assert.equal(f1After.testSamples, f1Base.testSamples);

    // Restore scores before Holdout test
    for (const m of futureMatches) {
      updateScore.run(m.homeScore, m.awayScore, m.id);
    }
    console.log(`   PASS: ${baseReport.foldMetrics.length} expanding folds verified; zero leakage into Fold 1.`);

    // -------------------------------------------------------------------------
    // 5) Holdout Isolation & Shadow-Only Promotion Gate
    // -------------------------------------------------------------------------
    console.log('5) Testing Holdout isolation & shadow-only promotion gate...');
    assert.equal(baseReport.ensemble.promoted, false, 'Shadow-only: promoted must stay false');
    assert.equal(baseReport.ensemble.activeModelDeployed, false, 'Shadow-only: activeModelDeployed must stay false');
    assert.ok(['shadow_candidate', 'not_deployed'].includes(baseReport.ensemble.deploymentStatus));

    // Corrupt ONLY final Holdout window matches with strength-inverting upsets (prevents constant-class shortcut)
    const holdoutStartIdx = seededIds.length - baseReport.holdoutSize;
    for (let i = holdoutStartIdx; i < seededIds.length; i++) {
      const m = seededIds[i];
      const h = teams[i % teams.length];
      const a = teams[(i + 1 + Math.floor(i / teams.length)) % teams.length];
      const homeFavored = strength[h] + 0.35 >= strength[a];
      if (i % 3 === 0) {
        updateScore.run(2, 2, m.id); // unexpected draw on alternating matches
      } else if (homeFavored) {
        updateScore.run(0, 6, m.id); // massive away upset against strong home team
      } else {
        updateScore.run(6, 0, m.id); // massive home upset against strong away team
      }
    }
    const badHoldoutReport = runModelTournament({ sportId: 'football', persist: false });

    // Validation selection & ensemble weights MUST remain 100% untouched by Holdout corruption
    assert.equal(
      badHoldoutReport.validationSelection.bestModel,
      baseReport.validationSelection.bestModel,
      'Holdout mutation altered validationSelection.bestModel!'
    );
    assert.deepEqual(
      badHoldoutReport.validationSelection.ensembleWeights,
      baseReport.validationSelection.ensembleWeights,
      'Holdout mutation altered validationSelection.ensembleWeights!'
    );
    assert.equal(
      badHoldoutReport.holdoutEvaluation.passesHoldoutVerification,
      false,
      `Corrupted Holdout must fail holdout verification (ensLL=${badHoldoutReport.holdoutEvaluation.ensembleHoldoutLogLoss}, valLL=${badHoldoutReport.validationSelection.valLogLoss}, baseLL=${badHoldoutReport.holdoutEvaluation.baselineHoldoutLogLoss})`
    );
    assert.equal(badHoldoutReport.ensemble.holdoutVerified, false);
    assert.equal(badHoldoutReport.ensemble.promotionEligible, false);
    assert.equal(badHoldoutReport.ensemble.promoted, false);
    assert.equal(badHoldoutReport.ensemble.activeModelDeployed, false);
    assert.equal(badHoldoutReport.ensemble.deploymentStatus, 'not_deployed');
    console.log('   PASS: Holdout failure blocked verification/eligibility without altering Val selection or weights.');

    console.log('\nALL STAGE 3.2 REGRESSION CHECKS PASSED (isolated SQLite).');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('STAGE 3.2 REGRESSION FAILED:', err);
  process.exit(1);
});
