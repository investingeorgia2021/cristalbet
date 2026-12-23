import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Brain,
  Play,
  RefreshCw,
  TrendingUp,
} from 'lucide-react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';
import type { AIAnalysisResult, Language } from '../../types';
import type { HistMatchRow } from './DataAndOddsViews';

const panel = 'rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6';
const field =
  'w-full h-9 px-3 rounded-lg bg-[#070D19] border border-slate-700/80 text-xs sm:text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-sky-500';
const btnPrimary =
  'h-9 px-4 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white text-xs sm:text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors whitespace-nowrap';

const tooltipStyle = {
  backgroundColor: '#0A1122',
  borderColor: 'rgba(56,189,248,0.35)',
  borderRadius: '10px',
  color: '#F1F5F9',
  fontSize: '12px',
};

interface TeamRatingRow {
  team: string;
  elo: number;
  matchesPlayed: number;
  wins: number;
  draws: number;
  losses: number;
  goalsFor: number;
  goalsAgainst: number;
  homeWins: number;
  homeMatches: number;
  awayWins: number;
  awayMatches: number;
  recentForm: Array<'W' | 'D' | 'L'>;
  momentumIndex: number;
  attackRating: number;
  defenseRating: number;
}

/* ---------------- 6. Team & Player Analytics ---------------- */
export function TeamPlayerAnalyticsSection() {
  const [sport, setSport] = useState('football');
  const [ratings, setRatings] = useState<{
    sampleSize: number;
    avgHomeGoals: number;
    avgAwayGoals: number;
    teams: TeamRatingRow[];
  } | null>(null);
  const [players, setPlayers] = useState<Array<Record<string, unknown>>>([]);
  const [playerQuery, setPlayerQuery] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [rRes, pRes] = await Promise.all([
        fetch(`/api/historical/teams/ratings?sport=${encodeURIComponent(sport)}`),
        fetch(`/api/historical/players?q=${encodeURIComponent(playerQuery)}`),
      ]);
      if (rRes.ok) setRatings(await rRes.json());
      if (pRes.ok) {
        const pData = await pRes.json();
        setPlayers(pData.players ?? []);
      }
    } finally {
      setLoading(false);
    }
  }, [sport, playerQuery]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="font-display font-bold text-xl sm:text-2xl text-white">Team & Player Analytics</h2>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            Chronologically computed Elo ratings, home/away splits, Poisson attack/defense strengths, momentum, and stored player stats.
          </p>
        </div>
        <select value={sport} onChange={(e) => setSport(e.target.value)} className={field + ' sm:!w-44'}>
          {['football', 'basketball', 'tennis', 'volleyball', 'hockey', 'baseball', 'handball', 'rugby'].map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
      </div>

      {/* Elo & Strength Leaderboard */}
      <div className={panel}>
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <h3 className="font-display font-semibold text-sm text-white">Computed Team Strength & Elo Ratings</h3>
          <span className="text-xs text-slate-400 font-mono-num">
            {ratings?.sampleSize ?? 0} verified finished matches · Avg Home {ratings?.avgHomeGoals ?? 0} / Away {ratings?.avgAwayGoals ?? 0}
          </span>
        </div>

        {loading ? (
          <div className="py-8 text-center text-xs text-slate-400">Computing ratings...</div>
        ) : !ratings || ratings.teams.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-400">
            No verified finished matches for {sport} yet. Sync OpenLigaDB or import historical results to generate Elo ratings.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 pr-3">#</th>
                  <th className="py-2 px-2">Team</th>
                  <th className="py-2 px-2 text-right">Elo</th>
                  <th className="py-2 px-2 text-right">P / W-D-L</th>
                  <th className="py-2 px-2 text-right">Home W%</th>
                  <th className="py-2 px-2 text-right">Away W%</th>
                  <th className="py-2 px-2 text-right">Atk / Def</th>
                  <th className="py-2 px-2 text-right">Momentum</th>
                  <th className="py-2 pl-2 text-right">Form (5)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {ratings.teams.slice(0, 40).map((t, idx) => (
                  <tr key={t.team} className="hover:bg-[#0D1629]">
                    <td className="py-2.5 pr-3 font-mono-num text-slate-500">{idx + 1}</td>
                    <td className="py-2.5 px-2 text-white font-medium">{t.team}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num font-bold text-sky-300">{t.elo}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-slate-300">
                      {t.matchesPlayed} · {t.wins}-{t.draws}-{t.losses}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-slate-300">
                      {t.homeMatches ? `${((t.homeWins / t.homeMatches) * 100).toFixed(0)}%` : '—'}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-slate-300">
                      {t.awayMatches ? `${((t.awayWins / t.awayMatches) * 100).toFixed(0)}%` : '—'}
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-slate-300">
                      {t.attackRating.toFixed(2)} / {t.defenseRating.toFixed(2)}
                    </td>
                    <td
                      className={`py-2.5 px-2 text-right font-mono-num font-semibold ${
                        t.momentumIndex >= 0 ? 'text-emerald-300' : 'text-rose-300'
                      }`}
                    >
                      {t.momentumIndex >= 0 ? `+${t.momentumIndex}` : t.momentumIndex}
                    </td>
                    <td className="py-2.5 pl-2 text-right">
                      <span className="inline-flex items-center gap-1 font-mono-num">
                        {t.recentForm.map((f, i) => (
                          <span
                            key={i}
                            className={`w-5 h-5 rounded text-[10px] font-bold inline-flex items-center justify-center ${
                              f === 'W'
                                ? 'bg-emerald-500/20 text-emerald-300'
                                : f === 'D'
                                ? 'bg-amber-500/20 text-amber-300'
                                : 'bg-rose-500/20 text-rose-300'
                            }`}
                          >
                            {f}
                          </span>
                        ))}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Historical Player Statistics & Absences */}
      <div className={panel + ' space-y-4'}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <h3 className="font-display font-semibold text-sm text-white">Historical Player Statistics & Absences</h3>
          <input
            value={playerQuery}
            onChange={(e) => setPlayerQuery(e.target.value)}
            placeholder="Search player name..."
            className={field + ' sm:!w-64'}
          />
        </div>
        {players.length === 0 ? (
          <p className="text-xs text-slate-400 py-4">
            No historical player statistics imported yet. Use the Data Import Center (&ldquo;Historical Player Statistics&rdquo;) to load player metrics and injury/absence logs.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 pr-3">Player</th>
                  <th className="py-2 px-2">Team / Date</th>
                  <th className="py-2 px-2 text-right">Min</th>
                  <th className="py-2 px-2 text-right">Goals/Pts</th>
                  <th className="py-2 px-2 text-right">Assists</th>
                  <th className="py-2 px-2 text-right">Rating</th>
                  <th className="py-2 pl-2 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {players.map((p) => (
                  <tr key={String(p.id)}>
                    <td className="py-2.5 pr-3 text-white font-medium">{String(p.player_name)}</td>
                    <td className="py-2.5 px-2 text-slate-300">
                      {String(p.team_name)} · <span className="font-mono-num text-slate-500">{String(p.match_date)}</span>
                    </td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-slate-300">{p.minutes_played != null ? Number(p.minutes_played) : '—'}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-sky-300">{p.goals_or_points != null ? Number(p.goals_or_points) : '—'}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-slate-300">{p.assists != null ? Number(p.assists) : '—'}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-white">{p.rating != null ? Number(p.rating).toFixed(1) : '—'}</td>
                    <td className="py-2.5 pl-2 text-right capitalize text-slate-400">{String(p.absence_status ?? 'available')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------- 7. AI Analysis (Real SQLite Historical Context) ---------------- */
export function HistoricalAiSection({
  matches,
  initialMatch,
  language,
}: {
  matches: HistMatchRow[];
  initialMatch: HistMatchRow | null;
  language: Language;
}) {
  const [selectedId, setSelectedId] = useState(initialMatch?.id ?? '');
  const [analysis, setAnalysis] = useState<AIAnalysisResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialMatch?.id) setSelectedId(initialMatch.id);
    else if (!selectedId && matches.length > 0) setSelectedId(matches[0].id);
  }, [initialMatch, matches, selectedId]);

  const currentMatch = matches.find((m) => m.id === selectedId) ?? null;

  const runAnalysis = async () => {
    if (!currentMatch) return;
    setLoading(true);
    setError(null);
    try {
      const detailRes = await fetch(`/api/historical/matches/${encodeURIComponent(currentMatch.id)}`);
      const detail = detailRes.ok ? await detailRes.json() : null;
      const predRes = await fetch('/api/historical/models/predict', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sportId: currentMatch.sport_id,
          homeTeam: currentMatch.home_team,
          awayTeam: currentMatch.away_team,
          model: 'ensemble',
        }),
      });
      const pred = predRes.ok ? await predRes.json() : null;

      const res = await fetch('/api/analyze-match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          language,
          match: {
            source: currentMatch.source_type,
            provider: currentMatch.provider_id,
            sport: currentMatch.sport_id,
            league: currentMatch.league_name,
            kickoffAt: currentMatch.kickoff_at,
            homeTeam: currentMatch.home_team,
            awayTeam: currentMatch.away_team,
            status: currentMatch.status,
            score:
              currentMatch.home_score !== null && currentMatch.away_score !== null
                ? `${currentMatch.home_score}-${currentMatch.away_score}`
                : 'unplayed',
            modelPrediction: pred,
            storedOdds: detail?.odds ?? [],
            teamStats: detail?.teamStats ?? [],
          },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'AI analysis failed');
      setAnalysis(data.analysis);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to run AI analysis');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display font-bold text-xl sm:text-2xl text-white">AI Historical Intelligence</h2>
        <p className="text-xs sm:text-sm text-slate-400 mt-1">
          Runs Gemini analysis over verified SQLite fixtures, live computed Elo/Poisson metrics, and stored Crystalbet vs benchmark odds with explicit provenance.
        </p>
      </div>

      <div className={panel + ' space-y-5'}>
        <div className="flex flex-col sm:flex-row gap-3">
          <select value={selectedId} onChange={(e) => setSelectedId(e.target.value)} className={field + ' flex-1'}>
            <option value="">Select stored historical match...</option>
            {matches.slice(0, 120).map((m) => (
              <option key={m.id} value={m.id}>
                {m.match_date} · {m.home_team} vs {m.away_team} ({m.source_type})
              </option>
            ))}
          </select>
          <button type="button" disabled={loading || !currentMatch} onClick={() => void runAnalysis()} className={btnPrimary}>
            <Brain className="w-4 h-4" />
            {loading ? 'Analyzing...' : 'Generate AI Briefing'}
          </button>
        </div>

        {error && (
          <div className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200 flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" /> {error}
          </div>
        )}

        {!analysis && !loading && (
          <p className="text-xs text-slate-400 py-6 text-center">
            {matches.length === 0
              ? 'No verified SQLite fixtures available yet. Sync OpenLigaDB or import CSV/Excel history first.'
              : 'Select a fixture and click "Generate AI Briefing" to produce a quantitative assessment.'}
          </p>
        )}

        {analysis && (
          <div className="space-y-5 pt-2 border-t border-slate-800">
            <div>
              <div className="text-xs text-sky-400 font-semibold">
                Confidence: {analysis.confidenceRating} · Provenance: {currentMatch?.source_type}
              </div>
              <h3 className="font-display font-bold text-lg text-white mt-1">{analysis.headline}</h3>
              <p className="text-sm text-slate-300 mt-2 leading-relaxed">{analysis.executiveSummary}</p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {analysis.tacticalFactors.map((f, i) => (
                <div key={i} className="p-3.5 rounded-xl bg-[#0C1426] border border-slate-800">
                  <div className="text-xs font-semibold text-white">{f.title}</div>
                  <p className="text-xs text-slate-400 mt-1">{f.detail}</p>
                </div>
              ))}
            </div>
            <div className="text-xs text-slate-300 bg-[#0C1426] p-4 rounded-xl border border-slate-800">
              <strong className="text-sky-300">Market Efficiency:</strong> {analysis.marketEfficiencyNote}
            </div>
            <ul className="text-xs text-slate-400 list-disc list-inside space-y-1">
              {analysis.uncertaintyDrivers.map((u, i) => <li key={i}>{u}</li>)}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------- 8. Prediction Models (5-Model Learned Ensemble) ---------------- */
type EngineModel = 'ensemble' | 'elo' | 'poisson' | 'dixon_coles' | 'bayesian' | 'gbdt';

export function PredictionModelsSection() {
  const [sport, setSport] = useState('football');
  const [teams, setTeams] = useState<string[]>([]);
  const [homeTeam, setHomeTeam] = useState('');
  const [awayTeam, setAwayTeam] = useState('');
  const [model, setModel] = useState<EngineModel>('ensemble');
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    fetch(`/api/historical/teams/ratings?sport=${encodeURIComponent(sport)}`)
      .then((r) => (r.ok ? r.json() : { teams: [] }))
      .then((d) => {
        const names = (d.teams ?? []).map((t: { team: string }) => t.team);
        setTeams(names);
        if (names.length >= 2) {
          setHomeTeam(names[0]);
          setAwayTeam(names[1]);
        }
      })
      .catch(() => setTeams([]));
  }, [sport]);

  const handlePredict = async () => {
    if (!homeTeam || !awayTeam) return;
    setLoading(true);
    try {
      const res = await fetch('/api/historical/models/predict', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sportId: sport, homeTeam, awayTeam, model }),
      });
      if (res.ok) setResult(await res.json());
    } finally {
      setLoading(false);
    }
  };

  const probs = result?.probabilities as
    | { home: number; draw: number; away: number; over25: number | null; under25: number | null; btts: number | null }
    | undefined;
  const h2h = result?.h2hSummary as
    | { played: number; homeWins: number; draws: number; awayWins: number }
    | undefined;
  const breakdown = (result?.modelBreakdown ?? []) as Array<{
    model: string;
    label: string;
    home: number;
    draw: number;
    away: number;
    weightPct: number;
  }>;
  const cbImp = result?.crystalbetImplied as {
    home: number | null;
    draw: number | null;
    away: number | null;
    fairHome: number | null;
    fairDraw: number | null;
    fairAway: number | null;
    marginPct: number | null;
    homeOdds: number | null;
    drawOdds: number | null;
    awayOdds: number | null;
    driftHomePct: number | null;
  } | null | undefined;
  const mktAvg = result?.marketAverageImplied as {
    fairHome: number | null;
    fairDraw: number | null;
    fairAway: number | null;
    bookmakerCount: number;
    avgMarginPct: number | null;
  } | null | undefined;
  const factors = (result?.topFactors ?? []) as Array<{
    label: string;
    impact: number;
    direction: string;
    detail: string;
  }>;
  const similar = result?.similarCases as {
    bucketLabel: string;
    sampleSize: number;
    observedHomePct: number;
    observedDrawPct: number;
    observedAwayPct: number;
    avgGoals: number | null;
  } | null | undefined;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display font-bold text-xl sm:text-2xl text-white">
          Multi-Factor Prediction Engine (5 Models + Ensemble)
        </h2>
        <p className="text-xs sm:text-sm text-slate-400 mt-1">
          Combines Dynamic Elo, Independent Poisson, Dixon-Coles (time-decay), Bayesian Shrinkage, and Online Gradient Boosting using backtest-optimized weights. Outputs are probabilistic estimates — never guarantees.
        </p>
      </div>

      <div className={panel + ' grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end'}>
        <label className="text-xs text-slate-400">
          Sport
          <select value={sport} onChange={(e) => setSport(e.target.value)} className={field + ' mt-1'}>
            <option value="football">Football</option>
            <option value="basketball">Basketball</option>
            <option value="tennis">Tennis</option>
            <option value="hockey">Hockey</option>
          </select>
        </label>
        <label className="text-xs text-slate-400">
          Home Team
          <input list="hist-teams-list" value={homeTeam} onChange={(e) => setHomeTeam(e.target.value)} placeholder="Home team" className={field + ' mt-1'} />
        </label>
        <label className="text-xs text-slate-400">
          Away Team
          <input list="hist-teams-list" value={awayTeam} onChange={(e) => setAwayTeam(e.target.value)} placeholder="Away team" className={field + ' mt-1'} />
        </label>
        <label className="text-xs text-slate-400">
          Model Engine
          <select value={model} onChange={(e) => setModel(e.target.value as EngineModel)} className={field + ' mt-1'}>
            <option value="ensemble">Learned-Weight Ensemble (All 5)</option>
            <option value="dixon_coles">Dixon-Coles (Time-Decay)</option>
            <option value="elo">Dynamic Elo (MOV)</option>
            <option value="poisson">Independent Poisson</option>
            <option value="bayesian">Bayesian Shrinkage</option>
            <option value="gbdt">Gradient Boosting (GBDT)</option>
          </select>
        </label>
        <button type="button" disabled={loading || !homeTeam || !awayTeam} onClick={() => void handlePredict()} className={btnPrimary}>
          <TrendingUp className="w-4 h-4" /> Compute Forecast
        </button>
        <datalist id="hist-teams-list">
          {teams.map((t) => <option key={t} value={t} />)}
        </datalist>
      </div>

      {result && probs && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Main Forecast Card */}
            <div className={panel + ' lg:col-span-7 space-y-5'}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="font-display font-semibold text-base text-white">
                    {String(result.homeTeam)} vs {String(result.awayTeam)}
                  </h3>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    Most likely (probabilistic):{' '}
                    <span className="text-sky-300 font-semibold uppercase">{String(result.mostLikelyOutcome)}</span>
                    {' · '}Weights: {result.ensembleWeightsSource === 'learned_backtest' ? 'Backtest-optimized' : 'Equal fallback'}
                  </div>
                </div>
                <div className="text-right font-mono-num text-xs">
                  <div className="text-sky-300 font-semibold">
                    Confidence: {String(result.confidence)} · Agreement {Number(result.modelAgreementPct)}%
                  </div>
                  <div className="text-slate-500 text-[11px]">
                    n={Number(result.sampleSizeUsed)} · 95% Credible ±{Number(result.bayesianCredibleWidthPct)}%
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className="p-3.5 rounded-xl bg-[#0C1426] border border-slate-800">
                  <div className="text-xs text-slate-400">Home Win (1)</div>
                  <div className="font-mono-num text-2xl font-bold text-sky-300 mt-1">{probs.home}%</div>
                  <div className="text-[11px] text-slate-500 font-mono-num">
                    Elo {Number(result.homeElo)}
                    {cbImp?.fairHome != null ? ` · CB ${cbImp.fairHome}%` : ''}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl bg-[#0C1426] border border-slate-800">
                  <div className="text-xs text-slate-400">Draw (X)</div>
                  <div className="font-mono-num text-2xl font-bold text-slate-200 mt-1">{probs.draw}%</div>
                  <div className="text-[11px] text-slate-500 font-mono-num">
                    {cbImp?.fairDraw != null ? `CB ${cbImp.fairDraw}%` : probs.over25 !== null ? `O2.5 ${probs.over25}%` : '2-way sport'}
                  </div>
                </div>
                <div className="p-3.5 rounded-xl bg-[#0C1426] border border-slate-800">
                  <div className="text-xs text-slate-400">Away Win (2)</div>
                  <div className="font-mono-num text-2xl font-bold text-violet-300 mt-1">{probs.away}%</div>
                  <div className="text-[11px] text-slate-500 font-mono-num">
                    Elo {Number(result.awayElo)}
                    {cbImp?.fairAway != null ? ` · CB ${cbImp.fairAway}%` : ''}
                  </div>
                </div>
              </div>

              {/* Expected goals & Market consensus comparison */}
              <div className="flex flex-wrap gap-x-5 gap-y-2 pt-3 border-t border-slate-800 text-xs text-slate-300 font-mono-num">
                {result.expectedHomeGoals !== null && (
                  <>
                    <span>λ Home: <strong className="text-sky-300">{Number(result.expectedHomeGoals).toFixed(2)}</strong></span>
                    <span>λ Away: <strong className="text-violet-300">{Number(result.expectedAwayGoals).toFixed(2)}</strong></span>
                    {result.dixonColesRho !== null && <span>DC ρ: <strong className="text-white">{Number(result.dixonColesRho).toFixed(2)}</strong></span>}
                    {probs.over25 !== null && <span>O2.5 / U2.5: <strong className="text-white">{probs.over25}% / {probs.under25}%</strong></span>}
                    {probs.btts !== null && <span>BTTS: <strong className="text-white">{probs.btts}%</strong></span>}
                  </>
                )}
              </div>

              {(cbImp || mktAvg) && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2">
                  {cbImp && (
                    <div className="p-3 rounded-xl bg-[#071022] border border-sky-500/25 text-xs">
                      <div className="text-sky-300 font-semibold">Crystalbet De-Vigged ({cbImp.marginPct ?? '—'}% margin)</div>
                      <div className="font-mono-num text-slate-200 mt-1">
                        1: {cbImp.fairHome ?? '—'}% ({cbImp.homeOdds?.toFixed(2) ?? '—'}) · X: {cbImp.fairDraw ?? '—'}% · 2: {cbImp.fairAway ?? '—'}%
                      </div>
                    </div>
                  )}
                  {mktAvg && (
                    <div className="p-3 rounded-xl bg-[#071022] border border-slate-800 text-xs">
                      <div className="text-slate-300 font-semibold">Market Avg ({mktAvg.bookmakerCount} books, {mktAvg.avgMarginPct ?? '—'}% margin)</div>
                      <div className="font-mono-num text-slate-200 mt-1">
                        1: {mktAvg.fairHome ?? '—'}% · X: {mktAvg.fairDraw ?? '—'}% · 2: {mktAvg.fairAway ?? '—'}%
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Key Factors, Similar Cases & Uncertainty */}
            <div className={panel + ' lg:col-span-5 space-y-4'}>
              <h3 className="font-display font-semibold text-sm text-white">Key Factors &amp; Uncertainty</h3>
              <div className="space-y-2">
                {factors.map((f, i) => (
                  <div key={i} className="p-2.5 rounded-lg bg-[#0C1426] border border-slate-800/80 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="text-white font-medium">{f.label}</span>
                      <span
                        className={`font-mono-num font-semibold ${
                          f.direction === 'home' ? 'text-sky-300' : f.direction === 'away' ? 'text-violet-300' : 'text-slate-400'
                        }`}
                      >
                        {f.direction === 'home' ? '↗ Home' : f.direction === 'away' ? '↗ Away' : f.direction === 'draw' ? '↔ Draw' : 'Balanced'}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5">{f.detail}</div>
                  </div>
                ))}
              </div>

              {similar && (
                <div className="p-3 rounded-xl bg-[#071022] border border-slate-800 text-xs space-y-1">
                  <div className="text-sky-300 font-semibold">Historical Similar Cases ({similar.bucketLabel})</div>
                  <div className="font-mono-num text-slate-200">
                    n={similar.sampleSize} · 1: {similar.observedHomePct}% · X: {similar.observedDrawPct}% · 2: {similar.observedAwayPct}%
                    {similar.avgGoals !== null ? ` · Avg goals ${similar.avgGoals}` : ''}
                  </div>
                </div>
              )}

              {h2h && (
                <div className="text-xs text-slate-300 font-mono-num">
                  H2H ({h2h.played}): Home {h2h.homeWins} · Draw {h2h.draws} · Away {h2h.awayWins}
                </div>
              )}

              <ul className="space-y-1 text-[11px] text-amber-200/85 list-disc list-inside pt-1 border-t border-slate-800">
                {((result.uncertaintyReasons as string[]) ?? []).map((u, i) => (
                  <li key={i}>{u}</li>
                ))}
              </ul>
            </div>
          </div>

          {/* Individual Model Breakdown Table */}
          {breakdown.length > 0 && (
            <div className={panel + ' space-y-3'}>
              <h3 className="font-display font-semibold text-sm text-white">
                Individual Mathematical Models &amp; Ensemble Weights
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-xs text-left">
                  <thead className="text-slate-400 border-b border-slate-800">
                    <tr>
                      <th className="py-2 pr-3">Model</th>
                      <th className="py-2 px-2 text-right">Home %</th>
                      <th className="py-2 px-2 text-right">Draw %</th>
                      <th className="py-2 px-2 text-right">Away %</th>
                      <th className="py-2 pl-2 text-right">Ensemble Weight</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {breakdown.map((b) => (
                      <tr key={b.model}>
                        <td className="py-2.5 pr-3 text-white font-medium">{b.label}</td>
                        <td className="py-2.5 px-2 text-right font-mono-num text-sky-300">{b.home.toFixed(1)}%</td>
                        <td className="py-2.5 px-2 text-right font-mono-num text-slate-300">{b.draw.toFixed(1)}%</td>
                        <td className="py-2.5 px-2 text-right font-mono-num text-violet-300">{b.away.toFixed(1)}%</td>
                        <td className="py-2.5 pl-2 text-right font-mono-num text-emerald-300 font-semibold">{b.weightPct.toFixed(1)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* ---------------- 9. Backtesting, Holdout Comparison & Weight Optimization ---------------- */
export function BacktestingSection({
  adminToken,
  onNotify,
}: {
  adminToken: string;
  onNotify: (msg: string, isError?: boolean) => void;
}) {
  const [sportId, setSportId] = useState('football');
  const [modelName, setModelName] = useState<EngineModel>('ensemble');
  const [splitPolicy, setSplitPolicy] = useState<'walk_forward' | 'chronological_split'>('chronological_split');
  const [bookmakerScope, setBookmakerScope] = useState<'all' | 'crystalbet' | 'benchmark'>('all');
  const [minEdgePct, setMinEdgePct] = useState('3');
  const [running, setRunning] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [report, setReport] = useState<Record<string, unknown> | null>(null);
  const [comparison, setComparison] = useState<{
    sampleSize: number;
    validationSize: number;
    holdoutRange: { from: string | null; to: string | null };
    rows: Array<{
      model: string;
      label: string;
      sampleSize: number;
      brierScore: number | null;
      logLoss: number | null;
      accuracy: number | null;
      accuracyCiLow: number | null;
      accuracyCiHigh: number | null;
      weightPct: number | null;
    }>;
    warnings: string[];
  } | null>(null);
  const [history, setHistory] = useState<Array<Record<string, unknown>>>([]);

  const loadHistory = useCallback(async () => {
    const res = await fetch('/api/historical/backtest/evaluations');
    if (res.ok) setHistory(await res.json());
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const runBacktest = async (saveEvaluation: boolean) => {
    setRunning(true);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (saveEvaluation && adminToken) headers.Authorization = `Bearer ${adminToken}`;
      const res = await fetch('/api/historical/backtest/run', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          sportId,
          modelName,
          splitPolicy,
          bookmakerScope,
          minEdgePct: Number(minEdgePct),
          saveEvaluation,
          optimizeWeights: true,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Backtest failed');
      setReport(data);
      if (saveEvaluation) {
        onNotify(`Saved evaluation #${String(data.evaluationId ?? '').slice(0, 8)} and updated learned ensemble weights.`);
        void loadHistory();
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Backtest failed', true);
    } finally {
      setRunning(false);
    }
  };

  const runCompare = async () => {
    setComparing(true);
    try {
      const res = await fetch('/api/historical/models/compare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sportId, bookmakerScope }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Model comparison failed');
      setComparison(data);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Model comparison failed', true);
    } finally {
      setComparing(false);
    }
  };

  const learnedW = report?.learnedWeights as {
    weights?: Record<string, number>;
    valLogLoss?: number | null;
    baselineEqualLogLoss?: number | null;
  } | null | undefined;
  const leagueRows = (report?.leagueBreakdown ?? []) as Array<{
    key: string;
    sampleSize: number;
    brierScore: number;
    logLoss: number;
    accuracy: number;
    marketBrier: number | null;
  }>;
  const periodRows = (report?.periodBreakdown ?? []) as Array<{
    key: string;
    sampleSize: number;
    brierScore: number;
    logLoss: number;
    accuracy: number;
    marketBrier: number | null;
  }>;
  const holdout = report?.holdoutDateRange as { from: string | null; to: string | null } | undefined;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="font-display font-bold text-xl sm:text-2xl text-white">
            Holdout Backtesting &amp; Model Benchmarking
          </h2>
          <p className="text-xs sm:text-sm text-slate-400 mt-1">
            Strict zero-leakage chronological evaluation. Ensemble weights are learned strictly on validation data and scored on an untouched holdout period against the de-vigged market.
          </p>
        </div>
        <button type="button" disabled={comparing} onClick={() => void runCompare()} className="h-9 px-4 rounded-lg bg-[#0E1830] hover:bg-[#16264A] border border-sky-500/40 text-xs text-sky-300 font-semibold whitespace-nowrap">
          {comparing ? 'Comparing...' : 'Compare All 5 Models'}
        </button>
      </div>

      <div className={panel + ' grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 items-end'}>
        <label className="text-xs text-slate-400">
          Sport
          <select value={sportId} onChange={(e) => setSportId(e.target.value)} className={field + ' mt-1'}>
            <option value="football">Football</option>
            <option value="basketball">Basketball</option>
            <option value="tennis">Tennis</option>
            <option value="hockey">Hockey</option>
          </select>
        </label>
        <label className="text-xs text-slate-400">
          Model
          <select value={modelName} onChange={(e) => setModelName(e.target.value as EngineModel)} className={field + ' mt-1'}>
            <option value="ensemble">Learned Ensemble (All 5)</option>
            <option value="dixon_coles">Dixon-Coles</option>
            <option value="elo">Dynamic Elo</option>
            <option value="poisson">Poisson</option>
            <option value="bayesian">Bayesian</option>
            <option value="gbdt">Gradient Boosting</option>
          </select>
        </label>
        <label className="text-xs text-slate-400">
          Split Policy
          <select value={splitPolicy} onChange={(e) => setSplitPolicy(e.target.value as 'walk_forward' | 'chronological_split')} className={field + ' mt-1'}>
            <option value="chronological_split">60/20/20 Holdout Split</option>
            <option value="walk_forward">Walk-Forward Expanding</option>
          </select>
        </label>
        <label className="text-xs text-slate-400">
          Odds Scope
          <select value={bookmakerScope} onChange={(e) => setBookmakerScope(e.target.value as 'all' | 'crystalbet' | 'benchmark')} className={field + ' mt-1'}>
            <option value="all">All Stored Odds</option>
            <option value="crystalbet">Crystalbet Only</option>
            <option value="benchmark">External Benchmarks</option>
          </select>
        </label>
        <label className="text-xs text-slate-400">
          Min Edge %
          <input type="number" min="0" max="25" step="0.5" value={minEdgePct} onChange={(e) => setMinEdgePct(e.target.value)} className={field + ' mt-1 font-mono-num'} />
        </label>
        <div className="flex gap-2">
          <button type="button" disabled={running} onClick={() => void runBacktest(false)} className={btnPrimary + ' flex-1'}>
            <Play className="w-3.5 h-3.5" /> Run
          </button>
          <button
            type="button"
            disabled={running || !adminToken}
            onClick={() => void runBacktest(true)}
            title="Persist evaluation and learned ensemble weights to SQLite"
            className="h-9 px-3 rounded-lg bg-[#0E1830] hover:bg-[#16264A] disabled:opacity-40 border border-slate-700 text-xs text-sky-300 font-semibold whitespace-nowrap"
          >
            Save
          </button>
        </div>
      </div>

      {/* Head-to-Head All-Models Comparison */}
      {comparison && comparison.rows.length > 0 && (
        <div className={panel + ' space-y-3'}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-display font-semibold text-sm text-white">
              All-Models Holdout Benchmark (Untouched Test Period)
            </h3>
            <span className="text-xs font-mono-num text-slate-400">
              {comparison.holdoutRange.from} → {comparison.holdoutRange.to} (n={comparison.sampleSize})
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 pr-3">Model</th>
                  <th className="py-2 px-2 text-right">n</th>
                  <th className="py-2 px-2 text-right">Brier ↓</th>
                  <th className="py-2 px-2 text-right">Log Loss ↓</th>
                  <th className="py-2 px-2 text-right">Accuracy (95% CI)</th>
                  <th className="py-2 pl-2 text-right">Learned Wt.</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {comparison.rows.map((r) => (
                  <tr key={r.model} className={r.model === 'ensemble_learned' ? 'bg-blue-600/10' : ''}>
                    <td className="py-2.5 pr-3 text-white font-medium">{r.label}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-slate-400">{r.sampleSize}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-sky-300 font-semibold">{r.brierScore != null ? r.brierScore.toFixed(4) : '—'}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-slate-200">{r.logLoss != null ? r.logLoss.toFixed(4) : '—'}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-emerald-300">
                      {r.accuracy != null ? `${r.accuracy}% (${r.accuracyCiLow}–${r.accuracyCiHigh}%)` : '—'}
                    </td>
                    <td className="py-2.5 pl-2 text-right font-mono-num text-violet-300">
                      {r.weightPct != null ? `${r.weightPct}%` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {report && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
            <div className={panel}>
              <div className="text-xs text-slate-400">Holdout Sample</div>
              <div className="font-mono-num text-2xl font-bold text-white mt-1.5">{Number(report.sampleSize)}</div>
              <div className="text-[11px] text-slate-500">
                Train {Number(report.trainSize)} · Val {Number(report.validationSize)}
              </div>
              {holdout?.from && (
                <div className="text-[10px] text-sky-400/80 font-mono-num mt-0.5">
                  {holdout.from} → {holdout.to}
                </div>
              )}
            </div>
            <div className={panel}>
              <div className="text-xs text-slate-400">Brier Score</div>
              <div className="font-mono-num text-2xl font-bold text-sky-300 mt-1.5">
                {report.brierScore != null ? Number(report.brierScore).toFixed(4) : '—'}
              </div>
              <div className="text-[11px] text-slate-500 font-mono-num">
                {report.marketBrierScore != null ? `Market: ${Number(report.marketBrierScore).toFixed(4)}` : 'Lower is better'}
              </div>
            </div>
            <div className={panel}>
              <div className="text-xs text-slate-400">Log Loss</div>
              <div className="font-mono-num text-2xl font-bold text-white mt-1.5">
                {report.logLoss != null ? Number(report.logLoss).toFixed(4) : '—'}
              </div>
              <div className="text-[11px] text-slate-500 font-mono-num">
                {report.marketLogLoss != null ? `Market: ${Number(report.marketLogLoss).toFixed(4)}` : 'Cross-entropy'}
              </div>
            </div>
            <div className={panel}>
              <div className="text-xs text-slate-400">Top-1 Accuracy</div>
              <div className="font-mono-num text-2xl font-bold text-emerald-300 mt-1.5">
                {report.accuracy != null ? `${Number(report.accuracy).toFixed(1)}%` : '—'}
              </div>
              <div className="text-[11px] text-slate-500 font-mono-num">
                {report.accuracyCiLow != null ? `95% CI: ${Number(report.accuracyCiLow).toFixed(1)}–${Number(report.accuracyCiHigh).toFixed(1)}%` : '—'}
              </div>
            </div>
            <div className={panel}>
              <div className="text-xs text-slate-400">Simulated ROI</div>
              <div className="font-mono-num text-2xl font-bold text-violet-300 mt-1.5">
                {report.roiAvailable && report.roiPct != null ? `${Number(report.roiPct) > 0 ? '+' : ''}${Number(report.roiPct).toFixed(2)}%` : 'Omitted'}
              </div>
              <div className="text-[11px] text-slate-500 font-mono-num">
                {report.roiAvailable
                  ? `DD -${Number(report.maxDrawdownUnits).toFixed(2)}u · σ ${Number(report.stdDevUnits).toFixed(2)}`
                  : `${Number(report.roiEligibleSample)} odds-matched (<10)`}
              </div>
            </div>
          </div>

          {learnedW?.weights && (
            <div className={panel + ' flex flex-wrap items-center justify-between gap-4 text-xs'}>
              <div>
                <div className="font-display font-semibold text-white">Optimized Ensemble Weights (Validation Log-Loss Minimization)</div>
                <div className="text-slate-400 mt-0.5 font-mono-num">
                  Val LogLoss: {learnedW.valLogLoss ?? '—'} vs Equal-Weight Baseline: {learnedW.baselineEqualLogLoss ?? '—'}
                </div>
              </div>
              <div className="flex flex-wrap gap-2 font-mono-num">
                {Object.entries(learnedW.weights).map(([k, v]) => (
                  <span key={k} className="px-2.5 py-1 rounded-lg bg-[#0C1426] border border-slate-800 text-sky-300">
                    {k}: {(Number(v) * 100).toFixed(1)}%
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Warnings */}
          {Array.isArray(report.warnings) && report.warnings.length > 0 && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/8 p-4 space-y-1.5 text-xs text-amber-100/90">
              {(report.warnings as string[]).map((w, i) => (
                <div key={i} className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* Calibration & Equity Charts */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className={panel}>
              <h3 className="font-display font-semibold text-sm text-white mb-4">Calibration Curve (Predicted vs Observed)</h3>
              {(report.calibration as unknown[]).length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400">Insufficient evaluated sample for calibration bins.</div>
              ) : (
                <div className="h-64 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={report.calibration as Array<Record<string, unknown>>}>
                      <CartesianGrid stroke="rgba(148,163,184,0.1)" strokeDasharray="3 3" />
                      <XAxis dataKey="bin" stroke="#94A3B8" fontSize={11} tickLine={false} axisLine={false} />
                      <YAxis stroke="#94A3B8" fontSize={11} unit="%" tickLine={false} axisLine={false} />
                      <Tooltip contentStyle={tooltipStyle} />
                      <Legend wrapperStyle={{ fontSize: '12px' }} />
                      <Bar dataKey="predictedPct" name="Predicted %" fill="#2563EB" radius={[4, 4, 0, 0]} />
                      <Bar dataKey="observedPct" name="Observed %" fill="#38BDF8" radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>

            <div className={panel}>
              <h3 className="font-display font-semibold text-sm text-white mb-4">
                Simulated Equity &amp; Drawdown (Verified Odds Only)
              </h3>
              {!report.roiAvailable ? (
                <div className="py-12 text-center text-xs text-slate-400">
                  ROI equity curve is withheld because fewer than 10 evaluated fixtures have qualifying verified historical odds.
                </div>
              ) : (
                <div className="h-64 w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart data={report.equityCurve as Array<Record<string, unknown>>}>
                      <CartesianGrid stroke="rgba(148,163,184,0.1)" strokeDasharray="3 3" />
                      <XAxis dataKey="date" stroke="#94A3B8" fontSize={11} tickLine={false} axisLine={false} />
                      <YAxis stroke="#94A3B8" fontSize={11} unit="u" tickLine={false} axisLine={false} />
                      <Tooltip contentStyle={tooltipStyle} />
                      <Area type="monotone" dataKey="cumUnits" name="Cumulative Units" stroke="#38BDF8" fill="#2563EB" fillOpacity={0.22} />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              )}
            </div>
          </div>

          {/* League & Period Breakdowns */}
          {(leagueRows.length > 0 || periodRows.length > 0) && (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <div className={panel + ' space-y-3'}>
                <h3 className="font-display font-semibold text-sm text-white">Performance by League</h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="text-slate-400 border-b border-slate-800">
                      <tr>
                        <th className="py-2 pr-2">League</th>
                        <th className="py-2 px-2 text-right">n</th>
                        <th className="py-2 px-2 text-right">Brier</th>
                        <th className="py-2 px-2 text-right">Mkt Brier</th>
                        <th className="py-2 pl-2 text-right">Acc %</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {leagueRows.map((l) => (
                        <tr key={l.key}>
                          <td className="py-2 pr-2 text-white font-medium">{l.key}</td>
                          <td className="py-2 px-2 text-right font-mono-num text-slate-400">{l.sampleSize}</td>
                          <td className="py-2 px-2 text-right font-mono-num text-sky-300">{l.brierScore.toFixed(4)}</td>
                          <td className="py-2 px-2 text-right font-mono-num text-slate-300">{l.marketBrier != null ? l.marketBrier.toFixed(4) : '—'}</td>
                          <td className="py-2 pl-2 text-right font-mono-num text-emerald-300">{l.accuracy}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className={panel + ' space-y-3'}>
                <h3 className="font-display font-semibold text-sm text-white">Performance by Time Period</h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="text-slate-400 border-b border-slate-800">
                      <tr>
                        <th className="py-2 pr-2">Month</th>
                        <th className="py-2 px-2 text-right">n</th>
                        <th className="py-2 px-2 text-right">Brier</th>
                        <th className="py-2 px-2 text-right">Log Loss</th>
                        <th className="py-2 pl-2 text-right">Acc %</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/70">
                      {periodRows.map((p) => (
                        <tr key={p.key}>
                          <td className="py-2 pr-2 font-mono-num text-white">{p.key}</td>
                          <td className="py-2 px-2 text-right font-mono-num text-slate-400">{p.sampleSize}</td>
                          <td className="py-2 px-2 text-right font-mono-num text-sky-300">{p.brierScore.toFixed(4)}</td>
                          <td className="py-2 px-2 text-right font-mono-num text-slate-300">{p.logLoss.toFixed(4)}</td>
                          <td className="py-2 pl-2 text-right font-mono-num text-emerald-300">{p.accuracy}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Saved Evaluations History */}
      <div className={panel}>
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-display font-semibold text-sm text-white">Persisted Model Evaluations</h3>
          <button type="button" onClick={() => void loadHistory()} className="text-xs text-sky-400 hover:text-sky-300 inline-flex items-center gap-1">
            <RefreshCw className="w-3 h-3" /> Refresh
          </button>
        </div>
        {history.length === 0 ? (
          <p className="text-xs text-slate-400 py-4">No persisted backtest runs yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="text-slate-400 border-b border-slate-800">
                <tr>
                  <th className="py-2 pr-3">Date</th>
                  <th className="py-2 px-2">Model / Split</th>
                  <th className="py-2 px-2 text-right">Sample</th>
                  <th className="py-2 px-2 text-right">Brier</th>
                  <th className="py-2 px-2 text-right">Log Loss</th>
                  <th className="py-2 px-2 text-right">Accuracy</th>
                  <th className="py-2 pl-2 text-right">ROI</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {history.map((h) => (
                  <tr key={String(h.id)}>
                    <td className="py-2.5 pr-3 font-mono-num text-slate-400">{new Date(String(h.created_at)).toLocaleString()}</td>
                    <td className="py-2.5 px-2 text-white">{String(h.model_name)} · {String(h.split_policy)}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-slate-300">{Number(h.sample_size)}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-sky-300">{h.brier_score != null ? Number(h.brier_score).toFixed(4) : '—'}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-slate-300">{h.log_loss != null ? Number(h.log_loss).toFixed(4) : '—'}</td>
                    <td className="py-2.5 px-2 text-right font-mono-num text-emerald-300">{h.accuracy != null ? `${(Number(h.accuracy) * 100).toFixed(1)}%` : '—'}</td>
                    <td className="py-2.5 pl-2 text-right font-mono-num text-violet-300">{Number(h.roi_available) === 1 && h.roi_pct != null ? `${Number(h.roi_pct).toFixed(2)}%` : 'Omitted'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
