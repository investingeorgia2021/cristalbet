import { randomUUID } from 'node:crypto';
import { db, normalizeName } from './db.ts';
import { buildMatchFeatures, isAvailableAtAsOf, parseTimestampMs, type MatchFeatureVector } from './featureEngine.ts';
import { normalCdf } from './sportModels.ts';

export const SIMULATION_DISCLAIMER =
  'Monte Carlo simulations reflect probabilistic estimates from current model parameters and historical data — never guarantees of real-world outcomes.';

// Deterministic seeded PRNG (Mulberry32) for 100% reproducible simulations
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function samplePoisson(lambda: number, rng: () => number): number {
  const safeLambda = Math.max(0.01, Math.min(20, lambda));
  const L = Math.exp(-safeLambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= Math.max(1e-12, rng());
  } while (p > L && k < 40);
  return k - 1;
}

function sampleNormal(mean: number, std: number, rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  return mean + z * Math.max(0.01, std);
}

function round4(v: number): number {
  return Number(v.toFixed(4));
}

function round2(v: number): number {
  return Number(v.toFixed(2));
}

function clampProb(p: number): number {
  return Math.max(0.001, Math.min(0.999, p));
}

function wilsonCi95(p: number, n: number): [number, number] {
  const z = 1.95996;
  const denom = 1 + (z * z) / Math.max(1, n);
  const center = (p + (z * z) / (2 * Math.max(1, n))) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * Math.max(1, n))) / Math.max(1, n))) / denom;
  return [round4(Math.max(0, center - half)), round4(Math.min(1, center + half))];
}

function factorial(n: number): number {
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}

function poissonPmf(k: number, lambda: number): number {
  return (Math.exp(-lambda) * Math.pow(lambda, k)) / factorial(k);
}

export interface SportModelDescriptor {
  id: string;
  label: string;
  domain: string;
  usesFootballParams: false;
  requiresOptionalData: boolean;
  optionalDataKey?: string;
}

export const SPORT_MODEL_REGISTRY: Record<string, SportModelDescriptor[]> = {
  football: [
    { id: 'poisson', label: 'Independent Poisson (Attack/Defense + Home Adv)', domain: 'goals', usesFootballParams: false, requiresOptionalData: false },
    { id: 'dixon_coles', label: 'Dixon-Coles (Low-Score Rho Adjustment)', domain: 'goals', usesFootballParams: false, requiresOptionalData: false },
    { id: 'bivariate_poisson', label: 'Bivariate Poisson (Shared Covariance)', domain: 'goals', usesFootballParams: false, requiresOptionalData: false },
    { id: 'dynamic_elo', label: 'Dynamic Margin-Adjusted Elo', domain: 'rating', usesFootballParams: false, requiresOptionalData: false },
    { id: 'bayesian_hierarchical', label: 'Bayesian Hierarchical Attack/Defense', domain: 'goals', usesFootballParams: false, requiresOptionalData: false },
    { id: 'xg_adjusted', label: 'Expected Goals (xG) Adjusted Poisson', domain: 'xg', usesFootballParams: false, requiresOptionalData: true, optionalDataKey: 'historical_team_statistics.xg' },
    { id: 'first_half_model', label: 'First-Half Scoring Distribution', domain: 'half_goals', usesFootballParams: false, requiresOptionalData: false },
  ],
  basketball: [
    { id: 'offensive_defensive_rating', label: 'Offensive / Defensive Rating (per 100 poss)', domain: 'points', usesFootballParams: false, requiresOptionalData: false },
    { id: 'pace_adjusted', label: 'Pace-Adjusted Tempo Scoring Model', domain: 'tempo', usesFootballParams: false, requiresOptionalData: false },
    { id: 'possession_based', label: 'Possession-Based Expected Points', domain: 'possessions', usesFootballParams: false, requiresOptionalData: false },
    { id: 'point_spread_gaussian', label: 'Gaussian Point Spread Distribution', domain: 'spread', usesFootballParams: false, requiresOptionalData: false },
    { id: 'total_points_distribution', label: 'Total Points Distribution Model', domain: 'totals', usesFootballParams: false, requiresOptionalData: false },
    { id: 'player_impact', label: 'Player Impact Adjusted Rating', domain: 'player_stats', usesFootballParams: false, requiresOptionalData: true, optionalDataKey: 'historical_player_statistics.rating' },
    { id: 'bayesian_team_strength', label: 'Bayesian Shrunk Net Rating', domain: 'rating', usesFootballParams: false, requiresOptionalData: false },
  ],
  tennis: [
    { id: 'surface_elo', label: 'Surface-Specific Elo Rating', domain: 'surface_rating', usesFootballParams: false, requiresOptionalData: false },
    { id: 'serve_return_strength', label: 'Serve / Return Strength Proxy', domain: 'serve_return', usesFootballParams: false, requiresOptionalData: false },
    { id: 'player_form', label: 'Opponent-Adjusted Player Form', domain: 'form', usesFootballParams: false, requiresOptionalData: false },
    { id: 'hold_break_model', label: 'Markov Hold / Break Probability', domain: 'games_sets', usesFootballParams: false, requiresOptionalData: false },
    { id: 'fatigue_rest_factor', label: 'Fatigue & Rest Days Adjusted Model', domain: 'fatigue', usesFootballParams: false, requiresOptionalData: false },
    { id: 'set_match_simulation', label: 'Set & Match Markov Simulation (Bo3/Bo5)', domain: 'sets', usesFootballParams: false, requiresOptionalData: false },
  ],
};

export function getSupportedModelsForSport(sportId: string): SportModelDescriptor[] {
  const s = sportId.toLowerCase() === 'ice-hockey' ? 'hockey' : sportId.toLowerCase();
  if (SPORT_MODEL_REGISTRY[s]) return SPORT_MODEL_REGISTRY[s];
  // Extensible generic non-football architecture for any other sport
  return [
    { id: 'dynamic_elo', label: `${sportId} Dynamic Elo`, domain: 'rating', usesFootballParams: false, requiresOptionalData: false },
    { id: 'bayesian_strength', label: `${sportId} Bayesian Team/Player Strength`, domain: 'rating', usesFootballParams: false, requiresOptionalData: false },
    { id: 'margin_gaussian', label: `${sportId} Gaussian Margin Distribution`, domain: 'margin', usesFootballParams: false, requiresOptionalData: false },
  ];
}

export interface SingleModelPrediction {
  modelId: string;
  label: string;
  available: boolean;
  reason?: string;
  probabilities: { home: number; draw: number; away: number }; // 0..1, normalized sum=1
  expectedHome: number | null;
  expectedAway: number | null;
}

export interface PredictionUncertaintyResult {
  predictiveUncertainty: number; // 0..1 (normalized Shannon entropy)
  modelUncertainty: number; // 0..1 (inter-model variance proxy)
  dataUncertainty: number; // 0..1 (sample scarcity + quality + missing features)
  modelDisagreementPp: number; // spread between max & min model home prob in pp
  probabilityStability: number; // 0..100 (100 = tight agreement & rich data)
  confidenceInterval95: { home: [number, number]; draw: [number, number] | null; away: [number, number] };
  probability: { home: number; draw: number; away: number }; // STRICTLY separated from confidence
  confidenceScore: number; // 0..100
  confidenceLevel: 'Low' | 'Medium' | 'High';
  confidenceCapReason: string | null;
}

