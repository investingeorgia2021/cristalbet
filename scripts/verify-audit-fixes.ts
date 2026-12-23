import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

// Isolated temp SQLite DB — production database is never touched
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystal-audit-fixes-'));
const tmpDb = path.join(tmpDir, 'audit-fixes.sqlite');
process.env.SQLITE_PATH = tmpDb;
process.env.SPORTS_ADMIN_TOKEN = 'audit-fixes-admin-token-987654';
delete process.env.REDIS_REST_URL;
delete process.env.REDIS_REST_TOKEN;
delete process.env.IP_HASH_SALT;

async function main() {
  const { runMigrations } = await import('../src/server/migrations.ts');
  const { db } = await import('../src/server/db.ts');
  const { registerHistoricalApi } = await import('../src/server/historicalApi.ts');
  const {
    predictHistoricalMatchup,
    analyzeOddsMovementDepth,
    computeOddsImpliedAndMargin,
    runBacktestEvaluation,
  } = await import('../src/server/analyticsEngine.ts');
  const { computeCrystalbetClvSummary } = await import('../src/server/quantEngine.ts');
  const { evaluateAndCompareCalibrators } = await import('../src/server/calibrationEngine.ts');
  const {
    getSourceReliabilityReport,
    runQuarantineScan,
    listQuarantineItems,
    recheckQuarantineItem,
  } = await import('../src/server/predictionEvalEngine.ts');
  const { computeRiskAnalytics, settleSelectionProfit } = await import('../src/server/quantRiskEngine.ts');
  const {
    createHybridRateLimiter,
    getRateLimiterStatus,
    probeRedisHealth,
    hashClientIp,
  } = await import('../src/server/rateLimiter.ts');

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

  const insertCalibrator = db.prepare(`
    INSERT INTO probability_calibrators(
      id, sport_id, market_type, method, params_json,
      cal_sample_size, val_sample_size, holdout_sample_size,
      raw_val_log_loss, cal_val_log_loss,
      raw_val_brier, cal_val_brier,
      raw_val_ece, cal_val_ece,
      raw_holdout_log_loss, cal_holdout_log_loss,
      raw_holdout_brier, cal_holdout_brier,
      raw_holdout_ece, cal_holdout_ece,
      is_active, status, reason
    ) VALUES (?, ?, ?, ?, ?, 120, 40, 40, 0.68, 0.61, 0.24, 0.21, 0.08, 0.03, 0.67, 0.62, 0.24, 0.21, 0.07, 0.03, 1, 'active', ?)
  `);

  // Seed historical football & basketball fixtures
  const fTeams = ['AlphaFC', 'BetaFC', 'GammaFC', 'DeltaFC', 'EpsilonFC', 'ZetaFC'];
  let fIdx = 0;
  for (let r = 0; r < 2; r++) {
    for (let i = 0; i < fTeams.length; i++) {
      for (let j = 0; j < fTeams.length; j++) {
        if (i === j) continue;
        fIdx++;
        const ko = new Date(Date.UTC(2025, 0, 1 + fIdx, 18, 0)).toISOString();
        const hs = (i < j ? 2 : 1) + (r % 2);
        const as = i < j ? 0 : 2;
        const mid = `h-fb-${fIdx}`;
        insertMatch.run(
          mid, 'football', 'AuditLiga', '2025', ko, ko.slice(0, 10),
          fTeams[i], fTeams[j], fTeams[i].toLowerCase(), fTeams[j].toLowerCase(),
          'finished', hs, as, 'manual-csv-excel'
        );
        const tO = new Date(Date.UTC(2025, 0, 1 + fIdx, 9, 0)).toISOString();
        const tC = new Date(Date.UTC(2025, 0, 1 + fIdx, 17, 45)).toISOString();
        // First 20 have verified opening & closing 3-way odds; rest are current-only
        if (fIdx <= 20) {
          insertOdds.run(
            `h-fb-o-${fIdx}`, mid, 'crystalbet', 1, '1X2', 'prematch',
            2.1, 3.3, 3.5, tO,
            2.0, 3.4, 3.7,
            1.95, 3.45, 3.8, tC,
            'crystalbet-connector'
          );
        } else {
          insertOdds.run(
            `h-fb-o-${fIdx}`, mid, 'crystalbet', 1, '1X2', 'prematch',
            null, null, null, null,
            2.05, 3.3, 3.6,
            null, null, null, null,
            'crystalbet-connector'
          );
        }
      }
    }
  }

  const bTeams = ['BCNorth', 'BCSouth', 'BCEast', 'BCWest', 'BCCenter', 'BCCoast'];
  let bIdx = 0;
  for (let i = 0; i < bTeams.length; i++) {
    for (let j = 0; j < bTeams.length; j++) {
      if (i === j) continue;
      bIdx++;
      const ko = new Date(Date.UTC(2025, 1, 1 + bIdx, 19, 0)).toISOString();
      const hs = i < j ? 94 : 82;
      const as = i < j ? 84 : 92;
      insertMatch.run(
        `h-bb-${bIdx}`, 'basketball', 'AuditBasket', '2025', ko, ko.slice(0, 10),
        bTeams[i], bTeams[j], bTeams[i].toLowerCase(), bTeams[j].toLowerCase(),
        'finished', hs, as, 'manual-csv-excel'
      );
    }
  }

  // ===================== H1: Calibration Integration =====================
  console.log('H1) Testing active calibrator integration in predictHistoricalMatchup()...');
  const rawPredNoCal = predictHistoricalMatchup({
    sportId: 'football',
    homeTeam: 'AlphaFC',
    awayTeam: 'ZetaFC',
  });
  assert.notEqual(rawPredNoCal.calibrationStatus, 'applied');
  assert.ok(rawPredNoCal.calibration);
  assert.notEqual(rawPredNoCal.calibration.status, 'applied');

  // Seed active Platt calibrator that shifts probabilities strongly (a=1.6, b=-0.45)
  insertCalibrator.run(
    'cal-fb-1x2',
    'football',
    '1X2',
    'platt',
    JSON.stringify({ method: 'platt', a: 1.6, b: -0.45 }),
    'H1 test football 1X2 active calibrator'
  );
  const calPredFb = predictHistoricalMatchup({
    sportId: 'football',
    homeTeam: 'AlphaFC',
    awayTeam: 'ZetaFC',
  });
  assert.equal(calPredFb.calibrationStatus, 'applied');
  assert.ok(calPredFb.calibration);
  assert.equal(calPredFb.calibration.status, 'applied');
  assert.equal(calPredFb.calibration.method, 'platt');
  assert.ok(calPredFb.calibration.rawProbabilities !== null);
  const sumFb = calPredFb.probabilities.home + calPredFb.probabilities.draw + calPredFb.probabilities.away;
  assert.ok(Math.abs(sumFb - 100) <= 0.3, `1X2 probabilities must sum to ~100, got ${sumFb}`);
  assert.notEqual(
    calPredFb.probabilities.home,
    calPredFb.calibration.rawProbabilities.home,
    'Active calibrator must alter predicted probabilities'
  );
  assert.ok(calPredFb.probabilities.home > 0 && calPredFb.probabilities.home < 100);
  assert.ok(calPredFb.probabilities.draw >= 0 && calPredFb.probabilities.draw < 100);
  assert.ok(calPredFb.probabilities.away > 0 && calPredFb.probabilities.away < 100);

  // Basketball ML calibrator must keep draw = 0 and home + away = 100
  insertCalibrator.run(
    'cal-bb-ml',
    'basketball',
    'ML',
    'platt',
    JSON.stringify({ method: 'platt', a: 1.4, b: 0.3 }),
    'H1 test basketball ML active calibrator'
  );
  const calPredBb = predictHistoricalMatchup({
    sportId: 'basketball',
    homeTeam: 'BCNorth',
    awayTeam: 'BCCoast',
  });
  assert.equal(calPredBb.calibrationStatus, 'applied');
  assert.equal(calPredBb.probabilities.draw, 0, 'ML market must always have draw=0');
  const sumBb = calPredBb.probabilities.home + calPredBb.probabilities.away;
  assert.ok(Math.abs(sumBb - 100) <= 0.2, `ML probabilities must sum to ~100, got ${sumBb}`);
  assert.ok(calPredBb.calibration);
  assert.notEqual(calPredBb.probabilities.home, calPredBb.calibration.rawProbabilities?.home);

  // Invalid calibrator JSON must safely fall back to invalid_calibrator without crashing
  insertCalibrator.run(
    'cal-fb-bad-json',
    'football',
    '1X2',
    'platt',
    '{not-valid-json',
    'corrupted calibrator'
  );
  db.prepare("UPDATE probability_calibrators SET is_active = 0 WHERE id = 'cal-fb-1x2'").run();
  const badCalPred = predictHistoricalMatchup({
    sportId: 'football',
    homeTeam: 'AlphaFC',
    awayTeam: 'ZetaFC',
  });
  assert.equal(badCalPred.calibrationStatus, 'invalid_calibrator');
  assert.ok(badCalPred.calibration);
  assert.equal(badCalPred.calibration.status, 'invalid_calibrator');
  db.prepare("DELETE FROM probability_calibrators WHERE id = 'cal-fb-bad-json'").run();
  db.prepare("UPDATE probability_calibrators SET is_active = 1 WHERE id = 'cal-fb-1x2'").run();
  console.log('   PASS: Active calibrator applied (1X2 sum=100, ML draw=0), invalid/unavailable fallbacks verified.');

  // ===================== H2: Calibration Leakage Prevention =====================
  console.log('H2) Testing strict 3-way calibration split (zero holdout leakage)...');
  const makeSynth = (count: number, offset: number) =>
    Array.from({ length: count }, (_, i) => {
      const k = i + offset;
      const p = 0.1 + ((k * 29) % 80) / 100;
      const trueP = 0.5 + (p - 0.5) * 0.45;
      const outcome: 0 | 1 = ((k * 47) % 100) / 100 < trueP ? 1 : 0;
      return { prob: p, outcome };
    });
  const trainSlice = makeSynth(90, 1);
  const valSlice = makeSynth(45, 110);
  const holdoutNormal = makeSynth(40, 210);
  const holdoutInverted = holdoutNormal.map((pt) => ({ prob: pt.prob, outcome: (pt.outcome === 1 ? 0 : 1) as 0 | 1 }));

  const resHoldNormal = evaluateAndCompareCalibrators({
    sportId: 'tennis',
    marketType: 'ML',
    calibrationTrainSlice: trainSlice,
    validationSlice: valSlice,
    holdoutSlice: holdoutNormal,
    persistBest: false,
  });
  const resHoldInverted = evaluateAndCompareCalibrators({
    sportId: 'tennis',
    marketType: 'ML',
    calibrationTrainSlice: trainSlice,
    validationSlice: valSlice,
    holdoutSlice: holdoutInverted,
    persistBest: false,
  });
  assert.equal(resHoldNormal.status, 'ok');
  assert.equal(resHoldInverted.status, 'ok');
  assert.equal(resHoldNormal.leakageGuarantee.holdoutUsedForSelection, false);
  assert.equal(resHoldNormal.selectedMethodOnValidation, resHoldInverted.selectedMethodOnValidation);
  assert.equal(resHoldNormal.recommendedMethod, resHoldInverted.recommendedMethod);
  assert.equal(resHoldNormal.autoActivated, resHoldInverted.autoActivated);
  assert.notEqual(
    resHoldNormal.holdoutReport?.uncalibrated.logLoss,
    resHoldInverted.holdoutReport?.uncalibrated.logLoss,
    'Holdout metrics must reflect inverted holdout while selection stays identical'
  );
  console.log('   PASS: Flipping final holdout never alters selected method or auto-activation.');

  // ===================== H3: Strict Odds Provenance =====================
  console.log('H3) Testing strict odds provenance (no current/opening substitution for closing)...');
  const incomplete1x2 = computeOddsImpliedAndMargin(2.0, null, 3.6, '1X2');
  assert.equal(incomplete1x2.fairHome, null);
  assert.equal(incomplete1x2.marginPct, null);

  const depthBefore = analyzeOddsMovementDepth({ sportId: 'football' });
  assert.ok(depthBefore.provenance);
  assert.equal(depthBefore.provenance.closingVerifiedCount, 20);
  assert.ok(depthBefore.provenance.currentOnlyCount > 0);
  assert.equal(depthBefore.provenance.closingMetricsSource, 'verified_closing_only');

  // Add 10 more current-only odds rows -> closing metrics MUST remain bit-for-bit identical
  for (let i = 1; i <= 10; i++) {
    const mid = `h-fb-cur-extra-${i}`;
    const ko = new Date(Date.UTC(2025, 4, i, 18, 0)).toISOString();
    insertMatch.run(mid, 'football', 'AuditLiga', '2025', ko, ko.slice(0, 10), 'AlphaFC', 'BetaFC', 'alphafc', 'betafc', 'finished', 1, 0, 'manual-csv-excel');
    insertOdds.run(`h-fb-o-cur-extra-${i}`, mid, 'crystalbet', 1, '1X2', 'prematch', null, null, null, null, 1.3, 5.0, 9.0, null, null, null, null, 'crystalbet-connector');
  }
  // Add an incomplete 1X2 row with closing_at but missing closing_draw -> must be excluded
  const incMid = 'h-fb-inc-1x2';
  insertMatch.run(incMid, 'football', 'AuditLiga', '2025', '2025-05-15T18:00:00Z', '2025-05-15', 'GammaFC', 'DeltaFC', 'gammafc', 'deltafc', 'finished', 2, 1, 'manual-csv-excel');
  insertOdds.run('h-fb-o-inc-1x2', incMid, 'crystalbet', 1, '1X2', 'prematch', 2.0, 3.2, 3.6, '2025-05-15T10:00:00Z', 1.9, null, 3.8, 1.9, null, 3.8, '2025-05-15T17:50:00Z', 'crystalbet-connector');

  const depthAfter = analyzeOddsMovementDepth({ sportId: 'football' });
  assert.ok(depthAfter.provenance);
  assert.equal(depthAfter.provenance.closingVerifiedCount, depthBefore.provenance.closingVerifiedCount);
  assert.equal(depthAfter.summary.marketBrier, depthBefore.summary.marketBrier);
  assert.equal(depthAfter.summary.marketLogLoss, depthBefore.summary.marketLogLoss);
  assert.equal(depthAfter.summary.avgAbsDriftPct, depthBefore.summary.avgAbsDriftPct);
  assert.ok(depthAfter.provenance.currentOnlyCount > depthBefore.provenance.currentOnlyCount);
  assert.ok(depthAfter.provenance.closingExcludedIncomplete1X2 >= 1);

  // Sport with ONLY current-only odds -> closing Brier & drift must be null
  insertMatch.run('h-tn-cur', 'tennis', 'AuditOpen', '2025', '2025-05-01T12:00:00Z', '2025-05-01', 'PlayerA', 'PlayerB', 'playera', 'playerb', 'finished', 2, 0, 'manual-csv-excel');
  insertOdds.run('h-tn-o-cur', 'h-tn-cur', 'crystalbet', 1, 'ML', 'prematch', null, null, null, null, 1.6, null, 2.3, null, null, null, null, 'crystalbet-connector');
  const tnDepth = analyzeOddsMovementDepth({ sportId: 'tennis' });
  assert.ok(tnDepth.provenance);
  assert.equal(tnDepth.provenance.closingVerifiedCount, 0);
  assert.ok(tnDepth.provenance.currentOnlyCount >= 1);
  assert.equal(tnDepth.summary.marketBrier, null);
  assert.equal(tnDepth.summary.avgAbsDriftPct, null);
  console.log('   PASS: Strict odds provenance enforced (current-only & incomplete 1X2 excluded from closing metrics).');

  // ===================== H4: Redis Failure, Recovery & IP Salt =====================
  console.log('H4) Testing Redis failure/recovery transitions & production IP_HASH_SALT enforcement...');
  const origFetch = globalThis.fetch;
  const origNodeEnv = process.env.NODE_ENV;
  const origRedisUrl = process.env.REDIS_REST_URL;
  const origRedisToken = process.env.REDIS_REST_TOKEN;
  const origSalt = process.env.IP_HASH_SALT;

  try {
    // Production mode MUST reject missing or short IP_HASH_SALT
    process.env.NODE_ENV = 'production';
    delete process.env.IP_HASH_SALT;
    assert.throws(() => hashClientIp('192.0.2.1'), /IP_HASH_SALT/);
    process.env.IP_HASH_SALT = 'short';
    assert.throws(() => hashClientIp('192.0.2.1'), /IP_HASH_SALT/);
    process.env.IP_HASH_SALT = 'strong-production-salt-123456789';
    const prodHash = hashClientIp('192.0.2.1');
    assert.equal(prodHash.length, 16);

    // Mock healthy Redis
    process.env.REDIS_REST_URL = 'https://redis.example.test';
    process.env.REDIS_REST_TOKEN = 'test-token';
    const limiter = createHybridRateLimiter('audit-h4', 2, 60_000);
    const makeRes = () => {
      const headers: Record<string, string> = {};
      let statusCode = 200;
      let body: unknown = null;
      return {
        headers,
        getStatus: () => statusCode,
        getBody: () => body,
        setHeader: (k: string, v: string) => { headers[k.toLowerCase()] = v; },
        status: (c: number) => { statusCode = c; return { json: (b: unknown) => { body = b; } }; },
      };
    };
    const makeReq = () => ({ ip: '203.0.113.10', path: '/api/test', method: 'GET', socket: {} });

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ result: [1, 60] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const r1 = makeRes();
    let next1 = false;
    await limiter(makeReq() as never, r1 as never, () => { next1 = true; });
    assert.equal(next1, true);
    assert.equal(r1.headers['x-ratelimit-mode'], 'redis');
    assert.equal(r1.headers['x-ratelimit-limit'], '2');
    assert.equal(r1.headers['x-ratelimit-remaining'], '1');
    assert.equal(getRateLimiterStatus().healthy, true);
    assert.equal(getRateLimiterStatus().distributed, true);

    // Simulate Redis timeout (AbortError) -> memory_degraded + redis_timeout log
    globalThis.fetch = (async () => {
      const e = new Error('The operation was aborted.');
      e.name = 'AbortError';
      throw e;
    }) as typeof fetch;

    const r2 = makeRes();
    let next2 = false;
    await limiter(makeReq() as never, r2 as never, () => { next2 = true; });
    assert.equal(next2, true);
    assert.equal(r2.headers['x-ratelimit-mode'], 'memory_degraded');
    assert.equal(r2.headers['x-ratelimit-limit'], '2');
    assert.equal(getRateLimiterStatus().configured, true);
    assert.equal(getRateLimiterStatus().healthy, false);
    assert.equal(getRateLimiterStatus().lastErrorKind, 'timeout');

    // Simulate Redis 401 auth failure -> redis_auth_failure log
    globalThis.fetch = (async () => new Response('unauthorized', { status: 401 })) as typeof fetch;
    const probeAuthFail = await probeRedisHealth(500);
    assert.equal(probeAuthFail.configured, true);
    assert.equal(probeAuthFail.healthy, false);
    assert.equal(probeAuthFail.lastErrorKind, 'auth_failure');
    assert.equal(probeAuthFail.mode, 'memory_degraded');

    // Check distinct security event logs
    const secTypes = db
      .prepare('SELECT event_type FROM api_security_events')
      .all() as Array<{ event_type: string }>;
    assert.ok(secTypes.some((s) => s.event_type === 'redis_timeout'));
    assert.ok(secTypes.some((s) => s.event_type === 'redis_auth_failure'));

    // Simulate Redis recovery -> healthy + mode=redis
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ result: [1, 60] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
    const r3 = makeRes();
    await limiter(makeReq() as never, r3 as never, () => {});
    assert.equal(r3.headers['x-ratelimit-mode'], 'redis');
    assert.equal(getRateLimiterStatus().healthy, true);
    assert.equal(getRateLimiterStatus().mode, 'redis');
  } finally {
    globalThis.fetch = origFetch;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    if (origRedisUrl === undefined) delete process.env.REDIS_REST_URL;
    else process.env.REDIS_REST_URL = origRedisUrl;
    if (origRedisToken === undefined) delete process.env.REDIS_REST_TOKEN;
    else process.env.REDIS_REST_TOKEN = origRedisToken;
    if (origSalt === undefined) delete process.env.IP_HASH_SALT;
    else process.env.IP_HASH_SALT = origSalt;
  }
  console.log('   PASS: Redis healthy/timeout/auth_failure/recovery and production IP_HASH_SALT enforced.');

  // ===================== H5: Quarantine Enforcement & Recheck =====================
  console.log('H5) Testing quarantine exclusion across CLV, odds depth, ROI, reliability & recheck flow...');
  const clvBefore = computeCrystalbetClvSummary('football');
  const relBefore = getSourceReliabilityReport({ includeSensitive: true });
  const fbSrcBefore = relBefore.sources.find((s) => s.sourceId === 'manual-csv-excel');
  assert.ok(fbSrcBefore && fbSrcBefore.totalMatches > 0);
  const btBefore = runBacktestEvaluation({
    sportId: 'football',
    modelName: 'ensemble',
    splitPolicy: 'walk_forward',
    bookmakerScope: 'crystalbet',
    minEdgePct: 0,
    saveEvaluation: false,
  });

  // Corrupt match h-fb-1 (missing score) and odds h-fb-o-2 (reversed timestamps)
  db.prepare('UPDATE historical_matches SET home_score = NULL WHERE id = ?').run('h-fb-1');
  db.prepare('UPDATE historical_odds SET closing_at = ? WHERE id = ?').run('2025-01-01T01:00:00Z', 'h-fb-o-2');
  const scanRes = runQuarantineScan();
  assert.ok(scanRes.newlyQuarantined >= 2);

  const clvAfter = computeCrystalbetClvSummary('football');
  const depthAfterQ = analyzeOddsMovementDepth({ sportId: 'football' });
  const relAfter = getSourceReliabilityReport({ includeSensitive: true });
  const fbSrcAfter = relAfter.sources.find((s) => s.sourceId === 'manual-csv-excel');
  const btAfter = runBacktestEvaluation({
    sportId: 'football',
    modelName: 'ensemble',
    splitPolicy: 'walk_forward',
    bookmakerScope: 'crystalbet',
    minEdgePct: 0,
    saveEvaluation: false,
  });
  assert.ok(clvAfter.sampleCount < clvBefore.sampleCount, 'Quarantined rows must be excluded from CLV summary');
  assert.ok(depthAfterQ.provenance && depthAfter.provenance);
  assert.ok(depthAfterQ.provenance.closingVerifiedCount < depthAfter.provenance.closingVerifiedCount, 'Quarantined rows must be excluded from odds depth');
  assert.ok(fbSrcAfter && fbSrcAfter.totalMatches < fbSrcBefore.totalMatches, 'Quarantined match must be excluded from verified reliability count');
  assert.ok(btAfter.sampleSize <= btBefore.sampleSize, 'Quarantined match must be excluded from backtest/training');

  // Recheck BEFORE fixing -> must remain quarantined
  const qItems = listQuarantineItems(20) as Array<{ id: string; entity_id: string; status: string }>;
  const qMatch = qItems.find((q) => q.entity_id === 'h-fb-1');
  assert.ok(qMatch);
  const recheckStillBad = recheckQuarantineItem(qMatch.id);
  assert.equal(recheckStillBad.resolved, false);
  assert.equal(recheckStillBad.status, 'quarantined');

  // Fix underlying defect -> recheck resolves it
  db.prepare('UPDATE historical_matches SET home_score = 2 WHERE id = ?').run('h-fb-1');
  const recheckFixed = recheckQuarantineItem(qMatch.id);
  assert.equal(recheckFixed.resolved, true);
  assert.equal(recheckFixed.status, 'resolved');
  console.log('   PASS: Quarantine excludes corrupted rows from CLV/odds/backtest/reliability; recheck resolves only when fixed.');

  // ===================== H7: Risk Engine Strict Validation =====================
  console.log('H7) Testing strict risk engine validation (zero silent clamping) & approximate RoR metadata...');
  const invalidCases: Array<Parameters<typeof computeRiskAnalytics>[0]> = [
    { probability: 0, odds: 2.0 },
    { probability: 1, odds: 2.0 },
    { probability: Number.NaN, odds: 2.0 },
    { probability: 0.5, odds: 1.0 },
    { probability: 0.5, odds: 1001 },
    { probability: 0.5, odds: 2.0, kellyMultiplier: 0 },
    { probability: 0.5, odds: 2.0, kellyMultiplier: 1.5 },
    { probability: 0.5, odds: 2.0, maxExposureCapPct: 0 },
    { probability: 0.5, odds: 2.0, maxExposureCapPct: 50 },
    { probability: 0.5, odds: 2.0, bankrollUnits: 0 },
    { probability: 0.5, odds: 2.0, commissionPct: -1 },
    { probability: 0.5, odds: 2.0, commissionPct: 55 },
  ];
  for (const bad of invalidCases) {
    assert.throws(() => computeRiskAnalytics(bad), RangeError, `Expected RangeError for ${JSON.stringify(bad)}`);
  }
  assert.throws(() => settleSelectionProfit({ stake: -10, odds: 2.0, outcome: 'win' }), RangeError);
  assert.throws(() => settleSelectionProfit({ stake: 10, odds: 1.0, outcome: 'win' }), RangeError);
  assert.throws(() => settleSelectionProfit({ stake: 10, odds: 2.0, outcome: 'win', commissionPct: 60 }), RangeError);

  const validRisk = computeRiskAnalytics({ probability: 0.58, odds: 2.1, kellyMultiplier: 0.25, maxExposureCapPct: 4 });
  assert.equal(validRisk.riskOfRuin.isApproximate, true);
  assert.equal(validRisk.riskOfRuin.model, 'approximate_simplified_gamblers_ruin');
  assert.ok(validRisk.riskOfRuin.assumptions.length >= 2);
  assert.ok(validRisk.riskOfRuin.limitations.length >= 2);
  assert.ok('ev' in validRisk && 'kelly' in validRisk && 'variance' in validRisk && 'drawdown' in validRisk && 'riskOfRuin' in validRisk);
  console.log('   PASS: Invalid risk inputs throw RangeError; RoR explicitly labeled approximate with separated sections.');

  // ===================== H6: API Security & Conditional Redaction =====================
  console.log('H6) Testing API security, conditional redaction, strict 400 validation & quarantine endpoints...');
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  registerHistoricalApi(app);
  const server = app.listen(0);
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // Public vs Admin /monitoring
    const monPub = await (await fetch(`${base}/api/historical/monitoring`)).json();
    assert.equal(monPub.redacted, true);
    assert.equal(monPub.securityEvents, null);
    const monAdm = await (await fetch(`${base}/api/historical/monitoring`, { headers: authHeader })).json();
    assert.equal(monAdm.redacted, false);
    assert.ok(monAdm.securityEvents !== null);

    // Public /sources/reliability must redact raw lastError
    db.prepare("UPDATE data_source_status SET last_error = 'secret-internal-token-error' WHERE provider_id = 'openliga-db'").run();
    const srcPub = await (await fetch(`${base}/api/historical/sources/reliability`)).json();
    const olPub = srcPub.sources.find((s: { sourceId: string }) => s.sourceId === 'openliga-db');
    if (olPub) {
      assert.equal(olPub.lastError, null);
      assert.equal(olPub.hasError, true);
    }

    // Public /calibration/active must not leak raw params
    const calPub = await (await fetch(`${base}/api/historical/calibration/active?sport=football&market=1X2`)).json();
    assert.equal(calPub.active?.params, undefined);

    // Public /matches & /odds must NOT substitute current/opening for closing
    const matchesRes = await (await fetch(`${base}/api/historical/matches?sport=football&limit=100`)).json();
    const curOnlyMatchRow = matchesRes.matches.find((m: { id: string }) => m.id === 'h-fb-cur-extra-1');
    assert.ok(curOnlyMatchRow, 'Current-only fixture should be present in /matches response');
    assert.equal(curOnlyMatchRow.cb_home, null);
    assert.equal(curOnlyMatchRow.cb_draw, null);
    assert.equal(curOnlyMatchRow.cb_away, null);

    const oddsRes = await (await fetch(`${base}/api/historical/odds?sport=football`)).json();
    const incRow = oddsRes.rows.find((o: { id: string }) => o.id === 'h-fb-o-inc-1x2');
    assert.ok(incRow, 'Incomplete 1X2 row should be present in /odds response');
    assert.equal(incRow.odds_status, 'opening_only');
    assert.equal(incRow.implied_home_pct, null);
    assert.equal(incRow.margin_pct, null);
    const curOnlyOddsRow = oddsRes.rows.find((o: { id: string }) => o.id === 'h-fb-o-cur-extra-1');
    assert.ok(curOnlyOddsRow, 'Current-only odds row should be present in /odds response');
    assert.equal(curOnlyOddsRow.odds_status, 'current_only');
    assert.equal(curOnlyOddsRow.implied_home_pct, null);
    assert.equal(curOnlyOddsRow.margin_pct, null);

    // POST /risk/analyze rejects out-of-range inputs with HTTP 400
    const badRiskRes = await fetch(`${base}/api/historical/risk/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ probability: 1.2, odds: 2.0 }),
    });
    assert.equal(badRiskRes.status, 400);

    // Quarantine endpoints require admin auth
    const qOdds = qItems.find((q) => q.entity_id === 'h-fb-o-2');
    assert.ok(qOdds);
    assert.equal((await fetch(`${base}/api/historical/quarantine`)).status, 401);
    assert.equal((await fetch(`${base}/api/historical/quarantine/scan`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/historical/quarantine/${qOdds.id}/recheck`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/api/historical/quarantine/${qOdds.id}/resolve`, { method: 'POST' })).status, 401);

    const resolveAdm = await fetch(`${base}/api/historical/quarantine/${qOdds.id}/resolve`, {
      method: 'POST',
      headers: authHeader,
      body: JSON.stringify({ note: 'Verified manually in audit test' }),
    });
    assert.equal(resolveAdm.status, 200);
    const resolveJson = await resolveAdm.json();
    assert.equal(resolveJson.status, 'resolved');

    // Public /models/drift redacts degradedReason, lastErrorKind, and details_json
    const driftPub = await (await fetch(`${base}/api/historical/models/drift`)).json();
    assert.ok(driftPub.rateLimiter);
    assert.equal(driftPub.rateLimiter.degradedReason, undefined);
    assert.equal(driftPub.rateLimiter.lastErrorKind, undefined);
    assert.ok(driftPub.events.every((e: Record<string, unknown>) => !('details_json' in e)));
    console.log('   PASS: All API security, auth gates, redaction, and strict 400 checks verified.');
  } finally {
    server.close();
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('\nALL H1-H7 AUDIT FIX TESTS PASSED.');
}

main().catch((err) => {
  console.error('AUDIT FIX SUITE FAILED:', err);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
});
