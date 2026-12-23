import { db } from './db.ts';
import {
  buildBivariateScoreMatrix,
  computeExpectedCalibrationError,
  computeMarketTrueClv,
  extractMarketsFromMatrix,
  gaussianMarginProbabilities,
  getSportProfile,
  type SupportedMarket,
} from './sportModels.ts';
import {
  getActiveModelVersion,
  registerCandidateModelVersion,
  type ModelVersionRecord,
} from './modelRegistry.ts';

export const MIN_TRAIN_SIZE = 30;
export const MIN_VAL_SIZE = 12;
export const MIN_HOLDOUT_SIZE = 12;
export const MIN_TOTAL_RETRAIN_SIZE = 60;

interface FinishedMatch {
  id: string;
  sport_id: string;
  league_name: string;
  match_date: string;
  kickoff_at: string;
  home_team: string;
  away_team: string;
  home_team_norm: string;
  away_team_norm: string;
  home_score: number;
  away_score: number;
  source_type: string;
}

type ProbTriplet = { home: number; draw: number; away: number };

function clampP(p: number): number {
  return Math.max(1e-6, Math.min(1 - 1e-6, p));
}

function norm3(h: number, d: number, a: number, allowDraw: boolean): ProbTriplet {
  const ch = Math.max(1e-4, Number.isFinite(h) ? h : 0.33);
  const cd = allowDraw ? Math.max(1e-4, Number.isFinite(d) ? d : 0.25) : 0;
  const ca = Math.max(1e-4, Number.isFinite(a) ? a : 0.33);
  const s = ch + cd + ca || 1;
  return { home: ch / s, draw: cd / s, away: ca / s };
}

function eloExpect(diff: number): number {
  return 1 / (1 + 10 ** (-diff / 400));
}

function eloTriplet(
  hElo: number,
  aElo: number,
  homeAdv: number,
  allowDraw: boolean,
  drawBaseRate: number,
  drawSpreadDenom: number
): ProbTriplet {
  const diff = hElo + homeAdv - aElo;
  const w = eloExpect(diff);
  if (!allowDraw) return norm3(w, 0, 1 - w, false);
  const drawP = Math.max(0.03, Math.min(0.35, drawBaseRate * Math.exp(-(diff * diff) / drawSpreadDenom)));
  return norm3(w * (1 - drawP), drawP, (1 - w) * (1 - drawP), true);
}

function loadSportMatches(sportId: string, leagueName?: string): FinishedMatch[] {
  const clauses = [
    "source_type != 'demo'",
    "status = 'finished'",
    'home_score IS NOT NULL',
    'away_score IS NOT NULL',
    'sport_id = ?',
    "NOT EXISTS (SELECT 1 FROM data_quarantine dq WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = historical_matches.id)",
  ];
  const args: string[] = [sportId === 'ice-hockey' ? 'hockey' : sportId];
  if (leagueName && leagueName !== 'all') {
    clauses.push('league_name = ?');
    args.push(leagueName);
  }
  return db
    .prepare(
      `SELECT id, sport_id, league_name, match_date, kickoff_at, home_team, away_team,
              home_team_norm, away_team_norm, home_score, away_score, source_type
       FROM historical_matches
       WHERE ${clauses.join(' AND ')}
       ORDER BY kickoff_at ASC`
    )
    .all(...args) as unknown as FinishedMatch[];
}

export interface SportMarketEvalRow {
  market: SupportedMarket;
  label: string;
  line: string;
  sampleSize: number;
  brierScore: number | null;
  logLoss: number | null;
  accuracyPct: number | null;
  ece: number | null;
  baselineBrier: number | null;
  note: string;
}

export interface SportStep {
  match: FinishedMatch;
  actual: 'home' | 'draw' | 'away';
  preds: Record<string, ProbTriplet>;
  ouOverProb: number | null;
  bttsYesProb: number | null;
  ahHomeProb: number | null;
  scoreMatrix: number[][] | null;
  topPredictedScore: string | null;
  topScoreProb: number | null;
}

function fitRho(hist: Array<{ hs: number; as: number; lh: number; la: number }>, grid: number[]): number {
  if (hist.length < 15) return grid.includes(-0.09) ? -0.09 : grid[0] ?? 0;
  let best = grid[0] ?? 0;
  let bestLl = Infinity;
  for (const rho of grid) {
    let ll = 0;
    for (const s of hist) {
      let tau = 1;
      if (s.hs === 0 && s.as === 0) tau = Math.max(0.05, 1 - s.lh * s.la * rho);
      else if (s.hs === 0 && s.as === 1) tau = Math.max(0.05, 1 + s.lh * rho);
      else if (s.hs === 1 && s.as === 0) tau = Math.max(0.05, 1 + s.la * rho);
      else if (s.hs === 1 && s.as === 1) tau = Math.max(0.05, 1 - rho);
      ll -= Math.log(tau);
    }
    if (ll < bestLl) {
      bestLl = ll;
      best = rho;
    }
  }
  return best;
}

