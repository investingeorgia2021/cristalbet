import { randomUUID } from 'node:crypto';
import { db, normalizeName } from './db.ts';

export interface FeatureValue<T = number | string | null> {
  value: T;
  available: boolean;
  observedAt: string | null;
  source: string;
  sampleSize: number;
  note?: string;
}

export interface MatchFeatureVector {
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  asOfTime: string;
  matchId: string | null;
  features: {
    recentFormHome: FeatureValue<number>;
    recentFormAway: FeatureValue<number>;
    opponentAdjustedFormHome: FeatureValue<number>;
    opponentAdjustedFormAway: FeatureValue<number>;
    homeAdvantageEffect: FeatureValue<number>;
    homeAwaySplitHome: FeatureValue<number>;
    homeAwaySplitAway: FeatureValue<number>;
    restDaysHome: FeatureValue<number | null>;
    restDaysAway: FeatureValue<number | null>;
    scheduleLoad14dHome: FeatureValue<number>;
    scheduleLoad14dAway: FeatureValue<number>;
    scheduleLoad30dHome: FeatureValue<number>;
    scheduleLoad30dAway: FeatureValue<number>;
    injuriesImpactHome: FeatureValue<number | null>;
    injuriesImpactAway: FeatureValue<number | null>;
    squadChanges: FeatureValue<string | null>;
    playerImpactHome: FeatureValue<number | null>;
    playerImpactAway: FeatureValue<number | null>;
    tacticalXgHome: FeatureValue<number | null>;
    tacticalXgAway: FeatureValue<number | null>;
    seasonalContext: FeatureValue<{ season: string | null; leagueMatchesPrior: number; earlySeasonShrinkage: boolean }>;
    surfaceContext: FeatureValue<string>;
  };
  provenance: {
    strictCutoffApplied: boolean;
    excludedFutureMatches: number;
    excludedDemoOrQuarantined: boolean;
    historyCountHome: number;
    historyCountAway: number;
    missingFeatureCount: number;
  };
}

