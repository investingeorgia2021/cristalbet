import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

// Isolated temp SQLite DB so existing user data is never touched
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystal-hardening-test-'));
const tmpDb = path.join(tmpDir, 'hardening.sqlite');
process.env.SQLITE_PATH = tmpDb;
process.env.SPORTS_ADMIN_TOKEN = 'hardening-secret-token-12345';
delete process.env.REDIS_REST_URL;
delete process.env.REDIS_REST_TOKEN;

async function main() {
  const { runMigrations } = await import('../src/server/migrations.ts');
  const { db } = await import('../src/server/db.ts');
  const { registerHistoricalApi } = await import('../src/server/historicalApi.ts');
  const { runBacktestEvaluation } = await import('../src/server/analyticsEngine.ts');
  const {
    settleSelectionProfit,
    resolveAsianHandicapOutcome,
    evaluateRecommendationDecision,
    computeRiskAnalytics,
    computePsi,
    detectAndRecordModelDrift,
  } = await import('../src/server/quantRiskEngine.ts');
  const {
    fitPlattScaler,
    fitIsotonicCalibrator,
    fitBetaCalibrator,
    applyCalibrator,
    evaluateAndCompareCalibrators,
    getActiveCalibrator,
  } = await import('../src/server/calibrationEngine.ts');
  const {
    evaluateTrackedPredictions,
    getSourceReliabilityReport,
    runQuarantineScan,
    listQuarantineItems,
    getMonitoringSnapshot,
  } = await import('../src/server/predictionEvalEngine.ts');
  const { recordTrackedPrediction, settleTrackedPredictions } = await import('../src/server/modelRegistry.ts');
  const { getRateLimiterStatus, hashClientIp } = await import('../src/server/rateLimiter.ts');

  const authHeader = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}`,
  };

  runMigrations();

  const insertMatch = db.prepare(`
    INSERT INTO historical_matches(
      id, sport_id, league_name, season, kickoff_at, match_date,
      home_team, away_team, home_team_norm, away_team_norm,
      status, home_score, away_score, source_type, provider_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?)
  `);

  const insertOdds = db.prepare(`
    INSERT INTO historical_odds(
      id, match_id, bookmaker_id, is_crystalbet, market_type, odds_phase,
      opening_home, opening_draw, opening_away, opening_at,
      current_home, current_draw, current_away,
      closing_home, closing_draw, closing_away, closing_at,
      source_type, provider_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?)
  `);

  console.log('1) Testing ROI accuracy (zero COALESCE fallback, verified closing only, commissionPct & breakdowns)...');
  const teams = ['ClubA', 'ClubB', 'ClubC', 'ClubD', 'ClubE', 'ClubF'];
  let idx = 0;
  for (let r = 0; r < 3; r++) {
    for (let i = 0; i < teams.length; i++) {
      for (let j = 0; j < teams.length; j++) {
        if (i === j || idx >= 55) continue;
        idx++;
        const ko = new Date(Date.UTC(2025, 0, 1 + idx, 18, 0)).toISOString();
        const hs = (i + r) % 3 + 1;
        const as = (j + r) % 3;
        const mid = `roi-m-${idx}`;
        const league = idx % 2 === 0 ? 'LeagueAlpha' : 'LeagueBeta';
        insertMatch.run(mid, 'football', league, '2025', ko, ko.slice(0, 10), teams[i], teams[j], teams[i].toLowerCase(), teams[j].toLowerCase(), 'finished', hs, as, 'manual-csv-excel');
        const tO = new Date(Date.UTC(2025, 0, 1 + idx, 10, 0)).toISOString();
        const tC = new Date(Date.UTC(2025, 0, 1 + idx, 17, 50)).toISOString();

        // Rows 1..40: ONLY current_* odds (NO closing_at / closing_*) -> MUST BE EXCLUDED!
        if (idx <= 40) {
          insertOdds.run(`roi-o-${idx}`, mid, 'crystalbet', 1, '1X2', 'prematch', 2.1, 3.3, 3.4, tO, 2.0, 3.4, 3.6, null, null, null, null, 'crystalbet-connector');
        } else {
          // Rows 41..55: verified closing odds WITH closing_at and full 3-way odds
          insertOdds.run(`roi-o-${idx}`, mid, 'crystalbet', 1, '1X2', 'prematch', 2.1, 3.3, 3.4, tO, 2.05, 3.35, 3.5, 2.0, 3.4, 3.6, tC, 'crystalbet-connector');
        }
      }
    }
  }

  // Test run where ONLY current_* odds fixtures are in date range -> insufficient_data
  const btCurrentOnly = runBacktestEvaluation({
    sportId: 'football',
    dateTo: '2025-02-09',
    modelName: 'ensemble',
    splitPolicy: 'walk_forward',
    bookmakerScope: 'crystalbet',
    minEdgePct: 0,
    saveEvaluation: false,
  });
  assert.equal(btCurrentOnly.roiStatus, 'insufficient_data', 'current_* odds must NEVER produce verified ROI');
  assert.equal(btCurrentOnly.roiPct, null);
  assert.ok(btCurrentOnly.roiExcludedIncompleteCount > 0, 'Incomplete current-only rows must be counted in roiExcludedIncompleteCount');

  // Test full run with verified closing odds + 0% vs 5% commission
  const bt0 = runBacktestEvaluation({
    sportId: 'football',
    modelName: 'ensemble',
    splitPolicy: 'walk_forward',
    bookmakerScope: 'crystalbet',
    minEdgePct: 0,
    commissionPct: 0,
    saveEvaluation: false,
  });
  const bt5 = runBacktestEvaluation({
    sportId: 'football',
    modelName: 'ensemble',
    splitPolicy: 'walk_forward',
    bookmakerScope: 'crystalbet',
    minEdgePct: 0,
    commissionPct: 5,
    saveEvaluation: false,
  });
  assert.equal(bt0.commissionPct, 0);
  assert.equal(bt5.commissionPct, 5);
  assert.ok(Array.isArray(bt0.roiBreakdownByBookmaker));
  assert.ok(Array.isArray(bt0.roiBreakdownByLeague));
  assert.ok(Array.isArray(bt0.roiBreakdownByMarket));
  assert.ok(bt0.roiExcludedIncompleteCount > 0, 'Current-only rows inside full range must remain excluded from ROI');
  if (bt0.roiStatus === 'ok' && bt0.roiPct !== null && bt5.roiPct !== null) {
    assert.ok(bt5.roiPct <= bt0.roiPct, '5% winning commission must not increase ROI over 0%');
  }
  console.log('   PASS: No COALESCE fallback, current-only excluded, commissionPct and breakdowns verified.');

  console.log('2) Testing settlement math & Asian Handicap integer/quarter lines...');
  assert.equal(settleSelectionProfit({ stake: 100, odds: 2.5, outcome: 'win', commissionPct: 0 }), 150);
  assert.equal(settleSelectionProfit({ stake: 100, odds: 2.5, outcome: 'win', commissionPct: 5 }), 142.5);
  assert.equal(settleSelectionProfit({ stake: 100, odds: 2.5, outcome: 'loss' }), -100);
  assert.equal(settleSelectionProfit({ stake: 100, odds: 2.5, outcome: 'push' }), 0);
  assert.equal(settleSelectionProfit({ stake: 100, odds: 2.5, outcome: 'void' }), 0);
  assert.equal(settleSelectionProfit({ stake: 100, odds: 2.5, outcome: 'half_win', commissionPct: 0 }), 75);
  assert.equal(settleSelectionProfit({ stake: 100, odds: 2.5, outcome: 'half_win', commissionPct: 10 }), 67.5);
  assert.equal(settleSelectionProfit({ stake: 100, odds: 2.5, outcome: 'half_loss' }), -50);

  assert.equal(resolveAsianHandicapOutcome(1, 1, 0, 'home'), 'push');
  assert.equal(resolveAsianHandicapOutcome(2, 1, -1, 'home'), 'push');
  assert.equal(resolveAsianHandicapOutcome(1, 1, -0.25, 'home'), 'half_loss');
  assert.equal(resolveAsianHandicapOutcome(1, 1, 0.25, 'home'), 'half_win');
  assert.equal(resolveAsianHandicapOutcome(2, 1, -0.75, 'home'), 'half_win');
  assert.equal(resolveAsianHandicapOutcome(2, 1, -0.75, 'away'), 'half_loss');
  assert.equal(resolveAsianHandicapOutcome(3, 1, -0.75, 'home'), 'win');
  console.log('   PASS: Settlement outcomes, commission, and AH integer/quarter lines verified.');

  console.log('3) Testing Prediction Evaluation Engine (leadTimeMinutes, Brier, LogLoss, ECE, breakdowns)...');
  const futureMatchId = 'eval-future-1';
  const futureKo = new Date(Date.now() + 2 * 3600_000).toISOString();
  const predAt = new Date().toISOString();
  insertMatch.run(futureMatchId, 'football', 'EvalPremier', '2026', futureKo, futureKo.slice(0, 10), 'HomeE', 'AwayE', 'homee', 'awaye', 'prematch', null, null, 'manual-csv-excel');
  recordTrackedPrediction({
    matchId: futureMatchId,
    sportId: 'football',
    leagueName: 'EvalPremier',
    homeTeam: 'HomeE',
    awayTeam: 'AwayE',
    kickoffAt: futureKo,
    predictedAt: predAt,
    marketType: '1X2',
    probabilities: { home: 60, draw: 25, away: 15 },
    mostLikelyOutcome: 'home',
    modelsUsed: ['elo', 'poisson'],
    modelVersionTag: 'v-eval-1',
    ensembleWeights: { elo: 0.5, poisson: 0.5 },
    oddsSnapshot: { home: 52, draw: 26, away: 22 },
    crystalbetOdds: { home: 50, draw: 26, away: 24 },
    confidenceLevel: 'Medium',
    confidenceScore: 68,
    confidenceFactors: [],
    dataQualityScore: 88,
  });
  db.prepare("UPDATE historical_matches SET status = 'finished', home_score = 3, away_score = 1 WHERE id = ?").run(futureMatchId);
  const settled = settleTrackedPredictions();
  assert.equal(settled.settled, 1);

  const evalRes = evaluateTrackedPredictions({ sportId: 'football' });
  assert.equal(evalRes.status, 'ok');
  assert.equal(evalRes.summary.settledCount, 1);
  assert.ok(evalRes.summary.avgLeadTimeMinutes !== null && evalRes.summary.avgLeadTimeMinutes > 100);
  assert.ok(evalRes.summary.brierScore !== null && evalRes.summary.logLoss !== null && evalRes.summary.ece !== null);
  assert.equal(evalRes.summary.accuracyPct, 100);
  assert.equal(evalRes.summary.roiStatus, 'insufficient_data');
  assert.equal(evalRes.byMarket.length, 1);
  assert.equal(evalRes.byLeague[0].key, 'EvalPremier');
  console.log('   PASS: Independent Prediction Evaluation Engine verified.');

  console.log('4) Testing Probability Calibration (Platt, Isotonic PAVA monotonicity, Beta, 3-way split, insufficient_data guard)...');
  const smallCal = evaluateAndCompareCalibrators({
    sportId: 'football',
    calibrationTrainSlice: [{ prob: 0.7, outcome: 1 }],
    validationSlice: [{ prob: 0.6, outcome: 1 }],
    holdoutSlice: [{ prob: 0.5, outcome: 0 }],
    persistBest: true,
  });
  assert.equal(smallCal.status, 'insufficient_data');
  assert.equal(smallCal.autoActivated, false);
  assert.equal(getActiveCalibrator('football', '1X2'), null);

  // Build synthetic miscalibrated dataset (systematically overconfident probabilities)
  const makeOverconfident = (count: number, offset: number) =>
    Array.from({ length: count }, (_, i) => {
      const k = i + offset;
      const p = 0.08 + ((k * 37) % 84) / 100;
      const trueP = 0.5 + (p - 0.5) * 0.4; // shrunken toward 0.5 => raw p is overconfident
      const outcome: 0 | 1 = ((k * 53) % 100) / 100 < trueP ? 1 : 0;
      return { prob: p, outcome };
    });
  const calTrainSlice = makeOverconfident(100, 1);
  const calValSlice = makeOverconfident(40, 120);
  const holdSlice = makeOverconfident(40, 220);

  const platt = fitPlattScaler(calTrainSlice);
  const iso = fitIsotonicCalibrator(calTrainSlice);
  const beta = fitBetaCalibrator(calTrainSlice);
  // Verify PAVA monotonicity across knots and grid
  for (let i = 1; i < iso.knots.length; i++) {
    assert.ok(iso.knots[i].y >= iso.knots[i - 1].y - 1e-9, 'Isotonic knots must be monotonically non-decreasing');
  }
  const isoSample = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85, 0.95].map((p) => applyCalibrator(iso, p));
  for (let i = 1; i < isoSample.length; i++) {
    assert.ok(isoSample[i] >= isoSample[i - 1] - 1e-9, 'Applied isotonic predictions must be monotonic');
  }
  assert.ok(Number.isFinite(applyCalibrator(platt, 0.6)));
  assert.ok(Number.isFinite(applyCalibrator(beta, 0.6)));

  const calComp = evaluateAndCompareCalibrators({
    sportId: 'football',
    marketType: '1X2',
    calibrationTrainSlice: calTrainSlice,
    validationSlice: calValSlice,
    holdoutSlice: holdSlice,
    persistBest: true,
  });
  assert.equal(calComp.status, 'ok');
  assert.equal(calComp.leakageGuarantee.holdoutUsedForSelection, false);
  assert.ok(calComp.validationComparison !== null);
  assert.ok(calComp.holdoutReport !== null);
  assert.ok(calComp.comparison !== null);
  assert.ok(calComp.comparison.uncalibrated.logLoss !== null);
  assert.ok(calComp.comparison.platt.logLoss !== null);
  assert.ok(calComp.comparison.isotonic.logLoss !== null);
  assert.ok(calComp.comparison.beta.logLoss !== null);
  console.log('   PASS: Platt, Isotonic (PAVA monotonic), Beta 3-way calibration & insufficient-data guard verified.');

  console.log('5) Testing Source Reliability & Quarantine Scanner...');
  insertMatch.run('bad-m-score', 'football', 'QLeague', '2025', '2025-05-01T18:00:00Z', '2025-05-01', 'BadH', 'BadA', 'badh', 'bada', 'finished', null, null, 'openliga-db');
  insertMatch.run('q-m-rev', 'football', 'QLeague', '2025', '2025-05-02T18:00:00Z', '2025-05-02', 'RevH', 'RevA', 'revh', 'reva', 'finished', 1, 0, 'manual-csv-excel');
  insertMatch.run('q-m-draw', 'football', 'QLeague', '2025', '2025-05-03T18:00:00Z', '2025-05-03', 'DrawH', 'DrawA', 'drawh', 'drawa', 'finished', 1, 1, 'manual-csv-excel');
  insertOdds.run('bad-o-rev', 'q-m-rev', 'crystalbet', 1, '1X2', 'prematch', 2.1, 3.3, 3.4, '2025-05-02T17:00:00Z', 2.0, 3.4, 3.5, 2.0, 3.4, 3.5, '2025-05-02T10:00:00Z', 'crystalbet-connector');
  insertOdds.run('bad-o-draw', 'q-m-draw', 'crystalbet', 1, '1X2', 'prematch', 2.1, 3.3, 3.4, '2025-05-03T10:00:00Z', 2.0, 3.4, 3.5, 2.0, null, 3.5, '2025-05-03T17:00:00Z', 'crystalbet-connector');

  const scan1 = runQuarantineScan();
  assert.ok(scan1.newlyQuarantined >= 3, `Expected >=3 quarantined rows, got ${scan1.newlyQuarantined}`);
  const scan2 = runQuarantineScan();
  assert.equal(scan2.newlyQuarantined, 0, 'Quarantine scan must be idempotent');
  const qItems = listQuarantineItems(20) as Array<{ reason: string }>;
  const reasons = new Set(qItems.map((q) => q.reason));
  assert.ok(reasons.has('finished_match_invalid_or_missing_score'));
  assert.ok(reasons.has('odds_closing_before_opening'));
  assert.ok(reasons.has('odds_incomplete_1x2_missing_draw'));

  const reliability = getSourceReliabilityReport();
  assert.ok(reliability.totalQuarantined >= 3);
  assert.ok(reliability.sources.length >= 1);
  console.log('   PASS: Quarantine scanner catches missing scores, reversed timestamps, missing draw; reliability report verified.');

  console.log('6) Testing Model Drift Detection (PSI + ΔLogLoss)...');
  const baseProbs = Array.from({ length: 40 }, () => 0.45);
  const shiftedProbs = Array.from({ length: 40 }, () => 0.85);
  assert.equal(computePsi([0.5], [0.6]), null);
  const psiHigh = computePsi(baseProbs, shiftedProbs);
  assert.ok(psiHigh !== null && psiHigh >= 0.25);

  const driftSmall = detectAndRecordModelDrift({
    sportId: 'football',
    modelVersionTag: 'v1',
    baselineLogLoss: 0.62,
    recentLogLoss: 0.65,
    baselineBrier: 0.22,
    recentBrier: 0.23,
    baselineProbs: [0.5],
    recentProbs: [0.5],
    persist: false,
  });
  assert.equal(driftSmall.status, 'insufficient_data');

  const driftFlag = detectAndRecordModelDrift({
    sportId: 'football',
    modelVersionTag: 'v1',
    baselineLogLoss: 0.62,
    recentLogLoss: 0.78,
    baselineBrier: 0.22,
    recentBrier: 0.29,
    baselineProbs: baseProbs,
    recentProbs: shiftedProbs,
    persist: true,
  });
  assert.equal(driftFlag.status, 'drift_detected');
  assert.ok(driftFlag.id !== null);
  console.log('   PASS: Drift detection (insufficient_data & drift_detected) verified.');

  console.log('7) Testing Uncertainty & No-Bet Engine (all 5 decisions)...');
  const dInsuff = evaluateRecommendationDecision({
    sampleSize: 10, minTeamMatches: 3, modelAgreementPct: 90, dataQualityScore: 95,
    calibrationEce: 0.02, marketMarginPct: 3, oddsVerified: true, bayesianCredibleWidthPct: 10, expectedValuePct: 5,
  });
  assert.equal(dInsuff.decision, 'INSUFFICIENT DATA');

  const dNoBet = evaluateRecommendationDecision({
    sampleSize: 100, minTeamMatches: 20, modelAgreementPct: 85, dataQualityScore: 90,
    calibrationEce: 0.02, marketMarginPct: 3, oddsVerified: true, bayesianCredibleWidthPct: 12, expectedValuePct: -2,
  });
  assert.equal(dNoBet.decision, 'NO BET');

  const dHigh = evaluateRecommendationDecision({
    sampleSize: 120, minTeamMatches: 20, modelAgreementPct: 88, dataQualityScore: 92,
    calibrationEce: 0.02, marketMarginPct: 3, oddsVerified: true, bayesianCredibleWidthPct: 12, expectedValuePct: 4.5,
  });
  assert.equal(dHigh.decision, 'HIGH CONFIDENCE');

  const dMed = evaluateRecommendationDecision({
    sampleSize: 80, minTeamMatches: 10, modelAgreementPct: 68, dataQualityScore: 70,
    calibrationEce: 0.06, marketMarginPct: 5, oddsVerified: true, bayesianCredibleWidthPct: 20, expectedValuePct: 2.0,
  });
  assert.equal(dMed.decision, 'MEDIUM CONFIDENCE');

  const dLow = evaluateRecommendationDecision({
    sampleSize: 80, minTeamMatches: 10, modelAgreementPct: 54, dataQualityScore: 48,
    calibrationEce: 0.13, marketMarginPct: 11, oddsVerified: false, bayesianCredibleWidthPct: 32, expectedValuePct: 1.0,
  });
  assert.equal(dLow.decision, 'LOW CONFIDENCE');
  console.log('   PASS: All 5 uncertainty decisions verified.');

  console.log('8) Testing Analytical Risk Engine (EV, Kelly, Exposure Cap, Drawdown, Risk of Ruin)...');
  const riskNeg = computeRiskAnalytics({ probability: 0.4, odds: 2.0 });
  assert.ok(riskNeg.expectedValuePct < 0);
  assert.equal(riskNeg.fullKellyFraction, 0);
  assert.equal(riskNeg.riskOfRuinPct, 100);

  const riskPos = computeRiskAnalytics({ probability: 0.6, odds: 2.0, kellyMultiplier: 0.25, maxExposureCapPct: 4 });
  assert.equal(riskPos.expectedValuePct, 20);
  assert.equal(riskPos.fullKellyFraction, 0.2);
  assert.equal(riskPos.fractionalKellyFraction, 0.05);
  assert.equal(riskPos.recommendedExposurePct, 4, 'Recommended exposure must respect maxExposureCapPct');
  assert.ok(riskPos.riskOfRuinPct < 100 && riskPos.riskOfRuinPct >= 0);
  assert.ok(riskPos.returnVariance > 0 && riskPos.returnStdDev > 0);
  console.log('   PASS: Risk analytics (EV, Full/Fractional Kelly, cap, variance, RoR) verified.');

  console.log('9) Testing Hybrid Rate Limiter (honest memory_degraded mode + hashed-IP logging)...');
  const rlStatus = getRateLimiterStatus();
  assert.equal(rlStatus.mode, 'memory_degraded');
  assert.equal(rlStatus.distributed, false);
  const ipHash = hashClientIp('192.0.2.42');
  assert.ok(ipHash.length === 16 && !ipHash.includes('192.0.2'));

  console.log('10) Testing New Hardening API Endpoints & Auth/Rate-Limit Headers...');
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  registerHistoricalApi(app);
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const monRes = await fetch(`${base}/api/historical/monitoring`);
    assert.equal(monRes.status, 200);
    const monJson = await monRes.json();
    assert.equal(monJson.redacted, true);
    assert.equal(monJson.securityEvents, null);
    assert.equal(monJson.rateLimiter.mode, 'memory_degraded');
    assert.ok(monJson.quarantinedRecords >= 3);

    const monAdminRes = await fetch(`${base}/api/historical/monitoring`, { headers: authHeader });
    assert.equal(monAdminRes.status, 200);
    const monAdminJson = await monAdminRes.json();
    assert.equal(monAdminJson.redacted, false);
    assert.ok(monAdminJson.securityEvents !== null);

    const srcRes = await fetch(`${base}/api/historical/sources/reliability`);
    assert.equal(srcRes.status, 200);

    const evalUnauth = await fetch(`${base}/api/historical/predictions/evaluation`);
    assert.equal(evalUnauth.status, 401);
    const evalAuth = await fetch(`${base}/api/historical/predictions/evaluation`, { headers: authHeader });
    assert.equal(evalAuth.status, 200);

    const calActive = await fetch(`${base}/api/historical/calibration/active?sport=football&market=1X2`);
    assert.equal(calActive.status, 200);

    const riskRes = await fetch(`${base}/api/historical/risk/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        probability: 0.62,
        odds: 2.1,
        sampleSize: 100,
        minTeamMatches: 18,
        modelAgreementPct: 84,
        dataQualityScore: 88,
        calibrationEce: 0.03,
        marketMarginPct: 4,
        oddsVerified: true,
        bayesianCredibleWidthPct: 14,
      }),
    });
    assert.equal(riskRes.status, 200);
    assert.equal(riskRes.headers.get('x-ratelimit-mode'), 'memory_degraded');
    const riskJson = await riskRes.json();
    assert.equal(riskJson.decision.decision, 'HIGH CONFIDENCE');

    const badComm = await fetch(`${base}/api/historical/backtest/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sportId: 'football', commissionPct: 50 }),
    });
    assert.equal(badComm.status, 400);

    const driftRes = await fetch(`${base}/api/historical/models/drift`);
    assert.equal(driftRes.status, 200);
    const driftJson = await driftRes.json();
    assert.ok(driftJson.events.length >= 1);

    const qUnauth = await fetch(`${base}/api/historical/quarantine`);
    assert.equal(qUnauth.status, 401);
    const qAuth = await fetch(`${base}/api/historical/quarantine`, { headers: authHeader });
    assert.equal(qAuth.status, 200);
    const qScanUnauth = await fetch(`${base}/api/historical/quarantine/scan`, { method: 'POST' });
    assert.equal(qScanUnauth.status, 401);
    const qScanAuth = await fetch(`${base}/api/historical/quarantine/scan`, { method: 'POST', headers: authHeader });
    assert.equal(qScanAuth.status, 200);

    // Trigger 429 on /api/admin/login and verify hashed-IP logging in api_security_events
    let hit429 = false;
    for (let i = 0; i < 18; i++) {
      const r = await fetch(`${base}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'bad-password-value' }),
      });
      assert.equal(r.headers.get('x-ratelimit-mode'), 'memory_degraded');
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true);
    const secRows = db.prepare('SELECT event_type, ip_hash FROM api_security_events').all() as Array<{ event_type: string; ip_hash: string }>;
    assert.ok(secRows.some((r) => r.event_type === 'auth_failure'), 'Failed login must be logged');
    assert.ok(secRows.some((r) => r.event_type === 'rate_limit'), '429 rate limit event must be logged');
    assert.ok(secRows.every((r) => !r.ip_hash.includes('.') && !r.ip_hash.includes(':')), 'Security logs must store hashed IP only, never raw IP');

    const finalSnap = getMonitoringSnapshot({ includeSensitive: true });
    assert.ok(finalSnap.securityEvents !== null);
    assert.ok(finalSnap.securityEvents.rateLimitEvents >= 1);
    assert.ok(finalSnap.securityEvents.authFailures >= 1);
    console.log('   PASS: All hardening endpoints, auth gates, X-RateLimit-Mode, and hashed-IP security logs verified.');
  } finally {
    server.close();
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('\nALL HARDENING SUITE TESTS PASSED.');
}

main().catch((err) => {
  console.error('HARDENING SUITE FAILED:', err);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
});
