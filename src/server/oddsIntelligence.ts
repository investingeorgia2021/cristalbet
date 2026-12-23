import { db } from './db.ts';

export type DeVigMethod = 'multiplicative' | 'power';

export interface MarginRemovalResult {
  method: DeVigMethod;
  rawOverroundPct: number;
  fairProbs: number[];
  fairOdds: number[];
}

/**
 * Multiplicative (proportional) margin removal.
 * Assumes bookmaker margin is applied proportionally across implied probabilities.
 */
export function removeMarginMultiplicative(odds: number[]): MarginRemovalResult | null {
  if (odds.length < 2 || odds.some((o) => !Number.isFinite(o) || o <= 1)) return null;
  const implied = odds.map((o) => 1 / o);
  const sum = implied.reduce((acc, v) => acc + v, 0);
  if (!Number.isFinite(sum) || sum <= 0) return null;
  const fairProbs = implied.map((p) => p / sum);
  return {
    method: 'multiplicative',
    rawOverroundPct: Number(((sum - 1) * 100).toFixed(2)),
    fairProbs,
    fairOdds: fairProbs.map((p) => Number((1 / p).toFixed(4))),
  };
}

/**
 * Power method margin removal (Clarke / Shin-like favourite-longshot adjustment).
 * Solves sum(p_i^k) = 1 for exponent k via bisection.
 */
export function removeMarginPower(odds: number[]): MarginRemovalResult | null {
  if (odds.length < 2 || odds.some((o) => !Number.isFinite(o) || o <= 1)) return null;
  const implied = odds.map((o) => 1 / o);
  const sum = implied.reduce((acc, v) => acc + v, 0);
  if (!Number.isFinite(sum) || sum <= 0) return null;
  if (Math.abs(sum - 1) < 1e-6) {
    return {
      method: 'power',
      rawOverroundPct: Number(((sum - 1) * 100).toFixed(2)),
      fairProbs: implied,
      fairOdds: implied.map((p) => Number((1 / p).toFixed(4))),
    };
  }

  let lo = 0.2;
  let hi = 5.0;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    const s = implied.reduce((acc, p) => acc + Math.pow(p, mid), 0);
    if (s > 1) lo = mid;
    else hi = mid;
  }
  const k = (lo + hi) / 2;
  const rawPow = implied.map((p) => Math.pow(p, k));
  const powSum = rawPow.reduce((acc, v) => acc + v, 0);
  const fairProbs = rawPow.map((p) => p / powSum);

  return {
    method: 'power',
    rawOverroundPct: Number(((sum - 1) * 100).toFixed(2)),
    fairProbs,
    fairOdds: fairProbs.map((p) => Number((1 / p).toFixed(4))),
  };
}

export interface BookmakerQuoteComparison {
  oddsRowId: string;
  bookmakerId: string;
  bookmakerName: string;
  isCrystalbet: boolean;
  marketType: string;
  line: string | null;
  oddsPhase: string;
  observedAt: string | null;
  ageHours: number | null;
  isStale: boolean;
  isComplete: boolean;
  isOutlier: boolean;
  maxDeviationPp: number;
  odds: { home: number | null; draw: number | null; away: number | null };
  marginPct: number | null;
  fairProbsMultiplicative: { home: number; draw: number | null; away: number } | null;
  fairProbsPower: { home: number; draw: number | null; away: number } | null;
  movement: {
    hasOpening: boolean;
    hasClosing: boolean;
    closingSource: 'verified_closing' | 'opening_only' | 'current_only' | 'incomplete';
    homeDeltaPct: number | null;
    drawDeltaPct: number | null;
    awayDeltaPct: number | null;
    steamDirection: 'home' | 'draw' | 'away' | 'stable' | 'unavailable';
  };
  reliabilityTag: string;
}

export interface OddsIntelligenceMarketSummary {
  matchId: string;
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  kickoffAt: string;
  marketType: string;
  line: string | null;
  bookmakerCount: number;
  hasCrystalbet: boolean;
  hasBenchmarks: boolean;
  consensusProb: { home: number; draw: number | null; away: number } | null;
  consensusOdds: { home: number; draw: number | null; away: number } | null;
  crystalbetVsConsensusEdgePp: { home: number; draw: number | null; away: number } | null;
  outlierCount: number;
  staleCount: number;
  incompleteCount: number;
  quotes: BookmakerQuoteComparison[];
}

export interface BookmakerReliabilityRow {
  bookmakerId: string;
  bookmakerName: string;
  isCrystalbet: boolean;
  totalQuotes: number;
  completePct: number;
  freshPct: number;
  verifiedPct: number;
  outlierRatePct: number;
  avgMarginPct: number | null;
  reliabilityScore: number; // 0..100 computed purely from real SQLite data
}