// Chronological online prediction stream respecting sport-specific rules & eligible models
export function buildSportChronologicalSteps(sportId: string, leagueName?: string): {
  profile: ReturnType<typeof getSportProfile>;
  matches: FinishedMatch[];
  steps: SportStep[];
} {
  const profile = getSportProfile(sportId);
  const matches = loadSportMatches(profile.sportId, leagueName);
  const eloMap = new Map<string, number>();
  const gfMap = new Map<string, number>();
  const gaMap = new Map<string, number>();
  const gpMap = new Map<string, number>();
  const formMap = new Map<string, Array<'W' | 'D' | 'L'>>();
  const hvMap = new Map<string, { p: number; w: number; d: number; l: number }>();
  const avMap = new Map<string, { p: number; w: number; d: number; l: number }>();
  const h2hMap = new Map<string, { hw: number; d: number; aw: number }>();
  const dcHist: Array<{ hs: number; as: number; lh: number; la: number }> = [];
  const marginHist: number[] = [];
  const totalHist: number[] = [];

  // Online multinomial GBDT-style logistic learner (exact feature alignment)
  const wH = [1.15, 0.22, 0.3, 0.18, 0.1, -0.3];
  const wD = [-0.04, 0, 0, 0, 0, 0.55];
  const wA = [-1.15, -0.22, -0.3, -0.18, -0.1, -0.3];
  const bias: [number, number, number] = profile.allowDraw ? [0.2, -0.3, -0.1] : [0.2, -20, -0.2];
  let updates = 0;

  let cumH = 0,
    cumA = 0,
    lgH = 0,
    lgD = 0,
    lgA = 0,
    seen = 0;
  let currentRho = profile.rhoGrid.includes(-0.09) ? -0.09 : profile.rhoGrid[0] ?? 0;

  const formVal = (arr: Array<'W' | 'D' | 'L'>) => {
    const sl = arr.slice(-5);
    if (!sl.length) return 0.5;
    return sl.reduce((a, r) => a + (r === 'W' ? 1 : r === 'D' ? 0.45 : 0), 0) / sl.length;
  };

  const steps: SportStep[] = [];

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const hs = m.home_score;
    const as = m.away_score;
    const actual: 'home' | 'draw' | 'away' = hs > as ? 'home' : hs < as ? 'away' : 'draw';

    const hElo = eloMap.get(m.home_team_norm) ?? 1500;
    const aElo = eloMap.get(m.away_team_norm) ?? 1500;
    const eloP = eloTriplet(
      hElo,
      aElo,
      profile.eloHomeAdv,
      profile.allowDraw,
      profile.drawBaseRate,
      profile.drawSpreadDenom
    );

    const avgH = seen > 0 ? cumH / seen : profile.defaultAvgHome;
    const avgA = seen > 0 ? cumA / seen : profile.defaultAvgAway;
    const avgTeam = (avgH + avgA) / 2 || 1.3;
    const hGp = gpMap.get(m.home_team_norm) ?? 0;
    const aGp = gpMap.get(m.away_team_norm) ?? 0;
    const priorW = profile.scoringKind === 'points' ? 6 : 4;
    const hAtk = ((gfMap.get(m.home_team_norm) ?? 0) + priorW * avgTeam) / (hGp + priorW) / avgTeam;
    const hDef = ((gaMap.get(m.home_team_norm) ?? 0) + priorW * avgTeam) / (hGp + priorW) / avgTeam;
    const aAtk = ((gfMap.get(m.away_team_norm) ?? 0) + priorW * avgTeam) / (aGp + priorW) / avgTeam;
    const aDef = ((gaMap.get(m.away_team_norm) ?? 0) + priorW * avgTeam) / (aGp + priorW) / avgTeam;

    const preds: Record<string, ProbTriplet> = { elo: eloP };
    let ouOverProb: number | null = null;
    let bttsYesProb: number | null = null;
    let ahHomeProb: number | null = null;
    let scoreMatrix: number[][] | null = null;
    let topPredictedScore: string | null = null;
    let topScoreProb: number | null = null;
    let expH = avgH;
    let expA = avgA;

    if (profile.eligibleModels.includes('poisson') || profile.eligibleModels.includes('dixon_coles')) {
      const cap = profile.sportId === 'hockey' ? 6.5 : 4.8;
      expH = Math.max(0.25, Math.min(cap, hAtk * aDef * avgH));
      expA = Math.max(0.2, Math.min(cap, aAtk * hDef * avgA));

      const pMat = buildBivariateScoreMatrix(expH, expA, profile.maxGoals, 0);
      const pMkt = extractMarketsFromMatrix(pMat, profile.defaultOuLine, profile.defaultAhLine);
      if (profile.eligibleModels.includes('poisson')) {
        preds.poisson = norm3(pMkt.home, pMkt.draw, pMkt.away, profile.allowDraw);
      }
      if (profile.eligibleModels.includes('dixon_coles')) {
        if (i % 25 === 0 && dcHist.length >= 20) {
          currentRho = fitRho(dcHist.slice(-220), profile.rhoGrid);
        }
        const dcMat = buildBivariateScoreMatrix(expH, expA, profile.maxGoals, currentRho);
        const dcMkt = extractMarketsFromMatrix(dcMat, profile.defaultOuLine, profile.defaultAhLine);
        preds.dixon_coles = norm3(dcMkt.home, dcMkt.draw, dcMkt.away, profile.allowDraw);
        ouOverProb = dcMkt.over;
        bttsYesProb = dcMkt.bttsYes;
        ahHomeProb = dcMkt.ahHome;
        scoreMatrix = dcMat;
        topPredictedScore = dcMkt.topScores[0]?.score ?? null;
        topScoreProb = dcMkt.topScores[0]?.prob ?? null;
      } else {
        ouOverProb = pMkt.over;
        bttsYesProb = pMkt.bttsYes;
        ahHomeProb = pMkt.ahHome;
        scoreMatrix = pMat;
      }
    } else if (profile.eligibleModels.includes('gaussian')) {
      expH = hAtk * aDef * avgH;
      expA = aAtk * hDef * avgA;
      const mMean = marginHist.length ? marginHist.reduce((a, b) => a + b, 0) / marginHist.length : 0;
      const mStd =
        marginHist.length >= 12
          ? Math.sqrt(marginHist.reduce((a, b) => a + (b - mMean) ** 2, 0) / (marginHist.length - 1))
          : profile.sportId === 'basketball'
          ? 12.5
          : 7.5;
      const tMean = totalHist.length ? totalHist.reduce((a, b) => a + b, 0) / totalHist.length : avgH + avgA;
      const tStd =
        totalHist.length >= 12
          ? Math.sqrt(totalHist.reduce((a, b) => a + (b - tMean) ** 2, 0) / (totalHist.length - 1))
          : profile.sportId === 'basketball'
          ? 17.0
          : 8.5;
      const g = gaussianMarginProbabilities({
        expectedHomePts: expH,
        expectedAwayPts: expA,
        marginStdDev: mStd,
        totalStdDev: tStd,
        ouLine: profile.defaultOuLine,
        ahLine: profile.defaultAhLine,
        allowDraw: profile.allowDraw,
      });
      preds.gaussian = norm3(g.home, g.draw, g.away, profile.allowDraw);
      ouOverProb = g.over;
      ahHomeProb = g.ahHomeCover;
    }

    // Bayesian Hierarchical Shrinkage using TRUE home/away draws (no fake 25% assumption)
    const lgPrior = norm3(lgH + 4.5, profile.allowDraw ? lgD + 2.0 : 0, lgA + 3.0, profile.allowDraw);
    const hv = hvMap.get(m.home_team_norm) ?? { p: 0, w: 0, d: 0, l: 0 };
    const av = avMap.get(m.away_team_norm) ?? { p: 0, w: 0, d: 0, l: 0 };
    const h2hKey =
      m.home_team_norm < m.away_team_norm
        ? `${m.home_team_norm}|${m.away_team_norm}`
        : `${m.away_team_norm}|${m.home_team_norm}`;
    const rawH2h = h2hMap.get(h2hKey) ?? { hw: 0, d: 0, aw: 0 };
    const flipped = m.home_team_norm >= m.away_team_norm;
    const h2hH = flipped ? rawH2h.aw : rawH2h.hw;
    const h2hA = flipped ? rawH2h.hw : rawH2h.aw;
    const h2hN = h2hH + rawH2h.d + h2hA;

    const priorStr = 10;
    const bp = {
      home: 0.65 * eloP.home + 0.35 * lgPrior.home,
      draw: 0.65 * eloP.draw + 0.35 * lgPrior.draw,
      away: 0.65 * eloP.away + 0.35 * lgPrior.away,
    };
    const evH = hv.w + av.l + 0.5 * h2hH;
    const evD = profile.allowDraw ? hv.d + av.d + 0.5 * rawH2h.d : 0;
    const evA = hv.l + av.w + 0.5 * h2hA;
    preds.bayesian = norm3(
      priorStr * bp.home + evH,
      profile.allowDraw ? priorStr * bp.draw + evD : 0,
      priorStr * bp.away + evA,
      profile.allowDraw
    );

    // Online GBDT-style logistic model using exact pre-match features
    const x = [
      (hElo + profile.eloHomeAdv - aElo) / 400,
      formVal(formMap.get(m.home_team_norm) ?? []) - formVal(formMap.get(m.away_team_norm) ?? []),
      hAtk - aDef - (aAtk - hDef),
      (hv.p > 0 ? hv.w / hv.p : 0.45) - (av.p > 0 ? av.w / av.p : 0.3),
      h2hN > 0 ? (h2hH - h2hA) / h2hN : 0,
      profile.allowDraw ? Math.exp(-((hElo + profile.eloHomeAdv - aElo) ** 2) / profile.drawSpreadDenom) : 0,
    ];
    let zH = bias[0],
      zD = bias[1],
      zA = bias[2];
    for (let k = 0; k < x.length; k++) {
      zH += wH[k] * x[k];
      zD += wD[k] * x[k];
      zA += wA[k] * x[k];
    }
    const maxZ = profile.allowDraw ? Math.max(zH, zD, zA) : Math.max(zH, zA);
    const eH = Math.exp(zH - maxZ);
    const eD = profile.allowDraw ? Math.exp(zD - maxZ) : 0;
    const eA = Math.exp(zA - maxZ);
    preds.gbdt = norm3(eH, eD, eA, profile.allowDraw);

    steps.push({
      match: m,
      actual,
      preds,
      ouOverProb,
      bttsYesProb,
      ahHomeProb,
      scoreMatrix,
      topPredictedScore,
      topScoreProb,
    });

    // STRICTLY AFTER scoring, update all state
    const gH = (actual === 'home' ? 1 : 0) - preds.gbdt.home;
    const gD = profile.allowDraw ? (actual === 'draw' ? 1 : 0) - preds.gbdt.draw : 0;
    const gA = (actual === 'away' ? 1 : 0) - preds.gbdt.away;
    const lr = 0.04 / (1 + updates * 0.002);
    for (let k = 0; k < x.length; k++) {
      wH[k] += lr * (gH * x[k] - 0.004 * wH[k]);
      if (profile.allowDraw) wD[k] += lr * (gD * x[k] - 0.004 * wD[k]);
      wA[k] += lr * (gA * x[k] - 0.004 * wA[k]);
    }
    bias[0] += lr * gH;
    if (profile.allowDraw) bias[1] += lr * gD;
    bias[2] += lr * gA;
    updates++;

    if (profile.eligibleModels.includes('dixon_coles')) {
      dcHist.push({ hs, as, lh: expH, la: expA });
    }
    if (profile.scoringKind === 'points') {
      marginHist.push(hs - as);
      totalHist.push(hs + as);
    }

    const expE = eloExpect(hElo + profile.eloHomeAdv - aElo);
    const actS = actual === 'home' ? 1 : actual === 'draw' ? 0.5 : 0;
    const gd = Math.abs(hs - as);
    const mov =
      profile.scoringKind === 'points'
        ? Math.log(gd + 2) * 0.55
        : Math.log(gd + 1) * (2.2 / ((hElo - aElo) * 0.001 + 2.2));
    const delta = profile.eloKFactor * Math.max(1, Math.min(2.2, mov || 1)) * (actS - expE);
    eloMap.set(m.home_team_norm, hElo + delta);
    eloMap.set(m.away_team_norm, aElo - delta);

    gfMap.set(m.home_team_norm, (gfMap.get(m.home_team_norm) ?? 0) + hs);
    gaMap.set(m.home_team_norm, (gaMap.get(m.home_team_norm) ?? 0) + as);
    gpMap.set(m.home_team_norm, hGp + 1);
    gfMap.set(m.away_team_norm, (gfMap.get(m.away_team_norm) ?? 0) + as);
    gaMap.set(m.away_team_norm, (gaMap.get(m.away_team_norm) ?? 0) + hs);
    gpMap.set(m.away_team_norm, aGp + 1);

    const hF = formMap.get(m.home_team_norm) ?? [];
    const aF = formMap.get(m.away_team_norm) ?? [];
    hF.push(actual === 'home' ? 'W' : actual === 'draw' ? 'D' : 'L');
    aF.push(actual === 'away' ? 'W' : actual === 'draw' ? 'D' : 'L');
    formMap.set(m.home_team_norm, hF.slice(-10));
    formMap.set(m.away_team_norm, aF.slice(-10));

    hv.p++;
    av.p++;
    if (actual === 'home') {
      hv.w++;
      av.l++;
      lgH++;
      if (flipped) rawH2h.aw++;
      else rawH2h.hw++;
    } else if (actual === 'away') {
      hv.l++;
      av.w++;
      lgA++;
      if (flipped) rawH2h.hw++;
      else rawH2h.aw++;
    } else {
      hv.d++;
      av.d++;
      lgD++;
      rawH2h.d++;
    }
    hvMap.set(m.home_team_norm, hv);
    avMap.set(m.away_team_norm, av);
    h2hMap.set(h2hKey, rawH2h);
    cumH += hs;
    cumA += as;
    seen++;
  }

  return { profile, matches, steps };
}

