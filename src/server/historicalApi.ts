import { timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import type { Express, NextFunction, Request, Response } from 'express';
import {
  db,
  dbPath,
  getAdminAuthStatus,
  hashPassword,
  isAuthorizedAdmin,
  isValidIsoDate,
  issueSessionToken,
  normalizeName,
  requireAdmin,
  safeText,
  verifyPassword,
} from './db.ts';
import { getAppliedMigrations } from './migrations.ts';
import { upsertHistoricalMatch, upsertOddsWithSnapshot } from './providers.ts';
import {
  listSyncCheckpoints,
  runAllHealthChecks,
  runAutomatedPipelineCycle,
  runProviderSync,
  setProviderSchedule,
} from './scheduler.ts';
import { analyzeOddsIntelligence } from './oddsIntelligence.ts';
import {
  autoQuarantineLowQuality,
  evaluateModelReadiness,
  getDataIntelligenceDashboard,
  getPredictionDataSnapshot,
  listPredictionDataSnapshots,
  listProviderErrorLogs,
} from './pipelineIntelligence.ts';
import { buildMatchFeatures } from './featureEngine.ts';
import {
  computePredictionUncertainty,
  evaluateSportSpecificModels,
  getSupportedModelsForSport,
  listMonteCarloSimulations,
  runMonteCarloSimulation,
} from './predictiveEngine.ts';
import {
  evaluateFixtureMarketIntelligence,
  evaluateStage3Calibration,
  listModelTournaments,
  runModelTournament,
} from './tournamentEngine.ts';
import {
  executeHistoricalImport,
  previewHistoricalImport,
  type ImportTargetType,
} from './importers.ts';
import {
  analyzeOddsMovementDepth,
  compareModelsOnHoldout,
  computeOddsImpliedAndMargin,
  computeTeamRatings,
  getSavedEnsembleWeights,
  predictHistoricalMatchup,
  runBacktestEvaluation,
  type ModelName,
} from './analyticsEngine.ts';
import { getRecentDataQualityReports, runDataQualityAudit } from './dataQuality.ts';
import {
  listModelVersions,
  listTrackedPredictions,
  recordTrackedPrediction,
  rollbackModelVersion,
  settleTrackedPredictions,
} from './modelRegistry.ts';
import {
  computeCrystalbetClvSummary,
  evaluateSportMarkets,
  retrainAndPromoteModel,
  runRollingTimeSeriesCV,
} from './quantEngine.ts';
import {
  createHybridRateLimiter,
  getRateLimiterStatus,
  logSecurityEvent,
} from './rateLimiter.ts';
import {
  evaluateAndCompareCalibrators,
  getActiveCalibrator,
  type CalibrationPoint,
} from './calibrationEngine.ts';
import {
  computeRiskAnalytics,
  evaluateRecommendationDecision,
} from './quantRiskEngine.ts';
import {
  evaluateTrackedPredictions,
  getMonitoringSnapshot,
  getSourceReliabilityReport,
  listQuarantineItems,
  recheckQuarantineItem,
  resolveQuarantineItem,
  runQuarantineScan,
} from './predictionEvalEngine.ts';
import {
  getBetSelectionDashboard,
  getBetSelectionPerformance,
  getRiskExposureConfig,
  learnSportRankingWeights,
  listBetSelectionRecords,
  listSportRankingWeights,
  scanAndSelectBets,
  settleBetSelections,
  updateRiskExposureConfig,
} from './betSelectionEngine.ts';

const VALID_TARGETS: ImportTargetType[] = [
  'historical_matches',
  'historical_team_statistics',
  'historical_player_statistics',
  'historical_odds',
  'crystalbet_odds',
];

function sendErr(res: Response, status: number, message: string) {
  res.status(status).json({ error: message });
}

const SPORT_SLUG_RE = /^[a-z0-9-]{2,40}$/;

// Rate limiting delegates to hybrid Redis/memory_degraded store in ./rateLimiter.ts

function limitPayloadBytes(maxBytes: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const rawLen = Number(req.header('content-length') || 0);
    if (rawLen > maxBytes) {
      sendErr(res, 413, `Request payload too large (max ${maxBytes} bytes).`);
      return;
    }
    if (req.body && typeof req.body === 'object') {
      try {
        if (Buffer.byteLength(JSON.stringify(req.body), 'utf8') > maxBytes) {
          sendErr(res, 413, `Request payload too large (max ${maxBytes} bytes).`);
          return;
        }
      } catch {
        sendErr(res, 400, 'Invalid JSON body.');
        return;
      }
    }
    next();
  };
}

const authRateLimit = createHybridRateLimiter('admin-auth', 12, 60_000);
const compareRateLimit = createHybridRateLimiter('models-compare', 25, 60_000);
const predictRateLimit = createHybridRateLimiter('models-predict', 60, 60_000);
const backtestRateLimit = createHybridRateLimiter('backtest-run', 10, 60_000);
const rollingRateLimit = createHybridRateLimiter('backtest-rolling', 12, 60_000);
const riskRateLimit = createHybridRateLimiter('risk-analyze', 40, 60_000);
const calibrationRateLimit = createHybridRateLimiter('calibration-eval', 12, 60_000);
const betSelectionReadLimit = createHybridRateLimiter('bet-selection-read', 60, 60_000);
const betSelectionScanLimit = createHybridRateLimiter('bet-selection-scan', 12, 60_000);
const dataIntelReadLimit = createHybridRateLimiter('data-intel-read', 60, 60_000);
const dataIntelWriteLimit = createHybridRateLimiter('data-intel-write', 10, 60_000);
const smallJsonGuard = limitPayloadBytes(16_384);
const mediumJsonGuard = limitPayloadBytes(131_072);

