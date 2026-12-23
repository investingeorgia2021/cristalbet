import { useEffect, useState } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';
import { AlertCircle, Info, ShieldCheck } from 'lucide-react';
import type { Language } from '../types';
import { TRANSLATIONS } from '../i18n/translations';
import { ASSETS } from '../data/demoData';

interface AnalyticsDashboardProps {
  language: Language;
}

const tooltipStyle = {
  backgroundColor: '#0A1122',
  borderColor: 'rgba(56,189,248,0.35)',
  borderRadius: '10px',
  color: '#F1F5F9',
  fontSize: '12px',
};

interface LiveEval {
  id: string;
  model_name: string;
  sport_id: string;
  sample_size: number;
  accuracy: number | null;
  brier_score: number | null;
  log_loss: number | null;
  avg_clv_delta: number | null;
  roi_available: number;
  roi_pct: number | null;
  calibration: Array<{ bin: string; predictedPct: number; observedPct: number; count: number }>;
  created_at: string;
}

interface LiveDeepOdds {
  summary: {
    totalMarkets: number;
    matchedFinishedFixtures: number;
    avgCrystalbetMarginPct: number | null;
    avgBenchmarkMarginPct: number | null;
    marketBrier: number | null;
  };
  marketCalibration: Array<{ bin: string; predictedPct: number; observedPct: number; count: number }>;
  leagueBreakdown: Array<{
    league: string;
    markets: number;
    avgMarginPct: number | null;
    marketBrier: number | null;
    modelBrier: number | null;
  }>;
}

