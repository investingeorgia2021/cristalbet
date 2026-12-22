import { ArrowRight, BarChart3, ChevronRight } from 'lucide-react';
import type { Language, MatchRecord } from '../types';
import { TRANSLATIONS } from '../i18n/translations';
import { ASSETS } from '../data/demoData';
import { LeagueFlag, TeamCrest } from './BrandMark';

interface HeroSectionProps {
  language: Language;
  featuredMatches: MatchRecord[];
  liveCount: number;
  onExploreMatches: () => void;
  onOpenAnalytics: () => void;
  onSelectMatch: (matchId: string) => void;
}

export function HeroSection({
  language,
  featuredMatches,
  liveCount,
  onExploreMatches,
  onOpenAnalytics,
  onSelectMatch,
}: HeroSectionProps) {
  const t = TRANSLATIONS[language];

  return (
    <section className="relative overflow-hidden border-b border-slate-800/70">
      {/* Cinematic stadium photography background with dark contrast scrim */}
      <div className="absolute inset-0 bg-[#04070F]">
        <img
          src={ASSETS.heroStadium}
          alt="European football stadium illuminated at night"
          referrerPolicy="no-referrer"
          className="w-full h-full object-cover object-center opacity-45 scale-[1.01]"
        />
        <div
          className="absolute inset-0"
          style={{
            background:
              'linear-gradient(180deg, rgba(4,7,15,0.72) 0%, rgba(4,7,15,0.58) 38%, rgba(4,7,15,0.92) 82%, rgba(4,7,15,1) 100%)',
          }}
        />
        <div
          className="absolute inset-0"
          style={{
            background:
              'radial-gradient(ellipse 65% 50% at 22% 32%, rgba(37,99,235,0.22), transparent 70%), radial-gradient(ellipse 50% 40% at 80% 28%, rgba(56,189,248,0.12), transparent 65%)',
          }}
        />
      </div>

      <div className="relative max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-8 pt-12 sm:pt-16 lg:pt-20 pb-12 sm:pb-16">
        <div className="max-w-3xl">
          {/* Unboxed clean metadata kicker + genuine live demo feed indicator */}
          <div className="flex flex-wrap items-center gap-3 text-xs font-medium text-slate-300 mb-5">
            <span className="inline-flex items-center gap-2 text-rose-300 font-semibold">
              <span className="relative flex h-2 w-2" aria-hidden="true">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-rose-500" />
              </span>
              {t.navLive} · {liveCount} {t.liveNow}
            </span>
            <span className="text-slate-600" aria-hidden="true">·</span>
            <span className="text-sky-300/90">{t.demoLabel}</span>
          </div>

          <h1
            className="font-display font-extrabold text-white tracking-tight leading-[1.08]"
            style={{
              fontSize: 'clamp(2.15rem, 4.4vw, 3.85rem)',
              textWrap: 'balance',
            }}
          >
            {t.heroTitle}
          </h1>

          <p className="mt-5 text-base sm:text-lg text-slate-300 leading-relaxed max-w-2xl">
            {t.heroSubtitle}
          </p>

          <div className="mt-8 flex flex-wrap items-center gap-3.5">
            <button
              type="button"
              onClick={onExploreMatches}
              className="h-11 px-6 rounded-xl bg-gradient-to-r from-blue-600 to-sky-500 hover:from-blue-500 hover:to-sky-400 text-white text-sm font-semibold inline-flex items-center gap-2 transition-all duration-150 shadow-[0_10px_28px_-10px_rgba(56,189,248,0.6)] whitespace-nowrap"
            >
              {t.heroCtaPrimary}
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={onOpenAnalytics}
              className="h-11 px-5 rounded-xl bg-[#0C1426]/85 hover:bg-[#142240] border border-slate-600/50 text-slate-100 text-sm font-medium inline-flex items-center gap-2 transition-colors duration-150 backdrop-blur-md whitespace-nowrap"
            >
              <BarChart3 className="w-4 h-4 text-sky-400" aria-hidden="true" />
              {t.heroCtaSecondary}
            </button>
          </div>
        </div>

        {/* Featured Match Cards */}
        <div className="mt-12 lg:mt-16">
          <div className="flex items-center justify-between mb-4">
            <h2 className="font-display font-semibold text-sm text-slate-200 tracking-wide">
              {t.featuredMatches}
            </h2>
            <button
              type="button"
              onClick={onExploreMatches}
              className="text-xs font-medium text-sky-400 hover:text-sky-300 inline-flex items-center gap-1 transition-colors"
            >
              {t.navAllSports}
              <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 lg:gap-5">
            {featuredMatches.map((match) => {
              const crystal = match.bookmakers.find((b) => b.isCrystalbet) ?? match.bookmakers[0];
              const avg = match.bookmakers.find((b) => b.bookmaker === 'Market Avg');
              const isLive = match.status === 'live';

              return (
                <button
                  key={match.id}
                  type="button"
                  onClick={() => onSelectMatch(match.id)}
                  className="group relative overflow-hidden rounded-2xl text-left transition-all duration-200 hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 glass-surface hover:border-sky-400/40"
                >
                  {/* Subtle thematic venue backdrop */}
                  {match.featuredImage && (
                    <div className="absolute inset-0">
                      <img
                        src={match.featuredImage}
                        alt={`${match.leagueName} venue`}
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover opacity-22 transition-transform duration-500 group-hover:scale-105"
                      />
                      <div
                        className="absolute inset-0"
                        style={{
                          background:
                            'linear-gradient(180deg, rgba(8,14,28,0.82) 0%, rgba(8,14,28,0.92) 60%, rgba(6,10,20,0.97) 100%)',
                        }}
                      />
                    </div>
                  )}

                  <div className="relative p-5 flex flex-col justify-between h-full gap-4">
                    {/* Top league & status row */}
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 min-w-0 text-slate-300">
                        <LeagueFlag code={match.leagueCountryCode} />
                        <span className="truncate font-medium">{match.leagueName}</span>
                      </div>
                      {isLive ? (
                        <span className="font-mono-num text-[11px] font-semibold text-rose-300 shrink-0 inline-flex items-center gap-1.5">
                          <span className="w-1.5 h-1.5 rounded-full bg-rose-500" aria-hidden="true" />
                          {match.minuteOrPeriod}
                        </span>
                      ) : (
                        <span className="font-mono-num text-[11px] text-slate-400 shrink-0">
                          {match.kickoffTime}
                        </span>
                      )}
                    </div>

                    {/* Teams & Scoreboard */}
                    <div className="flex items-center justify-between gap-3">
                      <div className="space-y-2.5 min-w-0 flex-1">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <TeamCrest
                            shortName={match.homeTeam.shortName}
                            primaryColor={match.homeTeam.primaryColor}
                            secondaryColor={match.homeTeam.secondaryColor}
                            size="sm"
                          />
                          <span className="text-sm font-semibold text-white truncate">
                            {match.homeTeam.name}
                          </span>
                        </div>
                        <div className="flex items-center gap-2.5 min-w-0">
                          <TeamCrest
                            shortName={match.awayTeam.shortName}
                            primaryColor={match.awayTeam.primaryColor}
                            secondaryColor={match.awayTeam.secondaryColor}
                            size="sm"
                          />
                          <span className="text-sm font-semibold text-white truncate">
                            {match.awayTeam.name}
                          </span>
                        </div>
                      </div>

                      {isLive && typeof match.homeScore === 'number' && typeof match.awayScore === 'number' ? (
                        <div className="flex flex-col items-end gap-1.5 font-mono-num text-xl font-bold text-white pl-3 border-l border-slate-700/60">
                          <span>{match.homeScore}</span>
                          <span>{match.awayScore}</span>
                        </div>
                      ) : (
                        <div className="text-right pl-3 border-l border-slate-700/60 shrink-0">
                          <div className="font-mono-num text-xs text-sky-400 font-semibold">
                            {match.modelProbability.home > match.modelProbability.away
                              ? `${match.modelProbability.home.toFixed(0)}%`
                              : `${match.modelProbability.away.toFixed(0)}%`}
                          </div>
                          <div className="text-[11px] text-slate-400">
                            {match.modelProbability.home > match.modelProbability.away
                              ? match.homeTeam.shortName
                              : match.awayTeam.shortName}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Crystalbet vs Market Avg odds strip */}
                    <div className="pt-3 border-t border-slate-800/80 flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2 font-mono-num">
                        <span className="text-[11px] text-sky-400 font-sans font-medium">
                          Crystalbet
                        </span>
                        <span className="px-2 py-0.5 rounded bg-blue-600/20 border border-blue-500/35 text-sky-200 font-semibold">
                          {crystal.odds.home.toFixed(2)}
                        </span>
                        {crystal.odds.draw !== undefined && (
                          <span className="px-2 py-0.5 rounded bg-blue-600/15 border border-blue-500/25 text-slate-200">
                            {crystal.odds.draw.toFixed(2)}
                          </span>
                        )}
                        <span className="px-2 py-0.5 rounded bg-blue-600/20 border border-blue-500/35 text-sky-200 font-semibold">
                          {crystal.odds.away.toFixed(2)}
                        </span>
                      </div>
                      {avg && (
                        <span className="font-mono-num text-[11px] text-slate-400 shrink-0 hidden sm:inline">
                          Avg {avg.odds.home.toFixed(2)}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