function evalTripletSlice(
  slice: SportStep[],
  getProb: (s: SportStep) => ProbTriplet,
  allowDraw: boolean
): { n: number; brier: number; logLoss: number; accuracy: number; ece: number | null } {
  if (slice.length === 0) return { n: 0, brier: 0, logLoss: 0, accuracy: 0, ece: null };
  let brier = 0,
    ll = 0,
    hits = 0;
  const bins = Array.from({ length: 10 }, () => ({ predSum: 0, obsSum: 0, count: 0 }));

  for (const s of slice) {
    const p = getProb(s);
    const yH = s.actual === 'home' ? 1 : 0;
    const yD = s.actual === 'draw' ? 1 : 0;
    const yA = s.actual === 'away' ? 1 : 0;
    brier += (p.home - yH) ** 2 + (p.draw - yD) ** 2 + (p.away - yA) ** 2;
    const pAct = s.actual === 'home' ? p.home : s.actual === 'draw' ? p.draw : p.away;
    ll += -Math.log(clampP(pAct));
    const pred: 'home' | 'draw' | 'away' =
      p.home >= p.draw && p.home >= p.away ? 'home' : p.away >= p.draw ? 'away' : 'draw';
    if (pred === s.actual) hits++;
    const pairs: Array<[number, number]> = allowDraw
      ? [
          [p.home, yH],
          [p.draw, yD],
          [p.away, yA],
        ]
      : [
          [p.home, yH],
          [p.away, yA],
        ];
    for (const [pr, ob] of pairs) {
      const idx = Math.min(9, Math.max(0, Math.floor(pr * 10)));
      bins[idx].predSum += pr;
      bins[idx].obsSum += ob;
      bins[idx].count++;
    }
  }
  const n = slice.length;
  const ece = computeExpectedCalibrationError(
    bins
      .filter((b) => b.count > 0)
      .map((b) => ({
        predictedPct: (b.predSum / b.count) * 100,
        observedPct: (b.obsSum / b.count) * 100,
        count: b.count,
      }))
  );
  return {
    n,
    brier: brier / n,
    logLoss: ll / n,
    accuracy: (hits / n) * 100,
    ece,
  };
}

