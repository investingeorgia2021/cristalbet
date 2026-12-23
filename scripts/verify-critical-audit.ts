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
  const {
    computeTrueClv,
    computeMarketTrueClv,
    buildBivariateScoreMatrix,
    extractMarketsFromMatrix,
    assessConfidence,
    getSportProfile,
  } = await import('../src/server/sportModels.ts');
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
  const { predictHistoricalMatchup, runBacktestEvaluation } = await import('../src/server/analyticsEngine.ts');

  const authHeader = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}`,
  };

  console.log('A) Migration idempotency (v1 -> v11)...');
  const mig1 = runMigrations();
  const mig2 = runMigrations();
  assert.equal(mig1.currentVersion, 11, 'Expected schema version 11');
  assert.equal(mig2.applied.length, 0, 'Second migration run must apply 0 migrations');
  assert.equal(getAppliedMigrations().length, 11);
  console.log('   PASS: Migrations v1..v11 idempotent.');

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

  console.log('B) Unit tests for True CLV formula (Home / Draw / Away, dual margin removal)...');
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

  // Market-level Home / Draw / Away True CLV with opening & closing margin removal
  const t0 = '2025-05-01T10:00:00.000Z';
  const t1 = '2025-05-01T17:50:00.000Z';
  const mClvHome = computeMarketTrueClv({
    marketType: '1X2',
    outcome: 'home',
    opening: { home: 2.4, draw: 3.5, away: 3.1, at: t0 },
    closing: { home: 2.0, draw: 4.0, away: 4.0, at: t1 },
  });
  assert.equal(mClvHome.valid, true);
  assert.equal(mClvHome.clvPct, 20.0);
  assert.ok(mClvHome.openingMarginPct !== null && mClvHome.openingMarginPct > 0);
  assert.equal(mClvHome.closingMarginPct, 0);
  assert.ok(mClvHome.fairClvPct !== null && mClvHome.fairClvPct > 20.0, 'Removing opening margin must lift fair CLV above raw opening odds CLV');

  const mClvDraw = computeMarketTrueClv({
    marketType: '1X2',
    outcome: 'draw',
    opening: { home: 2.4, draw: 4.4, away: 3.0, at: t0 },
    closing: { home: 2.0, draw: 4.0, away: 4.0, at: t1 },
  });
  assert.equal(mClvDraw.valid, true);
  assert.equal(mClvDraw.clvPct, 10.0, 'Draw CLV must equal 4.4/4.0 - 1 = +10.0%');

  const mClvAway = computeMarketTrueClv({
    marketType: '1X2',
    outcome: 'away',
    opening: { home: 2.0, draw: 3.5, away: 3.2, at: t0 },
    closing: { home: 2.0, draw: 4.0, away: 4.0, at: t1 },
  });
  assert.equal(mClvAway.valid, true);
  assert.equal(mClvAway.clvPct, -20.0, 'Away CLV must equal 3.2/4.0 - 1 = -20.0%');

  // Reject missing draw in opening or closing 1X2
  assert.equal(
    computeMarketTrueClv({
      marketType: '1X2',
      outcome: 'home',
      opening: { home: 2.4, draw: null, away: 3.1, at: t0 },
      closing: { home: 2.0, draw: 4.0, away: 4.0, at: t1 },
    }).valid,
    false
  );
  assert.equal(
    computeMarketTrueClv({
      marketType: '1X2',
      outcome: 'draw',
      opening: { home: 2.4, draw: 3.5, away: 3.1, at: t0 },
      closing: { home: 2.0, draw: null, away: 4.0, at: t1 },
    }).valid,
    false
  );
  // Reject draw on 2-way ML market
  assert.equal(
    computeMarketTrueClv({
      marketType: 'ML',
      outcome: 'draw',
      opening: { home: 1.9, away: 1.9, at: t0 },
      closing: { home: 1.8, away: 2.0, at: t1 },
    }).valid,
    false
  );
  // Reject reversed timestamps
  assert.equal(
    computeMarketTrueClv({
      marketType: 'ML',
      outcome: 'away',
      opening: { home: 1.9, away: 1.9, at: t1 },
      closing: { home: 1.8, away: 2.0, at: t0 },
    }).valid,
    false
  );

  // Empty DB CLV summary returns nulls & insufficient_data status (never invents CLV)
  const emptyClv = computeCrystalbetClvSummary('football');
  assert.equal(emptyClv.status, 'insufficient_data');
  assert.equal(emptyClv.sampleCount, 0);
  assert.equal(emptyClv.legCount, 0);
  assert.equal(emptyClv.crystalbetAvgClvPct, null);
  assert.equal(emptyClv.crystalbetAvgFairClvPct, null);
  assert.equal(emptyClv.benchmarkAvgClvPct, null);
  assert.equal(emptyClv.positiveClvSharePct, null);
  assert.equal(emptyClv.byOutcome.crystalbet.draw.avgClvPct, null);
  console.log('   PASS: True CLV formula (Home/Draw/Away), dual margin removal, rejections, and empty-DB null behavior verified.');

  console.log('C) Testing CLV completeness filtering & unbiased Home/Draw/Away summary...');
  const koPast = new Date(Date.UTC(2025, 4, 1, 18, 0)).toISOString();
  const tOpen = new Date(Date.UTC(2025, 4, 1, 10, 0)).toISOString();
  const tClose = new Date(Date.UTC(2025, 4, 1, 17, 50)).toISOString();
  const tBeforeOpen = new Date(Date.UTC(2025, 4, 1, 8, 0)).toISOString();

  insertMatch.run('m-clv-1', 'football', 'TestL', '2025', koPast, '2025-05-01', 'Alpha', 'Beta', 'alpha', 'beta', 'finished', 2, 1);
  insertMatch.run('m-clv-2', 'football', 'TestL', '2025', koPast, '2025-05-01', 'Gamma', 'Delta', 'gamma', 'delta', 'finished', 1, 1);
  insertMatch.run('m-clv-3', 'football', 'TestL', '2025', koPast, '2025-05-01', 'Eps', 'Zeta', 'eps', 'zeta', 'finished', 0, 2);
  insertMatch.run('m-clv-4', 'football', 'TestL', '2025', koPast, '2025-05-01', 'Eta', 'Theta', 'eta', 'theta', 'finished', 3, 0);
  insertMatch.run('m-clv-5', 'football', 'TestL', '2025', koPast, '2025-05-01', 'Iota', 'Kappa', 'iota', 'kappa', 'finished', 1, 0);
  // Valid Crystalbet 1X2 row: closing (2.0, 4.0, 4.0) => fair (0.50, 0.25, 0.25)
  // Opening (2.4, 3.5, 3.1) => H:+20.0%, D:-12.5%, A:-22.5% => avg = -5.0%
  insertOdds.run('o-valid-cb', 'm-clv-1', 'crystalbet', 1, '1X2', 'prematch', 2.4, 3.5, 3.1, tOpen, 2.2, 3.6, 3.3, 2.0, 4.0, 4.0, tClose);
  // Valid Benchmark 1X2 row: closing (2.0, 4.0, 4.0) => fair (0.50, 0.25, 0.25)
  // Opening (1.8, 3.9, 4.5) => H:-10.0%, D:-2.5%, A:+12.5% => avg = 0.0%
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
  assert.equal(clvRes.crystalbetLegCount, 3, '1X2 row must contribute all 3 legs (H/D/A)');
  assert.equal(clvRes.benchmarkCount, 1, 'Only 1 complete prematch benchmark 1X2 row should count');
  assert.equal(clvRes.benchmarkLegCount, 3, '1X2 row must contribute all 3 legs (H/D/A)');
  assert.equal(clvRes.byOutcome.crystalbet.home.avgClvPct, 20.0);
  assert.equal(clvRes.byOutcome.crystalbet.draw.avgClvPct, -12.5);
  assert.equal(clvRes.byOutcome.crystalbet.away.avgClvPct, -22.5);
  assert.equal(clvRes.crystalbetAvgClvPct, -5.0, 'All-leg avg CLV must average H(+20), D(-12.5), A(-22.5) = -5.0%');
  assert.equal(clvRes.byOutcome.benchmark.home.avgClvPct, -10.0);
  assert.equal(clvRes.byOutcome.benchmark.draw.avgClvPct, -2.5);
  assert.equal(clvRes.byOutcome.benchmark.away.avgClvPct, 12.5);
  assert.equal(clvRes.benchmarkAvgClvPct, 0.0, 'All-leg benchmark avg CLV must equal 0.0%');
  assert.equal(clvRes.positiveClvSharePct, 33.3, '1 of 3 legs positive => 33.3%');
  assert.equal(clvRes.excludedIncompleteCount, 2, 'Missing draw + reversed timestamps must be counted as excluded');
  console.log('   PASS: Incomplete 1X2, missing closing_at, live odds, and reversed timestamps excluded; H/D/A CLV unbiased.');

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

    // 8) Unauthorized access checks (both mutations AND protected tracked-predictions read!)
    const unauth = await fetch(`${base}/api/historical/predictions/settle`, { method: 'POST' });
    assert.equal(unauth.status, 401, 'Admin mutation must require authorization');

    const unauthTracked = await fetch(`${base}/api/historical/predictions/tracked`);
    assert.equal(unauthTracked.status, 401, 'GET /api/historical/predictions/tracked must require admin authorization');
    const authTracked = await fetch(`${base}/api/historical/predictions/tracked?limit=10`, {
      headers: { Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}` },
    });
    assert.equal(authTracked.status, 200, 'Authenticated admin must access tracked predictions');
    const authTrackedJson = await authTracked.json();
    assert.ok(Array.isArray(authTrackedJson.rows) && authTrackedJson.rows.length >= 1);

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

    console.log('F) Testing Sport Probability Normalization (2-way), Strict Train/Val/Holdout & Disjoint Rolling CV...');
    // Insert 70 basketball matches for 2-way normalization, strict split retraining, and rolling CV verification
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
          const mid = `bb-${day}`;
          insertMatch.run(mid, 'basketball', 'NBA', '2025', ko, ko.slice(0, 10), bTeams[i], bTeams[j], bTeams[i].toLowerCase(), bTeams[j].toLowerCase(), 'finished', hs, as === hs ? hs - 1 : as);
          // Attach complete Crystalbet ML opening & closing odds favoring AWAY on half the fixtures to verify non-home CLV in backtesting
          const tO = new Date(Date.UTC(2025, 0, 1 + day, 10, 0)).toISOString();
          const tC = new Date(Date.UTC(2025, 0, 1 + day, 19, 50)).toISOString();
          if (day > 42) {
            insertOdds.run(`obb-${day}`, mid, 'crystalbet', 1, 'ML', 'prematch', 1.4, null, 3.6, tO, 1.5, null, 3.2, 1.85, null, 2.05, tC);
          }
        }
      }
    }

    const bbPred = predictHistoricalMatchup({ sportId: 'basketball', homeTeam: 'Lakers', awayTeam: 'Celtics', model: 'ensemble' });
    assert.equal(bbPred.probabilities.draw, 0, 'Basketball (2-way) draw probability must be 0');
    const bbSum = bbPred.probabilities.home + bbPred.probabilities.draw + bbPred.probabilities.away;
    assert.ok(Math.abs(bbSum - 100) < 0.2, `Basketball probabilities must sum to 100%, got ${bbSum}`);

    // Verify backtest computes CLV even when AWAY outcomes are selected (not Home-only!)
    const bbBt = runBacktestEvaluation({
      sportId: 'basketball',
      modelName: 'ensemble',
      splitPolicy: 'walk_forward',
      bookmakerScope: 'crystalbet',
      minEdgePct: 0,
      saveEvaluation: false,
    });
    assert.ok(
      typeof bbBt.avgClvDelta === 'number' && Number.isFinite(bbBt.avgClvDelta),
      `Backtest must compute True CLV when non-home (away) selections are chosen (got ${bbBt.avgClvDelta})`
    );

    // Verify strict Train-only fit / independent Validation / reporting-only Holdout in retrainAndPromoteModel
    const bbRetrain = retrainAndPromoteModel({ sportId: 'basketball' });
    const sb = bbRetrain.comparison.splitBoundaries;
    assert.ok(Date.parse(sb.trainFitFrom) >= Date.parse(sb.trainFrom), 'trainFit must stay inside train');
    assert.ok(Date.parse(sb.trainFitTo) < Date.parse(sb.valFrom), 'trainFit must strictly precede validation');
    assert.ok(Date.parse(sb.trainTo) < Date.parse(sb.valFrom), 'train must strictly precede validation');
    assert.ok(Date.parse(sb.valTo) < Date.parse(sb.holdoutFrom), 'validation must strictly precede holdout');
    assert.ok(bbRetrain.comparison.trainFitSize >= 15 && bbRetrain.version.validationSize >= 12 && bbRetrain.version.holdoutSize >= 12);
    assert.equal(
      bbRetrain.version.valLogLoss,
      bbRetrain.comparison.valLogLoss,
      'Promoted version must persist independent validation Log Loss'
    );
    assert.notEqual(
      bbRetrain.comparison.valLogLoss,
      bbRetrain.comparison.trainFitLogLoss,
      'Independent validation Log Loss must NOT simply mirror trainFit Log Loss'
    );

    const bbCv = runRollingTimeSeriesCV({ sportId: 'basketball', folds: 4 });
    assert.equal(bbCv.folds.length, 4);
    for (let idx = 0; idx < bbCv.folds.length; idx++) {
      const f = bbCv.folds[idx];
      assert.ok(Date.parse(f.trainTo) < Date.parse(f.valFrom), `Fold ${f.fold}: train must strictly precede val`);
      assert.ok(Date.parse(f.valTo) < Date.parse(f.testFrom), `Fold ${f.fold}: val must strictly precede test`);
      assert.ok(f.trainFitSize > 0 && f.trainFitSize < f.trainSize, 'trainFit must be post-warmup subset of train');
      assert.ok(Number.isFinite(f.valLogLoss) && Number.isFinite(f.valBrier), 'Independent validation metrics must be recorded');
      assert.ok(f.sampleSize >= 5 && Number.isFinite(f.ensembleLogLoss) && Number.isFinite(f.ensembleBrier));
      if (idx > 0) {
        assert.ok(Date.parse(bbCv.folds[idx - 1].testTo) < Date.parse(f.testFrom), 'Test folds must not overlap');
      }
    }
    console.log('   PASS: 2-way normalization, Away CLV backtesting, strict Train/Val/Holdout retraining, and disjoint Rolling CV verified.');

    console.log('G) Testing Migration v6 FULL immutability trigger (all 21 historical fields + settlement transitions + 6 post-settlement fields)...');
    const v6Id = 'v6-trigger-test-row';
    db.prepare(`
      INSERT INTO prediction_tracking(
        id, match_id, sport_id, league_name, home_team, away_team, kickoff_at, market_type,
        predicted_at, probabilities_json, most_likely_outcome, models_used_json, model_version_tag,
        ensemble_weights_json, odds_snapshot_json, crystalbet_odds_json, confidence_level,
        confidence_score, confidence_factors_json, data_quality_score, source_type
      ) VALUES (
        ?, NULL, 'football', 'L1', 'HomeX', 'AwayY', '2026-08-01T18:00:00Z', '1X2',
        '2026-08-01T10:00:00Z', '{"home":50,"draw":25,"away":25}', 'home', '["elo"]', 'v1',
        '{"elo":1}', NULL, NULL, 'Medium',
        62.5, '[]', 80, 'internal_model'
      )
    `).run(v6Id);

    const immutableMutations: Array<[string, string | number]> = [
      ['id', 'tampered-id'],
      ['match_id', 'tampered-match'],
      ['sport_id', 'basketball'],
      ['league_name', 'TamperedLeague'],
      ['home_team', 'TamperedHome'],
      ['away_team', 'TamperedAway'],
      ['kickoff_at', '2026-09-01T18:00:00Z'],
      ['market_type', 'ML'],
      ['predicted_at', '2026-08-01T11:00:00Z'],
      ['probabilities_json', '{"home":90,"draw":5,"away":5}'],
      ['most_likely_outcome', 'away'],
      ['models_used_json', '["poisson"]'],
      ['model_version_tag', 'v99'],
      ['ensemble_weights_json', '{"poisson":1}'],
      ['odds_snapshot_json', '{"h":2}'],
      ['crystalbet_odds_json', '{"h":2}'],
      ['confidence_level', 'High'],
      ['confidence_score', 99],
      ['confidence_factors_json', '[{"a":1}]'],
      ['data_quality_score', 10],
      ['source_type', 'demo'],
    ];
    for (const [col, val] of immutableMutations) {
      assert.throws(
        () => db.prepare(`UPDATE prediction_tracking SET ${col} = ? WHERE id = ?`).run(val, v6Id),
        /immutable/i,
        `Migration v6 trigger MUST reject mutation of ${col}`
      );
    }

    // Illegal partial settlement (missing settled_at / scores) must be rejected
    assert.throws(
      () => db.prepare("UPDATE prediction_tracking SET actual_outcome = 'home' WHERE id = ?").run(v6Id),
      /immutable/i,
      'Partial settlement without settled_at/errors must be rejected'
    );
    assert.throws(
      () => db.prepare("UPDATE prediction_tracking SET settled_at = '2026-08-01T21:00:00Z', actual_outcome = 'home', actual_score = '2-1' WHERE id = ?").run(v6Id),
      /immutable/i,
      'Incomplete settlement without brier_error/log_loss_error must be rejected'
    );

    // Legal complete settlement transition must succeed
    db.prepare(`
      UPDATE prediction_tracking
      SET actual_outcome = 'home', actual_score = '2-1', settled_at = '2026-08-01T21:00:00Z',
          brier_error = 0.375, log_loss_error = 0.6931, clv_pct = 4.2
      WHERE id = ?
    `).run(v6Id);

    // Post-settlement overwrite of ALL 6 settlement columns must be rejected
    const settledMutations: Array<[string, string | number]> = [
      ['actual_outcome', 'away'],
      ['actual_score', '0-3'],
      ['settled_at', '2026-08-02T00:00:00Z'],
      ['brier_error', 0.99],
      ['log_loss_error', 2.5],
      ['clv_pct', 50.0],
    ];
    for (const [col, val] of settledMutations) {
      assert.throws(
        () => db.prepare(`UPDATE prediction_tracking SET ${col} = ? WHERE id = ?`).run(val, v6Id),
        /immutable/i,
        `Migration v6 trigger MUST lock ${col} after settlement`
      );
    }
    console.log('   PASS: All 21 immutable fields, illegal partial settlements, legal settlement, and 6 post-settlement locks verified.');

    console.log('H) Testing API Input Validation, 16KB Payload Guard & Rate Limiting (429 + Retry-After)...');
    const badSport = await fetch(`${base}/api/historical/models/compare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sportId: 'bad sport!@#', bookmakerScope: 'crystalbet' }),
    });
    assert.equal(badSport.status, 400, 'Invalid sportId must be rejected with 400');

    const badScope = await fetch(`${base}/api/historical/models/compare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sportId: 'football', bookmakerScope: 'invalid_scope' }),
    });
    assert.equal(badScope.status, 400, 'Invalid bookmakerScope must be rejected with 400');

    const badModel = await fetch(`${base}/api/historical/models/predict`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sportId: 'football', homeTeam: 'A', awayTeam: 'B', model: 'not_a_model' }),
    });
    assert.equal(badModel.status, 400, 'Invalid model name must be rejected with 400');

    const oversized = await fetch(`${base}/api/historical/models/predict`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sportId: 'football', homeTeam: 'A', awayTeam: 'B', pad: 'x'.repeat(20_000) }),
    });
    assert.equal(oversized.status, 413, 'Payload > 16KB must be rejected with 413');

    // Trigger rate limiter on /api/admin/login (low threshold)
    let got429 = false;
    let hasRetryAfter = false;
    for (let i = 0; i < 20; i++) {
      const r = await fetch(`${base}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'wrong-token' }),
      });
      if (r.status === 429) {
        got429 = true;
        hasRetryAfter = Boolean(r.headers.get('retry-after'));
        break;
      }
    }
    assert.equal(got429, true, 'Rate limiter must return 429 on repeated login attempts');
    assert.equal(hasRetryAfter, true, '429 response must include Retry-After header');

    // Heavy backtest rate limiter & validation checks
    const badFolds = await fetch(`${base}/api/historical/backtest/rolling?sport=football&folds=99`);
    assert.equal(badFolds.status, 400, 'Out-of-range folds must be rejected with 400');
    const badEdge = await fetch(`${base}/api/historical/backtest/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sportId: 'football', minEdgePct: 99 }),
    });
    assert.equal(badEdge.status, 400, 'minEdgePct > 25 must be rejected with 400');
    const badDate = await fetch(`${base}/api/historical/backtest/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sportId: 'football', dateFrom: 'not-a-date' }),
    });
    assert.equal(badDate.status, 400, 'Invalid dateFrom must be rejected with 400');
    let btGot429 = false;
    for (let i = 0; i < 15; i++) {
      const r = await fetch(`${base}/api/historical/backtest/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sportId: 'basketball', saveEvaluation: false }),
      });
      if (r.status === 429) {
        btGot429 = true;
        break;
      }
    }
    assert.equal(btGot429, true, 'Heavy /backtest/run must enforce stricter 429 rate limit');
    console.log('   PASS: Input validation (400), payload limit (413), and rate limiting (429 + Retry-After) verified.');

    console.log('I) Testing Negative Auth Scenarios, League/Kickoff matchId Checks, Rollback Rejection & Overview Redaction...');
    const negAuthHeaders: Array<Record<string, string>> = [
      {},
      { Authorization: '' },
      { Authorization: 'Bearer ' },
      { Authorization: `Basic ${process.env.SPORTS_ADMIN_TOKEN}` },
      { Authorization: `${process.env.SPORTS_ADMIN_TOKEN}` }, // missing Bearer prefix
      { Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}x` },
      { Authorization: 'Bearer totally-wrong-token' },
    ];
    for (const h of negAuthHeaders) {
      const res = await fetch(`${base}/api/historical/predictions/tracked`, { headers: h });
      assert.equal(res.status, 401, `Negative auth header ${JSON.stringify(h)} must return 401`);
    }

    // Overview must NOT leak full server filesystem path
    const ovJson = await (await fetch(`${base}/api/historical/overview`)).json();
    assert.ok(
      typeof ovJson.databasePath === 'string' && !ovJson.databasePath.includes('/') && !ovJson.databasePath.includes('\\'),
      `Public overview must not leak full filesystem path (got ${ovJson.databasePath})`
    );

    // Mismatched leagueName or kickoffAt with explicit future matchId -> 400
    const assocMatchId = 'm-league-ko-check';
    const assocKo = new Date(Date.now() + 8 * 3600_000).toISOString();
    insertMatch.run(assocMatchId, 'football', 'SerieA', '2026', assocKo, assocKo.slice(0, 10), 'Milan', 'Inter', 'milan', 'inter', 'prematch', null, null);
    const badLeague = await fetch(`${base}/api/historical/predictions/track`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ sportId: 'football', homeTeam: 'Milan', awayTeam: 'Inter', leagueName: 'Premier League', matchId: assocMatchId }),
    });
    assert.equal(badLeague.status, 400, 'Mismatched leagueName with matchId must be rejected with 400');

    const badKo = await fetch(`${base}/api/historical/predictions/track`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ sportId: 'football', homeTeam: 'Milan', awayTeam: 'Inter', kickoffAt: '2026-12-31T23:59:59Z', matchId: assocMatchId }),
    });
    assert.equal(badKo.status, 400, 'Mismatched kickoffAt with matchId must be rejected with 400');

    // Rolling back to a REJECTED model version must fail with 400
    const rbRejected = await fetch(`${base}/api/historical/models/rollback`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ versionId: badInitial.record.id }),
    });
    assert.equal(rbRejected.status, 400, 'Rollback to rejected unvalidated version must be denied with 400');
    console.log('   PASS: All negative auth headers (401), league/kickoff validation, path redaction, and rollback rejection verified.');

    console.log('J) Testing Rolling CV status/perModelMetrics, Quarter-Line AH/OU Math, Normalization & Data Quality Confidence...');
    // Insufficient data returns explicit status: 'insufficient_data'
    const smallCv = runRollingTimeSeriesCV({ sportId: 'tennis', folds: 4 });
    assert.equal(smallCv.status, 'insufficient_data');
    assert.equal(smallCv.folds.length, 0);

    // Full basketball CV verifies status='ok', leakageAudit, and perModelMetrics on every fold
    assert.equal(bbCv.status, 'ok');
    assert.ok(bbCv.leakageAudit?.strictChronological === true);
    for (const f of bbCv.folds) {
      assert.ok(Array.isArray(f.perModelMetrics) && f.perModelMetrics.length >= 2, 'Each fold must record per-model metrics');
      for (const pm of f.perModelMetrics) {
        assert.ok(Number.isFinite(pm.logLoss) && Number.isFinite(pm.brier) && Number.isFinite(pm.accuracy));
      }
    }

    // Mathematical verification of bivariate matrix, 1X2, BTTS, integer push, and quarter-line AH/OU
    const mat = buildBivariateScoreMatrix(1.6, 1.1, 10, -0.05);
    const matSum = mat.flat().reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(matSum - 1.0) < 1e-6, `Bivariate matrix must sum to 1.0, got ${matSum}`);

    const mZero = extractMarketsFromMatrix(mat, 2.5, 0.0);
    assert.ok(Math.abs(mZero.home + mZero.draw + mZero.away - 1.0) < 1e-6, '1X2 must sum to 1.0');
    assert.ok(Math.abs(mZero.bttsYes + mZero.bttsNo - 1.0) < 1e-6, 'BTTS must sum to 1.0');
    assert.ok(Math.abs(mZero.over + mZero.under - 1.0) < 1e-6, 'O/U must sum to 1.0');
    assert.ok(Math.abs(mZero.ahPush - mZero.draw) < 1e-5, 'AH 0.0 push probability must equal draw probability');

    // Quarter-line AH -0.25 identity: P(win) / (P(win) + 0.5*P(draw) + P(loss))
    const mQ = extractMarketsFromMatrix(mat, 2.25, -0.25);
    const expectedAhHomeQ = mZero.home / (mZero.home + 0.5 * mZero.draw + mZero.away);
    assert.ok(Math.abs(mQ.ahHome - expectedAhHomeQ) < 1e-6, `AH -0.25 must match exact split-stake formula (${mQ.ahHome} vs ${expectedAhHomeQ})`);
    assert.ok(Math.abs(mQ.ahPush - 0.5 * mZero.draw) < 1e-5, 'AH -0.25 push share must equal 0.5 * P(draw)');
    assert.ok(Math.abs(mQ.ahHome + mQ.ahAway - 1.0) < 1e-6);

    // Quarter-line O/U 2.25: push equals 0.5 * P(total == 2)
    let pTot2 = 0;
    for (let i = 0; i < mat.length; i++) {
      for (let j = 0; j < mat[i].length; j++) {
        if (i + j === 2) pTot2 += mat[i][j];
      }
    }
    assert.ok(Math.abs(mQ.ouPush - 0.5 * pTot2) < 1e-5, 'O/U 2.25 push share must equal 0.5 * P(total==2)');

    // Sport parameter isolation
    assert.equal(getSportProfile('football').allowDraw, true);
    assert.equal(getSportProfile('basketball').allowDraw, false);
    assert.equal(getSportProfile('tennis').allowDraw, false);
    assert.equal(getSportProfile('volleyball').allowDraw, false);

    // Data quality strictly impacts model confidence score
    const confHighDq = assessConfidence({
      modelAgreementPct: 80,
      minTeamMatches: 15,
      totalSportMatches: 150,
      dataQualityScore: 95,
      historicalEce: 0.03,
      marketDivergencePp: 3,
      bayesianCredibleWidthPct: 14,
      usingLearnedWeights: true,
    });
    const confLowDq = assessConfidence({
      modelAgreementPct: 80,
      minTeamMatches: 15,
      totalSportMatches: 150,
      dataQualityScore: 20,
      historicalEce: 0.03,
      marketDivergencePp: 3,
      bayesianCredibleWidthPct: 14,
      usingLearnedWeights: true,
    });
    assert.ok(confLowDq.score < confHighDq.score, 'Lower dataQualityScore must strictly reduce confidence score');
    console.log('   PASS: Rolling CV statuses/metrics, AH/OU quarter-line math, sport isolation, and DQ confidence impact verified.');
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
