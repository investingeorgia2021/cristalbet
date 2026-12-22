import { useMemo } from 'react';
import {
  Bookmark,
  ChevronRight,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react';
import type {
  Language,
  MarketType,
  MatchRecord,
  MatchStatus,
  SportId,
} from '../types';
import { TRANSLATIONS } from '../i18n/translations';
import { LeagueFlag, TeamCrest, impliedProbability } from './BrandMark';

interface MatchCenterProps {
  matches: MatchRecord[];
  language: Language;
  activeSport: SportId;
  statusFilter: 'all' | MatchStatus;
  leagueFilter: string;
  dateFilter: string;
  market: MarketType;
  savedIds: string[];
  onSportChange: (sport: SportId) => void;
  onStatusChange: (status: 'all' | MatchStatus) => void;
  onLeagueChange: (leagueId: string) => void;
  onDateChange: (dateIso: string) => void;
  onMarketChange: (market: MarketType) => void;
  onResetFilters: () => void;
  onToggleSave: (matchId: string) => void;
  onSelectMatch: (matchId: string) => void;
}

export function MatchCenter({
  matches,
  language,
  activeSport,
  statusFilter,
  leagueFilter,
  dateFilter,
  market,
  savedIds,
  onSportChange,
  onStatusChange,
  onLeagueChange,
  onDateChange,
  onMarketChange,
  onResetFilters,
  onToggleSave,
  onSelectMatch,
}: MatchCenterProps) {
  const t = TRANSLATIONS[language];

  const sportTabs: Array<{ id: SportId; label: string }> = [
    { id: 'all', label: t.navAllSports },
    { id: 'football', label: t.navFootball },
    { id: 'basketball', label: t.navBasketball },
    { id: 'tennis', label: t.navTennis },
    { id: 'volleyball', label: t.navVolleyball },
    { id: 'hockey', label: t.navHockey },
    { id: 'other', label: t.navOther },
  ];

  const leagueOptions = useMemo(() => {
    const map = new Map<string, string>();
    matches.forEach((m) => {
      if (activeSport === 'all' || m.sport === activeSport) {
        map.set(m.leagueId, m.leagueName);
      }
    });
    return Array.from(map.entries());
  }, [matches, activeSport]);

  const dateOptions = useMemo(() => {
    const map = new Map<string, string>();
    matches.forEach((m) => {
      map.set(m.dateIso, language === 'ka' ? m.displayDateKa : m.displayDateEn);
    });
    return Array.from(map.entries());
  }, [matches, language]);

  const filteredMatches = useMemo(() => {
    return matches.filter((m) => {
      if (activeSport !== 'all' && m.sport !== activeSport) return false;
      if (statusFilter !== 'all' && m.status !== statusFilter) return false;
      if (leagueFilter !== 'all' && m.leagueId !== leagueFilter) return false;
      if (dateFilter !== 'all' && m.dateIso !== dateFilter) return false;
      return true;
    });
  }, [matches, activeSport, statusFilter, leagueFilter, dateFilter]);

  const groupedByLeague = useMemo(() => {
    const groups = new Map<
      string,
      { leagueName: string; countryCode: MatchRecord['leagueCountryCode']; sport: MatchRecord['sport']; matches: MatchRecord[] }
    >();
    filteredMatches.forEach((m) => {
      const existing = groups.get(m.leagueId);
      if (existing) {
        existing.matches.push(m);
      } else {
        groups.set(m.leagueId, {
          leagueName: m.leagueName,
          countryCode: m.leagueCountryCode,
          sport: m.sport,
          matches: [m],
        });
      }
    });
    return Array.from(groups.entries());
  }, [filteredMatches]);

  const hasActiveFilters =
    activeSport !== 'all' ||
    statusFilter !== 'all' ||
    leagueFilter !== 'all' ||
    dateFilter !== 'all';

  return (
    <section
      id="match-center"
      className="max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 py-10 sm:py-14"
    >
      {/* Section Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 mb-6">
        <div>
          <h2 className="font-display font-bold text-2xl sm:text-3xl text-white tracking-tight">
            {t.matchCenterTitle}
          </h2>
          <p className="text-sm text-slate-400 mt-1.5 max-w-2xl">
            {t.matchCenterSubtitle}
          </p>
        </div>
        <div className="text-xs text-slate-400 flex items-center gap-2">
          <span>{t.demoLabel}</span>
          <span className="text-slate-600" aria-hidden="true">·</span>
          <span className="font-mono-num text-slate-300">
            {filteredMatches.length}{' '}
            {language === 'ka' ? 'მატჩი' : filteredMatches.length === 1 ? 'fixture' : 'fixtures'}
          </span>
        </div>
      </div>

      {/* Sport Tabs Bar */}
      <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-2 mb-4 border-b border-slate-800/80">
        {sportTabs.map((tab) => {
          const isActive = activeSport === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                onSportChange(tab.id);
                onLeagueChange('all');
              }}
              className={`px-3.5 py-2 rounded-lg text-[13px] font-medium whitespace-nowrap shrink-0 transition-colors duration-150 ${
                isActive
                  ? 'bg-blue-600 text-white shadow-[0_6px_18px_-8px_rgba(37,99,235,0.9)]'
                  : 'text-slate-300 hover:text-white hover:bg-[#0E1629]'
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Secondary Filters Row */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 mb-6">
        <div className="flex flex-wrap items-center gap-2">
          {/* Status segmented control */}
          <div className="inline-flex items-center p-1 rounded-lg bg-[#090F1E] border border-slate-800">
            {(['all', 'live', 'prematch', 'finished'] as const).map((st) => {
              const label =
                st === 'all'
                  ? t.filterAll
                  : st === 'live'
                  ? t.filterLive
                  : st === 'prematch'
                  ? t.filterPrematch
                  : t.filterFinished;
              const active = statusFilter === st;
              return (
                <button
                  key={st}
                  type="button"
                  onClick={() => onStatusChange(st)}
                  className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors duration-150 flex items-center gap-1.5 ${
                    active
                      ? st === 'live'
                        ? 'bg-rose-500/20 text-rose-200 border border-rose-500/40'
                        : 'bg-[#172440] text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {st === 'live' && (
                    <span className="w-1.5 h-1.5 rounded-full bg-rose-500" aria-hidden="true" />
                  )}
                  {label}
                </button>
              );
            })}
          </div>

          {/* League filter */}
          <select
            value={leagueFilter}
            onChange={(e) => onLeagueChange(e.target.value)}
            aria-label={t.filterAllLeagues}
            className="h-9 px-3 rounded-lg bg-[#090F1E] border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-blue-500"
          >
            <option value="all">{t.filterAllLeagues}</option>
            {leagueOptions.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>

          {/* Date filter */}
          <select
            value={dateFilter}
            onChange={(e) => onDateChange(e.target.value)}
            aria-label={t.filterAllDates}
            className="h-9 px-3 rounded-lg bg-[#090F1E] border border-slate-800 text-xs text-slate-200 focus:outline-none focus:border-blue-500"
          >
            <option value="all">{t.filterAllDates}</option>
            {dateOptions.map(([iso, label]) => (
              <option key={iso} value={iso}>
                {label}
              </option>
            ))}
          </select>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={onResetFilters}
              className="h-9 px-3 rounded-lg text-xs text-sky-400 hover:text-sky-300 hover:bg-[#0E1629] inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              {t.resetFilters}
            </button>
          )}
        </div>

        {/* Market selector */}
        <div className="flex items-center gap-2">
          <SlidersHorizontal className="w-3.5 h-3.5 text-slate-500 shrink-0 hidden sm:block" aria-hidden="true" />
          <div className="inline-flex items-center p-1 rounded-lg bg-[#090F1E] border border-slate-800 overflow-x-auto no-scrollbar">
            {(
              [
                { id: '1x2', label: t.market1x2 },
                { id: 'totals', label: t.marketTotals },
                { id: 'btts', label: t.marketBtts },
              ] as const
            ).map((mk) => (
              <button
                key={mk.id}
                type="button"
                onClick={() => onMarketChange(mk.id)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium whitespace-nowrap transition-colors ${
                  market === mk.id
                    ? 'bg-sky-500/20 text-sky-200 border border-sky-400/30'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {mk.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Grouped League Match Tables */}
      {groupedByLeague.length === 0 ? (
        <div className="rounded-2xl glass-surface p-12 text-center space-y-4">
          <p className="text-slate-300 text-sm">{t.noMatchesFound}</p>
          <button
            type="button"
            onClick={onResetFilters}
            className="h-10 px-5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-semibold transition-colors"
          >
            {t.resetFilters}
          </button>
        </div>
      ) : (
        <div className="space-y-6">
          {groupedByLeague.map(([leagueId, group]) => (
            <div
              key={leagueId}
              className="rounded-2xl overflow-hidden bg-[#080E1C] border border-slate-800/90"
            >
              {/* League Group Header */}
              <div className="px-4 sm:px-5 py-3 bg-[#0C1426] border-b border-slate-800/80 flex items-center justify-between gap-4">
                <div className="flex items-center gap-2.5 min-w-0">
                  <LeagueFlag code={group.countryCode} />
                  <h3 className="font-display font-semibold text-sm text-white truncate">
                    {group.leagueName}
                  </h3>
                  <span className="text-slate-600 hidden sm:inline" aria-hidden="true">·</span>
                  <span className="text-xs text-slate-400 capitalize hidden sm:inline">
                    {group.sport}
                  </span>
                </div>

                {/* Desktop Column Headers inside League Bar */}
                <div className="hidden lg:grid grid-cols-[176px_172px_132px_64px] gap-3 text-[11px] font-medium tracking-wide shrink-0 text-center">
                  <span className="text-sky-400 font-semibold">{t.colCrystalbet}</span>
                  <span className="text-slate-400">{t.colBenchmark}</span>
                  <span className="text-slate-400">{t.colModelProb}</span>
                  <span />
                </div>
              </div>

              {/* Match Rows */}
              <div className="divide-y divide-slate-800/70">
                {group.matches.map((match) => {
                  const crystal =
                    match.bookmakers.find((b) => b.isCrystalbet) ?? match.bookmakers[0];
                  const pinnacle = match.bookmakers.find((b) => b.bookmaker === 'Pinnacle Ref');
                  const marketAvg = match.bookmakers.find((b) => b.bookmaker === 'Market Avg');
                  const isSaved = savedIds.includes(match.id);
                  const isLive = match.status === 'live';

                  const renderOddsCells = (
                    book: typeof crystal | undefined,
                    highlighted: boolean
                  ) => {
                    if (!book) {
                      return (
                        <div className="text-xs text-slate-500 text-center py-2">—</div>
                      );
                    }

                    if (market === 'totals') {
                      if (!book.over || !book.under) {
                        return (
                          <div className="text-[11px] text-slate-500 text-center py-2">
                            {language === 'ka' ? 'არ არის' : 'N/A'}
                          </div>
                        );
                      }
                      return (
                        <div className="grid grid-cols-2 gap-1.5 w-full">
                          <OddsCell
                            label={`${t.over} ${book.totalsLine ?? ''}`}
                            value={book.over}
                            highlighted={highlighted}
                          />
                          <OddsCell
                            label={`${t.under} ${book.totalsLine ?? ''}`}
                            value={book.under}
                            highlighted={highlighted}
                          />
                        </div>
                      );
                    }

                    if (market === 'btts') {
                      if (!book.bttsYes || !book.bttsNo) {
                        return (
                          <div className="text-[11px] text-slate-500 text-center py-2">
                            {language === 'ka' ? 'არ არის' : 'N/A'}
                          </div>
                        );
                      }
                      return (
                        <div className="grid grid-cols-2 gap-1.5 w-full">
                          <OddsCell
                            label={t.yes}
                            value={book.bttsYes}
                            highlighted={highlighted}
                          />
                          <OddsCell
                            label={t.no}
                            value={book.bttsNo}
                            highlighted={highlighted}
                          />
                        </div>
                      );
                    }

                    // 1X2 / Moneyline
                    const hasDraw = book.odds.draw !== undefined;
                    return (
                      <div
                        className={`grid gap-1.5 w-full ${
                          hasDraw ? 'grid-cols-3' : 'grid-cols-2'
                        }`}
                      >
                        <OddsCell
                          label={t.homeWin}
                          value={book.odds.home}
                          highlighted={highlighted}
                        />
                        {hasDraw && (
                          <OddsCell
                            label={t.draw}
                            value={book.odds.draw as number}
                            highlighted={highlighted}
                          />
                        )}
                        <OddsCell
                          label={t.awayWin}
                          value={book.odds.away}
                          highlighted={highlighted}
                        />
                      </div>
                    );
                  };

                  return (
                    <div
                      key={match.id}
                      onClick={() => onSelectMatch(match.id)}
                      role="button"
                      tabIndex={0}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectMatch(match.id);
                        }
                      }}
                      className="px-4 sm:px-5 py-3.5 hover:bg-[#0F1830] transition-colors duration-150 cursor-pointer group focus-visible:outline-none focus-visible:bg-[#0F1830] focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-sky-400"
                    >
                      <div className="flex flex-col lg:grid lg:grid-cols-[minmax(0,1fr)_176px_172px_132px_64px] lg:items-center gap-3">
                        {/* Fixture info */}
                        <div className="flex items-center gap-4 min-w-0">
                          {/* Time / Status */}
                          <div className="w-[74px] shrink-0 text-left">
                            {isLive ? (
                              <div className="flex flex-col gap-0.5">
                                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-rose-300">
                                  <span className="w-1.5 h-1.5 rounded-full bg-rose-500 animate-pulse" aria-hidden="true" />
                                  LIVE
                                </span>
                                <span className="font-mono-num text-xs text-slate-300">
                                  {match.minuteOrPeriod}
                                </span>
                              </div>
                            ) : match.status === 'finished' ? (
                              <div className="flex flex-col gap-0.5">
                                <span className="text-[11px] font-medium text-slate-400">
                                  FT
                                </span>
                                <span className="font-mono-num text-[11px] text-slate-500">
                                  {match.kickoffTime}
                                </span>
                              </div>
                            ) : (
                              <div className="flex flex-col gap-0.5">
                                <span className="font-mono-num text-xs font-semibold text-slate-200">
                                  {match.kickoffTime}
                                </span>
                                <span className="text-[11px] text-slate-500 truncate">
                                  {language === 'ka' ? match.displayDateKa.split('·')[0] : match.displayDateEn.split('·')[0]}
                                </span>
                              </div>
                            )}
                          </div>

                          {/* Teams */}
                          <div className="flex-1 min-w-0 space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <TeamCrest
                                  shortName={match.homeTeam.shortName}
                                  primaryColor={match.homeTeam.primaryColor}
                                  secondaryColor={match.homeTeam.secondaryColor}
                                  size="sm"
                                />
                                <span className="text-sm font-medium text-white group-hover:text-sky-100 truncate">
                                  {match.homeTeam.name}
                                </span>
                              </div>
                              {typeof match.homeScore === 'number' && (
                                <span
                                  className={`font-mono-num text-sm font-bold px-1.5 ${
                                    isLive ? 'text-sky-300' : 'text-slate-200'
                                  }`}
                                >
                                  {match.homeScore}
                                </span>
                              )}
                            </div>

                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <TeamCrest
                                  shortName={match.awayTeam.shortName}
                                  primaryColor={match.awayTeam.primaryColor}
                                  secondaryColor={match.awayTeam.secondaryColor}
                                  size="sm"
                                />
                                <span className="text-sm font-medium text-slate-200 group-hover:text-white truncate">
                                  {match.awayTeam.name}
                                </span>
                              </div>
                              {typeof match.awayScore === 'number' && (
                                <span
                                  className={`font-mono-num text-sm font-bold px-1.5 ${
                                    isLive ? 'text-sky-300' : 'text-slate-200'
                                  }`}
                                >
                                  {match.awayScore}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        {/* Crystalbet Distinct Highlighted Odds Column */}
                        <div className="lg:px-1 lg:py-1 rounded-xl lg:bg-blue-600/8 lg:border lg:border-blue-500/20">
                          <div className="flex items-center justify-between lg:hidden text-[11px] text-sky-400 font-medium mb-1">
                            <span>Crystalbet</span>
                            <span className="font-mono-num text-slate-400">
                              {t.impliedProb} {impliedProbability(crystal.odds.home).toFixed(0)}%
                            </span>
                          </div>
                          {renderOddsCells(crystal, true)}
                        </div>

                        {/* Other Bookmakers Benchmark Column */}
                        <div>
                          <div className="flex items-center justify-between lg:hidden text-[11px] text-slate-400 font-medium mb-1">
                            <span>{pinnacle ? t.bookmakerPinnacle : t.bookmakerAvg}</span>
                          </div>
                          {renderOddsCells(pinnacle ?? marketAvg, false)}
                          {marketAvg && pinnacle && market === '1x2' && (
                            <div className="hidden lg:flex items-center justify-center gap-2 mt-1 text-[10px] font-mono-num text-slate-500">
                              <span>Avg</span>
                              <span>{marketAvg.odds.home.toFixed(2)}</span>
                              {marketAvg.odds.draw !== undefined && (
                                <span>{marketAvg.odds.draw.toFixed(2)}</span>
                              )}
                              <span>{marketAvg.odds.away.toFixed(2)}</span>
                            </div>
                          )}
                        </div>

                        {/* Model Probability Mini Distribution */}
                        <div className="hidden lg:flex flex-col gap-1.5 px-1">
                          <div className="flex items-center justify-between text-[11px] font-mono-num text-slate-300">
                            <span className="text-sky-300 font-semibold">
                              {match.modelProbability.home.toFixed(0)}%
                            </span>
                            {match.modelProbability.draw !== undefined && (
                              <span className="text-slate-500">
                                {match.modelProbability.draw.toFixed(0)}%
                              </span>
                            )}
                            <span className="text-violet-300 font-semibold">
                              {match.modelProbability.away.toFixed(0)}%
                            </span>
                          </div>
                          <div className="h-1.5 w-full rounded-full overflow-hidden flex bg-slate-800">
                            <div
                              className="bg-sky-400 h-full"
                              style={{ width: `${match.modelProbability.home}%` }}
                            />
                            {match.modelProbability.draw !== undefined && (
                              <div
                                className="bg-slate-600 h-full"
                                style={{ width: `${match.modelProbability.draw}%` }}
                              />
                            )}
                            <div
                              className="bg-violet-500 h-full"
                              style={{ width: `${match.modelProbability.away}%` }}
                            />
                          </div>
                          <span className="text-[10px] text-slate-500 text-center font-mono-num">
                            ±{match.modelProbability.uncertaintyMargin.toFixed(1)}%
                          </span>
                        </div>

                        {/* Save + Chevron Actions */}
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onToggleSave(match.id);
                            }}
                            aria-label={isSaved ? t.savedMatch : t.saveMatch}
                            className={`h-8 w-8 rounded-lg inline-flex items-center justify-center border transition-colors ${
                              isSaved
                                ? 'bg-blue-600/20 border-blue-500/50 text-sky-300'
                                : 'bg-transparent border-slate-800 text-slate-400 hover:text-white hover:border-slate-600'
                            }`}
                          >
                            <Bookmark
                              className={`w-3.5 h-3.5 ${isSaved ? 'fill-current' : ''}`}
                              aria-hidden="true"
                            />
                          </button>
                          <span className="h-8 w-7 inline-flex items-center justify-center text-slate-500 group-hover:text-sky-400 transition-colors">
                            <ChevronRight className="w-4 h-4" aria-hidden="true" />
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function OddsCell({
  label,
  value,
  highlighted,
}: {
  label: string;
  value: number;
  highlighted: boolean;
}) {
  return (
    <div
      className={`rounded-lg py-1.5 px-1.5 text-center transition-colors ${
        highlighted
          ? 'bg-[#0E1E42] border border-blue-500/35 group-hover:border-sky-400/55'
          : 'bg-[#0D1426] border border-slate-800/80'
      }`}
    >
      <div className="text-[9px] text-slate-400 leading-none mb-0.5 truncate">
        {label}
      </div>
      <div
        className={`font-mono-num text-xs font-semibold leading-tight ${
          highlighted ? 'text-sky-200' : 'text-slate-300'
        }`}
      >
        {value.toFixed(2)}
      </div>
    </div>
  );
}
