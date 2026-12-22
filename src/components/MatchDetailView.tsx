import { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Brain,
  CheckCircle2,
  AlertCircle,
  MapPin,
  Calendar,
  RefreshCw,
} from 'lucide-react';
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
} from 'recharts';
import type { AIAnalysisResult, Language, MatchRecord } from '../types';
import { TRANSLATIONS } from '../i18n/translations';
import { ASSETS } from '../data/demoData';
import { LeagueFlag, TeamCrest, impliedProbability } from './BrandMark';

type DetailTab = 'overview' | 'form' | 'odds' | 'ai' | 'history';

interface MatchDetailViewProps {
  match: MatchRecord;
  language: Language;
  isSaved: boolean;
  savedNote: string;
  onBack: () => void;
  onToggleSave: (matchId: string) => void;
  onSaveNote: (matchId: string, text: string) => void;
}

export function MatchDetailView({
  match,
  language,
  isSaved,
  savedNote,
  onBack,
  onToggleSave,
  onSaveNote,
}: MatchDetailViewProps) {
  const t = TRANSLATIONS[language];
  const [activeTab, setActiveTab] = useState<DetailTab>('overview');
  const [noteDraft, setNoteDraft] = useState(savedNote);
  const [noteSavedFeedback, setNoteSavedFeedback] = useState(false);

  const [aiResult, setAiResult] = useState<AIAnalysisResult | null>(null);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);

  useEffect(() => {
    setNoteDraft(savedNote);
  }, [savedNote, match.id]);

  useEffect(() => {
    setAiResult(null);
    setAiError(null);
    setActiveTab('overview');
  }, [match.id]);

  const handleGenerateAi = async () => {
    setAiLoading(true);
    setAiError(null);
    try {
      const response = await fetch('/api/analyze-match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          language,
          match: {
            sport: match.sport,
            league: match.leagueName,
            status: match.status,
            minuteOrPeriod: match.minuteOrPeriod,
            homeTeam: match.homeTeam.name,
            awayTeam: match.awayTeam.name,
            score:
              typeof match.homeScore === 'number'
                ? `${match.homeScore}-${match.awayScore}`
                : 'prematch',
            homeForm: match.homeTeam.form,
            awayForm: match.awayTeam.form,
            modelProbability: match.modelProbability,
            expectedGoals: match.expectedGoals,
            bookmakers: match.bookmakers,
            stats: match.stats,
            h2h: match.h2h,
          },
        }),
      });

      const payload = await response.json();
      if (!response.ok) {
        setAiError(payload?.error || 'Unable to generate AI analysis right now.');
        return;
      }
      setAiResult(payload.analysis as AIAnalysisResult);
    } catch (err) {
      setAiError(
        err instanceof Error
          ? err.message
          : 'Network error contacting the analysis server.'
      );
    } finally {
      setAiLoading(false);
    }
  };

  const handleSaveNote = () => {
    onSaveNote(match.id, noteDraft);
    setNoteSavedFeedback(true);
    setTimeout(() => setNoteSavedFeedback(false), 2000);
  };

  const isLive = match.status === 'live';
  const heroBg = match.featuredImage || ASSETS.heroStadium;
  const confLabel =
    match.modelProbability.confidence === 'High'
      ? t.highConf
      : match.modelProbability.confidence === 'Moderate'
      ? t.modConf
      : t.lowConf;

  const tabs: Array<{ id: DetailTab; label: string }> = [
    { id: 'overview', label: t.tabOverview },
    { id: 'form', label: t.tabFormH2H },
    { id: 'odds', label: t.tabOdds },
    { id: 'ai', label: t.tabAi },
    { id: 'history', label: t.tabHistory },
  ];

  const crystal = match.bookmakers.find((b) => b.isCrystalbet) ?? match.bookmakers[0];

  return (
    <div className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
      {/* Top Back & Bookmark Row */}
      <div className="flex items-center justify-between gap-4 mb-5">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-2 text-sm text-slate-300 hover:text-white transition-colors"
        >
          <ArrowLeft className="w-4 h-4" aria-hidden="true" />
          {t.backToMatches}
        </button>

        <button
          type="button"
          onClick={() => onToggleSave(match.id)}
          className={`h-9 px-3.5 rounded-lg text-xs font-medium inline-flex items-center gap-2 border transition-colors ${
            isSaved
              ? 'bg-blue-600/20 border-blue-500/50 text-sky-200'
              : 'bg-[#0C1426] border-slate-700/60 text-slate-300 hover:text-white'
          }`}
        >
          <Bookmark className={`w-3.5 h-3.5 ${isSaved ? 'fill-current' : ''}`} />
          {isSaved ? t.savedMatch : t.saveMatch}
        </button>
      </div>

      {/* Cinematic Central Scoreboard Hero */}
      <div className="relative rounded-2xl overflow-hidden border border-slate-800 bg-[#080E1C]">
        <div className="absolute inset-0">
          <img
            src={heroBg}
            alt={match.venue}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover opacity-22"
          />
          <div
            className="absolute inset-0"
            style={{
              background:
                'linear-gradient(180deg, rgba(6,11,22,0.86) 0%, rgba(8,14,28,0.92) 55%, rgba(6,10,20,0.98) 100%)',
            }}
          />
        </div>

        <div className="relative p-6 sm:p-8 lg:p-10">
          {/* League & Meta Line */}
          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs text-slate-300 mb-8">
            <span className="inline-flex items-center gap-2 font-medium text-white">
              <LeagueFlag code={match.leagueCountryCode} />
              {match.leagueName}
            </span>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className="inline-flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
              {language === 'ka' ? match.displayDateKa : match.displayDateEn} · {match.kickoffTime}
            </span>
            <span className="text-slate-600 hidden sm:inline" aria-hidden="true">·</span>
            <span className="hidden sm:inline-flex items-center gap-1.5 text-slate-400">
              <MapPin className="w-3.5 h-3.5" aria-hidden="true" />
              {match.venue}
            </span>
          </div>

          {/* 3-Column Scoreboard */}
          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-4 sm:gap-8 max-w-4xl mx-auto">
            {/* Home Team */}
            <div className="flex flex-col items-center text-center gap-3">
              <TeamCrest
                shortName={match.homeTeam.shortName}
                primaryColor={match.homeTeam.primaryColor}
                secondaryColor={match.homeTeam.secondaryColor}
                size="xl"
              />
              <div>
                <h1 className="font-display font-bold text-base sm:text-xl lg:text-2xl text-white">
                  {match.homeTeam.name}
                </h1>
                <div className="text-xs text-slate-400 font-mono-num mt-1">
                  Elo {match.homeTeam.rating}
                </div>
              </div>
            </div>

            {/* Center Score / Kickoff */}
            <div className="flex flex-col items-center text-center px-3 sm:px-6">
              {isLive ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-rose-300 mb-2">
                  <span className="w-2 h-2 rounded-full bg-rose-500 animate-pulse" aria-hidden="true" />
                  LIVE · {match.minuteOrPeriod}
                </span>
              ) : (
                <span className="text-xs font-medium text-sky-400 mb-2 uppercase tracking-wider">
                  {match.status === 'finished' ? 'Final' : t.navPrematch}
                </span>
              )}

              {typeof match.homeScore === 'number' && typeof match.awayScore === 'number' ? (
                <div className="font-mono-num font-bold text-4xl sm:text-5xl lg:text-6xl text-white tracking-tight flex items-center gap-3 sm:gap-4">
                  <span>{match.homeScore}</span>
                  <span className="text-slate-600 text-3xl sm:text-4xl">:</span>
                  <span>{match.awayScore}</span>
                </div>
              ) : (
                <div className="font-mono-num font-bold text-2xl sm:text-4xl text-white">
                  {match.kickoffTime}
                </div>
              )}

              <span className="text-[11px] text-slate-500 mt-2">
                {t.centralScoreboardNote}
              </span>
            </div>

            {/* Away Team */}
            <div className="flex flex-col items-center text-center gap-3">
              <TeamCrest
                shortName={match.awayTeam.shortName}
                primaryColor={match.awayTeam.primaryColor}
                secondaryColor={match.awayTeam.secondaryColor}
                size="xl"
              />
              <div>
                <h2 className="font-display font-bold text-base sm:text-xl lg:text-2xl text-white">
                  {match.awayTeam.name}
                </h2>
                <div className="text-xs text-slate-400 font-mono-num mt-1">
                  Elo {match.awayTeam.rating}
                </div>
              </div>
            </div>
          </div>

          {/* Crystalbet quick snapshot bar */}
          <div className="mt-8 pt-6 border-t border-slate-800/70 flex flex-wrap items-center justify-center gap-3 sm:gap-6 text-xs">
            <span className="text-sky-400 font-semibold">Crystalbet</span>
            <span className="font-mono-num text-white bg-blue-600/20 border border-blue-500/35 px-3 py-1 rounded-lg">
              {t.homeWin} · {crystal.odds.home.toFixed(2)}
            </span>
            {crystal.odds.draw !== undefined && (
              <span className="font-mono-num text-slate-200 bg-[#0E1830] border border-slate-700/60 px-3 py-1 rounded-lg">
                {t.draw} · {crystal.odds.draw.toFixed(2)}
              </span>
            )}
            <span className="font-mono-num text-white bg-blue-600/20 border border-blue-500/35 px-3 py-1 rounded-lg">
              {t.awayWin} · {crystal.odds.away.toFixed(2)}
            </span>
          </div>
        </div>
      </div>

      {/* Sub-Navigation Tabs */}
      <div className="mt-6 flex items-center gap-1.5 overflow-x-auto no-scrollbar border-b border-slate-800/80 pb-2">
        {tabs.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`px-4 py-2 rounded-lg text-sm font-medium whitespace-nowrap shrink-0 transition-colors ${
                active
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-300 hover:text-white hover:bg-[#0D1629]'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
      <div className="mt-6">
        {activeTab === 'overview' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            {/* Match Statistics Comparison */}
            <div className="lg:col-span-7 rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6">
              <div className="flex items-center justify-between mb-6">
                <h3 className="font-display font-semibold text-base text-white">
                  {t.matchStatistics}
                </h3>
                <div className="flex items-center gap-3 text-xs text-slate-400">
                  <span className="text-sky-400 font-semibold">{match.homeTeam.shortName}</span>
                  <span>vs</span>
                  <span className="text-violet-300 font-semibold">{match.awayTeam.shortName}</span>
                </div>
              </div>

              <div className="space-y-5">
                {match.stats.map((row) => {
                  const total = row.home + row.away || 1;
                  const homePct = (row.home / total) * 100;
                  const awayPct = (row.away / total) * 100;
                  return (
                    <div key={row.labelEn} className="space-y-2">
                      <div className="flex items-center justify-between text-xs sm:text-sm">
                        <span className="font-mono-num font-semibold text-sky-300">
                          {row.home}
                          {row.isPercentage ? '%' : ''}
                        </span>
                        <span className="text-slate-300 font-medium text-center px-2">
                          {language === 'ka' ? row.labelKa : row.labelEn}
                        </span>
                        <span className="font-mono-num font-semibold text-violet-300">
                          {row.away}
                          {row.isPercentage ? '%' : ''}
                        </span>
                      </div>
                      <div className="h-2 rounded-full bg-slate-800/90 overflow-hidden flex gap-0.5">
                        <div
                          className="h-full bg-gradient-to-r from-blue-600 to-sky-400 rounded-l-full"
                          style={{ width: `${homePct}%` }}
                        />
                        <div
                          className="h-full bg-gradient-to-r from-violet-500 to-purple-400 rounded-r-full"
                          style={{ width: `${awayPct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Probability & Confidence Column */}
            <div className="lg:col-span-5 space-y-6">
              <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6">
                <h3 className="font-display font-semibold text-base text-white mb-5">
                  {t.winProbability}
                </h3>

                <div className="h-4 w-full rounded-full overflow-hidden flex bg-slate-800 mb-5">
                  <div
                    className="bg-gradient-to-r from-blue-600 to-sky-400 h-full"
                    style={{ width: `${match.modelProbability.home}%` }}
                  />
                  {match.modelProbability.draw !== undefined && (
                    <div
                      className="bg-slate-600 h-full"
                      style={{ width: `${match.modelProbability.draw}%` }}
                    />
                  )}
                  <div
                    className="bg-gradient-to-r from-violet-600 to-purple-400 h-full"
                    style={{ width: `${match.modelProbability.away}%` }}
                  />
                </div>

                <div
                  className={`grid gap-3 ${
                    match.modelProbability.draw !== undefined ? 'grid-cols-3' : 'grid-cols-2'
                  }`}
                >
                  <div className="p-3 rounded-xl bg-[#0C1426] border border-slate-800">
                    <div className="text-xs text-slate-400 truncate">{match.homeTeam.shortName}</div>
                    <div className="font-mono-num text-xl font-bold text-sky-300 mt-1">
                      {match.modelProbability.home.toFixed(1)}%
                    </div>
                  </div>
                  {match.modelProbability.draw !== undefined && (
                    <div className="p-3 rounded-xl bg-[#0C1426] border border-slate-800">
                      <div className="text-xs text-slate-400">{t.draw}</div>
                      <div className="font-mono-num text-xl font-bold text-slate-200 mt-1">
                        {match.modelProbability.draw.toFixed(1)}%
                      </div>
                    </div>
                  )}
                  <div className="p-3 rounded-xl bg-[#0C1426] border border-slate-800">
                    <div className="text-xs text-slate-400 truncate">{match.awayTeam.shortName}</div>
                    <div className="font-mono-num text-xl font-bold text-violet-300 mt-1">
                      {match.modelProbability.away.toFixed(1)}%
                    </div>
                  </div>
                </div>

                <div className="mt-5 pt-4 border-t border-slate-800/80 grid grid-cols-2 gap-4 text-xs">
                  <div>
                    <div className="text-slate-400">{t.confidenceLevel}</div>
                    <div className="text-sm font-semibold text-white mt-1">
                      {confLabel}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">{t.uncertaintyBand}</div>
                    <div className="font-mono-num text-sm font-semibold text-sky-300 mt-1">
                      ±{match.modelProbability.uncertaintyMargin.toFixed(1)} pp
                    </div>
                  </div>
                </div>
              </div>

              {match.expectedGoals && (
                <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6">
                  <h3 className="font-display font-semibold text-sm text-white mb-4">
                    {t.expectedGoals}
                  </h3>
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <div className="text-xs text-slate-400">{match.homeTeam.name}</div>
                      <div className="font-mono-num text-3xl font-bold text-sky-300 mt-1">
                        {match.expectedGoals.home.toFixed(2)}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-xs text-slate-400">{match.awayTeam.name}</div>
                      <div className="font-mono-num text-3xl font-bold text-violet-300 mt-1">
                        {match.expectedGoals.away.toFixed(2)}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === 'form' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Recent Form */}
            <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6 space-y-6">
              <h3 className="font-display font-semibold text-base text-white">
                {t.teamFormTitle}
              </h3>

              {[match.homeTeam, match.awayTeam].map((team) => (
                <div
                  key={team.id}
                  className="p-4 rounded-xl bg-[#0C1426] border border-slate-800 flex items-center justify-between gap-4"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <TeamCrest
                      shortName={team.shortName}
                      primaryColor={team.primaryColor}
                      secondaryColor={team.secondaryColor}
                      size="md"
                    />
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-white truncate">
                        {team.name}
                      </div>
                      <div className="font-mono-num text-xs text-slate-400">
                        Elo {team.rating}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {team.form.map((res, idx) => (
                      <span
                        key={`${team.id}-${idx}`}
                        className={`w-7 h-7 rounded-md font-mono-num text-xs font-bold inline-flex items-center justify-center ${
                          res === 'W'
                            ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                            : res === 'D'
                            ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40'
                            : 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                        }`}
                      >
                        {res}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            {/* H2H History */}
            <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6">
              <h3 className="font-display font-semibold text-base text-white mb-5">
                {t.h2hTitle}
              </h3>

              <div className="divide-y divide-slate-800/70">
                {match.h2h.map((rec, i) => (
                  <div
                    key={`${rec.date}-${i}`}
                    className="py-3 flex items-center justify-between gap-4 text-sm"
                  >
                    <div className="min-w-0">
                      <div className="text-white font-medium truncate">
                        {rec.home} vs {rec.away}
                      </div>
                      <div className="text-xs text-slate-400 mt-0.5">
                        {rec.competition} · <span className="font-mono-num">{rec.date}</span>
                      </div>
                    </div>
                    <span className="font-mono-num font-bold text-sky-300 px-2.5 py-1 rounded-lg bg-[#0C1426] border border-slate-800 shrink-0">
                      {rec.score}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {activeTab === 'odds' && (
          <div className="space-y-6">
            {/* Bookmaker Odds Comparison Table */}
            <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
              <div className="px-5 sm:px-6 py-4 border-b border-slate-800/80">
                <h3 className="font-display font-semibold text-base text-white">
                  {t.oddsComparisonTitle}
                </h3>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-sm text-left">
                  <thead className="bg-[#0C1426] text-xs text-slate-400 border-b border-slate-800/80">
                    <tr>
                      <th className="py-3 px-5 font-medium">Source</th>
                      <th className="py-3 px-4 font-medium text-right">{t.homeWin} ({match.homeTeam.shortName})</th>
                      {crystal.odds.draw !== undefined && (
                        <th className="py-3 px-4 font-medium text-right">{t.draw}</th>
                      )}
                      <th className="py-3 px-4 font-medium text-right">{t.awayWin} ({match.awayTeam.shortName})</th>
                      <th className="py-3 px-5 font-medium text-right">{t.impliedProb} % ({t.homeWin})</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {match.bookmakers.map((b) => (
                      <tr
                        key={b.bookmaker}
                        className={b.isCrystalbet ? 'bg-blue-600/10' : 'hover:bg-[#0D1629]'}
                      >
                        <td className="py-3.5 px-5 font-medium text-white">
                          {b.isCrystalbet ? (
                            <span className="text-sky-300 font-semibold">{b.bookmaker}</span>
                          ) : (
                            <span className="text-slate-300">{b.bookmaker}</span>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono-num font-semibold text-white">
                          {b.odds.home.toFixed(2)}
                        </td>
                        {crystal.odds.draw !== undefined && (
                          <td className="py-3.5 px-4 text-right font-mono-num text-slate-200">
                            {b.odds.draw !== undefined ? b.odds.draw.toFixed(2) : '—'}
                          </td>
                        )}
                        <td className="py-3.5 px-4 text-right font-mono-num font-semibold text-white">
                          {b.odds.away.toFixed(2)}
                        </td>
                        <td className="py-3.5 px-5 text-right font-mono-num text-sky-300">
                          {impliedProbability(b.odds.home).toFixed(1)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Odds Movement Chart */}
            <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6">
              <h3 className="font-display font-semibold text-base text-white mb-5">
                {t.oddsMovementTitle}
              </h3>

              <div className="h-72 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <LineChart
                    data={match.oddsMovement}
                    margin={{ top: 10, right: 16, left: -12, bottom: 5 }}
                  >
                    <CartesianGrid stroke="rgba(148,163,184,0.1)" strokeDasharray="3 3" />
                    <XAxis
                      dataKey="time"
                      stroke="#94A3B8"
                      fontSize={12}
                      tickLine={false}
                      axisLine={false}
                    />
                    <YAxis
                      stroke="#94A3B8"
                      fontSize={12}
                      domain={['auto', 'auto']}
                      tickLine={false}
                      axisLine={false}
                    />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: '#0A1122',
                        borderColor: 'rgba(59,130,246,0.35)',
                        borderRadius: '10px',
                        color: '#F1F5F9',
                        fontSize: '12px',
                      }}
                    />
                    <Line
                      type="monotone"
                      dataKey="crystalHome"
                      name={`Crystalbet ${match.homeTeam.shortName}`}
                      stroke="#38BDF8"
                      strokeWidth={2.5}
                      dot={{ r: 3, fill: '#38BDF8' }}
                    />
                    <Line
                      type="monotone"
                      dataKey="marketHome"
                      name={`Benchmark ${match.homeTeam.shortName}`}
                      stroke="#94A3B8"
                      strokeWidth={1.8}
                      strokeDasharray="4 4"
                      dot={{ r: 2.5, fill: '#94A3B8' }}
                    />
                    <Line
                      type="monotone"
                      dataKey="crystalAway"
                      name={`Crystalbet ${match.awayTeam.shortName}`}
                      stroke="#8B5CF6"
                      strokeWidth={2.2}
                      dot={{ r: 3, fill: '#8B5CF6' }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'ai' && (
          <div className="rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-7">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-slate-800/80">
              <div>
                <div className="flex items-center gap-2 text-white font-display font-semibold text-lg">
                  <Brain className="w-5 h-5 text-sky-400" aria-hidden="true" />
                  {t.aiPanelTitle}
                </div>
                <p className="text-sm text-slate-400 mt-1">
                  {t.aiPanelSubtitle}
                </p>
              </div>

              <button
                type="button"
                onClick={handleGenerateAi}
                disabled={aiLoading}
                className="h-10 px-5 rounded-xl bg-gradient-to-r from-blue-600 to-sky-500 hover:from-blue-500 hover:to-sky-400 disabled:opacity-60 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 shrink-0 whitespace-nowrap transition-all"
              >
                {aiLoading ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" aria-hidden="true" />
                    {t.aiGenerating}
                  </>
                ) : aiResult ? (
                  <>
                    <RefreshCw className="w-4 h-4" aria-hidden="true" />
                    {t.aiRegenerateBtn}
                  </>
                ) : (
                  t.aiGenerateBtn
                )}
              </button>
            </div>

            {aiError && (
              <div className="mt-6 p-4 rounded-xl bg-rose-500/10 border border-rose-500/35 text-sm text-rose-200 flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
                <div>{aiError}</div>
              </div>
            )}

            {aiLoading && !aiResult && (
              <div className="mt-6 space-y-4 animate-pulse">
                <div className="h-6 bg-slate-800 rounded w-2/3" />
                <div className="h-16 bg-slate-800/70 rounded" />
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div className="h-24 bg-slate-800/60 rounded-xl" />
                  <div className="h-24 bg-slate-800/60 rounded-xl" />
                </div>
              </div>
            )}

            {!aiLoading && !aiResult && !aiError && (
              <div className="py-12 text-center text-sm text-slate-400 max-w-md mx-auto">
                {language === 'ka'
                  ? 'დააჭირეთ „AI ანალიზის გენერირება“ ღილაკს სტატისტიკური შეფასების, ტაქტიკური ფაქტორების და ცდომილების ანალიზის მისაღებად.'
                  : 'Select "Generate AI Analysis" to produce a structured tactical breakdown comparing Crystalbet odds, team form, and variance drivers.'}
              </div>
            )}

            {aiResult && (
              <div className="mt-6 space-y-6">
                <div>
                  <div className="text-xs text-sky-400 font-medium mb-1">
                    {t.confidenceLevel}: {aiResult.confidenceRating}
                  </div>
                  <h4 className="font-display font-bold text-xl text-white">
                    {aiResult.headline}
                  </h4>
                  <p className="text-sm text-slate-300 leading-relaxed mt-2">
                    {aiResult.executiveSummary}
                  </p>
                </div>

                <div>
                  <h5 className="text-sm font-semibold text-white mb-3">
                    {t.aiFactors}
                  </h5>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {aiResult.tacticalFactors.map((f, i) => (
                      <div
                        key={i}
                        className="p-4 rounded-xl bg-[#0C1426] border border-slate-800 space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-white">
                            {f.title}
                          </span>
                          <span className="text-[11px] font-medium text-sky-300 shrink-0">
                            {f.edge === 'home'
                              ? t.edgeHome
                              : f.edge === 'away'
                              ? t.edgeAway
                              : t.edgeBalanced}
                          </span>
                        </div>
                        <p className="text-xs text-slate-400 leading-relaxed">
                          {f.detail}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
                  <div className="p-4 rounded-xl bg-[#0C1426] border border-slate-800">
                    <h5 className="text-xs font-semibold text-sky-300 mb-1.5">
                      {t.aiMarketNote}
                    </h5>
                    <p className="text-sm text-slate-300 leading-relaxed">
                      {aiResult.marketEfficiencyNote}
                    </p>
                  </div>
                  <div className="p-4 rounded-xl bg-[#0C1426] border border-slate-800">
                    <h5 className="text-xs font-semibold text-violet-300 mb-1.5">
                      {t.aiConfidenceRationale}
                    </h5>
                    <p className="text-sm text-slate-300 leading-relaxed">
                      {aiResult.confidenceRationale}
                    </p>
                  </div>
                </div>

                <div className="pt-2">
                  <h5 className="text-xs font-semibold text-slate-300 mb-2">
                    {t.aiUncertainty}
                  </h5>
                  <ul className="space-y-1.5 text-sm text-slate-400 list-disc list-inside">
                    {aiResult.uncertaintyDrivers.map((d, i) => (
                      <li key={i}>{d}</li>
                    ))}
                  </ul>
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === 'history' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 rounded-2xl bg-[#080E1C] border border-slate-800/90 overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-800/80">
                <h3 className="font-display font-semibold text-base text-white">
                  {t.predictionHistoryTitle}
                </h3>
              </div>
              <div className="divide-y divide-slate-800/70">
                {match.predictionHistory.map((item, idx) => (
                  <div
                    key={idx}
                    className="px-5 py-4 flex items-center justify-between gap-4 text-sm"
                  >
                    <div>
                      <div className="font-medium text-white">{item.modelPick}</div>
                      <div className="text-xs text-slate-400 mt-0.5 font-mono-num">
                        {item.date} · {item.probability.toFixed(1)}% · {item.closingCrystalOdds.toFixed(2)}
                      </div>
                    </div>
                    <span
                      className={`text-xs font-semibold px-2.5 py-1 rounded-lg border ${
                        item.outcome === 'Hit'
                          ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                          : item.outcome === 'Push'
                          ? 'bg-amber-500/15 border-amber-500/35 text-amber-300'
                          : 'bg-rose-500/15 border-rose-500/35 text-rose-300'
                      }`}
                    >
                      {item.outcome}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="lg:col-span-5 rounded-2xl bg-[#080E1C] border border-slate-800/90 p-5 sm:p-6 flex flex-col gap-4">
              <h3 className="font-display font-semibold text-base text-white">
                {t.analystNotesTitle}
              </h3>
              <textarea
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                rows={6}
                placeholder={t.analystNotesPlaceholder}
                className="w-full rounded-xl bg-[#0C1426] border border-slate-700/70 p-3.5 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-blue-500 resize-none"
              />
              <div className="flex items-center justify-between">
                <span className="text-xs text-emerald-400 inline-flex items-center gap-1.5">
                  {noteSavedFeedback && (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {t.noteSaved}
                    </>
                  )}
                </span>
                <button
                  type="button"
                  onClick={handleSaveNote}
                  className="h-9 px-4 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold transition-colors"
                >
                  {t.saveNoteBtn}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