export function computePredictionUncertainty(params: {
  models: SingleModelPrediction[];
  ensembleProbs: { home: number; draw: number; away: number };
  sportSampleSize: number;
  minTeamMatches: number;
  dataQualityScore: number;
  missingFeatureCount: number;
  isThreeWay: boolean;
}): PredictionUncertaintyResult {
  const active = params.models.filter((m) => m.available);
  const pH = clampProb(params.ensembleProbs.home);
  const pD = params.isThreeWay ? clampProb(params.ensembleProbs.draw) : 0;
  const pA = clampProb(params.ensembleProbs.away);
  const sum = pH + pD + pA;
  const probs = { home: pH / sum, draw: pD / sum, away: pA / sum };

  // Predictive uncertainty: normalized Shannon entropy in [0, 1]
  const eps = 1e-12;
  const entParts = params.isThreeWay ? [probs.home, probs.draw, probs.away] : [probs.home, probs.away];
  const entropy = -entParts.reduce((s, p) => s + (p > 0 ? p * Math.log(p + eps) : 0), 0);
  const maxEnt = Math.log(params.isThreeWay ? 3 : 2);
  const predictiveUncertainty = round4(Math.max(0, Math.min(1, entropy / Math.max(eps, maxEnt))));

  // Model uncertainty: std dev & spread across available models
  let stdH = 0.08;
  let spreadPp = 0;
  if (active.length >= 2) {
    const hs = active.map((m) => m.probabilities.home);
    const meanH = hs.reduce((a, b) => a + b, 0) / hs.length;
    stdH = Math.sqrt(hs.reduce((a, b) => a + (b - meanH) ** 2, 0) / hs.length);
    spreadPp = round2((Math.max(...hs) - Math.min(...hs)) * 100);
  }
  const modelUncertainty = round4(Math.max(0, Math.min(1, stdH / 0.25)));

  // Data uncertainty: driven by sample depth, global quality score, and missing features
  const sampleFactor = Math.min(1, params.sportSampleSize / 120) * 0.5 + Math.min(1, params.minTeamMatches / 12) * 0.5;
  const qualityFactor = Math.max(0, Math.min(1, params.dataQualityScore / 100));
  const missingPenalty = Math.min(0.35, params.missingFeatureCount * 0.025);
  const dataUncertainty = round4(Math.max(0.05, Math.min(1, 1 - (sampleFactor * 0.65 + qualityFactor * 0.35) + missingPenalty)));

  // Combined 95% CI half-width combining model disagreement & data scarcity
  const halfWidth = Math.min(0.28, 1.96 * Math.sqrt(stdH ** 2 + (0.14 * dataUncertainty) ** 2));
  const ci = (p: number): [number, number] => [round4(Math.max(0, p - halfWidth)), round4(Math.min(1, p + halfWidth))];

  const probabilityStability = round2(Math.max(0, Math.min(100, (1 - (modelUncertainty * 0.55 + dataUncertainty * 0.45)) * 100)));

  // Confidence strictly SEPARATED from outcome probability
  let confidenceScore = Math.max(0, Math.min(100, (1 - dataUncertainty) * 65 + (1 - modelUncertainty) * 35));
  let confidenceCapReason: string | null = null;
  let confidenceLevel: 'Low' | 'Medium' | 'High' =
    confidenceScore >= 72 ? 'High' : confidenceScore >= 46 ? 'Medium' : 'Low';

  // Hard rule: NEVER allow High confidence on insufficient or low-quality data
  if (params.sportSampleSize < 30 || params.minTeamMatches < 5 || params.dataQualityScore < 60) {
    if (confidenceLevel === 'High') {
      confidenceLevel = 'Medium';
    }
    confidenceScore = Math.min(confidenceScore, params.sportSampleSize < 15 ? 40 : 62);
    if (confidenceScore < 46) confidenceLevel = 'Low';
    confidenceCapReason =
      params.sportSampleSize < 30
        ? `Confidence capped: insufficient historical sample (${params.sportSampleSize}/30).`
        : params.minTeamMatches < 5
        ? `Confidence capped: limited team history (${params.minTeamMatches}/5 matches).`
        : `Confidence capped: data quality score (${params.dataQualityScore}/100) below 60.`;
  }

  return {
    predictiveUncertainty,
    modelUncertainty,
    dataUncertainty,
    modelDisagreementPp: spreadPp,
    probabilityStability,
    confidenceInterval95: {
      home: ci(probs.home),
      draw: params.isThreeWay ? ci(probs.draw) : null,
      away: ci(probs.away),
    },
    probability: {
      home: round4(probs.home),
      draw: round4(probs.draw),
      away: round4(probs.away),
    },
    confidenceScore: round2(confidenceScore),
    confidenceLevel,
    confidenceCapReason,
  };
}

export interface FinishedMatchRow {
  id?: string;
  kickoff_at: string;
  observed_at?: string | null;
  imported_at?: string | null;
  created_at?: string | null;
  home_team_norm: string;
  away_team_norm: string;
  home_score: number;
  away_score: number;
  ht_home_score: number | null;
  ht_away_score: number | null;
  league_name: string | null;
  round: string | null;
}

export function sortMatchesChronologically<T extends FinishedMatchRow>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const da = parseTimestampMs(a.kickoff_at) ?? 0;
    const dbMs = parseTimestampMs(b.kickoff_at) ?? 0;
    if (da !== dbMs) return da - dbMs;
    const idCmp = (a.id ?? '').localeCompare(b.id ?? '');
    if (idCmp !== 0) return idCmp;
    const hCmp = a.home_team_norm.localeCompare(b.home_team_norm);
    if (hCmp !== 0) return hCmp;
    return a.away_team_norm.localeCompare(b.away_team_norm);
  });
}

function filterStrictPrior(rows: FinishedMatchRow[], asOfMs: number, checkAvailability = true): FinishedMatchRow[] {
  const out = rows.filter((m) => {
    const koMs = parseTimestampMs(m.kickoff_at);
    if (koMs === null || koMs >= asOfMs) return false;
    if (checkAvailability && (m.observed_at !== undefined || m.imported_at !== undefined || m.created_at !== undefined)) {
      return isAvailableAtAsOf(m, asOfMs).available;
    }
    return true;
  });
  return sortMatchesChronologically(out);
}

function loadPriorMatches(sportId: string, asOfMs: number): FinishedMatchRow[] {
  const rows = db
    .prepare(`
      SELECT hm.id, hm.kickoff_at, hm.observed_at, hm.imported_at, hm.created_at,
             hm.home_team_norm, hm.away_team_norm,
             hm.home_score, hm.away_score, hm.ht_home_score, hm.ht_away_score,
             hm.league_name, hm.round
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
      ORDER BY hm.kickoff_at ASC, hm.id ASC
    `)
    .all(sportId) as unknown as FinishedMatchRow[];
  return filterStrictPrior(rows, asOfMs, true);
}

