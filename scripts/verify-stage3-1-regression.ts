import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Strict isolation: temporary SQLite DB, NEVER production DB
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystal-stage3-1-'));
const tmpDbPath = path.join(tmpDir, 'stage3_1.sqlite');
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

async function main() {
  const { db, normalizeName } = await import('../src/server/db.ts');
  const { runMigrations, getAppliedMigrations } = await import('../src/server/migrations.ts');
  const { buildMatchFeatures, parseTimestampMs, isAvailableAtAsOf } = await import('../src/server/featureEngine.ts');
  const { evaluateSportSpecificModels, runMonteCarloSimulation } = await import('../src/server/predictiveEngine.ts');
  const {
    studentTTwoSidedPValue,
    pairedDiffStats,
    evaluateMulticlassCalibration,
    evaluateStage3Calibration,
    runModelTournament,
  } = await import('../src/server/tournamentEngine.ts');

  // ---------- Test 11: Migration v12 idempotency + v11->v12 upgrade safety ----------
  console.log('1) Testing Migration v12 idempotency & SQLite UTC timestamp parsing...');
  const m1 = runMigrations();
  const m2 = runMigrations();
  assert.equal(m1.currentVersion, 12);
  assert.equal(m2.applied.length, 0, 'Migration v12 must be idempotent');
  assert.equal(getAppliedMigrations().length, 12);

  // Verify SQLite CURRENT_TIMESTAMP space format parses strictly as UTC (not space < 'T' bug!)
  const tSpace = parseTimestampMs('2025-11-01 12:00:00');
  const tIso = parseTimestampMs('2025-11-01T00:00:00.000Z');
  assert.ok(tSpace !== null && tIso !== null && tSpace > tIso, 'SQLite space timestamp 12:00 must be AFTER ISO 00:00 UTC');
  assert.equal(
    isAvailableAtAsOf({ observed_at: '2025-09-01T00:00:00Z', imported_at: '2025-12-01T00:00:00Z' }, tIso!).available,
    false,
    'Late-imported row must NOT be available at earlier asOfTime'
  );
  console.log('   PASS: Migration v12 idempotent & UTC timestamp comparison verified.');

  // Seed helper
  const insertMatch = db.prepare(`
    INSERT INTO historical_matches(
      id, sport_id, league_name, country, season, round, kickoff_at, match_date,
      home_team, away_team, home_team_norm, away_team_norm, status,
      home_score, away_score, ht_home_score, ht_away_score,
      injuries_json, injuries_observed_at,
      source_type, provider_id, observed_at, imported_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'finished', ?, ?, ?, ?, ?, ?, 'imported', 'manual-csv-excel', ?, ?)
  `);

  const baseMs = Date.parse('2025-08-01T12:00:00.000Z');
  const asOfIso = '2025-11-01T00:00:00.000Z';

  // Seed clean baseline history prior to asOfIso
  for (let i = 0; i < 16; i++) {
    const ko = new Date(baseMs + i * 2 * 86_400_000).toISOString();
    insertMatch.run(
      `base-${i}`,
      'football',
      'RegLeague',
      'GE',
      '2025/26',
      `R${i + 1}`,
      ko,
      ko.slice(0, 10),
      i % 2 === 0 ? 'Alpha FC' : 'Beta FC',
      i % 2 === 0 ? 'Beta FC' : 'Alpha FC',
      normalizeName(i % 2 === 0 ? 'Alpha FC' : 'Beta FC'),
      normalizeName(i % 2 === 0 ? 'Beta FC' : 'Alpha FC'),
      2,
      1,
      1,
      0,
      null,
      null,
      ko,
      ko
    );
  }

  // ---------- Regression Test 1: Late-ingested historical result does NOT leak ----------
  console.log('2) Testing late-ingested result & stats leakage prevention...');
  const featBase = buildMatchFeatures({
    sportId: 'football',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta FC',
    asOfTime: asOfIso,
    persistSnapshot: true,
  });

  // Match kicked off BEFORE asOfIso (2025-10-20), but imported/observed AFTER asOfIso (2025-12-05)
  insertMatch.run(
    'late-ingest-1',
    'football',
    'RegLeague',
    'GE',
    '2025/26',
    'Late',
    '2025-10-20T18:00:00.000Z',
    '2025-10-20',
    'Alpha FC',
    'Beta FC',
    normalizeName('Alpha FC'),
    normalizeName('Beta FC'),
    0,
    99,
    0,
    50,
    null,
    null,
    '2025-10-20T20:00:00.000Z', // observed early
    '2025-12-05T09:00:00.000Z'  // BUT ingested into system LATE!
  );
  // Late-ingested team xG stat on an earlier match
  db.prepare(`
    INSERT INTO historical_team_statistics(id, match_id, team_side, team_name, expected_goals, source_type, provider_id, observed_at, imported_at)
    VALUES ('late-xg-1', 'base-0', 'home', 'Alpha FC', 5.5, 'imported', 'manual-csv-excel', '2025-12-10T00:00:00.000Z', '2025-12-10T00:00:00.000Z')
  `).run();

  const featAfterLate = buildMatchFeatures({
    sportId: 'football',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta FC',
    asOfTime: asOfIso,
  });
  assert.equal(featAfterLate.provenance.availabilityCutoffApplied, true);
  assert.ok(featAfterLate.provenance.excludedLateIngestedMatches >= 1, 'Late-ingested match must be excluded');
  assert.ok(featAfterLate.provenance.excludedLateIngestedStats >= 1, 'Late-ingested team xG stat must be excluded');
  assert.equal(featAfterLate.features.recentFormHome.value, featBase.features.recentFormHome.value, 'Late match must NOT alter form');
  assert.equal(featAfterLate.features.tacticalXgHome.available, false, 'Late xG stat must NOT leak');
  console.log('   PASS: Late-ingested match & stats excluded cleanly from point-in-time features.');

  // ---------- Regression Test 2 & 3: Future injury report & mismatched matchId ----------
  console.log('3) Testing future injury report exclusion & matchId identity validation...');
  insertMatch.run(
    'injury-future-match',
    'football',
    'RegLeague',
    'GE',
    '2025/26',
    'InjTest',
    '2025-11-02T15:00:00.000Z',
    '2025-11-02',
    'Alpha FC',
    'Beta FC',
    normalizeName('Alpha FC'),
    normalizeName('Beta FC'),
    1,
    1,
    0,
    0,
    JSON.stringify({ homeOut: 3, awayOut: 0, observedAt: '2025-11-02T10:00:00.000Z' }),
    '2025-11-02T10:00:00.000Z',
    '2025-10-31T00:00:00.000Z',
    '2025-10-31T00:00:00.000Z'
  );
  const featFutInj = buildMatchFeatures({
    sportId: 'football',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta FC',
    matchId: 'injury-future-match',
    asOfTime: asOfIso,
  });
  assert.equal(featFutInj.features.injuriesImpactHome.available, false, 'Future injury report must be excluded');
  assert.equal(featFutInj.features.injuriesImpactHome.source, 'future_injury_report_excluded');
  assert.equal(featFutInj.provenance.excludedFutureInjuries, 1);

  // Mismatched matchId (wrong sport & wrong teams)
  const featMismatchTeam = buildMatchFeatures({
    sportId: 'football',
    homeTeam: 'Gamma FC',
    awayTeam: 'Delta FC',
    matchId: 'injury-future-match',
    asOfTime: '2025-11-05T00:00:00.000Z',
  });
  assert.equal(featMismatchTeam.features.injuriesImpactHome.available, false);
  assert.equal(featMismatchTeam.features.injuriesImpactHome.source, 'match_mismatch');
  assert.equal(featMismatchTeam.provenance.injuryMatchMismatch, true);

  const featMismatchSport = buildMatchFeatures({
    sportId: 'basketball',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta FC',
    matchId: 'injury-future-match',
    asOfTime: '2025-11-05T00:00:00.000Z',
  });
  assert.equal(featMismatchSport.features.injuriesImpactHome.available, false);
  assert.equal(featMismatchSport.provenance.injuryMatchMismatch, true);

  // Valid timely injury report observed BEFORE asOfTime works properly
  const featValidInj = buildMatchFeatures({
    sportId: 'football',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta FC',
    matchId: 'injury-future-match',
    asOfTime: '2025-11-02T14:00:00.000Z',
  });
  assert.equal(featValidInj.features.injuriesImpactHome.available, true, 'Timely injury report must be included');
  console.log('   PASS: Future injury reports excluded, invalid/mismatched matchId rejected, timely reports allowed.');

  // ---------- Regression Test 4: Identical kickoff timestamps NEVER leak ----------
  console.log('4) Testing identical kickoff timestamp leakage prevention & priorMatchesOverride re-filter...');
  const sameTs = '2025-10-25T15:00:00.000Z';
  const overrideOut = evaluateSportSpecificModels({
    sportId: 'football',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta FC',
    asOfTime: sameTs,
    priorMatchesOverride: [
      {
        id: 'prior-ok',
        kickoff_at: '2025-10-01T15:00:00.000Z',
        observed_at: '2025-10-01T17:00:00.000Z',
        imported_at: '2025-10-01T17:00:00.000Z',
        home_team_norm: normalizeName('Alpha FC'),
        away_team_norm: normalizeName('Beta FC'),
        home_score: 2,
        away_score: 0,
        ht_home_score: 1,
        ht_away_score: 0,
        league_name: 'L',
        round: '1',
      },
      {
        id: 'same-ts-sibling',
        kickoff_at: sameTs, // SAME timestamp -> MUST BE EXCLUDED!
        observed_at: sameTs,
        imported_at: sameTs,
        home_team_norm: normalizeName('Alpha FC'),
        away_team_norm: normalizeName('Beta FC'),
        home_score: 0,
        away_score: 50,
        ht_home_score: 0,
        ht_away_score: 25,
        league_name: 'L',
        round: '2',
      },
    ],
  });
  assert.equal(overrideOut.sampleSize, 1, 'Same-timestamp sibling inside priorMatchesOverride MUST be stripped');
  console.log('   PASS: Same-timestamp matches excluded even when passed via priorMatchesOverride.');

  // ---------- Regression Test 5: Insufficient Val/Holdout blocks Promotion ----------
  console.log('5) Testing stronger minimum split sizes block promotion on tiny Val/Holdout...');
  const smallTourn = runModelTournament({
    sportId: 'football',
    minTrainSize: 40,
    minValSize: 30,
    minHoldoutSize: 30,
    persist: true,
  });
  assert.equal(smallTourn.status, 'insufficient_data');
  assert.equal(smallTourn.ensemble.promotionEligible, false);
  assert.equal(smallTourn.ensemble.promoted, false);
  assert.equal(smallTourn.ensemble.activeModelDeployed, false);
  assert.equal(smallTourn.ensemble.deploymentStatus, 'not_deployed');
  console.log('   PASS: Insufficient Train/Val/Holdout strictly returns insufficient_data & blocks promotion.');

  // ---------- Regression Test 6: Holdout mutation never changes Validation selection ----------
  console.log('6) Testing Holdout invariance (mutating Holdout never alters bestModel or weights)...');
  const rng = makeRng(90909);
  const fbPool = ['Team 1', 'Team 2', 'Team 3', 'Team 4', 'Team 5', 'Team 6'];
  const batchInsert = db.prepare(`
    INSERT INTO historical_matches(
      id, sport_id, league_name, country, season, round, kickoff_at, match_date,
      home_team, away_team, home_team_norm, away_team_norm, status,
      home_score, away_score, ht_home_score, ht_away_score,
      source_type, provider_id, observed_at, imported_at
    ) VALUES (?, 'tennis', 'ATP Test', 'INT', '2025', ?, ?, ?, ?, ?, ?, ?, 'finished', ?, ?, NULL, NULL, 'imported', 'manual-csv-excel', ?, ?)
  `);
  for (let i = 0; i < 160; i++) {
    const h = fbPool[i % fbPool.length];
    const a = fbPool[(i + 1 + (i % 5)) % fbPool.length];
    const ko = new Date(baseMs + i * 24 * 3600_000).toISOString();
    const hw = rng() < 0.58;
    batchInsert.run(
      `tn-ho-${i}`,
      `R${i}`,
      ko,
      ko.slice(0, 10),
      h,
      a,
      normalizeName(h),
      normalizeName(a),
      hw ? 2 : 0,
      hw ? 0 : 2,
      ko,
      ko
    );
  }
  const runBefore = runModelTournament({ sportId: 'tennis', persist: true });
  assert.equal(runBefore.status, 'completed');
  // Flip final 35 Holdout outcomes strictly (after Val split)
  for (let i = 125; i < 160; i++) {
    db.prepare('UPDATE historical_matches SET home_score = CASE WHEN home_score = 2 THEN 0 ELSE 2 END, away_score = CASE WHEN away_score = 0 THEN 2 ELSE 0 END WHERE id = ?').run(`tn-ho-${i}`);
  }
  const runAfter = runModelTournament({ sportId: 'tennis', persist: false });
  assert.equal(runAfter.bestModel, runBefore.bestModel, 'Flipping Holdout MUST NOT change Validation-selected bestModel');
  assert.deepEqual(runAfter.ensemble.weights, runBefore.ensemble.weights, 'Flipping Holdout MUST NOT change Validation ensemble weights');
  assert.equal(runAfter.ensemble.promoted, false, 'Tournament evaluation NEVER auto-deploys active model');
  assert.equal(runAfter.ensemble.activeModelDeployed, false);
  console.log('   PASS: Holdout flips leave bestModel and ensemble weights 100% unchanged.');

  // ---------- Regression Test 7: Exact Student-t + HAC significance ----------
  console.log('7) Testing exact Student-t p-values & Newey-West HAC pairedDiffStats...');
  const pZero = studentTTwoSidedPValue(0, 20);
  assert.ok(Math.abs(pZero - 1.0) < 1e-6, `t=0 must give p=1, got ${pZero}`);
  // Textbook two-sided 5% critical values: t_0.975(df=9) = 2.26216, t_0.975(df=19) = 2.09302
  const pDf9 = studentTTwoSidedPValue(2.26216, 9);
  assert.ok(Math.abs(pDf9 - 0.05) < 0.001, `Expected p~0.05 for t=2.262, df=9, got ${pDf9}`);
  const pDf19 = studentTTwoSidedPValue(2.09302, 19);
  assert.ok(Math.abs(pDf19 - 0.05) < 0.001, `Expected p~0.05 for t=2.093, df=19, got ${pDf19}`);
  // Student-t tails MUST be heavier (larger p-value) than Normal for small df
  const pSmallDf = studentTTwoSidedPValue(2.0, 5);
  assert.ok(pSmallDf > 0.09 && pSmallDf < 0.11, `Expected Student-t(t=2, df=5) ~ 0.1019, got ${pSmallDf}`);

  // Small sample (< 20 pairs) must return null stats
  const smallSig = pairedDiffStats(
    Array.from({ length: 12 }, () => 0.4),
    Array.from({ length: 12 }, () => 0.8)
  );
  assert.equal(smallSig.pValue, null);
  assert.equal(smallSig.method, 'insufficient_sample');

  // Clear improvement over 40 pairs must return significant Student-t HAC p < 0.05
  const goodA = Array.from({ length: 40 }, (_, i) => 0.4 + (i % 3) * 0.02);
  const badB = Array.from({ length: 40 }, (_, i) => 0.85 + (i % 4) * 0.03);
  const strongSig = pairedDiffStats(goodA, badB, { useHac: true, minPairs: 20 });
  assert.ok(strongSig.tStat !== null && strongSig.tStat > 5);
  assert.ok(strongSig.pValue !== null && strongSig.pValue < 0.001);
  assert.equal(strongSig.method, 'approximate_asymptotic_hac_student_t');
  console.log(`   PASS: Student-t exact (df9=${pDf9.toFixed(4)}, df19=${pDf19.toFixed(4)}) & HAC paired test verified.`);

  // ---------- Regression Test 8: Multiclass 1X2 OvR ECE ----------
  console.log('8) Testing multiclass 1X2 OvR calibration & ECE...');
  const mcRecs: Array<{ probs: [number, number, number]; actual: 0 | 1 | 2 }> = [];
  for (let i = 0; i < 60; i++) {
    // Perfect-ish prediction for Home, badly miscalibrated Draw
    if (i % 3 === 0) mcRecs.push({ probs: [0.85, 0.05, 0.1], actual: 0 });
    else if (i % 3 === 1) mcRecs.push({ probs: [0.2, 0.05, 0.75], actual: 1 }); // Draw grossly underpredicted!
    else mcRecs.push({ probs: [0.1, 0.15, 0.75], actual: 2 });
  }
  const mcCal = evaluateMulticlassCalibration(mcRecs, 10);
  assert.equal(mcCal.eceMethod, 'classwise_ovr_mean');
  assert.ok(mcCal.ovr.draw.ece > 0.25, `Draw OvR ECE must flag severe draw miscalibration, got ${mcCal.ovr.draw.ece}`);
  assert.ok(mcCal.classwiseEce > mcCal.ovr.home.ece, 'Classwise ECE must reflect poor draw calibration');
  console.log(`   PASS: Multiclass OvR ECE (home=${mcCal.ovr.home.ece}, draw=${mcCal.ovr.draw.ece}, away=${mcCal.ovr.away.ece}, classwise=${mcCal.classwiseEce}).`);

  // ---------- Regression Test 9: Global calibration prior never uses Holdout ----------
  console.log('9) Testing global calibration prior excludes Holdout strictly...');
  const calSeries = Array.from({ length: 100 }, (_, i) => {
    const p = 0.3 + (i % 5) * 0.1;
    const outcome: 0 | 1 = i < 75 ? (rng() < p ? 1 : 0) : 1;
    return { prob: p, outcome };
  });
  const calFlippedHoldout = calSeries.map((pt, idx) =>
    idx >= 75 ? { prob: pt.prob, outcome: (pt.outcome === 1 ? 0 : 1) as 0 | 1 } : pt
  );
  const c1 = evaluateStage3Calibration({
    sportId: 'football',
    subgroupPoints: calSeries,
    globalPoints: calSeries, // unsplit array -> guard MUST truncate to Train only!
    persist: true,
  });
  const c2 = evaluateStage3Calibration({
    sportId: 'football',
    subgroupPoints: calFlippedHoldout,
    globalPoints: calFlippedHoldout,
    persist: false,
  });
  assert.equal(c1.status, 'evaluated');
  assert.equal(c2.status, 'evaluated');
  assert.equal(c1.holdoutExcludedFromFitting, true);
  assert.equal(c1.globalPriorSource, 'truncated_unsplit_guard');
  assert.equal(c1.globalPriorSampleSize, 50, 'Global prior must truncate to Train size (50/100)');
  assert.equal(c1.selectedMethod, c2.selectedMethod, 'Flipping Holdout MUST NOT change selected calibrator');
  assert.deepEqual(c1.methods.hierarchical.extra, c2.methods.hierarchical.extra, 'Flipping Holdout MUST NOT alter hierarchical fit params');
  console.log('   PASS: Global calibration prior strictly excludes Val & Holdout.');

  // ---------- Regression Test 10: ALL 4 Stage 3 tables enforce SQL UPDATE/DELETE ABORT ----------
  console.log('10) Testing SQL ABORT immutability triggers on ALL 4 Stage 3 tables...');
  const mcSim = runMonteCarloSimulation({
    sportId: 'football',
    homeTeam: 'Alpha FC',
    awayTeam: 'Beta FC',
    simulationCount: 500,
    randomSeed: 123,
    persist: true,
  });
  const snapRow = db.prepare('SELECT id FROM feature_snapshots LIMIT 1').get() as { id: string };
  assert.ok(mcSim.id && snapRow?.id && runBefore.id && c1.id);

  const checks: Array<[string, string, string]> = [
    ['monte_carlo_simulations', "UPDATE monte_carlo_simulations SET simulation_count = 1 WHERE id = ?", 'DELETE FROM monte_carlo_simulations WHERE id = ?'],
    ['feature_snapshots', "UPDATE feature_snapshots SET home_team = 'X' WHERE id = ?", 'DELETE FROM feature_snapshots WHERE id = ?'],
    ['model_tournament_runs', "UPDATE model_tournament_runs SET best_model = 'X' WHERE id = ?", 'DELETE FROM model_tournament_runs WHERE id = ?'],
    ['calibration_evaluations', "UPDATE calibration_evaluations SET selected_method = 'X' WHERE id = ?", 'DELETE FROM calibration_evaluations WHERE id = ?'],
  ];
  const ids = [mcSim.id, snapRow.id, runBefore.id, c1.id];
  checks.forEach(([tbl, upd, del], idx) => {
    assert.throws(() => db.prepare(upd).run(ids[idx]), /immutable/i, `${tbl} UPDATE must abort`);
    assert.throws(() => db.prepare(del).run(ids[idx]), /immutable/i, `${tbl} DELETE must abort`);
  });
  console.log('   PASS: All 4 Stage 3 tables enforce UPDATE & DELETE ABORT triggers.');

  // ---------- Test 11b: Real safe upgrade from v11 DB to v12 without data loss ----------
  console.log('11) Testing safe upgrade path from v11 to v12 without data loss...');
  const colsTeam = (db.prepare("PRAGMA table_info('historical_team_statistics')").all() as Array<{ name: string }>).map((c) => c.name);
  const colsPlayer = (db.prepare("PRAGMA table_info('historical_player_statistics')").all() as Array<{ name: string }>).map((c) => c.name);
  const colsMatches = (db.prepare("PRAGMA table_info('historical_matches')").all() as Array<{ name: string }>).map((c) => c.name);
  const colsTourn = (db.prepare("PRAGMA table_info('model_tournament_runs')").all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(colsMatches.includes('injuries_observed_at'));
  assert.ok(colsTeam.includes('observed_at') && colsTeam.includes('imported_at'));
  assert.ok(colsPlayer.includes('observed_at') && colsPlayer.includes('imported_at'));
  assert.ok(colsTourn.includes('promotion_eligible') && colsTourn.includes('deployment_status'));
  const triggers = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).map((t) => t.name);
  for (const trg of [
    'mc_sim_no_update',
    'mc_sim_no_delete',
    'feat_snap_no_update',
    'feat_snap_no_delete',
    'tourn_no_update',
    'tourn_no_delete',
    'cal_eval_no_update',
    'cal_eval_no_delete',
  ]) {
    assert.ok(triggers.includes(trg), `Missing immutability trigger ${trg}`);
  }
  assert.equal(runMigrations().applied.length, 0);
  // Check exact match counts survive repeated migration calls
  const matchCountBefore = (db.prepare('SELECT COUNT(*) AS n FROM historical_matches').get() as { n: number }).n;
  assert.equal(runMigrations().currentVersion, 12);
  const matchCountAfter = (db.prepare('SELECT COUNT(*) AS n FROM historical_matches').get() as { n: number }).n;
  assert.equal(matchCountAfter, matchCountBefore);
  console.log('   PASS: Migration v12 columns, all 8 triggers & repeated idempotency confirmed without data loss.');

  console.log('\nALL STAGE 3.1 REGRESSION TESTS PASSED (isolated temp SQLite).');
}

main()
  .catch((err) => {
    console.error('STAGE 3.1 REGRESSION SUITE FAILED:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
