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
    availabilityCutoffApplied: boolean;
    excludedFutureMatches: number;
    excludedLateIngestedMatches: number;
    excludedLateIngestedStats: number;
    excludedFutureInjuries: number;
    injuryMatchMismatch: boolean;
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
  imported_at: string | null;
  created_at: string | null;
  home_team_norm: string;
  away_team_norm: string;
  home_score: number;
  away_score: number;
  injuries_json: string | null;
  source_type: string;
  provider_id: string | null;
}

/**
 * Deterministically parse timestamps strictly as UTC milliseconds regardless of server TZ.
 * - ISO-8601 with explicit timezone ('Z' or '±HH:MM' / '±HHMM'): respected as written.
 * - ISO-8601 without timezone ('YYYY-MM-DDTHH:MM[:SS[.sss]]'): ALWAYS interpreted as UTC.
 * - SQLite datetime ('YYYY-MM-DD HH:MM[:SS[.sss]]'): ALWAYS interpreted as UTC.
 * - Date-only ('YYYY-MM-DD'): ALWAYS interpreted as UTC midnight.
 * - Invalid formats or impossible calendar dates (e.g. Feb 30, month 13): returns null.
 */
export function parseTimestampMs(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const isValidYmd = (y: number, m: number, d: number): boolean => {
    if (m < 1 || m > 12 || d < 1 || d > 31) return false;
    const probe = new Date(Date.UTC(y, m - 1, d));
    return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
  };

  // Date-only: YYYY-MM-DD
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const [, ys, ms, ds] = dateOnly;
    const y = Number(ys);
    const m = Number(ms);
    const d = Number(ds);
    if (!isValidYmd(y, m, d)) return null;
    return Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  }

  // Full datetime with optional fractional seconds and optional timezone offset
  const dtMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(
    trimmed
  );
  if (!dtMatch) return null;

  const [, ys, ms, ds, hs, mins, secs = '0', frac = '0', tz] = dtMatch;
  const y = Number(ys);
  const m = Number(ms);
  const d = Number(ds);
  const hh = Number(hs);
  const mm = Number(mins);
  const ss = Number(secs);
  if (!isValidYmd(y, m, d) || hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) {
    return null;
  }

  const msPart = Number((frac + '000').slice(0, 3));
  const baseUtcMs = Date.UTC(y, m - 1, d, hh, mm, ss, msPart);

  if (!tz || tz.toUpperCase() === 'Z') {
    return baseUtcMs;
  }

  const sign = tz[0] === '+' ? 1 : -1;
  const digits = tz.slice(1).replace(':', '');
  const offH = Number(digits.slice(0, 2));
  const offM = Number(digits.slice(2, 4));
  if (offH > 23 || offM > 59) return null;
  // Convert local offset time to UTC: e.g. 12:00+04:00 == 08:00Z
  return baseUtcMs - sign * (offH * 60 + offM) * 60_000;
}

export interface AvailabilityInput {
  observed_at?: string | null;
  imported_at?: string | null;
  created_at?: string | null;
}

/**
 * Strict point-in-time availability gate.
 * A record is ONLY usable at asOfMs if every present observation/ingestion timestamp is <= asOfMs.
 * Falls back to created_at only when both observed_at and imported_at are missing.
 */