// Optimize weights on validation steps AND automatically prune models that worsen validation Log Loss
export function fitPrunedEnsemble(
  valSteps: SportStep[],
  eligibleModels: string[],
  allowDraw: boolean
): {
  weights: Record<string, number>;
  activeModels: string[];
  prunedModels: Array<{ model: string; reason: string }>;
  valLogLoss: number;
  valBrier: number;
  standaloneMetrics: Array<{ model: string; logLoss: number; brier: number; accuracy: number }>;
} {
  if (valSteps.length === 0 || eligibleModels.length === 0) {
    throw new Error('fitPrunedEnsemble requires non-empty validation steps and eligible models.');
  }
  const standaloneMetrics = eligibleModels
    .map((m) => {
      const ev = evalTripletSlice(valSteps, (s) => s.preds[m] ?? s.preds.elo, allowDraw);
      return {
        model: m,
        logLoss: Number(ev.logLoss.toFixed(4)),
        brier: Number(ev.brier.toFixed(4)),
        accuracy: Number(ev.accuracy.toFixed(2)),
      };
    })
    .sort((a, b) => a.logLoss - b.logLoss);

  // Greedy forward selection & pruning: start from best standalone model, add others ONLY if they improve val Log Loss
  let active: string[] = [standaloneMetrics[0].model];
  const pruned: Array<{ model: string; reason: string }> = [];

  const optimizeSubset = (subset: string[]) => {
    const w: Record<string, number> = {};
    for (const m of eligibleModels) w[m] = 0;
    const eq = 1 / subset.length;
    for (const m of subset) w[m] = eq;

    const blend = (candW: Record<string, number>) => (s: SportStep) => {
      let ph = 0,
        pd = 0,
        pa = 0;
      for (const m of subset) {
        const pm = s.preds[m];
        if (!pm) continue;
        ph += candW[m] * pm.home;
        pd += candW[m] * pm.draw;
        pa += candW[m] * pm.away;
      }
      return norm3(ph, pd, pa, allowDraw);
    };

    let bestEv = evalTripletSlice(valSteps, blend(w), allowDraw);
    if (subset.length > 1 && valSteps.length >= 15) {
      for (const step of [0.1, 0.05, 0.025]) {
        for (let iter = 0; iter < 6; iter++) {
          let changed = false;
          for (const inc of subset) {
            for (const dec of subset) {
              if (inc === dec || w[dec] < step) continue;
              const cand = { ...w };
              cand[inc] += step;
              cand[dec] -= step;
              const ev = evalTripletSlice(valSteps, blend(cand), allowDraw);
              if (ev.logLoss < bestEv.logLoss - 1e-4) {
                w[inc] = cand[inc];
                w[dec] = cand[dec];
                bestEv = ev;
                changed = true;
              }
            }
          }
          if (!changed) break;
        }
      }
    }
    const sum = subset.reduce((a, m) => a + w[m], 0) || 1;
    for (const m of subset) w[m] = Number((w[m] / sum).toFixed(3));
    return { weights: w, ev: bestEv };
  };

  let bestPack = optimizeSubset(active);

  for (let i = 1; i < standaloneMetrics.length; i++) {
    const candModel = standaloneMetrics[i].model;
    const trialSubset = [...active, candModel];
    const trialPack = optimizeSubset(trialSubset);
    // Strict anti-overfitting gate: include ONLY if adding the model strictly improves validation Log Loss
    if (trialPack.ev.logLoss < bestPack.ev.logLoss - 0.0005 && trialPack.weights[candModel] > 0.01) {
      active = trialSubset;
      bestPack = trialPack;
    } else {
      pruned.push({
        model: candModel,
        reason: `Excluded automatically: val Log Loss ${standaloneMetrics[i].logLoss.toFixed(4)} did not improve ensemble (${bestPack.ev.logLoss.toFixed(4)} → ${trialPack.ev.logLoss.toFixed(4)}).`,
      });
    }
  }

  return {
    weights: bestPack.weights,
    activeModels: active,
    prunedModels: pruned,
    valLogLoss: Number(bestPack.ev.logLoss.toFixed(4)),
    valBrier: Number(bestPack.ev.brier.toFixed(4)),
    standaloneMetrics,
  };
}