export interface OddsIntelligenceReport {
  checkedAt: string;
  maxOddsAgeHours: number;
  totalMarketsAnalyzed: number;
  totalQuotesAnalyzed: number;
  completeQuotes: number;
  incompleteQuotes: number;
  staleQuotes: number;
  outlierQuotes: number;
  crystalbetQuotes: number;
  benchmarkQuotes: number;
  avgOverroundPct: number | null;
  withVerifiedOpenClosePct: number;
  bookmakerReliability: BookmakerReliabilityRow[];
  markets: OddsIntelligenceMarketSummary[];
  notes: string[];
}

function isThreeWayMarket(marketType: string): boolean {
  const m = marketType.toUpperCase();
  return m === '1X2' || m === 'HT_1X2' || m === 'DC';
}

function parseLine(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  return s === '' ? null : s;
}

function finiteOdds(v: unknown): number | null {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n <= 1 || n > 1000) return null;
  return n;
}

export function analyzeOddsIntelligence(options?: {
  sportId?: string;
  matchId?: string;
  maxOddsAgeHours?: number;
  limitMarkets?: number;
}): OddsIntelligenceReport {
  const checkedAt = new Date().toISOString();
  const nowMs = Date.now();
  const maxOddsAgeHours = Math.max(1, Math.min(720, options?.maxOddsAgeHours ?? 48));
  const limitMarkets = Math.max(1, Math.min(200, options?.limitMarkets ?? 50));

  const where: string[] = [
    "ho.source_type != 'demo'",
    "hm.source_type != 'demo'",
    "NOT EXISTS (SELECT 1 FROM data_quarantine dq WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id)",
    "NOT EXISTS (SELECT 1 FROM data_quarantine dq WHERE dq.status = 'quarantined' AND dq.entity_type = 'odds' AND dq.entity_id = ho.id)",
  ];
  const params: Array<string | number> = [];
  if (options?.sportId) {
    where.push('hm.sport_id = ?');
    params.push(options.sportId);
  }
  if (options?.matchId) {
    where.push('hm.id = ?');
    params.push(options.matchId);
  }

  const rows = db
    .prepare(`
      SELECT
        ho.id AS odds_id,
        ho.match_id,
        ho.bookmaker_id,
        COALESCE(b.name, ho.bookmaker_id) AS bookmaker_name,
        ho.is_crystalbet,
        ho.odds_phase,
        ho.market_type,
        ho.line,
        ho.opening_home, ho.opening_draw, ho.opening_away, ho.opening_at,
        ho.current_home, ho.current_draw, ho.current_away,
        ho.closing_home, ho.closing_draw, ho.closing_away, ho.closing_at,
        ho.observed_at,
        ho.updated_at,
        ho.source_type,
        ho.reliability_status,
        hm.sport_id,
        hm.home_team,
        hm.away_team,
        hm.kickoff_at
      FROM historical_odds ho
      JOIN historical_matches hm ON hm.id = ho.match_id
      LEFT JOIN bookmakers b ON b.id = ho.bookmaker_id
      WHERE ${where.join(' AND ')}
      ORDER BY hm.kickoff_at DESC, ho.is_crystalbet DESC
      LIMIT 1500
    `)
    .all(...params) as Array<Record<string, unknown>>;

  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const r of rows) {
    const key = `${String(r.match_id)}|${String(r.market_type)}|${parseLine(r.line) ?? ''}`;
    const arr = groups.get(key) ?? [];
    arr.push(r);
    groups.set(key, arr);
  }

  let totalQuotes = 0;
  let completeQuotes = 0;
  let incompleteQuotes = 0;
  let staleQuotes = 0;
  let outlierQuotes = 0;
  let crystalbetQuotes = 0;
  let benchmarkQuotes = 0;
  let openCloseCount = 0;
  const margins: number[] = [];

  const bkStats = new Map<
    string,
    {
      name: string;
      isCrystalbet: boolean;
      total: number;
      complete: number;
      fresh: number;
      verified: number;
      outliers: number;
      margins: number[];
    }
  >();

  const markets: OddsIntelligenceMarketSummary[] = [];

  for (const groupRows of groups.values()) {
    const first = groupRows[0];
    const marketType = String(first.market_type);
    const threeWay = isThreeWayMarket(marketType);
    const line = parseLine(first.line);

    // Pre-pass: compute fair probabilities per bookmaker quote
    const interim = groupRows.map((r) => {
      const ch = finiteOdds(r.closing_home ?? r.current_home ?? r.opening_home);
      const cd = finiteOdds(r.closing_draw ?? r.current_draw ?? r.opening_draw);
      const ca = finiteOdds(r.closing_away ?? r.current_away ?? r.opening_away);
      const isComplete = threeWay
        ? ch !== null && cd !== null && ca !== null
        : ch !== null && ca !== null;

      const oddsVec = isComplete ? (threeWay ? [ch!, cd!, ca!] : [ch!, ca!]) : [];
      const mult = isComplete ? removeMarginMultiplicative(oddsVec) : null;
      const pow = isComplete ? removeMarginPower(oddsVec) : null;

      const obsRaw = String(r.observed_at || r.closing_at || r.opening_at || r.updated_at || '');
      const obsMs = Date.parse(obsRaw);
      const ageHours = Number.isFinite(obsMs) ? Number(((nowMs - obsMs) / 3600_000).toFixed(1)) : null;
      const isStale = ageHours !== null ? ageHours > maxOddsAgeHours : true;

      // Strict H3 provenance for opening/closing movement
      const oh = finiteOdds(r.opening_home);
      const od = finiteOdds(r.opening_draw);
      const oa = finiteOdds(r.opening_away);
      const clh = finiteOdds(r.closing_home);
      const cld = finiteOdds(r.closing_draw);
      const cla = finiteOdds(r.closing_away);
      const hasOpening = threeWay ? oh !== null && od !== null && oa !== null : oh !== null && oa !== null;
      const hasClosing = threeWay ? clh !== null && cld !== null && cla !== null : clh !== null && cla !== null;
      const closingSource: BookmakerQuoteComparison['movement']['closingSource'] = hasClosing
        ? 'verified_closing'
        : hasOpening
        ? 'opening_only'
        : isComplete
        ? 'current_only'
        : 'incomplete';

      let homeDeltaPct: number | null = null;
      let drawDeltaPct: number | null = null;
      let awayDeltaPct: number | null = null;
      let steamDirection: BookmakerQuoteComparison['movement']['steamDirection'] = 'unavailable';

      if (hasOpening && hasClosing && oh && clh && oa && cla) {
        // Implied prob delta (closing_p - opening_p) in percentage points
        homeDeltaPct = Number(((1 / clh - 1 / oh) * 100).toFixed(2));
        awayDeltaPct = Number(((1 / cla - 1 / oa) * 100).toFixed(2));
        if (threeWay && od && cld) {
          drawDeltaPct = Number(((1 / cld - 1 / od) * 100).toFixed(2));
        }
        const candidates: Array<['home' | 'draw' | 'away', number]> = [
          ['home', homeDeltaPct],
          ['away', awayDeltaPct],
        ];
        if (drawDeltaPct !== null) candidates.push(['draw', drawDeltaPct]);
        candidates.sort((x, y) => y[1] - x[1]);
        steamDirection = candidates[0][1] >= 2.0 ? candidates[0][0] : 'stable';
      }

      return {
        row: r,
        ch,
        cd,
        ca,
        isComplete,
        mult,
        pow,
        obsRaw: obsRaw || null,
        ageHours,
        isStale,
        hasOpening,
        hasClosing,
        closingSource,
        homeDeltaPct,
        drawDeltaPct,
        awayDeltaPct,
        steamDirection,
      };
    });

    // Build robust market consensus using median (prevents a single outlier feed from skewing consensus)
    const medianOf = (vals: number[]): number => {
      const s = [...vals].sort((a, b) => a - b);
      const mid = Math.floor(s.length / 2);
      return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    };
    const completeBenchmark = interim.filter((q) => q.isComplete && q.pow && Number(q.row.is_crystalbet) === 0);
    const consensusPool = completeBenchmark.length > 0 ? completeBenchmark : interim.filter((q) => q.isComplete && q.pow);

    let consensusProb: OddsIntelligenceMarketSummary['consensusProb'] = null;
    let consensusOdds: OddsIntelligenceMarketSummary['consensusOdds'] = null;
    if (consensusPool.length > 0) {
      const medH = medianOf(consensusPool.map((q) => q.pow!.fairProbs[0]));
      const medD = threeWay
        ? medianOf(consensusPool.map((q) => q.pow!.fairProbs[1]))
        : null;
      const medA = medianOf(consensusPool.map((q) => q.pow!.fairProbs[threeWay ? 2 : 1]));
      const norm = medH + (medD ?? 0) + medA;
      const pH = medH / norm;
      const pD = medD !== null ? medD / norm : null;
      const pA = medA / norm;
      consensusProb = {
        home: Number(pH.toFixed(4)),
        draw: pD !== null ? Number(pD.toFixed(4)) : null,
        away: Number(pA.toFixed(4)),
      };
      consensusOdds = {
        home: Number((1 / pH).toFixed(3)),
        draw: pD !== null && pD > 0 ? Number((1 / pD).toFixed(3)) : null,
        away: Number((1 / pA).toFixed(3)),
      };
    }

    let marketOutliers = 0;
    let marketStale = 0;
    let marketIncomplete = 0;
    let hasCrystalbet = false;
    let hasBenchmarks = false;
    let cbVsConsensusEdgePp: OddsIntelligenceMarketSummary['crystalbetVsConsensusEdgePp'] = null;

    const quotes: BookmakerQuoteComparison[] = interim.map((q) => {
      const bkId = String(q.row.bookmaker_id);
      const bkName = String(q.row.bookmaker_name || bkId);
      const isCb = Number(q.row.is_crystalbet) === 1;
      if (isCb) {
        hasCrystalbet = true;
        crystalbetQuotes++;
      } else {
        hasBenchmarks = true;
        benchmarkQuotes++;
      }

      totalQuotes++;
      if (q.isComplete) completeQuotes++;
      else {
        incompleteQuotes++;
        marketIncomplete++;
      }
      if (q.isStale) {
        staleQuotes++;
        marketStale++;
      }
      if (q.hasOpening && q.hasClosing) openCloseCount++;
      if (q.mult) margins.push(q.mult.rawOverroundPct);

      let maxDeviationPp = 0;
      let isOutlier = false;
      if (q.isComplete && q.pow && consensusProb && consensusPool.length >= 2) {
        const dH = Math.abs(q.pow.fairProbs[0] - consensusProb.home) * 100;
        const dA = Math.abs(q.pow.fairProbs[threeWay ? 2 : 1] - consensusProb.away) * 100;
        const dD = threeWay && consensusProb.draw !== null ? Math.abs(q.pow.fairProbs[1] - consensusProb.draw) * 100 : 0;
        maxDeviationPp = Number(Math.max(dH, dD, dA).toFixed(2));
        if (maxDeviationPp >= 8.0) {
          isOutlier = true;
          outlierQuotes++;
          marketOutliers++;
        }
      }

      // Edge of Crystalbet decimal odds against consensus fair probability
      if (isCb && q.isComplete && consensusProb && q.ch && q.ca) {
        const edgeH = Number(((consensusProb.home * q.ch - 1) * 100).toFixed(2));
        const edgeA = Number(((consensusProb.away * q.ca - 1) * 100).toFixed(2));
        const edgeD =
          threeWay && consensusProb.draw !== null && q.cd
            ? Number(((consensusProb.draw * q.cd - 1) * 100).toFixed(2))
            : null;
        cbVsConsensusEdgePp = { home: edgeH, draw: edgeD, away: edgeA };
      }

      const bk = bkStats.get(bkId) ?? {
        name: bkName,
        isCrystalbet: isCb,
        total: 0,
        complete: 0,
        fresh: 0,
        verified: 0,
        outliers: 0,
        margins: [],
      };
      bk.total++;
      if (q.isComplete) bk.complete++;
      if (!q.isStale) bk.fresh++;
      if (String(q.row.source_type) === 'provider' || String(q.row.source_type) === 'imported') bk.verified++;
      if (isOutlier) bk.outliers++;
      if (q.mult) bk.margins.push(q.mult.rawOverroundPct);
      bkStats.set(bkId, bk);

      return {
        oddsRowId: String(q.row.odds_id),
        bookmakerId: bkId,
        bookmakerName: bkName,
        isCrystalbet: isCb,
        marketType,
        line,
        oddsPhase: String(q.row.odds_phase),
        observedAt: q.obsRaw,
        ageHours: q.ageHours,
        isStale: q.isStale,
        isComplete: q.isComplete,
        isOutlier,
        maxDeviationPp,
        odds: { home: q.ch, draw: q.cd, away: q.ca },
        marginPct: q.mult ? q.mult.rawOverroundPct : null,
        fairProbsMultiplicative: q.mult
          ? {
              home: Number(q.mult.fairProbs[0].toFixed(4)),
              draw: threeWay ? Number(q.mult.fairProbs[1].toFixed(4)) : null,
              away: Number(q.mult.fairProbs[threeWay ? 2 : 1].toFixed(4)),
            }
          : null,
        fairProbsPower: q.pow
          ? {
              home: Number(q.pow.fairProbs[0].toFixed(4)),
              draw: threeWay ? Number(q.pow.fairProbs[1].toFixed(4)) : null,
              away: Number(q.pow.fairProbs[threeWay ? 2 : 1].toFixed(4)),
            }
          : null,
        movement: {
          hasOpening: q.hasOpening,
          hasClosing: q.hasClosing,
          closingSource: q.closingSource,
          homeDeltaPct: q.homeDeltaPct,
          drawDeltaPct: q.drawDeltaPct,
          awayDeltaPct: q.awayDeltaPct,
          steamDirection: q.steamDirection,
        },
        reliabilityTag: String(q.row.reliability_status || 'unverified'),
      };
    });

    if (markets.length < limitMarkets) {
      markets.push({
        matchId: String(first.match_id),
        sportId: String(first.sport_id),
        homeTeam: String(first.home_team),
        awayTeam: String(first.away_team),
        kickoffAt: String(first.kickoff_at),
        marketType,
        line,
        bookmakerCount: quotes.length,
        hasCrystalbet,
        hasBenchmarks,
        consensusProb,
        consensusOdds,
        crystalbetVsConsensusEdgePp: cbVsConsensusEdgePp,
        outlierCount: marketOutliers,
        staleCount: marketStale,
        incompleteCount: marketIncomplete,
        quotes,
      });
    }
  }

  const bookmakerReliability: BookmakerReliabilityRow[] = Array.from(bkStats.entries())
    .map(([bookmakerId, s]) => {
      const completePct = s.total > 0 ? Number(((s.complete / s.total) * 100).toFixed(1)) : 0;
      const freshPct = s.total > 0 ? Number(((s.fresh / s.total) * 100).toFixed(1)) : 0;
      const verifiedPct = s.total > 0 ? Number(((s.verified / s.total) * 100).toFixed(1)) : 0;
      const outlierRatePct = s.total > 0 ? Number(((s.outliers / s.total) * 100).toFixed(1)) : 0;
      const avgMarginPct =
        s.margins.length > 0
          ? Number((s.margins.reduce((a, b) => a + b, 0) / s.margins.length).toFixed(2))
          : null;
      const reliabilityScore = Number(
        Math.max(
          0,
          Math.min(
            100,
            completePct * 0.35 + freshPct * 0.25 + verifiedPct * 0.25 + (100 - Math.min(100, outlierRatePct * 4)) * 0.15
          )
        ).toFixed(1)
      );
      return {
        bookmakerId,
        bookmakerName: s.name,
        isCrystalbet: s.isCrystalbet,
        totalQuotes: s.total,
        completePct,
        freshPct,
        verifiedPct,
        outlierRatePct,
        avgMarginPct,
        reliabilityScore,
      };
    })
    .sort((a, b) => b.reliabilityScore - a.reliabilityScore || b.totalQuotes - a.totalQuotes);

  const notes: string[] = [];
  if (totalQuotes === 0) {
    notes.push('No verified non-demo odds rows exist yet. Import CSV/Excel odds or configure THE_ODDS_API_KEY / authorized CRYSTALBET_FEED_URL.');
  }
  if (crystalbetQuotes === 0 && totalQuotes > 0) {
    notes.push('No Crystalbet odds rows present. Crystalbet is kept strictly separate from external benchmarks; import Crystalbet CSV/Excel to compute Crystalbet vs consensus edge.');
  }
  if (outlierQuotes > 0) {
    notes.push(`${outlierQuotes} bookmaker quote(s) deviate >= 8.0pp from market consensus.`);
  }
  if (incompleteQuotes > 0) {
    notes.push(`${incompleteQuotes} incomplete market row(s) detected and excluded from consensus probability calculations.`);
  }
  if (staleQuotes > 0) {
    notes.push(`${staleQuotes} quote(s) exceed the ${maxOddsAgeHours}h freshness threshold.`);
  }

  return {
    checkedAt,
    maxOddsAgeHours,
    totalMarketsAnalyzed: groups.size,
    totalQuotesAnalyzed: totalQuotes,
    completeQuotes,
    incompleteQuotes,
    staleQuotes,
    outlierQuotes,
    crystalbetQuotes,
    benchmarkQuotes,
    avgOverroundPct:
      margins.length > 0 ? Number((margins.reduce((a, b) => a + b, 0) / margins.length).toFixed(2)) : null,
    withVerifiedOpenClosePct:
      totalQuotes > 0 ? Number(((openCloseCount / totalQuotes) * 100).toFixed(1)) : 0,
    bookmakerReliability,
    markets,
    notes,
  };
}
