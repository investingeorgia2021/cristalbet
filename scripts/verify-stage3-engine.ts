import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';

// Strict isolation: temporary SQLite DB, NEVER production DB
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystal-stage3-'));
const tmpDbPath = path.join(tmpDir, 'stage3.sqlite');
process.env.SQLITE_PATH = tmpDbPath;
process.env.SPORTS_ADMIN_TOKEN = 'stage3-admin-secret-token-2026';

// Deterministic Mulberry32 PRNG for reproducible test fixture generation (isolated temp DB only!)
function makeTestRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleTestPoisson(lambda: number, rng: () => number): number {
  const L = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= Math.max(1e-12, rng());
  } while (p > L && k < 20);
  return k - 1;
}

async function main() {
  const { db, normalizeName } = await import('../src/server/db.ts');
  const { runMigrations, getAppliedMigrations } = await import('../src/server/migrations.ts');
  const { buildMatchFeatures } = await import('../src/server/featureEngine.ts');
  const {
    createSeededRng,
    getSupportedModelsForSport,
    evaluateSportSpecificModels,
    runMonteCarloSimulation,
    listMonteCarloSimulations,
    computePredictionUncertainty,
    SIMULATION_DISCLAIMER,
  } = await import('../src/server/predictiveEngine.ts');
  const {
    fitHierarchicalCalibrator,
    evaluateStage3Calibration,
    runModelTournament,
    listModelTournaments,
    evaluateFixtureMarketIntelligence,
  } = await import('../src/server/tournamentEngine.ts');
  const { scanAndSelectBets } = await import('../src/server/betSelectionEngine.ts');
  const { registerHistoricalApi } = await import('../src/server/historicalApi.ts');

  console.log('1) Testing Migration v12 idempotency & schema tables...');
  const m1 = runMigrations();
  const m2 = runMigrations();
  assert.equal(m1.currentVersion, 12, `Expected schema v12, got ${m1.currentVersion}`);
  assert.equal(m2.applied.length, 0, 'Migration v12 must be idempotent');
  assert.equal(getAppliedMigrations().length, 12);

  for (const tbl of [
    'monte_carlo_simulations',
    'feature_snapshots',
    'model_tournament_runs',
    'calibration_evaluations',
  ]) {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tbl) as { name?: string } | undefined;
    assert.equal(row?.name, tbl, `Missing table ${tbl}`);
  }
  console.log('   PASS: Schema v12 idempotent and all 4 Stage 3 tables exist.');

  console.log('2) Testing sport-specific model registry (no football params in other sports)...');
  const fbReg = getSupportedModelsForSport('football');
  const bbReg = getSupportedModelsForSport('basketball');
  const tnReg = getSupportedModelsForSport('tennis');
  const hkReg = getSupportedModelsForSport('hockey');
  const vbReg = getSupportedModelsForSport('volleyball');

  assert.equal(fbReg.length, 7);
  assert.ok(fbReg.some((m) => m.id === 'dixon_coles'));
  assert.ok(fbReg.some((m) => m.id === 'bivariate_poisson'));
  assert.ok(fbReg.some((m) => m.id === 'bayesian_hierarchical'));
  assert.ok(fbReg.some((m) => m.id === 'xg_adjusted' && m.requiresOptionalData));
  assert.ok(fbReg.some((m) => m.id === 'first_half_model'));

  assert.ok(bbReg.some((m) => m.id === 'offensive_defensive_rating'));
  assert.ok(bbReg.some((m) => m.id === 'pace_adjusted'));
  assert.ok(bbReg.some((m) => m.id === 'possession_based'));
  assert.ok(bbReg.some((m) => m.id === 'point_spread_gaussian'));
  assert.ok(bbReg.some((m) => m.id === 'player_impact' && m.requiresOptionalData));
  assert.ok(bbReg.every((m) => m.usesFootballParams === false && m.id !== 'dixon_coles' && m.id !== 'poisson'));

  assert.ok(tnReg.some((m) => m.id === 'surface_elo'));
  assert.ok(tnReg.some((m) => m.id === 'serve_return_strength'));
  assert.ok(tnReg.some((m) => m.id === 'hold_break_model'));
  assert.ok(tnReg.some((m) => m.id === 'fatigue_rest_factor'));
  assert.ok(tnReg.every((m) => m.usesFootballParams === false && m.id !== 'dixon_coles'));

  assert.ok(hkReg.length >= 3 && hkReg.every((m) => m.usesFootballParams === false && m.id !== 'dixon_coles'));
  assert.ok(vbReg.length >= 3 && vbReg.every((m) => m.usesFootballParams === false && m.id !== 'dixon_coles'));
  console.log('   PASS: Sport-specific registries isolated cleanly (football, basketball, tennis, generic).');

  console.log('3) Testing insufficient-data honest refusal (< 40 rows)...');
  const emptyTourn = runModelTournament({ sportId: 'football', persist: true });
  assert.equal(emptyTourn.status, 'insufficient_data');
  assert.equal(emptyTourn.ensemble.promoted, false);
  const emptyCal = evaluateStage3Calibration({
    sportId: 'football',
    subgroupPoints: Array.from({ length: 20 }, (_, i) => ({ prob: 0.4 + (i % 3) * 0.1, outcome: i % 2 === 0 ? 1 : 0 })),
    persist: true,
  });
  assert.equal(emptyCal.status, 'insufficient_data');
  assert.equal(emptyCal.selectedMethod, null);
  console.log('   PASS: Empty/small datasets honestly return insufficient_data with no promotion.');

  console.log('4) Seeding isolated chronological test history (Football, Basketball, Tennis)...');
  const rng = makeTestRng(424242);
  const insertMatch = db.prepare(`
    INSERT INTO historical_matches(
      id, sport_id, league_name, country, season, round, kickoff_at, match_date,
      home_team, away_team, home_team_norm, away_team_norm, status,
      home_score, away_score, ht_home_score, ht_away_score,
      source_type, provider_id, observed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'finished', ?, ?, ?, ?, 'imported', 'manual-csv-excel', ?)
  `);

  const baseTime = Date.parse('2025-08-01T12:00:00.000Z');
  const fbTeams: Array<{ name: string; str: number }> = [
    { name: 'Bayern Alpha', str: 1.55 },
    { name: 'Dortmund Beta', str: 1.32 },
    { name: 'Leipzig Gamma', str: 1.18 },
    { name: 'Leverkusen Delta', str: 1.28 },
    { name: 'Stuttgart Epsilon', str: 1.05 },
    { name: 'Frankfurt Zeta', str: 0.96 },
    { name: 'Bremen Eta', str: 0.85 },
    { name: 'Augsburg Theta', str: 0.78 },
  ];
  for (let i = 0; i < 160; i++) {
    const hIdx = i % fbTeams.length;
    let aIdx = Math.floor(rng() * fbTeams.length);
    if (aIdx === hIdx) aIdx = (hIdx + 1) % fbTeams.length;
    const h = fbTeams[hIdx];
    const a = fbTeams[aIdx];
    const lamH = 1.48 * (h.str / a.str);
    const lamA = 1.12 * (a.str / h.str);
    const hs = sampleTestPoisson(Math.max(0.25, Math.min(4.2, lamH)), rng);
    const as = sampleTestPoisson(Math.max(0.2, Math.min(3.5, lamA)), rng);
    const ko = new Date(baseTime + i * 24 * 3600_000).toISOString();
    insertMatch.run(
      `fb-m-${i}`,
      'football',
      'Test Bundesliga',
      'Germany',
      '2025/26',
      `R${Math.floor(i / 4) + 1}`,
      ko,
      ko.slice(0, 10),
      h.name,
      a.name,
      normalizeName(h.name),
      normalizeName(a.name),
      hs,
      as,
      Math.floor(hs * 0.45),
      Math.floor(as * 0.45),
      ko
    );
  }

  const bbTeams: Array<{ name: string; off: number; def: number }> = [
    { name: 'Boston North', off: 118, def: 108 },
    { name: 'Denver Peak', off: 116, def: 110 },
    { name: 'Milwaukee Lake', off: 114, def: 111 },
    { name: 'New York Metro', off: 112, def: 109 },
    { name: 'Phoenix Sun', off: 113, def: 114 },
    { name: 'Chicago Wind', off: 108, def: 115 },
  ];
  for (let i = 0; i < 140; i++) {
    const hIdx = i % bbTeams.length;
    let aIdx = (hIdx + 1 + (i % (bbTeams.length - 1))) % bbTeams.length;
    if (aIdx === hIdx) aIdx = (hIdx + 1) % bbTeams.length;
    const h = bbTeams[hIdx];
    const a = bbTeams[aIdx];
    const u1 = Math.max(1e-6, rng());
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * rng());
    const hs = Math.max(85, Math.round((h.off + a.def) / 2 + 2.5 + z * 7));
    const as = Math.max(80, Math.round((a.off + h.def) / 2 - 2.5 - z * 7));
    const finalA = as === hs ? as - 1 : as;
    const ko = new Date(baseTime + i * 26 * 3600_000).toISOString();
    insertMatch.run(
      `bb-m-${i}`,
      'basketball',
      'Test NBA',
      'USA',
      '2025/26',
      `G${i + 1}`,
      ko,
      ko.slice(0, 10),
      h.name,
      a.name,
      normalizeName(h.name),
      normalizeName(a.name),
      hs,
      finalA,
      null,
      null,
      ko
    );
  }

  const tnPlayers: Array<{ name: string; skill: number }> = [
    { name: 'Player Clay Ace', skill: 0.85 },
    { name: 'Player Baseline Pro', skill: 0.72 },
    { name: 'Player Net Rusher', skill: 0.6 },
    { name: 'Player Counter Punch', skill: 0.48 },
    { name: 'Player Big Server', skill: 0.38 },
    { name: 'Player Qualifier', skill: 0.25 },
  ];
  for (let i = 0; i < 140; i++) {
    const hIdx = i % tnPlayers.length;
    const aIdx = (hIdx + 1 + (i % (tnPlayers.length - 1))) % tnPlayers.length;
    const pH = tnPlayers[hIdx];
    const pA = tnPlayers[aIdx];
    const winProb = 1 / (1 + Math.exp(-(pH.skill - pA.skill) * 4.5));
    const hWins = rng() < winProb;
    const ko = new Date(baseTime + i * 28 * 3600_000).toISOString();
    insertMatch.run(
      `tn-m-${i}`,
      'tennis',
      i % 2 === 0 ? 'Roland Garros Clay' : 'ATP Hard Open',
      'International',
      '2025',
      i % 2 === 0 ? 'Clay R1' : 'Hard R1',
      ko,
      ko.slice(0, 10),
      pH.name,
      pA.name,
      normalizeName(pH.name),
      normalizeName(pA.name),
      hWins ? 2 : 0,
      hWins ? 0 : 2,
      null,
      null,
      ko
    );
  }

  // Test honest unavailable xG & player_impact before inserting optional stats
  const fbBeforeXg = evaluateSportSpecificModels({
    sportId: 'football',
    homeTeam: 'Bayern Alpha',
    awayTeam: 'Augsburg Theta',
    asOfTime: '2026-01-01T00:00:00.000Z',
  });
  const xgModelBefore = fbBeforeXg.models.find((m) => m.modelId === 'xg_adjusted');
  assert.equal(xgModelBefore?.available, false, 'xg_adjusted must be unavailable without historical_team_statistics.expected_goals');

  const bbBeforePi = evaluateSportSpecificModels({
    sportId: 'basketball',
    homeTeam: 'Boston North',
    awayTeam: 'Chicago Wind',
    asOfTime: '2026-01-01T00:00:00.000Z',
  });
  const piModelBefore = bbBeforePi.models.find((m) => m.modelId === 'player_impact');
  assert.equal(piModelBefore?.available, false, 'player_impact must be unavailable without player rating rows');

  // Verify feature extraction reads expected_goals correctly when present (observed <= asOfTime)
  db.prepare(`
    INSERT INTO historical_team_statistics(id, match_id, team_side, team_name, expected_goals, source_type, provider_id, observed_at, imported_at)
    VALUES ('xg-1', 'fb-m-0', 'home', 'Bayern Alpha', 2.4, 'imported', 'manual-csv-excel', '2025-08-02T00:00:00.000Z', '2025-08-02T00:00:00.000Z'),
           ('xg-2', 'fb-m-7', 'home', 'Augsburg Theta', 0.9, 'imported', 'manual-csv-excel', '2025-08-09T00:00:00.000Z', '2025-08-09T00:00:00.000Z')
  `).run();
  const fbAfterXg = evaluateSportSpecificModels({
    sportId: 'football',
    homeTeam: 'Bayern Alpha',
    awayTeam: 'Augsburg Theta',
    asOfTime: '2026-01-01T00:00:00.000Z',
  });
  const xgModelAfter = fbAfterXg.models.find((m) => m.modelId === 'xg_adjusted');
  assert.equal(xgModelAfter?.available, true, 'xg_adjusted must activate when real expected_goals rows exist');
  console.log('   PASS: Chronological history seeded; optional xG/player_impact toggle accurately via real columns.');

  console.log('5) Testing Feature Engineering strict leakage protection (kickoff_at < asOfTime)...');
  const cutoffIso = '2025-11-01T00:00:00.000Z';
  const featBefore = buildMatchFeatures({
    sportId: 'football',
    homeTeam: 'Bayern Alpha',
    awayTeam: 'Augsburg Theta',
    asOfTime: cutoffIso,
    persistSnapshot: true,
  });
  assert.equal(featBefore.provenance.strictCutoffApplied, true);
  assert.ok(featBefore.features.recentFormHome.observedAt, 'Feature must carry observedAt provenance');
  assert.ok(featBefore.features.recentFormHome.source.length > 0, 'Feature must carry source provenance');

  // Inject an extreme future finished match AFTER cutoffIso
  const futureKo = '2025-11-15T18:00:00.000Z';
  insertMatch.run(
    'fb-future-leak-test',
    'football',
    'Test Bundesliga',
    'Germany',
    '2025/26',
    'LeakTest',
    futureKo,
    futureKo.slice(0, 10),
    'Bayern Alpha',
    'Augsburg Theta',
    normalizeName('Bayern Alpha'),
    normalizeName('Augsburg Theta'),
    0,
    99,
    0,
    50,
    futureKo
  );
  const featAfter = buildMatchFeatures({
    sportId: 'football',
    homeTeam: 'Bayern Alpha',
    awayTeam: 'Augsburg Theta',
    asOfTime: cutoffIso,
  });
  assert.ok(featAfter.provenance.excludedFutureMatches >= 1, 'Future match must be counted in excludedFutureMatches');
  assert.equal(featAfter.features.recentFormHome.value, featBefore.features.recentFormHome.value, 'Future 0-99 match must NOT leak into home form');
  assert.equal(featAfter.features.opponentAdjustedFormAway.value, featBefore.features.opponentAdjustedFormAway.value, 'Future 0-99 match must NOT leak into away opp-adj form');
  console.log('   PASS: Strict kickoff_at < asOfTime cutoff blocks future score leakage completely.');

  console.log('6) Testing Monte Carlo simulation reproducibility, convergence, quarter lines & immutability...');
  assert.equal(createSeededRng(12345)(), createSeededRng(12345)());
  const mcA = runMonteCarloSimulation({
    sportId: 'football',
    homeTeam: 'Bayern Alpha',
    awayTeam: 'Augsburg Theta',
    simulationCount: 10000,
    randomSeed: 777123,
    asOfTime: '2026-01-01T00:00:00.000Z',
    persist: true,
  });
  const mcB = runMonteCarloSimulation({
    sportId: 'football',
    homeTeam: 'Bayern Alpha',
    awayTeam: 'Augsburg Theta',
    simulationCount: 10000,
    randomSeed: 777123,
    asOfTime: '2026-01-01T00:00:00.000Z',
    persist: false,
  });
  assert.deepEqual(mcA.distribution, mcB.distribution, 'Same seed + count must be byte-identical');
  assert.equal(mcA.disclaimer, SIMULATION_DISCLAIMER);
  assert.equal(mcA.convergence.converged, true, 'N=10000 simulation should converge');
  assert.equal(mcA.convergence.batchCount, 4);

  const fOutSum = mcA.distribution.outcome.home + mcA.distribution.outcome.draw + mcA.distribution.outcome.away;
  assert.ok(Math.abs(fOutSum - 1) <= 0.005, `Football outcomes must sum to 1, got ${fOutSum}`);
  for (const line of ['-0.75', '-0.25', '0.25', '0.75']) {
    const ah = mcA.distribution.asianHandicap?.[line];
    assert.ok(ah, `Missing quarter line AH ${line}`);
    assert.ok(Math.abs(ah.home + ah.away + ah.push - 1) <= 0.005, `AH ${line} must sum to 1`);
  }

  // Basketball quantiles & draw === 0
  const mcBb = runMonteCarloSimulation({
    sportId: 'basketball',
    homeTeam: 'Boston North',
    awayTeam: 'Chicago Wind',
    simulationCount: 8000,
    randomSeed: 99101,
    asOfTime: '2026-01-01T00:00:00.000Z',
    persist: false,
  });
  assert.equal(mcBb.distribution.outcome.draw, 0);
  assert.ok(mcBb.distribution.quantiles && mcBb.distribution.quantiles.totalP10 <= mcBb.distribution.quantiles.totalP50 && mcBb.distribution.quantiles.totalP50 <= mcBb.distribution.quantiles.totalP90);

  // Tennis Bo5 simulation
  const mcTn = runMonteCarloSimulation({
    sportId: 'tennis',
    homeTeam: 'Player Clay Ace',
    awayTeam: 'Player Qualifier',
    bestOfSets: 5,
    simulationCount: 8000,
    randomSeed: 55202,
    asOfTime: '2026-01-01T00:00:00.000Z',
    persist: false,
  });
  assert.equal(mcTn.distribution.outcome.draw, 0);
  assert.ok(mcTn.distribution.topScores.some((s) => s.score.startsWith('3-') || s.score.endsWith('-3')));

  // Immutability triggers on monte_carlo_simulations
  assert.ok(mcA.id);
  assert.throws(() => {
    db.prepare('UPDATE monte_carlo_simulations SET simulation_count = 1 WHERE id = ?').run(mcA.id);
  });
  assert.throws(() => {
    db.prepare('DELETE FROM monte_carlo_simulations WHERE id = ?').run(mcA.id);
  });
  assert.ok(listMonteCarloSimulations({ sportId: 'football', limit: 5 }).length >= 1);
  console.log('   PASS: Reproducibility, convergence, quarter lines, Bo5 sets, quantiles & SQL ABORT triggers verified.');

  console.log('7) Testing Uncertainty Engine (strictly separating Probability vs Confidence)...');
  const uncLowSample = computePredictionUncertainty({
    models: fbAfterXg.models.filter((m) => m.available && m.modelId !== 'first_half_model'),
    ensembleProbs: { home: 0.92, draw: 0.05, away: 0.03 },
    sportSampleSize: 12,
    minTeamMatches: 3,
    dataQualityScore: 85,
    missingFeatureCount: 5,
    isThreeWay: true,
  });
  assert.notEqual(uncLowSample.confidenceLevel, 'High', 'High confidence must be blocked when sample < 30');
  assert.ok(uncLowSample.confidenceCapReason, 'Cap reason must be populated');
  assert.ok(uncLowSample.probability.home > 0.85, 'Outcome probability remains high even when confidence is capped');

  const uncLowQuality = computePredictionUncertainty({
    models: fbAfterXg.models.filter((m) => m.available && m.modelId !== 'first_half_model'),
    ensembleProbs: { home: 0.8, draw: 0.1, away: 0.1 },
    sportSampleSize: 120,
    minTeamMatches: 12,
    dataQualityScore: 40,
    missingFeatureCount: 2,
    isThreeWay: true,
  });
  assert.notEqual(uncLowQuality.confidenceLevel, 'High', 'High confidence must be blocked when data quality < 60');
  console.log('   PASS: Uncertainty Engine cleanly separates Probability vs Confidence and enforces High cap.');

  console.log('8) Testing Hierarchical Calibration & 50/25/25 chronological evaluation...');
  const calGlobal = Array.from({ length: 120 }, (_, i) => {
    const p = 0.25 + (i % 6) * 0.1;
    const outcome: 0 | 1 = rng() < p ? 1 : 0;
    return { prob: p, outcome };
  });
  const calSub = calGlobal.slice(0, 15);
  const hier = fitHierarchicalCalibrator(calSub, calGlobal, 35);
  assert.equal(hier.method, 'hierarchical');
  assert.ok(hier.shrinkageLambda > 0 && hier.shrinkageLambda < 1, `Expected 0 < lambda < 1, got ${hier.shrinkageLambda}`);

  const calEval = evaluateStage3Calibration({
    sportId: 'football',
    subgroupPoints: calGlobal,
    globalPoints: calGlobal,
    persist: true,
  });
  assert.equal(calEval.status, 'evaluated');
  assert.ok(calEval.selectedMethod);
  assert.ok(Array.isArray(calEval.reliabilityDiagram) && calEval.reliabilityDiagram.length > 0);
  assert.ok(typeof calEval.drift.valEce === 'number');
  console.log(`   PASS: Hierarchical shrinkage λ=${hier.shrinkageLambda}; selected=${calEval.selectedMethod}.`);

  console.log('9) Testing Walk-Forward Model Tournament & Ensemble promotion guard...');
  const fbTourn = runModelTournament({ sportId: 'football', persist: true });
  const bbTourn = runModelTournament({ sportId: 'basketball', persist: true });
  const tnTourn = runModelTournament({ sportId: 'tennis', persist: true });

  for (const t of [fbTourn, bbTourn, tnTourn]) {
    assert.equal(t.status, 'completed', `${t.sportId} tournament should complete`);
    assert.equal(t.evaluationScheme, 'independent_expanding_window_walk_forward_cv');
    assert.equal(t.walkForwardFolds, t.foldMetrics.length);
    assert.ok(t.walkForwardFolds >= 2);
    assert.ok(t.candidates.some((c) => c.modelId === 'uniform_prior' && c.isBaseline));
    assert.ok(t.candidates.some((c) => c.modelId === 'home_bias_baseline' && c.isBaseline));
    assert.ok(t.bestModel && t.bestModel !== 'uniform_prior' && t.bestModel !== 'home_bias_baseline');
    // Tournament report NEVER silently deploys to production
    assert.equal(t.ensemble.promoted, false, 'Tournament evaluation must never auto-deploy production model');
    assert.equal(t.ensemble.activeModelDeployed, false);
    assert.equal(t.ensemble.promotionEligible, t.ensemble.beatsBestSingleOnVal && t.ensemble.holdoutVerified);
    assert.equal(t.ensemble.weightsSource, 'validation_only_bma_brier_blend');
    assert.ok(t.trainSize >= 40 && t.valSize >= 30 && t.holdoutSize >= 30);
    const wSum = Object.values(t.ensemble.weights).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(wSum - 1) <= 0.01, `Ensemble weights must sum to ~1, got ${wSum}`);
    console.log(
      `   [${t.sportId}] n=${t.sampleSize} (${t.trainSize}/${t.valSize}/${t.holdoutSize}) folds=${t.walkForwardFolds} ece=${t.eceMethod} best=${t.bestModel} ensValLL=${t.ensemble.valLogLoss} ensHoldLL=${t.ensemble.holdoutLogLoss} holdoutVerified=${t.ensemble.holdoutVerified} eligible=${t.ensemble.promotionEligible} deployed=${t.ensemble.activeModelDeployed}`
    );
  }

  // SQL immutability triggers on model_tournament_runs
  assert.ok(fbTourn.id);
  assert.throws(() => {
    db.prepare('UPDATE model_tournament_runs SET best_model = ? WHERE id = ?').run('tampered', fbTourn.id);
  });
  assert.throws(() => {
    db.prepare('DELETE FROM model_tournament_runs WHERE id = ?').run(fbTourn.id);
  });
  assert.ok(listModelTournaments({ limit: 10 }).length >= 3);
  console.log('   PASS: All 3 sport tournaments + baselines + validation-only ensemble + SQL ABORT triggers verified.');

  console.log('10) Testing Market Intelligence coherence & Bet Selection integration...');
  const mi = evaluateFixtureMarketIntelligence({
    sportId: 'football',
    homeTeam: 'Bayern Alpha',
    awayTeam: 'Augsburg Theta',
    simulationCount: 8000,
    randomSeed: 31415,
  });
  assert.equal(mi.allMarketsCoherent, true, 'All 1X2/BTTS/OU/AH quarter-line markets must be coherent');
  assert.ok(mi.fairOdds.home && mi.fairOdds.draw && mi.fairOdds.away);

  const scanVolleyball = scanAndSelectBets({ sportId: 'volleyball' });
  assert.equal(scanVolleyball.valueCount, 0, 'Unready sport must never yield VALUE picks');
  console.log('   PASS: Market coherence checks & Bet Selection readiness gate verified.');

  console.log('11) Testing /api/stage3/* HTTP endpoints & admin RBAC gates...');
  const app = express();
  app.use(express.json());
  registerHistoricalApi(app);
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = {
      Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}`,
      'Content-Type': 'application/json',
    };

    assert.equal((await fetch(`${base}/api/stage3/models`)).status, 200);
    assert.equal((await fetch(`${base}/api/stage3/simulations`)).status, 200);
    assert.equal((await fetch(`${base}/api/stage3/tournaments`)).status, 200);

    const featHttp = await fetch(`${base}/api/stage3/features`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sportId: 'football', homeTeam: 'Bayern Alpha', awayTeam: 'Augsburg Theta', asOfTime: cutoffIso }),
    });
    assert.equal(featHttp.status, 200);

    const badSimHttp = await fetch(`${base}/api/stage3/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sportId: 'football', homeTeam: 'Bayern Alpha', awayTeam: 'Augsburg Theta', simulationCount: 10 }),
    });
    assert.equal(badSimHttp.status, 400);

    const simHttp = await fetch(`${base}/api/stage3/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sportId: 'football', homeTeam: 'Bayern Alpha', awayTeam: 'Augsburg Theta', simulationCount: 1000, randomSeed: 42 }),
    });
    assert.equal(simHttp.status, 200);

    assert.equal(
      (await fetch(`${base}/api/stage3/tournament/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sportId: 'football' }) })).status,
      401
    );
    assert.equal(
      (await fetch(`${base}/api/stage3/calibration/evaluate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sportId: 'football' }) })).status,
      401
    );

    const tHttp = await fetch(`${base}/api/stage3/tournament/run`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ sportId: 'football' }),
    });
    assert.equal(tHttp.status, 200);

    const cHttp = await fetch(`${base}/api/stage3/calibration/evaluate`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ sportId: 'football' }),
    });
    assert.equal(cHttp.status, 200);
    console.log('   PASS: All /api/stage3/* public (200/400) and admin RBAC (401/200) checks verified.');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log('\nALL STAGE 3 VERIFICATION CHECKS PASSED (isolated temp SQLite).');
}

main()
  .catch((err) => {
    console.error('STAGE 3 VERIFICATION FAILED:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