// Evaluate each supported market separately (1X2/ML, Over/Under, BTTS, Asian Handicap, Correct Score)
export function evaluateSportMarkets(sportId = 'football', leagueName?: string): {
  sportId: string;
  sportLabel: string;
  sampleSize: number;
  dateRange: { from: string | null; to: string | null };
  eligibleModels: string[];
  markets: SportMarketEvalRow[];
  warnings: string[];
} {
  const { profile, steps } = buildSportChronologicalSteps(sportId, leagueName);
  const warnings: string[] = [];
  if (steps.length < 20) {
    return {
      sportId: profile.sportId,
      sportLabel: profile.label,
      sampleSize: steps.length,
      dateRange: {
        from: steps[0]?.match.match_date ?? null,
        to: steps[steps.length - 1]?.match.match_date ?? null,
      },
      eligibleModels: profile.eligibleModels,
      markets: [],
      warnings: [
        `Insufficient verified finished ${profile.label} matches (${steps.length} found; minimum 20 required for market-level backtesting).`,
      ],
    };
  }

  // Evaluate out-of-sample (last 40% chronologically; never include training warmup)
  const testStart = Math.max(10, Math.floor(steps.length * 0.6));
  const valStart = Math.max(8, Math.floor(steps.length * 0.4));
  const valSteps = steps.slice(valStart, testStart);
  const testSteps = steps.slice(testStart);

  const ensembleFit = fitPrunedEnsemble(valSteps, profile.eligibleModels, profile.allowDraw);
  const evalBinary = (
    items: Array<{ prob: number; actual: boolean }>
  ): { n: number; brier: number | null; ll: number | null; acc: number | null; ece: number | null; baseBrier: number | null } => {
    if (items.length === 0) return { n: 0, brier: null, ll: null, acc: null, ece: null, baseBrier: null };
    let brier = 0,
      ll = 0,
      hits = 0,
      obsSum = 0;
    const bins = Array.from({ length: 10 }, () => ({ predSum: 0, obsSum: 0, count: 0 }));
    for (const it of items) {
      const y = it.actual ? 1 : 0;
      const p = clampP(it.prob);
      brier += (p - y) ** 2;
      ll += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
      if ((p >= 0.5) === it.actual) hits++;
      obsSum += y;
      const idx = Math.min(9, Math.max(0, Math.floor(p * 10)));
      bins[idx].predSum += p;
      bins[idx].obsSum += y;
      bins[idx].count++;
    }
    const n = items.length;
    const baseRate = obsSum / n;
    const ece = computeExpectedCalibrationError(
      bins
        .filter((b) => b.count > 0)
        .map((b) => ({
          predictedPct: (b.predSum / b.count) * 100,
          observedPct: (b.obsSum / b.count) * 100,
          count: b.count,
        }))
    );
    return {
      n,
      brier: Number((brier / n).toFixed(4)),
      ll: Number((ll / n).toFixed(4)),
      acc: Number(((hits / n) * 100).toFixed(1)),
      ece,
      baseBrier: Number((baseRate * (1 - baseRate)).toFixed(4)),
    };
  };

  const markets: SportMarketEvalRow[] = [];

  // 1) 1X2 or Moneyline
  const mainEv = evalTripletSlice(
    testSteps,
    (s) => {
      let ph = 0,
        pd = 0,
        pa = 0;
      for (const m of ensembleFit.activeModels) {
        const pm = s.preds[m];
        if (!pm) continue;
        ph += (ensembleFit.weights[m] ?? 0) * pm.home;
        pd += (ensembleFit.weights[m] ?? 0) * pm.draw;
        pa += (ensembleFit.weights[m] ?? 0) * pm.away;
      }
      return norm3(ph, pd, pa, profile.allowDraw);
    },
    profile.allowDraw
  );
  const hFreq = testSteps.filter((s) => s.actual === 'home').length / testSteps.length;
  const dFreq = testSteps.filter((s) => s.actual === 'draw').length / testSteps.length;
  const aFreq = testSteps.filter((s) => s.actual === 'away').length / testSteps.length;
  const mainBaseBrier = Number(
    (
      testSteps.reduce(
        (acc, s) =>
          acc +
          (hFreq - (s.actual === 'home' ? 1 : 0)) ** 2 +
          (dFreq - (s.actual === 'draw' ? 1 : 0)) ** 2 +
          (aFreq - (s.actual === 'away' ? 1 : 0)) ** 2,
        0
      ) / testSteps.length
    ).toFixed(4)
  );
  markets.push({
    market: profile.allowDraw ? '1X2' : 'ML',
    label: profile.allowDraw ? '1X2 Full-Time Result' : 'Moneyline (2-Way)',
    line: '-',
    sampleSize: mainEv.n,
    brierScore: Number(mainEv.brier.toFixed(4)),
    logLoss: Number(mainEv.logLoss.toFixed(4)),
    accuracyPct: Number(mainEv.accuracy.toFixed(1)),
    ece: mainEv.ece,
    baselineBrier: mainBaseBrier,
    note: `Pruned ensemble (${ensembleFit.activeModels.join(', ')})`,
  });

  // 2) Over/Under
  if (profile.supportedMarkets.includes('OU')) {
    const ouItems = testSteps
      .filter((s) => s.ouOverProb !== null)
      .map((s) => ({
        prob: s.ouOverProb!,
        actual: s.match.home_score + s.match.away_score > profile.defaultOuLine,
      }));
    const r = evalBinary(ouItems);
    markets.push({
      market: 'OU',
      label: `Over / Under ${profile.defaultOuLine}`,
      line: String(profile.defaultOuLine),
      sampleSize: r.n,
      brierScore: r.brier,
      logLoss: r.ll,
      accuracyPct: r.acc,
      ece: r.ece,
      baselineBrier: r.baseBrier,
      note:
        profile.scoringKind === 'points'
          ? 'Gaussian totals distribution'
          : 'Dixon-Coles bivariate scoreline matrix',
    });
  }

  // 3) Both Teams To Score (BTTS)
  if (profile.supportedMarkets.includes('BTTS')) {
    const bttsItems = testSteps
      .filter((s) => s.bttsYesProb !== null)
      .map((s) => ({
        prob: s.bttsYesProb!,
        actual: s.match.home_score >= 1 && s.match.away_score >= 1,
      }));
    const r = evalBinary(bttsItems);
    markets.push({
      market: 'BTTS',
      label: 'Both Teams to Score',
      line: 'Yes/No',
      sampleSize: r.n,
      brierScore: r.brier,
      logLoss: r.ll,
      accuracyPct: r.acc,
      ece: r.ece,
      baselineBrier: r.baseBrier,
      note: 'Derived from Dixon-Coles bivariate matrix',
    });
  }

  // 4) Asian Handicap
  if (profile.supportedMarkets.includes('AH')) {
    const ahItems = testSteps
      .filter((s) => s.ahHomeProb !== null && s.match.home_score - s.match.away_score + profile.defaultAhLine !== 0)
      .map((s) => ({
        prob: s.ahHomeProb!,
        actual: s.match.home_score - s.match.away_score + profile.defaultAhLine > 0,
      }));
    const r = evalBinary(ahItems);
    markets.push({
      market: 'AH',
      label: `Asian Handicap (${profile.defaultAhLine > 0 ? '+' : ''}${profile.defaultAhLine})`,
      line: String(profile.defaultAhLine),
      sampleSize: r.n,
      brierScore: r.brier,
      logLoss: r.ll,
      accuracyPct: r.acc,
      ece: r.ece,
      baselineBrier: r.baseBrier,
      note: 'Pushes excluded; conditional 2-way cover probability',
    });
  }

  // 5) Correct Score (multiclass Brier/LL on exact score matrix)
  if (profile.supportedMarkets.includes('CS')) {
    const csSteps = testSteps.filter((s) => s.scoreMatrix !== null);
    let csLl = 0,
      csTopHit = 0;
    for (const s of csSteps) {
      const mat = s.scoreMatrix!;
      const hs = Math.min(mat.length - 1, s.match.home_score);
      const as = Math.min(mat[0].length - 1, s.match.away_score);
      csLl += -Math.log(clampP(mat[hs][as]));
      if (s.topPredictedScore === `${s.match.home_score}-${s.match.away_score}`) csTopHit++;
    }
    markets.push({
      market: 'CS',
      label: 'Correct Score (Exact Matrix)',
      line: `0-${profile.maxGoals}`,
      sampleSize: csSteps.length,
      brierScore: null,
      logLoss: csSteps.length > 0 ? Number((csLl / csSteps.length).toFixed(4)) : null,
      accuracyPct: csSteps.length > 0 ? Number(((csTopHit / csSteps.length) * 100).toFixed(1)) : null,
      ece: null,
      baselineBrier: null,
      note: 'Top-1 exact score hit rate (high inherent variance)',
    });
  }

  if (testSteps.length < profile.minSamplesForReliability) {
    warnings.push(
      `Out-of-sample test size is small (n=${testSteps.length}; recommended >= ${profile.minSamplesForReliability}). Market metrics are indicative only.`
    );
  }

  return {
    sportId: profile.sportId,
    sportLabel: profile.label,
    sampleSize: testSteps.length,
    dateRange: {
      from: testSteps[0]?.match.match_date ?? null,
      to: testSteps[testSteps.length - 1]?.match.match_date ?? null,
    },
    eligibleModels: profile.eligibleModels,
    markets,
    warnings,
  };
}