function computeDynamicEloMap(matches: FinishedMatchRow[], sportId: string, surfaceFilter?: string) {
  const ratings = new Map<string, number>();
  const k = sportId === 'basketball' ? 20 : sportId === 'tennis' ? 32 : 24;
  const hAdv = sportId === 'tennis' ? 0 : sportId === 'basketball' ? 65 : 55;
  const getR = (t: string) => ratings.get(t) ?? 1500;

  for (const m of matches) {
    if (surfaceFilter && surfaceFilter !== 'unknown') {
      const txt = `${m.league_name ?? ''} ${m.round ?? ''}`.toLowerCase();
      if (!txt.includes(surfaceFilter)) continue;
    }
    const rH = getR(m.home_team_norm);
    const rA = getR(m.away_team_norm);
    const expH = 1 / (1 + Math.pow(10, (rA - (rH + hAdv)) / 400));
    const actH = m.home_score > m.away_score ? 1 : m.home_score < m.away_score ? 0 : 0.5;
    const margin = Math.abs(m.home_score - m.away_score);
    const mov = sportId === 'basketball' ? Math.log(margin + 2) * 0.7 : 1 + Math.min(2, margin) * 0.25;
    const delta = k * mov * (actH - expH);
    ratings.set(m.home_team_norm, rH + delta);
    ratings.set(m.away_team_norm, rA - delta);
  }

  return { ratings, hAdv };
}

function normalize3(h: number, d: number, a: number): { home: number; draw: number; away: number } {
  const s = Math.max(1e-9, h + d + a);
  return { home: round4(h / s), draw: round4(d / s), away: round4(a / s) };
}

function normalize2(h: number, a: number): { home: number; draw: number; away: number } {
  const s = Math.max(1e-9, h + a);
  return { home: round4(h / s), draw: 0, away: round4(a / s) };
}

/**
 * Predicts all sport-specific models strictly from history < asOfTime.
 * Never uses football parameters for basketball, tennis, or generic sports.
 */
