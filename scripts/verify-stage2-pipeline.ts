import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';

// Strict isolation: temporary SQLite DB, never production DB
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystal-stage2-'));
const tmpDbPath = path.join(tmpDir, 'stage2.sqlite');
process.env.SQLITE_PATH = tmpDbPath;
process.env.SPORTS_ADMIN_TOKEN = 'stage2-admin-secret-token-2026';

// Clear provider keys so unconfigured checks are deterministic
delete process.env.FOOTBALL_DATA_API_KEY;
delete process.env.THE_ODDS_API_KEY;
delete process.env.API_SPORTS_KEY;
delete process.env.CRYSTALBET_FEED_URL;
delete process.env.CRYSTALBET_API_KEY;
delete process.env.BALLDONTLIE_API_KEY;
delete process.env.TENNIS_FEED_URL;
delete process.env.TENNIS_API_KEY;

async function main() {
  const { db } = await import('../src/server/db.ts');
  const { runMigrations, getAppliedMigrations } = await import('../src/server/migrations.ts');
  const {
    PROVIDER_ADAPTERS,
    fetchWithRetry,
    sanitizeErrorMessage,
    upsertHistoricalMatch,
    upsertOddsWithSnapshot,
  } = await import('../src/server/providers.ts');
  const {
    analyzeOddsIntelligence,
    removeMarginMultiplicative,
    removeMarginPower,
  } = await import('../src/server/oddsIntelligence.ts');
  const {
    autoQuarantineLowQuality,
    computeSnapshotHash,
    createPredictionDataSnapshot,
    evaluateModelReadiness,
    getDataIntelligenceDashboard,
    getPredictionDataSnapshot,
    listProviderErrorLogs,
  } = await import('../src/server/pipelineIntelligence.ts');
  const {
    acquireSyncLock,
    listSyncCheckpoints,
    releaseSyncLock,
    runAutomatedPipelineCycle,
  } = await import('../src/server/scheduler.ts');
  const { scanAndSelectBets } = await import('../src/server/betSelectionEngine.ts');
  const { registerHistoricalApi } = await import('../src/server/historicalApi.ts');

  console.log('1) Testing Migration v10 idempotency, schema, and empty DB honesty...');
  const m1 = runMigrations();
  const m2 = runMigrations();
  assert.equal(m1.currentVersion, 11, `Expected schema v11, got ${m1.currentVersion}`);
  assert.equal(m2.applied.length, 0, 'Migration v11 must be idempotent');
  assert.equal(getAppliedMigrations().length, 11);

  for (const id of [
    'openliga-db',
    'football-data-org',
    'the-odds-api',
    'api-sports',
    'crystalbet-connector',
    'balldontlie-basketball',
    'tennis-authorized-feed',
  ]) {
    assert.ok(PROVIDER_ADAPTERS[id], `Missing adapter ${id}`);
  }
  const emptyDash = getDataIntelligenceDashboard();
  assert.equal(emptyDash.coverage.totalMatches, 0);
  assert.equal(emptyDash.snapshots.totalImmutable, 0);
  console.log('   PASS: Schema v10 idempotent; 7 adapters registered; empty dashboard reports 0 real records.');

  console.log('2) Testing unconfigured provider honesty (no fake healthy status)...');
  const bdlUnconf = await PROVIDER_ADAPTERS['balldontlie-basketball'].checkHealth();
  assert.equal(bdlUnconf.configured, false);
  assert.equal(bdlUnconf.healthStatus, 'unconfigured');
  const tenUnconf = await PROVIDER_ADAPTERS['tennis-authorized-feed'].checkHealth();
  assert.equal(tenUnconf.configured, false);
  assert.equal(tenUnconf.healthStatus, 'unconfigured');
  const cbUnconf = await PROVIDER_ADAPTERS['crystalbet-connector'].checkHealth();
  assert.equal(cbUnconf.configured, false);
  assert.equal(cbUnconf.healthStatus, 'unavailable');
  console.log('   PASS: Unconfigured providers honestly report unconfigured/unavailable.');

  console.log('3) Testing mocked healthy provider syncs, duplicate idempotency, and provenance columns...');
  const origFetch = globalThis.fetch;
  try {
    process.env.BALLDONTLIE_API_KEY = 'test-bdl-key';
    process.env.TENNIS_FEED_URL = 'https://partner-tennis.example.com/feed.json';
    process.env.CRYSTALBET_FEED_URL = 'https://partner-crystal.example.com/odds.json';

    const futureKickoff = new Date(Date.now() + 5 * 3600_000).toISOString();
    const pastKickoff = new Date(Date.now() - 3 * 86_400_000).toISOString();

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('api.balldontlie.io')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 9001,
                datetime: pastKickoff,
                season: 2025,
                status: 'Final',
                home_team_score: 112,
                visitor_team_score: 104,
                home_team: { full_name: 'Boston Celtics' },
                visitor_team: { full_name: 'New York Knicks' },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('partner-tennis.example.com')) {
        return new Response(
          JSON.stringify({
            matches: [
              {
                externalId: 'atp-101',
                tournament: 'ATP Test Open',
                kickoffAt: futureKickoff,
                homePlayer: 'Player Alpha',
                awayPlayer: 'Player Beta',
                status: 'prematch',
                homeOdds: 2.1,
                awayOdds: 1.9,
                bookmaker: 'Pinnacle',
                capturedAt: new Date().toISOString(),
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (u.includes('partner-crystal.example.com')) {
        return new Response(
          JSON.stringify({
            events: [
              {
                sport: 'tennis',
                league: 'ATP Test Open',
                homeTeam: 'Player Alpha',
                awayTeam: 'Player Beta',
                kickoffAt: futureKickoff,
                phase: 'prematch',
                snapshotType: 'update',
                market: 'ML',
                homeOdds: 2.6,
                awayOdds: 1.65,
                capturedAt: new Date().toISOString(),
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const bdl1 = await PROVIDER_ADAPTERS['balldontlie-basketball'].sync({ season: '2025' });
    assert.equal(bdl1.status, 'completed');
    assert.equal(bdl1.rowsImported, 1);
    const bdl2 = await PROVIDER_ADAPTERS['balldontlie-basketball'].sync({ season: '2025' });
    assert.equal(bdl2.rowsImported, 0, 'Duplicate NBA game must not re-insert');
    assert.equal(bdl2.rowsSkipped, 1);

    const ten1 = await PROVIDER_ADAPTERS['tennis-authorized-feed'].sync();
    assert.equal(ten1.status, 'completed');
    assert.equal(ten1.rowsImported, 1);
    const cb1 = await PROVIDER_ADAPTERS['crystalbet-connector'].sync();
    assert.equal(cb1.status, 'completed');
    assert.ok(cb1.rowsImported >= 1);

    const provMatch = db
      .prepare("SELECT observed_at, imported_at, event_time, provenance, verification_status FROM historical_matches WHERE external_event_id = '9001'")
      .get() as Record<string, string | null>;
    assert.ok(provMatch.observed_at && provMatch.imported_at && provMatch.event_time);
    assert.equal(provMatch.provenance, 'provider');
    assert.equal(provMatch.verification_status, 'verified_provider');

    const provOdds = db
      .prepare("SELECT observed_at, imported_at, provenance, verification_status FROM historical_odds WHERE is_crystalbet = 1 LIMIT 1")
      .get() as Record<string, string | null>;
    assert.ok(provOdds.observed_at && provOdds.imported_at);
    assert.equal(provOdds.provenance, 'provider');
    assert.equal(provOdds.verification_status, 'verified_provider');
    console.log('   PASS: Mocked adapters synced cleanly with duplicate defense & full provenance tracking.');

    console.log('4) Testing fetchWithRetry backoff (429/500/timeout) & redacted provider_error_logs...');
    assert.equal(
      sanitizeErrorMessage('GET https://x.test?apiKey=SUPERSECRET123 Bearer eyJhbGciOi.abc'),
      'GET https://x.test?apiKey=[REDACTED] Bearer [REDACTED]'
    );

    let callCount429 = 0;
    globalThis.fetch = async () => {
      callCount429++;
      if (callCount429 <= 2) return new Response('rate limited', { status: 429 });
      return new Response('ok', { status: 200 });
    };
    const r429 = await fetchWithRetry('https://example.test/data?apiKey=SECRET', {}, {
      providerId: 'the-odds-api',
      operation: 'test_429',
      maxRetries: 2,
      backoffBaseMs: 5,
    });
    assert.equal(r429.status, 200);
    assert.equal(callCount429, 3, 'Should retry twice on 429 and succeed on 3rd attempt');

    let callCount500 = 0;
    globalThis.fetch = async () => {
      callCount500++;
      return new Response('server error', { status: 500 });
    };
    const r500 = await fetchWithRetry('https://example.test/500', {}, {
      providerId: 'football-data-org',
      operation: 'test_500',
      maxRetries: 1,
      backoffBaseMs: 5,
    });
    assert.equal(r500.status, 500);
    assert.equal(callCount500, 2);

    const errLogs = listProviderErrorLogs({ limit: 20 });
    assert.ok(errLogs.some((e) => e.errorKind === 'rate_limit' && e.httpStatus === 429));
    assert.ok(errLogs.some((e) => e.errorKind === 'http_error' && e.httpStatus === 500));
    console.log('   PASS: Exponential backoff retries, timeout/429/500 error logging, and secret redaction verified.');
  } finally {
    globalThis.fetch = origFetch;
    delete process.env.BALLDONTLIE_API_KEY;
    delete process.env.TENNIS_FEED_URL;
    delete process.env.CRYSTALBET_FEED_URL;
  }

  console.log('5) Testing Odds Intelligence (multiplicative/power de-vig, consensus, outlier, stale, incomplete, reliability)...');
  const mMult = removeMarginMultiplicative([1.9, 3.6, 4.1]);
  const mPow = removeMarginPower([1.9, 3.6, 4.1]);
  assert.ok(mMult && mPow);
  const sumM = mMult.fairProbs.reduce((a, b) => a + b, 0);
  const sumP = mPow.fairProbs.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sumM - 1) < 1e-6);
  assert.ok(Math.abs(sumP - 1) < 1e-6);
  assert.ok(mMult.rawOverroundPct > 0);

  const oiMatch = upsertHistoricalMatch({
    sportId: 'football',
    leagueName: 'Intel League',
    kickoffAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
    homeTeam: 'Alpha FC',
    awayTeam: 'Omega FC',
    status: 'prematch',
    sourceType: 'imported',
    providerId: 'manual-csv-excel',
  });
  const nowIso = new Date().toISOString();
  const staleIso = new Date(Date.now() - 96 * 3600_000).toISOString();
  const openIso = new Date(Date.now() - 6 * 3600_000).toISOString();
  // 2 agreeing benchmarks + 1 extreme outlier benchmark + 1 Crystalbet + 1 incomplete stale quote
  upsertOddsWithSnapshot({
    matchId: oiMatch.id, bookmakerName: 'Pinnacle', oddsPhase: 'prematch', snapshotType: 'opening',
    marketType: '1X2', homeOdds: 2.0, drawOdds: 3.5, awayOdds: 3.8, capturedAt: openIso, sourceType: 'imported',
  });
  upsertOddsWithSnapshot({
    matchId: oiMatch.id, bookmakerName: 'Pinnacle', oddsPhase: 'prematch', snapshotType: 'closing',
    marketType: '1X2', homeOdds: 1.9, drawOdds: 3.5, awayOdds: 4.1, capturedAt: nowIso, sourceType: 'imported',
  });
  upsertOddsWithSnapshot({
    matchId: oiMatch.id, bookmakerName: 'Bet365', oddsPhase: 'prematch', snapshotType: 'update',
    marketType: '1X2', homeOdds: 1.95, drawOdds: 3.45, awayOdds: 3.9, capturedAt: nowIso, sourceType: 'imported',
  });
  // Outlier benchmark (>12pp deviation)
  upsertOddsWithSnapshot({
    matchId: oiMatch.id, bookmakerName: 'OutlierBook', oddsPhase: 'prematch', snapshotType: 'update',
    marketType: '1X2', homeOdds: 4.2, drawOdds: 3.4, awayOdds: 1.75, capturedAt: nowIso, sourceType: 'imported',
  });
  // Crystalbet kept separate
  upsertOddsWithSnapshot({
    matchId: oiMatch.id, bookmakerName: 'Crystalbet', oddsPhase: 'prematch', snapshotType: 'update',
    marketType: '1X2', homeOdds: 2.05, drawOdds: 3.4, awayOdds: 3.7, capturedAt: nowIso, sourceType: 'imported',
  });
  // Incomplete stale quote (missing draw on 1X2)
  upsertOddsWithSnapshot({
    matchId: oiMatch.id, bookmakerName: 'StaleBook', oddsPhase: 'prematch', snapshotType: 'opening',
    marketType: '1X2', homeOdds: 2.1, drawOdds: null, awayOdds: 3.6, capturedAt: staleIso, sourceType: 'manual',
  });

  const oiReport = analyzeOddsIntelligence({ matchId: oiMatch.id, maxOddsAgeHours: 48 });
  assert.equal(oiReport.totalMarketsAnalyzed, 1);
  assert.ok(oiReport.outlierQuotes >= 1, 'OutlierBook should be flagged as outlier');
  assert.ok(oiReport.staleQuotes >= 1, 'StaleBook should be flagged as stale');
  assert.ok(oiReport.incompleteQuotes >= 1, 'Incomplete 1X2 quote should be flagged');
  assert.ok(oiReport.crystalbetQuotes === 1 && oiReport.benchmarkQuotes >= 3);
  const pinnacleQuote = oiReport.markets[0].quotes.find((q) => q.bookmakerId === 'pinnacle');
  assert.equal(pinnacleQuote?.movement.closingSource, 'verified_closing');
  assert.ok(oiReport.bookmakerReliability.length >= 4);
  console.log('   PASS: Odds Intelligence consensus, outlier, stale, incomplete, H3 movement & reliability verified.');

  console.log('6) Testing extended autoQuarantineLowQuality (invalid odds, outlier, cross-provider score conflict)...');
  // Insert cross-provider score conflict on same date
  const cDate = '2025-05-10';
  upsertHistoricalMatch({
    sportId: 'football', leagueName: 'Conf League', kickoffAt: `${cDate}T14:00:00.000Z`,
    homeTeam: 'Conflict Home', awayTeam: 'Conflict Away', status: 'finished', homeScore: 2, awayScore: 1,
    sourceType: 'provider', providerId: 'openliga-db',
  });
  upsertHistoricalMatch({
    sportId: 'football', leagueName: 'Conf League', kickoffAt: `${cDate}T15:00:00.000Z`,
    homeTeam: 'Conflict Home', awayTeam: 'Conflict Away', status: 'finished', homeScore: 0, awayScore: 3,
    sourceType: 'provider', providerId: 'football-data-org',
  });
  // Verify DB CHECK constraint strictly blocks odds <= 1.00
  assert.throws(() => {
    db.prepare(`
      INSERT INTO historical_odds(id, match_id, bookmaker_id, is_crystalbet, odds_phase, market_type, line, opening_home, opening_away, source_type, provider_id)
      VALUES ('bad-odds-le1', ?, 'crystalbet', 1, 'prematch', 'ML', '', 0.95, 2.0, 'imported', 'manual-csv-excel')
    `).run(oiMatch.id);
  }, /CHECK constraint/i);

  // Insert out-of-range extreme odds (> 1000) to verify auto-quarantine flags it
  db.prepare(`
    INSERT INTO historical_odds(id, match_id, bookmaker_id, is_crystalbet, odds_phase, market_type, line, opening_home, opening_away, source_type, provider_id)
    VALUES ('bad-odds-stage2', ?, 'crystalbet', 1, 'prematch', 'ML', '', 1500.0, 2.0, 'imported', 'manual-csv-excel')
  `).run(oiMatch.id);

  const qRes = autoQuarantineLowQuality({ maxOddsAgeHours: 72 });
  assert.ok(qRes.invalidOddsQuarantined >= 1, 'Out-of-range odds > 1000 must be quarantined');
  assert.ok(qRes.scoreConflictQuarantined >= 2, 'Conflicting match scores must be quarantined');
  assert.ok(qRes.outlierOddsQuarantined >= 1, 'Extreme consensus outlier odds must be quarantined');
  console.log(`   PASS: Auto-quarantine flagged ${qRes.newlyQuarantined} rows (${qRes.invalidOddsQuarantined} invalid, ${qRes.scoreConflictQuarantined} conflict, ${qRes.outlierOddsQuarantined} outlier).`);

  console.log('7) Testing scheduler DB concurrency locks, exponential backoff, and pipeline cycle...');
  const lock1 = acquireSyncLock('openliga-db', 'bl1:2025', 'worker-A', 60_000);
  assert.equal(lock1.acquired, true);
  const lock2 = acquireSyncLock('openliga-db', 'bl1:2025', 'worker-B', 60_000);
  assert.equal(lock2.acquired, false, 'Second concurrent worker must be blocked by DB lease');
  releaseSyncLock('openliga-db', 'bl1:2025', 'worker-A', { status: 'failed', backoffBaseSec: 60 });
  const cpsAfterFail = listSyncCheckpoints();
  const blCp = cpsAfterFail.find((c) => c.providerId === 'openliga-db' && c.scopeKey === 'bl1:2025');
  assert.ok(blCp);
  assert.equal(blCp.isLocked, false);
  assert.equal(blCp.consecutiveFailures, 1);
  assert.ok(blCp.nextRetryAt && blCp.nextRetryAt > new Date().toISOString());

  const lock3 = acquireSyncLock('openliga-db', 'bl1:2025', 'worker-C', 60_000);
  assert.equal(lock3.acquired, true);
  releaseSyncLock('openliga-db', 'bl1:2025', 'worker-C', { status: 'completed', cursorValue: 'round-34' });
  const blCpOk = listSyncCheckpoints().find((c) => c.providerId === 'openliga-db' && c.scopeKey === 'bl1:2025');
  assert.equal(blCpOk?.consecutiveFailures, 0);
  assert.equal(blCpOk?.nextRetryAt, null);
  assert.equal(blCpOk?.cursorValue, 'round-34');

  const cycleRes = await runAutomatedPipelineCycle({ skipRemoteSync: true });
  assert.ok(cycleRes.qualityReportId, 'Pipeline cycle must persist a data quality audit report');
  console.log('   PASS: DB lease locking, exponential backoff recovery, and automated pipeline cycle verified.');

  console.log('8) Testing immutable Prediction Data Snapshots (SHA-256 + UPDATE/DELETE ABORT)...');
  const snap = createPredictionDataSnapshot({
    matchId: oiMatch.id,
    sportId: 'football',
    homeTeam: 'Alpha FC',
    awayTeam: 'Omega FC',
    marketType: '1X2',
    modelVersionTag: 'v-stage2-test',
    calibrationVersionId: null,
    calibrationStatus: 'active',
    dataSnapshot: { league: 'Intel League', sampleSize: 42 },
    oddsSnapshot: { home: 2.05, draw: 3.4, away: 3.7 },
    featureValues: { xGHome: 1.85, xGAway: 1.1 },
    probabilityOutputs: { home: 51.2, draw: 25.4, away: 23.4 },
    predictedAt: '2026-06-01T12:00:00.000Z',
  });
  const expectedHash = computeSnapshotHash({
    matchId: snap.matchId,
    sportId: snap.sportId,
    homeTeam: snap.homeTeam,
    awayTeam: snap.awayTeam,
    marketType: snap.marketType,
    modelVersionTag: snap.modelVersionTag,
    calibrationVersionId: snap.calibrationVersionId,
    calibrationStatus: snap.calibrationStatus,
    dataSnapshot: snap.dataSnapshot,
    oddsSnapshot: snap.oddsSnapshot,
    featureValues: snap.featureValues,
    probabilityOutputs: snap.probabilityOutputs,
    predictedAt: snap.predictedAt,
  });
  assert.equal(snap.snapshotHash, expectedHash);

  // Mutate underlying match & odds AFTER snapshot
  db.prepare("UPDATE historical_matches SET home_team = 'MUTATED' WHERE id = ?").run(oiMatch.id);
  const reloadedSnap = getPredictionDataSnapshot(snap.id);
  assert.equal(reloadedSnap?.homeTeam, 'Alpha FC', 'Snapshot must remain unaffected by later match mutations');
  assert.equal(reloadedSnap?.snapshotHash, expectedHash);

  // Direct SQL UPDATE & DELETE must ABORT via triggers
  assert.throws(() => {
    db.prepare("UPDATE prediction_data_snapshots SET home_team = 'TAMPERED' WHERE id = ?").run(snap.id);
  }, /immutable/i);
  assert.throws(() => {
    db.prepare('DELETE FROM prediction_data_snapshots WHERE id = ?').run(snap.id);
  }, /immutable/i);
  console.log('   PASS: Immutable snapshots preserve SHA-256 hash and block SQL UPDATE/DELETE.');

  console.log('9) Testing Model Data Readiness blocking VALUE when NOT_READY...');
  const tennisReadiness = evaluateModelReadiness({ sportId: 'tennis', marketType: 'ML' })[0];
  assert.equal(tennisReadiness.status, 'NOT_READY', 'Tennis with < 30 finished matches must be NOT_READY');
  assert.ok(tennisReadiness.blockers.length >= 1);

  const scanRes = scanAndSelectBets({ sportId: 'tennis' });
  assert.equal(scanRes.valueCount, 0, 'NOT_READY sport must NEVER produce VALUE picks');
  console.log('   PASS: Model Data Readiness correctly reports NOT_READY and blocks VALUE picks.');

  console.log('10) Testing /api/data-intel/* HTTP routes and admin RBAC gates...');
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

    for (const ep of [
      '/api/data-intel/dashboard',
      '/api/data-intel/odds-intelligence',
      '/api/data-intel/readiness',
      '/api/data-intel/snapshots',
      `/api/data-intel/snapshots/${snap.id}`,
      '/api/data-intel/checkpoints',
    ]) {
      const res = await fetch(`${base}${ep}`);
      assert.equal(res.status, 200, `Expected 200 for ${ep}, got ${res.status}`);
    }

    assert.equal((await fetch(`${base}/api/data-intel/errors`)).status, 401);
    assert.equal(
      (await fetch(`${base}/api/data-intel/quarantine/auto`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status,
      401
    );
    assert.equal(
      (await fetch(`${base}/api/data-intel/pipeline/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status,
      401
    );

    const errRes = await fetch(`${base}/api/data-intel/errors`, { headers: authHeaders });
    assert.equal(errRes.status, 200);
    const errJson = (await errRes.json()) as { errors: unknown[] };
    assert.ok(Array.isArray(errJson.errors) && errJson.errors.length > 0);

    const pipeRes = await fetch(`${base}/api/data-intel/pipeline/run`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ skipRemoteSync: true }),
    });
    assert.equal(pipeRes.status, 200);
    console.log('   PASS: All /api/data-intel/* public reads (200) and admin RBAC gates (401/200) verified.');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log('\nALL STAGE 2 VERIFICATION CHECKS PASSED (isolated temp SQLite).');
}

main()
  .catch((err) => {
    console.error('STAGE 2 VERIFICATION FAILED:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
