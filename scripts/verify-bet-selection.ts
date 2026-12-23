import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

// Isolated temporary SQLite DB — production DB is never touched
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystal-bet-selection-'));
const tmpDb = path.join(tmpDir, 'bet-selection.sqlite');
process.env.SQLITE_PATH = tmpDb;
process.env.SPORTS_ADMIN_TOKEN = 'bet-selection-admin-token-456789';
delete process.env.REDIS_REST_URL;
delete process.env.REDIS_REST_TOKEN;

async function main() {
  const { runMigrations } = await import('../src/server/migrations.ts');
  const { db } = await import('../src/server/db.ts');
  const { registerHistoricalApi } = await import('../src/server/historicalApi.ts');
  const { predictHistoricalMatchup } = await import('../src/server/analyticsEngine.ts');
  const {
    classifySelection,
    computeAllMarketProbabilities,
    getBetSelectionDashboard,
    getBetSelectionPerformance,
    getRiskExposureConfig,
    learnSportRankingWeights,
    listBetSelectionRecords,
    removeMarginMultiplicative,
    resolveBetSelectionOutcome,
    scanAndSelectBets,
    settleBetSelections,
    updateRiskExposureConfig,
  } = await import('../src/server/betSelectionEngine.ts');

  const authHeader = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}`,
  };

  console.log('1) Testing Migration v10 idempotency & empty-DB honest defaults...');
  const m1 = runMigrations();
  const m2 = runMigrations();
  assert.equal(m1.currentVersion, 11);
  assert.equal(m2.applied.length, 0);

  const emptyDash = getBetSelectionDashboard();
  assert.equal(emptyDash.lastRun, null);
  assert.equal(emptyDash.counts.valueCount, 0);
  assert.equal(emptyDash.performance.status, 'insufficient_data');
  assert.equal(emptyDash.performance.overall.roiPct, null);
  console.log('   PASS: Migration v9 idempotent; empty DB reports zero fake VALUE picks or metrics.');

  console.log('2) Testing margin removal & invalid odds rejections...');
  assert.equal(removeMarginMultiplicative([2.0]), null);
  assert.equal(removeMarginMultiplicative([1.0, 2.0]), null);
  assert.equal(removeMarginMultiplicative([2.0, 1500]), null);
  const fair3 = removeMarginMultiplicative([2.0, 3.5, 4.0]);
  assert.ok(fair3);
  const fairSum = fair3.fair.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(fairSum - 1) < 0.002, `Fair probs must sum to ~1, got ${fairSum}`);
  assert.ok(fair3.marginPct > 0);
  console.log('   PASS: Multiplicative de-vigging and invalid odds guards verified.');

  console.log('3) Testing selection classification gates (high prob != VALUE, stale, incomplete, uncalibrated, quarantine)...');
  const cfg = getRiskExposureConfig();
  // High probability negative-EV trap (e.g., 92% prob at 1.05 => EV = -3.4%)
  const highProbTrap = classifySelection({
    oddsValid: true,
    oddsStatus: 'verified_closing',
    oddsAgeHours: 1,
    marketSupported: true,
    sportSampleSize: 200,
    minTeamMatches: 25,
    dataQualityScore: 95,
    calibrationStatus: 'applied',
    historicalEce: 0.02,
    modelAgreementPct: 92,
    evPct: -3.4,
    uncertaintyAdjustedEvPct: -6.0,
    config: cfg,
  });
  assert.equal(highProbTrap.decision, 'NO BET', 'High probability with negative EV MUST be NO BET');

  const staleGate = classifySelection({
    oddsValid: true,
    oddsStatus: 'stale',
    oddsAgeHours: 48,
    marketSupported: true,
    sportSampleSize: 200,
    minTeamMatches: 25,
    dataQualityScore: 95,
    calibrationStatus: 'applied',
    historicalEce: 0.02,
    modelAgreementPct: 90,
    evPct: 8.5,
    uncertaintyAdjustedEvPct: 4.0,
    config: cfg,
  });
  assert.equal(staleGate.decision, 'NO BET', 'Stale odds MUST be NO BET');

  const qGate = classifySelection({
    oddsValid: true,
    oddsStatus: 'verified_closing',
    oddsAgeHours: 1,
    marketSupported: true,
    sportSampleSize: 200,
    minTeamMatches: 25,
    dataQualityScore: 95,
    calibrationStatus: 'applied',
    historicalEce: 0.02,
    modelAgreementPct: 90,
    evPct: 9.0,
    uncertaintyAdjustedEvPct: 5.0,
    config: cfg,
    quarantined: true,
  });
  assert.equal(qGate.decision, 'NO BET', 'Quarantined record MUST be NO BET');

  const watchlistGate = classifySelection({
    oddsValid: true,
    oddsStatus: 'current_prematch',
    oddsAgeHours: 1,
    marketSupported: true,
    sportSampleSize: 120,
    minTeamMatches: 15,
    dataQualityScore: 80,
    calibrationStatus: 'unavailable',
    historicalEce: null,
    modelAgreementPct: 75,
    evPct: 5.0,
    uncertaintyAdjustedEvPct: 1.5,
    config: cfg,
  });
  assert.equal(watchlistGate.decision, 'WATCHLIST', 'Uncalibrated positive EV must stay WATCHLIST, not VALUE');

  const valueGate = classifySelection({
    oddsValid: true,
    oddsStatus: 'verified_closing',
    oddsAgeHours: 0.5,
    marketSupported: true,
    sportSampleSize: 120,
    minTeamMatches: 15,
    dataQualityScore: 85,
    calibrationStatus: 'applied',
    historicalEce: 0.02,
    modelAgreementPct: 82,
    evPct: 6.5,
    uncertaintyAdjustedEvPct: 2.2,
    config: cfg,
  });
  assert.equal(valueGate.decision, 'VALUE', 'All gates passed with positive uncertainty-adj EV MUST be VALUE');
  console.log('   PASS: All VALUE / WATCHLIST / NO BET classification gates verified.');

  // Seed real-structured historical football & basketball fixtures
  const insertMatch = db.prepare(`
    INSERT INTO historical_matches(
      id, sport_id, league_name, season, kickoff_at, match_date,
      home_team, away_team, home_team_norm, away_team_norm,
      status, home_score, away_score, ht_home_score, ht_away_score, source_type, provider_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', 'manual-csv-excel')
  `);
  const insertOdds = db.prepare(`
    INSERT INTO historical_odds(
      id, match_id, bookmaker_id, is_crystalbet, market_type, line, odds_phase,
      opening_home, opening_draw, opening_away, opening_at,
      current_home, current_draw, current_away,
      closing_home, closing_draw, closing_away, closing_at,
      updated_at, source_type, provider_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', 'crystalbet-connector')
  `);

  const fTeams = ['StrongFC', 'SolidFC', 'MidAFC', 'MidBFC', 'LowAFC', 'WeakFC'];
  let idx = 0;
  for (let r = 0; r < 2; r++) {
    for (let i = 0; i < fTeams.length; i++) {
      for (let j = 0; j < fTeams.length; j++) {
        if (i === j) continue;
        idx++;
        const ko = new Date(Date.UTC(2025, 0, 1 + idx, 18, 0)).toISOString();
        const hs = i < j ? 2 : 0;
        const as = i < j ? (r % 2) : 2;
        insertMatch.run(
          `bs-hist-fb-${idx}`, 'football', 'TestLiga', '2025', ko, ko.slice(0, 10),
          fTeams[i], fTeams[j], fTeams[i].toLowerCase(), fTeams[j].toLowerCase(),
          'finished', hs, as, hs > 0 ? 1 : 0, as > 0 ? 1 : 0
        );
      }
    }
  }
  // Basketball history for 2-way ML coherence check
  const bTeams = ['BB1', 'BB2', 'BB3', 'BB4', 'BB5'];
  let bIdx = 0;
  for (let i = 0; i < bTeams.length; i++) {
    for (let j = 0; j < bTeams.length; j++) {
      if (i === j) continue;
      bIdx++;
      const ko = new Date(Date.UTC(2025, 1, 1 + bIdx, 19, 0)).toISOString();
      insertMatch.run(
        `bs-hist-bb-${bIdx}`, 'basketball', 'TestBasket', '2025', ko, ko.slice(0, 10),
        bTeams[i], bTeams[j], bTeams[i].toLowerCase(), bTeams[j].toLowerCase(),
        'finished', i < j ? 95 : 80, i < j ? 82 : 94, 48, 42
      );
    }
  }

  console.log('4) Testing multi-market probability coherence (1X2, DC, OU, BTTS, AH, CS, HT_1X2, ML)...');
  const fbPred = predictHistoricalMatchup({ sportId: 'football', homeTeam: 'StrongFC', awayTeam: 'WeakFC' });
  const fbMkts = computeAllMarketProbabilities(fbPred);
  assert.ok(fbMkts['1X2'] && fbMkts.DC && fbMkts.BTTS && fbMkts.OU && fbMkts.AH && fbMkts.CS && fbMkts.HT_1X2);
  const sum1x2 = fbMkts['1X2'].home + fbMkts['1X2'].draw + fbMkts['1X2'].away;
  assert.ok(Math.abs(sum1x2 - 1) < 0.005, `1X2 sum must be ~1, got ${sum1x2}`);
  assert.ok(Math.abs(fbMkts.DC['1X'] - (fbMkts['1X2'].home + fbMkts['1X2'].draw)) < 0.002);
  assert.ok(Math.abs(fbMkts.DC['12'] - (fbMkts['1X2'].home + fbMkts['1X2'].away)) < 0.002);
  assert.ok(Math.abs(fbMkts.DC.X2 - (fbMkts['1X2'].draw + fbMkts['1X2'].away)) < 0.002);
  assert.ok(Math.abs(fbMkts.BTTS.yes + fbMkts.BTTS.no - 1) < 0.002);
  const ou25 = fbMkts.OU(2.5);
  assert.ok(Math.abs(ou25.over + ou25.under - 1) < 0.002);
  const ou20 = fbMkts.OU(2.0);
  assert.ok(ou20.pushProb > 0, 'Integer O/U 2.0 must have positive push probability');
  const ah05 = fbMkts.AH(-0.5);
  assert.ok(Math.abs(ah05.home + ah05.away - 1) < 0.002);
  const ah10 = fbMkts.AH(-1.0);
  assert.ok(ah10.pushProb > 0, 'Integer AH -1.0 must have positive push probability');
  const csSum = Object.values(fbMkts.CS).reduce((a, b) => a + b, 0);
  assert.ok(csSum > 0.7 && csSum <= 1.01, `CS sum should be in (0.7, 1.01], got ${csSum}`);
  const htSum = fbMkts.HT_1X2.home + fbMkts.HT_1X2.draw + fbMkts.HT_1X2.away;
  assert.ok(Math.abs(htSum - 1) < 0.005);
  assert.equal(fbMkts.HT_1X2.htRatioSource, 'historical_db', 'Should derive HT ratio from seeded historical HT scores');

  const bbPred = predictHistoricalMatchup({ sportId: 'basketball', homeTeam: 'BB1', awayTeam: 'BB5' });
  const bbMkts = computeAllMarketProbabilities(bbPred);
  assert.ok(bbMkts.ML);
  assert.equal(bbMkts['1X2'], undefined);
  assert.ok(Math.abs(bbMkts.ML.home + bbMkts.ML.away - 1) < 0.002);
  console.log('   PASS: All 8 market families mathematically coherent.');

  console.log('5) Testing end-to-end scan, active calibrator, correlation caps, stale/quarantine exclusion...');
  // Register an active calibrator for football 1X2 (mild identity-like calibration so probabilities remain realistic)
  db.prepare(`
    INSERT INTO probability_calibrators(
      id, sport_id, market_type, method, params_json,
      cal_sample_size, val_sample_size, holdout_sample_size,
      raw_val_log_loss, cal_val_log_loss, raw_val_brier, cal_val_brier, raw_val_ece, cal_val_ece,
      raw_holdout_log_loss, cal_holdout_log_loss, raw_holdout_brier, cal_holdout_brier, raw_holdout_ece, cal_holdout_ece,
      is_active, status, reason
    ) VALUES ('bs-cal-fb', 'football', '1X2', 'platt', '{"method":"platt","a":1.0,"b":0.0}',
              100, 40, 40, 0.65, 0.62, 0.22, 0.21, 0.04, 0.02, 0.65, 0.63, 0.22, 0.21, 0.04, 0.02, 1, 'active', 'test')
  `).run();

  const nowIso = new Date().toISOString();
  const soonIso = new Date(Date.now() + 4 * 3600_000).toISOString();
  const openIso = new Date(Date.now() - 2 * 3600_000).toISOString();
  const staleIso = new Date(Date.now() - 72 * 3600_000).toISOString();

  // Prematch fixture with multiple markets (1X2, DC, OU 2.5, BTTS, AH -0.5, HT_1X2) — generous home odds to verify VALUE + correlation caps
  insertMatch.run('bs-up-1', 'football', 'TestLiga', '2026', soonIso, soonIso.slice(0, 10), 'StrongFC', 'WeakFC', 'strongfc', 'weakfc', 'prematch', null, null, null, null);
  insertOdds.run('bs-o-1x2', 'bs-up-1', 'crystalbet', 1, '1X2', '', 'prematch', 2.4, 3.6, 4.2, openIso, 2.5, 3.6, 4.2, 2.5, 3.6, 4.2, nowIso, nowIso);
  insertOdds.run('bs-o-dc', 'bs-up-1', 'crystalbet', 1, 'DC', '', 'prematch', 1.5, 1.3, 4.5, openIso, 1.55, 1.3, 4.5, 1.55, 1.3, 4.5, nowIso, nowIso);
  insertOdds.run('bs-o-ou', 'bs-up-1', 'crystalbet', 1, 'OU', '2.5', 'prematch', 2.1, null, 1.8, openIso, 2.15, null, 1.75, 2.15, null, 1.75, nowIso, nowIso);
  insertOdds.run('bs-o-btts', 'bs-up-1', 'crystalbet', 1, 'BTTS', '', 'prematch', 2.0, null, 1.9, openIso, 2.05, null, 1.85, 2.05, null, 1.85, nowIso, nowIso);
  insertOdds.run('bs-o-ah', 'bs-up-1', 'crystalbet', 1, 'AH', '-0.5', 'prematch', 2.4, null, 1.65, openIso, 2.45, null, 1.65, 2.45, null, 1.65, nowIso, nowIso);
  insertOdds.run('bs-o-ht', 'bs-up-1', 'crystalbet', 1, 'HT_1X2', '', 'prematch', 3.0, 2.3, 4.5, openIso, 3.1, 2.3, 4.5, 3.1, 2.3, 4.5, nowIso, nowIso);

  // Fixture with STALE odds -> MUST be NO BET
  insertMatch.run('bs-up-stale', 'football', 'TestLiga', '2026', soonIso, soonIso.slice(0, 10), 'StrongFC', 'MidBFC', 'strongfc', 'midbfc', 'prematch', null, null, null, null);
  insertOdds.run('bs-o-stale', 'bs-up-stale', 'crystalbet', 1, '1X2', '', 'prematch', 2.5, 3.4, 3.5, staleIso, 2.6, 3.4, 3.5, null, null, null, null, staleIso);

  // Quarantined fixture -> MUST be excluded from scan
  insertMatch.run('bs-up-q', 'football', 'TestLiga', '2026', soonIso, soonIso.slice(0, 10), 'SolidFC', 'WeakFC', 'solidfc', 'weakfc', 'prematch', null, null, null, null);
  db.prepare(`
    INSERT INTO data_quarantine(id, entity_type, entity_id, source_id, severity, reason, status)
    VALUES ('q-bs-1', 'match', 'bs-up-q', 'manual-csv-excel', 'high', 'manual_audit_quarantine', 'quarantined')
  `).run();

  const scanRes = scanAndSelectBets({ sportId: 'football', referenceNowIso: nowIso });
  assert.equal(scanRes.matchesScanned, 2, 'Quarantined match must be excluded from scan');
  assert.equal(scanRes.excludedQuarantined, 1);
  assert.ok(scanRes.excludedStaleOrIncomplete >= 1);
  assert.ok(scanRes.valueCount >= 1, 'At least one mispriced verified market should be classified VALUE');

  const records = listBetSelectionRecords({ runId: scanRes.runId });
  assert.ok(records.every((r) => r.matchId !== 'bs-up-q'), 'Quarantined match must not appear in selection records');
  assert.ok(
    records.filter((r) => r.matchId === 'bs-up-stale').every((r) => r.decision === 'NO BET' && r.recommendedStakePct === 0),
    'Stale odds MUST be NO BET with 0% stake'
  );
  assert.ok(
    records.filter((r) => r.decision !== 'VALUE').every((r) => r.recommendedStakePct === 0),
    'WATCHLIST and NO BET must NEVER receive a stake recommendation'
  );
  const bs1Value = records.filter((r) => r.matchId === 'bs-up-1' && r.decision === 'VALUE');
  const bs1Exposure = bs1Value.reduce((a, b) => a + b.recommendedStakePct, 0);
  const riskCfg = getRiskExposureConfig();
  assert.ok(bs1Exposure <= riskCfg.perMatchCapPct + 1e-6, `Per-match exposure ${bs1Exposure}% must respect cap ${riskCfg.perMatchCapPct}%`);
  if (bs1Value.length >= 2) {
    assert.ok(bs1Value.some((r) => r.risk.correlationWarning), 'Second same-match VALUE selection must flag correlation warning');
  }
  console.log(`   PASS: Scan produced ${scanRes.valueCount} VALUE, ${scanRes.watchlistCount} WATCHLIST, ${scanRes.noBetCount} NO BET with correlation & per-match caps enforced.`);

  console.log('6) Testing exact settlement math across all markets & SQLite immutability/no-delete triggers...');
  assert.equal(resolveBetSelectionOutcome({ marketType: '1X2', selectionKey: 'home', line: null, homeScore: 2, awayScore: 1, htHomeScore: 1, htAwayScore: 0 }), 'win');
  assert.equal(resolveBetSelectionOutcome({ marketType: 'DC', selectionKey: '1X', line: null, homeScore: 1, awayScore: 1, htHomeScore: 0, htAwayScore: 0 }), 'win');
  assert.equal(resolveBetSelectionOutcome({ marketType: 'DC', selectionKey: '12', line: null, homeScore: 1, awayScore: 1, htHomeScore: 0, htAwayScore: 0 }), 'loss');
  assert.equal(resolveBetSelectionOutcome({ marketType: 'BTTS', selectionKey: 'yes', line: null, homeScore: 2, awayScore: 1, htHomeScore: 1, htAwayScore: 0 }), 'win');
  assert.equal(resolveBetSelectionOutcome({ marketType: 'OU', selectionKey: 'over', line: 2.0, homeScore: 1, awayScore: 1, htHomeScore: 0, htAwayScore: 0 }), 'push');
  assert.equal(resolveBetSelectionOutcome({ marketType: 'OU', selectionKey: 'over', line: 2.25, homeScore: 1, awayScore: 1, htHomeScore: 0, htAwayScore: 0 }), 'half_loss');
  assert.equal(resolveBetSelectionOutcome({ marketType: 'OU', selectionKey: 'over', line: 2.75, homeScore: 2, awayScore: 1, htHomeScore: 1, htAwayScore: 0 }), 'half_win');
  assert.equal(resolveBetSelectionOutcome({ marketType: 'AH', selectionKey: 'home', line: -0.75, homeScore: 2, awayScore: 1, htHomeScore: 1, htAwayScore: 0 }), 'half_win');
  assert.equal(resolveBetSelectionOutcome({ marketType: 'CS', selectionKey: '2-1', line: null, homeScore: 2, awayScore: 1, htHomeScore: 1, htAwayScore: 0 }), 'win');
  assert.equal(resolveBetSelectionOutcome({ marketType: 'HT_1X2', selectionKey: 'home', line: null, homeScore: 2, awayScore: 2, htHomeScore: 1, htAwayScore: 0 }), 'win');
  assert.equal(resolveBetSelectionOutcome({ marketType: 'ML', selectionKey: 'home', line: null, homeScore: 95, awayScore: 88, htHomeScore: null, htAwayScore: null }), 'win');

  // Test immutability trigger BEFORE settlement
  const firstRec = records[0];
  const flippedDecision = firstRec.decision === 'VALUE' ? 'NO BET' : 'VALUE';
  assert.throws(
    () => db.prepare('UPDATE bet_selection_records SET decision = ? WHERE id = ?').run(flippedDecision, firstRec.id),
    /immutable/i
  );
  assert.throws(
    () => db.prepare('UPDATE bet_selection_records SET ev_pct = 999 WHERE id = ?').run(firstRec.id),
    /immutable/i
  );
  assert.throws(
    () => db.prepare('DELETE FROM bet_selection_records WHERE id = ?').run(firstRec.id),
    /immutable|deleted/i
  );

  // Settle finished match bs-up-1
  db.prepare("UPDATE historical_matches SET status = 'finished', home_score = 3, away_score = 1, ht_home_score = 1, ht_away_score = 0 WHERE id = 'bs-up-1'").run();
  const settleRes = settleBetSelections({ commissionPct: 0 });
  assert.ok(settleRes.settled > 0);

  // Verify settled record is permanently locked & cannot be deleted
  const settledRec = listBetSelectionRecords({ runId: scanRes.runId, settledOnly: true })[0];
  assert.ok(settledRec);
  assert.throws(
    () => db.prepare('UPDATE bet_selection_records SET profit_units = 999 WHERE id = ?').run(settledRec.id),
    /Settled|cannot be modified/i
  );
  assert.throws(
    () => db.prepare('DELETE FROM bet_selection_records WHERE id = ?').run(settledRec.id),
    /immutable|deleted/i
  );

  const perf = getBetSelectionPerformance({ sportId: 'football' });
  assert.equal(perf.status, 'ok');
  assert.ok(perf.overall.settledCount > 0);
  assert.ok(perf.overall.brierScore !== null);
  assert.ok(perf.overall.logLoss !== null);
  console.log('   PASS: Settlement math, feedback metrics, and permanent SQLite immutability triggers verified.');

  console.log('7) Testing leakage-free per-sport ranking weights (50/25/25 chronological split)...');
  const smallLearn = learnSportRankingWeights({ sportId: 'tennis', persist: false });
  assert.equal(smallLearn.status, 'insufficient_data');

  const synthSettled = Array.from({ length: 80 }, (_, i) => ({
    kickoffAt: new Date(Date.UTC(2025, 0, 1 + i)).toISOString(),
    evPct: (i % 7) * 1.5 - 1,
    calibrationStatus: i % 2 === 0 ? 'applied' : 'unavailable',
    historicalEce: 0.03,
    historicalBrier: 0.21,
    historicalLogLoss: 0.61,
    sportSampleSize: 80 + i,
    dataQualityScore: 65 + (i % 30),
    modelAgreementPct: 60 + (i % 35),
    marketMarginPct: 3.5 + (i % 4),
    clvPct: (i % 5) - 1.5,
    uncertaintyWidthPct: 12 + (i % 15),
    profitUnits: i % 3 === 0 ? 1.1 : -1.0,
    brierError: i % 3 === 0 ? 0.14 : 0.42,
    logLossError: i % 3 === 0 ? 0.45 : 1.05,
  }));
  const holdFlipped = synthSettled.map((r, idx2) =>
    idx2 >= 60 ? { ...r, profitUnits: -r.profitUnits * 5 } : r
  );
  const wNorm = learnSportRankingWeights({ sportId: 'football', persist: false, overrideRecords: synthSettled });
  const wFlip = learnSportRankingWeights({ sportId: 'football', persist: false, overrideRecords: holdFlipped });
  assert.equal(wNorm.status, 'ok');
  assert.equal(wFlip.status, 'ok');
  assert.equal(wNorm.leakageGuarantee.holdoutUsedForSelection, false);
  assert.equal(wNorm.selectedProfile, wFlip.selectedProfile, 'Holdout perturbation MUST NOT change selected ranking profile');
  assert.deepEqual(wNorm.weights, wFlip.weights);
  console.log('   PASS: Per-sport ranking weight selection is strictly validation-only (zero holdout leakage).');

  console.log('8) Testing Risk Policy strict validation & API security gates...');
  assert.throws(() => updateRiskExposureConfig({ dailyExposureCapPct: 90 }), RangeError);
  assert.throws(() => updateRiskExposureConfig({ kellyMultiplier: 0 }), RangeError);

  const app = express();
  app.use(express.json({ limit: '4mb' }));
  registerHistoricalApi(app);
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const dashRes = await fetch(`${base}/api/bet-selection/dashboard`);
    assert.equal(dashRes.status, 200);
    assert.ok(dashRes.headers.get('x-ratelimit-mode'));
    const dashJson = await dashRes.json();
    assert.equal(dashJson.counts.totalScanned, records.length);

    // Mutating endpoints MUST reject unauthenticated calls with 401
    assert.equal((await fetch(`${base}/api/bet-selection/scan`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/bet-selection/settle`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/bet-selection/ranking-weights/learn`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/bet-selection/risk-config`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);

    // Invalid risk config returns HTTP 400
    const badCfg = await fetch(`${base}/api/bet-selection/risk-config`, {
      method: 'PUT',
      headers: authHeader,
      body: JSON.stringify({ dailyExposureCapPct: 99 }),
    });
    assert.equal(badCfg.status, 400);

    // Valid risk config returns HTTP 200
    const okCfg = await fetch(`${base}/api/bet-selection/risk-config`, {
      method: 'PUT',
      headers: authHeader,
      body: JSON.stringify({ dailyExposureCapPct: 10.5 }),
    });
    assert.equal(okCfg.status, 200);
    const okCfgJson = await okCfg.json();
    assert.equal(okCfgJson.config.dailyExposureCapPct, 10.5);
    console.log('   PASS: All Bet Selection API auth gates, headers, and strict 400 validation verified.');
  } finally {
    server.close();
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('\nALL BET SELECTION ENGINE TESTS PASSED.');
}

main().catch((err) => {
  console.error('BET SELECTION TEST SUITE FAILED:', err);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
});