export function evaluateSportSpecificModels(params: {
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  asOfTime?: string;
  matchId?: string | null;
  leagueName?: string | null;
  round?: string | null;
  priorMatchesOverride?: FinishedMatchRow[];
}): {
  sportId: string;
  isThreeWay: boolean;
  asOfTime: string;
  sampleSize: number;
  minTeamMatches: number;
  parameters: Record<string, number | string | null>;
  features: MatchFeatureVector;
  models: SingleModelPrediction[];
} {
  const sport = params.sportId.toLowerCase() === 'ice-hockey' ? 'hockey' : params.sportId.toLowerCase();
  const homeNorm = normalizeName(params.homeTeam);
  const awayNorm = normalizeName(params.awayTeam);
  const asOfIso =
    params.asOfTime && !Number.isNaN(Date.parse(params.asOfTime))
      ? new Date(params.asOfTime).toISOString()
      : new Date().toISOString();

  const asOfMs = Date.parse(asOfIso);
  // Even when priorMatchesOverride is passed, strictly re-enforce kickoff_at < asOfTime + availability cutoff + deterministic ordering
  const matches = params.priorMatchesOverride
    ? filterStrictPrior(params.priorMatchesOverride, asOfMs, true)
    : loadPriorMatches(sport, asOfMs);
  const features = buildMatchFeatures({
    sportId: sport,
    homeTeam: params.homeTeam,
    awayTeam: params.awayTeam,
    asOfTime: asOfIso,
    matchId: params.matchId,
    leagueName: params.leagueName,
    round: params.round,
  });

  const minTeamMatches = Math.min(features.provenance.historyCountHome, features.provenance.historyCountAway);
  const models: SingleModelPrediction[] = [];

  if (sport === 'football') {
    const n = matches.length;
    let sumH = 0;
    let sumA = 0;
    let htSumH = 0;
    let htSumA = 0;
    let htN = 0;
    const teamAtt = new Map<string, { gf: number; ga: number; n: number }>();
    for (const m of matches) {
      sumH += m.home_score;
      sumA += m.away_score;
      if (m.ht_home_score !== null && m.ht_away_score !== null) {
        htSumH += m.ht_home_score;
        htSumA += m.ht_away_score;
        htN++;
      }
      const ht = teamAtt.get(m.home_team_norm) ?? { gf: 0, ga: 0, n: 0 };
      ht.gf += m.home_score;
      ht.ga += m.away_score;
      ht.n++;
      teamAtt.set(m.home_team_norm, ht);
      const at = teamAtt.get(m.away_team_norm) ?? { gf: 0, ga: 0, n: 0 };
      at.gf += m.away_score;
      at.ga += m.home_score;
      at.n++;
      teamAtt.set(m.away_team_norm, at);
    }

    const avgH = n > 0 ? Math.max(0.6, sumH / n) : 1.48;
    const avgA = n > 0 ? Math.max(0.5, sumA / n) : 1.18;
    const avgTot = (avgH + avgA) / 2;
    const shrinkStrength = (teamNorm: string, priorWeight: number) => {
      const rec = teamAtt.get(teamNorm);
      if (!rec || rec.n === 0) return { att: 1.0, def: 1.0 };
      const att = (rec.gf + priorWeight * avgTot) / ((rec.n + priorWeight) * avgTot);
      const def = (rec.ga + priorWeight * avgTot) / ((rec.n + priorWeight) * avgTot);
      return { att: Math.max(0.35, Math.min(2.8, att)), def: Math.max(0.35, Math.min(2.8, def)) };
    };

    const stH = shrinkStrength(homeNorm, 3);
    const stA = shrinkStrength(awayNorm, 3);
    const lamH = Math.max(0.2, Math.min(5.0, avgH * stH.att * stA.def));
    const lamA = Math.max(0.2, Math.min(5.0, avgA * stA.att * stH.def));

    const evalMatrix = (lh: number, la: number, rho = 0, cov = 0) => {
      let ph = 0;
      let pd = 0;
      let pa = 0;
      const maxG = 10;
      for (let h = 0; h <= maxG; h++) {
        for (let a = 0; a <= maxG; a++) {
          let prob = 0;
          if (cov > 0) {
            const lhAdj = Math.max(0.05, lh - cov);
            const laAdj = Math.max(0.05, la - cov);
            const mMax = Math.min(h, a);
            for (let z = 0; z <= mMax; z++) {
              prob += poissonPmf(h - z, lhAdj) * poissonPmf(a - z, laAdj) * poissonPmf(z, cov);
            }
          } else {
            prob = poissonPmf(h, lh) * poissonPmf(a, la);
            if (rho !== 0) {
              if (h === 0 && a === 0) prob *= Math.max(0, 1 - lh * la * rho);
              else if (h === 0 && a === 1) prob *= Math.max(0, 1 + lh * rho);
              else if (h === 1 && a === 0) prob *= Math.max(0, 1 + la * rho);
              else if (h === 1 && a === 1) prob *= Math.max(0, 1 - rho);
            }
          }
          if (h > a) ph += prob;
          else if (h === a) pd += prob;
          else pa += prob;
        }
      }
      return normalize3(ph, pd, pa);
    };

    models.push({
      modelId: 'poisson',
      label: 'Independent Poisson',
      available: true,
      probabilities: evalMatrix(lamH, lamA, 0, 0),
      expectedHome: round2(lamH),
      expectedAway: round2(lamA),
    });

    const rho = -0.11;
    models.push({
      modelId: 'dixon_coles',
      label: 'Dixon-Coles',
      available: true,
      probabilities: evalMatrix(lamH, lamA, rho, 0),
      expectedHome: round2(lamH),
      expectedAway: round2(lamA),
    });

    const cov = Math.min(0.18, Math.min(lamH, lamA) * 0.14);
    models.push({
      modelId: 'bivariate_poisson',
      label: 'Bivariate Poisson',
      available: true,
      probabilities: evalMatrix(lamH, lamA, 0, cov),
      expectedHome: round2(lamH),
      expectedAway: round2(lamA),
    });

    const elo = computeDynamicEloMap(matches, sport);
    const rH = elo.ratings.get(homeNorm) ?? 1500;
    const rA = elo.ratings.get(awayNorm) ?? 1500;
    const eloWin = 1 / (1 + Math.pow(10, (rA - (rH + elo.hAdv)) / 400));
    const drawBase = Math.max(0.16, Math.min(0.32, 0.28 - 0.15 * Math.abs(eloWin - 0.5)));
    models.push({
      modelId: 'dynamic_elo',
      label: 'Dynamic Elo',
      available: true,
      probabilities: normalize3(eloWin * (1 - drawBase), drawBase, (1 - eloWin) * (1 - drawBase)),
      expectedHome: round2(lamH),
      expectedAway: round2(lamA),
    });

    // Bayesian Hierarchical (stronger empirical shrinkage toward league mean)
    const bH = shrinkStrength(homeNorm, 8);
    const bA = shrinkStrength(awayNorm, 8);
    const bhLamH = Math.max(0.25, Math.min(4.5, avgH * bH.att * bA.def));
    const bhLamA = Math.max(0.25, Math.min(4.5, avgA * bA.att * bH.def));
    models.push({
      modelId: 'bayesian_hierarchical',
      label: 'Bayesian Hierarchical',
      available: true,
      probabilities: evalMatrix(bhLamH, bhLamA, -0.06, 0),
      expectedHome: round2(bhLamH),
      expectedAway: round2(bhLamA),
    });

    // xG-Adjusted (only available when real historical xG exists)
    const xgOk = features.features.tacticalXgHome.available && features.features.tacticalXgAway.available;
    if (xgOk) {
      const xgH = Number(features.features.tacticalXgHome.value);
      const xgA = Number(features.features.tacticalXgAway.value);
      const mixH = 0.55 * lamH + 0.45 * Math.max(0.25, xgH);
      const mixA = 0.55 * lamA + 0.45 * Math.max(0.25, xgA);
      models.push({
        modelId: 'xg_adjusted',
        label: 'xG-Adjusted Poisson',
        available: true,
        probabilities: evalMatrix(mixH, mixA, -0.08, 0),
        expectedHome: round2(mixH),
        expectedAway: round2(mixA),
      });
    } else {
      models.push({
        modelId: 'xg_adjusted',
        label: 'xG-Adjusted Poisson',
        available: false,
        reason: 'No verified historical xG data imported in historical_team_statistics.',
        probabilities: { home: 0, draw: 0, away: 0 },
        expectedHome: null,
        expectedAway: null,
      });
    }

    const htRatio = htN >= 15 && sumH + sumA > 0 ? Math.max(0.32, Math.min(0.55, (htSumH + htSumA) / (sumH + sumA))) : 0.44;
    models.push({
      modelId: 'first_half_model',
      label: 'First-Half Scoring Model',
      available: true,
      probabilities: evalMatrix(lamH * htRatio, lamA * htRatio, 0, 0),
      expectedHome: round2(lamH * htRatio),
      expectedAway: round2(lamA * htRatio),
    });

    return {
      sportId: sport,
      isThreeWay: true,
      asOfTime: asOfIso,
      sampleSize: n,
      minTeamMatches,
      parameters: {
        lambdaHome: round4(lamH),
        lambdaAway: round4(lamA),
        dixonColesRho: rho,
        bivariateCov: round4(cov),
        htRatio: round4(htRatio),
        homeElo: round2(rH),
        awayElo: round2(rA),
      },
      features,
      models,
    };
  }

  if (sport === 'basketball') {
    const n = matches.length;
    const teamPts = new Map<string, { pf: number; pa: number; n: number }>();
    let sumTotal = 0;
    let sumMargin = 0;
    const margins: number[] = [];
    for (const m of matches) {
      sumTotal += m.home_score + m.away_score;
      const mg = m.home_score - m.away_score;
      sumMargin += mg;
      margins.push(mg);
      const ht = teamPts.get(m.home_team_norm) ?? { pf: 0, pa: 0, n: 0 };
      ht.pf += m.home_score;
      ht.pa += m.away_score;
      ht.n++;
      teamPts.set(m.home_team_norm, ht);
      const at = teamPts.get(m.away_team_norm) ?? { pf: 0, pa: 0, n: 0 };
      at.pf += m.away_score;
      at.pa += m.home_score;
      at.n++;
      teamPts.set(m.away_team_norm, at);
    }

    const leagueTeamAvg = n > 0 ? sumTotal / (2 * n) : 112;
    const leagueHomeEdge = n >= 10 ? Math.max(-2, Math.min(8, sumMargin / n)) : 3.2;
    const stdMargin =
      margins.length >= 10
        ? Math.max(8, Math.min(20, Math.sqrt(margins.reduce((a, x) => a + (x - sumMargin / n) ** 2, 0) / margins.length)))
        : 12.2;
    const leaguePace = 99.5; // standard basketball possessions proxy

    const getTeamEff = (t: string, priorW = 4) => {
      const rec = teamPts.get(t);
      if (!rec || rec.n === 0) return { ortg: leagueTeamAvg * (100 / leaguePace), drtg: leagueTeamAvg * (100 / leaguePace), ptsFor: leagueTeamAvg, ptsAg: leagueTeamAvg };
      const pf = (rec.pf + priorW * leagueTeamAvg) / (rec.n + priorW);
      const pa = (rec.pa + priorW * leagueTeamAvg) / (rec.n + priorW);
      return { ortg: pf * (100 / leaguePace), drtg: pa * (100 / leaguePace), ptsFor: pf, ptsAg: pa };
    };

    const eH = getTeamEff(homeNorm, 4);
    const eA = getTeamEff(awayNorm, 4);
    const expHome = ((eH.ptsFor + eA.ptsAg) / 2) + leagueHomeEdge / 2;
    const expAway = ((eA.ptsFor + eH.ptsAg) / 2) - leagueHomeEdge / 2;
    const expMargin = expHome - expAway;

    const pWinEff = normalCdf(expMargin / stdMargin);
    models.push({
      modelId: 'offensive_defensive_rating',
      label: 'Offensive/Defensive Rating (per 100 poss)',
      available: true,
      probabilities: normalize2(pWinEff, 1 - pWinEff),
      expectedHome: round2(expHome),
      expectedAway: round2(expAway),
    });

    // Pace-adjusted tempo estimate
    const tempoFactor = Math.max(0.9, Math.min(1.12, (eH.ptsFor + eH.ptsAg + eA.ptsFor + eA.ptsAg) / (4 * Math.max(1, leagueTeamAvg))));
    const adjPoss = leaguePace * tempoFactor;
    const paceHome = (adjPoss / 100) * ((eH.ortg + eA.drtg) / 2) + leagueHomeEdge / 2;
    const paceAway = (adjPoss / 100) * ((eA.ortg + eH.drtg) / 2) - leagueHomeEdge / 2;
    const pWinPace = normalCdf((paceHome - paceAway) / stdMargin);
    models.push({
      modelId: 'pace_adjusted',
      label: 'Pace-Adjusted Scoring Model',
      available: true,
      probabilities: normalize2(pWinPace, 1 - pWinPace),
      expectedHome: round2(paceHome),
      expectedAway: round2(paceAway),
    });

    models.push({
      modelId: 'possession_based',
      label: 'Possession-Based Expected Points',
      available: true,
      probabilities: normalize2(normalCdf(((eH.ortg - eA.ortg) * (adjPoss / 100) + leagueHomeEdge) / stdMargin), 1 - normalCdf(((eH.ortg - eA.ortg) * (adjPoss / 100) + leagueHomeEdge) / stdMargin)),
      expectedHome: round2(paceHome),
      expectedAway: round2(paceAway),
    });

    const elo = computeDynamicEloMap(matches, sport);
    const rH = elo.ratings.get(homeNorm) ?? 1500;
    const rA = elo.ratings.get(awayNorm) ?? 1500;
    const spreadFromElo = (rH + elo.hAdv - rA) / 28;
    const pSpread = normalCdf(spreadFromElo / stdMargin);
    models.push({
      modelId: 'point_spread_gaussian',
      label: 'Gaussian Point Spread Distribution',
      available: true,
      probabilities: normalize2(pSpread, 1 - pSpread),
      expectedHome: round2((paceHome + paceAway + spreadFromElo) / 2),
      expectedAway: round2((paceHome + paceAway - spreadFromElo) / 2),
    });

    const bhH = getTeamEff(homeNorm, 10);
    const bhA = getTeamEff(awayNorm, 10);
    const bMargin = ((bhH.ptsFor - bhH.ptsAg) - (bhA.ptsFor - bhA.ptsAg)) / 2 + leagueHomeEdge;
    const pBayes = normalCdf(bMargin / stdMargin);
    models.push({
      modelId: 'bayesian_team_strength',
      label: 'Bayesian Shrunk Net Rating',
      available: true,
      probabilities: normalize2(pBayes, 1 - pBayes),
      expectedHome: round2((paceHome + paceAway + bMargin) / 2),
      expectedAway: round2((paceHome + paceAway - bMargin) / 2),
    });

    const hasPlayerStats = features.features.playerImpactHome.available && features.features.playerImpactAway.available;
    models.push({
      modelId: 'player_impact',
      label: 'Player Impact Adjusted Rating',
      available: hasPlayerStats,
      reason: hasPlayerStats ? undefined : 'No verified basketball player ratings imported in historical_player_statistics.',
      probabilities: hasPlayerStats
        ? normalize2(
            normalCdf((expMargin + (Number(features.features.playerImpactHome.value) - Number(features.features.playerImpactAway.value)) * 2.5) / stdMargin),
            1 - normalCdf((expMargin + (Number(features.features.playerImpactHome.value) - Number(features.features.playerImpactAway.value)) * 2.5) / stdMargin)
          )
        : { home: 0, draw: 0, away: 0 },
      expectedHome: hasPlayerStats ? round2(expHome) : null,
      expectedAway: hasPlayerStats ? round2(expAway) : null,
    });

    return {
      sportId: sport,
      isThreeWay: false,
      asOfTime: asOfIso,
      sampleSize: n,
      minTeamMatches,
      parameters: {
        expectedHomePts: round2(expHome),
        expectedAwayPts: round2(expAway),
        expectedMargin: round2(expMargin),
        stdMargin: round2(stdMargin),
        stdTotal: round2(stdMargin * 1.45),
        adjPossessions: round2(adjPoss),
        homeElo: round2(rH),
        awayElo: round2(rA),
      },
      features,
      models,
    };
  }

  if (sport === 'tennis') {
    const surface = String(features.features.surfaceContext.value || 'unknown');
    const overallElo = computeDynamicEloMap(matches, sport);
    const surfElo = computeDynamicEloMap(matches, sport, surface !== 'unknown' ? surface : undefined);
    const rH = surfElo.ratings.get(homeNorm) ?? overallElo.ratings.get(homeNorm) ?? 1500;
    const rA = surfElo.ratings.get(awayNorm) ?? overallElo.ratings.get(awayNorm) ?? 1500;
    const pElo = clampProb(1 / (1 + Math.pow(10, (rA - rH) / 400)));

    models.push({
      modelId: 'surface_elo',
      label: surface !== 'unknown' ? `Surface Elo (${surface})` : 'Surface Elo (overall fallback)',
      available: true,
      probabilities: normalize2(pElo, 1 - pElo),
      expectedHome: null,
      expectedAway: null,
    });

    const fH = features.features.opponentAdjustedFormHome.value;
    const fA = features.features.opponentAdjustedFormAway.value;
    const pForm = clampProb(1 / (1 + Math.exp(-(fH - fA) * 3.0)));
    models.push({
      modelId: 'player_form',
      label: 'Opponent-Adjusted Player Form',
      available: true,
      probabilities: normalize2(pForm, 1 - pForm),
      expectedHome: null,
      expectedAway: null,
    });

    // Derive serve/return hold probability proxies around 0.62 baseline
    const holdH = Math.max(0.42, Math.min(0.88, 0.63 + (rH - rA) / 1400 + (fH - 0.5) * 0.12));
    const holdA = Math.max(0.42, Math.min(0.88, 0.63 + (rA - rH) / 1400 + (fA - 0.5) * 0.12));
    // Exact Markov set-win approximation from hold probabilities
    const pSet = clampProb(0.5 + (holdH - holdA) * 1.45);
    // Bo3 match probability: p^2 * (3 - 2p)
    const pBo3 = pSet * pSet * (3 - 2 * pSet);
    models.push({
      modelId: 'serve_return_strength',
      label: 'Serve/Return Strength Proxy',
      available: true,
      probabilities: normalize2(pBo3, 1 - pBo3),
      expectedHome: round2(pSet * 2),
      expectedAway: round2((1 - pSet) * 2),
    });

    models.push({
      modelId: 'hold_break_model',
      label: 'Markov Hold/Break Bo3 Model',
      available: true,
      probabilities: normalize2(pBo3, 1 - pBo3),
      expectedHome: round2(pSet * 2),
      expectedAway: round2((1 - pSet) * 2),
    });

    // Fatigue & rest factor
    const restH = features.features.restDaysHome.value ?? 3;
    const restA = features.features.restDaysAway.value ?? 3;
    const loadPenaltyH = Math.max(0, features.features.scheduleLoad14dHome.value - 3) * 0.025 + (restH < 1.5 ? 0.04 : 0);
    const loadPenaltyA = Math.max(0, features.features.scheduleLoad14dAway.value - 3) * 0.025 + (restA < 1.5 ? 0.04 : 0);
    const pFatigue = clampProb(pElo + (loadPenaltyA - loadPenaltyH));
    models.push({
      modelId: 'fatigue_rest_factor',
      label: 'Fatigue & Rest Days Adjusted',
      available: true,
      probabilities: normalize2(pFatigue, 1 - pFatigue),
      expectedHome: null,
      expectedAway: null,
    });

    return {
      sportId: sport,
      isThreeWay: false,
      asOfTime: asOfIso,
      sampleSize: matches.length,
      minTeamMatches,
      parameters: {
        surface,
        pSetWinHome: round4(pSet),
        holdProbHome: round4(holdH),
        holdProbAway: round4(holdA),
        homeElo: round2(rH),
        awayElo: round2(rA),
      },
      features,
      models,
    };
  }

  // Generic extensible non-football sport architecture
  const elo = computeDynamicEloMap(matches, sport);
  const rH = elo.ratings.get(homeNorm) ?? 1500;
  const rA = elo.ratings.get(awayNorm) ?? 1500;
  const pElo = clampProb(1 / (1 + Math.pow(10, (rA - (rH + elo.hAdv)) / 400)));
  const isThreeWay = sport === 'hockey' || sport === 'handball' || sport === 'rugby';
  const drawBase = isThreeWay ? 0.2 : 0;

  models.push({
    modelId: 'dynamic_elo',
    label: `${sport} Dynamic Elo`,
    available: true,
    probabilities: isThreeWay
      ? normalize3(pElo * (1 - drawBase), drawBase, (1 - pElo) * (1 - drawBase))
      : normalize2(pElo, 1 - pElo),
    expectedHome: null,
    expectedAway: null,
  });

  const fH = features.features.opponentAdjustedFormHome.value;
  const fA = features.features.opponentAdjustedFormAway.value;
  const pBayes = clampProb(0.65 * pElo + 0.35 * (1 / (1 + Math.exp(-(fH - fA) * 2.5))));
  models.push({
    modelId: 'bayesian_strength',
    label: `${sport} Bayesian Strength`,
    available: true,
    probabilities: isThreeWay
      ? normalize3(pBayes * (1 - drawBase), drawBase, (1 - pBayes) * (1 - drawBase))
      : normalize2(pBayes, 1 - pBayes),
    expectedHome: null,
    expectedAway: null,
  });

  return {
    sportId: sport,
    isThreeWay,
    asOfTime: asOfIso,
    sampleSize: matches.length,
    minTeamMatches,
    parameters: { homeElo: round2(rH), awayElo: round2(rA) },
    features,
    models,
  };
}