export function isAvailableAtAsOf(
  row: AvailabilityInput,
  asOfMs: number
): { available: boolean; reason?: 'missing_timestamp' | 'late_observed' | 'late_imported' } {
  const obsMs = parseTimestampMs(row.observed_at);
  const impMs = parseTimestampMs(row.imported_at);
  const crtMs = parseTimestampMs(row.created_at);

  if (obsMs !== null && obsMs > asOfMs) {
    return { available: false, reason: 'late_observed' };
  }
  if (impMs !== null && impMs > asOfMs) {
    return { available: false, reason: 'late_imported' };
  }
  if (obsMs === null && impMs === null) {
    if (crtMs === null) return { available: false, reason: 'missing_timestamp' };
    if (crtMs > asOfMs) return { available: false, reason: 'late_imported' };
  }
  return { available: true };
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

  // Fetch non-demo, non-quarantined finished matches and enforce strict UTC kickoff & availability cutoffs in TS
  // (avoids SQLite space-vs-T lexicographical comparison bugs across ISO and CURRENT_TIMESTAMP strings)
  const candidateRows = db
    .prepare(`
      SELECT hm.id, hm.sport_id, hm.league_name, hm.season, hm.round, hm.kickoff_at,
             hm.observed_at, hm.imported_at, hm.created_at,
             hm.home_team_norm, hm.away_team_norm, hm.home_score, hm.away_score,
             hm.injuries_json, hm.source_type, hm.provider_id
      FROM historical_matches hm
      WHERE hm.sport_id = ?
        AND hm.status = 'finished'
        AND hm.source_type != 'demo'
        AND hm.home_score IS NOT NULL
        AND hm.away_score IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM data_quarantine dq
          WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id
        )
      ORDER BY hm.kickoff_at DESC, hm.id DESC
    `)
    .all(sport) as unknown as HistRow[];

  let excludedFutureMatches = 0;
  let excludedLateIngestedMatches = 0;
  const allPrior: HistRow[] = [];
  for (const m of candidateRows) {
    const koMs = parseTimestampMs(m.kickoff_at);
    const involvesTarget =
      m.home_team_norm === homeNorm ||
      m.away_team_norm === homeNorm ||
      m.home_team_norm === awayNorm ||
      m.away_team_norm === awayNorm;
    if (koMs === null || koMs >= asOfMs) {
      if (involvesTarget) excludedFutureMatches++;
      continue;
    }
    const avail = isAvailableAtAsOf(m, asOfMs);
    if (!avail.available) {
      excludedLateIngestedMatches++;
      continue;
    }
    allPrior.push(m);
  }
  allPrior.sort((a, b) => {
    const da = parseTimestampMs(a.kickoff_at) ?? 0;
    const dbMs = parseTimestampMs(b.kickoff_at) ?? 0;
    if (dbMs !== da) return dbMs - da;
    return b.id.localeCompare(a.id);
  });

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

  // Injuries impact strictly from verified matching target match record observed <= asOfTime
  let excludedFutureInjuries = 0;
  let injuryMatchMismatch = false;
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
      .prepare(`
        SELECT hm.id, hm.sport_id, hm.home_team_norm, hm.away_team_norm, hm.source_type,
               hm.injuries_json, hm.injuries_observed_at, hm.observed_at, hm.imported_at,
               hm.created_at, hm.updated_at, hm.provider_id
        FROM historical_matches hm
        WHERE hm.id = ?
          AND hm.source_type != 'demo'
          AND NOT EXISTS (
            SELECT 1 FROM data_quarantine dq
            WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id
          )
      `)
      .get(params.matchId) as
      | {
          id: string;
          sport_id: string;
          home_team_norm: string;
          away_team_norm: string;
          source_type: string;
          injuries_json: string | null;
          injuries_observed_at: string | null;
          observed_at: string | null;
          imported_at: string | null;
          created_at: string | null;
          updated_at: string;
          provider_id: string | null;
        }
      | undefined;

    const targetSport = target ? (target.sport_id.toLowerCase() === 'ice-hockey' ? 'hockey' : target.sport_id.toLowerCase()) : null;
    if (!target || targetSport !== sport || target.home_team_norm !== homeNorm || target.away_team_norm !== awayNorm) {
      injuryMatchMismatch = true;
      const mismatchInfo: FeatureValue<number | null> = {
        value: null,
        available: false,
        observedAt: null,
        source: 'match_mismatch',
        sampleSize: 0,
        note: !target
          ? 'Requested matchId was not found, is demo, or is quarantined.'
          : 'Requested matchId does not match sport, homeTeam, and awayTeam.',
      };
      injuriesImpactHome = mismatchInfo;
      injuriesImpactAway = { ...mismatchInfo };
    } else if (target.injuries_json) {
      try {
        const parsed = JSON.parse(target.injuries_json) as {
          homeOut?: number;
          awayOut?: number;
          homeImpact?: number;
          awayImpact?: number;
          observedAt?: string;
        };
        const candidates = [
          parsed.observedAt,
          target.injuries_observed_at,
          target.imported_at,
        ]
          .map((t) => ({ raw: t ?? null, ms: parseTimestampMs(t) }))
          .filter((x) => x.ms !== null) as Array<{ raw: string; ms: number }>;

        // Fall back to row observed_at / created_at only when no explicit injury or ingestion timestamp exists
        if (candidates.length === 0) {
          const fallbackRaw = target.observed_at || target.created_at;
          const fallbackMs = parseTimestampMs(fallbackRaw);
          if (fallbackMs !== null && fallbackRaw) candidates.push({ raw: fallbackRaw, ms: fallbackMs });
        }

        if (candidates.length === 0) {
          const missingTs: FeatureValue<number | null> = {
            value: null,
            available: false,
            observedAt: null,
            source: 'injury_timestamp_missing',
            sampleSize: 0,
            note: 'Injury report excluded because no valid observation timestamp is present.',
          };
          injuriesImpactHome = missingTs;
          injuriesImpactAway = { ...missingTs };
        } else {
          // Strict point-in-time: latest known observation/ingestion time must be <= asOfTime
          const latest = candidates.reduce((a, b) => (b.ms > a.ms ? b : a));
          if (latest.ms > asOfMs) {
            excludedFutureInjuries++;
            const futureExcl: FeatureValue<number | null> = {
              value: null,
              available: false,
              observedAt: null,
              source: 'future_injury_report_excluded',
              sampleSize: 0,
              note: `Injury report observed at ${latest.raw} is after asOfTime (${asOfIso}).`,
            };
            injuriesImpactHome = futureExcl;
            injuriesImpactAway = { ...futureExcl };
          } else {
            const src = target.provider_id || 'match_injuries_json';
            if (typeof parsed.homeImpact === 'number' || typeof parsed.homeOut === 'number') {
              injuriesImpactHome = {
                value: typeof parsed.homeImpact === 'number' ? parsed.homeImpact : -0.04 * (parsed.homeOut ?? 0),
                available: true,
                observedAt: latest.raw,
                source: src,
                sampleSize: 1,
              };
            }
            if (typeof parsed.awayImpact === 'number' || typeof parsed.awayOut === 'number') {
              injuriesImpactAway = {
                value: typeof parsed.awayImpact === 'number' ? parsed.awayImpact : -0.04 * (parsed.awayOut ?? 0),
                available: true,
                observedAt: latest.raw,
                source: src,
                sampleSize: 1,
              };
            }
          }
        }
      } catch {
        // leave unavailable
      }
    }
  }

  // Team tactical xG & player impact strictly from prior finished matches AND available <= asOfTime
  let excludedLateIngestedStats = 0;
  const queryAvgXg = (teamNorm: string): FeatureValue<number | null> => {
    try {
      const rows = db
        .prepare(`
          SELECT ts.expected_goals AS xg, ts.observed_at AS ts_obs, ts.imported_at AS ts_imp, ts.created_at AS ts_crt,
                 hm.kickoff_at, hm.observed_at AS hm_obs, hm.imported_at AS hm_imp, hm.created_at AS hm_crt
          FROM historical_team_statistics ts
          JOIN historical_matches hm ON hm.id = ts.match_id
          WHERE hm.sport_id = ?
            AND hm.status = 'finished'
            AND hm.source_type != 'demo'
            AND ts.source_type != 'demo'
            AND ts.expected_goals IS NOT NULL
            AND LOWER(TRIM(ts.team_name)) = ?
            AND NOT EXISTS (
              SELECT 1 FROM data_quarantine dq
              WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id
            )
        `)
        .all(sport, teamNorm) as unknown as Array<{
        xg: number;
        ts_obs: string | null;
        ts_imp: string | null;
        ts_crt: string | null;
        kickoff_at: string;
        hm_obs: string | null;
        hm_imp: string | null;
        hm_crt: string | null;
      }>;

      const usable: Array<{ xg: number; obs: string }> = [];
      for (const r of rows) {
        const koMs = parseTimestampMs(r.kickoff_at);
        if (koMs === null || koMs >= asOfMs) continue;
        const hmAvail = isAvailableAtAsOf({ observed_at: r.hm_obs, imported_at: r.hm_imp, created_at: r.hm_crt }, asOfMs);
        const tsAvail = isAvailableAtAsOf({ observed_at: r.ts_obs, imported_at: r.ts_imp, created_at: r.ts_crt }, asOfMs);
        if (!hmAvail.available || !tsAvail.available) {
          excludedLateIngestedStats++;
          continue;
        }
        usable.push({ xg: r.xg, obs: r.ts_obs || r.ts_imp || r.ts_crt || r.kickoff_at });
      }
      if (usable.length === 0) {
        return { value: null, available: false, observedAt: null, source: 'historical_team_statistics:xg_missing', sampleSize: 0 };
      }
      const avg = usable.reduce((s, r) => s + r.xg, 0) / usable.length;
      const latest = usable.reduce((a, b) => ((parseTimestampMs(b.obs) ?? 0) > (parseTimestampMs(a.obs) ?? 0) ? b : a)).obs;
      return {
        value: round3(avg),
        available: true,
        observedAt: latest,
        source: 'historical_team_statistics:expected_goals',
        sampleSize: usable.length,
      };
    } catch {
      return { value: null, available: false, observedAt: null, source: 'historical_team_statistics:unavailable', sampleSize: 0 };
    }
  };

  const queryPlayerImpact = (teamNorm: string): FeatureValue<number | null> => {
    try {
      const rows = db
        .prepare(`
          SELECT ps.rating AS rating, ps.observed_at AS ps_obs, ps.imported_at AS ps_imp, ps.created_at AS ps_crt,
                 hm.kickoff_at, hm.observed_at AS hm_obs, hm.imported_at AS hm_imp, hm.created_at AS hm_crt
          FROM historical_player_statistics ps
          JOIN historical_matches hm ON hm.id = ps.match_id
          WHERE hm.sport_id = ?
            AND hm.status = 'finished'
            AND hm.source_type != 'demo'
            AND ps.source_type != 'demo'
            AND ps.rating IS NOT NULL
            AND LOWER(TRIM(ps.team_name)) = ?
            AND NOT EXISTS (
              SELECT 1 FROM data_quarantine dq
              WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id
            )
        `)
        .all(sport, teamNorm) as unknown as Array<{
        rating: number;
        ps_obs: string | null;
        ps_imp: string | null;
        ps_crt: string | null;
        kickoff_at: string;
        hm_obs: string | null;
        hm_imp: string | null;
        hm_crt: string | null;
      }>;

      const usable: Array<{ rating: number; obs: string }> = [];
      for (const r of rows) {
        const koMs = parseTimestampMs(r.kickoff_at);
        if (koMs === null || koMs >= asOfMs) continue;
        const hmAvail = isAvailableAtAsOf({ observed_at: r.hm_obs, imported_at: r.hm_imp, created_at: r.hm_crt }, asOfMs);
        const psAvail = isAvailableAtAsOf({ observed_at: r.ps_obs, imported_at: r.ps_imp, created_at: r.ps_crt }, asOfMs);
        if (!hmAvail.available || !psAvail.available) {
          excludedLateIngestedStats++;
          continue;
        }
        usable.push({ rating: r.rating, obs: r.ps_obs || r.ps_imp || r.ps_crt || r.kickoff_at });
      }
      if (usable.length === 0) {
        return { value: null, available: false, observedAt: null, source: 'historical_player_statistics:missing', sampleSize: 0 };
      }
      const avg = usable.reduce((s, r) => s + r.rating, 0) / usable.length;
      const latest = usable.reduce((a, b) => ((parseTimestampMs(b.obs) ?? 0) > (parseTimestampMs(a.obs) ?? 0) ? b : a)).obs;
      return {
        value: round3(avg),
        available: true,
        observedAt: latest,
        source: 'historical_player_statistics:rating',
        sampleSize: usable.length,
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
      availabilityCutoffApplied: true,
      excludedFutureMatches,
      excludedLateIngestedMatches,
      excludedLateIngestedStats,
      excludedFutureInjuries,
      injuryMatchMismatch,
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