// Expanding Time-Series Cross-Validation (strictly disjoint train < val < test windows per fold)
// Fitting & pruning see ONLY post-warmup trainSlice; valSlice and testSlice are scored independently out-of-sample.
export function runRollingTimeSeriesCV(params: { sportId: string; leagueName?: string; folds?: number }) {
  const { profile, steps } = buildSportChronologicalSteps(params.sportId, params.leagueName);
  const folds = Math.max(2, Math.min(5, Math.floor(params.folds ?? 4)));
  if (steps.length < 36) {
    return {
      status: 'insufficient_data' as const,
      sportId: profile.sportId,
      sportLabel: profile.label,
      totalMatches: steps.length,
      folds: [],
      summary: null,
      prunedEnsemble: null,
      leakageAudit: null,
      warnings: [
        `Need at least 36 finished verified ${profile.label} matches for disjoint train/val/test rolling time-series cross-validation (currently ${steps.length}).`,
      ],
    };
  }

  const n = steps.length;
  const minTrain = Math.max(10, Math.floor(n * 0.15));
  const testTotal = Math.floor(n * 0.45);
  const foldSize = Math.max(5, Math.floor(testTotal / folds));
  const valWindow = Math.max(10, Math.floor(n * 0.18));

  const evalWeights = (slice: SportStep[], weights: Record<string, number>, activeModels: string[]) =>
    evalTripletSlice(
      slice,
      (s) => {
        let ph = 0,
          pd = 0,
          pa = 0;
        for (const m of activeModels) {
          const pm = s.preds[m];
          if (!pm) continue;
          ph += (weights[m] ?? 0) * pm.home;
          pd += (weights[m] ?? 0) * pm.draw;
          pa += (weights[m] ?? 0) * pm.away;
        }
        return norm3(ph, pd, pa, profile.allowDraw);
      },
      profile.allowDraw
    );

  const foldRows: Array<{
    fold: number;
    trainSize: number;
    trainFitSize: number;
    valSize: number;
    testSize: number;
    sampleSize: number;
    trainFrom: string;
    trainTo: string;
    valFrom: string;
    valTo: string;
    periodFrom: string;
    periodTo: string;
    testFrom: string;
    testTo: string;
    valLogLoss: number;
    valBrier: number;
    valEce: number | null;
    ensembleLogLoss: number;
    ensembleBrier: number;
    ensembleAccuracy: number;
    ensembleEce: number | null;
    bestSingleModel: string;
    bestSingleLogLoss: number;
    deltaVsBestSingle: number;
    activeModels: string[];
    perModelMetrics: Array<{
      model: string;
      logLoss: number;
      brier: number;
      accuracy: number;
      ece: number | null;
    }>;
  }> = [];

  for (let f = 0; f < folds; f++) {
    const valEnd = n - (folds - f) * foldSize;
    const testEnd = f === folds - 1 ? n : Math.min(n, valEnd + foldSize);
    const valStart = Math.max(minTrain, valEnd - valWindow);

    const trainSlice = steps.slice(0, valStart);
    const valSlice = steps.slice(valStart, valEnd);
    const testSlice = steps.slice(valEnd, testEnd);

    if (trainSlice.length < 8 || valSlice.length < 8 || testSlice.length === 0) continue;

    // Enforce STRICT chronological ordering (no shared kickoff timestamp across split boundaries!)
    const trainLastMs = Date.parse(trainSlice[trainSlice.length - 1].match.kickoff_at);
    const valFirstMs = Date.parse(valSlice[0].match.kickoff_at);
    const valLastMs = Date.parse(valSlice[valSlice.length - 1].match.kickoff_at);
    const testFirstMs = Date.parse(testSlice[0].match.kickoff_at);
    if (
      !Number.isFinite(trainLastMs) ||
      !Number.isFinite(valFirstMs) ||
      !Number.isFinite(valLastMs) ||
      !Number.isFinite(testFirstMs) ||
      trainLastMs >= valFirstMs ||
      valLastMs >= testFirstMs
    ) {
      continue;
    }

    // Fit weights & prune models STRICTLY inside post-warmup trainSlice (never valSlice or testSlice!)
    const trainWarmupEnd = Math.min(
      Math.max(4, Math.floor(trainSlice.length * 0.25)),
      Math.max(0, trainSlice.length - 6)
    );
    const trainFitSlice = trainSlice.slice(trainWarmupEnd);
    const fit = fitPrunedEnsemble(trainFitSlice, profile.eligibleModels, profile.allowDraw);

    // Independently score validation window (never seen by fitPrunedEnsemble)
    const valEv = evalWeights(valSlice, fit.weights, fit.activeModels);
    // Independently score unseen future test window (read-only evaluation; never used for tuning/selection)
    const ensEv = evalWeights(testSlice, fit.weights, fit.activeModels);

    let bestM = profile.eligibleModels[0];
    let bestLl = Infinity;
    const perModelMetrics: Array<{
      model: string;
      logLoss: number;
      brier: number;
      accuracy: number;
      ece: number | null;
    }> = [];
    for (const m of profile.eligibleModels) {
      const mEv = evalTripletSlice(testSlice, (s) => s.preds[m], profile.allowDraw);
      perModelMetrics.push({
        model: m,
        logLoss: Number(mEv.logLoss.toFixed(4)),
        brier: Number(mEv.brier.toFixed(4)),
        accuracy: Number(mEv.accuracy.toFixed(1)),
        ece: mEv.ece,
      });
      if (mEv.logLoss < bestLl) {
        bestLl = mEv.logLoss;
        bestM = m;
      }
    }

    foldRows.push({
      fold: f + 1,
      trainSize: trainSlice.length,
      trainFitSize: trainFitSlice.length,
      valSize: valSlice.length,
      testSize: testSlice.length,
      sampleSize: testSlice.length,
      trainFrom: trainSlice[0].match.kickoff_at,
      trainTo: trainSlice[trainSlice.length - 1].match.kickoff_at,
      valFrom: valSlice[0].match.kickoff_at,
      valTo: valSlice[valSlice.length - 1].match.kickoff_at,
      periodFrom: testSlice[0].match.match_date,
      periodTo: testSlice[testSlice.length - 1].match.match_date,
      testFrom: testSlice[0].match.kickoff_at,
      testTo: testSlice[testSlice.length - 1].match.kickoff_at,
      valLogLoss: Number(valEv.logLoss.toFixed(4)),
      valBrier: Number(valEv.brier.toFixed(4)),
      valEce: valEv.ece,
      ensembleLogLoss: Number(ensEv.logLoss.toFixed(4)),
      ensembleBrier: Number(ensEv.brier.toFixed(4)),
      ensembleAccuracy: Number(ensEv.accuracy.toFixed(1)),
      ensembleEce: ensEv.ece,
      bestSingleModel: bestM,
      bestSingleLogLoss: Number(bestLl.toFixed(4)),
      deltaVsBestSingle: Number((bestLl - ensEv.logLoss).toFixed(4)),
      activeModels: fit.activeModels,
      perModelMetrics,
    });
  }

  if (foldRows.length === 0) {
    return {
      status: 'insufficient_data' as const,
      sportId: profile.sportId,
      sportLabel: profile.label,
      totalMatches: steps.length,
      folds: [],
      summary: null,
      prunedEnsemble: null,
      leakageAudit: null,
      warnings: [
        `Could not construct strictly disjoint chronological train < validation < test folds from ${steps.length} ${profile.label} matches (check for duplicate kickoff timestamps across split boundaries).`,
      ],
    };
  }

  // Final pruned ensemble fitted strictly on post-warmup Train window (20%..60%), never seeing validation (60%..80%) or holdout (80%..100%)
  const finalTrainWarmup = Math.floor(steps.length * 0.2);
  const finalTrainEnd = Math.floor(steps.length * 0.6);
  const finalFitSlice = steps.slice(finalTrainWarmup, finalTrainEnd);
  const finalFit = fitPrunedEnsemble(finalFitSlice, profile.eligibleModels, profile.allowDraw);

  const avg = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const meanValLl = avg(foldRows.map((r) => r.valLogLoss));
  const meanLl = avg(foldRows.map((r) => r.ensembleLogLoss));
  const meanBrier = avg(foldRows.map((r) => r.ensembleBrier));
  const meanAcc = avg(foldRows.map((r) => r.ensembleAccuracy));
  const eceVals = foldRows.map((r) => r.ensembleEce).filter((v): v is number => v !== null);

  const trainPrecedesVal = foldRows.every((r) => Date.parse(r.trainTo) < Date.parse(r.valFrom));
  const valPrecedesTest = foldRows.every((r) => Date.parse(r.valTo) < Date.parse(r.testFrom));
  const testFoldsDisjoint = foldRows.every(
    (r, idx) => idx === 0 || Date.parse(foldRows[idx - 1].testTo) < Date.parse(r.testFrom)
  );

  return {
    status: 'ok' as const,
    sportId: profile.sportId,
    sportLabel: profile.label,
    totalMatches: steps.length,
    folds: foldRows,
    summary: {
      avgValLogLoss: meanValLl !== null ? Number(meanValLl.toFixed(4)) : null,
      avgLogLoss: meanLl !== null ? Number(meanLl.toFixed(4)) : null,
      avgBrier: meanBrier !== null ? Number(meanBrier.toFixed(4)) : null,
      avgAccuracy: meanAcc !== null ? Number(meanAcc.toFixed(1)) : null,
      avgEce: eceVals.length ? Number((eceVals.reduce((a, b) => a + b, 0) / eceVals.length).toFixed(4)) : null,
    },
    prunedEnsemble: finalFit,
    leakageAudit: {
      strictChronological: trainPrecedesVal && valPrecedesTest && testFoldsDisjoint,
      trainPrecedesVal,
      valPrecedesTest,
      testFoldsDisjoint,
      fitWindow: 'post_warmup_train_only',
      valWindow: 'independent_validation_only',
      testWindow: 'independent_future_reporting_only',
    },
    warnings: [
      'Expanding time-series CV strictly separates train < validation < test chronologically in every fold: fitPrunedEnsemble sees ONLY post-warmup train observations; validation and test windows are each scored independently out-of-sample.',
    ],
  };
}