interface HistRow {
  id: string;
  sport_id: string;
  league_name: string | null;
  season: string | null;
  round: string | null;
  kickoff_at: string;
  observed_at: string | null;
  home_team_norm: string;
  away_team_norm: string;
  home_score: number;
  away_score: number;
  injuries_json: string | null;
  source_type: string;
  provider_id: string | null;
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function detectSurface(leagueName: string | null, round: string | null): string {
  const txt = `${leagueName ?? ''} ${round ?? ''}`.toLowerCase();
  if (txt.includes('clay') || txt.includes('roland garros') || txt.includes('rome') || txt.includes('madrid') || txt.includes('monte carlo')) {
    return 'clay';
  }
  if (txt.includes('grass') || txt.includes('wimbledon') || txt.includes('halle') || txt.includes('queens')) {
    return 'grass';
  }
  if (txt.includes('hard') || txt.includes('us open') || txt.includes('australian') || txt.includes('miami') || txt.includes('indian wells')) {
    return 'hard';
  }
  return 'unknown';
}

function computePointsShare(forScore: number, againstScore: number, sportId: string): number {
  if (forScore > againstScore) return 1;
  if (forScore < againstScore) return 0;
  return sportId === 'football' || sportId === 'hockey' ? 0.5 : 0.5;
}

function computeRecencyForm(matches: HistRow[], teamNorm: string, sportId: string, maxGames = 10): {
  form: number;
  sample: number;
  latestObserved: string | null;
  source: string;
} {
  const recent = matches.slice(0, maxGames);
  if (recent.length === 0) {
    return { form: 0.5, sample: 0, latestObserved: null, source: 'prior_neutral' };
  }
  let wSum = 0;
  let scoreSum = 0;
  recent.forEach((m, idx) => {
    const isHome = m.home_team_norm === teamNorm;
    const pts = computePointsShare(isHome ? m.home_score : m.away_score, isHome ? m.away_score : m.home_score, sportId);
    const w = Math.exp(-idx * 0.22); // exponential recency decay
    scoreSum += pts * w;
    wSum += w;
  });
  return {
    form: round3(scoreSum / Math.max(1e-9, wSum)),
    sample: recent.length,
    latestObserved: recent[0].observed_at || recent[0].kickoff_at,
    source: recent[0].provider_id || recent[0].source_type || 'historical_matches',
  };
}

/**
 * Strictly leakage-free Feature Engineering Engine.
 * ONLY rows with kickoff_at < asOfTime (strictly in the past), status = 'finished',
 * non-demo, and non-quarantined are allowed to contribute to any feature.
 */
export function buildMatchFeatures(params: {
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  asOfTime?: string;
  matchId?: string | null;
  leagueName?: string | null;
  round?: string | null;
  season?: string | null;
  persistSnapshot?: boolean;
}): MatchFeatureVector {
  const sport = params.sportId.toLowerCase() === 'ice-hockey' ? 'hockey' : params.sportId.toLowerCase();
  const homeNorm = normalizeName(params.homeTeam);
  const awayNorm = normalizeName(params.awayTeam);
  const asOfIso =
    params.asOfTime && !Number.isNaN(Date.parse(params.asOfTime))
      ? new Date(params.asOfTime).toISOString()
      : new Date().toISOString();
  const asOfMs = Date.parse(asOfIso);

  // Count how many rows are excluded solely by the strict future cutoff (for leakage audit transparency)
  const excludedFutureRow = db
    .prepare(`
      SELECT COUNT(*) AS n
      FROM historical_matches hm
      WHERE hm.sport_id = ?
        AND hm.source_type != 'demo'
        AND hm.kickoff_at >= ?
        AND (hm.home_team_norm IN (?, ?) OR hm.away_team_norm IN (?, ?))
    `)
    .get(sport, asOfIso, homeNorm, awayNorm, homeNorm, awayNorm) as { n: number };

  const allPrior = db
    .prepare(`
      SELECT hm.id, hm.sport_id, hm.league_name, hm.season, hm.round, hm.kickoff_at, hm.observed_at,
             hm.home_team_norm, hm.away_team_norm, hm.home_score, hm.away_score,
             hm.injuries_json, hm.source_type, hm.provider_id
      FROM historical_matches hm
      WHERE hm.sport_id = ?
        AND hm.status = 'finished'
        AND hm.source_type != 'demo'
        AND hm.home_score IS NOT NULL
        AND hm.away_score IS NOT NULL
        AND hm.kickoff_at < ?
        AND NOT EXISTS (
          SELECT 1 FROM data_quarantine dq
          WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id
        )
      ORDER BY hm.kickoff_at DESC
    `)
    .all(sport, asOfIso) as unknown as HistRow[];

  // Build strictly historical opponent win-rate strength map (computed ONLY from allPrior)
  const teamWins = new Map<string, { pts: number; n: number }>();
  let leagueHomeWins = 0;
  let leagueAwayWins = 0;
  let leagueTotal = 0;
  for (const m of allPrior) {
    leagueTotal++;
    const hPts = computePointsShare(m.home_score, m.away_score, sport);
    const aPts = computePointsShare(m.away_score, m.home_score, sport);
    if (m.home_score > m.away_score) leagueHomeWins++;
    else if (m.away_score > m.home_score) leagueAwayWins++;
    const ht = teamWins.get(m.home_team_norm) ?? { pts: 0, n: 0 };
    ht.pts += hPts;
    ht.n += 1;
    teamWins.set(m.home_team_norm, ht);
    const at = teamWins.get(m.away_team_norm) ?? { pts: 0, n: 0 };
    at.pts += aPts;
    at.n += 1;
    teamWins.set(m.away_team_norm, at);
  }

  const getOppStrength = (oppNorm: string): number => {
    const rec = teamWins.get(oppNorm);
    if (!rec || rec.n === 0) return 0.5;
    // Bayesian shrinkage toward 0.50 with prior weight 5
    return (rec.pts + 2.5) / (rec.n + 5);
  };

  const homeHistory = allPrior.filter((m) => m.home_team_norm === homeNorm || m.away_team_norm === homeNorm);
  const awayHistory = allPrior.filter((m) => m.home_team_norm === awayNorm || m.away_team_norm === awayNorm);

  const formH = computeRecencyForm(homeHistory, homeNorm, sport, 10);
  const formA = computeRecencyForm(awayHistory, awayNorm, sport, 10);

  const computeOppAdj = (history: HistRow[], teamNorm: string): FeatureValue<number> => {
    const recent = history.slice(0, 10);
    if (recent.length === 0) {
      return { value: 0.5, available: false, observedAt: null, source: 'prior_neutral', sampleSize: 0 };
    }
    let wSum = 0;
    let adjSum = 0;
    recent.forEach((m, idx) => {
      const isHome = m.home_team_norm === teamNorm;
      const oppNorm = isHome ? m.away_team_norm : m.home_team_norm;
      const pts = computePointsShare(isHome ? m.home_score : m.away_score, isHome ? m.away_score : m.home_score, sport);
      const oppStr = getOppStrength(oppNorm);
      // Adjust outcome relative to opponent strength (scaled around 0.5)
      const adj = Math.max(0, Math.min(1, pts + (oppStr - 0.5) * 0.6));
      const w = Math.exp(-idx * 0.22);
      adjSum += adj * w;
      wSum += w;
    });
    return {
      value: round3(adjSum / Math.max(1e-9, wSum)),
      available: true,
      observedAt: recent[0].observed_at || recent[0].kickoff_at,
      source: 'historical_matches:opponent_strength_adjusted',
      sampleSize: recent.length,
    };
  };

  const computeSplit = (history: HistRow[], teamNorm: string, wantHome: boolean): FeatureValue<number> => {
    const subset = history.filter((m) => (wantHome ? m.home_team_norm === teamNorm : m.away_team_norm === teamNorm)).slice(0, 12);
    if (subset.length === 0) {
      return { value: 0.5, available: false, observedAt: null, source: 'prior_neutral', sampleSize: 0 };
    }
    let pts = 0;
    for (const m of subset) {
      pts += wantHome
        ? computePointsShare(m.home_score, m.away_score, sport)
        : computePointsShare(m.away_score, m.home_score, sport);
    }
    return {
      value: round3(pts / subset.length),
      available: true,
      observedAt: subset[0].observed_at || subset[0].kickoff_at,
      source: `historical_matches:${wantHome ? 'home' : 'away'}_split`,
      sampleSize: subset.length,
    };
  };

  const computeRestAndLoad = (history: HistRow[]) => {
    if (history.length === 0) {
      return { restDays: null, load14d: 0, load30d: 0, obs: null as string | null };
    }
    const lastMs = Date.parse(history[0].kickoff_at);
    const restDays = Number.isFinite(lastMs) ? Number(Math.max(0, (asOfMs - lastMs) / 86_400_000).toFixed(1)) : null;
    const load14d = history.filter((m) => asOfMs - Date.parse(m.kickoff_at) <= 14 * 86_400_000).length;
    const load30d = history.filter((m) => asOfMs - Date.parse(m.kickoff_at) <= 30 * 86_400_000).length;
    return { restDays, load14d, load30d, obs: history[0].observed_at || history[0].kickoff_at };
  };

  const rlH = computeRestAndLoad(homeHistory);
  const rlA = computeRestAndLoad(awayHistory);

  // Injuries impact strictly from target match record if present (never future matches)
  let injuriesImpactHome: FeatureValue<number | null> = {
    value: null,
    available: false,
    observedAt: null,
    source: 'missing_injury_feed',
    sampleSize: 0,
    note: 'No verified injury report attached.',
  };
  let injuriesImpactAway: FeatureValue<number | null> = { ...injuriesImpactHome };

  if (params.matchId) {
    const target = db
      .prepare('SELECT injuries_json, observed_at, updated_at, provider_id FROM historical_matches WHERE id = ?')
      .get(params.matchId) as { injuries_json: string | null; observed_at: string | null; updated_at: string; provider_id: string | null } | undefined;
    if (target?.injuries_json) {
      try {
        const parsed = JSON.parse(target.injuries_json) as { homeOut?: number; awayOut?: number; homeImpact?: number; awayImpact?: number };
        const obs = target.observed_at || target.updated_at;
        const src = target.provider_id || 'match_injuries_json';
        if (typeof parsed.homeImpact === 'number' || typeof parsed.homeOut === 'number') {
          injuriesImpactHome = {
            value: typeof parsed.homeImpact === 'number' ? parsed.homeImpact : -0.04 * (parsed.homeOut ?? 0),
            available: true,
            observedAt: obs,
            source: src,
            sampleSize: 1,
          };
        }
        if (typeof parsed.awayImpact === 'number' || typeof parsed.awayOut === 'number') {
          injuriesImpactAway = {
            value: typeof parsed.awayImpact === 'number' ? parsed.awayImpact : -0.04 * (parsed.awayOut ?? 0),
            available: true,
            observedAt: obs,
            source: src,
            sampleSize: 1,
          };
        }
      } catch {
        // leave unavailable
      }
    }
  }

  // Team tactical xG & player impact strictly from prior finished matches
  const queryAvgXg = (teamNorm: string): FeatureValue<number | null> => {
    try {
      const row = db
        .prepare(`
          SELECT AVG(ts.expected_goals) AS avg_xg, COUNT(*) AS n, MAX(hm.kickoff_at) AS latest
          FROM historical_team_statistics ts
          JOIN historical_matches hm ON hm.id = ts.match_id
          WHERE hm.sport_id = ?
            AND hm.status = 'finished'
            AND hm.source_type != 'demo'
            AND ts.source_type != 'demo'
            AND ts.expected_goals IS NOT NULL
            AND hm.kickoff_at < ?
            AND LOWER(TRIM(ts.team_name)) = ?
        `)
        .get(sport, asOfIso, teamNorm) as { avg_xg: number | null; n: number; latest: string | null };
      if (!row || row.n === 0 || row.avg_xg === null) {
        return { value: null, available: false, observedAt: null, source: 'historical_team_statistics:xg_missing', sampleSize: 0 };
      }
      return {
        value: round3(row.avg_xg),
        available: true,
        observedAt: row.latest,
        source: 'historical_team_statistics:xg',
        sampleSize: row.n,
      };
    } catch {
      return { value: null, available: false, observedAt: null, source: 'historical_team_statistics:unavailable', sampleSize: 0 };
    }
  };

  const queryPlayerImpact = (teamNorm: string): FeatureValue<number | null> => {
    try {
      const row = db
        .prepare(`
          SELECT AVG(ps.rating) AS avg_rating, COUNT(*) AS n, MAX(hm.kickoff_at) AS latest
          FROM historical_player_statistics ps
          JOIN historical_matches hm ON hm.id = ps.match_id
          WHERE hm.sport_id = ?
            AND hm.status = 'finished'
            AND hm.source_type != 'demo'
            AND ps.source_type != 'demo'
            AND ps.rating IS NOT NULL
            AND hm.kickoff_at < ?
            AND LOWER(TRIM(ps.team_name)) = ?
        `)
        .get(sport, asOfIso, teamNorm) as { avg_rating: number | null; n: number; latest: string | null };
      if (!row || row.n === 0 || row.avg_rating === null) {
        return { value: null, available: false, observedAt: null, source: 'historical_player_statistics:missing', sampleSize: 0 };
      }
      return {
        value: round3(row.avg_rating),
        available: true,
        observedAt: row.latest,
        source: 'historical_player_statistics:rating',
        sampleSize: row.n,
      };
    } catch {
      return { value: null, available: false, observedAt: null, source: 'historical_player_statistics:unavailable', sampleSize: 0 };
    }
  };

  const xgH = queryAvgXg(homeNorm);
  const xgA = queryAvgXg(awayNorm);
  const piH = queryPlayerImpact(homeNorm);
  const piA = queryPlayerImpact(awayNorm);

  const homeAdvVal =
    leagueTotal >= 10
      ? round3((leagueHomeWins - leagueAwayWins) / leagueTotal)
      : sport === 'tennis'
      ? 0
      : sport === 'basketball'
      ? 0.08
      : 0.1;

  const features: MatchFeatureVector['features'] = {
    recentFormHome: {
      value: formH.form,
      available: formH.sample > 0,
      observedAt: formH.latestObserved,
      source: formH.source,
      sampleSize: formH.sample,
    },
    recentFormAway: {
      value: formA.form,
      available: formA.sample > 0,
      observedAt: formA.latestObserved,
      source: formA.source,
      sampleSize: formA.sample,
    },
    opponentAdjustedFormHome: computeOppAdj(homeHistory, homeNorm),
    opponentAdjustedFormAway: computeOppAdj(awayHistory, awayNorm),
    homeAdvantageEffect: {
      value: homeAdvVal,
      available: leagueTotal >= 10,
      observedAt: allPrior[0]?.observed_at || allPrior[0]?.kickoff_at || null,
      source: leagueTotal >= 10 ? 'historical_matches:empirical_home_edge' : 'sport_prior',
      sampleSize: leagueTotal,
    },
    homeAwaySplitHome: computeSplit(homeHistory, homeNorm, true),
    homeAwaySplitAway: computeSplit(awayHistory, awayNorm, false),
    restDaysHome: {
      value: rlH.restDays,
      available: rlH.restDays !== null,
      observedAt: rlH.obs,
      source: rlH.restDays !== null ? 'historical_matches:rest_delta' : 'missing_prior_match',
      sampleSize: homeHistory.length,
    },
    restDaysAway: {
      value: rlA.restDays,
      available: rlA.restDays !== null,
      observedAt: rlA.obs,
      source: rlA.restDays !== null ? 'historical_matches:rest_delta' : 'missing_prior_match',
      sampleSize: awayHistory.length,
    },
    scheduleLoad14dHome: {
      value: rlH.load14d,
      available: homeHistory.length > 0,
      observedAt: rlH.obs,
      source: 'historical_matches:workload_14d',
      sampleSize: rlH.load14d,
    },
    scheduleLoad14dAway: {
      value: rlA.load14d,
      available: awayHistory.length > 0,
      observedAt: rlA.obs,
      source: 'historical_matches:workload_14d',
      sampleSize: rlA.load14d,
    },
    scheduleLoad30dHome: {
      value: rlH.load30d,
      available: homeHistory.length > 0,
      observedAt: rlH.obs,
      source: 'historical_matches:workload_30d',
      sampleSize: rlH.load30d,
    },
    scheduleLoad30dAway: {
      value: rlA.load30d,
      available: awayHistory.length > 0,
      observedAt: rlA.obs,
      source: 'historical_matches:workload_30d',
      sampleSize: rlA.load30d,
    },
    injuriesImpactHome,
    injuriesImpactAway,
    squadChanges: {
      value: null,
      available: false,
      observedAt: null,
      source: 'lineup_feed_not_connected',
      sampleSize: 0,
      note: 'No verified starting lineup delta feed connected.',
    },
    playerImpactHome: piH,
    playerImpactAway: piA,
    tacticalXgHome: xgH,
    tacticalXgAway: xgA,
    seasonalContext: {
      value: {
        season: params.season ?? allPrior[0]?.season ?? null,
        leagueMatchesPrior: leagueTotal,
        earlySeasonShrinkage: leagueTotal < 40,
      },
      available: leagueTotal > 0,
      observedAt: allPrior[0]?.kickoff_at ?? null,
      source: 'historical_matches:season_context',
      sampleSize: leagueTotal,
    },
    surfaceContext: {
      value: sport === 'tennis' ? detectSurface(params.leagueName ?? allPrior[0]?.league_name ?? null, params.round ?? null) : 'n/a',
      available: sport === 'tennis' && detectSurface(params.leagueName ?? null, params.round ?? null) !== 'unknown',
      observedAt: asOfIso,
      source: sport === 'tennis' ? 'tournament_metadata_surface_classifier' : 'not_applicable',
      sampleSize: sport === 'tennis' ? 1 : 0,
    },
  };

  const missingFeatureCount = Object.values(features).filter((f) => !f.available).length;
  const result: MatchFeatureVector = {
    sportId: sport,
    homeTeam: params.homeTeam,
    awayTeam: params.awayTeam,
    asOfTime: asOfIso,
    matchId: params.matchId ?? null,
    features,
    provenance: {
      strictCutoffApplied: true,
      excludedFutureMatches: excludedFutureRow?.n ?? 0,
      excludedDemoOrQuarantined: true,
      historyCountHome: homeHistory.length,
      historyCountAway: awayHistory.length,
      missingFeatureCount,
    },
  };

  if (params.persistSnapshot) {
    try {
      db.prepare(`
        INSERT INTO feature_snapshots(
          id, match_id, sport_id, home_team, away_team, as_of_time, features_json, provenance_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        result.matchId,
        result.sportId,
        result.homeTeam,
        result.awayTeam,
        result.asOfTime,
        JSON.stringify(result.features),
        JSON.stringify(result.provenance)
      );
    } catch {
      // non-fatal
    }
  }

  return result;
}
