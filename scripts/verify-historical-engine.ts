import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import ExcelJS from 'exceljs';

// Point SQLite to an isolated temp DB BEFORE importing server modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystal-hist-test-'));
const tmpDb = path.join(tmpDir, 'test.sqlite');
process.env.SQLITE_PATH = tmpDb;
process.env.SPORTS_ADMIN_TOKEN = 'test-secret-admin-token-12345';

async function main() {
  const { runMigrations, getAppliedMigrations } = await import('../src/server/migrations.ts');
  const { registerSportsApi } = await import('../src/server/sportsDb.ts');
  const { registerHistoricalApi } = await import('../src/server/historicalApi.ts');
  const { previewHistoricalImport, executeHistoricalImport } = await import('../src/server/importers.ts');
  const { computeTeamRatings, predictHistoricalMatchup, runBacktestEvaluation } = await import('../src/server/analyticsEngine.ts');
  const { PROVIDER_ADAPTERS } = await import('../src/server/providers.ts');

  console.log('1) Testing idempotent SQLite migrations...');
  const m1 = runMigrations();
  const m2 = runMigrations();
  assert.equal(m2.applied.length, 0, 'Second migration pass must be a no-op');
  assert.ok(getAppliedMigrations().length >= 3, 'Expected >= 3 migrations applied');
  console.log(`   PASS: Migrations v${m1.currentVersion} verified.`);

  console.log('2) Testing CSV historical matches import + duplicate detection...');
  const teams = ['Bayern', 'Dortmund', 'Leipzig', 'Leverkusen', 'Frankfurt', 'Stuttgart'];
  const csvRows = ['sport,league,season,kickoff_at,home_team,away_team,status,home_score,away_score,ht_home_score,ht_away_score'];
  let dayOffset = 0;
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < teams.length; i++) {
      for (let j = 0; j < teams.length; j++) {
        if (i === j) continue;
        dayOffset++;
        const dt = new Date(Date.UTC(2025, 0, 1 + dayOffset, 17, 30)).toISOString();
        const hs = (i + round) % 4;
        const as = (j + round + 1) % 3;
        csvRows.push(`football,Test Bundesliga,2025,${dt},${teams[i]},${teams[j]},finished,${hs},${as},${Math.min(hs, 1)},${Math.min(as, 1)}`);
      }
    }
  }
  const matchCsv = csvRows.join('\n');

  const preview = await previewHistoricalImport({ targetType: 'historical_matches', csv: matchCsv });
  assert.equal(preview.totalRows, 90);
  assert.equal(preview.estimatedValid, 90);
  assert.equal(preview.estimatedDuplicates, 0);

  const imp1 = await executeHistoricalImport({
    targetType: 'historical_matches',
    filename: 'matches_90.csv',
    csv: matchCsv,
  });
  assert.equal(imp1.rowsImported, 90);
  assert.equal(imp1.rowsSkipped, 0);

  // Re-import exact same file: all 90 must be detected as duplicates/unchanged and skipped
  const imp2 = await executeHistoricalImport({
    targetType: 'historical_matches',
    filename: 'matches_90_dup.csv',
    csv: matchCsv,
  });
  assert.equal(imp2.rowsImported, 0);
  assert.equal(imp2.rowsSkipped, 90);
  console.log('   PASS: 90 matches imported; duplicate re-import 100% skipped.');

  console.log('3) Testing Excel (.xlsx) Crystalbet odds import + Prematch/LIVE separation...');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('CrystalbetOdds');
  ws.addRow([
    'sport', 'home_team', 'away_team', 'kickoff_at',
    'odds_phase', 'snapshot_type', 'market_type',
    'home_odds', 'draw_odds', 'away_odds', 'captured_at',
  ]);
  for (let idx = 1; idx <= 35; idx++) {
    const parts = csvRows[idx + 50].split(',');
    const kickoff = parts[3];
    const home = parts[4];
    const away = parts[5];
    ws.addRow(['football', home, away, kickoff, 'prematch', 'opening', '1X2', 2.40, 3.40, 2.95, kickoff]);
    const closeTime = new Date(Date.parse(kickoff) + 3600_000).toISOString();
    ws.addRow(['football', home, away, kickoff, 'prematch', 'closing', '1X2', 2.25, 3.45, 3.15, closeTime]);
  }
  const xlsxBuf = Buffer.from(await wb.xlsx.writeBuffer());
  const xlsxB64 = xlsxBuf.toString('base64');

  const cbPrev = await previewHistoricalImport({ targetType: 'crystalbet_odds', excelBase64: xlsxB64 });
  assert.equal(cbPrev.format, 'excel');
  assert.equal(cbPrev.totalRows, 70);

  const cbExec = await executeHistoricalImport({
    targetType: 'crystalbet_odds',
    filename: 'crystalbet_lines.xlsx',
    excelBase64: xlsxB64,
  });
  assert.equal(cbExec.rowsImported, 70);
  console.log('   PASS: Excel (.xlsx) Crystalbet opening + closing snapshots imported cleanly.');

  console.log('4) Testing Elo ratings, Poisson predictor & Backtesting guardrails...');
  const ratings = computeTeamRatings('football');
  assert.equal(ratings.sampleSize, 90);
  assert.equal(ratings.teams.length, 6);

  const pred = predictHistoricalMatchup({
    sportId: 'football',
    homeTeam: 'Bayern',
    awayTeam: 'Dortmund',
    model: 'ensemble',
  });
  const probSum = pred.probabilities.home + pred.probabilities.draw + pred.probabilities.away;
  assert.ok(Math.abs(probSum - 100) < 0.2, `Probabilities should sum to 100%, got ${probSum}`);

  assert.equal(pred.modelBreakdown.length, 5, 'Expected all 5 mathematical models in breakdown');
  assert.ok(pred.topFactors.length >= 2, 'Expected quantified influencing factors');
  assert.ok(pred.uncertaintyReasons.length >= 1, 'Expected uncertainty reasons');
  assert.ok(pred.modelAgreementPct >= 20 && pred.modelAgreementPct <= 100);

  // Benchmark scope has 0 odds -> ROI MUST be strictly omitted!
  const btNoOdds = runBacktestEvaluation({
    sportId: 'football',
    modelName: 'ensemble',
    splitPolicy: 'walk_forward',
    bookmakerScope: 'benchmark',
    minEdgePct: 2,
    saveEvaluation: false,
  });
  assert.equal(btNoOdds.roiAvailable, false, 'ROI must be unavailable when benchmark odds are absent');
  assert.equal(btNoOdds.roiPct, null);
  assert.ok(btNoOdds.brierScore !== null && btNoOdds.logLoss !== null);

  // Crystalbet scope has 35 odds-matched fixtures -> ROI, learned weights, and breakdowns should compute and persist cleanly!
  const btCrystal = runBacktestEvaluation({
    sportId: 'football',
    modelName: 'ensemble',
    splitPolicy: 'walk_forward',
    bookmakerScope: 'crystalbet',
    minEdgePct: 0,
    saveEvaluation: true,
    optimizeWeights: true,
  });
  assert.ok(btCrystal.evaluationId, 'Saved evaluation must return an evaluationId');
  assert.ok(btCrystal.learnedWeights && !btCrystal.learnedWeights.isDefaultFallback, 'Expected learned ensemble weights');
  assert.ok(btCrystal.leagueBreakdown.length >= 1 && btCrystal.periodBreakdown.length >= 1);
  assert.equal(btCrystal.roiAvailable, true);
  assert.ok(btCrystal.roiEligibleSample >= 10);
  assert.ok(btCrystal.roiPct !== null && btCrystal.maxDrawdownUnits !== null);
  console.log(
    `   PASS: 5-model Backtesting verified (n=${btCrystal.sampleSize}, Brier=${btCrystal.brierScore}, LogLoss=${btCrystal.logLoss}, Acc=${btCrystal.accuracy}%, Crystalbet ROI sample=${btCrystal.roiEligibleSample}).`
  );

  console.log('5) Testing Express API endpoints & Admin Auth enforcement...');
  const app = express();
  app.use(express.json({ limit: '8mb' }));
  registerSportsApi(app);
  registerHistoricalApi(app);

  const server = app.listen(0);
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const base = `http://127.0.0.1:${port}`;

  try {
    const ov = await (await fetch(`${base}/api/historical/overview`)).json();
    assert.equal(ov.counts.historicalMatches, 90);
    assert.equal(ov.counts.crystalbetOddsRows, 35);
    assert.equal(ov.counts.otherBookmakerOddsRows, 0);

    // Unauthorized write must fail with 401
    const unauth = await fetch(`${base}/api/historical/matches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ homeTeam: 'A', awayTeam: 'B', kickoffAt: '2026-01-01T12:00:00Z' }),
    });
    assert.equal(unauth.status, 401, 'Unauthenticated mutation must be rejected with 401');

    // Authorized Crystalbet connector must report compliant unavailability when CRYSTALBET_FEED_URL is unset
    const cbSync = await fetch(`${base}/api/historical/providers/crystalbet-connector/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}`,
      },
      body: '{}',
    });
    assert.equal(cbSync.status, 400);
    const cbJson = await cbSync.json();
    assert.ok(cbJson.message.includes('not publicly available'), 'Crystalbet limitation must be explicitly disclosed');

    // Verify new deep odds movement & multi-model comparison endpoints
    const deep = await (await fetch(`${base}/api/historical/odds/deep-analysis?scope=crystalbet`)).json();
    assert.equal(deep.summary.crystalbetMarkets, 35);
    assert.ok(deep.driftBuckets.length >= 1, 'Expected drift buckets from opening->closing Crystalbet lines');
    assert.ok(deep.summary.marketBrier !== null, 'Expected fair market Brier score');

    const wt = await (await fetch(`${base}/api/historical/models/weights?sport=football`)).json();
    assert.equal(wt.isDefaultFallback, false, 'Persisted learned weights must be retrieved from SQLite');

    const cmpRes = await fetch(`${base}/api/historical/models/compare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sportId: 'football', bookmakerScope: 'crystalbet' }),
    });
    const cmp = await cmpRes.json();
    assert.equal(cmp.rows.length, 8, 'Expected 5 sub-models + equal ensemble + learned ensemble + market benchmark');

    // Check OpenLigaDB adapter health (non-fatal if offline sandbox)
    const olHealth = await PROVIDER_ADAPTERS['openliga-db'].checkHealth();
    console.log(`   INFO: OpenLigaDB connectivity check -> ${olHealth.healthStatus} (${olHealth.message})`);
    console.log('   PASS: All API endpoints, v3 metadata, 5-model holdout comparison, and deep Crystalbet analytics verified.');

    console.log('6) Testing v4 Data Quality Engine, Odds Audit, Sport/Market Models, Rolling CV, Versioning & Immutability...');
    const dq = await (await fetch(`${base}/api/historical/data-quality`)).json();
    assert.ok(dq.overallScore > 0 && dq.overallScore <= 100, 'Expected valid data quality score');
    assert.equal(dq.completeness.totalMatches, 90);
    assert.equal(dq.duplicates.exactMatchDuplicates, 0);
    assert.ok(dq.oddsAuditEntries > 0, 'Expected opening->closing odds updates logged in odds_audit_log');

    const dqSave = await fetch(`${base}/api/historical/data-quality/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}` },
    });
    assert.equal(dqSave.status, 200);
    const dqSaved = await dqSave.json();
    assert.ok(dqSaved.id, 'Saved audit report must return an id');

    const clv = await (await fetch(`${base}/api/historical/odds/clv?sport=football`)).json();
    assert.equal(clv.crystalbetCount, 35, 'Expected 35 Crystalbet open/close pairs for true CLV');
    assert.ok(clv.crystalbetAvgClvPct !== null, 'Expected numeric true CLV%');

    const audit = await (await fetch(`${base}/api/historical/odds/audit`)).json();
    assert.ok(audit.rows.length > 0, 'Expected odds audit log entries');

    // Market-level backtest for Football (1X2, OU, BTTS, AH, CS)
    const mkts = await (await fetch(`${base}/api/historical/models/markets?sport=football`)).json();
    assert.equal(mkts.markets.length, 5, 'Expected 5 evaluated markets for football');
    assert.ok(mkts.markets.some((m: { market: string }) => m.market === 'OU'));
    assert.ok(mkts.markets.some((m: { market: string }) => m.market === 'BTTS'));
    assert.ok(mkts.markets.some((m: { market: string }) => m.market === 'AH'));
    assert.ok(mkts.markets.some((m: { market: string }) => m.market === 'CS'));

    // Rolling Time-Series CV & Pruning (verify disjoint chronological separation)
    const rolling = await (await fetch(`${base}/api/historical/backtest/rolling?sport=football&folds=4`)).json();
    assert.ok(rolling.folds.length >= 2, 'Expected expanding time-series CV folds');
    for (const f of rolling.folds) {
      assert.ok(Date.parse(f.trainTo) <= Date.parse(f.valFrom), 'CV train must end before val starts');
      assert.ok(Date.parse(f.valTo) <= Date.parse(f.testFrom), 'CV val must end before test starts');
      assert.ok(f.sampleSize > 0 && Number.isFinite(f.ensembleLogLoss) && Number.isFinite(f.ensembleBrier));
    }
    assert.ok(rolling.prunedEnsemble.activeModels.length >= 1, 'Expected >=1 active model in pruned ensemble');

    // Controlled Retrain -> v1 promoted (only after beating uniform baseline on val), second identical run -> rejected
    const rt1Res = await fetch(`${base}/api/historical/models/retrain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}` },
      body: JSON.stringify({ sportId: 'football' }),
    });
    const rt1 = await rt1Res.json();
    assert.equal(rt1Res.status, 200);
    assert.equal(rt1.version.validationSize >= 12, true);
    assert.equal(rt1.version.holdoutSize >= 12, true);
    assert.equal(rt1.version.trainSize >= 30, true);
    assert.equal(rt1.promoted, true, `Initial candidate should be promoted when beating uniform baseline (reason: ${rt1.version.promotionReason})`);

    const rt2Res = await fetch(`${base}/api/historical/models/retrain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}` },
      body: JSON.stringify({ sportId: 'football' }),
    });
    const rt2 = await rt2Res.json();
    assert.equal(rt2.promoted, false, 'Identical candidate must NOT overwrite active version');

    // Manual rollback verifies rollback mechanism cleanly
    const rbRes = await fetch(`${base}/api/historical/models/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}` },
      body: JSON.stringify({ versionId: rt1.version.id }),
    });
    assert.equal(rbRes.status, 200);

    // Past finished match must NOT be associated with a new forecast
    const trPastRes = await fetch(`${base}/api/historical/predictions/track`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}` },
      body: JSON.stringify({ sportId: 'football', homeTeam: 'Bayern', awayTeam: 'Dortmund' }),
    });
    assert.equal(trPastRes.status, 201);
    const trPastJson = await trPastRes.json();
    assert.equal(trPastJson.tracked.match_id, null, 'Finished match must NEVER bind to a new forecast');

    // Insert a future prematch fixture, track it, verify settlement waits until finished, then settle cleanly
    const { db: testDb } = await import('../src/server/db.ts');
    const futureKo = new Date(Date.now() + 2 * 3600_000).toISOString();
    const futureMatchId = 'future-bayern-dortmund-verify';
    testDb
      .prepare(
        `INSERT INTO historical_matches(
           id, sport_id, league_name, season, kickoff_at, match_date, home_team, away_team,
           home_team_norm, away_team_norm, status, source_type
         ) VALUES (?, 'football', 'Test Bundesliga', '2026', ?, ?, 'Bayern', 'Dortmund', 'bayern', 'dortmund', 'prematch', 'manual')`
      )
      .run(futureMatchId, futureKo, futureKo.slice(0, 10));

    const trRes = await fetch(`${base}/api/historical/predictions/track`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}` },
      body: JSON.stringify({ sportId: 'football', homeTeam: 'Bayern', awayTeam: 'Dortmund' }),
    });
    assert.equal(trRes.status, 201);
    const trJson = await trRes.json();
    const trackedId = trJson.tracked.id;
    assert.equal(trJson.tracked.match_id, futureMatchId, 'Future prematch fixture must bind cleanly');

    // Trigger must block mutating original probabilities or match_id
    assert.throws(
      () => {
        testDb.prepare("UPDATE prediction_tracking SET probabilities_json = '{\"home\":99,\"draw\":0,\"away\":1}' WHERE id = ?").run(trackedId);
      },
      /immutable/i,
      'SQLite trigger must reject mutating original prediction probabilities'
    );
    assert.throws(
      () => {
        testDb.prepare("UPDATE prediction_tracking SET match_id = 'tampered' WHERE id = ?").run(trackedId);
      },
      /immutable/i,
      'SQLite trigger must reject mutating match_id'
    );

    // Before match finishes, settle must settle 0 rows
    const settleBefore = await (
      await fetch(`${base}/api/historical/predictions/settle`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}` },
      })
    ).json();
    assert.equal(settleBefore.settled, 0, 'Prematch fixture must not settle before finishing');

    // Transition future fixture to finished -> settle must now settle 1 row
    testDb
      .prepare("UPDATE historical_matches SET status = 'finished', home_score = 2, away_score = 1 WHERE id = ?")
      .run(futureMatchId);

    const settleRes = await fetch(`${base}/api/historical/predictions/settle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}` },
    });
    const settleJson = await settleRes.json();
    assert.equal(settleJson.settled, 1, 'Expected finished future tracked match to settle cleanly');

    // Second settle must be idempotent (0), and trigger must block overwriting settled outcome
    const settleAgain = await (
      await fetch(`${base}/api/historical/predictions/settle`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.SPORTS_ADMIN_TOKEN}` },
      })
    ).json();
    assert.equal(settleAgain.settled, 0, 'Already settled row must not re-settle');
    assert.throws(
      () => {
        testDb.prepare("UPDATE prediction_tracking SET actual_outcome = 'away' WHERE id = ?").run(trackedId);
      },
      /immutable/i,
      'SQLite trigger must reject overwriting settled outcome'
    );

    // Verify confidenceAssessment & Asian Handicap & Correct Score on prediction endpoint
    const predV4 = await (
      await fetch(`${base}/api/historical/models/predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sportId: 'football', homeTeam: 'Bayern', awayTeam: 'Dortmund', model: 'ensemble' }),
      })
    ).json();
    assert.ok(predV4.confidenceAssessment && ['Low', 'Medium', 'High'].includes(predV4.confidenceAssessment.level));
    assert.ok(predV4.asianHandicap && typeof predV4.asianHandicap.homeCoverPct === 'number');
    assert.ok(Array.isArray(predV4.correctScoreTop) && predV4.correctScoreTop.length >= 3);

    console.log(
      `   PASS: v${m1.currentVersion} verified (DQ=${dq.overallScore}/100, True CLV=${clv.crystalbetAvgClvPct}%, Markets=${mkts.markets.length}, Folds=${rolling.folds.length}, ActiveModels=[${rolling.prunedEnsemble.activeModels.join(',')}], Trigger=LOCKED, Settled=${settleJson.settled}).`
    );
  } finally {
    server.close();
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('\nALL HISTORICAL ENGINE VERIFICATION CHECKS PASSED.');
}

main().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(1);
});