// Controlled retraining: 60/20/20 chronological split.
// Weights & pruning are fitted STRICTLY inside post-warmup trainSlice.
// Candidate vs incumbent vs uniform baseline are compared INDEPENDENTLY on unseen valSlice for promotion.
// testSlice (holdout) is strictly reserved for independent post-hoc reporting.
export function retrainAndPromoteModel(params: {
  sportId: string;
  leagueName?: string;
}): {
  promoted: boolean;
  version: ModelVersionRecord;
  comparison: {
    activeModels: string[];
    prunedModels: Array<{ model: string; reason: string }>;
    standaloneMetrics: Array<{ model: string; logLoss: number; brier: number; accuracy: number }>;
    trainFitSize: number;
    trainFitLogLoss: number;
    trainFitBrier: number;
    valLogLoss: number;
    valBrier: number;
    valEce: number | null;
    baselineValLogLoss: number;
    activeValLogLossOnSameSet: number | null;
    holdoutLogLoss: number;
    holdoutBrier: number;
    holdoutEce: number | null;
    holdoutAccuracy: number;
    splitBoundaries: {
      trainFrom: string;
      trainTo: string;
      trainFitFrom: string;
      trainFitTo: string;
      valFrom: string;
      valTo: string;
      holdoutFrom: string;
      holdoutTo: string;
    };
  };
} {
  const leagueFilter = params.leagueName && params.leagueName !== 'all' ? params.leagueName : 'all';
  const { profile, steps } = buildSportChronologicalSteps(params.sportId, leagueFilter === 'all' ? undefined : leagueFilter);

  if (steps.length < MIN_TOTAL_RETRAIN_SIZE) {
    throw new Error(
      `Need at least ${MIN_TOTAL_RETRAIN_SIZE} finished verified ${profile.label} matches for controlled retraining with 60/20/20 split (train>=${MIN_TRAIN_SIZE}, val>=${MIN_VAL_SIZE}, holdout>=${MIN_HOLDOUT_SIZE}; found ${steps.length}).`
    );
  }

  const trainEnd = Math.floor(steps.length * 0.6);
  const valEnd = Math.floor(steps.length * 0.8);
  const trainSlice = steps.slice(0, trainEnd);
  const valSlice = steps.slice(trainEnd, valEnd);
  const testSlice = steps.slice(valEnd);

  if (trainSlice.length < MIN_TRAIN_SIZE || valSlice.length < MIN_VAL_SIZE || testSlice.length < MIN_HOLDOUT_SIZE) {
    throw new Error(
      `Split minimums not satisfied (train=${trainSlice.length}/${MIN_TRAIN_SIZE}, val=${valSlice.length}/${MIN_VAL_SIZE}, holdout=${testSlice.length}/${MIN_HOLDOUT_SIZE}).`
    );
  }

  // Fit strictly inside post-warmup trainSlice (NEVER touches valSlice or testSlice!)
  const trainWarmupEnd = Math.min(
    Math.max(6, Math.floor(trainSlice.length * 0.25)),
    Math.max(0, trainSlice.length - 15)
  );
  const trainFitSlice = trainSlice.slice(trainWarmupEnd);

  const marketType = profile.allowDraw ? '1X2' : 'ML';
  const fit = fitPrunedEnsemble(trainFitSlice, profile.eligibleModels, profile.allowDraw);

  const evalWeightsOnSlice = (slice: SportStep[], weights: Record<string, number>) => {
    const activeKeys = Object.keys(weights).filter((k) => (weights[k] ?? 0) > 0);
    return evalTripletSlice(
      slice,
      (s) => {
        let ph = 0,
          pd = 0,
          pa = 0;
        for (const m of activeKeys) {
          const pm = s.preds[m];
          if (!pm) continue;
          ph += (weights[m] ?? 0) * pm.home;
          pd += (weights[m] ?? 0) * pm.draw;
          pa += (weights[m] ?? 0) * pm.away;
        }
        return norm3(ph, pd, pa, profile.allowDraw);
      },
      profile.allowDraw
    );
  };

  // Independent candidate evaluation on unseen valSlice (NEVER seen by fitPrunedEnsemble!)
  const candValEv = evalWeightsOnSlice(valSlice, fit.weights);
  const candValLogLoss = Number(candValEv.logLoss.toFixed(4));
  const candValBrier = Number(candValEv.brier.toFixed(4));

  // Naive uniform baseline on exact same validation window (quality gate for initial model)
  const uniformProb = profile.allowDraw
    ? { home: 1 / 3, draw: 1 / 3, away: 1 / 3 }
    : { home: 0.5, draw: 0, away: 0.5 };
  const baselineValEv = evalTripletSlice(valSlice, () => uniformProb, profile.allowDraw);
  const baselineValLogLoss = Number(baselineValEv.logLoss.toFixed(4));

  // Evaluate currently active model (if any) on the EXACT SAME unseen validation set
  const currentActive = getActiveModelVersion(profile.sportId, marketType, leagueFilter);
  const activeValLogLossOnSameSet = currentActive
    ? Number(evalWeightsOnSlice(valSlice, currentActive.weights).logLoss.toFixed(4))
    : null;

  // Evaluate holdout STRICTLY AFTER selection/promotion inputs are sealed — reporting only!
  const testEv = evalWeightsOnSlice(testSlice, fit.weights);

  const { record, promoted } = registerCandidateModelVersion({
    sportId: profile.sportId,
    marketType,
    leagueFilter,
    weights: fit.weights,
    activeModels: fit.activeModels,
    prunedModels: fit.prunedModels,
    params: {
      eloHomeAdv: profile.eloHomeAdv,
      eloKFactor: profile.eloKFactor,
      scoringKind: profile.scoringKind,
      splitPolicy: 'chronological_60_20_20',
      fitPolicy: 'train_only_post_warmup',
      trainFitSize: trainFitSlice.length,
      trainFitLogLoss: fit.valLogLoss,
      minTrainSize: MIN_TRAIN_SIZE,
      minValSize: MIN_VAL_SIZE,
      minHoldoutSize: MIN_HOLDOUT_SIZE,
      promotionMetric: 'independent_validation_log_loss_only',
    },
    trainSize: trainSlice.length,
    validationSize: valSlice.length,
    holdoutSize: testSlice.length,
    valLogLoss: candValLogLoss,
    valBrier: candValBrier,
    holdoutLogLoss: Number(testEv.logLoss.toFixed(4)),
    holdoutBrier: Number(testEv.brier.toFixed(4)),
    holdoutEce: testEv.ece,
    holdoutAccuracy: Number(testEv.accuracy.toFixed(2)),
    activeValLogLossOnSameSet,
    baselineValLogLoss,
    valEce: candValEv.ece,
    minTrainSize: MIN_TRAIN_SIZE,
    minValSize: MIN_VAL_SIZE,
    minHoldoutSize: MIN_HOLDOUT_SIZE,
  });

  return {
    promoted,
    version: record,
    comparison: {
      activeModels: fit.activeModels,
      prunedModels: fit.prunedModels,
      standaloneMetrics: fit.standaloneMetrics,
      trainFitSize: trainFitSlice.length,
      trainFitLogLoss: fit.valLogLoss,
      trainFitBrier: fit.valBrier,
      valLogLoss: candValLogLoss,
      valBrier: candValBrier,
      valEce: candValEv.ece,
      baselineValLogLoss,
      activeValLogLossOnSameSet,
      holdoutLogLoss: Number(testEv.logLoss.toFixed(4)),
      holdoutBrier: Number(testEv.brier.toFixed(4)),
      holdoutEce: testEv.ece,
      holdoutAccuracy: Number(testEv.accuracy.toFixed(2)),
      splitBoundaries: {
        trainFrom: trainSlice[0].match.kickoff_at,
        trainTo: trainSlice[trainSlice.length - 1].match.kickoff_at,
        trainFitFrom: trainFitSlice[0].match.kickoff_at,
        trainFitTo: trainFitSlice[trainFitSlice.length - 1].match.kickoff_at,
        valFrom: valSlice[0].match.kickoff_at,
        valTo: valSlice[valSlice.length - 1].match.kickoff_at,
        holdoutFrom: testSlice[0].match.kickoff_at,
        holdoutTo: testSlice[testSlice.length - 1].match.kickoff_at,
      },
    },
  };
}