export function AnalyticsDashboard({ language }: AnalyticsDashboardProps) {
  const t = TRANSLATIONS[language];
  const [loading, setLoading] = useState(true);
  const [overview, setOverview] = useState<{
    counts: {
      historicalMatches: number;
      finishedMatches: number;
      crystalbetOddsRows: number;
      oddsSnapshots: number;
    };
  } | null>(null);
  const [dqScore, setDqScore] = useState<{ overallScore: number; qualityTier: string } | null>(null);
  const [evals, setEvals] = useState<LiveEval[]>([]);
  const [clv, setClv] = useState<{
    crystalbetAvgClvPct: number | null;
    crystalbetCount: number;
    positiveClvSharePct: number | null;
  } | null>(null);
  const [deepOdds, setDeepOdds] = useState<LiveDeepOdds | null>(null);
  const [trackedSummary, setTrackedSummary] = useState<{
    totalTracked: number;
    settledCount: number;
    accuracyPct: number | null;
  } | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [ovR, dqR, evR, clvR, deepR, trR] = await Promise.all([
          fetch('/api/historical/overview'),
          fetch('/api/historical/data-quality'),
          fetch('/api/historical/backtest/evaluations'),
          fetch('/api/historical/odds/clv'),
          fetch('/api/historical/odds/deep-analysis'),
          fetch('/api/historical/predictions/tracked'),
        ]);
        if (!active) return;
        if (ovR.ok) setOverview(await ovR.json());
        if (dqR.ok) setDqScore(await dqR.json());
        if (evR.ok) setEvals(await evR.json());
        if (clvR.ok) setClv(await clvR.json());
        if (deepR.ok) setDeepOdds(await deepR.json());
        if (trR.ok) {
          const td = await trR.json();
          setTrackedSummary(td.summary ?? null);
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const latestEval = evals[0] ?? null;
  const calibrationRows = latestEval?.calibration?.length
    ? latestEval.calibration
    : deepOdds?.marketCalibration ?? [];

  const kpis = [
    {
      label: t.kpiSampleSize,
      value: loading ? '…' : String(overview?.counts.finishedMatches ?? 0),
      sub: `${overview?.counts.historicalMatches ?? 0} total · ${overview?.counts.crystalbetOddsRows ?? 0} Crystalbet`,
    },
    {
      label: 'Out-of-Sample Accuracy',
      value:
        latestEval && latestEval.accuracy !== null
          ? `${(latestEval.accuracy * 100).toFixed(1)}%`
          : 'No run yet',
      sub:
        latestEval && latestEval.brier_score !== null
          ? `Brier ${latestEval.brier_score.toFixed(4)} · LL ${latestEval.log_loss?.toFixed(4) ?? '—'} (n=${latestEval.sample_size})`
          : 'Run backtest in Historical Engine',
    },
    {
      label: t.kpiAvgClv,
      value:
        clv && clv.crystalbetAvgClvPct !== null
          ? `${clv.crystalbetAvgClvPct > 0 ? '+' : ''}${clv.crystalbetAvgClvPct}%`
          : 'N/A',
      sub:
        clv && clv.crystalbetCount > 0
          ? `Crystalbet open vs close (${clv.crystalbetCount} pairs)`
          : 'Requires opening + closing odds',
    },
    {
      label: 'Data Quality Score',
      value: dqScore ? `${dqScore.overallScore}/100` : '…',
      sub: dqScore
        ? `${dqScore.qualityTier} · Tracked: ${trackedSummary?.totalTracked ?? 0} (${trackedSummary?.settledCount ?? 0} settled)`
        : 'Auditing SQLite…',
    },
  ];

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-8">
      {/* Header Banner */}
      <div className="relative rounded-2xl overflow-hidden border border-slate-800 bg-[#080E1C]">
        <div className="absolute inset-0">
          <img
            src={ASSETS.analyticsBanner}
            alt="Illuminated football stadium at twilight"
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover opacity-30"
          />
          <div
            className="absolute inset-0"
            style={{
              background:
                'linear-gradient(90deg, rgba(4,7,15,0.95) 0%, rgba(4,7,15,0.78) 55%, rgba(4,7,15,0.65) 100%)',
            }}
          />
        </div>
        <div className="relative p-6 sm:p-8 lg:p-10 max-w-3xl">
          <div className="text-xs font-medium text-emerald-400 mb-2 inline-flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5" /> Live SQLite Metrics Only — Zero Demo Numbers
          </div>
          <h1 className="font-display font-bold text-2xl sm:text-4xl text-white tracking-tight">
            {t.analyticsTitle}
          </h1>
          <p className="text-sm sm:text-base text-slate-300 mt-2.5 leading-relaxed">
            {t.analyticsSubtitle}
          </p>
        </div>
      </div>

      {/* KPI Strip (100% live from SQLite APIs) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {kpis.map((kpi) => (
          <div
            key={kpi.label}
            className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5"
          >
            <div className="text-xs text-slate-400">{kpi.label}</div>
            <div className="font-mono-num font-bold text-2xl sm:text-3xl text-white mt-2">
              {kpi.value}
            </div>
            <div className="text-[11px] text-sky-400/80 mt-1">{kpi.sub}</div>
          </div>
        ))}
      </div>

      {!loading && (overview?.counts.finishedMatches ?? 0) === 0 && (
        <div className="rounded-2xl border border-amber-500/35 bg-amber-500/10 p-5 text-sm text-amber-200 flex items-start gap-3">
          <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
          <div>
            No verified finished matches are loaded in SQLite yet. Static demo figures have been removed so metrics only reflect real data. Open the Historical Engine tab to sync OpenLigaDB or import verified CSV/Excel match and Crystalbet odds files.
          </div>
        </div>
      )}

      {/* Real Calibration & Saved Evaluations */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6">
          <h2 className="font-display font-semibold text-base text-white mb-5">
            Probability Calibration ({latestEval ? `Saved ${latestEval.model_name}` : 'Market Benchmark'})
          </h2>
          {calibrationRows.length === 0 ? (
            <div className="h-64 flex items-center justify-center text-xs text-slate-400">
              No calibration bins available yet. Run a saved backtest or import finished matches with odds.
            </div>
          ) : (
            <div className="h-72 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={calibrationRows} margin={{ top: 5, right: 12, left: -16, bottom: 5 }}>
                  <CartesianGrid stroke="rgba(148,163,184,0.1)" strokeDasharray="3 3" />
                  <XAxis dataKey="bin" stroke="#94A3B8" fontSize={12} tickLine={false} axisLine={false} />
                  <YAxis stroke="#94A3B8" fontSize={12} tickLine={false} axisLine={false} unit="%" />
                  <Tooltip contentStyle={tooltipStyle} />
                  <Legend wrapperStyle={{ fontSize: '12px', color: '#CBD5E1' }} />
                  <Bar dataKey="predictedPct" name="Predicted %" fill="#2563EB" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="observedPct" name="Observed %" fill="#38BDF8" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* Saved Out-of-Sample Evaluations */}
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800/80">
            <h2 className="font-display font-semibold text-base text-white">
              Recent Saved Backtest Evaluations
            </h2>
          </div>
          {evals.length === 0 ? (
            <div className="p-6 text-xs text-slate-400">
              No backtest evaluations saved in SQLite yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-[#0C1426] text-slate-400 border-b border-slate-800/80">
                  <tr>
                    <th className="py-2.5 px-4">Model / Sport</th>
                    <th className="py-2.5 px-3 text-right">n</th>
                    <th className="py-2.5 px-3 text-right">Brier</th>
                    <th className="py-2.5 px-3 text-right">Log Loss</th>
                    <th className="py-2.5 px-4 text-right">Acc %</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {evals.slice(0, 8).map((ev) => (
                    <tr key={ev.id}>
                      <td className="py-2.5 px-4 text-white font-medium">
                        {ev.model_name} · <span className="text-slate-400">{ev.sport_id}</span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono-num text-slate-300">{ev.sample_size}</td>
                      <td className="py-2.5 px-3 text-right font-mono-num text-sky-300">
                        {ev.brier_score !== null ? ev.brier_score.toFixed(4) : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono-num text-slate-200">
                        {ev.log_loss !== null ? ev.log_loss.toFixed(4) : '—'}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono-num text-emerald-300">
                        {ev.accuracy !== null ? `${(ev.accuracy * 100).toFixed(1)}%` : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* League Efficiency from Real Odds */}
      {deepOdds && deepOdds.leagueBreakdown.length > 0 && (
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-800/80">
            <h2 className="font-display font-semibold text-base text-white">
              Verified League Efficiency (De-Vigged Market vs Model)
            </h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#0C1426] text-slate-400 border-b border-slate-800/80">
                <tr>
                  <th className="py-3 px-5">League</th>
                  <th className="py-3 px-4 text-right">Markets</th>
                  <th className="py-3 px-4 text-right">Avg Margin</th>
                  <th className="py-3 px-4 text-right">Market Brier</th>
                  <th className="py-3 px-5 text-right">Model Brier</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {deepOdds.leagueBreakdown.map((r) => (
                  <tr key={r.league}>
                    <td className="py-3 px-5 text-white font-medium">{r.league}</td>
                    <td className="py-3 px-4 text-right font-mono-num text-slate-300">{r.markets}</td>
                    <td className="py-3 px-4 text-right font-mono-num text-amber-300">
                      {r.avgMarginPct !== null ? `${r.avgMarginPct}%` : '—'}
                    </td>
                    <td className="py-3 px-4 text-right font-mono-num text-slate-300">
                      {r.marketBrier ?? '—'}
                    </td>
                    <td className="py-3 px-5 text-right font-mono-num text-sky-300">
                      {r.modelBrier ?? '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Methodology Note */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-6 sm:p-8">
        <div className="flex items-start gap-3.5 max-w-4xl">
          <Info className="w-5 h-5 text-sky-400 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-2.5">
            <h2 className="font-display font-semibold text-lg text-white">
              {t.methodologyTitle}
            </h2>
            <p className="text-sm text-slate-300 leading-relaxed">
              {t.methodologyBody1}
            </p>
            <p className="text-sm text-slate-400 leading-relaxed">
              {t.methodologyBody2}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
