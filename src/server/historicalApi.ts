import { timingSafeEqual } from 'node:crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import {
  db,
  dbPath,
  getAdminAuthStatus,
  hashPassword,
  isValidIsoDate,
  issueSessionToken,
  normalizeName,
  requireAdmin,
  safeText,
  verifyPassword,
} from './db.ts';
import { getAppliedMigrations } from './migrations.ts';
import { upsertHistoricalMatch, upsertOddsWithSnapshot } from './providers.ts';
import { runAllHealthChecks, runProviderSync, setProviderSchedule } from './scheduler.ts';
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

function createRateLimiter(bucketName: string, maxRequests: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  const MAX_KEYS = 5000;
  return (req: Request, res: Response, next: NextFunction) => {
    const now = Date.now();
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${bucketName}:${ip}`;
    const prev = hits.get(key) ?? [];
    const fresh = prev.filter((ts) => now - ts < windowMs);
    if (fresh.length >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - fresh[0])) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      sendErr(res, 429, 'Too many requests. Please slow down and try again.');
      return;
    }
    fresh.push(now);
    hits.set(key, fresh);
    if (hits.size > MAX_KEYS) {
      const oldestKey = hits.keys().next().value;
      if (oldestKey) hits.delete(oldestKey);
    }
    next();
  };
}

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

const authRateLimit = createRateLimiter('admin-auth', 12, 60_000);
const compareRateLimit = createRateLimiter('models-compare', 30, 60_000);
const predictRateLimit = createRateLimiter('models-predict', 60, 60_000);
const backtestRateLimit = createRateLimiter('backtest-run', 20, 60_000);
const smallJsonGuard = limitPayloadBytes(16_384);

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
      databasePath: dbPath,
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
               (SELECT COALESCE(ho.closing_home, ho.current_home, ho.opening_home) FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 1 AND ho.market_type = '1X2' LIMIT 1) AS cb_home,
               (SELECT COALESCE(ho.closing_draw, ho.current_draw, ho.opening_draw) FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 1 AND ho.market_type = '1X2' LIMIT 1) AS cb_draw,
               (SELECT COALESCE(ho.closing_away, ho.current_away, ho.opening_away) FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 1 AND ho.market_type = '1X2' LIMIT 1) AS cb_away,
               (SELECT COALESCE(ho.closing_home, ho.current_home, ho.opening_home) FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 0 AND ho.market_type = '1X2' LIMIT 1) AS bench_home,
               (SELECT COALESCE(ho.closing_draw, ho.current_draw, ho.opening_draw) FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 0 AND ho.market_type = '1X2' LIMIT 1) AS bench_draw,
               (SELECT COALESCE(ho.closing_away, ho.current_away, ho.opening_away) FROM historical_odds ho WHERE ho.match_id = hm.id AND ho.is_crystalbet = 0 AND ho.market_type = '1X2' LIMIT 1) AS bench_away,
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
      const refH = (r.closing_home ?? r.current_home ?? r.opening_home) as number | null;
      const refD = (r.closing_draw ?? r.current_draw ?? r.opening_draw) as number | null;
      const refA = (r.closing_away ?? r.current_away ?? r.opening_away) as number | null;
      const openH = r.opening_home as number | null;
      const calc = computeOddsImpliedAndMargin(refH, refD, refA);
      const driftHomePct =
        openH && refH && openH > 1 ? Number((((refH - openH) / openH) * 100).toFixed(2)) : null;

      return {
        ...r,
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
    const sportId = safeText(b.sportId, 40) || 'football';
    const leagueName = safeText(b.leagueName, 120) || undefined;
    const dateFrom = safeText(b.dateFrom, 20) || undefined;
    const dateTo = safeText(b.dateTo, 20) || undefined;
    const modelName: ModelName = VALID_MODELS.includes(b.modelName) ? b.modelName : 'ensemble';
    const splitPolicy = b.splitPolicy === 'chronological_split' ? 'chronological_split' : 'walk_forward';
    const bookmakerScope =
      b.bookmakerScope === 'crystalbet' || b.bookmakerScope === 'benchmark'
        ? b.bookmakerScope
        : 'all';
    const minEdgePct = Number.isFinite(Number(b.minEdgePct)) ? Number(b.minEdgePct) : 3;

    const report = runBacktestEvaluation({
      sportId,
      leagueName: leagueName === 'all' ? undefined : leagueName,
      dateFrom,
      dateTo,
      modelName,
      splitPolicy,
      bookmakerScope,
      minEdgePct,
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

  app.get('/api/historical/backtest/rolling', (req, res) => {
    const sportId = safeText(req.query.sport, 40) || 'football';
    const leagueName = safeText(req.query.league, 120) || undefined;
    const folds = Number(req.query.folds) || 4;
    res.json(runRollingTimeSeriesCV({ sportId, leagueName: leagueName === 'all' ? undefined : leagueName, folds }));
  });

  // ---------------- Model Registry, Controlled Retraining & Rollback ----------------
  app.get('/api/historical/models/versions', (req, res) => {
    const sportId = safeText(req.query.sport, 40) || undefined;
    const marketType = safeText(req.query.market, 20) || undefined;
    res.json({ versions: listModelVersions(sportId, marketType) });
  });

  app.post('/api/historical/models/retrain', requireAdmin, (req, res) => {
    const sportId = safeText(req.body?.sportId, 40) || 'football';
    const leagueName = safeText(req.body?.leagueName, 120) || undefined;
    try {
      res.json(retrainAndPromoteModel({ sportId, leagueName: leagueName === 'all' ? undefined : leagueName }));
    } catch (err) {
      sendErr(res, 400, err instanceof Error ? err.message : 'Controlled retraining failed.');
    }
  });

  app.post('/api/historical/models/rollback', requireAdmin, (req, res) => {
    const versionId = safeText(req.body?.versionId, 80);
    if (!versionId) {
      sendErr(res, 400, 'versionId is required.');
      return;
    }
    try {
      res.json({ ok: true, version: rollbackModelVersion(versionId) });
    } catch (err) {
      sendErr(res, 404, err instanceof Error ? err.message : 'Rollback failed.');
    }
  });

  // ---------------- Immutable Prediction Tracking & Settlement (Admin Protected) ----------------
  app.get('/api/historical/predictions/tracked', requireAdmin, (req, res) => {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 60));
    res.json(listTrackedPredictions(limit));
  });

  app.post('/api/historical/predictions/track', requireAdmin, (req, res) => {
    const b = req.body ?? {};
    const sportId = safeText(b.sportId, 40) || 'football';
    const homeTeam = safeText(b.homeTeam, 120);
    const awayTeam = safeText(b.awayTeam, 120);
    if (!homeTeam || !awayTeam) {
      sendErr(res, 400, 'homeTeam and awayTeam are required.');
      return;
    }
    const canonicalSport = sportId.toLowerCase() === 'ice-hockey' ? 'hockey' : sportId.toLowerCase();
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
      const koMs = Date.parse(explicitRow.kickoff_at);
      if (explicitRow.status !== 'prematch' || !Number.isFinite(koMs) || koMs <= nowMs) {
        sendErr(res, 400, 'New forecasts may only be associated with upcoming prematch fixtures.');
        return;
      }
      matchRow = explicitRow;
    } else {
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
           ORDER BY kickoff_at ASC
           LIMIT 5`
        )
        .all(canonicalSport, homeNorm, awayNorm, nowIso) as Array<NonNullable<typeof matchRow>>;

      matchRow = candidates.find((c) => {
        const koMs = Date.parse(c.kickoff_at);
        return Number.isFinite(koMs) && koMs > nowMs;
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
      leagueName: matchRow?.league_name ?? (safeText(b.leagueName, 120) || null),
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

  app.post('/api/historical/predictions/settle', requireAdmin, (_req, res) => {
    res.json(settleTrackedPredictions());
  });
}