interface OutcomeClvBucket {
  count: number;
  avgClvPct: number | null;
  avgFairClvPct: number | null;
  positiveClvSharePct: number | null;
}

function summarizeClvPairs(pairs: Array<{ clvPct: number; fairClvPct: number }>): OutcomeClvBucket {
  if (pairs.length === 0) {
    return { count: 0, avgClvPct: null, avgFairClvPct: null, positiveClvSharePct: null };
  }
  const avgClv = pairs.reduce((s, p) => s + p.clvPct, 0) / pairs.length;
  const avgFair = pairs.reduce((s, p) => s + p.fairClvPct, 0) / pairs.length;
  const posShare = (pairs.filter((p) => p.clvPct > 0).length / pairs.length) * 100;
  return {
    count: pairs.length,
    avgClvPct: Number(avgClv.toFixed(2)),
    avgFairClvPct: Number(avgFair.toFixed(2)),
    positiveClvSharePct: Number(posShare.toFixed(1)),
  };
}

// Compute unbiased Crystalbet & benchmark True CLV across ALL valid outcomes (Home, Draw, Away)
// Strict requirements: prematch only, opening_at & closing_at present with closing >= opening,
// complete 3-way odds for 1X2 (2-way for ML), margin removed on BOTH opening & closing odds, zero current_* fallback.
export function computeCrystalbetClvSummary(sportId = 'all') {
  const clauses = [
    "ho.source_type != 'demo'",
    "hm.source_type != 'demo'",
    "ho.odds_phase = 'prematch'",
    "ho.market_type IN ('1X2', 'ML')",
    'ho.opening_at IS NOT NULL',
    'ho.closing_at IS NOT NULL',
    'ho.opening_home IS NOT NULL AND ho.opening_home > 1',
    'ho.opening_away IS NOT NULL AND ho.opening_away > 1',
    'ho.closing_home IS NOT NULL AND ho.closing_home > 1',
    'ho.closing_away IS NOT NULL AND ho.closing_away > 1',
    "NOT EXISTS (SELECT 1 FROM data_quarantine dq WHERE dq.status = 'quarantined' AND dq.entity_type = 'match' AND dq.entity_id = hm.id)",
    "NOT EXISTS (SELECT 1 FROM data_quarantine dq WHERE dq.status = 'quarantined' AND dq.entity_type = 'odds' AND dq.entity_id = ho.id)",
  ];
  const args: string[] = [];
  if (sportId !== 'all') {
    clauses.push('hm.sport_id = ?');
    args.push(sportId === 'ice-hockey' ? 'hockey' : sportId);
  }
  const rows = db
    .prepare(`
      SELECT ho.is_crystalbet, b.name AS bookmaker_name, ho.market_type,
             ho.opening_home, ho.opening_draw, ho.opening_away, ho.opening_at,
             ho.closing_home, ho.closing_draw, ho.closing_away, ho.closing_at
      FROM historical_odds ho
      JOIN bookmakers b ON b.id = ho.bookmaker_id
      JOIN historical_matches hm ON hm.id = ho.match_id
      WHERE ${clauses.join(' AND ')}
    `)
    .all(...args) as Array<{
    is_crystalbet: number;
    bookmaker_name: string;
    market_type: '1X2' | 'ML';
    opening_home: number;
    opening_draw: number | null;
    opening_away: number;
    opening_at: string;
    closing_home: number;
    closing_draw: number | null;
    closing_away: number;
    closing_at: string;
  }>;

  type Pair = { clvPct: number; fairClvPct: number };
  const makeSide = () => ({
    all: [] as Pair[],
    home: [] as Pair[],
    draw: [] as Pair[],
    away: [] as Pair[],
    marketRows: 0,
  });
  const cb = makeSide();
  const bm = makeSide();
  let excludedIncompleteCount = 0;

  for (const r of rows) {
    const outcomes: Array<'home' | 'draw' | 'away'> =
      r.market_type === '1X2' ? ['home', 'draw', 'away'] : ['home', 'away'];

    const legResults = outcomes.map((outcome) =>
      computeMarketTrueClv({
        marketType: r.market_type,
        outcome,
        opening: {
          home: r.opening_home,
          draw: r.opening_draw,
          away: r.opening_away,
          at: r.opening_at,
        },
        closing: {
          home: r.closing_home,
          draw: r.closing_draw,
          away: r.closing_away,
          at: r.closing_at,
        },
      })
    );

    if (legResults.some((res) => !res.valid || res.clvPct === null || res.fairClvPct === null)) {
      excludedIncompleteCount++;
      continue;
    }

    const target = r.is_crystalbet === 1 ? cb : bm;
    target.marketRows++;
    for (const res of legResults) {
      const pair: Pair = { clvPct: res.clvPct as number, fairClvPct: res.fairClvPct as number };
      target.all.push(pair);
      target[res.outcome].push(pair);
    }
  }

  const cbAll = summarizeClvPairs(cb.all);
  const bmAll = summarizeClvPairs(bm.all);

  return {
    status: cb.marketRows + bm.marketRows > 0 ? ('ok' as const) : ('insufficient_data' as const),
    oddsProvenance: 'verified_prematch_opening_and_closing_only' as const,
    sampleCount: cb.marketRows + bm.marketRows,
    legCount: cb.all.length + bm.all.length,
    excludedIncompleteCount,
    crystalbetCount: cb.marketRows,
    crystalbetLegCount: cb.all.length,
    benchmarkCount: bm.marketRows,
    benchmarkLegCount: bm.all.length,
    crystalbetAvgClvPct: cbAll.avgClvPct,
    crystalbetAvgFairClvPct: cbAll.avgFairClvPct,
    benchmarkAvgClvPct: bmAll.avgClvPct,
    benchmarkAvgFairClvPct: bmAll.avgFairClvPct,
    positiveClvSharePct: cbAll.positiveClvSharePct,
    byOutcome: {
      crystalbet: {
        home: summarizeClvPairs(cb.home),
        draw: summarizeClvPairs(cb.draw),
        away: summarizeClvPairs(cb.away),
      },
      benchmark: {
        home: summarizeClvPairs(bm.home),
        draw: summarizeClvPairs(bm.draw),
        away: summarizeClvPairs(bm.away),
      },
    },
  };
}
