import {
  ResponsiveContainer,
  BarChart,
  Bar,
  LineChart,
  Line,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
} from 'recharts';
import { Info } from 'lucide-react';
import type { Language } from '../types';
import { TRANSLATIONS } from '../i18n/translations';
import {
  ASSETS,
  BACKTEST_ROI_DATA,
  CALIBRATION_DATA,
  GOALS_XG_DATA,
  LEAGUE_ACCURACY_ROWS,
  ODDS_VOLATILITY_DATA,
  TEAM_TREND_DATA,
} from '../data/demoData';
import { LeagueFlag } from './BrandMark';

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

export function AnalyticsDashboard({ language }: AnalyticsDashboardProps) {
  const t = TRANSLATIONS[language];

  const kpis = [
    { label: t.kpiSampleSize, value: '1,447', sub: '12-month demo window' },
    { label: t.kpiAccuracy, value: '62.4%', sub: 'Brier score 0.197' },
    { label: t.kpiAvgClv, value: '+2.08%', sub: 'vs opening benchmark' },
    { label: t.kpiSimRoi, value: '+15.8 u', sub: 'Synthetic backtest' },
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
          <div className="text-xs font-medium text-sky-400 mb-2">
            {t.demoLabel}
          </div>
          <h1 className="font-display font-bold text-2xl sm:text-4xl text-white tracking-tight">
            {t.analyticsTitle}
          </h1>
          <p className="text-sm sm:text-base text-slate-300 mt-2.5 leading-relaxed">
            {t.analyticsSubtitle}
          </p>
        </div>
      </div>

      {/* KPI Strip */}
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

      {/* Primary Charts Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Win Probability Calibration */}
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6">
          <h2 className="font-display font-semibold text-base text-white mb-5">
            {t.chartWinProb}
          </h2>
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={CALIBRATION_DATA} margin={{ top: 5, right: 12, left: -16, bottom: 5 }}>
                <CartesianGrid stroke="rgba(148,163,184,0.1)" strokeDasharray="3 3" />
                <XAxis dataKey="bin" stroke="#94A3B8" fontSize={12} tickLine={false} axisLine={false} />
                <YAxis stroke="#94A3B8" fontSize={12} tickLine={false} axisLine={false} unit="%" />
                <Tooltip contentStyle={tooltipStyle} />
                <Legend wrapperStyle={{ fontSize: '12px', color: '#CBD5E1' }} />
                <Bar dataKey="predicted" name="Model Est." fill="#2563EB" radius={[4, 4, 0, 0]} />
                <Bar dataKey="actual" name="Observed" fill="#38BDF8" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Backtesting ROI Cumulative Yield */}
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6">
          <h2 className="font-display font-semibold text-base text-white mb-5">
            {t.chartBacktest}
          </h2>
          <div className="h-72 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={BACKTEST_ROI_DATA} margin={{ top: 5, right: 12, left: -16, bottom: 5 }}>
                <defs>
                  <linearGradient id="roiFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#38BDF8" stopOpacity={0.35} />
                    <stop offset="95%" stopColor="#2563EB" stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="rgba(148,163,184,0.1)" strokeDasharray="3 3" />
                <XAxis dataKey="month" stroke="#94A3B8" fontSize={12} tickLine={false} axisLine={false} />
                <YAxis stroke="#94A3B8" fontSize={12} tickLine={false} axisLine={false} unit="u" />
                <Tooltip contentStyle={tooltipStyle} />
                <Area
                  type="monotone"
                  dataKey="cumUnits"
                  name="Cumulative Units"
                  stroke="#38BDF8"
                  strokeWidth={2.5}
                  fill="url(#roiFill)"
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* Secondary Charts Row */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Goals vs xG */}
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6">
          <h2 className="font-display font-semibold text-base text-white mb-5">
            {t.chartGoals}
          </h2>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={GOALS_XG_DATA} margin={{ top: 5, right: 8, left: -18, bottom: 5 }}>
                <CartesianGrid stroke="rgba(148,163,184,0.1)" strokeDasharray="3 3" />
                <XAxis dataKey="league" stroke="#94A3B8" fontSize={11} tickLine={false} axisLine={false} />
                <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} axisLine={false} />
                <Tooltip contentStyle={tooltipStyle} />
                <Bar dataKey="actualGoals" name="Actual" fill="#38BDF8" radius={[4, 4, 0, 0]} />
                <Bar dataKey="expectedXg" name="xG" fill="#7C3AED" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Team Performance Trends */}
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6">
          <h2 className="font-display font-semibold text-base text-white mb-5">
            {t.chartTrends}
          </h2>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={TEAM_TREND_DATA} margin={{ top: 5, right: 8, left: -18, bottom: 5 }}>
                <CartesianGrid stroke="rgba(148,163,184,0.1)" strokeDasharray="3 3" />
                <XAxis dataKey="window" stroke="#94A3B8" fontSize={11} tickLine={false} axisLine={false} />
                <YAxis stroke="#94A3B8" fontSize={11} domain={[1.4, 2.2]} tickLine={false} axisLine={false} />
                <Tooltip contentStyle={tooltipStyle} />
                <Line type="monotone" dataKey="arsenal" name="Arsenal" stroke="#38BDF8" strokeWidth={2.2} dot={false} />
                <Line type="monotone" dataKey="liverpool" name="Liverpool" stroke="#8B5CF6" strokeWidth={2.2} dot={false} />
                <Line type="monotone" dataKey="inter" name="Inter" stroke="#94A3B8" strokeWidth={1.8} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Odds Volatility */}
        <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6">
          <h2 className="font-display font-semibold text-base text-white mb-5">
            {t.chartOddsVol}
          </h2>
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={ODDS_VOLATILITY_DATA} margin={{ top: 5, right: 8, left: -18, bottom: 5 }}>
                <CartesianGrid stroke="rgba(148,163,184,0.1)" strokeDasharray="3 3" />
                <XAxis dataKey="sport" stroke="#94A3B8" fontSize={11} tickLine={false} axisLine={false} />
                <YAxis stroke="#94A3B8" fontSize={11} tickLine={false} axisLine={false} unit="%" />
                <Tooltip contentStyle={tooltipStyle} />
                <Bar dataKey="openToCloseDelta" name="Prematch Δ" fill="#2563EB" radius={[4, 4, 0, 0]} />
                <Bar dataKey="liveSwing" name="Live Swing" fill="#38BDF8" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* Historical League Accuracy Table */}
      <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
        <div className="px-5 sm:px-6 py-4 border-b border-slate-800/80">
          <h2 className="font-display font-semibold text-base text-white">
            {t.chartLeagueAccuracy}
          </h2>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-sm text-left">
            <thead className="bg-[#0C1426] text-xs text-slate-400 border-b border-slate-800/80">
              <tr>
                <th className="py-3 px-5 font-medium">League</th>
                <th className="py-3 px-4 font-medium text-right">Fixtures</th>
                <th className="py-3 px-4 font-medium">Hit Rate</th>
                <th className="py-3 px-4 font-medium text-right">Brier Score</th>
                <th className="py-3 px-5 font-medium text-right">CLV Delta</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {LEAGUE_ACCURACY_ROWS.map((row) => (
                <tr key={row.league} className="hover:bg-[#0D1629] transition-colors">
                  <td className="py-3.5 px-5 font-medium text-white">
                    <span className="inline-flex items-center gap-2.5">
                      <LeagueFlag code={row.countryCode} />
                      {row.league}
                    </span>
                  </td>
                  <td className="py-3.5 px-4 text-right font-mono-num text-slate-300">
                    {row.fixtures}
                  </td>
                  <td className="py-3.5 px-4">
                    <div className="flex items-center gap-3 min-w-[140px]">
                      <div className="flex-1 h-1.5 rounded-full bg-slate-800 overflow-hidden">
                        <div
                          className="h-full bg-gradient-to-r from-blue-600 to-sky-400 rounded-full"
                          style={{ width: `${row.accuracy}%` }}
                        />
                      </div>
                      <span className="font-mono-num text-xs font-semibold text-sky-300 w-11 text-right">
                        {row.accuracy.toFixed(1)}%
                      </span>
                    </div>
                  </td>
                  <td className="py-3.5 px-4 text-right font-mono-num text-slate-300">
                    {row.brier.toFixed(3)}
                  </td>
                  <td className="py-3.5 px-5 text-right font-mono-num font-semibold text-emerald-300">
                    {row.clvDelta}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Confidence & Uncertainty Methodology Panel */}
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