export interface MonteCarloResult {
  id: string | null;
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  matchId: string | null;
  simulationCount: number;
  randomSeed: number;
  modelVersion: string;
  disclaimer: string;
  inputSnapshot: Record<string, unknown>;
  distribution: {
    outcome: { home: number; draw: number; away: number };
    doubleChance?: { '1X': number; '12': number; X2: number };
    overUnder?: Record<string, { over: number; under: number; push: number }>;
    btts?: { yes: number; no: number };
    asianHandicap?: Record<string, { home: number; away: number; push: number }>;
    expectedScore: { home: number; away: number; total: number; margin: number };
    quantiles?: { totalP10: number; totalP50: number; totalP90: number; marginP10: number; marginP50: number; marginP90: number };
    topScores: Array<{ score: string; probability: number }>;
    firstHalf1X2?: { home: number; draw: number; away: number };
  };
  uncertainty: {
    homeCi95: [number, number];
    drawCi95: [number, number] | null;
    awayCi95: [number, number];
    mcStandardErrorHome: number;
  };
  convergence: {
    batchCount: number;
    halfRunHomeProb: number;
    fullRunHomeProb: number;
    halfToFullDiff: number;
    maxBatchDiff: number;
    converged: boolean;
  };
  createdAt: string;
}

export function runMonteCarloSimulation(params: {
  sportId: string;
  homeTeam: string;
  awayTeam: string;
  matchId?: string | null;
  simulationCount?: number;
  randomSeed?: number;
  bestOfSets?: 3 | 5;
  asOfTime?: string;
  persist?: boolean;
}): MonteCarloResult {
  const sport = params.sportId.toLowerCase() === 'ice-hockey' ? 'hockey' : params.sportId.toLowerCase();
  const simCount = Math.max(200, Math.min(100_000, Math.floor(params.simulationCount ?? 10_000)));
  const seed = Number.isFinite(params.randomSeed) ? Math.floor(params.randomSeed!) : 20260301;
  const rng = createSeededRng(seed);
  const modelVersion = `stage3-mc-${sport}-v1`;
  const evalOut = evaluateSportSpecificModels({
    sportId: sport,
    homeTeam: params.homeTeam,
    awayTeam: params.awayTeam,
    matchId: params.matchId,
    asOfTime: params.asOfTime,
  });

  const batches = 4;
  const batchSize = Math.floor(simCount / batches);
  const batchHomeWins = [0, 0, 0, 0];
  let homeWins = 0;
  let draws = 0;
  let awayWins = 0;
  let halfRunHomeWins = 0;
  let sumH = 0;
  let sumA = 0;
  const scoreFreq = new Map<string, number>();

  let result: MonteCarloResult;

  if (sport === 'football') {
    const lamH = Number(evalOut.parameters.lambdaHome ?? 1.45);
    const lamA = Number(evalOut.parameters.lambdaAway ?? 1.18);
    const cov = Number(evalOut.parameters.bivariateCov ?? 0.08);
    const htRatio = Number(evalOut.parameters.htRatio ?? 0.44);
    const lh = Math.max(0.05, lamH - cov);
    const la = Math.max(0.05, lamA - cov);

    let bttsYes = 0;
    let htH = 0;
    let htD = 0;
    let htA = 0;
    const ouLines = [1.5, 2.0, 2.5, 3.0, 3.5];
    const ouCounts: Record<string, { over: number; under: number; push: number }> = {};
    for (const l of ouLines) ouCounts[String(l)] = { over: 0, under: 0, push: 0 };

    const ahLines = [-1.5, -1.0, -0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75, 1.0, 1.5];
    const ahCounts: Record<string, { home: number; away: number; push: number }> = {};
    for (const l of ahLines) ahCounts[String(l)] = { home: 0, away: 0, push: 0 };

    const halfMark = Math.floor(simCount / 2);

    for (let i = 0; i < simCount; i++) {
      const z = samplePoisson(cov, rng);
      const h = samplePoisson(lh, rng) + z;
      const a = samplePoisson(la, rng) + z;
      sumH += h;
      sumA += a;
      if (h > a) {
        homeWins++;
        batchHomeWins[Math.min(batches - 1, Math.floor(i / Math.max(1, batchSize)))]++;
        if (i < halfMark) halfRunHomeWins++;
      } else if (h === a) {
        draws++;
      } else {
        awayWins++;
      }

      if (h > 0 && a > 0) bttsYes++;
      const total = h + a;
      for (const l of ouLines) {
        const key = String(l);
        if (total > l) ouCounts[key].over++;
        else if (total < l) ouCounts[key].under++;
        else ouCounts[key].push++;
      }
      const diff = h - a;
      for (const l of ahLines) {
        const key = String(l);
        // Quarter-line exact split: average of two adjacent half/integer lines
        const adj = diff + l;
        if (adj > 0.25) ahCounts[key].home += 1;
        else if (adj === 0.25) {
          ahCounts[key].home += 0.5;
          ahCounts[key].push += 0.5;
        } else if (adj === 0) {
          ahCounts[key].push += 1;
        } else if (adj === -0.25) {
          ahCounts[key].away += 0.5;
          ahCounts[key].push += 0.5;
        } else {
          ahCounts[key].away += 1;
        }
      }

      const h1 = samplePoisson(Math.max(0.05, lamH * htRatio), rng);
      const a1 = samplePoisson(Math.max(0.05, lamA * htRatio), rng);
      if (h1 > a1) htH++;
      else if (h1 === a1) htD++;
      else htA++;

      const sk = `${h}-${a}`;
      scoreFreq.set(sk, (scoreFreq.get(sk) ?? 0) + 1);
    }

    const pH = homeWins / simCount;
    const pD = draws / simCount;
    const pA = awayWins / simCount;
    const halfP = halfRunHomeWins / Math.max(1, halfMark);
    const batchProbs = batchHomeWins.map((c) => c / Math.max(1, batchSize));
    const maxBatchDiff = round4(Math.max(...batchProbs) - Math.min(...batchProbs));
    const seH = round4(Math.sqrt((pH * (1 - pH)) / simCount));

    const overUnder: Record<string, { over: number; under: number; push: number }> = {};
    for (const [k, v] of Object.entries(ouCounts)) {
      overUnder[k] = { over: round4(v.over / simCount), under: round4(v.under / simCount), push: round4(v.push / simCount) };
    }
    const asianHandicap: Record<string, { home: number; away: number; push: number }> = {};
    for (const [k, v] of Object.entries(ahCounts)) {
      asianHandicap[k] = { home: round4(v.home / simCount), away: round4(v.away / simCount), push: round4(v.push / simCount) };
    }

    result = {
      id: null,
      sportId: sport,
      homeTeam: params.homeTeam,
      awayTeam: params.awayTeam,
      matchId: params.matchId ?? null,
      simulationCount: simCount,
      randomSeed: seed,
      modelVersion,
      disclaimer: SIMULATION_DISCLAIMER,
      inputSnapshot: { ...evalOut.parameters, sampleSize: evalOut.sampleSize, asOfTime: evalOut.asOfTime },
      distribution: {
        outcome: { home: round4(pH), draw: round4(pD), away: round4(pA) },
        doubleChance: { '1X': round4(pH + pD), '12': round4(pH + pA), X2: round4(pD + pA) },
        overUnder,
        btts: { yes: round4(bttsYes / simCount), no: round4(1 - bttsYes / simCount) },
        asianHandicap,
        expectedScore: {
          home: round2(sumH / simCount),
          away: round2(sumA / simCount),
          total: round2((sumH + sumA) / simCount),
          margin: round2((sumH - sumA) / simCount),
        },
        topScores: Array.from(scoreFreq.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([score, cnt]) => ({ score, probability: round4(cnt / simCount) })),
        firstHalf1X2: { home: round4(htH / simCount), draw: round4(htD / simCount), away: round4(htA / simCount) },
      },
      uncertainty: {
        homeCi95: wilsonCi95(pH, simCount),
        drawCi95: wilsonCi95(pD, simCount),
        awayCi95: wilsonCi95(pA, simCount),
        mcStandardErrorHome: seH,
      },
      convergence: {
        batchCount: batches,
        halfRunHomeProb: round4(halfP),
        fullRunHomeProb: round4(pH),
        halfToFullDiff: round4(Math.abs(halfP - pH)),
        maxBatchDiff,
        converged: seH <= 0.015 && Math.abs(halfP - pH) <= 0.025,
      },
      createdAt: new Date().toISOString(),
    };
  } else if (sport === 'basketball') {
    const expH = Number(evalOut.parameters.expectedHomePts ?? 113);
    const expA = Number(evalOut.parameters.expectedAwayPts ?? 110);
    const stdMargin = Number(evalOut.parameters.stdMargin ?? 12.2);
    const stdTotal = Number(evalOut.parameters.stdTotal ?? 17.5);
    const halfMark = Math.floor(simCount / 2);
    const totals: number[] = [];
    const margins: number[] = [];

    for (let i = 0; i < simCount; i++) {
      const m = sampleNormal(expH - expA, stdMargin, rng);
      const t = Math.max(120, sampleNormal(expH + expA, stdTotal, rng));
      const h = (t + m) / 2;
      const a = (t - m) / 2;
      sumH += h;
      sumA += a;
      totals.push(t);
      margins.push(m);
      if (m >= 0) {
        homeWins++;
        batchHomeWins[Math.min(batches - 1, Math.floor(i / Math.max(1, batchSize)))]++;
        if (i < halfMark) halfRunHomeWins++;
      } else {
        awayWins++;
      }
    }

    totals.sort((a, b) => a - b);
    margins.sort((a, b) => a - b);
    const q = (arr: number[], pct: number) => round2(arr[Math.min(arr.length - 1, Math.floor(arr.length * pct))]);
    const pH = homeWins / simCount;
    const pA = awayWins / simCount;
    const halfP = halfRunHomeWins / Math.max(1, halfMark);
    const batchProbs = batchHomeWins.map((c) => c / Math.max(1, batchSize));
    const seH = round4(Math.sqrt((pH * (1 - pH)) / simCount));

    const ouBase = Math.round((expH + expA) / 5) * 5;
    const overUnder: Record<string, { over: number; under: number; push: number }> = {};
    for (const line of [ouBase - 10.5, ouBase - 5.5, ouBase - 0.5, ouBase + 4.5, ouBase + 9.5]) {
      let ov = 0;
      let un = 0;
      for (const t of totals) {
        if (t > line) ov++;
        else un++;
      }
      overUnder[String(line)] = { over: round4(ov / simCount), under: round4(un / simCount), push: 0 };
    }

    const asianHandicap: Record<string, { home: number; away: number; push: number }> = {};
    for (const line of [-7.5, -5.5, -3.5, -1.5, 1.5, 3.5, 5.5, 7.5]) {
      let hw = 0;
      let aw = 0;
      for (const mg of margins) {
        if (mg + line > 0) hw++;
        else aw++;
      }
      asianHandicap[String(line)] = { home: round4(hw / simCount), away: round4(aw / simCount), push: 0 };
    }

    result = {
      id: null,
      sportId: sport,
      homeTeam: params.homeTeam,
      awayTeam: params.awayTeam,
      matchId: params.matchId ?? null,
      simulationCount: simCount,
      randomSeed: seed,
      modelVersion,
      disclaimer: SIMULATION_DISCLAIMER,
      inputSnapshot: { ...evalOut.parameters, sampleSize: evalOut.sampleSize, asOfTime: evalOut.asOfTime },
      distribution: {
        outcome: { home: round4(pH), draw: 0, away: round4(pA) },
        overUnder,
        asianHandicap,
        expectedScore: {
          home: round2(sumH / simCount),
          away: round2(sumA / simCount),
          total: round2((sumH + sumA) / simCount),
          margin: round2((sumH - sumA) / simCount),
        },
        quantiles: {
          totalP10: q(totals, 0.1),
          totalP50: q(totals, 0.5),
          totalP90: q(totals, 0.9),
          marginP10: q(margins, 0.1),
          marginP50: q(margins, 0.5),
          marginP90: q(margins, 0.9),
        },
        topScores: [],
      },
      uncertainty: {
        homeCi95: wilsonCi95(pH, simCount),
        drawCi95: null,
        awayCi95: wilsonCi95(pA, simCount),
        mcStandardErrorHome: seH,
      },
      convergence: {
        batchCount: batches,
        halfRunHomeProb: round4(halfP),
        fullRunHomeProb: round4(pH),
        halfToFullDiff: round4(Math.abs(halfP - pH)),
        maxBatchDiff: round4(Math.max(...batchProbs) - Math.min(...batchProbs)),
        converged: seH <= 0.015 && Math.abs(halfP - pH) <= 0.025,
      },
      createdAt: new Date().toISOString(),
    };
  } else {
    // Tennis (set-by-set Bo3/Bo5 simulation) or generic 2-way/3-way
    const bestOf = params.bestOfSets === 5 ? 5 : 3;
    const toWinSets = Math.ceil(bestOf / 2);
    const pSet =
      sport === 'tennis'
        ? clampProb(Number(evalOut.parameters.pSetWinHome ?? 0.5))
        : clampProb(evalOut.models[0]?.probabilities.home ?? 0.5);
    const halfMark = Math.floor(simCount / 2);

    for (let i = 0; i < simCount; i++) {
      if (sport === 'tennis') {
        let sH = 0;
        let sA = 0;
        while (sH < toWinSets && sA < toWinSets) {
          if (rng() < pSet) sH++;
          else sA++;
        }
        sumH += sH;
        sumA += sA;
        if (sH > sA) {
          homeWins++;
          batchHomeWins[Math.min(batches - 1, Math.floor(i / Math.max(1, batchSize)))]++;
          if (i < halfMark) halfRunHomeWins++;
        } else {
          awayWins++;
        }
        const sk = `${sH}-${sA}`;
        scoreFreq.set(sk, (scoreFreq.get(sk) ?? 0) + 1);
      } else {
        const pH0 = evalOut.models[0]?.probabilities.home ?? 0.45;
        const pD0 = evalOut.models[0]?.probabilities.draw ?? 0;
        const u = rng();
        if (u < pH0) {
          homeWins++;
          batchHomeWins[Math.min(batches - 1, Math.floor(i / Math.max(1, batchSize)))]++;
          if (i < halfMark) halfRunHomeWins++;
        } else if (u < pH0 + pD0) {
          draws++;
        } else {
          awayWins++;
        }
      }
    }

    const pH = homeWins / simCount;
    const pD = draws / simCount;
    const pA = awayWins / simCount;
    const halfP = halfRunHomeWins / Math.max(1, halfMark);
    const batchProbs = batchHomeWins.map((c) => c / Math.max(1, batchSize));
    const seH = round4(Math.sqrt((pH * (1 - pH)) / simCount));

    result = {
      id: null,
      sportId: sport,
      homeTeam: params.homeTeam,
      awayTeam: params.awayTeam,
      matchId: params.matchId ?? null,
      simulationCount: simCount,
      randomSeed: seed,
      modelVersion,
      disclaimer: SIMULATION_DISCLAIMER,
      inputSnapshot: { ...evalOut.parameters, bestOfSets: bestOf, sampleSize: evalOut.sampleSize, asOfTime: evalOut.asOfTime },
      distribution: {
        outcome: { home: round4(pH), draw: round4(pD), away: round4(pA) },
        expectedScore: {
          home: round2(sumH / simCount),
          away: round2(sumA / simCount),
          total: round2((sumH + sumA) / simCount),
          margin: round2((sumH - sumA) / simCount),
        },
        topScores: Array.from(scoreFreq.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, 6)
          .map(([score, cnt]) => ({ score, probability: round4(cnt / simCount) })),
      },
      uncertainty: {
        homeCi95: wilsonCi95(pH, simCount),
        drawCi95: evalOut.isThreeWay ? wilsonCi95(pD, simCount) : null,
        awayCi95: wilsonCi95(pA, simCount),
        mcStandardErrorHome: seH,
      },
      convergence: {
        batchCount: batches,
        halfRunHomeProb: round4(halfP),
        fullRunHomeProb: round4(pH),
        halfToFullDiff: round4(Math.abs(halfP - pH)),
        maxBatchDiff: round4(Math.max(...batchProbs) - Math.min(...batchProbs)),
        converged: seH <= 0.015 && Math.abs(halfP - pH) <= 0.025,
      },
      createdAt: new Date().toISOString(),
    };
  }

  if (params.persist !== false) {
    const id = randomUUID();
    result.id = id;
    db.prepare(`
      INSERT INTO monte_carlo_simulations(
        id, match_id, sport_id, home_team, away_team, simulation_count, random_seed,
        model_version, input_snapshot_json, distribution_json, uncertainty_json,
        convergence_json, disclaimer
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      result.matchId,
      result.sportId,
      result.homeTeam,
      result.awayTeam,
      result.simulationCount,
      result.randomSeed,
      result.modelVersion,
      JSON.stringify(result.inputSnapshot),
      JSON.stringify(result.distribution),
      JSON.stringify(result.uncertainty),
      JSON.stringify(result.convergence),
      result.disclaimer
    );
  }

  return result;
}

export function listMonteCarloSimulations(options?: { sportId?: string; limit?: number }) {
  const limit = Math.max(1, Math.min(100, options?.limit ?? 20));
  const rows = options?.sportId
    ? (db
        .prepare('SELECT * FROM monte_carlo_simulations WHERE sport_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(options.sportId.toLowerCase(), limit) as Array<Record<string, unknown>>)
    : (db
        .prepare('SELECT * FROM monte_carlo_simulations ORDER BY created_at DESC LIMIT ?')
        .all(limit) as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    id: String(r.id),
    matchId: r.match_id ? String(r.match_id) : null,
    sportId: String(r.sport_id),
    homeTeam: String(r.home_team),
    awayTeam: String(r.away_team),
    simulationCount: Number(r.simulation_count),
    randomSeed: Number(r.random_seed),
    modelVersion: String(r.model_version),
    inputSnapshot: JSON.parse(String(r.input_snapshot_json || '{}')),
    distribution: JSON.parse(String(r.distribution_json || '{}')),
    uncertainty: JSON.parse(String(r.uncertainty_json || '{}')),
    convergence: JSON.parse(String(r.convergence_json || '{}')),
    disclaimer: String(r.disclaimer),
    createdAt: String(r.created_at),
  }));
}
