import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

// Isolated temp SQLite DB so existing user data is never touched
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystal-audit-test-'));
const tmpDb = path.join(tmpDir, 'audit.sqlite');
process.env.SQLITE_PATH = tmpDb;
process.env.SPORTS_ADMIN_TOKEN = 'audit-secret-token-98765';

async function main() {
  const { runMigrations, getAppliedMigrations } = await import('../src/server/migrations.ts');
  const { db } = await import('../src/server/db.ts');
  const { registerHistoricalApi } = await import('../src/server/historicalApi.ts');
  const { computeTrueClv } = await import('../src/server/sportModels.ts');
  const {
    registerCandidateModelVersion,
    recordTrackedPrediction,
    settleTrackedPredictions,
    rollbackModelVersion,
    getActiveModelVersion,
  } = await import('../src/server/modelRegistry.ts');
  const {
    retrainAndPromoteModel,
    runRollingTimeSeriesCV,
    computeCrystalbetClvSummary,
    MIN_TOTAL_RETRAIN_SIZE,
  } = await import('../src/server/quantEngine.ts');
  const { predictHistoricalMatchup } = await import('../src/server/analyticsEngine.ts');

  const authHeader = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}`,
  };

  console.log('A) Migration idempotency (v1 -> v5)...');
  const mig1 = runMigrations();
  const mig2 = runMigrations();
  assert.equal(mig1.currentVersion, 5, 'Expected schema version 5');
  assert.equal(mig2.applied.length, 0, 'Second migration run must apply 0 migrations');
  assert.equal(getAppliedMigrations().length, 5);
  console.log('   PASS: Migrations v1..v5 idempotent.');

  // Helper to insert matches
  const insertMatch = db.prepare(`
    INSERT INTO historical_matches(
      id, sport_id, league_name, season, kickoff_at, match_date,
      home_team, away_team, home_team_norm, away_team_norm,
      status, home_score, away_score, source_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')
  `);

  const insertOdds = db.prepare(`
    INSERT INTO historical_odds(
      id, match_id, bookmaker_id, is_crystalbet, market_type, odds_phase,
      opening_home, opening_draw, opening_away, opening_at,
      current_home, current_draw, current_away,
      closing_home, closing_draw, closing_away, closing_at,
      source_type
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')
  `);

  console.log('B) Unit tests for True CLV formula & sign direction...');
  // Opening 2.40 vs closing fair prob 0.50 (fair odds 2.00) -> +20.0%
  const clvPos = computeTrueClv({ openingOdds: 2.40, closingFairProb: 0.50 });
  assert.equal(clvPos.clvPct, 20.0);
  // Opening 1.80 vs closing fair prob 0.50 (fair odds 2.00) -> -10.0%
  const clvNeg = computeTrueClv({ openingOdds: 1.80, closingFairProb: 0.50 });
  assert.equal(clvNeg.clvPct, -10.0);
  // Invalid inputs return null
  assert.equal(computeTrueClv({ openingOdds: 1.0, closingFairProb: 0.5 }).clvPct, null);
  assert.equal(computeTrueClv({ openingOdds: 2.0, closingFairProb: 0 }).clvPct, null);
  assert.equal(computeTrueClv({ openingOdds: 2.0, closingFairProb: 1 }).clvPct, null);
  assert.equal(computeTrueClv({ openingOdds: null, closingFairProb: 0.5 }).clvPct, null);

  // Empty DB CLV summary returns nulls (never invents CLV)
  const emptyClv = computeCrystalbetClvSummary('football');
  assert.equal(emptyClv.sampleCount, 0);
  assert.equal(emptyClv.crystalbetAvgClvPct, null);
  assert.equal(emptyClv.benchmarkAvgClvPct, null);
  assert.equal(emptyClv.positiveClvSharePct, null);
  console.log('   PASS: True CLV formula, sign direction, and empty-DB null behavior verified.');

  console.log('C) Testing CLV completeness filtering (incomplete 1X2, missing closing_at, current_* fallback, reversed timestamps)...');
  const koPast = new Date(Date.UTC(2025, 4, 1, 18, 0)).toISOString();
  const tOpen = new Date(Date.UTC(2025, 4, 1, 10, 0)).toISOString();
  const tClose = new Date(Date.UTC(2025, 4, 1, 17, 50)).toISOString();
  const tBeforeOpen = new Date(Date.UTC(2025, 4, 1, 8, 0)).toISOString();

  insertMatch.run('m-clv-1', 'football', 'TestL', '2025', koPast, '2025-05-01', 'Alpha', 'Beta', 'alpha', 'beta', 'finished', 2, 1);
  insertMatch.run('m-clv-2', 'football', 'TestL', '2025', koPast, '2025-05-01', 'Gamma', 'Delta', 'gamma', 'delta', 'finished', 1, 1);
  insertMatch.run('m-clv-3', 'football', 'TestL', '2025', koPast, '2025-05-01', 'Eps', 'Zeta', 'eps', 'zeta', 'finished', 0, 2);
  insertMatch.run('m-clv-4', 'football', 'TestL', '2025', koPast, '2025-05-01', 'Eta', 'Theta', 'eta', 'theta', 'finished', 3, 0);
  insertMatch.run('m-clv-5', 'football', 'TestL', '2025', koPast, '2025-05-01', 'Iota', 'Kappa', 'iota', 'kappa', 'finished', 1, 0);
  // Valid Crystalbet 1X2 row: closing (2.0, 4.0, 4.0) => sum = 0.5+0.25+0.25 = 1.00 => fairHome = 0.50; opening 2.40 => CLV = +20.0%
  insertOdds.run('o-valid-cb', 'm-clv-1', 'crystalbet', 1, '1X2', 'prematch', 2.4, 3.5, 3.1, tOpen, 2.2, 3.6, 3.3, 2.0, 4.0, 4.0, tClose);
  // Valid Benchmark 1X2 row: closing (2.0, 4.0, 4.0) => fairHome = 0.50; opening 1.80 => CLV = -10.0%
  insertOdds.run('o-valid-bm', 'm-clv-1', 'pinnacle', 0, '1X2', 'prematch', 1.8, 3.9, 4.5, tOpen, 1.9, 3.9, 4.2, 2.0, 4.0, 4.0, tClose);
  // Excluded: missing closing_draw in 1X2
  insertOdds.run('o-nodraw', 'm-clv-2', 'crystalbet', 1, '1X2', 'prematch', 2.5, 3.5, 3.0, tOpen, 2.4, 3.5, 3.0, 2.0, null, 4.0, tClose);
  // Excluded: missing closing_at (even though current_* exists!)
  insertOdds.run('o-nocloseat', 'm-clv-3', 'crystalbet', 1, '1X2', 'prematch', 2.5, 3.5, 3.0, tOpen, 2.0, 4.0, 4.0, null, null, null, null);
  // Excluded: closing_at < opening_at
  insertOdds.run('o-reversed', 'm-clv-4', 'crystalbet', 1, '1X2', 'prematch', 2.5, 3.5, 3.0, tOpen, 2.0, 4.0, 4.0, 2.0, 4.0, 4.0, tBeforeOpen);
  // Excluded: odds_phase = 'live'
  insertOdds.run('o-live', 'm-clv-5', 'crystalbet', 1, '1X2', 'live', 2.5, 3.5, 3.0, tOpen, 2.0, 4.0, 4.0, 2.0, 4.0, 4.0, tClose);

  const clvRes = computeCrystalbetClvSummary('football');
  assert.equal(clvRes.crystalbetCount, 1, 'Only 1 complete prematch Crystalbet 1X2 row should count');
  assert.equal(clvRes.benchmarkCount, 1, 'Only 1 complete prematch benchmark 1X2 row should count');
  assert.equal(clvRes.crystalbetAvgClvPct, 20.0, 'Crystalbet true CLV must equal exactly +20.0%');
  assert.equal(clvRes.benchmarkAvgClvPct, -10.0, 'Benchmark true CLV must equal exactly -10.0%');
  assert.equal(clvRes.positiveClvSharePct, 100.0);
  assert.equal(clvRes.excludedIncompleteCount, 2, 'Missing draw + reversed timestamps must be counted as excluded');
  console.log('   PASS: Incomplete 1X2, missing closing_at, live odds, and reversed timestamps strictly excluded.');

  console.log('D) Testing Prediction-to-Match association & settlement protections...');
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  registerHistoricalApi(app);
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const pastMatchId = 'm-past-assoc';
    const futureMatchId = 'm-future-assoc';
    const wrongSportMatchId = 'm-bball-assoc';
    const futureKo = new Date(Date.now() + 6 * 3600_000).toISOString();

    insertMatch.run(pastMatchId, 'football', 'L1', '2025', koPast, '2025-05-01', 'TeamA', 'TeamB', 'teama', 'teamb', 'finished', 1, 0);
    insertMatch.run(futureMatchId, 'football', 'L1', '2026', futureKo, futureKo.slice(0, 10), 'TeamA', 'TeamB', 'teama', 'teamb', 'prematch', null, null);
    insertMatch.run(wrongSportMatchId, 'basketball', 'NBA', '2026', futureKo, futureKo.slice(0, 10), 'TeamA', 'TeamB', 'teama', 'teamb', 'prematch', null, null);

    // 1) Past matchId explicitly passed -> 400
    const rPastId = await fetch(`${base}/api/historical/predictions/track`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ sportId: 'football', homeTeam: 'TeamA', awayTeam: 'TeamB', matchId: pastMatchId }),
    });
    assert.equal(rPastId.status, 400, 'Explicit finished matchId must be rejected with 400');

    // 2) Mismatched sport matchId -> 400
    const rWrongSport = await fetch(`${base}/api/historical/predictions/track`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ sportId: 'football', homeTeam: 'TeamA', awayTeam: 'TeamB', matchId: wrongSportMatchId }),
    });
    assert.equal(rWrongSport.status, 400, 'Mismatched sport matchId must be rejected with 400');

    // 3) Mismatched teams matchId -> 400
    const rWrongTeam = await fetch(`${base}/api/historical/predictions/track`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ sportId: 'football', homeTeam: 'TeamA', awayTeam: 'OtherTeam', matchId: futureMatchId }),
    });
    assert.equal(rWrongTeam.status, 400, 'Mismatched teams matchId must be rejected with 400');

    // 4) Team pair with NO future match -> match_id is null
    const rNoFuture = await fetch(`${base}/api/historical/predictions/track`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ sportId: 'football', homeTeam: 'Alpha', awayTeam: 'Beta' }),
    });
    assert.equal(rNoFuture.status, 201);
    const noFutureJson = await rNoFuture.json();
    assert.equal(noFutureJson.tracked.match_id, null, 'Must leave match_id null when only past matches exist');

    // 5) Team pair WITH future match -> binds to futureMatchId (never pastMatchId!)
    const rFuture = await fetch(`${base}/api/historical/predictions/track`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ sportId: 'football', homeTeam: 'TeamA', awayTeam: 'TeamB' }),
    });
    assert.equal(rFuture.status, 201);
    const futureJson = await rFuture.json();
    assert.equal(futureJson.tracked.match_id, futureMatchId);

    // 6) Direct DB retroactive tracked row linked to already-finished match -> settle MUST skip it!
    recordTrackedPrediction({
      matchId: pastMatchId,
      sportId: 'football',
      homeTeam: 'TeamA',
      awayTeam: 'TeamB',
      predictedAt: new Date().toISOString(),
      marketType: '1X2',
      probabilities: { home: 50, draw: 25, away: 25 },
      mostLikelyOutcome: 'home',
      modelsUsed: ['elo'],
      modelVersionTag: 'retro-test',
      ensembleWeights: { elo: 1 },
      oddsSnapshot: null,
      crystalbetOdds: null,
      confidenceLevel: 'Low',
      confidenceScore: 30,
      confidenceFactors: [],
      dataQualityScore: 50,
    });
    const retroSettle = settleTrackedPredictions();
    assert.equal(retroSettle.settled, 0, 'Retroactive prediction for past match must NEVER settle');
    assert.ok(retroSettle.skipped >= 1);

    // 7) Finish future match WITHOUT closing_at (only current_* odds) -> settles cleanly with clv_pct === null!
    insertOdds.run('o-future-noclosing', futureMatchId, 'crystalbet', 1, '1X2', 'prematch', 2.4, 3.4, 3.0, tOpen, 2.1, 3.5, 3.5, null, null, null, null);
    db.prepare("UPDATE historical_matches SET status = 'finished', home_score = 2, away_score = 0 WHERE id = ?").run(futureMatchId);
    const goodSettle = settleTrackedPredictions();
    assert.equal(goodSettle.settled, 1, 'Valid future match should settle once finished');
    const settledRow = db
      .prepare('SELECT actual_outcome, actual_score, clv_pct FROM prediction_tracking WHERE id = ?')
      .get(futureJson.tracked.id) as { actual_outcome: string; actual_score: string; clv_pct: number | null };
    assert.equal(settledRow.actual_outcome, 'home');
    assert.equal(settledRow.actual_score, '2-0');
    assert.equal(settledRow.clv_pct, null, 'Must NOT treat current_* odds as closing odds when computing CLV');

    // 8) Unauthorized mutation check
    const unauth = await fetch(`${base}/api/historical/predictions/settle`, { method: 'POST' });
    assert.equal(unauth.status, 401, 'Admin mutation must require authorization');

    console.log('   PASS: Prediction-to-match validation, retroactive protection, no-current-fallback CLV, and auth checks passed.');

    console.log('E) Testing Model Promotion gates (minimums, no blind initial auto-promote, validation-only comparison, rollback)...');
    // Insufficient matches (< 60) must throw
    assert.throws(
      () => retrainAndPromoteModel({ sportId: 'football' }),
      new RegExp(`${MIN_TOTAL_RETRAIN_SIZE}`),
      'Retraining with fewer than MIN_TOTAL_RETRAIN_SIZE matches must abort'
    );

    // First model failing quality gate (worse than naive uniform baseline) must NOT auto-promote!
    const badInitial = registerCandidateModelVersion({
      sportId: 'volleyball',
      marketType: 'ML',
      leagueFilter: 'all',
      weights: { elo: 1 },
      activeModels: ['elo'],
      prunedModels: [],
      params: {},
      trainSize: 40,
      validationSize: 15,
      holdoutSize: 15,
      valLogLoss: 0.75,
      valBrier: 0.28,
      holdoutLogLoss: 0.40, // GREAT holdout must NOT rescue bad validation!
      holdoutBrier: 0.15,
      holdoutEce: 0.02,
      holdoutAccuracy: 80,
      baselineValLogLoss: 0.6931,
      valEce: 0.08,
    });
    assert.equal(badInitial.promoted, false, 'Initial candidate failing baseline on validation must NOT auto-promote');
    assert.equal(getActiveModelVersion('volleyball', 'ML', 'all'), null);

    // Initial model passing quality gate promotes
    const goodInitial = registerCandidateModelVersion({
      sportId: 'volleyball',
      marketType: 'ML',
      leagueFilter: 'all',
      weights: { elo: 1 },
      activeModels: ['elo'],
      prunedModels: [],
      params: {},
      trainSize: 40,
      validationSize: 15,
      holdoutSize: 15,
      valLogLoss: 0.62,
      valBrier: 0.22,
      holdoutLogLoss: 0.65,
      holdoutBrier: 0.23,
      holdoutEce: 0.05,
      holdoutAccuracy: 65,
      baselineValLogLoss: 0.6931,
      valEce: 0.05,
    });
    assert.equal(goodInitial.promoted, true);

    // Candidate with AMAZING holdout (0.30) but WORSE validation (0.66 vs 0.62) must be REJECTED (no holdout leakage!)
    const holdoutTrap = registerCandidateModelVersion({
      sportId: 'volleyball',
      marketType: 'ML',
      leagueFilter: 'all',
      weights: { elo: 0.5, bayesian: 0.5 },
      activeModels: ['elo', 'bayesian'],
      prunedModels: [],
      params: {},
      trainSize: 40,
      validationSize: 15,
      holdoutSize: 15,
      valLogLoss: 0.66,
      valBrier: 0.24,
      holdoutLogLoss: 0.30,
      holdoutBrier: 0.12,
      holdoutEce: 0.02,
      holdoutAccuracy: 90,
      activeValLogLossOnSameSet: 0.62,
      baselineValLogLoss: 0.6931,
      valEce: 0.06,
    });
    assert.equal(holdoutTrap.promoted, false, 'Candidate worse on validation must be rejected regardless of holdout');
    assert.equal(getActiveModelVersion('volleyball', 'ML', 'all')?.id, goodInitial.record.id);

    // Better validation promotes cleanly, then rollback restores initial version
    const betterVal = registerCandidateModelVersion({
      sportId: 'volleyball',
      marketType: 'ML',
      leagueFilter: 'all',
      weights: { elo: 0.7, bayesian: 0.3 },
      activeModels: ['elo', 'bayesian'],
      prunedModels: [],
      params: {},
      trainSize: 40,
      validationSize: 15,
      holdoutSize: 15,
      valLogLoss: 0.59,
      valBrier: 0.20,
      holdoutLogLoss: 0.67,
      holdoutBrier: 0.24,
      holdoutEce: 0.05,
      holdoutAccuracy: 64,
      activeValLogLossOnSameSet: 0.62,
      baselineValLogLoss: 0.6931,
      valEce: 0.05,
    });
    assert.equal(betterVal.promoted, true);
    const rolled = rollbackModelVersion(goodInitial.record.id);
    assert.equal(rolled.isActive, true);
    assert.equal(getActiveModelVersion('volleyball', 'ML', 'all')?.id, goodInitial.record.id);
    console.log('   PASS: Minimum sample rejection, no blind auto-promote, holdout isolation, and rollback verified.');

    console.log('F) Testing Sport Probability Normalization (3-way vs 2-way) & Disjoint Rolling CV...');
    // Insert 70 basketball matches for 2-way normalization & rolling CV verification
    const bTeams = ['Lakers', 'Celtics', 'Bucks', 'Nuggets', 'Heat', 'Suns'];
    let day = 0;
    for (let r = 0; r < 3; r++) {
      for (let i = 0; i < bTeams.length; i++) {
        for (let j = 0; j < bTeams.length; j++) {
          if (i === j || day >= 70) continue;
          day++;
          const ko = new Date(Date.UTC(2025, 0, 1 + day, 20, 0)).toISOString();
          const hs = 100 + ((i * 5 + r * 3) % 24);
          const as = 98 + ((j * 4 + r * 2) % 22);
          insertMatch.run(`bb-${day}`, 'basketball', 'NBA', '2025', ko, ko.slice(0, 10), bTeams[i], bTeams[j], bTeams[i].toLowerCase(), bTeams[j].toLowerCase(), 'finished', hs, as === hs ? hs - 1 : as);
        }
      }
    }

    const bbPred = predictHistoricalMatchup({ sportId: 'basketball', homeTeam: 'Lakers', awayTeam: 'Celtics', model: 'ensemble' });
    assert.equal(bbPred.probabilities.draw, 0, 'Basketball (2-way) draw probability must be 0');
    const bbSum = bbPred.probabilities.home + bbPred.probabilities.draw + bbPred.probabilities.away;
    assert.ok(Math.abs(bbSum - 100) < 0.2, `Basketball probabilities must sum to 100%, got ${bbSum}`);

    const bbCv = runRollingTimeSeriesCV({ sportId: 'basketball', folds: 4 });
    assert.equal(bbCv.folds.length, 4);
    for (let idx = 0; idx < bbCv.folds.length; idx++) {
      const f = bbCv.folds[idx];
      assert.ok(Date.parse(f.trainTo) < Date.parse(f.valFrom), `Fold ${f.fold}: train must strictly precede val`);
      assert.ok(Date.parse(f.valTo) < Date.parse(f.testFrom), `Fold ${f.fold}: val must strictly precede test`);
      assert.ok(f.sampleSize >= 5 && Number.isFinite(f.ensembleLogLoss) && Number.isFinite(f.ensembleBrier));
      if (idx > 0) {
        assert.ok(Date.parse(bbCv.folds[idx - 1].testTo) < Date.parse(f.testFrom), 'Test folds must not overlap');
      }
    }
    console.log('   PASS: 2-way probability normalization (draw=0, sum=100%) and strictly disjoint Rolling CV verified.');
  } finally {
    server.close();
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('\nALL CRITICAL AUDIT REGRESSION TESTS PASSED.');
}

main().catch((err) => {
  console.error('CRITICAL AUDIT TEST FAILED:', err);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
});