export function registerHistoricalApi(app: Express) {
  // ---------------- Admin Auth Status & First-Run Claim ----------------
  app.get('/api/admin/status', (_req, res) => {
    res.json(getAdminAuthStatus());
  });

  app.post('/api/admin/claim', authRateLimit, smallJsonGuard, (req, res) => {
    const status = getAdminAuthStatus();
    if (status.mode === 'env_token') {
      sendErr(res, 409, 'SPORTS_ADMIN_TOKEN is already configured on the server.');
      return;
    }
    if (status.mode === 'claimed_password') {
      sendErr(res, 409, 'Admin password has already been claimed. Please sign in instead.');
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (password.length < 10 || password.length > 128) {
      sendErr(res, 400, 'Admin password must be between 10 and 128 characters.');
      return;
    }
    try {
      const hash = hashPassword(password);
      db.prepare('INSERT INTO admin_auth(id, password_hash) VALUES(1, ?)').run(hash);
      const token = issueSessionToken();
      res.status(201).json({ ok: true, mode: 'claimed_password', token });
    } catch {
      sendErr(res, 409, 'Admin password was already claimed.');
    }
  });

  app.post('/api/admin/login', authRateLimit, smallJsonGuard, (req, res) => {
    const status = getAdminAuthStatus();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password) {
      sendErr(res, 400, 'Password or token is required.');
      return;
    }
    if (status.mode === 'env_token') {
      const expected = process.env.SPORTS_ADMIN_TOKEN?.trim() ?? '';
      const a = Buffer.from(password);
      const b = Buffer.from(expected);
      if (a.length > 0 && a.length === b.length && timingSafeEqual(a, b)) {
        res.json({ ok: true, mode: 'env_token', token: expected });
      } else {
        logSecurityEvent({
          eventType: 'auth_failure',
          endpoint: req.path,
          method: req.method,
          statusCode: 401,
          ip: req.ip || req.socket?.remoteAddress || 'unknown',
          detail: 'invalid_env_token',
        });
        sendErr(res, 401, 'Invalid SPORTS_ADMIN_TOKEN.');
      }
      return;
    }
    if (status.mode === 'unclaimed') {
      sendErr(res, 503, 'Admin access has not been claimed yet.');
      return;
    }
    const row = db.prepare('SELECT password_hash FROM admin_auth WHERE id = 1').get() as
      | { password_hash: string }
      | undefined;
    if (!row || !verifyPassword(password, row.password_hash)) {
      logSecurityEvent({
        eventType: 'auth_failure',
        endpoint: req.path,
        method: req.method,
        statusCode: 401,
        ip: req.ip || req.socket?.remoteAddress || 'unknown',
        detail: 'invalid_admin_password',
      });
      sendErr(res, 401, 'Invalid admin password.');
      return;
    }
    const token = issueSessionToken();
    res.json({ ok: true, mode: 'claimed_password', token });
  });

  // ---------------- Historical Data Center Overview ----------------
  app.get('/api/historical/overview', (_req, res) => {
    const counts = {
      historicalMatches: (
        db.prepare("SELECT COUNT(*) AS n FROM historical_matches WHERE source_type != 'demo'").get() as { n: number }
      ).n,
      finishedMatches: (
        db
          .prepare("SELECT COUNT(*) AS n FROM historical_matches WHERE source_type != 'demo' AND status = 'finished'")
          .get() as { n: number }
      ).n,
      teamStatsRows: (
        db.prepare("SELECT COUNT(*) AS n FROM historical_team_statistics WHERE source_type != 'demo'").get() as {
          n: number;
        }
      ).n,
      playerStatsRows: (
        db.prepare("SELECT COUNT(*) AS n FROM historical_player_statistics WHERE source_type != 'demo'").get() as {
          n: number;
        }
      ).n,
      historicalOddsRows: (
        db.prepare("SELECT COUNT(*) AS n FROM historical_odds WHERE source_type != 'demo'").get() as { n: number }
      ).n,
      oddsSnapshots: (
        db.prepare("SELECT COUNT(*) AS n FROM odds_snapshots WHERE source_type != 'demo'").get() as { n: number }
      ).n,
      crystalbetOddsRows: (
        db
          .prepare("SELECT COUNT(*) AS n FROM historical_odds WHERE is_crystalbet = 1 AND source_type != 'demo'")
          .get() as { n: number }
      ).n,
      crystalbetSnapshots: (
        db
          .prepare("SELECT COUNT(*) AS n FROM odds_snapshots WHERE is_crystalbet = 1 AND source_type != 'demo'")
          .get() as { n: number }
      ).n,
      otherBookmakerOddsRows: (
        db
          .prepare("SELECT COUNT(*) AS n FROM historical_odds WHERE is_crystalbet = 0 AND source_type != 'demo'")
          .get() as { n: number }
      ).n,
      prematchOddsRows: (
        db
          .prepare("SELECT COUNT(*) AS n FROM historical_odds WHERE odds_phase = 'prematch' AND source_type != 'demo'")
          .get() as { n: number }
      ).n,
      liveOddsRows: (
        db
          .prepare("SELECT COUNT(*) AS n FROM historical_odds WHERE odds_phase = 'live' AND source_type != 'demo'")
          .get() as { n: number }
      ).n,
      modelEvaluations: (db.prepare('SELECT COUNT(*) AS n FROM model_evaluations').get() as { n: number }).n,
      importJobs: (db.prepare('SELECT COUNT(*) AS n FROM data_import_jobs').get() as { n: number }).n,
    };

    const bySport = db
      .prepare(`
        SELECT sport_id,
               COUNT(*) AS total,
               SUM(CASE WHEN status = 'finished' THEN 1 ELSE 0 END) AS finished,
               MIN(match_date) AS earliest_date,
               MAX(match_date) AS latest_date
        FROM historical_matches
        WHERE source_type != 'demo'
        GROUP BY sport_id
        ORDER BY total DESC
      `)
      .all();

    const bySource = db
      .prepare(`
        SELECT source_type, COUNT(*) AS total
        FROM historical_matches
        GROUP BY source_type
      `)
      .all();

    const lastJob = db
      .prepare('SELECT created_at, source_label, status FROM data_import_jobs ORDER BY created_at DESC LIMIT 1')
      .get();

    const missingData: string[] = [];
    if (counts.historicalMatches === 0) {
      missingData.push('No verified historical matches loaded yet — trigger OpenLigaDB sync or import CSV/Excel history.');
    }
    if (counts.crystalbetOddsRows === 0) {
      missingData.push('No verified Crystalbet historical odds loaded yet — import Crystalbet CSV/Excel snapshots or attach an authorized partner feed.');
    }
    if (counts.teamStatsRows === 0) {
      missingData.push('No historical team match statistics imported yet (possession, shots, xG).');
    }
    if (counts.playerStatsRows === 0) {
      missingData.push('No historical player statistics or injury logs imported yet.');
    }

    res.json({
      databasePath: path.basename(dbPath),
      storageWarning:
        'SQLite persists only on a mounted persistent filesystem (set DATA_DIR). Ephemeral containers discard local files on restart.',
      migrations: getAppliedMigrations(),
      counts,
      bySport,
      bySource,
      lastJob: lastJob ?? null,
      missingData,
      adminAuth: getAdminAuthStatus(),
    });
  });

  // ---------------- Data Providers & Scheduler ----------------
  app.get('/api/historical/providers', (_req, res) => {
    const rows = db
      .prepare(`
        SELECT p.*, s.health_status, s.configured, s.last_check_at, s.last_sync_at,
               s.last_success_at, s.last_error, s.records_synced, s.rate_limit_remaining,
               s.scheduled_enabled, s.schedule_interval_min, s.coverage_summary
        FROM data_providers p
        LEFT JOIN data_source_status s ON s.provider_id = p.id
        ORDER BY p.id ASC
      `)
      .all() as Array<Record<string, unknown>>;

    res.json(
      rows.map((r) => ({
        ...r,
        supported_sports: JSON.parse(String(r.supported_sports_json || '[]')),
      }))
    );
  });

  app.post('/api/historical/providers/health', requireAdmin, async (_req, res) => {
    try {
      const results = await runAllHealthChecks();
      res.json({ checkedAt: new Date().toISOString(), results });
    } catch (err) {
      sendErr(res, 500, err instanceof Error ? err.message : 'Health check failed.');
    }
  });

  app.post('/api/historical/providers/:id/sync', requireAdmin, async (req, res) => {
    const providerId = safeText(req.params.id, 60);
    const league = safeText(req.body?.league, 40) || undefined;
    const season = safeText(req.body?.season, 20) || undefined;
    const sport = safeText(req.body?.sport, 40) || undefined;
    try {
      const result = await runProviderSync(providerId, { league, season, sport });
      res.status(result.status === 'failed' ? 400 : 200).json(result);
    } catch (err) {
      sendErr(res, 500, err instanceof Error ? err.message : 'Provider sync failed.');
    }
  });

  app.patch('/api/historical/providers/:id/schedule', requireAdmin, (req, res) => {
    const providerId = safeText(req.params.id, 60);
    const enabled = Boolean(req.body?.enabled);
    const intervalMin = Number(req.body?.intervalMin ?? 60);
    const exists = db.prepare('SELECT 1 FROM data_providers WHERE id = ?').get(providerId);
    if (!exists) {
      sendErr(res, 404, 'Provider not found.');
      return;
    }
    setProviderSchedule(providerId, enabled, Number.isFinite(intervalMin) ? intervalMin : 60);
    res.json({ ok: true, providerId, enabled, intervalMin: Math.max(15, Math.min(1440, Math.floor(intervalMin || 60))) });
  });

  // ---------------- Historical Match Explorer ----------------
  app.get('/api/historical/matches', (req, res) => {
    const clauses: string[] = [];
    const args: Array<string | number> = [];

    const sport = safeText(req.query.sport, 40);
    if (sport && sport !== 'all') {
      clauses.push('hm.sport_id = ?');
      args.push(sport);
    }
    const league = safeText(req.query.league, 120);
    if (league && league !== 'all') {
      clauses.push('hm.league_name = ?');
      args.push(league);
    }
    const team = safeText(req.query.team, 120);
    if (team) {
      clauses.push('(hm.home_team LIKE ? OR hm.away_team LIKE ?)');
      args.push(`%${team}%`, `%${team}%`);
    }
    const status = safeText(req.query.status, 30);
    if (status && status !== 'all') {
      clauses.push('hm.status = ?');
      args.push(status);
    }
    const sourceType = safeText(req.query.sourceType, 30);
    if (sourceType && sourceType !== 'all') {
      clauses.push('hm.source_type = ?');
      args.push(sourceType);
    }
    const dateFrom = safeText(req.query.dateFrom, 30);
    if (dateFrom && isValidIsoDate(dateFrom)) {
      clauses.push('hm.match_date >= ?');
      args.push(dateFrom.slice(0, 10));
    }
    const dateTo = safeText(req.query.dateTo, 30);
    if (dateTo && isValidIsoDate(dateTo)) {
      clauses.push('hm.match_date <= ?');
      args.push(dateTo.slice(0, 10));
    }

    const bookmaker = safeText(req.query.bookmaker, 60);
    const phase = safeText(req.query.phase, 20);
    const market = safeText(req.query.market, 40);
    if ((bookmaker && bookmaker !== 'all') || (phase && phase !== 'all') || (market && market !== 'all')) {
      const subClauses = ['ho.match_id = hm.id'];
      if (bookmaker && bookmaker !== 'all') {
        if (bookmaker === 'crystalbet') {
          subClauses.push('ho.is_crystalbet = 1');
        } else {
          subClauses.push('ho.bookmaker_id = ?');
          args.push(bookmaker);
        }
      }
      if (phase === 'prematch' || phase === 'live') {
        subClauses.push('ho.odds_phase = ?');
        args.push(phase);
      }
      if (market && market !== 'all') {
        subClauses.push('ho.market_type = ?');
        args.push(market);
      }
      clauses.push(`EXISTS (SELECT 1 FROM historical_odds ho WHERE ${subClauses.join(' AND ')})`);
    }

    const limit = Math.max(10, Math.min(500, Number(req.query.limit) || 150));
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db
      .prepare(`
        SELECT hm.*,
               (SELECT ho.closing_home FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 1 AND ho.market_type = '1X2' AND ho.closing_at IS NOT NULL AND ho.closing_draw IS NOT NULL LIMIT 1) AS cb_home,
               (SELECT ho.closing_draw FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 1 AND ho.market_type = '1X2' AND ho.closing_at IS NOT NULL AND ho.closing_draw IS NOT NULL LIMIT 1) AS cb_draw,
               (SELECT ho.closing_away FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 1 AND ho.market_type = '1X2' AND ho.closing_at IS NOT NULL AND ho.closing_draw IS NOT NULL LIMIT 1) AS cb_away,
               (SELECT ho.closing_home FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 0 AND ho.market_type = '1X2' AND ho.closing_at IS NOT NULL AND ho.closing_draw IS NOT NULL LIMIT 1) AS bench_home,
               (SELECT ho.closing_draw FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 0 AND ho.market_type = '1X2' AND ho.closing_at IS NOT NULL AND ho.closing_draw IS NOT NULL LIMIT 1) AS bench_draw,
               (SELECT ho.closing_away FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 0 AND ho.market_type = '1X2' AND ho.closing_at IS NOT NULL AND ho.closing_draw IS NOT NULL LIMIT 1) AS bench_away,
               (SELECT COUNT(*) FROM odds_snapshots os WHERE os.match_id = hm.id) AS snapshot_count
        FROM historical_matches hm
        ${whereSql}
        ORDER BY hm.kickoff_at DESC
        LIMIT ?
      `)
      .all(...args, limit);

    const leagues = db
      .prepare('SELECT DISTINCT league_name FROM historical_matches ORDER BY league_name ASC')
      .all() as Array<{ league_name: string }>;
    const bookmakers = db
      .prepare('SELECT id, name, is_crystalbet FROM bookmakers ORDER BY is_crystalbet DESC, name ASC')
      .all();

    res.json({
      matches: rows,
      facets: {
        leagues: leagues.map((l) => l.league_name),
        bookmakers,
      },
    });
  });

  app.get('/api/historical/matches/:id', (req, res) => {
    const id = safeText(req.params.id, 80);
    const match = db.prepare('SELECT * FROM historical_matches WHERE id = ?').get(id);
    if (!match) {
      sendErr(res, 404, 'Historical match not found.');
      return;
    }
    const teamStats = db
      .prepare('SELECT * FROM historical_team_statistics WHERE match_id = ?')
      .all(id);
    const playerStats = db
      .prepare('SELECT * FROM historical_player_statistics WHERE match_id = ? ORDER BY team_side, rating DESC')
      .all(id);
    const odds = db
      .prepare(`
        SELECT ho.*, b.name AS bookmaker_name
        FROM historical_odds ho
        JOIN bookmakers b ON b.id = ho.bookmaker_id
        WHERE ho.match_id = ?
        ORDER BY ho.is_crystalbet DESC, ho.odds_phase ASC, ho.market_type ASC
      `)
      .all(id);
    const snapshots = db
      .prepare(`
        SELECT os.*, b.name AS bookmaker_name
        FROM odds_snapshots os
        JOIN bookmakers b ON b.id = os.bookmaker_id
        WHERE os.match_id = ?
        ORDER BY os.captured_at ASC
      `)
      .all(id);

    res.json({ match, teamStats, playerStats, odds, snapshots });
  });

  app.post('/api/historical/matches', requireAdmin, (req, res) => {
    const b = req.body ?? {};
    const sportId = safeText(b.sportId, 40) || 'football';
    const leagueName = safeText(b.leagueName, 120) || 'Manual Entry';
    const homeTeam = safeText(b.homeTeam, 120);
    const awayTeam = safeText(b.awayTeam, 120);
    const kickoffAt = safeText(b.kickoffAt, 40);
    if (!homeTeam || !awayTeam || !isValidIsoDate(kickoffAt)) {
      sendErr(res, 400, 'homeTeam, awayTeam, and valid kickoffAt are required.');
      return;
    }
    const status = ['prematch', 'live', 'finished', 'postponed', 'cancelled'].includes(b.status)
      ? b.status
      : 'finished';
    const result = upsertHistoricalMatch({
      sportId,
      leagueName,
      season: safeText(b.season, 40) || null,
      kickoffAt,
      homeTeam,
      awayTeam,
      status,
      homeScore: Number.isInteger(b.homeScore) ? b.homeScore : null,
      awayScore: Number.isInteger(b.awayScore) ? b.awayScore : null,
      htHomeScore: Number.isInteger(b.htHomeScore) ? b.htHomeScore : null,
      htAwayScore: Number.isInteger(b.htAwayScore) ? b.htAwayScore : null,
      sourceType: 'manual',
      providerId: 'manual-csv-excel',
    });
    res.status(result.action === 'inserted' ? 201 : 200).json(result);
  });

  // ---------------- Crystalbet & Bookmaker Odds Analytics ----------------
  app.get('/api/historical/odds', (req, res) => {
    const clauses: string[] = ["ho.source_type != 'demo'"];
    const args: Array<string | number> = [];

    const crystalOnly = req.query.crystalbetOnly === 'true' || req.query.crystalbetOnly === '1';
    if (crystalOnly) clauses.push('ho.is_crystalbet = 1');

    const bookmaker = safeText(req.query.bookmaker, 60);
    if (bookmaker && bookmaker !== 'all') {
      clauses.push('ho.bookmaker_id = ?');
      args.push(bookmaker);
    }
    const phase = safeText(req.query.phase, 20);
    if (phase === 'prematch' || phase === 'live') {
      clauses.push('ho.odds_phase = ?');
      args.push(phase);
    }
    const market = safeText(req.query.market, 40);
    if (market && market !== 'all') {
      clauses.push('ho.market_type = ?');
      args.push(market);
    }
    const sport = safeText(req.query.sport, 40);
    if (sport && sport !== 'all') {
      clauses.push('hm.sport_id = ?');
      args.push(sport);
    }

    const rows = db
      .prepare(`
        SELECT ho.*, b.name AS bookmaker_name,
               hm.sport_id, hm.league_name, hm.home_team, hm.away_team, hm.kickoff_at, hm.status AS match_status,
               hm.home_score, hm.away_score
        FROM historical_odds ho
        JOIN bookmakers b ON b.id = ho.bookmaker_id
        JOIN historical_matches hm ON hm.id = ho.match_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY hm.kickoff_at DESC, ho.is_crystalbet DESC
        LIMIT 250
      `)
      .all(...args) as Array<Record<string, unknown>>;

    const enriched = rows.map((r) => {
      const mType = String(r.market_type || '1X2');
      const is3Way = mType === '1X2';
      const hasClose =
        Boolean(r.closing_at && isValidIsoDate(String(r.closing_at))) &&
        typeof r.closing_home === 'number' && r.closing_home > 1 &&
        typeof r.closing_away === 'number' && r.closing_away > 1 &&
        (!is3Way || (typeof r.closing_draw === 'number' && r.closing_draw > 1));
      const hasOpen =
        Boolean(r.opening_at && isValidIsoDate(String(r.opening_at))) &&
        typeof r.opening_home === 'number' && r.opening_home > 1 &&
        typeof r.opening_away === 'number' && r.opening_away > 1 &&
        (!is3Way || (typeof r.opening_draw === 'number' && r.opening_draw > 1));
      const hasCurrent =
        typeof r.current_home === 'number' && r.current_home > 1 &&
        typeof r.current_away === 'number' && r.current_away > 1;
      const oddsStatus = hasClose
        ? 'verified_closing'
        : hasOpen
        ? 'opening_only'
        : hasCurrent
        ? 'current_only'
        : 'incomplete';

      const calc = hasClose
        ? computeOddsImpliedAndMargin(
            r.closing_home as number,
            r.closing_draw as number | null,
            r.closing_away as number,
            mType
          )
        : { impliedHome: null, impliedDraw: null, impliedAway: null, fairHome: null, fairDraw: null, fairAway: null, marginPct: null };
      const driftHomePct =
        hasClose && hasOpen && Date.parse(String(r.closing_at)) >= Date.parse(String(r.opening_at))
          ? Number((((Number(r.closing_home) - Number(r.opening_home)) / Number(r.opening_home)) * 100).toFixed(2))
          : null;

      return {
        ...r,
        odds_status: oddsStatus,
        implied_home_pct: calc.impliedHome !== null ? Number((calc.impliedHome * 100).toFixed(2)) : null,
        implied_draw_pct: calc.impliedDraw !== null ? Number((calc.impliedDraw * 100).toFixed(2)) : null,
        implied_away_pct: calc.impliedAway !== null ? Number((calc.impliedAway * 100).toFixed(2)) : null,
        margin_pct: calc.marginPct !== null ? Number(calc.marginPct.toFixed(2)) : null,
        drift_home_pct: driftHomePct,
      };
    });

    res.json({ rows: enriched });
  });

  app.get('/api/historical/odds/snapshots/:matchId', (req, res) => {
    const matchId = safeText(req.params.matchId, 80);
    const snapshots = db
      .prepare(`
        SELECT os.*, b.name AS bookmaker_name
        FROM odds_snapshots os
        JOIN bookmakers b ON b.id = os.bookmaker_id
        WHERE os.match_id = ?
        ORDER BY os.captured_at ASC
      `)
      .all(matchId);
    res.json({ matchId, snapshots });
  });

  app.post('/api/historical/odds/snapshot', requireAdmin, (req, res) => {
    const b = req.body ?? {};
    const matchId = safeText(b.matchId, 80);
    const bookmakerName = safeText(b.bookmakerName, 80);
    const homeOdds = Number(b.homeOdds);
    const awayOdds = Number(b.awayOdds);
    const drawOdds = b.drawOdds !== undefined && b.drawOdds !== null && b.drawOdds !== '' ? Number(b.drawOdds) : null;
    if (!matchId || !db.prepare('SELECT 1 FROM historical_matches WHERE id = ?').get(matchId)) {
      sendErr(res, 404, 'Target historical match not found.');
      return;
    }
    if (!bookmakerName || !Number.isFinite(homeOdds) || homeOdds <= 1 || !Number.isFinite(awayOdds) || awayOdds <= 1) {
      sendErr(res, 400, 'bookmakerName, homeOdds (>1), and awayOdds (>1) are required.');
      return;
    }
    const oddsPhase: 'prematch' | 'live' = b.oddsPhase === 'live' ? 'live' : 'prematch';
    const snapshotType: 'opening' | 'update' | 'closing' =
      b.snapshotType === 'opening' || b.snapshotType === 'closing' ? b.snapshotType : 'update';
    const capturedAt = isValidIsoDate(safeText(b.capturedAt, 40))
      ? safeText(b.capturedAt, 40)
      : new Date().toISOString();

    const result = upsertOddsWithSnapshot({
      matchId,
      bookmakerName,
      oddsPhase,
      snapshotType,
      marketType: safeText(b.marketType, 40) || '1X2',
      line: safeText(b.line, 30),
      homeOdds,
      drawOdds: drawOdds && Number.isFinite(drawOdds) && drawOdds > 1 ? drawOdds : null,
      awayOdds,
      capturedAt,
      sourceType: 'manual',
      providerId: bookmakerName.toLowerCase().includes('crystalbet')
        ? 'crystalbet-connector'
        : 'manual-csv-excel',
    });

    res.status(201).json(result);
  });

  app.get('/api/historical/odds/deep-analysis', (req, res) => {
    const sportId = safeText(req.query.sport, 40) || 'all';
    const leagueName = safeText(req.query.league, 120) || undefined;
    const rawScope = safeText(req.query.scope, 20);
    const bookmakerScope: 'all' | 'crystalbet' | 'benchmark' =
      rawScope === 'crystalbet' || rawScope === 'benchmark' ? rawScope : 'all';
    const rawPhase = safeText(req.query.phase, 20);
    const oddsPhase: 'all' | 'prematch' | 'live' =
      rawPhase === 'prematch' || rawPhase === 'live' ? rawPhase : 'all';

    res.json(
      analyzeOddsMovementDepth({
        sportId,
        leagueName: leagueName === 'all' ? undefined : leagueName,
        bookmakerScope,
        oddsPhase,
      })
    );
  });

  // ---------------- Team & Player Analytics ----------------
  app.get('/api/historical/teams/ratings', (req, res) => {
    const sport = safeText(req.query.sport, 40) || 'football';
    const league = safeText(req.query.league, 120) || undefined;
    res.json(computeTeamRatings(sport, league === 'all' ? undefined : league));
  });

  app.get('/api/historical/players', (req, res) => {
    const clauses = ["ps.source_type != 'demo'"];
    const args: Array<string | number> = [];
    const team = safeText(req.query.team, 100);
    if (team) {
      clauses.push('ps.team_name LIKE ?');
      args.push(`%${team}%`);
    }
    const q = safeText(req.query.q, 100);
    if (q) {
      clauses.push('ps.player_name LIKE ?');
      args.push(`%${q}%`);
    }
    const absence = safeText(req.query.absenceStatus, 30);
    if (absence && absence !== 'all') {
      clauses.push('ps.absence_status = ?');
      args.push(absence);
    }

    const rows = db
      .prepare(`
        SELECT ps.*, hm.sport_id, hm.league_name, hm.match_date, hm.home_team, hm.away_team
        FROM historical_player_statistics ps
        JOIN historical_matches hm ON hm.id = ps.match_id
        WHERE ${clauses.join(' AND ')}
        ORDER BY hm.kickoff_at DESC, ps.rating DESC
        LIMIT 200
      `)
      .all(...args);
    res.json({ players: rows });
  });

  // ---------------- Prediction Models & Walk-Forward Backtesting ----------------
  const VALID_MODELS: ModelName[] = ['elo', 'poisson', 'dixon_coles', 'bayesian', 'gbdt', 'ensemble'];

  app.get('/api/historical/models/weights', (req, res) => {
    const sportId = safeText(req.query.sport, 40) || 'football';
    const league = safeText(req.query.league, 120) || 'all';
    res.json(getSavedEnsembleWeights(sportId, league));
  });

  app.post('/api/historical/models/compare', compareRateLimit, smallJsonGuard, (req, res) => {
    const b = req.body ?? {};
    if (typeof b !== 'object' || Array.isArray(b)) {
      sendErr(res, 400, 'Request body must be a JSON object.');
      return;
    }
    const sportId = (safeText(b.sportId, 40) || 'football').toLowerCase();
    if (!SPORT_SLUG_RE.test(sportId)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    const leagueName = safeText(b.leagueName, 120) || undefined;
    if (b.bookmakerScope !== undefined && !['all', 'crystalbet', 'benchmark'].includes(b.bookmakerScope)) {
      sendErr(res, 400, 'Invalid bookmakerScope. Expected all, crystalbet, or benchmark.');
      return;
    }
    const bookmakerScope: 'all' | 'crystalbet' | 'benchmark' =
      b.bookmakerScope === 'crystalbet' || b.bookmakerScope === 'benchmark'
        ? b.bookmakerScope
        : 'all';
    res.json(
      compareModelsOnHoldout({
        sportId,
        leagueName: leagueName === 'all' ? undefined : leagueName,
        bookmakerScope,
      })
    );
  });

  app.post('/api/historical/models/predict', predictRateLimit, smallJsonGuard, (req, res) => {
    const b = req.body ?? {};
    if (typeof b !== 'object' || Array.isArray(b)) {
      sendErr(res, 400, 'Request body must be a JSON object.');
      return;
    }
    const sportId = (safeText(b.sportId, 40) || 'football').toLowerCase();
    if (!SPORT_SLUG_RE.test(sportId)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    const homeTeam = safeText(b.homeTeam, 120);
    const awayTeam = safeText(b.awayTeam, 120);
    if (b.model !== undefined && !VALID_MODELS.includes(b.model)) {
      sendErr(res, 400, `Invalid model. Expected one of: ${VALID_MODELS.join(', ')}`);
      return;
    }
    const model: ModelName = VALID_MODELS.includes(b.model) ? b.model : 'ensemble';
    if (!homeTeam || !awayTeam) {
      sendErr(res, 400, 'homeTeam and awayTeam are required.');
      return;
    }
    res.json(predictHistoricalMatchup({ sportId, homeTeam, awayTeam, model }));
  });

  app.post('/api/historical/backtest/run', backtestRateLimit, smallJsonGuard, (req, res, next) => {
    const saveEvaluation = Boolean(req.body?.saveEvaluation);
    if (saveEvaluation) {
      requireAdmin(req, res, next);
      return;
    }
    next();
  }, (req, res) => {
    const b = req.body ?? {};
    if (typeof b !== 'object' || Array.isArray(b)) {
      sendErr(res, 400, 'Request body must be a JSON object.');
      return;
    }
    const sportId = (safeText(b.sportId, 40) || 'football').toLowerCase();
    if (!SPORT_SLUG_RE.test(sportId)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    const leagueName = safeText(b.leagueName, 120) || undefined;
    const dateFrom = safeText(b.dateFrom, 20) || undefined;
    const dateTo = safeText(b.dateTo, 20) || undefined;
    if (dateFrom && !isValidIsoDate(dateFrom)) {
      sendErr(res, 400, 'Invalid dateFrom ISO date.');
      return;
    }
    if (dateTo && !isValidIsoDate(dateTo)) {
      sendErr(res, 400, 'Invalid dateTo ISO date.');
      return;
    }
    if (b.modelName !== undefined && !VALID_MODELS.includes(b.modelName)) {
      sendErr(res, 400, `Invalid modelName. Expected one of: ${VALID_MODELS.join(', ')}`);
      return;
    }
    if (b.splitPolicy !== undefined && !['walk_forward', 'chronological_split'].includes(b.splitPolicy)) {
      sendErr(res, 400, 'Invalid splitPolicy. Expected walk_forward or chronological_split.');
      return;
    }
    if (b.bookmakerScope !== undefined && !['all', 'crystalbet', 'benchmark'].includes(b.bookmakerScope)) {
      sendErr(res, 400, 'Invalid bookmakerScope. Expected all, crystalbet, or benchmark.');
      return;
    }
    const rawMinEdge = b.minEdgePct !== undefined ? Number(b.minEdgePct) : 3;
    if (!Number.isFinite(rawMinEdge) || rawMinEdge < 0 || rawMinEdge > 25) {
      sendErr(res, 400, 'minEdgePct must be a number between 0 and 25.');
      return;
    }
    const rawCommission = b.commissionPct !== undefined ? Number(b.commissionPct) : 0;
    if (!Number.isFinite(rawCommission) || rawCommission < 0 || rawCommission > 25) {
      sendErr(res, 400, 'commissionPct must be a number between 0 and 25.');
      return;
    }
    const modelName: ModelName = VALID_MODELS.includes(b.modelName) ? b.modelName : 'ensemble';
    const splitPolicy = b.splitPolicy === 'chronological_split' ? 'chronological_split' : 'walk_forward';
    const bookmakerScope =
      b.bookmakerScope === 'crystalbet' || b.bookmakerScope === 'benchmark'
        ? b.bookmakerScope
        : 'all';

    const report = runBacktestEvaluation({
      sportId,
      leagueName: leagueName === 'all' ? undefined : leagueName,
      dateFrom,
      dateTo,
      modelName,
      splitPolicy,
      bookmakerScope,
      minEdgePct: rawMinEdge,
      commissionPct: rawCommission,
      saveEvaluation: Boolean(b.saveEvaluation),
      optimizeWeights: b.optimizeWeights !== false,
    });
    res.json(report);
  });

  app.get('/api/historical/backtest/evaluations', (_req, res) => {
    const rows = db
      .prepare('SELECT * FROM model_evaluations ORDER BY created_at DESC LIMIT 30')
      .all() as Array<Record<string, unknown>>;
    res.json(
      rows.map((r) => ({
        ...r,
        calibration: JSON.parse(String(r.calibration_json || '[]')),
        equityCurve: JSON.parse(String(r.equity_curve_json || '[]')),
        assumptions: JSON.parse(String(r.assumptions_json || '{}')),
        warnings: JSON.parse(String(r.warnings_json || '[]')),
      }))
    );
  });

  // ---------------- CSV & Excel Import Center ----------------
  app.post('/api/historical/import/preview', async (req, res) => {
    const targetType = safeText(req.body?.targetType, 50) as ImportTargetType;
    if (!VALID_TARGETS.includes(targetType)) {
      sendErr(res, 400, `Invalid targetType. Must be one of: ${VALID_TARGETS.join(', ')}`);
      return;
    }
    try {
      const preview = await previewHistoricalImport({
        targetType,
        csv: typeof req.body?.csv === 'string' ? req.body.csv : undefined,
        excelBase64: typeof req.body?.excelBase64 === 'string' ? req.body.excelBase64 : undefined,
        customMapping:
          req.body?.columnMapping && typeof req.body.columnMapping === 'object'
            ? (req.body.columnMapping as Record<string, string>)
            : undefined,
      });
      res.json(preview);
    } catch (err) {
      sendErr(res, 400, err instanceof Error ? err.message : 'Unable to parse spreadsheet preview.');
    }
  });

  app.post('/api/historical/import/execute', requireAdmin, async (req, res) => {
    const targetType = safeText(req.body?.targetType, 50) as ImportTargetType;
    if (!VALID_TARGETS.includes(targetType)) {
      sendErr(res, 400, `Invalid targetType. Must be one of: ${VALID_TARGETS.join(', ')}`);
      return;
    }
    try {
      const result = await executeHistoricalImport({
        targetType,
        filename: safeText(req.body?.filename, 180) || 'upload.csv',
        csv: typeof req.body?.csv === 'string' ? req.body.csv : undefined,
        excelBase64: typeof req.body?.excelBase64 === 'string' ? req.body.excelBase64 : undefined,
        columnMapping:
          req.body?.columnMapping && typeof req.body.columnMapping === 'object'
            ? (req.body.columnMapping as Record<string, string>)
            : undefined,
      });
      res.json(result);
    } catch (err) {
      sendErr(res, 400, err instanceof Error ? err.message : 'Import execution failed.');
    }
  });

  app.get('/api/historical/import/jobs', (_req, res) => {
    const rows = db
      .prepare('SELECT * FROM data_import_jobs ORDER BY created_at DESC LIMIT 50')
      .all() as Array<Record<string, unknown>>;
    res.json(
      rows.map((r) => ({
        ...r,
        errors: JSON.parse(String(r.errors_json || '[]')),
        columnMapping: JSON.parse(String(r.column_mapping_json || '{}')),
      }))
    );
  });

  // ---------------- Data Quality Engine ----------------
  app.get('/api/historical/data-quality', (_req, res) => {
    res.json(runDataQualityAudit({ saveReport: false }));
  });

  app.post('/api/historical/data-quality/run', requireAdmin, (_req, res) => {
    res.json(runDataQualityAudit({ saveReport: true }));
  });

  app.get('/api/historical/data-quality/history', (_req, res) => {
    res.json({ reports: getRecentDataQualityReports(20) });
  });

  // ---------------- Odds Audit Log & True CLV ----------------
  app.get('/api/historical/odds/audit', (req, res) => {
    const limit = Math.max(10, Math.min(200, Number(req.query.limit) || 60));
    const rows = db
      .prepare(`
        SELECT oa.*, b.name AS bookmaker_name, hm.home_team, hm.away_team, hm.match_date
        FROM odds_audit_log oa
        LEFT JOIN bookmakers b ON b.id = oa.bookmaker_id
        LEFT JOIN historical_matches hm ON hm.id = oa.match_id
        ORDER BY oa.changed_at DESC
        LIMIT ?
      `)
      .all(limit);
    res.json({ rows });
  });

  app.get('/api/historical/odds/clv', (req, res) => {
    const sportId = safeText(req.query.sport, 40) || 'all';
    res.json(computeCrystalbetClvSummary(sportId));
  });

  // ---------------- Multi-Sport & Multi-Market Evaluations ----------------
  app.get('/api/historical/models/markets', (req, res) => {
    const sportId = safeText(req.query.sport, 40) || 'football';
    const leagueName = safeText(req.query.league, 120) || undefined;
    res.json(evaluateSportMarkets(sportId, leagueName === 'all' ? undefined : leagueName));
  });

  app.get('/api/historical/backtest/rolling', rollingRateLimit, (req, res) => {
    const sportId = (safeText(req.query.sport, 40) || 'football').toLowerCase();
    if (!SPORT_SLUG_RE.test(sportId)) {
      sendErr(res, 400, 'Invalid sport parameter.');
      return;
    }
    const leagueName = safeText(req.query.league, 120) || undefined;
    const rawFolds = req.query.folds !== undefined ? Number(req.query.folds) : 4;
    if (!Number.isFinite(rawFolds) || rawFolds < 2 || rawFolds > 5) {
      sendErr(res, 400, 'folds parameter must be an integer between 2 and 5.');
      return;
    }
    res.json(
      runRollingTimeSeriesCV({
        sportId,
        leagueName: leagueName === 'all' ? undefined : leagueName,
        folds: Math.floor(rawFolds),
      })
    );
  });

  // ---------------- Model Registry, Controlled Retraining & Rollback ----------------
  app.get('/api/historical/models/versions', (req, res) => {
    const sportId = safeText(req.query.sport, 40) || undefined;
    const marketType = safeText(req.query.market, 20) || undefined;
    res.json({ versions: listModelVersions(sportId, marketType) });
  });

  app.post('/api/historical/models/retrain', requireAdmin, smallJsonGuard, (req, res) => {
    const sportId = (safeText(req.body?.sportId, 40) || 'football').toLowerCase();
    if (!SPORT_SLUG_RE.test(sportId)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    const leagueName = safeText(req.body?.leagueName, 120) || undefined;
    try {
      res.json(retrainAndPromoteModel({ sportId, leagueName: leagueName === 'all' ? undefined : leagueName }));
    } catch (err) {
      sendErr(res, 400, err instanceof Error ? err.message : 'Controlled retraining failed.');
    }
  });

  app.post('/api/historical/models/rollback', requireAdmin, smallJsonGuard, (req, res) => {
    const versionId = safeText(req.body?.versionId, 80);
    if (!versionId) {
      sendErr(res, 400, 'versionId is required.');
      return;
    }
    try {
      res.json({ ok: true, version: rollbackModelVersion(versionId) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Rollback failed.';
      sendErr(res, msg.includes('not found') ? 404 : 400, msg);
    }
  });

  // ---------------- Immutable Prediction Tracking & Settlement (Admin Protected) ----------------
  app.get('/api/historical/predictions/tracked', requireAdmin, (req, res) => {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 60));
    res.json(listTrackedPredictions(limit));
  });

  app.post('/api/historical/predictions/track', requireAdmin, smallJsonGuard, (req, res) => {
    const b = req.body ?? {};
    const sportId = (safeText(b.sportId, 40) || 'football').toLowerCase();
    if (!SPORT_SLUG_RE.test(sportId)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    const homeTeam = safeText(b.homeTeam, 120);
    const awayTeam = safeText(b.awayTeam, 120);
    const requestedLeague = safeText(b.leagueName, 120);
    const requestedKickoff = safeText(b.kickoffAt, 40);
    if (!homeTeam || !awayTeam) {
      sendErr(res, 400, 'homeTeam and awayTeam are required.');
      return;
    }
    const canonicalSport = sportId === 'ice-hockey' ? 'hockey' : sportId;
    const homeNorm = normalizeName(homeTeam);
    const awayNorm = normalizeName(awayTeam);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    let matchRow:
      | {
          id: string;
          sport_id: string;
          league_name: string;
          home_team_norm: string;
          away_team_norm: string;
          kickoff_at: string;
          status: string;
          source_type: string;
        }
      | undefined;

    const requestedMatchId = typeof b.matchId === 'string' ? safeText(b.matchId, 80) : '';
    if (requestedMatchId) {
      const explicitRow = db
        .prepare(
          `SELECT id, sport_id, league_name, home_team_norm, away_team_norm, kickoff_at, status, source_type
           FROM historical_matches
           WHERE id = ?`
        )
        .get(requestedMatchId) as typeof matchRow;

      if (!explicitRow || explicitRow.source_type === 'demo') {
        sendErr(res, 400, 'Requested matchId was not found or is demo data.');
        return;
      }
      if (explicitRow.sport_id !== canonicalSport) {
        sendErr(res, 400, 'Requested matchId does not match the specified sport.');
        return;
      }
      if (explicitRow.home_team_norm !== homeNorm || explicitRow.away_team_norm !== awayNorm) {
        sendErr(res, 400, 'Requested matchId teams do not match homeTeam/awayTeam.');
        return;
      }
      if (requestedLeague && normalizeName(explicitRow.league_name) !== normalizeName(requestedLeague)) {
        sendErr(res, 400, 'Requested matchId does not match the specified leagueName.');
        return;
      }
      const koMs = Date.parse(explicitRow.kickoff_at);
      if (requestedKickoff) {
        const reqKoMs = Date.parse(requestedKickoff);
        if (!Number.isFinite(reqKoMs) || !Number.isFinite(koMs) || Math.abs(koMs - reqKoMs) > 60_000) {
          sendErr(res, 400, 'Requested matchId kickoffAt does not match the stored fixture kickoff.');
          return;
        }
      }
      if (explicitRow.status !== 'prematch' || !Number.isFinite(koMs) || koMs <= nowMs) {
        sendErr(res, 400, 'New forecasts may only be associated with upcoming prematch fixtures.');
        return;
      }
      matchRow = explicitRow;
    } else {
      const leagueClause = requestedLeague ? 'AND LOWER(league_name) = LOWER(?)' : '';
      const queryArgs: string[] = [canonicalSport, homeNorm, awayNorm, nowIso];
      if (requestedLeague) queryArgs.push(requestedLeague);
      const candidates = db
        .prepare(
          `SELECT id, sport_id, league_name, home_team_norm, away_team_norm, kickoff_at, status, source_type
           FROM historical_matches
           WHERE source_type != 'demo'
             AND sport_id = ?
             AND home_team_norm = ?
             AND away_team_norm = ?
             AND status = 'prematch'
             AND kickoff_at > ?
             ${leagueClause}
           ORDER BY kickoff_at ASC
           LIMIT 5`
        )
        .all(...queryArgs) as Array<NonNullable<typeof matchRow>>;

      matchRow = candidates.find((c) => {
        const koMs = Date.parse(c.kickoff_at);
        if (!Number.isFinite(koMs) || koMs <= nowMs) return false;
        if (requestedKickoff) {
          const reqKoMs = Date.parse(requestedKickoff);
          if (!Number.isFinite(reqKoMs) || Math.abs(koMs - reqKoMs) > 60_000) return false;
        }
        return true;
      });
    }

    const pred = predictHistoricalMatchup({ sportId: canonicalSport, homeTeam, awayTeam, model: 'ensemble' });
    const dq = runDataQualityAudit({ saveReport: false });

    const weightsObj: Record<string, number> = {};
    for (const mb of pred.modelBreakdown) {
      weightsObj[mb.model] = Number((mb.weightPct / 100).toFixed(3));
    }

    const row = recordTrackedPrediction({
      matchId: matchRow?.id ?? null,
      sportId: canonicalSport,
      leagueName: matchRow?.league_name ?? (requestedLeague || null),
      homeTeam: pred.homeTeam,
      awayTeam: pred.awayTeam,
      kickoffAt: matchRow?.kickoff_at ?? null,
      predictedAt: nowIso,
      marketType: pred.probabilities.draw > 0 ? '1X2' : 'ML',
      probabilities: {
        home: pred.probabilities.home,
        draw: pred.probabilities.draw,
        away: pred.probabilities.away,
      },
      mostLikelyOutcome: pred.mostLikelyOutcome,
      modelsUsed: pred.modelBreakdown.map((m) => m.model),
      modelVersionTag: pred.modelVersionTag ?? 'unversioned-baseline',
      ensembleWeights: weightsObj,
      oddsSnapshot: pred.marketAverageImplied ? { ...pred.marketAverageImplied } : null,
      crystalbetOdds: pred.crystalbetImplied ? { ...pred.crystalbetImplied } : null,
      confidenceLevel: pred.confidenceAssessment?.level ?? (pred.confidence === 'Moderate' ? 'Medium' : pred.confidence),
      confidenceScore: pred.confidenceAssessment?.score ?? 50,
      confidenceFactors: pred.confidenceAssessment?.factors ?? [],
      dataQualityScore: dq.overallScore,
      sourceType: 'live_inference',
    });
    res.status(201).json({ ok: true, tracked: row, associatedMatchId: matchRow?.id ?? null });
  });

  app.post('/api/historical/predictions/settle', requireAdmin, smallJsonGuard, (_req, res) => {
    res.json(settleTrackedPredictions());
  });

  // ---------------- Hardening: Monitoring, Evaluation, Calibration, Risk, Drift & Quarantine ----------------
  app.get('/api/historical/monitoring', (req, res) => {
    const isAdmin = isAuthorizedAdmin(req);
    res.json(getMonitoringSnapshot({ includeSensitive: isAdmin }));
  });

  app.get('/api/historical/sources/reliability', (req, res) => {
    const isAdmin = isAuthorizedAdmin(req);
    res.json(getSourceReliabilityReport({ includeSensitive: isAdmin }));
  });

  app.get('/api/historical/predictions/evaluation', requireAdmin, (req, res) => {
    const sportId = safeText(req.query.sport, 40) || undefined;
    const leagueName = safeText(req.query.league, 120) || undefined;
    const marketType = safeText(req.query.market, 20) || undefined;
    res.json(evaluateTrackedPredictions({ sportId, leagueName, marketType }));
  });

  app.get('/api/historical/calibration/active', (req, res) => {
    const sportId = (safeText(req.query.sport, 40) || 'football').toLowerCase();
    const marketType = safeText(req.query.market, 20) || '1X2';
    const cal = getActiveCalibrator(sportId, marketType);
    if (!cal) {
      res.json({ status: 'unavailable', calibrator: null });
      return;
    }
    // Redact internal raw knot/parameter weights on public endpoint
    res.json({
      status: 'active',
      calibrator: {
        id: cal.id,
        sportId: cal.sportId,
        marketType: cal.marketType,
        method: cal.method,
        calSampleSize: cal.calSampleSize,
        valSampleSize: cal.valSampleSize,
        holdoutSampleSize: cal.holdoutSampleSize,
        rawValLogLoss: cal.rawValLogLoss,
        calValLogLoss: cal.calValLogLoss,
        rawHoldoutLogLoss: cal.rawHoldoutLogLoss,
        calHoldoutLogLoss: cal.calHoldoutLogLoss,
        rawHoldoutEce: cal.rawHoldoutEce,
        calHoldoutEce: cal.calHoldoutEce,
        createdAt: cal.createdAt,
      },
    });
  });

  app.post(
    '/api/historical/calibration/evaluate',
    calibrationRateLimit,
    mediumJsonGuard,
    (req, res, next) => {
      if (Boolean(req.body?.persistBest)) {
        requireAdmin(req, res, next);
        return;
      }
      next();
    },
    (req, res) => {
      const b = req.body ?? {};
      const sportId = (safeText(b.sportId, 40) || 'football').toLowerCase();
      if (!SPORT_SLUG_RE.test(sportId)) {
        sendErr(res, 400, 'Invalid sportId format.');
        return;
      }
      const marketType = safeText(b.marketType, 20) || '1X2';
      if (marketType !== '1X2' && marketType !== 'ML') {
        sendErr(res, 400, 'marketType must be 1X2 or ML.');
        return;
      }
      const parsePoints = (raw: unknown): CalibrationPoint[] | null => {
        if (!Array.isArray(raw) || raw.length > 5000) return null;
        const out: CalibrationPoint[] = [];
        for (const item of raw) {
          const p = Number(item?.prob);
          const y = Number(item?.outcome);
          if (!Number.isFinite(p) || p <= 0 || p >= 1 || (y !== 0 && y !== 1)) return null;
          out.push({ prob: p, outcome: y as 0 | 1 });
        }
        return out;
      };
      const calibrationTrainSlice = parsePoints(b.calibrationTrainSlice);
      const validationSlice = parsePoints(b.validationSlice);
      const holdoutSlice = parsePoints(b.holdoutSlice);
      if (!calibrationTrainSlice || !validationSlice || !holdoutSlice) {
        sendErr(
          res,
          400,
          'calibrationTrainSlice, validationSlice, and holdoutSlice must be arrays of { prob: (0,1), outcome: 0|1 } (max 5000 each).'
        );
        return;
      }
      res.json(
        evaluateAndCompareCalibrators({
          sportId,
          marketType,
          calibrationTrainSlice,
          validationSlice,
          holdoutSlice,
          persistBest: Boolean(b.persistBest),
        })
      );
    }
  );

  app.post('/api/historical/risk/analyze', riskRateLimit, smallJsonGuard, (req, res) => {
    const b = req.body ?? {};
    if (typeof b !== 'object' || Array.isArray(b)) {
      sendErr(res, 400, 'Request body must be a JSON object.');
      return;
    }
    const probability = Number(b.probability);
    const odds = Number(b.odds);
    const kellyMultiplier = b.kellyMultiplier !== undefined ? Number(b.kellyMultiplier) : undefined;
    const maxExposureCapPct = b.maxExposureCapPct !== undefined ? Number(b.maxExposureCapPct) : undefined;
    const bankrollUnits = b.bankrollUnits !== undefined ? Number(b.bankrollUnits) : undefined;
    const commissionPct = b.commissionPct !== undefined ? Number(b.commissionPct) : undefined;

    let risk;
    try {
      risk = computeRiskAnalytics({
        probability,
        odds,
        kellyMultiplier,
        maxExposureCapPct,
        bankrollUnits,
        commissionPct,
      });
    } catch (err) {
      if (err instanceof RangeError) {
        sendErr(res, 400, err.message);
        return;
      }
      sendErr(res, 400, 'Invalid risk analysis parameters.');
      return;
    }

    const includeDecision = b.sampleSize !== undefined && b.minTeamMatches !== undefined;
    let decision = null;
    if (includeDecision) {
      const sampleSize = Number(b.sampleSize);
      const minTeamMatches = Number(b.minTeamMatches);
      if (!Number.isFinite(sampleSize) || sampleSize < 0 || !Number.isFinite(minTeamMatches) || minTeamMatches < 0) {
        sendErr(res, 400, 'sampleSize and minTeamMatches must be non-negative finite numbers.');
        return;
      }
      decision = evaluateRecommendationDecision({
        sampleSize,
        minTeamMatches,
        modelAgreementPct: Number(b.modelAgreementPct ?? 60),
        dataQualityScore: Number(b.dataQualityScore ?? 60),
        calibrationEce: b.calibrationEce !== undefined && b.calibrationEce !== null ? Number(b.calibrationEce) : null,
        marketMarginPct: b.marketMarginPct !== undefined && b.marketMarginPct !== null ? Number(b.marketMarginPct) : null,
        oddsVerified: Boolean(b.oddsVerified),
        bayesianCredibleWidthPct: Number(b.bayesianCredibleWidthPct ?? 20),
        expectedValuePct: risk.expectedValuePct,
        liquidityScore: b.liquidityScore !== undefined && b.liquidityScore !== null ? Number(b.liquidityScore) : null,
      });
    }

    res.json({ risk, decision });
  });

  app.get('/api/historical/models/drift', (req, res) => {
    const isAdmin = isAuthorizedAdmin(req);
    const sportId = safeText(req.query.sport, 40) || undefined;
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 25));
    const events = sportId && sportId !== 'all'
      ? db
          .prepare(
            'SELECT id, sport_id, model_version_tag, status, baseline_log_loss, recent_log_loss, delta_log_loss, baseline_brier, recent_brier, psi_score, sample_size, detected_at FROM model_drift_events WHERE sport_id = ? ORDER BY detected_at DESC LIMIT ?'
          )
          .all(sportId, limit)
      : db
          .prepare(
            'SELECT id, sport_id, model_version_tag, status, baseline_log_loss, recent_log_loss, delta_log_loss, baseline_brier, recent_brier, psi_score, sample_size, detected_at FROM model_drift_events ORDER BY detected_at DESC LIMIT ?'
          )
          .all(limit);
    const rl = getRateLimiterStatus();
    res.json({
      rateLimiter: isAdmin
        ? rl
        : {
            mode: rl.mode,
            configured: rl.configured,
            healthy: rl.healthy,
            distributed: rl.distributed,
          },
      events,
    });
  });

  app.get('/api/historical/quarantine', requireAdmin, (req, res) => {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
    res.json({ items: listQuarantineItems(limit) });
  });

  app.post('/api/historical/quarantine/scan', requireAdmin, smallJsonGuard, (_req, res) => {
    res.json(runQuarantineScan());
  });

  app.post('/api/historical/quarantine/:id/resolve', requireAdmin, smallJsonGuard, (req, res) => {
    const id = safeText(req.params.id, 80);
    const note = safeText(req.body?.note, 240) || undefined;
    const result = resolveQuarantineItem(id, note);
    if (!result) {
      sendErr(res, 404, 'Quarantine item not found.');
      return;
    }
    res.json(result);
  });

  app.post('/api/historical/quarantine/:id/recheck', requireAdmin, smallJsonGuard, (req, res) => {
    const id = safeText(req.params.id, 80);
    const result = recheckQuarantineItem(id);
    if (!result.found) {
      sendErr(res, 404, 'Quarantine item not found.');
      return;
    }
    res.json(result);
  });

  // ---------------- Bet Selection & Intelligence Engine ----------------
  app.get('/api/bet-selection/dashboard', betSelectionReadLimit, (req, res) => {
    const sportId = safeText(req.query.sport, 40) || undefined;
    const marketType = safeText(req.query.market, 40) || undefined;
    res.json(getBetSelectionDashboard({ sportId, marketType }));
  });

  app.get('/api/bet-selection/records', betSelectionReadLimit, (req, res) => {
    const runId = safeText(req.query.runId, 80) || undefined;
    const decisionRaw = safeText(req.query.decision, 20).toUpperCase();
    const decision = decisionRaw === 'VALUE' || decisionRaw === 'WATCHLIST' || decisionRaw === 'NO BET' ? decisionRaw : 'ALL';
    const sportId = safeText(req.query.sport, 40) || undefined;
    const marketType = safeText(req.query.market, 40) || undefined;
    const dateIso = safeText(req.query.date, 20) || undefined;
    const settledOnly = req.query.settled === 'true' || req.query.settled === '1';
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 200));
    res.json({
      records: listBetSelectionRecords({ runId, decision, sportId, marketType, dateIso, settledOnly, limit }),
    });
  });

  app.get('/api/bet-selection/performance', betSelectionReadLimit, (req, res) => {
    const sportId = safeText(req.query.sport, 40) || undefined;
    const marketType = safeText(req.query.market, 40) || undefined;
    res.json(getBetSelectionPerformance({ sportId, marketType }));
  });

  app.get('/api/bet-selection/ranking-weights', betSelectionReadLimit, (_req, res) => {
    res.json({ weights: listSportRankingWeights() });
  });

  app.get('/api/bet-selection/risk-config', betSelectionReadLimit, (_req, res) => {
    res.json({ config: getRiskExposureConfig() });
  });

  app.post('/api/bet-selection/scan', requireAdmin, betSelectionScanLimit, smallJsonGuard, (req, res) => {
    const b = req.body ?? {};
    const sportRaw = safeText(b.sportId, 40) || 'all';
    if (sportRaw !== 'all' && !SPORT_SLUG_RE.test(sportRaw)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    try {
      const result = scanAndSelectBets({
        sportId: sportRaw,
        includeFinishedReplay: Boolean(b.includeFinishedReplay),
      });
      res.json(result);
    } catch {
      logSecurityEvent({
        eventType: 'api_error',
        endpoint: '/api/bet-selection/scan',
        method: 'POST',
        statusCode: 500,
        ip: req.ip || 'unknown',
        detail: 'scan_execution_error',
      });
      sendErr(res, 500, 'Bet selection scan failed.');
    }
  });

  app.post('/api/bet-selection/settle', requireAdmin, betSelectionScanLimit, smallJsonGuard, (req, res) => {
    const comm = req.body?.commissionPct !== undefined ? Number(req.body.commissionPct) : 0;
    try {
      const result = settleBetSelections({ commissionPct: comm });
      res.json(result);
    } catch (err) {
      if (err instanceof RangeError) {
        sendErr(res, 400, err.message);
        return;
      }
      sendErr(res, 500, 'Bet selection settlement failed.');
    }
  });

  app.post('/api/bet-selection/ranking-weights/learn', requireAdmin, betSelectionScanLimit, smallJsonGuard, (req, res) => {
    const sportRaw = safeText(req.body?.sportId, 40) || 'football';
    if (!SPORT_SLUG_RE.test(sportRaw)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    try {
      const result = learnSportRankingWeights({ sportId: sportRaw, persist: true });
      res.json(result);
    } catch {
      sendErr(res, 500, 'Failed to learn sport ranking weights.');
    }
  });

  app.put('/api/bet-selection/risk-config', requireAdmin, smallJsonGuard, (req, res) => {
    const b = req.body ?? {};
    const patch: Record<string, number> = {};
    const numericKeys = [
      'kellyMultiplier',
      'maxSelectionCapPct',
      'perMatchCapPct',
      'perMarketCapPct',
      'maxCorrelatedExposurePct',
      'dailyExposureCapPct',
      'minEdgePct',
      'minSampleSize',
      'minTeamMatches',
      'minDataQuality',
      'maxOddsAgeHours',
      'minModelAgreementPct',
    ];
    for (const k of numericKeys) {
      if (b[k] !== undefined) {
        const v = Number(b[k]);
        if (!Number.isFinite(v)) {
          sendErr(res, 400, `${k} must be a finite number.`);
          return;
        }
        patch[k] = v;
      }
    }
    try {
      const updated = updateRiskExposureConfig(patch);
      res.json({ config: updated });
    } catch (err) {
      if (err instanceof RangeError) {
        sendErr(res, 400, err.message);
        return;
      }
      sendErr(res, 400, 'Invalid risk exposure configuration.');
    }
  });

  // ---------------- Stage 2: Data Intelligence & Automated Pipeline ----------------
  app.get('/api/data-intel/dashboard', dataIntelReadLimit, (req, res) => {
    const sportRaw = req.query.sportId ? safeText(String(req.query.sportId), 40) : undefined;
    if (sportRaw && !SPORT_SLUG_RE.test(sportRaw)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    try {
      res.json(getDataIntelligenceDashboard({ sportId: sportRaw && sportRaw !== 'all' ? sportRaw : undefined }));
    } catch {
      sendErr(res, 500, 'Failed to build data intelligence dashboard.');
    }
  });

  app.get('/api/data-intel/odds-intelligence', dataIntelReadLimit, (req, res) => {
    const sportRaw = req.query.sportId ? safeText(String(req.query.sportId), 40) : undefined;
    const matchId = req.query.matchId ? safeText(String(req.query.matchId), 80) : undefined;
    const maxAgeRaw = req.query.maxOddsAgeHours !== undefined ? Number(req.query.maxOddsAgeHours) : 48;
    if (sportRaw && !SPORT_SLUG_RE.test(sportRaw)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    if (!Number.isFinite(maxAgeRaw) || maxAgeRaw < 1 || maxAgeRaw > 720) {
      sendErr(res, 400, 'maxOddsAgeHours must be between 1 and 720.');
      return;
    }
    try {
      res.json(
        analyzeOddsIntelligence({
          sportId: sportRaw && sportRaw !== 'all' ? sportRaw : undefined,
          matchId: matchId || undefined,
          maxOddsAgeHours: maxAgeRaw,
        })
      );
    } catch {
      sendErr(res, 500, 'Failed to compute odds intelligence report.');
    }
  });

  app.get('/api/data-intel/readiness', dataIntelReadLimit, (req, res) => {
    const sportRaw = req.query.sportId ? safeText(String(req.query.sportId), 40) : undefined;
    const marketRaw = req.query.marketType ? safeText(String(req.query.marketType), 40) : undefined;
    if (sportRaw && !SPORT_SLUG_RE.test(sportRaw)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    try {
      res.json({
        generatedAt: new Date().toISOString(),
        items: evaluateModelReadiness({
          sportId: sportRaw && sportRaw !== 'all' ? sportRaw : undefined,
          marketType: marketRaw || undefined,
        }),
      });
    } catch {
      sendErr(res, 500, 'Failed to evaluate model data readiness.');
    }
  });

  app.get('/api/data-intel/snapshots', dataIntelReadLimit, (req, res) => {
    const sportRaw = req.query.sportId ? safeText(String(req.query.sportId), 40) : undefined;
    const matchId = req.query.matchId ? safeText(String(req.query.matchId), 80) : undefined;
    const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : 50;
    if (sportRaw && !SPORT_SLUG_RE.test(sportRaw)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
    try {
      res.json({
        snapshots: listPredictionDataSnapshots({
          sportId: sportRaw && sportRaw !== 'all' ? sportRaw : undefined,
          matchId: matchId || undefined,
          limit,
        }),
      });
    } catch {
      sendErr(res, 500, 'Failed to load prediction data snapshots.');
    }
  });

  app.get('/api/data-intel/snapshots/:id', dataIntelReadLimit, (req, res) => {
    const id = safeText(String(req.params.id), 100);
    if (!id) {
      sendErr(res, 400, 'Invalid snapshot id.');
      return;
    }
    const snap = getPredictionDataSnapshot(id);
    if (!snap) {
      sendErr(res, 404, 'Prediction data snapshot not found.');
      return;
    }
    res.json({ snapshot: snap });
  });

  app.get('/api/data-intel/checkpoints', dataIntelReadLimit, (_req, res) => {
    try {
      res.json({ checkpoints: listSyncCheckpoints() });
    } catch {
      sendErr(res, 500, 'Failed to load sync checkpoints.');
    }
  });

  app.get('/api/data-intel/errors', requireAdmin, dataIntelReadLimit, (req, res) => {
    const providerId = req.query.providerId ? safeText(String(req.query.providerId), 60) : undefined;
    const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : 50;
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
    try {
      res.json({ errors: listProviderErrorLogs({ providerId: providerId || undefined, limit }) });
    } catch {
      sendErr(res, 500, 'Failed to load provider error history.');
    }
  });

  app.post('/api/data-intel/quarantine/auto', requireAdmin, dataIntelWriteLimit, smallJsonGuard, (req, res) => {
    const maxAgeRaw = req.body?.maxOddsAgeHours !== undefined ? Number(req.body.maxOddsAgeHours) : 72;
    if (!Number.isFinite(maxAgeRaw) || maxAgeRaw < 1 || maxAgeRaw > 720) {
      sendErr(res, 400, 'maxOddsAgeHours must be between 1 and 720.');
      return;
    }
    try {
      res.json(autoQuarantineLowQuality({ maxOddsAgeHours: maxAgeRaw }));
    } catch {
      sendErr(res, 500, 'Automatic quarantine scan failed.');
    }
  });

  app.post('/api/data-intel/pipeline/run', requireAdmin, dataIntelWriteLimit, smallJsonGuard, async (req, res) => {
    try {
      const result = await runAutomatedPipelineCycle({
        forceSync: Boolean(req.body?.forceSync),
        skipRemoteSync: Boolean(req.body?.skipRemoteSync),
      });
      res.json(result);
    } catch {
      sendErr(res, 500, 'Automated pipeline cycle failed.');
    }
  });

  // ---------------- Stage 3: Advanced Predictive Intelligence & Simulation Engine ----------------
  app.get('/api/stage3/models', dataIntelReadLimit, (req, res) => {
    const sportRaw = req.query.sportId ? safeText(String(req.query.sportId), 40) : undefined;
    if (sportRaw && !SPORT_SLUG_RE.test(sportRaw)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    if (sportRaw && sportRaw !== 'all') {
      res.json({ sportId: sportRaw, models: getSupportedModelsForSport(sportRaw) });
      return;
    }
    res.json({
      sports: {
        football: getSupportedModelsForSport('football'),
        basketball: getSupportedModelsForSport('basketball'),
        tennis: getSupportedModelsForSport('tennis'),
        hockey: getSupportedModelsForSport('hockey'),
      },
    });
  });

  app.post('/api/stage3/features', dataIntelReadLimit, smallJsonGuard, (req, res) => {
    const sportRaw = safeText(req.body?.sportId, 40) || 'football';
    const homeTeam = safeText(req.body?.homeTeam, 100);
    const awayTeam = safeText(req.body?.awayTeam, 100);
    const asOfTime = req.body?.asOfTime ? safeText(String(req.body.asOfTime), 40) : undefined;
    if (!SPORT_SLUG_RE.test(sportRaw) || !homeTeam || !awayTeam) {
      sendErr(res, 400, 'Valid sportId, homeTeam, and awayTeam are required.');
      return;
    }
    try {
      res.json(
        buildMatchFeatures({
          sportId: sportRaw,
          homeTeam,
          awayTeam,
          asOfTime,
          matchId: req.body?.matchId ? safeText(String(req.body.matchId), 80) : null,
          leagueName: req.body?.leagueName ? safeText(String(req.body.leagueName), 120) : null,
          round: req.body?.round ? safeText(String(req.body.round), 80) : null,
          persistSnapshot: Boolean(req.body?.persistSnapshot),
        })
      );
    } catch {
      sendErr(res, 500, 'Feature extraction failed.');
    }
  });

  app.post('/api/stage3/simulate', dataIntelWriteLimit, smallJsonGuard, (req, res) => {
    const sportRaw = safeText(req.body?.sportId, 40) || 'football';
    const homeTeam = safeText(req.body?.homeTeam, 100);
    const awayTeam = safeText(req.body?.awayTeam, 100);
    const countRaw = req.body?.simulationCount !== undefined ? Number(req.body.simulationCount) : 5000;
    const seedRaw = req.body?.randomSeed !== undefined ? Number(req.body.randomSeed) : 20260301;
    if (!SPORT_SLUG_RE.test(sportRaw) || !homeTeam || !awayTeam) {
      sendErr(res, 400, 'Valid sportId, homeTeam, and awayTeam are required.');
      return;
    }
    if (!Number.isFinite(countRaw) || countRaw < 200 || countRaw > 100_000) {
      sendErr(res, 400, 'simulationCount must be between 200 and 100000.');
      return;
    }
    if (!Number.isFinite(seedRaw)) {
      sendErr(res, 400, 'randomSeed must be a finite integer.');
      return;
    }
    try {
      res.json(
        runMonteCarloSimulation({
          sportId: sportRaw,
          homeTeam,
          awayTeam,
          matchId: req.body?.matchId ? safeText(String(req.body.matchId), 80) : null,
          simulationCount: Math.floor(countRaw),
          randomSeed: Math.floor(seedRaw),
          bestOfSets: req.body?.bestOfSets === 5 ? 5 : 3,
          asOfTime: req.body?.asOfTime ? safeText(String(req.body.asOfTime), 40) : undefined,
          persist: req.body?.persist !== false,
        })
      );
    } catch {
      sendErr(res, 500, 'Monte Carlo simulation failed.');
    }
  });

  app.get('/api/stage3/simulations', dataIntelReadLimit, (req, res) => {
    const sportRaw = req.query.sportId ? safeText(String(req.query.sportId), 40) : undefined;
    const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : 20;
    if (sportRaw && !SPORT_SLUG_RE.test(sportRaw)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(100, Math.floor(limitRaw))) : 20;
    try {
      res.json({ simulations: listMonteCarloSimulations({ sportId: sportRaw && sportRaw !== 'all' ? sportRaw : undefined, limit }) });
    } catch {
      sendErr(res, 500, 'Failed to load Monte Carlo simulation history.');
    }
  });

  app.post('/api/stage3/uncertainty', dataIntelReadLimit, smallJsonGuard, (req, res) => {
    const sportRaw = safeText(req.body?.sportId, 40) || 'football';
    const homeTeam = safeText(req.body?.homeTeam, 100);
    const awayTeam = safeText(req.body?.awayTeam, 100);
    if (!SPORT_SLUG_RE.test(sportRaw) || !homeTeam || !awayTeam) {
      sendErr(res, 400, 'Valid sportId, homeTeam, and awayTeam are required.');
      return;
    }
    try {
      const out = evaluateSportSpecificModels({ sportId: sportRaw, homeTeam, awayTeam });
      const active = out.models.filter((m) => m.available && m.modelId !== 'first_half_model');
      const avgH = active.reduce((s, m) => s + m.probabilities.home, 0) / Math.max(1, active.length);
      const avgD = active.reduce((s, m) => s + m.probabilities.draw, 0) / Math.max(1, active.length);
      const avgA = active.reduce((s, m) => s + m.probabilities.away, 0) / Math.max(1, active.length);
      const dq = runDataQualityAudit({ saveReport: false });
      const uncertainty = computePredictionUncertainty({
        models: active,
        ensembleProbs: { home: avgH, draw: avgD, away: avgA },
        sportSampleSize: out.sampleSize,
        minTeamMatches: out.minTeamMatches,
        dataQualityScore: dq.overallScore,
        missingFeatureCount: out.features.provenance.missingFeatureCount,
        isThreeWay: out.isThreeWay,
      });
      res.json({ sportId: out.sportId, models: out.models, parameters: out.parameters, uncertainty });
    } catch {
      sendErr(res, 500, 'Uncertainty evaluation failed.');
    }
  });

  app.post('/api/stage3/market-intelligence', dataIntelReadLimit, smallJsonGuard, (req, res) => {
    const sportRaw = safeText(req.body?.sportId, 40) || 'football';
    const homeTeam = safeText(req.body?.homeTeam, 100);
    const awayTeam = safeText(req.body?.awayTeam, 100);
    if (!SPORT_SLUG_RE.test(sportRaw) || !homeTeam || !awayTeam) {
      sendErr(res, 400, 'Valid sportId, homeTeam, and awayTeam are required.');
      return;
    }
    try {
      res.json(
        evaluateFixtureMarketIntelligence({
          sportId: sportRaw,
          homeTeam,
          awayTeam,
          matchId: req.body?.matchId ? safeText(String(req.body.matchId), 80) : null,
        })
      );
    } catch {
      sendErr(res, 500, 'Market intelligence evaluation failed.');
    }
  });

  app.get('/api/stage3/tournaments', dataIntelReadLimit, (req, res) => {
    const sportRaw = req.query.sportId ? safeText(String(req.query.sportId), 40) : undefined;
    const limitRaw = req.query.limit !== undefined ? Number(req.query.limit) : 15;
    if (sportRaw && !SPORT_SLUG_RE.test(sportRaw)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(50, Math.floor(limitRaw))) : 15;
    try {
      res.json({ tournaments: listModelTournaments({ sportId: sportRaw && sportRaw !== 'all' ? sportRaw : undefined, limit }) });
    } catch {
      sendErr(res, 500, 'Failed to load model tournament history.');
    }
  });

  app.post('/api/stage3/tournament/run', requireAdmin, dataIntelWriteLimit, smallJsonGuard, (req, res) => {
    const sportRaw = safeText(req.body?.sportId, 40) || 'football';
    if (!SPORT_SLUG_RE.test(sportRaw)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    const parseOptMin = (v: unknown, def: number) => {
      if (v === undefined) return def;
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(20, Math.min(5000, Math.floor(n))) : NaN;
    };
    const minTrainSize = parseOptMin(req.body?.minTrainSize, 40);
    const minValSize = parseOptMin(req.body?.minValSize, 30);
    const minHoldoutSize = parseOptMin(req.body?.minHoldoutSize, 30);
    if (Number.isNaN(minTrainSize) || Number.isNaN(minValSize) || Number.isNaN(minHoldoutSize)) {
      sendErr(res, 400, 'minTrainSize, minValSize, and minHoldoutSize must be finite integers >= 20.');
      return;
    }
    try {
      res.json(
        runModelTournament({
          sportId: sportRaw,
          marketType: req.body?.marketType ? safeText(String(req.body.marketType), 40) : undefined,
          minSample: req.body?.minSample !== undefined ? Number(req.body.minSample) : undefined,
          minTrainSize,
          minValSize,
          minHoldoutSize,
          persist: true,
        })
      );
    } catch {
      sendErr(res, 500, 'Model tournament run failed.');
    }
  });

  app.post('/api/stage3/calibration/evaluate', requireAdmin, dataIntelWriteLimit, smallJsonGuard, (req, res) => {
    const sportRaw = safeText(req.body?.sportId, 40) || 'football';
    if (!SPORT_SLUG_RE.test(sportRaw)) {
      sendErr(res, 400, 'Invalid sportId format.');
      return;
    }
    try {
      // Load real settled prediction_tracking points strictly for this sport (never synthetic data)
      const rows = db
        .prepare(`
          SELECT probabilities_json, actual_outcome
          FROM prediction_tracking
          WHERE sport_id = ? AND settled_at IS NOT NULL AND actual_outcome IS NOT NULL
          ORDER BY predicted_at ASC
        `)
        .all(sportRaw) as Array<{ probabilities_json: string; actual_outcome: string }>;
      const pts: CalibrationPoint[] = [];
      for (const r of rows) {
        try {
          const p = JSON.parse(r.probabilities_json) as { home?: number };
          const h = typeof p.home === 'number' ? (p.home > 1 ? p.home / 100 : p.home) : NaN;
          if (Number.isFinite(h) && h > 0 && h < 1) {
            pts.push({ prob: h, outcome: r.actual_outcome === 'home' ? 1 : 0 });
          }
        } catch {
          // skip malformed
        }
      }
      res.json(evaluateStage3Calibration({ sportId: sportRaw, subgroupPoints: pts, persist: true }));
    } catch {
      sendErr(res, 500, 'Stage 3 calibration evaluation failed.');
    }
  });
}
